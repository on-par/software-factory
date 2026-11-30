import { execFileSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { createTempDirs } from '../harness/temp-dir.js';
import { clearRepoSlugCache } from '../logger/repo-slug.js';
import type { IssueRunState } from '../types/index.js';
import { toWorkKey, workKeyFromIssue } from '../work/work-key.js';
import {
  isValidIssueRunState,
  listIssueRuns,
  nextIssueRunState,
  readIssueRunState,
  runStateFile,
  runStatusForPhase,
  terminalRunStatus,
  writeIssueRunState,
  type IssueRunStateBase,
} from './state.js';

const dirs = createTempDirs();
afterEach(() => dirs.cleanup());
const tmp = (prefix: string) => dirs.makeSync(prefix);
const readJson = (file: string) => JSON.parse(readFileSync(file, 'utf-8')) as Record<string, unknown>;

function gitWorktree(): string {
  const dir = tmp('run-state-worktree-');
  initGitRepo(dir);
  return dir;
}

function initGitRepo(dir: string): void {
  execFileSync('git', ['init'], { cwd: dir });
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: dir });
  execFileSync('git', ['config', 'user.name', 'Test'], { cwd: dir });
  execFileSync('git', ['remote', 'add', 'origin', 'ssh://git@ssh.github.com:443/owner/example-app.git'], {
    cwd: dir,
  });
}

function fixtureState(worktree: string, overrides: Partial<IssueRunState> = {}): IssueRunState {
  return {
    issue: 972,
    lane: 'lane-2',
    status: 'building',
    branch: 'ship-it/972-x',
    worktree,
    specPath: '.factory/state/plans/issue-972.md',
    model: 'claude-sonnet-5',
    route: 'codex',
    attempts: 1,
    startedAt: '2026-08-28T00:00:00.000Z',
    updatedAt: '2026-08-28T00:00:00.000Z',
    ...overrides,
  };
}

describe('run/state', () => {
  beforeEach(() => {
    clearRepoSlugCache();
  });

  describe('runStateFile', () => {
    it('names the file issue-<n>.json inside runsDir', () => {
      expect(runStateFile('/tmp/runs', workKeyFromIssue(972))).toBe('/tmp/runs/issue-972.json');
    });
  });

  describe('writeIssueRunState / readIssueRunState', () => {
    it('resolves and persists the repo slug from the worktree into a new directory, and round-trips it', async () => {
      const file = runStateFile(join(tmp('run-state-runs-'), 'nested', 'runs'), workKeyFromIssue(972));
      const returned = await writeIssueRunState(file, fixtureState(gitWorktree()));
      expect(readJson(file)).toMatchObject({ repo: 'owner/example-app', lane: 'lane-2' });
      expect(returned.repo).toBe('owner/example-app');
      expect(await readIssueRunState(file)).toMatchObject({
        repo: 'owner/example-app',
        lane: 'lane-2',
        issue: 972,
        branch: 'ship-it/972-x',
      });
    });

    it('writes the caller-supplied repo verbatim, without resolving the worktree', async () => {
      const file = runStateFile(tmp('run-state-runs-'), workKeyFromIssue(972));
      const returned = await writeIssueRunState(file, fixtureState(gitWorktree(), { repo: 'acme/widgets' }));
      expect(readJson(file).repo).toBe('acme/widgets');
      expect(returned.repo).toBe('acme/widgets');
    });

    it('omits the repo key when the slug cannot be resolved, and reads a legacy record without repo', async () => {
      const file = runStateFile(tmp('run-state-runs-'), workKeyFromIssue(972));
      const returned = await writeIssueRunState(file, fixtureState(tmp('run-state-worktree-')));
      expect('repo' in readJson(file)).toBe(false);
      expect(returned.repo).toBeUndefined();
      writeFileSync(file, JSON.stringify(fixtureState('/nonexistent')));
      const read = await readIssueRunState(file);
      expect(read?.repo).toBeUndefined();
      expect(read).toMatchObject({ lane: 'lane-2', issue: 972 });
    });

    it('returns null for a missing file, malformed JSON, and array JSON, never throwing', async () => {
      const runsDir = tmp('run-state-runs-');
      await expect(readIssueRunState(join(runsDir, 'missing.json'))).resolves.toBeNull();
      for (const [name, body] of [
        ['bad.json', 'not json'],
        ['array.json', '[]'],
      ]) {
        writeFileSync(join(runsDir, name), body);
        await expect(readIssueRunState(join(runsDir, name))).resolves.toBeNull();
      }
    });
  });

  describe('runStatusForPhase', () => {
    it('maps all four phases', () => {
      expect((['plan', 'build', 'check', 'ship'] as const).map(runStatusForPhase)).toEqual([
        'planning',
        'building',
        'checking',
        'shipping',
      ]);
    });
  });

  describe('terminalRunStatus', () => {
    it('maps every outcome state', () => {
      const route = 'claude' as const;
      expect(terminalRunStatus({ state: 'ready', route, branch: 'b', reworkRounds: 0 })).toBe('ready');
      expect(terminalRunStatus({ state: 'shipped', route, branch: 'b', reworkRounds: 0, prNumber: 1 })).toBe('ready');
      expect(terminalRunStatus({ state: 'parked', reason: 'fail' })).toBe('parked');
      expect(terminalRunStatus({ state: 'escalated', reason: 'x' })).toBe('escalated');
      expect(
        terminalRunStatus({
          state: 'released',
          reason: 'environment',
          reworkRounds: 0,
          baseSha: 's',
          failingChecks: [],
        }),
      ).toBe('pending');
    });
  });

  describe('nextIssueRunState', () => {
    const base: IssueRunStateBase = {
      issue: 42,
      lane: 'bugfix',
      branch: 'factory/42-fix',
      worktree: '/w',
      specPath: '/s.md',
      startedAt: '2026-01-01T00:00:00.000Z',
    };

    it('fills defaults on the first write, recording route claude before PLAN picks one, and omits absent keys', () => {
      const next = nextIssueRunState(undefined, base, { status: 'planning' }, '2026-01-01T00:00:01.000Z');
      expect(next).toMatchObject({
        status: 'planning',
        branch: 'factory/42-fix',
        route: 'claude',
        model: '',
        attempts: 1,
        startedAt: base.startedAt,
        updatedAt: '2026-01-01T00:00:01.000Z',
      });
      expect(Object.keys(next)).not.toContain('prNumber');
      expect(Object.keys(next)).not.toContain('failures');
      expect(Object.values(next)).not.toContain(undefined);
    });

    it('keeps the previous model and prNumber, drops failures, and keeps startedAt', () => {
      const failure = { checker: 'tests', result: 'FAIL' as const, details: 'x' };
      const first = nextIssueRunState(
        undefined,
        base,
        { status: 'parked', model: 'm', prNumber: 7, failures: [failure] },
        't1',
      );
      expect(first.failures).toEqual([failure]);
      const second = nextIssueRunState(first, base, { status: 'checking' }, 't2');
      expect(second).toMatchObject({
        status: 'checking',
        model: 'm',
        prNumber: 7,
        startedAt: base.startedAt,
        updatedAt: 't2',
      });
      expect(Object.keys(second)).not.toContain('failures');
    });

    it('carries prev.steers forward (#3400)', () => {
      const steer = {
        ts: '2026-10-20T12:00:00.000Z',
        actor: 'octocat',
        source: 'cli' as const,
        phase: 'build' as const,
        summary: 'nudge',
      };
      const first = { ...nextIssueRunState(undefined, base, { status: 'building' }, 't1'), steers: [steer] };
      const second = nextIssueRunState(first, base, { status: 'checking' }, 't2');
      expect(second.steers).toEqual([steer]);
      const plain = nextIssueRunState(undefined, base, { status: 'building' }, 't1');
      expect(Object.keys(nextIssueRunState(plain, base, { status: 'checking' }, 't2'))).not.toContain('steers');
    });
  });
});

describe('listIssueRuns', () => {
  const record = (issue: number, extra: Record<string, unknown> = {}): string =>
    JSON.stringify({
      issue,
      lane: 'a',
      branch: 'b',
      worktree: 'w',
      specPath: 's',
      status: 'building',
      attempts: 1,
      startedAt: `2026-01-${String(issue).padStart(2, '0')}T00:00:00.000Z`,
      updatedAt: '2026-02-01T00:00:00.000Z',
      ...extra,
    });

  function fixtureDir(): string {
    const dir = dirs.makeSync('list-runs-');
    writeFileSync(join(dir, 'issue-10.json'), record(10));
    writeFileSync(join(dir, 'issue-2.json'), record(2));
    writeFileSync(join(dir, 'issue-3.json'), record(3));
    writeFileSync(join(dir, 'issue-5.json'), '{not json');
    writeFileSync(join(dir, 'issue-6.json'), record(6, { startedAt: undefined }));
    writeFileSync(join(dir, 'issue-7.json'), record(8));
    writeFileSync(join(dir, 'issue-9.json'), '[]');
    writeFileSync(join(dir, 'issue-3.phase.json'), '{}');
    writeFileSync(join(dir, 'issue-4.json.tmp'), '{}');
    writeFileSync(join(dir, 'notes.txt'), 'x');
    return dir;
  }

  it('returns valid runs sorted by issue and names malformed files in skipped', async () => {
    const { runs, skipped } = await listIssueRuns(fixtureDir());
    expect(runs.map((r) => r.issue)).toEqual([2, 3, 10]);
    expect(skipped).toEqual(['issue-5.json', 'issue-6.json', 'issue-7.json', 'issue-9.json']);
  });

  it('keeps a zero-padded file name valid when the record issue matches its number', async () => {
    const dir = dirs.makeSync('list-runs-');
    writeFileSync(join(dir, 'issue-007.json'), record(7));
    const { runs, skipped } = await listIssueRuns(dir);
    expect(runs.map((r) => r.issue)).toEqual([7]);
    expect(skipped).toEqual([]);
  });

  it('validates a record against the number of its work key', () => {
    const state = { ...(JSON.parse(record(7)) as IssueRunState), key: workKeyFromIssue(7) };
    expect(isValidIssueRunState(state, workKeyFromIssue(7))).toBe(true);
    expect(isValidIssueRunState(state, workKeyFromIssue(8))).toBe(false);
    expect(isValidIssueRunState(null, workKeyFromIssue(7))).toBe(false);
  });

  it('reads a legacy numeric issue record with work key <n>', async () => {
    const dir = dirs.makeSync('list-runs-legacy-');
    writeFileSync(join(dir, 'issue-42.json'), record(42));

    const read = await readIssueRunState(join(dir, 'issue-42.json'));
    expect(read?.key).toBe('42');
    expect(read?.issue).toBe(42);
    expect((await listIssueRuns(dir)).runs.map((r) => r.key)).toEqual(['42']);
  });

  it('writes the string key and the numeric issue for a numeric key, readable by a pre-#3890 binary', async () => {
    const dir = dirs.makeSync('list-runs-write-');
    const file = runStateFile(dir, workKeyFromIssue(42));
    const returned = await writeIssueRunState(file, fixtureState(dir, { issue: 42, repo: 'o/r' }));
    const raw = readJson(file);
    expect(raw).toMatchObject({ key: '42', issue: 42 });
    expect(typeof raw.startedAt === 'string' && typeof raw.updatedAt === 'string').toBe(true);
    expect(returned).toMatchObject({ key: '42', issue: 42 });
    expect(await readIssueRunState(file)).toMatchObject({ key: '42', issue: 42 });
    expect((await listIssueRuns(dir)).runs.map((r) => r.issue)).toEqual([42]);
  });

  it('persists no numeric issue for a non-numeric key', async () => {
    const dir = dirs.makeSync('list-runs-write-linear-');
    const key = toWorkKey('ON-12');
    const file = runStateFile(dir, key);

    await writeIssueRunState(file, { ...fixtureState(dir, { issue: 0, repo: 'o/r' }), key });

    const raw = readJson(file);
    expect(raw.key).toBe('ON-12');
    expect('issue' in raw).toBe(false);
  });

  it('skips a string-key record whose key disagrees with the file name', async () => {
    const dir = dirs.makeSync('list-runs-mismatch-');
    const { issue: _issue, ...rest } = JSON.parse(record(8)) as Record<string, unknown>;
    writeFileSync(join(dir, 'issue-7.json'), JSON.stringify({ key: '8', ...rest }));

    expect(await listIssueRuns(dir)).toEqual({ runs: [], skipped: ['issue-7.json'] });
  });

  it('returns an empty result for a missing runs dir', async () => {
    const dir = join(dirs.makeSync('list-runs-'), 'nope');
    expect(await listIssueRuns(dir)).toEqual({ runs: [], skipped: [] });
  });

  it('filters by since on startedAt and rejects an invalid since', async () => {
    const dir = fixtureDir();
    const { runs } = await listIssueRuns(dir, { since: new Date('2026-01-03T00:00:00.000Z') });
    expect(runs.map((r) => r.issue)).toEqual([3, 10]);
    await expect(listIssueRuns(dir, { since: new Date('nope') })).rejects.toThrow(RangeError);
  });

  it('uses an injected readRun and rethrows non-ENOENT readdir errors', async () => {
    const dir = fixtureDir();
    const { runs, skipped } = await listIssueRuns(dir, { readRun: async () => null });
    expect(runs).toEqual([]);
    expect(skipped).toHaveLength(7);
    await expect(listIssueRuns(join(dir, 'notes.txt'))).rejects.toThrow();
  });
});

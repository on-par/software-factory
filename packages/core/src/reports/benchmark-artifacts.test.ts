import { workKeyFromIssue } from '../work/work-key.js';
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { createTempDirs } from '@on-par/factory-core/testing';
import { afterEach, describe, expect, it } from 'vitest';

import { DIFF_EXCLUDES } from '../checkers/design-smells.js';
import type { CheckSummary, CostEntry, FactoryEvent } from '../types/index.js';
import type { WorkRequest } from '../work/index.js';
import {
  BENCHMARK_MANIFEST_VERSION,
  buildBenchmarkManifest,
  InvalidArtifactsDirError,
  resolveArtifactsDir,
  writeBenchmarkArtifacts,
} from './benchmark-artifacts.js';

const EXCLUDE = `-- . ${DIFF_EXCLUDES.map((p) => `'${p}'`).join(' ')}`;

const tempDirs = createTempDirs();

afterEach(async () => {
  await tempDirs.cleanup();
});

const checkSummary: CheckSummary = {
  failures: 0,
  passes: 3,
  skips: 0,
  total: 3,
  results: [
    { checker: 'compile', result: 'PASS', details: 'build succeeded' },
    { checker: 'tests', result: 'PASS', details: 'all tests passed' },
    { checker: 'lint', result: 'PASS', details: 'no lint errors' },
  ],
};

const workRequest: WorkRequest = {
  id: 'local-brief:abc123',
  kind: 'local-brief',
  title: 'Add a widget',
  brief: 'Please add a widget that does the thing.',
  acceptanceCriteria: ['the widget exists'],
};

const events: FactoryEvent[] = [
  {
    ts: '2026-07-28T02:27:23.000Z',
    issue: '137',
    type: 'router',
    msg: 'Trying qwen2.5-coder:14b for plan (attempt 1)',
  },
  {
    ts: '2026-07-28T02:28:11.000Z',
    issue: '137',
    type: 'plan',
    msg: 'Plan complete with model qwen2.5-coder:14b, route: codex',
  },
  {
    ts: '2026-07-28T02:28:12.000Z',
    issue: '137',
    type: 'router',
    msg: 'Trying codex-ollama-qwen3.5:9b for build_codex (attempt 1)',
  },
  {
    ts: '2026-07-28T02:29:20.000Z',
    issue: '137',
    type: 'router',
    msg: 'codex-ollama-qwen3.5:9b failed (empty_response) on build_codex',
  },
];

const costs: CostEntry[] = [
  {
    ts: '2026-07-28T02:28:00.000Z',
    issue: '137',
    task: 'plan',
    model: 'qwen2.5-coder:14b',
    inputTokens: 100,
    outputTokens: 50,
    cost: 0.01,
  },
  {
    ts: '2026-07-28T02:29:00.000Z',
    issue: '137',
    task: 'build_codex',
    model: 'codex-ollama-qwen3.5:9b',
    inputTokens: 200,
    outputTokens: 80,
    cost: 0.02,
  },
];

describe('resolveArtifactsDir', () => {
  it('creates a missing nested directory and returns the absolute path', async () => {
    const nested = join(await tempDirs.make('factory-artifacts-'), 'nested', 'dir');

    const resolved = resolveArtifactsDir(nested);

    expect(resolved).toBe(nested);
    expect(statSync(nested).isDirectory()).toBe(true);
  });

  it('throws InvalidArtifactsDirError on an empty string', () => {
    expect(() => resolveArtifactsDir('')).toThrow(InvalidArtifactsDirError);
    expect(() => resolveArtifactsDir('   ')).toThrow(InvalidArtifactsDirError);
  });

  it('throws InvalidArtifactsDirError when the path exists as a regular file', async () => {
    const filePath = join(await tempDirs.make('factory-artifacts-'), 'not-a-dir');
    writeFileSync(filePath, 'hello');

    expect(() => resolveArtifactsDir(filePath)).toThrow(InvalidArtifactsDirError);
    expect(() => resolveArtifactsDir(filePath)).toThrow(/is not a directory/);
  });
});

describe('buildBenchmarkManifest', () => {
  it('assembles a success manifest with phases, model attempts, cost totals, and checker', () => {
    const manifest = buildBenchmarkManifest(
      {
        issue: workKeyFromIssue(137),
        artifactsDir: '/tmp/artifacts',
        eventsFile: '/tmp/events.ndjson',
        costsFile: '/tmp/costs.jsonl',
        startedAt: '2026-07-28T02:27:00.000Z',
        outcome: 'ready',
        workspace: '/workspace',
        branch: 'local-test/137-widget',
        specPath: '/workspace/.factory/plans/issue-137.md',
        route: 'codex',
        request: workRequest,
        checkSummary,
        reworkRounds: 0,
      },
      {
        endedAt: '2026-07-28T02:30:00.000Z',
        events,
        costs,
        changedFiles: ['M src/widget.ts'],
        diffStat: 'src/widget.ts | 4 ++++',
        diffBase: 'origin/main...HEAD',
      },
    );

    expect(manifest.manifestVersion).toBe(BENCHMARK_MANIFEST_VERSION);
    expect(manifest.run.issue).toBe(137);
    expect(typeof manifest.run.issue).toBe('number');
    expect(manifest.run).toMatchObject({
      issue: 137,
      profile: 'local-only',
      outcome: 'ready',
      workspace: '/workspace',
      branch: 'local-test/137-widget',
      route: 'codex',
      elapsedMs: 180_000,
    });
    expect(manifest.phases).toEqual({ plan: 'ok', build: 'ok', check: 'ok', ship: 'skipped' });
    expect(manifest.modelAttempts).toEqual([
      { model: 'qwen2.5-coder:14b', task: 'plan', attempt: '1' },
      { model: 'codex-ollama-qwen3.5:9b', task: 'build_codex', attempt: '1' },
      { model: 'codex-ollama-qwen3.5:9b', task: 'build_codex', attempt: '?', reason: 'empty_response' },
    ]);
    expect(manifest.cost).toEqual({
      totalUsd: 0.03,
      inputTokens: 300,
      outputTokens: 130,
      entries: costs,
    });
    expect(manifest.git).toEqual({
      changedFiles: ['M src/widget.ts'],
      diffStat: 'src/widget.ts | 4 ++++',
      diffBase: 'origin/main...HEAD',
    });
    expect(manifest.checker).toEqual(checkSummary);
    expect(manifest.failure).toBeUndefined();
    expect(manifest.request).toEqual(workRequest);
    expect(manifest.artifacts).toMatchObject({
      manifest: 'manifest.json',
      request: 'request.json',
      events: 'events.ndjson',
      diff: 'diff.patch',
    });
  });

  it('marks the failed phase and later worker phases as skipped, and records the typed failure', () => {
    const manifest = buildBenchmarkManifest(
      {
        issue: workKeyFromIssue(138),
        artifactsDir: '/tmp/artifacts',
        eventsFile: '/tmp/events.ndjson',
        costsFile: '/tmp/costs.jsonl',
        startedAt: '2026-07-28T02:27:00.000Z',
        outcome: 'failed',
        workspace: '/workspace',
        failure: { phase: 'build', reason: 'fail', message: 'build escalated: unknown' },
      },
      {
        endedAt: '2026-07-28T02:29:00.000Z',
        events: [],
        costs: [],
        changedFiles: [],
        diffStat: '',
        diffBase: 'none',
      },
    );

    expect(manifest.phases).toEqual({ plan: 'ok', build: 'failed', check: 'skipped', ship: 'skipped' });
    expect(manifest.failure).toEqual({ phase: 'build', reason: 'fail', message: 'build escalated: unknown' });
    expect(manifest.artifacts.events).toBe('events.ndjson');
    expect(manifest.checker).toBeUndefined();
  });
});

describe('writeBenchmarkArtifacts', () => {
  const SHA = 'a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4e5f6a1b2';
  const line = (o: Record<string, unknown>) => JSON.stringify(o);
  const cost = (ts: string, issue: string, c: number) =>
    line({ ts, issue, task: 'plan', model: 'x', inputTokens: 10, outputTokens: 5, cost: c });

  async function setup() {
    const tmpDir = await tempDirs.make('factory-artifacts-');
    const eventsFile = join(tmpDir, 'events.ndjson');
    const costsFile = join(tmpDir, 'costs.jsonl');
    const artifactsDir = join(tmpDir, 'artifacts');
    const workspace = join(tmpDir, 'workspace');
    mkdirSync(workspace);
    mkdirSync(artifactsDir);
    writeFileSync(
      eventsFile,
      [
        line({
          ts: '2026-07-28T02:27:23.000Z',
          issue: '137',
          type: 'router',
          msg: 'Trying model for plan (attempt 1)',
        }),
        line({ ts: '2026-07-28T02:28:11.000Z', issue: '137', type: 'ready', msg: 'PR #200 ready for review' }),
        line({ ts: '2026-07-28T02:28:11.000Z', issue: '999', type: 'ready', msg: 'other issue event' }),
      ].join('\n'),
    );
    writeFileSync(
      costsFile,
      [
        cost('2026-07-28T02:00:00.000Z', '137', 100),
        cost('2026-07-28T02:28:00.000Z', '137', 0.01),
        cost('2026-07-28T02:28:30.000Z', '999', 0.5),
      ].join('\n'),
    );
    return { eventsFile, costsFile, artifactsDir, workspace };
  }

  type Git = Partial<Record<'status' | 'stat' | 'patch' | 'names' | 'worktree', string>>;
  const gitRun = (base: string, git: Git) => async (command: string) => {
    const table: Record<string, string | undefined> = {
      [`git status --short ${EXCLUDE}`]: git.status,
      [`git diff --stat ${base} ${EXCLUDE}`]: git.stat,
      [`git diff ${base} ${EXCLUDE}`]: git.patch,
      [`git diff --name-status ${base} ${EXCLUDE}`]: git.names,
      [`git diff ${EXCLUDE}`]: git.worktree,
    };
    if (!(command in table)) throw new Error(`unexpected command: ${command}`);
    return { stdout: table[command] ?? '', stderr: '' };
  };

  async function write(
    extra: Partial<Parameters<typeof writeBenchmarkArtifacts>[0]>,
    run: (command: string) => Promise<{ stdout: string; stderr: string }>,
  ) {
    const paths = await setup();
    const result = await writeBenchmarkArtifacts(
      {
        issue: workKeyFromIssue(137),
        ...paths,
        startedAt: '2026-07-28T02:27:00.000Z',
        outcome: 'ready',
        ...extra,
      },
      { now: () => new Date('2026-07-28T02:30:00.000Z'), run },
    );
    const read = (name: string) => readFileSync(join(paths.artifactsDir, name), 'utf-8');
    return { result, read, artifactsDir: paths.artifactsDir };
  }

  it('writes manifest.json, request.json, events.ndjson, and diff.patch with fixed names', async () => {
    const { result, read, artifactsDir } = await write(
      { request: workRequest },
      gitRun('origin/main...HEAD', {
        status: 'M widget.ts\n',
        stat: 'widget.ts | 2 ++\n',
        patch: 'diff --git a/widget.ts b/widget.ts\n',
        names: 'M\twidget.ts\n',
      }),
    );

    for (const name of ['manifest.json', 'request.json', 'events.ndjson', 'diff.patch']) {
      expect(existsSync(join(artifactsDir, name))).toBe(true);
    }
    const manifestOnDisk = JSON.parse(readFileSync(result.manifestPath, 'utf-8'));
    expect(manifestOnDisk).toEqual(result.manifest);
    expect(manifestOnDisk.manifestVersion).toBe(1);
    expect(manifestOnDisk.cost.totalUsd).toBeCloseTo(0.01);

    const eventsOnDisk = read('events.ndjson')
      .trim()
      .split('\n')
      .map((l) => JSON.parse(l));
    expect(eventsOnDisk).toHaveLength(2);
    expect(eventsOnDisk.every((e: any) => e.issue === '137')).toBe(true);
    expect(JSON.parse(read('request.json'))).toEqual(workRequest);
    expect(read('diff.patch')).toContain('diff --git a/widget.ts b/widget.ts');
  });

  it('writes an empty request.json object when no request is provided', async () => {
    const { read } = await write(
      { outcome: 'failed', failure: { phase: 'check', reason: 'fail', message: 'boom' } },
      async () => ({ stdout: '', stderr: '' }),
    );
    expect(JSON.parse(read('request.json'))).toEqual({});
  });

  it('uses the captured diffBase SHA when origin/main cannot be resolved', async () => {
    const fallback = gitRun(`${SHA}..HEAD`, {
      stat: 'app.py | 1 +\n',
      patch: 'diff --git a/app.py b/app.py\n--- a/app.py\n+++ b/app.py\ndiff --git a/README.md b/README.md\n',
      names: 'M\tapp.py\n',
    });
    const { result, read } = await write({ diffBase: SHA }, async (command) => {
      if (command.includes('origin/main')) throw new Error('unknown revision origin/main');
      return fallback(command);
    });

    expect(result.manifest.git.diffBase).toBe(SHA);
    expect(result.manifest.git.diffStat).toBe('app.py | 1 +');
    expect(read('diff.patch')).toContain('app.py');
    expect(read('diff.patch')).toContain('README.md');
  });

  it('keeps origin/main as the diffBase precedent over a captured SHA', async () => {
    const { result } = await write(
      { diffBase: SHA },
      gitRun('origin/main...HEAD', { stat: 'widget.ts | 2 ++\n', names: 'M\twidget.ts\n' }),
    );
    expect(result.manifest.git.diffBase).toBe('origin/main...HEAD');
  });

  it('falls back to diffBase none and empty git fields when all git commands throw', async () => {
    const { result } = await write({ diffBase: SHA }, async () => {
      throw new Error('git not available');
    });
    expect(result.manifest.git).toEqual({ changedFiles: [], diffStat: '', diffBase: 'none' });
  });

  it('merges uncommitted working-tree hunks into diff.patch after the committed range', async () => {
    const { read } = await write(
      {},
      gitRun('origin/main...HEAD', {
        patch: 'diff --git a/README.md b/README.md\n+committed hunk\n',
        worktree: 'diff --git a/app.py b/app.py\n+uncommitted hunk\n',
      }),
    );
    const diffOnDisk = read('diff.patch');
    expect(diffOnDisk).toContain('+uncommitted hunk');
    expect(diffOnDisk.indexOf('+committed hunk')).toBeGreaterThanOrEqual(0);
    expect(diffOnDisk.indexOf('+committed hunk')).toBeLessThan(diffOnDisk.indexOf('+uncommitted hunk'));
  });

  it('merges uncommitted changed-file paths into manifest.git.changedFiles without duplicating committed paths', async () => {
    const { result } = await write(
      {},
      gitRun('origin/main...HEAD', { status: 'M app.py\n', names: 'M\tREADME.md\nM\tapp.py\n' }),
    );
    expect(result.manifest.git.changedFiles.slice().sort()).toEqual(['README.md', 'app.py']);
  });
});

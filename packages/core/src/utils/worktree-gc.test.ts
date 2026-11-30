import {
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { basename, join } from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import { createTempDirs } from '../harness/temp-dir.js';
import { claimExpiresLabel } from '../queue/github-queue.js';
import { fakeOctokit } from '../test-support/index.js';
import { findCredentialFiles, scrubFile, zeroFill } from '../worktree/worktree-gc-scrub.js';
import { formatGcReport, IssueWarnDedup, parseWorktreeList, sweepWorktrees } from './worktree-gc.js';
import type { SweepDeps } from './worktree-gc.js';
import { countUnpushedCommits, isWorktreeClean } from './worktree-gc.js';

const tmp = createTempDirs();
afterEach(() => tmp.cleanup());

describe('parseWorktreeList', () => {
  it('parses main, branch, and detached worktree entries, tolerating trailing blank lines', () => {
    const porcelain = `worktree /repo/main\nHEAD abc123\nbranch refs/heads/main\n\nworktree /repo/main-factory-ship-it-5\nHEAD def456\nbranch refs/heads/factory/5-feature\n\nworktree /repo/main-factory-ship-it-6\nHEAD ghi789\ndetached\n\n\n\n`;
    expect(parseWorktreeList(porcelain)).toEqual([
      { path: '/repo/main', head: 'abc123', branch: 'main' },
      { path: '/repo/main-factory-ship-it-5', head: 'def456', branch: 'factory/5-feature' },
      { path: '/repo/main-factory-ship-it-6', head: 'ghi789', branch: null },
    ]);
  });
});

describe('findCredentialFiles / zeroFill / scrubFile', () => {
  const outsideKey = () => {
    const target = join(tmp.makeSync('gc-outside-'), 'id_ed25519');
    writeFileSync(target, 'PRIVATE KEY');
    return target;
  };

  it('finds exactly the credential files, zero-fills, and scrubs them', () => {
    const dir = tmp.makeSync('gc-');
    const creds = ['.env', '.env.local', '.npmrc', '.git-credentials', join('.claude', 'creds', 'token.json')];
    mkdirSync(join(dir, '.claude', 'creds'), { recursive: true });
    mkdirSync(join(dir, 'src'), { recursive: true });
    for (const f of creds) writeFileSync(join(dir, f), 'SECRET=1');
    writeFileSync(join(dir, 'src', 'app.ts'), 'export const x = 1;');
    expect(findCredentialFiles(dir).sort()).toEqual(creds.map((f) => join(dir, f)).sort());

    const envPath = join(dir, '.env');
    const originalSize = statSync(envPath).size;
    zeroFill(envPath);
    const zeroed = readFileSync(envPath);
    expect(zeroed.length).toBe(originalSize);
    expect(zeroed.every((b) => b === 0)).toBe(true);
    scrubFile(envPath);
    expect(existsSync(envPath)).toBe(false);
  });

  it('zeroFill refuses to follow a symlink and leaves the target untouched', () => {
    const target = outsideKey();
    const link = join(tmp.makeSync('gc-'), '.env');
    symlinkSync(target, link);
    expect(() => zeroFill(link)).toThrow();
    expect(readFileSync(target, 'utf8')).toBe('PRIVATE KEY');
  });

  it('scrubFile removes a symlink swapped in after the walk without touching its target', () => {
    const target = outsideKey();
    const dir = tmp.makeSync('gc-');
    const envPath = join(dir, '.env');
    writeFileSync(envPath, 'SECRET=1');
    expect(findCredentialFiles(dir)).toEqual([envPath]);
    rmSync(envPath);
    symlinkSync(target, envPath);
    scrubFile(envPath);
    expect(() => lstatSync(envPath)).toThrow();
    expect(readFileSync(target, 'utf8')).toBe('PRIVATE KEY');
  });

  it('does not walk a .claude symlink that points outside the worktree', () => {
    const dir = tmp.makeSync('gc-');
    const outside = tmp.makeSync('gc-outside-');
    writeFileSync(join(outside, 'credentials.json'), '{"token":"abc"}');
    symlinkSync(outside, join(dir, '.claude'));
    expect(findCredentialFiles(dir)).toEqual([]);
  });
});

type Rules = Record<string, string | Error>;
type Lane = [path: string, branch: string | null, head?: string];
type Logs = Array<[string, string]>;
type Reply<T> = T | Error | ((n: number) => T);

const ORIGIN = 'rev-parse --verify origin/main';
const ANC = 'merge-base --is-ancestor';
const LS = 'ls-remote';
const TRACK = 'rev-parse --verify --quiet';
const REFLOG = 'reflog show';
const CFG = 'config --get';
const STATUS = 'status --porcelain';
const fail = new Error('exit 1');
const DAY = 24 * 60 * 60 * 1000;
const REPO = 'owner/example-app';
const MERGED: Rules = { [ORIGIN]: 'aaa\n', [ANC]: '', [TRACK]: 'bbb\n' };
const LIVE: Rules = { [ANC]: fail, [LS]: 'bbb\trefs/heads/x\n' };
const GONE: Rules = { [ANC]: fail, [LS]: '' };
const NO_LOCAL: Rules = { [ORIGIN]: 'aaa\n', [TRACK]: fail, [REFLOG]: fail, [CFG]: fail };
const MERGED_PR = [{ number: 1, state: 'closed', merged_at: '2026-08-14T00:00:00Z' }];
const CLOSED_PR = [{ number: 1, state: 'closed', merged_at: null }];
const OPEN_PR = [{ number: 1, state: 'open' }];
const PARKED = { state: 'open', labels: [{ name: 'factory:parked' }] };
const CLOSED_ISSUE = { state: 'closed', labels: [] };
const httpError = (message: string, status: number) => Object.assign(new Error(message), { status });
const notFound = (): never => {
  throw httpError('Not Found', 404);
};
const warned = (logs: Logs, re: RegExp) => logs.some(([type, msg]) => type === 'warn' && re.test(msg));

const answer = <T>(reply: Reply<T>, n: number): T => {
  if (reply instanceof Error) throw reply;
  return typeof reply === 'function' ? (reply as (n: number) => T)(n) : reply;
};

describe('sweepWorktrees', () => {
  let parentDir: string;
  let root: string;

  function setup() {
    parentDir = tmp.makeSync('gc-parent-');
    root = join(parentDir, 'repo');
    mkdirSync(root, { recursive: true });
  }

  function makeWt(suffix: string, ageMs?: number, git = true): string {
    const path = join(parentDir, `${basename(root)}-${suffix}`);
    mkdirSync(path, { recursive: true });
    if (!git) return path;
    writeFileSync(join(path, '.git'), 'gitdir: /somewhere');
    if (ageMs !== undefined) {
      const past = new Date(Date.now() - ageMs);
      utimesSync(join(path, '.git'), past, past);
    }
    return path;
  }

  function runner(lanes: () => Lane[], rules: Rules = {}) {
    const commands: string[] = [];
    const runCommand = async (cmd: string) => {
      commands.push(cmd);
      if (cmd === 'git worktree list --porcelain') {
        const rows = [[root, 'main', 'aaa'] as Lane, ...lanes()];
        const stdout = rows
          .map(([p, b, h]) => `worktree ${p}\nHEAD ${h ?? 'bbb'}\n${b ? `branch refs/heads/${b}` : 'detached'}\n\n`)
          .join('');
        return { stdout };
      }
      for (const [key, value] of Object.entries(rules)) {
        if (!cmd.includes(key)) continue;
        if (value instanceof Error) throw value;
        return { stdout: value };
      }
      return { stdout: '' };
    };
    return { commands, runCommand };
  }

  function sweepOctokit(
    prs: Reply<Array<Record<string, unknown>>> = [],
    issue: Reply<Record<string, unknown>> = { state: 'open', labels: [] },
  ) {
    const pullsParams: unknown[] = [];
    const issueParams: unknown[] = [];
    const { octokit } = fakeOctokit({
      'pulls.list': async (p: unknown) => (pullsParams.push(p), { data: answer(prs, 0) }),
      'issues.get': async (p: { issue_number: number }) => (
        issueParams.push(p),
        { data: answer(issue, p.issue_number) }
      ),
    });
    return { octokit: octokit as NonNullable<SweepDeps['octokit']>, pullsParams, issueParams };
  }

  interface Case {
    rules?: Rules;
    branch?: string | null;
    head?: string;
    ageMs?: number;
    ttlDays?: number;
    prs?: Reply<Array<Record<string, unknown>>>;
    issue?: Reply<Record<string, unknown>>;
    noRepo?: boolean;
    dryRun?: boolean;
    git?: boolean;
    extra?: Partial<SweepDeps>;
  }

  async function sweepOne(c: Case = {}) {
    setup();
    const branch = c.branch === undefined ? 'factory/5-feature' : c.branch;
    const n = branch?.match(/\/([^-/]+)-/)?.[1] ?? '5';
    const wt = makeWt(`factory-ship-it-${n}`, c.ageMs, c.git);
    const { commands, runCommand } = runner(() => [[wt, branch, c.head]], c.rules);
    const gh = c.prs === undefined ? undefined : sweepOctokit(c.prs, c.issue);
    const logs: Logs = [];
    const repo = gh && !c.noRepo ? { repo: REPO } : {};
    const report = await sweepWorktrees(
      { repoRoot: root, ttlDays: c.ttlDays ?? 7, dryRun: c.dryRun, ...repo },
      { runCommand, octokit: gh?.octokit, log: (type, msg) => logs.push([type, msg]), ...c.extra },
    );
    return { report, commands, wt, logs, gh, branch };
  }

  const branchDeletedAfterPrune = (commands: string[], branch: string) => {
    const pruneIdx = commands.indexOf('git worktree prune');
    expect(pruneIdx).toBeGreaterThan(-1);
    expect(commands.indexOf(`git branch -D '${branch}'`)).toBeGreaterThan(pruneIdx);
  };
  const ran = (commands: string[], s: string) => commands.some((c) => c.includes(s));

  it.each<[string, Case, string]>([
    ['live remote branch and unmerged head', { rules: LIVE }, 'kept'],
    ['within a larger TTL window', { rules: LIVE, ageMs: 8 * DAY, ttlDays: 30 }, 'kept'],
    [
      'HEAD still origin/main even when --is-ancestor succeeds',
      { head: 'aaa', rules: { [ORIGIN]: 'aaa\n', [ANC]: '', [LS]: '' } },
      'kept',
    ],
    [
      'never-pushed lane from an older origin/main ancestor',
      { rules: { [ORIGIN]: 'ccc\n', [ANC]: '', [LS]: '' } },
      'kept',
    ],
    ['origin/main cannot be resolved', { rules: { [ORIGIN]: fail, [ANC]: '', [LS]: '' } }, 'kept'],
    ['parked before SHIP with commits never pushed', { rules: { [ORIGIN]: 'aaa\n', ...GONE } }, 'kept'],
    [
      'branch.merge auto-set to refs/heads/main is not push evidence',
      { rules: { [ORIGIN]: 'aaa\n', ...GONE, [TRACK]: fail, [REFLOG]: '', [CFG]: 'refs/heads/main\n' } },
      'kept',
    ],
    ['dirty worktree on the local fallback path', { rules: { ...MERGED, [STATUS]: ' M ship.ts\n' } }, 'kept'],
    [
      'origin-ref reflog entry is prior-push evidence',
      { rules: { ...GONE, [TRACK]: fail, [REFLOG]: 'bbb refs/remotes/origin/factory/5-feature@{0}: fetch\n' } },
      'remote-gone',
    ],
    [
      'configured upstream is prior-push evidence',
      { rules: { ...GONE, [TRACK]: fail, [REFLOG]: '', [CFG]: 'refs/heads/factory/5-feature\n' } },
      'remote-gone',
    ],
    ['open PR beats local merged evidence', { prs: OPEN_PR, rules: MERGED }, 'kept'],
    ['closed PR with the remote branch gone', { prs: CLOSED_PR, rules: GONE }, 'remote-gone'],
    [
      'closed PR of a claimed issue with a live branch',
      { prs: CLOSED_PR, issue: { state: 'open', labels: ['factory:claimed-by:lane-24'] }, rules: LIVE },
      'kept',
    ],
    [
      'closed PR whose HEAD is an ancestor of origin/main',
      { prs: CLOSED_PR, rules: { [ORIGIN]: 'bbb\n', [ANC]: '' } },
      'merged',
    ],
    ['GitHub query throws: local evidence', { prs: fail, rules: MERGED }, 'merged'],
    ['no PR for the branch: local evidence', { prs: [], rules: MERGED }, 'merged'],
    [
      'GitHub-merged with uncommitted tracked changes',
      { prs: MERGED_PR, rules: { [ORIGIN]: 'aaa\n', [STATUS]: ' M ship.ts\n' } },
      'kept',
    ],
    [
      'GitHub-merged when the cleanliness probe fails',
      { branch: 'factory/28b-x', prs: MERGED_PR, rules: { [STATUS]: fail } },
      'kept',
    ],
    ['open unlabeled issue with an open PR (ADR-0027)', { prs: OPEN_PR }, 'kept'],
    [
      'dirty worktree even when its issue is parked',
      { prs: OPEN_PR, issue: PARKED, rules: { [STATUS]: ' M ship.ts\n' } },
      'kept',
    ],
  ])('%s → %s', async (_name, c, expected) => {
    const { report, wt } = await sweepOne(c);
    if (expected === 'kept') {
      expect(report.removed).toHaveLength(0);
      expect(report.kept).toBe(1);
      expect(existsSync(wt)).toBe(true);
    } else {
      expect(report.removed).toHaveLength(1);
      expect(report.removed[0].reason).toBe(expected);
    }
  });

  it('reaps both a legacy sibling worktree and one under the shared worktree root (#1758)', async () => {
    setup();
    const legacy = makeWt('factory-ship-it-5');
    const shared = join(parentDir, 'home', '.factory', 'worktrees', 'o', 'r', `${basename(root)}-factory-ship-it-6`);
    mkdirSync(shared, { recursive: true });
    writeFileSync(join(shared, '.git'), 'gitdir: /somewhere');
    const { runCommand } = runner(
      () => [
        [legacy, 'factory/5-a'],
        [shared, 'factory/6-b', 'ccc'],
      ],
      { [ORIGIN]: 'aaa\n', [TRACK]: 'bbb\n' },
    );
    const report = await sweepWorktrees({ repoRoot: root, ttlDays: 7 }, { runCommand });
    expect(report.removed.map((r) => r.path).sort()).toEqual([legacy, shared].sort());
  });

  it('never touches the main or non-factory-named worktrees, and skips resolving origin/main', async () => {
    setup();
    const other = join(parentDir, 'some-other-worktree');
    mkdirSync(other);
    writeFileSync(join(other, '.git'), 'gitdir: /somewhere');
    const { commands, runCommand } = runner(() => [[other, 'unrelated']]);
    const report = await sweepWorktrees({ repoRoot: root, ttlDays: 7 }, { runCommand });
    expect(report.removed).toHaveLength(0);
    expect(report.kept).toBe(0);
    expect(ran(commands, 'worktree remove')).toBe(false);
    expect(ran(commands, ORIGIN)).toBe(false);
  });

  it('removes a merged worktree: scrubs credentials, prunes, then deletes the branch', async () => {
    setup();
    const wt = makeWt('factory-ship-it-5');
    writeFileSync(join(wt, '.env'), 'SECRET=1');
    const { commands, runCommand } = runner(() => [[wt, 'factory/5-feature']], MERGED);
    const report = await sweepWorktrees({ repoRoot: root, ttlDays: 7 }, { runCommand });
    expect(report.removed).toHaveLength(1);
    expect(report.removed[0]).toMatchObject({
      reason: 'merged',
      branchDeleted: true,
      scrubbedFiles: [join(wt, '.env')],
    });
    expect(existsSync(join(wt, '.env'))).toBe(false);
    expect(ran(commands, 'worktree remove')).toBe(true);
    branchDeletedAfterPrune(commands, 'factory/5-feature');
  });

  it('classifies and deletes the branch of a remote-gone worktree', async () => {
    const { report, commands, branch } = await sweepOne({ rules: { ...GONE, [TRACK]: 'bbb\n' } });
    expect(report.removed[0]).toMatchObject({ reason: 'remote-gone', branchDeleted: true });
    branchDeletedAfterPrune(commands, branch!);
  });

  it('classifies ttl-expired over a live branch and keeps that branch', async () => {
    const { report, commands } = await sweepOne({ rules: LIVE, ageMs: 8 * DAY, extra: { now: () => Date.now() } });
    expect(report.removed).toHaveLength(1);
    expect(report.removed[0]).toMatchObject({ reason: 'ttl-expired', branchDeleted: false });
    expect(ran(commands, 'git branch -D')).toBe(false);
  });

  it('treats lane worktrees on the resolved prefix as candidates, not manual or legacy ship-it branches', async () => {
    setup();
    const newWt = makeWt('factory-factory-21');
    const legacyWt = makeWt('ship-it-22');
    const manualWt = makeWt('scratch');
    const { runCommand } = runner(
      () => [
        [newWt, 'factory/21-feature'],
        [legacyWt, 'ship-it/22-feature'],
        [manualWt, 'manual/5-x'],
      ],
      MERGED,
    );
    const report = await sweepWorktrees({ repoRoot: root, ttlDays: 7, branchPrefix: 'factory' }, { runCommand });
    expect(report.removed.map((r) => r.path)).toEqual([newWt]);
    expect(existsSync(manualWt)).toBe(true);
  });

  it('dry-run reports candidates without mutating anything', async () => {
    setup();
    const wt = makeWt('factory-ship-it-10');
    writeFileSync(join(wt, '.env'), 'SECRET=1');
    const { commands, runCommand } = runner(() => [[wt, 'factory/10-feature']], MERGED);
    const report = await sweepWorktrees({ repoRoot: root, ttlDays: 7, dryRun: true }, { runCommand });
    expect(report.dryRun).toBe(true);
    expect(report.removed).toHaveLength(1);
    expect(report.removed[0].scrubbedFiles).toEqual([]);
    expect(ran(commands, 'worktree remove')).toBe(false);
    expect(ran(commands, 'git worktree prune')).toBe(false);
    expect(existsSync(join(wt, '.env'))).toBe(true);
  });

  it('falls back to rmSync when git worktree remove fails', async () => {
    const { report, wt } = await sweepOne({ rules: { ...MERGED, 'worktree remove': new Error('remove failed') } });
    expect(report.removed).toHaveLength(1);
    expect(existsSync(wt)).toBe(false);
  });

  it('keeps a worktree whose .git cannot be stat-ed and logs a warning', async () => {
    const { report, wt, logs } = await sweepOne({ git: false, rules: { [ORIGIN]: 'aaa\n', ...LIVE } });
    expect(report.removed).toHaveLength(0);
    expect(report.kept).toBe(1);
    expect(logs.some(([type, msg]) => type === 'warn' && msg.includes(join(wt, '.git')))).toBe(true);
  });

  it('never probes for push evidence on a detached worktree', async () => {
    const { report, commands } = await sweepOne({ branch: null, rules: { [ORIGIN]: 'aaa\n', [ANC]: '' } });
    expect(report.removed).toHaveLength(0);
    expect(report.kept).toBe(1);
    expect([TRACK, CFG, REFLOG].some((s) => ran(commands, s))).toBe(false);
  });

  it('warns and does not fail the sweep when git branch -D fails', async () => {
    const { report, logs } = await sweepOne({
      rules: { ...MERGED, 'git branch -D': new Error('branch is checked out') },
    });
    expect(report.removed[0]).toMatchObject({ reason: 'merged', branchDeleted: false });
    expect(warned(logs, /git branch -D failed/)).toBe(true);
  });

  describe('with GitHub PR evidence', () => {
    it('removes a merged-PR worktree with zero local push evidence, never probing locally', async () => {
      const { report, commands, gh } = await sweepOne({ branch: 'factory/21-merged', prs: MERGED_PR, rules: NO_LOCAL });
      expect(report.removed[0].reason).toBe('merged');
      expect(gh!.pullsParams).toEqual([
        { owner: 'owner', repo: 'example-app', state: 'all', head: 'owner:factory/21-merged' },
      ]);
      expect([TRACK, REFLOG, CFG].some((s) => ran(commands, s))).toBe(false);
    });

    it('uses local evidence when octokit is present but no repo is given', async () => {
      const { report, gh } = await sweepOne({ branch: 'factory/28c-x', prs: MERGED_PR, noRepo: true, rules: MERGED });
      expect(gh!.pullsParams).toEqual([]);
      expect(report.removed[0].reason).toBe('merged');
    });

    it('quarantines (never removes) a closed-not-merged, unclaimed-issue worktree even with a live remote branch', async () => {
      const { report, commands, wt } = await sweepOne({ branch: 'factory/200-live', prs: CLOSED_PR, rules: LIVE });
      expect(report.removed[0]).toMatchObject({ reason: 'no-active-claim', action: 'quarantine' });
      expect(ran(commands, 'worktree remove')).toBe(false);
      expect(ran(commands, 'branch -D')).toBe(false);
      expect(commands.some((c) => c.includes('worktree move') && c.includes(wt))).toBe(true);
    });

    it('tears down a candidate microVM via the injected sandbox before removing its worktree', async () => {
      const order: string[] = [];
      const sandbox = {
        runtime: 'docker-sandbox' as const,
        authPaths: [],
        allowHosts: [],
        exec: async (cmd: string) => (order.push(`sbx:${cmd}`), { stdout: '', stderr: '' }),
        isAvailable: () => true,
      };
      setup();
      const wt = makeWt('factory-ship-it-8');
      const { runCommand } = runner(() => [[wt, 'factory/8-feature']], MERGED);
      const recording = async (cmd: string) => (order.push(cmd), runCommand(cmd));
      const report = await sweepWorktrees({ repoRoot: root, ttlDays: 7 }, { runCommand: recording, sandbox });
      expect(report.removed).toHaveLength(1);
      const sbxRm = order.findIndex((c) => c.startsWith('sbx:') && c.includes('sbx rm --force'));
      expect(sbxRm).toBeGreaterThan(-1);
      expect(order.findIndex((c) => !c.startsWith('sbx:') && c.includes('worktree remove'))).toBeGreaterThan(sbxRm);
    });
  });

  describe('issue disposition (#1007)', () => {
    it('reaps a clean parked-issue worktree despite an open PR and deletes the branch on PR evidence', async () => {
      const { report, commands, gh } = await sweepOne({ branch: 'factory/41-parked', prs: OPEN_PR, issue: PARKED });
      expect(report.removed[0]).toMatchObject({ reason: 'issue-parked', branchDeleted: true });
      expect(commands).toContain("git branch -D 'factory/41-parked'");
      expect(gh!.issueParams).toEqual([{ owner: 'owner', repo: 'example-app', issue_number: 41 }]);
    });

    it('reaps a clean closed-issue worktree but keeps its never-pushed branch', async () => {
      const { report, commands } = await sweepOne({
        branch: 'factory/42-closed',
        prs: [],
        issue: CLOSED_ISSUE,
        rules: GONE,
      });
      expect(report.removed[0]).toMatchObject({ reason: 'issue-closed', branchDeleted: false });
      expect(ran(commands, 'git branch -D')).toBe(false);
    });

    it('warns and falls back to the PR-state rules when the issue query throws', async () => {
      const { report, logs } = await sweepOne({
        branch: 'factory/45-x',
        prs: OPEN_PR,
        issue: new Error('rate limited'),
      });
      expect(report.removed).toHaveLength(0);
      expect(report.kept).toBe(1);
      expect(warned(logs, /issue query failed for #45/)).toBe(true);
    });

    async function sweepLanes(
      lanes: Lane[],
      prs: Reply<Array<Record<string, unknown>>>,
      issue: Reply<Record<string, unknown>>,
      extra: Partial<SweepDeps> & { branchPrefix?: string } = {},
    ) {
      const { runCommand } = runner(() => lanes);
      const gh = sweepOctokit(prs, issue);
      const logs: Logs = [];
      const { branchPrefix, ...deps } = extra;
      const report = await sweepWorktrees(
        { repoRoot: root, ttlDays: 7, repo: REPO, branchPrefix },
        { runCommand, octokit: gh.octokit, log: (type, msg) => logs.push([type, msg]), ...deps },
      );
      return { report, gh, logs };
    }

    it('admits a legacy <repo>-ship-it-<n> path on a lane branch but never a manual worktree', async () => {
      setup();
      const legacy = makeWt('ship-it-9');
      const manual = makeWt('manual-x');
      const { report, gh } = await sweepLanes(
        [
          [legacy, 'factory/9-x'],
          [manual, 'manual/foo', 'ccc'],
        ],
        [{ number: 3, state: 'open' }],
        PARKED,
      );
      expect(report.removed).toHaveLength(1);
      expect(report.removed[0]).toMatchObject({ path: legacy, reason: 'issue-parked' });
      expect(report.kept).toBe(0);
      expect(existsSync(manual)).toBe(true);
      expect(gh.issueParams).toHaveLength(1);
    });

    it('memoizes the issue probe across two worktrees of the same issue', async () => {
      setup();
      const lanes: Lane[] = [
        [makeWt('factory-ship-it-46'), 'factory/46-x'],
        [makeWt('ship-it-46'), 'factory/46-y', 'ccc'],
      ];
      const { report, gh } = await sweepLanes(lanes, OPEN_PR, CLOSED_ISSUE);
      expect(report.removed).toHaveLength(2);
      expect(gh.issueParams).toHaveLength(1);
    });

    it('honors a custom branch prefix when parsing lane issue numbers', async () => {
      setup();
      const { report, gh } = await sweepLanes([[makeWt('factory-lane-47'), 'lane/47-custom']], OPEN_PR, CLOSED_ISSUE, {
        branchPrefix: 'lane',
      });
      expect(report.removed[0].reason).toBe('issue-closed');
      expect(gh.issueParams).toEqual([{ owner: 'owner', repo: 'example-app', issue_number: 47 }]);
    });

    describe('issue-query-failure warn dedup (#1354)', () => {
      const full = (n: number) => new RegExp(`issue query failed for #${n} \\(Not Found\\)`);

      it('suppresses the repeated warning across loop iterations, with a one-line count summary', async () => {
        setup();
        const wt = makeWt('factory-ship-it-9678562');
        const issueWarnDedup = new IssueWarnDedup();
        const logsFor = async () =>
          (await sweepLanes([[wt, 'factory/9678562-ghost']], [], notFound, { issueWarnDedup })).logs;
        expect(warned(await logsFor(), full(9678562))).toBe(true);
        const second = await logsFor();
        expect(warned(second, full(9678562))).toBe(false);
        expect(warned(second, /issue query failed for #9678562 — suppressed 1 repeated warning/)).toBe(true);
        expect(warned(await logsFor(), /suppressed 2 repeated warning/)).toBe(true);
      });

      it('still warns in full for a different failing issue after another is already suppressed', async () => {
        setup();
        const wtA: Lane = [makeWt('factory-ship-it-9678562'), 'factory/9678562-ghost'];
        const wtB: Lane = [makeWt('factory-ship-it-9872774'), 'factory/9872774-ghost', 'ccc'];
        const issueWarnDedup = new IssueWarnDedup();
        await sweepLanes([wtA], [], notFound, { issueWarnDedup });
        const { logs } = await sweepLanes([wtA, wtB], [], notFound, { issueWarnDedup });
        expect(warned(logs, /#9678562 — suppressed 1 repeated warning/)).toBe(true);
        expect(warned(logs, full(9872774))).toBe(true);
      });

      it('clears suppression once the worktree is gone, so a later reappearance warns in full again', async () => {
        setup();
        const issueWarnDedup = new IssueWarnDedup();
        await sweepLanes([[makeWt('factory-ship-it-9678562'), 'factory/9678562-ghost']], [], notFound, {
          issueWarnDedup,
        });
        await sweepLanes([], [], notFound, { issueWarnDedup });
        const { logs } = await sweepLanes(
          [[makeWt('factory-ship-it-9678562-b'), 'factory/9678562-ghost']],
          [],
          notFound,
          { issueWarnDedup },
        );
        expect(warned(logs, full(9678562))).toBe(true);
        expect(logs.some(([, msg]) => /suppressed/.test(msg))).toBe(false);
      });
    });
  });

  describe('issue existence check (#1352)', () => {
    const quiet = { [ORIGIN]: 'bbb\n', [LS]: 'bbb\trefs/heads/x\n' };

    it('flags a dry-run worktree whose lane issue 404s, without removing it', async () => {
      const { report, commands, wt, gh } = await sweepOne({
        branch: 'factory/50-ghost',
        prs: [],
        issue: notFound,
        rules: quiet,
        dryRun: true,
      });
      expect(report.issueNotFound).toEqual([{ path: wt, branch: 'factory/50-ghost', issue: 50 }]);
      expect(report.issueUnverifiable).toEqual([]);
      expect(report.removed).toEqual([]);
      expect(ran(commands, 'worktree remove')).toBe(false);
      expect(gh!.issueParams).toEqual([{ owner: 'owner', repo: 'example-app', issue_number: 50 }]);
    });

    it('does not flag a worktree whose lane issue exists', async () => {
      const { report } = await sweepOne({ branch: 'factory/51-live', prs: [], rules: quiet, dryRun: true });
      expect(report.issueNotFound).toEqual([]);
      expect(report.issueUnverifiable).toEqual([]);
    });

    it('reports unverifiable, not flagged, on a non-404 API error (rate limit)', async () => {
      const { report, wt, logs } = await sweepOne({
        branch: 'factory/52-flaky',
        prs: [],
        issue: httpError('API rate limit exceeded', 403),
        rules: quiet,
        dryRun: true,
      });
      expect(report.issueUnverifiable).toEqual([{ path: wt, branch: 'factory/52-flaky', issue: 52 }]);
      expect(report.issueNotFound).toEqual([]);
      expect(warned(logs, /#52/)).toBe(true);
    });

    it('keeps a worktree with an open PR outside dry-run, even on a 404 issue', async () => {
      const { report } = await sweepOne({ branch: 'factory/53-real', prs: OPEN_PR, issue: notFound, rules: quiet });
      expect(report.removed).toEqual([]);
      expect(report.kept).toBe(1);
      expect(report.issueNotFound).toEqual([]);
      expect(report.issueUnverifiable).toEqual([]);
    });

    it('quarantines (never removes) a real-mode worktree whose lane issue 404s', async () => {
      const { report, commands, wt, logs } = await sweepOne({
        branch: 'factory/54-ghost',
        prs: [],
        issue: notFound,
        rules: quiet,
      });
      expect(report.removed).toHaveLength(1);
      expect(report.removed[0]).toMatchObject({
        reason: 'issue-not-found',
        action: 'quarantine',
        quarantinedTo: join(root, '.factory', 'state', 'quarantine', basename(wt)),
      });
      expect(ran(commands, 'worktree remove')).toBe(false);
      expect(ran(commands, 'branch -D')).toBe(false);
      expect(commands.some((c) => c.includes('worktree move') && c.includes(wt))).toBe(true);
      expect(
        logs.some(([type, msg]) => type === 'worktree-gc' && msg.includes(wt) && msg.includes('issue-not-found')),
      ).toBe(true);
    });

    it('quarantines only the flagged worktree, leaving a healthy sibling untouched (#1355 acceptance)', async () => {
      setup();
      const ghost = makeWt('factory-ship-it-55');
      const healthy = makeWt('factory-ship-it-56');
      const { commands, runCommand } = runner(
        () => [
          [ghost, 'factory/55-ghost'],
          [healthy, 'factory/56-live'],
        ],
        quiet,
      );
      const { octokit } = sweepOctokit([], (n) => {
        if (n === 55) notFound();
        return { state: 'open', labels: [] };
      });
      const report = await sweepWorktrees({ repoRoot: root, ttlDays: 7, repo: REPO }, { runCommand, octokit });
      expect(report.removed).toHaveLength(1);
      expect(report.removed[0]).toMatchObject({ path: ghost, reason: 'issue-not-found' });
      expect(report.kept).toBe(1);
      expect(existsSync(healthy)).toBe(true);
      expect(commands.some((c) => c.includes('worktree move') && c.includes(healthy))).toBe(false);
    });
  });

  describe('no-active-claim check (#1353)', () => {
    const quiet = { [ORIGIN]: 'bbb\n', [LS]: 'bbb\trefs/heads/x\n' };
    const lease = (offset: number) => claimExpiresLabel(Math.floor(Date.now() / 1000) + offset);
    const claimed = (...extra: string[]) => ({ state: 'open', labels: ['factory:claimed-by:lane-7', ...extra] });

    it.each<[string, Array<Record<string, unknown>>, Reply<Record<string, unknown>>, string | null]>([
      ['merged PR, no claim label', MERGED_PR, { state: 'open', labels: [] }, 'merged'],
      ['closed PR, no claim label', [{ number: 2, state: 'closed' }], { state: 'open', labels: [] }, 'closed'],
      ['open PR without a claim label', OPEN_PR, { state: 'open', labels: [] }, null],
      ['merged PR with an active claim label', MERGED_PR, claimed(), null],
      ['merged PR whose claim lease expired (#1501)', MERGED_PR, () => claimed(lease(-3600)), 'merged'],
      ['merged PR whose claim lease is live', MERGED_PR, () => claimed(lease(3600)), null],
    ])('%s → flagged as %s', async (_name, prs, issue, prState) => {
      const { report, wt, branch } = await sweepOne({ branch: 'factory/60-x', prs, issue, rules: quiet, dryRun: true });
      expect(report.noActiveClaim).toEqual(prState ? [{ path: wt, branch, issue: 60, prState }] : []);
    });

    it('does not flag on a claim-label lookup error (fail-safe)', async () => {
      const { report, logs } = await sweepOne({
        branch: 'factory/64-flaky',
        prs: MERGED_PR,
        issue: httpError('API rate limit exceeded', 403),
        rules: quiet,
        dryRun: true,
      });
      expect(report.noActiveClaim).toEqual([]);
      expect(warned(logs, /#64/)).toBe(true);
    });

    it('keeps outside dry-run via merged-PR hard evidence, pre-empting the #1355 claim-check tier', async () => {
      const { report, gh } = await sweepOne({ branch: 'factory/65-nondry', prs: MERGED_PR, rules: quiet });
      expect(report.noActiveClaim).toEqual([]);
      expect(report.removed).toHaveLength(1);
      expect(report.removed[0]).toMatchObject({ reason: 'merged', action: 'remove' });
      expect(gh!.issueParams).toHaveLength(1);
    });
  });

  describe('issue-decomposed (#1756)', () => {
    const decomposed = (
      opts: { unpushed?: string | Error; beyondBase?: string; dirty?: boolean; openPr?: boolean },
      dryRun = false,
    ) =>
      sweepOne({
        branch: 'factory/61-big',
        dryRun,
        prs: opts.openPr ? [{ number: 5, state: 'open' }] : [],
        issue: { state: 'open', labels: [{ name: 'factory:decomposed' }] },
        rules: {
          [STATUS]: opts.dirty ? ' M file\n' : '',
          '--not --remotes=origin': opts.unpushed ?? '0\n',
          'origin/main..': `${opts.beyondBase ?? '0'}\n`,
        },
      });
    const removing = (commands: string[]) => commands.some((c) => c.startsWith('git worktree remove'));

    it('reaps a clean, pushed, no-PR decomposed parent and deletes its empty branch', async () => {
      const { report, commands } = await decomposed({});
      expect(report.removed).toHaveLength(1);
      expect(report.removed[0]).toMatchObject({ reason: 'issue-decomposed', branchDeleted: true });
      expect(commands.some((c) => c.startsWith('git worktree remove --force'))).toBe(true);
      expect(commands).toContain("git branch -D 'factory/61-big'");
      expect(report.held).toEqual([]);
    });

    it('removes the worktree but keeps the branch when pushed commits go beyond base', async () => {
      const { report, commands } = await decomposed({ beyondBase: '2' });
      expect(report.removed[0]).toMatchObject({ reason: 'issue-decomposed', branchDeleted: false });
      expect(ran(commands, 'git branch -D')).toBe(false);
    });

    it.each<[string, Parameters<typeof decomposed>[0], string]>([
      ['dirty', { dirty: true }, 'uncommitted changes'],
      ['unpushed commits', { unpushed: '3\n' }, '3 unpushed commit(s)'],
      ['pushed-ness probe fails', { unpushed: new Error('boom') }, 'could not verify'],
    ])('holds a decomposed parent when %s', async (_name, opts, why) => {
      const { report, commands } = await decomposed(opts);
      expect(report.removed).toEqual([]);
      expect(report.kept).toBe(1);
      expect(report.held[0].why).toContain(why);
      expect(report.held[0].issue).toBe(61);
      expect(removing(commands)).toBe(false);
    });

    it('keeps a decomposed parent with an open PR without listing it as held', async () => {
      const { report, commands } = await decomposed({ openPr: true });
      expect(report.removed).toEqual([]);
      expect(report.kept).toBe(1);
      expect(report.held).toEqual([]);
      expect(removing(commands)).toBe(false);
    });

    it('dry-run reports a reapable parent as removed and a dirty one as held, mutating nothing', async () => {
      const clean = await decomposed({}, true);
      expect(clean.report.removed[0].reason).toBe('issue-decomposed');
      expect(clean.commands.some((c) => c.startsWith('git worktree remove') || c.startsWith('git branch -D'))).toBe(
        false,
      );
      const dirty = await decomposed({ dirty: true }, true);
      expect(dirty.report.removed).toEqual([]);
      expect(dirty.report.held).toHaveLength(1);
    });
  });
});

describe('formatGcReport', () => {
  type Report = Parameters<typeof formatGcReport>[0];
  type Removed = Report['removed'][number];
  const entry = (o: Partial<Removed>): Removed => ({
    path: '/repo/foo-factory-ship-it-1',
    branch: 'factory/1-x',
    ageDays: 1,
    reason: 'merged',
    scrubbedFiles: [],
    branchDeleted: false,
    action: 'remove',
    ...o,
  });
  const report = (o: Partial<Report>): Report => ({
    dryRun: false,
    kept: 0,
    removed: [],
    issueNotFound: [],
    issueUnverifiable: [],
    noActiveClaim: [],
    held: [],
    ...o,
  });

  it.each<[string, Partial<Report>, string[]]>([
    [
      'a dry-run report',
      { dryRun: true, kept: 2, removed: [entry({ ageDays: 3.2 })] },
      ['/repo/foo-factory-ship-it-1 (factory/1-x, 3d old) — merged', 'would remove 1 worktree(s), kept 2'],
    ],
    [
      'a real removal with scrubbed file counts',
      { removed: [entry({ branch: null, ageDays: 10, reason: 'ttl-expired', scrubbedFiles: ['/x/.env'] })] },
      [
        '/repo/foo-factory-ship-it-1 (detached, 10d old) — ttl-expired, scrubbed 1 credential file(s)',
        'removed 1 worktree(s), kept 0',
      ],
    ],
    [
      'a deleted-branch suffix',
      { removed: [entry({ branchDeleted: true })] },
      ['(factory/1-x, 1d old) — merged, deleted branch factory/1-x'],
    ],
    [
      'the issueNotFound and issueUnverifiable sections',
      {
        dryRun: true,
        issueNotFound: [{ path: '/r/a', branch: 'factory/5-x', issue: 5 }],
        issueUnverifiable: [{ path: '/r/b', branch: 'factory/6-x', issue: 6 }],
      },
      [
        '1 worktree(s) flagged — owning issue not found (404):',
        '  /r/a (factory/5-x) — issue #5 not found',
        '1 worktree(s) unverifiable — GitHub issue lookup failed:',
        '  /r/b (factory/6-x) — issue #6 unverifiable',
      ],
    ],
    [
      'the noActiveClaim section',
      { dryRun: true, noActiveClaim: [{ path: '/r/c', branch: 'factory/7-x', issue: 7, prState: 'merged' }] },
      [
        '1 worktree(s) flagged — merged/closed PR with no active claim:',
        '  /r/c (factory/7-x) — issue #7 merged, no active claim',
      ],
    ],
    [
      'a quarantine suffix with split summary counts',
      {
        kept: 1,
        removed: [
          entry({ branchDeleted: true }),
          entry({
            path: '/r/q',
            branch: 'factory/9-ghost',
            ageDays: 2,
            reason: 'issue-not-found',
            action: 'quarantine',
            quarantinedTo: '/r/.factory/state/quarantine/q',
          }),
        ],
      },
      [
        '/r/q (factory/9-ghost, 2d old) — issue-not-found, quarantined to /r/.factory/state/quarantine/q',
        'removed 1 worktree(s), quarantined 1, kept 1',
      ],
    ],
    [
      'decomposed parents kept for local work',
      {
        kept: 1,
        held: [{ path: '/r/d', branch: 'factory/3-x', issue: 3, why: 'decomposed parent has uncommitted changes' }],
      },
      [
        '1 worktree(s) kept — decomposed parent with local work:',
        '/r/d (factory/3-x) — issue #3: decomposed parent has uncommitted changes',
      ],
    ],
  ])('renders %s', (_name, o, expected) => {
    const text = formatGcReport(report(o));
    for (const line of expected) expect(text).toContain(line);
  });

  it('omits the deleted-branch suffix when branchDeleted is false', () => {
    expect(formatGcReport(report({ removed: [entry({ reason: 'ttl-expired' })] }))).not.toContain('deleted branch');
  });
});

describe('countUnpushedCommits / isWorktreeClean', () => {
  const out = (stdout: string) => async () => ({ stdout, stderr: '' });
  const boom = async () => {
    throw new Error('x');
  };

  it('countUnpushedCommits parses the count, or null on failure or non-numeric output', async () => {
    expect(await countUnpushedCommits(out('3\n'), '/r', 'HEAD')).toBe(3);
    expect(await countUnpushedCommits(boom, '/r', 'HEAD')).toBeNull();
    expect(await countUnpushedCommits(out('nope'), '/r', 'HEAD')).toBeNull();
  });

  it('isWorktreeClean: true on empty porcelain, false on rejection or output', async () => {
    expect(await isWorktreeClean(out(''), '/w')).toBe(true);
    expect(await isWorktreeClean(out(' M a'), '/w')).toBe(false);
    expect(await isWorktreeClean(boom, '/w')).toBe(false);
  });
});

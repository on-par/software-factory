import { rmSync } from 'node:fs';
import { join } from 'node:path';

import type { Octokit } from '@octokit/rest';
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { createTempDirs } from '../harness/temp-dir.js';
import { readWorktreeKeeps } from '../utils/worktree-keeps.js';
import type { CheckResumeStore } from './resume-context.js';
import { CHECK_OK, phaseMocks, PLAN_OK, runPolicy, runRequest, stubPorts } from './run-issue-test-helpers.js';
import { runIssue, type RunPorts, type RunRequest } from './run-issue.js';

const { phases, reset } = phaseMocks();
const { planPhase, buildPhase, checkPhase, shipPhase } = phases;

const tempDirs = createTempDirs();
const tmp = tempDirs.makeSync('run-issue-no-pr-');
afterAll(() => tempDirs.cleanup());
const keepsFile = join(tmp, 'worktree-keeps.json');

const request = runRequest({ sizeGateMode: 'stack', worktreeKeepsPath: keepsFile });
const noPr: RunRequest = { ...request, noPr: true };

const policy = runPolicy();

type Log = ReturnType<RunPorts['events']>;

function githubOctokit() {
  const createComment = vi.fn(async () => ({ data: { id: 1 } }));
  const getAuthenticated = vi.fn(async () => ({ data: { id: 9 } }));
  const octokit = Object.assign({} as Octokit, {
    rest: {
      users: { getAuthenticated },
      issues: { listComments: vi.fn(async () => ({ data: [] })), createComment, updateComment: vi.fn() },
    },
  });
  return { octokit, createComment, getAuthenticated };
}

function ports(log: Log, octokit: Octokit = {} as Octokit): RunPorts {
  return stubPorts({
    octokit,
    events: () => log,
    ...phases,
  });
}

beforeEach(() => {
  reset();
  rmSync(keepsFile, { force: true });
});

describe('runIssue — --no-pr', () => {
  it('stops after a clean CHECK: no SHIP, ready on the branch, no-pr-complete logged', async () => {
    const log = vi.fn<Log>();
    const outcome = await runIssue(noPr, policy, ports(log));
    expect(outcome).toMatchObject({ state: 'ready', route: 'codex', branch: request.branch, reworkRounds: 0 });
    expect(shipPhase).not.toHaveBeenCalled();
    const done = log.mock.calls.filter(([type]) => type === 'no-pr-complete');
    expect(done).toHaveLength(1);
    expect(done[0][1]).toContain('/tmp/wt');
  });

  it('a normal run still ships (control)', async () => {
    await runIssue(request, policy, ports(vi.fn<Log>()));
    expect(shipPhase).toHaveBeenCalledTimes(1);
  });

  it("hands PLAN the run's readiness judge mode and cache directory (#3470)", async () => {
    const seen: unknown[] = [];
    planPhase.mockImplementation(async (opts) => {
      seen.push([opts.readinessJudge, opts.readinessCacheDir]);
      return PLAN_OK;
    });
    await runIssue(
      { ...request, readinessJudge: 'enforce', readinessCacheDir: '/s/readiness-cache' },
      policy,
      ports(vi.fn<Log>()),
    );
    expect(seen).toEqual([['enforce', '/s/readiness-cache']]);
  });

  it('keeps the worktree from GC with a keep record', async () => {
    await runIssue(noPr, policy, ports(vi.fn<Log>()));
    expect(readWorktreeKeeps(keepsFile)).toEqual([
      expect.objectContaining({ issue: 1, path: '/tmp/wt', reason: 'no-pr run' }),
    ]);
  });

  it('turns off BUILD publishing and the size gate without the routing and prompt switch of localOnly', async () => {
    await runIssue(noPr, policy, ports(vi.fn<Log>()));
    expect(buildPhase.mock.calls[0][0]).toMatchObject({ disablePublish: true });
    expect(planPhase.mock.calls[0][0]).toMatchObject({ enforceSizeGate: false });
    expect(buildPhase.mock.calls[0][0].localOnly).toBeFalsy();
  });

  it('a red-base CHECK failure records no check-resume point, so resume can never ship it', async () => {
    vi.mocked(checkPhase).mockResolvedValue({
      ...CHECK_OK,
      passed: false,
      environment: { baseSha: 'abc1234567890def', failingChecks: ['tests'], cause: 'environment', logPaths: [] },
    });
    const checkResume = {
      load: vi.fn<CheckResumeStore['load']>().mockResolvedValue(null),
      record: vi.fn<CheckResumeStore['record']>().mockResolvedValue(undefined),
      clear: vi.fn<CheckResumeStore['clear']>().mockResolvedValue(undefined),
    };
    const outcome = await runIssue(noPr, policy, { ...ports(vi.fn<Log>()), checkResume });
    expect(outcome).not.toHaveProperty('buildPreserved');
    expect(checkResume.record).not.toHaveBeenCalled();
  });

  it('a failed keep-record write warns but the run still ends ready', async () => {
    const log = vi.fn<Log>();
    const unwritable = { ...noPr, worktreeKeepsPath: join(tmp, 'missing-dir', 'keeps.json', 'x') };
    rmSync(join(tmp, 'missing-dir'), { recursive: true, force: true });
    const { writeFileSync } = await import('node:fs');
    writeFileSync(join(tmp, 'missing-dir'), 'a file, so the keeps dir cannot be created');
    const outcome = await runIssue(unwritable, policy, ports(log));
    expect(outcome).toMatchObject({ state: 'ready' });
    expect(log.mock.calls.some(([type, msg]) => type === 'warn' && msg.includes('keep record'))).toBe(true);
  });

  it('a park posts no issue comment', async () => {
    const { octokit, createComment, getAuthenticated } = githubOctokit();
    const parking: RunPorts = { ...ports(vi.fn<Log>(), octokit), getIssueSpend: () => 2 };
    const outcome = await runIssue(noPr, { ...policy, budget: { perIssueCapUsd: 1 } }, parking);
    expect(outcome).toMatchObject({ state: 'parked' });
    expect(createComment).not.toHaveBeenCalled();
    expect(getAuthenticated).not.toHaveBeenCalled();
  });
});

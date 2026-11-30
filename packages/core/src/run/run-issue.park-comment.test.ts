import { writeFileSync } from 'node:fs';
import { readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';

import type { Octokit } from '@octokit/rest';
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { createTempDirs } from '../harness/temp-dir.js';
import { recordArgs } from '../test-support/recorders.js';
import { parkUnblockHint } from './park-comment.js';
import { workKeyFromIssue } from '../work/work-key.js';
import { BUILD_OK, PLAN_OK, phaseMocks, runPolicy, runRequest, stubPorts } from './run-issue-test-helpers.js';
import { runIssue, type RunPorts } from './run-issue.js';

const { phases, reset } = phaseMocks();
const { planPhase, buildPhase, checkPhase } = phases;
const request = runRequest();
const policy = runPolicy();
const tempDirs = createTempDirs();
const breakerDir = tempDirs.makeSync('run-issue-park-comment-');
afterAll(() => tempDirs.cleanup());

type Log = ReturnType<RunPorts['events']>;

function ports(log: Log, octokit: Octokit = {} as Octokit): RunPorts {
  return stubPorts({ ...phases, octokit, events: () => log });
}

beforeEach(reset);

const overBudget = runPolicy({ budget: { perIssueCapUsd: 1 } });

function commentOctokit(createComment = recordArgs(async (_a: { body: string }) => ({ data: { id: 1 } }))) {
  const octokit = Object.assign({} as Octokit, {
    rest: {
      users: { getAuthenticated: async () => ({ data: { id: 9 } }) },
      issues: { listComments: async () => ({ data: [] }), createComment: createComment.fn, updateComment: vi.fn() },
    },
  });
  return { octokit, comments: createComment.calls };
}

function parkingPorts(log: Log, octokit?: Octokit): RunPorts {
  return { ...ports(log, octokit), getIssueSpend: () => 2 };
}

describe('runIssue — issue park comment (#2314)', () => {
  it('posts one marked comment on a park', async () => {
    const { octokit, comments } = commentOctokit();
    const outcome = await runIssue(request, overBudget, parkingPorts(vi.fn<Log>(), octokit));
    expect(outcome).toMatchObject({ state: 'parked', reason: 'fail' });
    expect(comments).toHaveLength(1);
    const [{ body }] = comments[0] ?? [{ body: '' }];
    expect(body).toContain('issue:1 -->');
    expect(body).toContain('reason: fail');
    expect(body).not.toContain('Run logs:');
  });

  it('includes a run log location in the comment only after a worker result was written', async () => {
    const logsDir = join(breakerDir, 'run-logs');
    vi.mocked(planPhase).mockImplementation(async (opts) => {
      await opts.onWorkerResult?.({ model: 'plan-model', output: 'plan output', exitCode: 0, attempts: [] });
      return PLAN_OK;
    });
    const { octokit, comments } = commentOctokit();
    await runIssue({ ...request, logsDir }, overBudget, parkingPorts(vi.fn<Log>(), octokit));
    expect(comments[0]?.[0].body).toContain(`Run logs: ${logsDir}/issue-1/run-`);
  });

  it('keeps the parked outcome and omits the location when worker log writing fails', async () => {
    const logsPath = join(breakerDir, 'logs-file');
    writeFileSync(logsPath, 'not a directory');
    const planResult = { model: 'plan-model', output: 'plan output', exitCode: 0, attempts: [] };
    vi.mocked(planPhase).mockImplementation(async (opts) => {
      await opts.onWorkerResult?.(planResult);
      return PLAN_OK;
    });
    const baseline = await runIssue(request, overBudget, parkingPorts(vi.fn<Log>()));
    const { calls: logged, fn: log } = recordArgs<Log>(() => {});
    const outcome = await runIssue({ ...request, logsDir: logsPath }, overBudget, parkingPorts(log));
    expect(outcome).toEqual(baseline);
    expect(logged.some(([type, message]) => type === 'warn' && message.includes('write failed'))).toBe(true);
    expect(logged.some(([, message]) => message.includes('Run logs:'))).toBe(false);
  });

  it('runIssue writes plan and build worker logs for a parked run', async () => {
    const logsDir = join(breakerDir, 'parked-run-logs');
    vi.mocked(planPhase).mockImplementation(async (opts) => {
      await opts.onWorkerResult?.({ model: 'plan-model', output: 'valid plan output', exitCode: 0, attempts: [] });
      return PLAN_OK;
    });
    vi.mocked(buildPhase).mockImplementation(async (opts) => {
      await opts.onWorkerResult?.({
        model: 'build-model',
        output: 'distinctive build final line',
        exitCode: 0,
        attempts: [],
      });
      return BUILD_OK;
    });
    vi.mocked(checkPhase).mockRejectedValueOnce(new Error('park after build'));
    const { calls: logged, fn: log } = recordArgs<Log>(() => {});
    const outcome = await runIssue({ ...request, logsDir, localOnly: true }, policy, ports(log));
    expect(outcome.state).toBe('parked');
    const terminal = logged.find(([type, message]) => type === 'fail' && message.includes('Run logs:'))?.[1];
    if (!terminal) throw new Error('expected the terminal event to include the written log path');
    const directory = /Run logs: (.+)$/.exec(terminal)?.[1];
    if (!directory) throw new Error('expected a run log directory');
    const planLog = await readFile(join(directory, 'plan.log'), 'utf8');
    const buildLog = await readFile(join(directory, 'build.log'), 'utf8');
    expect(planLog).toContain('plan-model');
    expect(planLog).toContain('valid plan output');
    expect(buildLog).toContain('build-model');
    expect(buildLog).toContain('distinctive build final line');
  });

  it('a failing comment create leaves the parked outcome unchanged and logs environment_warning', async () => {
    const baseline = await runIssue(request, overBudget, parkingPorts(vi.fn<Log>()));
    const { calls: logged, fn: log } = recordArgs<Log>(() => {});
    const { octokit } = commentOctokit(recordArgs(async (_a: { body: string }) => Promise.reject(new Error('403'))));
    const outcome = await runIssue(request, overBudget, parkingPorts(log, octokit));
    expect(outcome).toEqual(baseline);
    const warnings = logged.filter(
      ([type, message]) => type === 'environment_warning' && message.includes('park comment'),
    );
    expect(warnings).toHaveLength(1);
  });

  it('localOnly makes no octokit call', async () => {
    const { octokit, comments } = commentOctokit();
    await runIssue({ ...request, localOnly: true }, overBudget, parkingPorts(vi.fn<Log>(), octokit));
    expect(comments).toEqual([]);
  });

  it.each([
    [
      'the request lane and blockedBehind',
      { lane: 'app', blockedBehind: [2, 3] },
      { lane: 'app', blockedBehind: [2, 3] },
    ],
    ["'' and [] when the request has neither", {}, { lane: '', blockedBehind: [] }],
  ])('terminalParked logs a structured park payload with %s (#3511)', async (_name, extra, expected) => {
    const { calls: logged, fn: log } = recordArgs<Log>(() => {});
    const outcome = await runIssue({ ...request, ...extra }, overBudget, parkingPorts(log, commentOctokit().octokit));
    expect(outcome).toMatchObject({ state: 'parked', reason: 'fail' });
    expect(logged).toContainEqual([
      'fail',
      expect.any(String),
      expect.objectContaining({
        park: { reason: 'fail', decision: parkUnblockHint('fail', workKeyFromIssue(1)), ...expected },
      }),
    ]);
  });

  it('logs the design-smell finding on the park payload, comment and outcome (#1513)', async () => {
    const F = { approachTried: 'cache it', whyItStinks: 'stale reads', recommendation: 'split the module' };
    vi.mocked(buildPhase).mockRejectedValue(
      Object.assign(new Error('smell'), { outcome: { state: 'parked', reason: 'escalate', designSmell: F } }),
    );
    const { calls: logged, fn: log } = recordArgs<Log>(() => {});
    const { octokit, comments } = commentOctokit();
    const outcome = await runIssue(request, policy, ports(log, octokit));
    expect(outcome).toMatchObject({ state: 'parked', reason: 'escalate', designSmell: F });
    expect(logged).toContainEqual([
      'escalate',
      expect.any(String),
      expect.objectContaining({ park: expect.objectContaining({ designSmell: F }) }),
    ]);
    const body = comments[0]?.[0].body;
    expect(body).toContain('cache it');
    expect(body).toContain('stale reads');
    expect(body).toContain('split the module');
  });

  it('parks blocked with no failure signature when a phase throws a blocked marker (#2315)', async () => {
    vi.mocked(buildPhase).mockRejectedValue(Object.assign(new Error('waiting on #9'), { parkReason: 'blocked' }));
    const { calls: logged, fn: log } = recordArgs<Log>(() => {});
    const { octokit, comments } = commentOctokit();
    const outcome = await runIssue(request, policy, ports(log, octokit));
    expect(outcome).toMatchObject({ state: 'parked', reason: 'blocked' });
    expect(outcome).not.toHaveProperty('failureSignature');
    expect(outcome).not.toHaveProperty('failingChecks');
    expect(logged.map(([type]) => type)).toContain('blocked');
    expect(comments[0]?.[0].body).toContain('reason: blocked');
  });
});

describe('runIssue — WorkKey phase log identity (#3674)', () => {
  it('writes phase logs under issue-<n> from the run WorkKey and keeps the issue reference in park messages', async () => {
    const logsDir = join(breakerDir, 'work-key-logs');
    vi.mocked(planPhase).mockImplementation(async (opts) => {
      await opts.onWorkerResult?.({ model: 'm', output: 'planned', exitCode: 0, attempts: [] });
      return { ...PLAN_OK, ok: false, escalate: 'x', sliced: { sliceCount: 3 } };
    });
    const outcome = await runIssue({ ...request, issue: 42, logsDir }, policy, ports(vi.fn<Log>()));
    expect(outcome).toMatchObject({ state: 'escalated', reason: expect.stringContaining('issue #42 sliced into') });
    const runs = await readdir(join(logsDir, 'issue-42'));
    expect(runs).toHaveLength(1);
    expect(await readFile(join(logsDir, 'issue-42', runs[0], 'plan.log'), 'utf8')).toContain('planned');
  });
});

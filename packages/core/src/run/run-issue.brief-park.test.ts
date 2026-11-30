import { rmSync } from 'node:fs';
import { join } from 'node:path';

import type { Octokit } from '@octokit/rest';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';

import { createTempDirs } from '../harness/temp-dir.js';
import type { WorkRequest } from '../work/index.js';
import type { RunPolicy } from './policy.js';
import { phaseMocks, runPolicy, runRequest, stubPorts } from './run-issue-test-helpers.js';
import { runIssue, type RunPorts, type RunRequest } from './run-issue.js';

const { phases, reset } = phaseMocks();

const tempDirs = createTempDirs();
const tmp = tempDirs.makeSync('run-issue-brief-park-');
afterAll(() => tempDirs.cleanup());
const keepsFile = join(tmp, 'worktree-keeps.json');

const request = runRequest({ sizeGateMode: 'stack', worktreeKeepsPath: keepsFile });

const policy = runPolicy();

type Log = ReturnType<RunPorts['events']>;

const BRIEF: WorkRequest = {
  id: 'local-brief:b.md#abc',
  kind: 'local-brief',
  title: 'T',
  brief: 'b',
  acceptanceCriteria: ['x'],
};
const briefRequest: RunRequest = {
  ...request,
  issue: 9_123_456,
  work: BRIEF,
  workSource: { kind: 'local-brief', params: { path: 'b.md' } },
};
const parkingPolicy: RunPolicy = { ...policy, budget: { perIssueCapUsd: 1 } };

const events: Parameters<Log>[] = [];
const log: Log = (...args) => events.push(args);

function githubOctokit(reject?: Error) {
  const apiCalls: string[] = [];
  const bodies: string[] = [];
  const call = async <T>(name: string, value: T) => (apiCalls.push(name), reject ? Promise.reject(reject) : value);
  const createComment = async (args: { body: string }) =>
    call('createComment', { data: { id: 1 } }).then((made) => (bodies.push(args.body), made));
  const listComments = async () => call('listComments', { data: [] });
  const updateComment = async () => call('updateComment', undefined);
  const getAuthenticated = async () => ({ data: { id: 9 } });
  const octokit = Object.assign({} as Octokit, {
    rest: {
      users: { getAuthenticated },
      issues: { listComments, createComment, updateComment },
    },
  });
  return { octokit, apiCalls, bodies };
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
  events.length = 0;
});

describe('runIssue — park of a local-brief run', () => {
  it('a parked local-brief run makes no GitHub park-comment call', async () => {
    const { octokit, apiCalls } = githubOctokit();
    const parking: RunPorts = { ...ports(log, octokit), getIssueSpend: () => 2 };
    const outcome = await runIssue(briefRequest, parkingPolicy, parking);
    expect(outcome).toMatchObject({ state: 'parked', reason: 'fail' });
    expect(apiCalls).toEqual([]);
    expect(events.some(([type, msg]) => type === 'fail' && /budget|cap/i.test(msg))).toBe(true);
  });

  it('a parked local-brief run logs no park-comment warning', async () => {
    const { octokit } = githubOctokit(Object.assign(new Error('Not Found'), { status: 404 }));
    const parking: RunPorts = { ...ports(log, octokit), getIssueSpend: () => 2 };
    await runIssue(briefRequest, parkingPolicy, parking);
    expect(events.some(([type]) => type === 'environment_warning')).toBe(false);
    expect(events.some(([, msg]) => msg.includes('could not post the issue park comment'))).toBe(false);
  });

  it('a parked github-issue run still posts its park comment', async () => {
    const { octokit, bodies } = githubOctokit();
    const parking: RunPorts = { ...ports(log, octokit), getIssueSpend: () => 2 };
    const outcome = await runIssue(request, parkingPolicy, parking);
    expect(outcome).toMatchObject({ state: 'parked' });
    expect(bodies).toHaveLength(1);
    const parkEvent = events.find(([type]) => type === 'fail');
    expect(bodies[0]).toContain(parkEvent?.[1] ?? 'missing');
  });
});

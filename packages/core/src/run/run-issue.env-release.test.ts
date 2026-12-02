import type { Octokit } from '@octokit/rest';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import type { CheckPhaseResult } from '../phases/check.js';
import { CHECK_OK, phaseMocks, runPolicy, runRequest, stubPorts } from './run-issue-test-helpers.js';
import { runIssue, type RunPorts } from './run-issue.js';

const { phases, reset } = phaseMocks();
const { checkPhase, shipPhase } = phases;

const request = runRequest();

const policy = runPolicy();

type Log = ReturnType<RunPorts['events']>;

function ports(log: Log, octokit: Octokit = {} as Octokit): RunPorts {
  return stubPorts({
    octokit,
    events: () => log,
    ...phases,
  });
}

beforeEach(() => {
  reset();
  vi.mocked(shipPhase).mockReset();
});

const ENV_FAIL: CheckPhaseResult = {
  ...CHECK_OK,
  passed: false,
  environment: { baseSha: 'abc1234567890def', failingChecks: ['tests'], cause: 'environment', logPaths: [] },
};

function statefulOctokit() {
  const store: Array<{ id: number; body: string; user: { id: number } }> = [];
  const createComment = vi.fn(async ({ body }: { body: string }) => {
    const c = { id: store.length + 1, body, user: { id: 9 } };
    store.push(c);
    return { data: c };
  });
  const updateComment = vi.fn(async ({ comment_id, body }: { comment_id: number; body: string }) => {
    const c = store.find((x) => x.id === comment_id);
    if (c) c.body = body;
    return { data: c };
  });
  const octokit = Object.assign({} as Octokit, {
    rest: {
      users: { getAuthenticated: vi.fn(async () => ({ data: { id: 9 } })) },
      issues: { listComments: vi.fn(async () => ({ data: [...store] })), createComment, updateComment },
    },
  });
  return { octokit, store, createComment, updateComment };
}

describe('runIssue — environment release comment (#3440)', () => {
  it('two environment releases on one issue leave one marker comment, updated', async () => {
    vi.mocked(checkPhase).mockResolvedValue(ENV_FAIL);
    const { octokit, store, createComment, updateComment } = statefulOctokit();
    await runIssue(request, policy, ports(vi.fn<Log>(), octokit));
    await runIssue(request, policy, ports(vi.fn<Log>(), octokit));
    const released = store.filter((c) => c.body.includes('factory-environment-release'));
    expect(store).toHaveLength(1);
    expect(released).toHaveLength(1);
    expect(createComment).toHaveBeenCalledTimes(1);
    expect(updateComment).toHaveBeenCalledTimes(1);
  });

  it('an environment release from a locally confirmed baseline returns confirmedLocally (#3851)', async () => {
    vi.mocked(checkPhase).mockResolvedValue({
      ...ENV_FAIL,
      environment: { ...ENV_FAIL.environment!, confirmedLocally: true },
    });
    const outcome = await runIssue(request, policy, ports(vi.fn<Log>(), statefulOctokit().octokit));
    expect(outcome).toMatchObject({ state: 'released', reason: 'environment' });
    expect((outcome as { confirmedLocally?: true }).confirmedLocally).toBe(true);
  });
});

import type { Octokit } from '@octokit/rest';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import type { CheckPhaseResult } from '../phases/check.js';
import type { WorkRequest } from '../work/index.js';
import type { TicketWriteback } from '../work/ticket-writeback.js';
import { toWorkKey } from '../work/work-key.js';
import type { RunPolicy } from './policy.js';
import { CHECK_OK, phaseMocks, runPolicy, runRequest, stubPorts } from './run-issue-test-helpers.js';
import { runIssue, type RunPorts } from './run-issue.js';

const { phases, reset } = phaseMocks();
const { checkPhase, shipPhase } = phases;

const WORK: WorkRequest = {
  id: 'linear-issue:ON-12',
  kind: 'linear-issue',
  key: toWorkKey('ON-12'),
  title: 'Fix the thing',
  brief: 'do the thing',
  acceptanceCriteria: [],
};

const request = runRequest({ work: WORK });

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

const overBudget: RunPolicy = { ...policy, budget: { perIssueCapUsd: 1 } };

function githubOctokit() {
  const createComment = vi.fn();
  const updateComment = vi.fn();
  const octokit = Object.assign({} as Octokit, {
    rest: {
      users: { getAuthenticated: vi.fn(async () => ({ data: { id: 9 } })) },
      issues: { listComments: vi.fn(async () => ({ data: [] })), createComment, updateComment },
    },
  });
  return { octokit, createComment, updateComment };
}

function recordingWriteback(fail = false) {
  const comments: Array<{ key: string; body: string }> = [];
  const ticketWriteback: TicketWriteback = {
    comment: async (key, body) => {
      if (fail) throw new Error('linear down');
      comments.push({ key, body });
    },
    labels: async () => [],
  };
  return { comments, ticketWriteback };
}

describe('runIssue — Linear write-back (#3894)', () => {
  it('a Linear park posts the park comment to the Linear issue and not to GitHub', async () => {
    const { octokit, createComment, updateComment } = githubOctokit();
    const { comments, ticketWriteback } = recordingWriteback();
    const outcome = await runIssue(request, overBudget, {
      ...ports(vi.fn<Log>(), octokit),
      getIssueSpend: () => 2,
      ticketWriteback,
    });
    expect(outcome).toMatchObject({ state: 'parked', reason: 'fail' });
    expect(comments).toHaveLength(1);
    expect(comments[0].key).toBe('ON-12');
    expect(comments[0].body).toContain('reason: fail');
    expect(createComment).not.toHaveBeenCalled();
    expect(updateComment).not.toHaveBeenCalled();
  });

  it('a Linear environment failure posts its comment to the Linear issue', async () => {
    vi.mocked(checkPhase).mockResolvedValue(ENV_FAIL);
    const { octokit, createComment, updateComment } = githubOctokit();
    const { comments, ticketWriteback } = recordingWriteback();
    await runIssue(request, policy, { ...ports(vi.fn<Log>(), octokit), ticketWriteback });
    expect(comments).toHaveLength(1);
    expect(comments[0].key).toBe('ON-12');
    expect(comments[0].body).toContain('CHECK failure caused by the base');
    expect(createComment).not.toHaveBeenCalled();
    expect(updateComment).not.toHaveBeenCalled();
  });

  it('a failing Linear park comment logs a warning and the run still parks with its reason', async () => {
    const log = vi.fn<Log>();
    const { ticketWriteback } = recordingWriteback(true);
    const outcome = await runIssue(request, overBudget, {
      ...ports(log, githubOctokit().octokit),
      getIssueSpend: () => 2,
      ticketWriteback,
    });
    expect(outcome).toMatchObject({ state: 'parked', reason: 'fail' });
    expect(
      log.mock.calls.some(([type, message]) => type === 'environment_warning' && message.includes('linear down')),
    ).toBe(true);
  });
});

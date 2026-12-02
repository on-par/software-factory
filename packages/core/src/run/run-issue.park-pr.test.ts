import type { Octokit } from '@octokit/rest';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { recordArgs } from '../test-support/recorders.js';
import type { RunPolicy } from './policy.js';
import {
  EMPTY_MODELS as MODELS,
  EMPTY_ROUTES as ROUTES,
  phaseMocks,
  runRequest,
  stubPorts,
} from './run-issue-test-helpers.js';
import { runIssue, type RunPorts } from './run-issue.js';

const { phases, reset } = phaseMocks();
const { planPhase, buildPhase, checkPhase, shipPhase } = phases;

const request = runRequest();

const policy: RunPolicy = {
  models: MODELS,
  routes: ROUTES,
  sandbox: {
    enabled: false,
    runtime: 'auto',
    network: { allow: [] },
    resources: { cpuMs: 0, memMb: 0 },
  },
  budget: {},
  effective: {} as RunPolicy['effective'],
  pr: { draft: true },
};

type Log = ReturnType<RunPorts['events']>;

function prOctokit() {
  const comment = recordArgs(async (_a: { issue_number: number; body: string }) => ({ data: { id: 1 } }));
  const update = recordArgs(async (_a: { state: string }) => ({ data: {} }));
  const deleteRef = recordArgs(async (_a: unknown) => {});
  const octokit = Object.assign({} as Octokit, {
    graphql: vi.fn(async () => ({})),
    rest: {
      users: { getAuthenticated: vi.fn(async () => ({ data: { id: 9 } })) },
      pulls: { list: vi.fn(async () => ({ data: [] })), get: vi.fn(), update: update.fn },
      issues: { listComments: async () => ({ data: [] }), createComment: comment.fn, updateComment: vi.fn() },
      git: { deleteRef: deleteRef.fn },
    },
  });
  return { octokit, posted: comment.calls, pulled: update.calls, refs: deleteRef.calls };
}

function ports(log: Log, octokit: Octokit): RunPorts {
  return stubPorts({
    octokit,
    events: () => log,
    ...phases,
  });
}

beforeEach(() => {
  reset();
  planPhase
    .mockReset()
    .mockResolvedValue({ ok: true, route: 'codex', specPath: '/tmp/wt/spec.md', model: 'm', designArtifact: null });
  buildPhase.mockReset().mockResolvedValue({ ok: true, model: 'm', route: 'codex' });
  checkPhase.mockReset().mockResolvedValue({
    passed: true,
    summary: { failures: 0, passes: 1, skips: 0, total: 1, results: [] },
    reworkRounds: 0,
  });
  shipPhase.mockReset();
});

describe('runIssue — a park settles the run PR (#3551)', () => {
  it("a CI-failed park leaves the run's PR open and keeps the branch (#3998)", async () => {
    shipPhase.mockResolvedValue({ ok: false, prNumber: 42, reason: 'CI failed for PR #42', ciOutcome: 'failure' });
    const { octokit, posted, pulled, refs } = prOctokit();
    const outcome = await runIssue(request, policy, ports(vi.fn<Log>(), octokit));
    expect(outcome).toMatchObject({ state: 'parked', reason: 'ci-failed', prNumber: 42 });
    const prComments = posted.filter(([c]) => c.issue_number === 42);
    expect(prComments).toHaveLength(0);
    expect(pulled.some(([u]) => u.state === 'closed')).toBe(false);
    expect(refs).toEqual([]);
  });

  it('a park before SHIP makes no pulls.update call', async () => {
    buildPhase.mockRejectedValue(new Error('build exploded'));
    const { octokit, pulled } = prOctokit();
    const outcome = await runIssue(request, policy, ports(vi.fn<Log>(), octokit));
    expect(outcome.state).toBe('parked');
    expect(outcome).not.toHaveProperty('prNumber');
    expect(pulled).toEqual([]);
  });
});

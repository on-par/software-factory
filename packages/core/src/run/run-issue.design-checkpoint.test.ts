import type { Octokit } from '@octokit/rest';
import { describe, expect, it, vi } from 'vitest';

import type { buildPhase as realBuildPhase } from '../phases/build.js';
import type { checkPhase as realCheckPhase } from '../phases/check.js';
import type { PlanResult, planPhase as realPlanPhase } from '../phases/plan.js';
import type { shipPhase as realShipPhase } from '../phases/ship.js';
import { ModelRouter } from '../router/index.js';
import { issueBodyHash, type PlanReuseStore } from './resume-context.js';
import {
  COMMAND_MODELS as MODELS,
  COMMAND_ROUTES as ROUTES,
  runPolicy,
  runRequest,
  stubPorts,
  WORK,
} from './run-issue-test-helpers.js';
import { runIssue } from './run-issue.js';

const request = runRequest();

const policy = runPolicy({ models: MODELS, routes: ROUTES });

const PLAN_OK: PlanResult = {
  ok: true,
  route: 'claude',
  specPath: '/tmp/wt/spec.md',
  model: 'm',
  designArtifact: null,
};

function octokitWith(labels: unknown[] | Error) {
  const createComment = vi.fn(async () => ({ data: { id: 1 } }));
  const get = vi.fn(async () => {
    if (labels instanceof Error) throw labels;
    return { data: { labels } };
  });
  const octokit = Object.assign({} as Octokit, {
    rest: {
      users: { getAuthenticated: vi.fn(async () => ({ data: { login: 'bot' } })) },
      issues: {
        get,
        createComment,
        listComments: vi.fn(async () => ({ data: [] })),
        updateComment: vi.fn(async () => ({ data: {} })),
        addLabels: vi.fn(async () => ({ data: [] })),
        removeLabel: vi.fn(async () => ({ data: [] })),
      },
    },
  });
  return { octokit, get, createComment };
}

function storeWith(load: PlanResult | null) {
  const record = vi.fn<PlanReuseStore['record']>(async () => {});
  const store: PlanReuseStore = {
    load: vi.fn<PlanReuseStore['load']>(async () => load),
    record,
    clear: vi.fn<PlanReuseStore['clear']>(async () => {}),
  };
  return { store, record };
}

function setup(labels: unknown[] | Error, planReuse?: PlanReuseStore) {
  const planPhase = vi.fn<typeof realPlanPhase>().mockResolvedValue(PLAN_OK);
  const buildPhase = vi.fn<typeof realBuildPhase>().mockResolvedValue({ ok: false } as never);
  const events: Array<[string, string]> = [];
  const o = octokitWith(labels);
  const ports = stubPorts({
    router: new ModelRouter(MODELS, ROUTES),
    octokit: o.octokit,
    events: () => (t: string, m: string) => events.push([t, m]),
    planPhase,
    buildPhase,
    checkPhase: vi.fn<typeof realCheckPhase>(),
    shipPhase: vi.fn<typeof realShipPhase>(),
    planReuse,
    readWorktreeHead: async () => 'abc123',
  });
  return { ports, planPhase, buildPhase, events, ...o };
}

describe('runIssue — design checkpoint (#3621)', () => {
  it('parks held after a successful PLAN when the issue is labeled factory:needs-design and never calls buildPhase', async () => {
    const { store, record } = storeWith(null);
    const s = setup([{ name: 'factory:needs-design' }], store);
    const outcome = await runIssue(request, policy, s.ports);
    expect(outcome).toMatchObject({ state: 'parked', reason: 'held' });
    expect(s.buildPhase).not.toHaveBeenCalled();
    expect(record).toHaveBeenCalledTimes(1);
    expect(record.mock.calls[0]?.[0]).toMatchObject({ bodyHash: issueBodyHash(WORK.brief), route: 'claude' });
    const bodies = s.createComment.mock.calls.map((c) => JSON.stringify(c));
    expect(bodies.some((b) => b.includes('factory:needs-design') && b.includes('/tmp/wt/spec.md'))).toBe(true);
  });

  it('after the label is removed the next claim reuses the frozen plan and builds on the same specPath and branch', async () => {
    const { store, record } = storeWith(PLAN_OK);
    const s = setup([], store);
    await runIssue(request, policy, s.ports);
    expect(s.planPhase).not.toHaveBeenCalled();
    expect(s.buildPhase).toHaveBeenCalledTimes(1);
    expect(s.buildPhase.mock.calls[0]?.[0]).toMatchObject({ specPath: request.specPath, branch: request.branch });
    expect(record).not.toHaveBeenCalled();
  });

  it('an unlabeled issue goes from PLAN straight to BUILD with no park', async () => {
    const { store, record } = storeWith(null);
    const s = setup([{ name: 'bug' }], store);
    const outcome = await runIssue(request, policy, s.ports);
    expect(s.buildPhase).toHaveBeenCalledTimes(1);
    expect(outcome).not.toMatchObject({ reason: 'held' });
    expect(record).not.toHaveBeenCalled();
  });

  it('a labeled issue under localOnly builds without reading labels', async () => {
    const s = setup([{ name: 'factory:needs-design' }]);
    await runIssue({ ...request, localOnly: true }, policy, s.ports);
    expect(s.get).not.toHaveBeenCalled();
    expect(s.buildPhase).toHaveBeenCalledTimes(1);
  });

  it('an issues.get throw logs environment_warning and builds', async () => {
    const s = setup(new Error('rate limited'));
    await runIssue(request, policy, s.ports);
    expect(s.events.some(([t, m]) => t === 'environment_warning' && m.includes('rate limited'))).toBe(true);
    expect(s.buildPhase).toHaveBeenCalledTimes(1);
  });
});

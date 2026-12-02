import { describe, expect, it, vi } from 'vitest';

import type { buildPhase as realBuildPhase } from '../phases/build.js';
import type { checkPhase as realCheckPhase } from '../phases/check.js';
import type { PlanResult, planPhase as realPlanPhase } from '../phases/plan.js';
import type { shipPhase as realShipPhase } from '../phases/ship.js';
import { ModelRouter } from '../router/index.js';
import {
  COMMAND_MODELS as MODELS,
  COMMAND_ROUTES as ROUTES,
  runPolicy,
  runRequest,
  stubPorts,
} from './run-issue-test-helpers.js';
import { runIssue, type RunPorts } from './run-issue.js';

const request = runRequest();

const policy = runPolicy({ models: MODELS, routes: ROUTES });

function portsWith(
  planPhase: typeof realPlanPhase,
  buildPhase: typeof realBuildPhase,
  events: (type: string, msg: string) => void,
): RunPorts {
  return stubPorts({
    router: new ModelRouter(MODELS, ROUTES),
    events: () => events,
    planPhase,
    buildPhase,
    checkPhase: vi.fn<typeof realCheckPhase>(),
    shipPhase: vi.fn<typeof realShipPhase>(),
  });
}

const PLAN_FAILED: PlanResult = {
  ok: false,
  route: 'claude',
  specPath: '/tmp/wt/spec.md',
  model: 'm',
  designArtifact: null,
};

const buildPhase: typeof realBuildPhase = async () => {
  throw new Error('build must not run');
};

describe('runIssue — PLAN failure mapping (#3269)', () => {
  it('a PLAN result with parkReason config parks config and does not build', async () => {
    const planPhase = vi.fn<typeof realPlanPhase>().mockResolvedValue({
      ...PLAN_FAILED,
      escalate: 'PLAN could not write its spec to /x/plans/issue-1.md',
      parkReason: 'config',
    });
    const events: Array<[string, string]> = [];
    const outcome = await runIssue(
      request,
      policy,
      portsWith(planPhase, buildPhase, (t, m) => events.push([t, m])),
    );
    expect(outcome).toMatchObject({ state: 'parked', reason: 'config' });
    const parked = events.find(([type]) => type === 'config')?.[1] ?? '';
    expect(parked).toContain('/x/plans/issue-1.md');
    expect(parked).toContain('then fix the harness writable roots and run factory unpark 1');
  });

  it('a PLAN split escalation still escalates', async () => {
    const planPhase = vi
      .fn<typeof realPlanPhase>()
      .mockResolvedValue({ ...PLAN_FAILED, escalate: 'ESCALATE: please split this' });
    const outcome = await runIssue(
      request,
      policy,
      portsWith(planPhase, buildPhase, () => {}),
    );
    expect(outcome.state).toBe('escalated');
  });
});

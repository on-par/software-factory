import { describe, expect, it, vi } from 'vitest';

import type { buildPhase as realBuildPhase } from '../phases/build.js';
import type { checkPhase as realCheckPhase } from '../phases/check.js';
import type { planPhase as realPlanPhase } from '../phases/plan.js';
import type { shipPhase as realShipPhase } from '../phases/ship.js';
import { ModelRouter } from '../router/index.js';
import type { DesignArtifact } from '../types/index.js';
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

const OPEN_QUESTION = 'Where do test commands come from?';
const DESIGN: DesignArtifact = {
  restatedProblem: 'problem',
  approach: { chosen: 'chosen', rejected: [] },
  interfacesTouched: [],
  targetTypes: [],
  signatures: [],
  callGraph: [],
  behaviorContract: [],
  verificationPlan: [],
  riskBlastRadius: 'low',
  openQuestions: [OPEN_QUESTION],
};

describe('runIssue — no-diff park message (#3273)', () => {
  it.each([
    ['no_diff', 'build produced no diff against the base ref'],
    ['junk_only_diff', 'build changed only generated/cache files'],
  ] as const)('appends the %s detail to the park message and passes the plan open questions', async (reason, text) => {
    const planPhase = vi.fn<typeof realPlanPhase>().mockResolvedValue({
      ok: true,
      route: 'claude',
      specPath: '/tmp/wt/spec.md',
      model: 'm',
      designArtifact: DESIGN,
    });
    const buildPhase = vi.fn<typeof realBuildPhase>().mockResolvedValue({
      ok: false,
      model: 'm',
      route: 'claude',
      reason,
      noDiffCause: 'sandbox',
      noDiffDetail: 'cause: sandbox\nsandbox_apply: Operation not permitted',
    });
    const events: Array<[string, string]> = [];
    const outcome = await runIssue(
      request,
      policy,
      portsWith(planPhase, buildPhase, (t, m) => events.push([t, m])),
    );
    expect(outcome).toMatchObject({ state: 'parked', reason: 'fail' });
    const parked = events.find(([type]) => type === 'fail')?.[1] ?? '';
    expect(parked).toContain(text);
    expect(parked).toContain('cause: sandbox');
    expect(parked).toContain('sandbox_apply');
    expect(buildPhase.mock.calls[0][0].openQuestions).toEqual([OPEN_QUESTION]);
  });

  it('leaves the park message unchanged when the build carries no detail', async () => {
    const planPhase = vi
      .fn<typeof realPlanPhase>()
      .mockResolvedValue({ ok: true, route: 'claude', specPath: '/tmp/wt/spec.md', model: 'm', designArtifact: null });
    const buildPhase = vi
      .fn<typeof realBuildPhase>()
      .mockResolvedValue({ ok: false, model: 'm', route: 'claude', reason: 'no_diff' });
    const events: Array<[string, string]> = [];
    await runIssue(
      request,
      policy,
      portsWith(planPhase, buildPhase, (t, m) => events.push([t, m])),
    );
    expect(events.find(([type]) => type === 'fail')?.[1]).toBe(
      'build produced no diff against the base ref — no implementation was produced',
    );
    expect(buildPhase.mock.calls[0][0].openQuestions).toBeUndefined();
  });
});

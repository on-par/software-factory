import { describe, expect, it, vi } from 'vitest';

import { recordArgs } from '../test-support/recorders.js';
import type { BuildResult, buildPhase as realBuildPhase } from '../phases/build.js';
import type { CheckPhaseResult, checkPhase as realCheckPhase } from '../phases/check.js';
import type { PlanResult, planPhase as realPlanPhase } from '../phases/plan.js';
import type { ShipResult, shipPhase as realShipPhase } from '../phases/ship.js';
import { ModelRouter } from '../router/index.js';
import {
  COMMAND_MODELS as MODELS,
  COMMAND_ROUTES as ROUTES,
  runPolicy,
  runRequest,
  stubPorts,
} from './run-issue-test-helpers.js';
import { runIssue, type RunRequest } from './run-issue.js';

const request = runRequest({ modelPins: { build: 'my-model', sources: { build: 'repo' } } });

const policy = runPolicy({ models: MODELS, routes: ROUTES });

async function runWith(req: RunRequest): Promise<Parameters<typeof realBuildPhase>[0]> {
  const planPhase = vi.fn<typeof realPlanPhase>().mockResolvedValue({
    ok: true,
    route: 'claude',
    specPath: '/tmp/wt/spec.md',
    model: 'm',
    designArtifact: null,
  } satisfies PlanResult);
  const { calls: built, fn: buildPhase } = recordArgs<typeof realBuildPhase>(
    async () => ({ ok: true, model: 'my-model', route: 'command' }) satisfies BuildResult,
  );
  const checkPhase = vi.fn<typeof realCheckPhase>().mockResolvedValue({
    passed: true,
    summary: { failures: 0, passes: 1, skips: 0, total: 1, results: [] },
    reworkRounds: 0,
  } satisfies CheckPhaseResult);
  const shipPhase = vi.fn<typeof realShipPhase>().mockResolvedValue({ ok: true, prNumber: 42 } satisfies ShipResult);
  const ports = stubPorts({
    router: new ModelRouter(MODELS, ROUTES),
    planPhase,
    buildPhase,
    checkPhase,
    shipPhase,
  });
  await runIssue(req, policy, ports);
  return built[0]?.[0];
}

describe('runIssue — routePinned for BUILD (#2885)', () => {
  it('passes routePinned to BUILD when the repo pins the route', async () => {
    const build = await runWith({ ...request, preferredRoute: 'command' });
    expect(build.routePinned).toBe(true);
  });

  it('does not mark the route pinned when PLAN chose it', async () => {
    const build = await runWith(request);
    expect(build.routePinned).toBe(false);
  });
});

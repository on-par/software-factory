import { describe, expect, it, vi } from 'vitest';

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
import { runIssue } from './run-issue.js';

const request = runRequest({ modelPins: { build: 'my-model', sources: { build: 'repo' } } });

const policy = runPolicy({ models: MODELS, routes: ROUTES });

describe('runIssue — command build route (#2872)', () => {
  it('a build pin on a declared agentic harness runs BUILD on the command route without model_override_ignored', async () => {
    const events: Array<[string, string]> = [];
    const planOpts: Parameters<typeof realPlanPhase>[0][] = [];
    const buildOpts: Parameters<typeof realBuildPhase>[0][] = [];
    const checkOpts: Parameters<typeof realCheckPhase>[0][] = [];
    const planPhase = vi.fn<typeof realPlanPhase>().mockResolvedValue({
      ok: true,
      route: 'claude',
      specPath: '/tmp/wt/spec.md',
      model: 'm',
      designArtifact: null,
    } satisfies PlanResult);
    const buildPhase = vi
      .fn<typeof realBuildPhase>()
      .mockResolvedValue({ ok: true, model: 'my-model', route: 'command' } satisfies BuildResult);
    const checkPhase = vi.fn<typeof realCheckPhase>().mockResolvedValue({
      passed: true,
      summary: { failures: 0, passes: 1, skips: 0, total: 1, results: [] },
      reworkRounds: 0,
    } satisfies CheckPhaseResult);
    const shipPhase = vi.fn<typeof realShipPhase>().mockResolvedValue({ ok: true, prNumber: 42 } satisfies ShipResult);
    const ports = stubPorts({
      router: new ModelRouter(MODELS, ROUTES),
      events: () => (type: string, msg: string) => events.push([type, msg]),
      planPhase: async (o) => (planOpts.push(o), planPhase(o)),
      buildPhase: async (o) => (buildOpts.push(o), buildPhase(o)),
      checkPhase: async (o) => (checkOpts.push(o), checkPhase(o)),
      shipPhase,
    });

    await runIssue(request, policy, ports);

    expect(planOpts).toHaveLength(1);
    expect(planOpts[0]?.preferredRoute).toBe('command');
    expect(buildOpts[0]).toMatchObject({
      route: 'command',
      modelOverride: 'my-model',
      pinnedModel: true,
    });
    expect(events.some(([t]) => t === 'model_override_ignored')).toBe(false);
    expect(checkOpts[0]?.reworkRoute).toBe('command');
    expect(checkOpts[0]?.reworkModel).toBe('my-model');
  });
});

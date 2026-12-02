import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterAll, describe, expect, it, vi } from 'vitest';

import type { BuildResult, buildPhase as realBuildPhase } from '../phases/build.js';
import type { CheckPhaseResult, checkPhase as realCheckPhase } from '../phases/check.js';
import type { PlanResult, planPhase as realPlanPhase } from '../phases/plan.js';
import type { ShipResult, shipPhase as realShipPhase } from '../phases/ship.js';
import type { DesignArtifact } from '../types/index.js';
import { ModelRouter } from '../router/index.js';
import { workKeyFromIssue } from '../work/work-key.js';
import { LaneFileGuard } from './lane-file-guard.js';
import {
  COMMAND_MODELS as MODELS,
  COMMAND_ROUTES as ROUTES,
  runPolicy,
  runRequest,
  stubPorts,
} from './run-issue-test-helpers.js';
import { runIssue } from './run-issue.js';

const breakerDir = mkdtempSync(join(tmpdir(), 'run-issue-lane-claim-'));
afterAll(() => rmSync(breakerDir, { recursive: true, force: true }));

const request = runRequest({ modelPins: { build: 'my-model', sources: { build: 'repo' } } });

const policy = runPolicy({ models: MODELS, routes: ROUTES });

const design: DesignArtifact = {
  restatedProblem: 'problem',
  approach: { chosen: 'chosen', rejected: [] },
  interfacesTouched: [],
  targetTypes: [{ name: 'Thing', file: 'src/shared.ts', kind: 'changed' }],
  signatures: [],
  callGraph: [],
  behaviorContract: [],
  verificationPlan: [],
  riskBlastRadius: 'low',
  openQuestions: [],
};

describe('runIssue — stale lane-file claim reaping (#3063)', () => {
  it('reaps a stale claim via ports.laneClaimStaleness and proceeds to BUILD', async () => {
    const guard = new LaneFileGuard(join(breakerDir, 'lane-files.json'));
    await guard.register('o/r', workKeyFromIssue(100), ['src/shared.ts']);
    const events: Array<[string, string]> = [];
    const buildPhase = vi
      .fn<typeof realBuildPhase>()
      .mockResolvedValue({ ok: true, model: 'my-model', route: 'command' } satisfies BuildResult);
    const ports = stubPorts({
      router: new ModelRouter(MODELS, ROUTES),
      events: () => (type, msg) => events.push([type, msg]),
      planPhase: vi.fn<typeof realPlanPhase>().mockResolvedValue({
        ok: true,
        route: 'claude',
        specPath: '/tmp/wt/spec.md',
        model: 'm',
        designArtifact: design,
      } satisfies PlanResult),
      buildPhase,
      checkPhase: vi.fn<typeof realCheckPhase>().mockResolvedValue({
        passed: true,
        summary: { failures: 0, passes: 1, skips: 0, total: 1, results: [] },
        reworkRounds: 0,
      } satisfies CheckPhaseResult),
      shipPhase: vi.fn<typeof realShipPhase>().mockResolvedValue({ ok: true, prNumber: 42 } satisfies ShipResult),
      laneFileGuard: guard,
      laneClaimStaleness: async () => 'issue-closed',
    });
    const outcome = await runIssue({ ...request, issue: 200 }, policy, ports);
    expect(outcome).not.toMatchObject({ reason: 'held' });
    expect(buildPhase).toHaveBeenCalled();
    expect(events.some(([type, msg]) => type === 'lane_file_claim_reaped' && msg.includes('#100'))).toBe(true);
  });

  it('a failing claim release logs lane_file_release_failed and the run still finishes', async () => {
    const guard = new LaneFileGuard(join(breakerDir, 'lane-files-release-fail.json'));
    vi.spyOn(guard, 'release').mockRejectedValue(new Error('ENOSPC: no space left on device'));
    const events: Array<[string, string]> = [];
    const ports = stubPorts({
      router: new ModelRouter(MODELS, ROUTES),
      events: () => (type, msg) => events.push([type, msg]),
      planPhase: vi.fn<typeof realPlanPhase>().mockResolvedValue({
        ok: true,
        route: 'claude',
        specPath: '/tmp/wt/spec.md',
        model: 'm',
        designArtifact: design,
      } satisfies PlanResult),
      buildPhase: vi
        .fn<typeof realBuildPhase>()
        .mockResolvedValue({ ok: true, model: 'my-model', route: 'command' } satisfies BuildResult),
      checkPhase: vi.fn<typeof realCheckPhase>().mockResolvedValue({
        passed: true,
        summary: { failures: 0, passes: 1, skips: 0, total: 1, results: [] },
        reworkRounds: 0,
      } satisfies CheckPhaseResult),
      shipPhase: vi.fn<typeof realShipPhase>().mockResolvedValue({ ok: true, prNumber: 42 } satisfies ShipResult),
      laneFileGuard: guard,
    });
    await expect(runIssue(request, policy, ports)).resolves.toBeDefined();
    expect(events.some(([type, msg]) => type === 'lane_file_release_failed' && msg.includes('#1'))).toBe(true);
    expect(await guard.claimsForIssue(workKeyFromIssue(1))).toHaveLength(1);
  });
});

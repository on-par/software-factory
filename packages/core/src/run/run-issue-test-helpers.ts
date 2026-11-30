import { join } from 'node:path';

import type { Octokit } from '@octokit/rest';
import { afterAll, vi } from 'vitest';

import type { ModelsConfig, RoutesConfig } from '../config/index.js';
import { createTempDirs } from '../harness/temp-dir.js';
import type { BuildResult, buildPhase as realBuildPhase } from '../phases/build.js';
import type { CheckPhaseResult, checkPhase as realCheckPhase } from '../phases/check.js';
import type { PlanResult, planPhase as realPlanPhase } from '../phases/plan.js';
import type { ShipResult, shipPhase as realShipPhase } from '../phases/ship.js';
import { ProviderBreaker } from '../router/breaker.js';
import { ModelRouter } from '../router/index.js';
import type { WorkRequest } from '../work/index.js';
import type { RunPolicy } from './policy.js';
import type { RunPorts, RunRequest } from './run-issue.js';

export const WORK: WorkRequest = {
  id: 'github-issue:o/r#1',
  kind: 'github-issue',
  title: 'Fix the thing',
  brief: 'do the thing',
  acceptanceCriteria: [],
};

export const PLAN_OK: PlanResult = {
  ok: true,
  route: 'codex',
  specPath: '/tmp/wt/spec.md',
  model: 'm',
  designArtifact: null,
};
export const BUILD_OK: BuildResult = { ok: true, model: 'm', route: 'codex' };
export const CHECK_OK: CheckPhaseResult = {
  passed: true,
  summary: { failures: 0, passes: 1, skips: 0, total: 1, results: [] },
  reworkRounds: 0,
};
export const SHIP_OK: ShipResult = { ok: true, prNumber: 42 };

export const EMPTY_ROUTES: RoutesConfig = { version: 1, routes: {} };
export const EMPTY_MODELS: ModelsConfig = {
  version: 1,
  models: {},
  tiers: {},
  failover: { triggers: [], maxRetries: 0, cooldownMs: 0 },
  routingRules: {},
};

export const COMMAND_ROUTES: RoutesConfig = {
  version: 1,
  routes: {
    build_claude: { tier: 'worker', description: 'stub', requires: 'claude' },
    build_codex: { tier: 'worker', description: 'stub', requires: 'codex' },
    build_command: { tier: 'worker', description: 'stub', requires: 'command' },
  },
};
export const COMMAND_MODELS: ModelsConfig = {
  version: 1,
  models: {
    'my-model': {
      provider: 'custom',
      tier: 'worker',
      costPerMtokInput: 0,
      costPerMtokOutput: 0,
      contextWindow: 1000,
      capabilities: [],
      envKey: null,
      harness: 'my-agent',
    },
  },
  tiers: { worker: ['my-model'] },
  failover: { triggers: [], maxRetries: 0, cooldownMs: 0 },
  routingRules: {},
  harnesses: {
    'my-agent': { command: 'my-agent {model}', prompt: 'stdin', output: 'stdout', agentic: true, usage: 'none' },
  },
};

export function runRequest(overrides: Partial<RunRequest> = {}): RunRequest {
  return {
    issue: 1,
    repo: 'o/r',
    branch: 'issue-1-fix-the-thing',
    specPath: '/tmp/wt/spec.md',
    work: WORK,
    startedAt: '2026-01-01T00:00:00.000Z',
    options: { interactive: false, autoRework: true, approvePlan: false, sandboxDisabled: false },
    timeouts: { plan: 60, build: 60, check: 60, approval: 60, tests: 60 },
    modelPins: { sources: {} },
    codexDisabled: false,
    skipCI: false,
    failover: { enabled: false, cooldownMs: 60_000, fallbackModel: 'claude-sonnet-5' },
    efficiency: { maxReworkRounds: 1, fastPath: false },
    processGroupGraceMs: 50,
    ...overrides,
  };
}

export function runPolicy(overrides: Partial<RunPolicy> = {}): RunPolicy {
  return {
    models: EMPTY_MODELS,
    routes: EMPTY_ROUTES,
    sandbox: { enabled: false, runtime: 'auto', network: { allow: [] }, resources: { cpuMs: 0, memMb: 0 } },
    budget: {},
    effective: {} as RunPolicy['effective'],
    ...overrides,
  };
}

const tempDirs = createTempDirs();
afterAll(() => tempDirs.cleanup());
let breakerDir: string | undefined;
let breakerCount = 0;

export function breakerPath(): string {
  breakerDir ??= tempDirs.makeSync('run-issue-breaker-');
  breakerCount += 1;
  return join(breakerDir, `breaker-${breakerCount}.json`);
}

export function phaseMocks() {
  const phases = {
    planPhase: vi.fn<typeof realPlanPhase>(),
    buildPhase: vi.fn<typeof realBuildPhase>(),
    checkPhase: vi.fn<typeof realCheckPhase>(),
    shipPhase: vi.fn<typeof realShipPhase>(),
  };
  const reset = () => {
    phases.planPhase.mockReset().mockResolvedValue(PLAN_OK);
    phases.buildPhase.mockReset().mockResolvedValue(BUILD_OK);
    phases.checkPhase.mockReset().mockResolvedValue(CHECK_OK);
    phases.shipPhase.mockReset().mockResolvedValue(SHIP_OK);
  };
  reset();
  return { phases, reset };
}

export function stubPorts(overrides: Partial<RunPorts> = {}): RunPorts {
  return {
    router: new ModelRouter(EMPTY_MODELS, EMPTY_ROUTES),
    octokit: {} as Octokit,
    workspace: { path: '/tmp/wt', dispose: async () => {} },
    events: () => () => {},
    breaker: new ProviderBreaker(breakerPath()),
    resolveConstitution: () => null,
    ...phaseMocks().phases,
    ...overrides,
  };
}

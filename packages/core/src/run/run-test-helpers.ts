import type { ModelsConfig, RoutesConfig } from '../config/index.js';
import type { BuildResult } from '../phases/build.js';
import type { CheckPhaseResult } from '../phases/check.js';
import type { PlanResult } from '../phases/plan.js';
import type { WorkRequest } from '../work/index.js';
import type { RunPolicy } from './policy.js';
import type { RunRequest } from './run-issue.js';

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

export const WORK: WorkRequest = {
  id: 'github-issue:o/r#1',
  kind: 'github-issue',
  title: 'Fix the thing',
  brief: 'do the thing',
  acceptanceCriteria: [],
};

export const ROUTES: RoutesConfig = { version: 1, routes: {} };
export const MODELS: ModelsConfig = {
  version: 1,
  models: {},
  tiers: {},
  failover: { triggers: [], maxRetries: 0, cooldownMs: 0 },
  routingRules: {},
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
    models: MODELS,
    routes: ROUTES,
    sandbox: { enabled: false, runtime: 'auto', network: { allow: [] }, resources: { cpuMs: 0, memMb: 0 } },
    budget: {},
    effective: {} as RunPolicy['effective'],
    ...overrides,
  };
}

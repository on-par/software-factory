import { beforeEach, describe, expect, it, vi } from 'vitest';

import type { ModelsConfig, RoutesConfig } from '../config/index.js';
import type { CheckPhaseResult, checkPhase as realCheckPhase } from '../phases/check.js';
import type { shipPhase as realShipPhase } from '../phases/ship.js';
import { ModelRouter } from '../router/index.js';
import type { CheckSummary } from '../types/index.js';
import type { RunPolicy } from './policy.js';
import { phaseMocks, stubPorts, WORK } from './run-issue-test-helpers.js';
import { runIssue, type RunRequest } from './run-issue.js';

const { phases, reset } = phaseMocks();
const { checkPhase, shipPhase } = phases;
const shipCalls: Parameters<typeof realShipPhase>[0][] = [];
const checkCalls: Parameters<typeof realCheckPhase>[0][] = [];

const CHECK_SUMMARY: CheckSummary = { failures: 0, passes: 1, skips: 0, total: 1, results: [] };
const CHECK_OK: CheckPhaseResult = { passed: true, summary: CHECK_SUMMARY, reworkRounds: 0 };

const ROUTES: RoutesConfig = {
  version: 1,
  routes: { build_codex: { tier: 'worker', description: 'stub', requires: 'codex' } },
};

const MODELS: ModelsConfig = {
  version: 1,
  models: {},
  tiers: {},
  failover: { triggers: [], maxRetries: 0, cooldownMs: 0 },
  routingRules: {},
};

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
};

const request = (overrides: Partial<RunRequest> = {}): RunRequest => ({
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
  sizeGateMode: 'off',
  ...overrides,
});

function run(overrides: Partial<RunRequest>) {
  const ports = stubPorts({
    router: new ModelRouter(MODELS, ROUTES),
    events: () => vi.fn(),
    ...phases,
  });
  return runIssue(request(overrides), policy, ports);
}

beforeEach(() => {
  reset();
  shipCalls.length = checkCalls.length = 0;
  checkPhase.mockReset().mockImplementation(async (opts) => (checkCalls.push(opts), CHECK_OK));
  shipPhase.mockReset().mockImplementation(async (opts) => (shipCalls.push(opts), { ok: true, prNumber: 7 }));
});

describe('runIssue — parentBaseRef from --base-branch (#3764)', () => {
  it('passes the stripped parentBaseRef to shipPhase as baseBranch', async () => {
    await run({ parentBaseRef: 'origin/feat/x' });
    expect(shipCalls[0].baseBranch).toBe('feat/x');
  });

  it('passes parentBaseRef to checkPhase', async () => {
    await run({ parentBaseRef: 'origin/feat/x' });
    expect(checkCalls[0].parentBaseRef).toBe('origin/feat/x');
  });

  it('omits baseBranch when parentBaseRef is unset', async () => {
    await run({});
    expect(shipCalls[0]).not.toHaveProperty('baseBranch');
  });
});

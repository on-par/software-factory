import { beforeEach, describe, expect, it, vi } from 'vitest';

import type { ModelsConfig, RoutesConfig } from '../config/index.js';
import { ModelRouter } from '../router/index.js';
import { recordArgs } from '../test-support/recorders.js';
import type { RunPolicy } from './policy.js';
import { CHECK_OK, phaseMocks, stubPorts, WORK } from './run-issue-test-helpers.js';
import { runIssue, type RunPorts, type RunRequest } from './run-issue.js';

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

const { phases, reset } = phaseMocks();
const { checkPhase } = phases;

function baseRequest(): RunRequest {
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
  };
}

function basePolicy(): RunPolicy {
  return {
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
}

function basePorts(overrides: Partial<RunPorts> = {}): RunPorts {
  return stubPorts({
    router: new ModelRouter(MODELS, ROUTES),
    ...phases,
    ...overrides,
  });
}

beforeEach(reset);

const recordState = () => recordArgs<NonNullable<RunPorts['recordRunState']>>(async () => {});

describe('runIssue — #3194: persisted run state', () => {
  it('calls recordRunState with planning, building, checking, shipping, then ready with the PR number', async () => {
    const { calls: stateUpdates, fn: recordRunState } = recordState();
    const outcome = await runIssue(baseRequest(), basePolicy(), basePorts({ recordRunState }));
    expect(outcome.state).toBe('ready');
    const updates = stateUpdates.map(([u]) => u);
    expect(updates.map((u) => u.status)).toEqual(['planning', 'building', 'checking', 'shipping', 'ready']);
    expect(updates.at(-1)).toMatchObject({ prNumber: (outcome as { prNumber?: number }).prNumber });
    for (const u of updates.slice(1)) expect(u.branch).toBe(baseRequest().branch);
  });

  it('records parked with the failing checker outputs when CHECK parks', async () => {
    checkPhase.mockResolvedValue({
      passed: false,
      summary: { ...CHECK_OK.summary, results: [{ checker: 'tests', result: 'FAIL', details: 'nope' }] },
      reworkRounds: 1,
      failureSignature: 'sig-1',
    });
    const { calls: stateUpdates, fn: recordRunState } = recordState();
    await runIssue(baseRequest(), basePolicy(), basePorts({ recordRunState }));
    const last = stateUpdates.at(-1)?.[0];
    expect(last?.status).toBe('parked');
    expect(last?.failures).toEqual([{ checker: 'tests', result: 'FAIL', details: 'nope' }]);
  });

  it('logs run_state_failed but does not change the outcome when recordRunState rejects', async () => {
    const baseline = await runIssue(baseRequest(), basePolicy(), basePorts());
    const events: Array<[string, string]> = [];
    const log = vi.fn((type: string, message: string) => events.push([type, message]));
    const recordRunState = vi.fn().mockRejectedValue(new Error('disk full'));
    const outcome = await runIssue(baseRequest(), basePolicy(), basePorts({ recordRunState, events: () => log }));
    expect(outcome).toEqual(baseline);
    const failures = events.filter(([type]) => type === 'run_state_failed');
    expect(failures).toHaveLength(5);
    expect(failures[0][1]).toContain('disk full');
  });
});

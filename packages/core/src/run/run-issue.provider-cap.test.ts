import { describe, expect, it, vi } from 'vitest';

import type { ModelsConfig, RoutesConfig } from '../config/index.js';
import { HarnessError } from '../harness/index.js';
import type { BuildResult, buildPhase as realBuildPhase } from '../phases/build.js';
import type { planPhase as realPlanPhase } from '../phases/plan.js';
import { ProviderBreaker } from '../router/breaker.js';
import { ModelRouterError } from '../router/executor-error.js';
import { ModelRouter } from '../router/index.js';
import { breakerPath, PLAN_OK, runPolicy, runRequest, stubPorts } from './run-issue-test-helpers.js';
import { runIssue, type RunRequest } from './run-issue.js';

const ROUTES: RoutesConfig = {
  version: 1,
  routes: { plan: { tier: 'planners', description: 'stub' } },
};

const HOUR = 60 * 60_000;

function modelsConfig(): ModelsConfig {
  const base = {
    tier: 'planners',
    costPerMtokInput: 0,
    costPerMtokOutput: 0,
    contextWindow: 1000,
    capabilities: [],
    envKey: null,
  };
  return {
    version: 1,
    models: {
      'claude-plan': { ...base, provider: 'anthropic' },
      'gpt-plan': { ...base, provider: 'openai' },
    },
    tiers: { planners: ['claude-plan', 'gpt-plan'] },
    failover: { triggers: ['usage_cap', 'rate_limit', 'unavailable'], maxRetries: 0, cooldownMs: 0 },
    routingRules: {},
  };
}

const request = runRequest({ failover: { enabled: true, cooldownMs: 60_000, fallbackModel: 'claude-sonnet-5' } });
const policy = runPolicy();

interface Setup {
  open?: Record<string, number>;
  openAuth?: string[];
  failClaude?: HarnessError | Error;
  failPlan?: Error;
  request?: Partial<RunRequest>;
}

async function run(setup: Setup = {}) {
  const breaker = new ProviderBreaker(breakerPath());
  for (const [provider, cooldownMs] of Object.entries(setup.open ?? {})) {
    await breaker.open(provider, 'usage_cap', cooldownMs);
  }
  for (const provider of setup.openAuth ?? []) await breaker.openUntilCredentialsChange(provider, 'error');
  const called: string[] = [];
  const events: Array<[string, string]> = [];
  const extras: Array<[string, unknown]> = [];
  const executor = {
    runModel: async (model: string) => {
      called.push(model);
      if (model === 'claude-plan' && setup.failClaude) throw setup.failClaude;
      return 'planned';
    },
  };
  const router = new ModelRouter(modelsConfig(), ROUTES, false, executor);
  const planPhase = vi.fn<typeof realPlanPhase>(async (opts) => {
    if (setup.failPlan) throw setup.failPlan;
    const result = await router.run('plan', 'p', {
      modelOverride: opts.modelOverride,
      modelFallbacks: opts.modelFallbacks,
      skipProviders: opts.skipProviders,
      onProviderFailure: opts.onProviderFailure,
      onLog: (msg) => opts.log('router', msg),
    });
    return { ...PLAN_OK, route: 'claude', model: result.model };
  });
  const buildPhase = vi
    .fn<typeof realBuildPhase>()
    .mockResolvedValue({ ok: true, model: 'm', route: 'claude' } satisfies BuildResult);
  const ports = stubPorts({
    router,
    events: () => (type: string, msg: string, extra?: { allProvidersDown?: unknown }) => {
      events.push([type, msg]);
      if (extra?.allProvidersDown) extras.push([type, extra.allProvidersDown]);
    },
    breaker,
    planPhase,
    buildPhase,
  });
  const before = Date.now();
  const outcome = await runIssue({ ...request, ...setup.request }, policy, ports);
  return { outcome, called, events, extras, planPhase, buildPhase, before, after: Date.now() };
}

const types = (events: Array<[string, string]>) => events.map(([t]) => t);

describe('runIssue — stage-boundary provider gate (#3226)', () => {
  it('PLAN skips an open provider and runs on the next configured one', async () => {
    const { outcome, called, events } = await run({ open: { anthropic: HOUR } });
    expect(called).toEqual(['gpt-plan']);
    expect(events.find(([t]) => t === 'provider_breaker_skip')?.[1]).toContain('anthropic');
    expect(outcome.state).toBe('ready');
    expect(types(events)).not.toContain('fail');
  });

  it('every plan provider timed-open releases provider-cap before any model call', async () => {
    const { outcome, called, events, before, after } = await run({
      open: { anthropic: 2 * HOUR, openai: 4 * HOUR },
    });
    expect(outcome).toMatchObject({ state: 'released', reason: 'provider-cap', providers: ['anthropic', 'openai'] });
    const resetAt = Date.parse((outcome as { resetAt: string }).resetAt);
    expect(resetAt).toBeGreaterThanOrEqual(before + 2 * HOUR - 1000);
    expect(resetAt).toBeLessThanOrEqual(after + 2 * HOUR + 1000);
    expect(called).toEqual([]);
    expect(types(events)).toContain('provider-cap-released');
    expect(types(events)).not.toContain('fail');
    expect(types(events)).not.toContain('escalate');
  });

  it('with auto_failover disabled an open first provider releases instead of failing over', async () => {
    const { outcome, called } = await run({
      open: { anthropic: HOUR },
      request: { failover: { ...request.failover, enabled: false } },
    });
    expect(outcome).toMatchObject({ state: 'released', reason: 'provider-cap', providers: ['anthropic'] });
    expect(called).toEqual([]);
  });

  it('a usage_cap PLAN failure that leaves every provider timed-open releases', async () => {
    const { outcome, called, events } = await run({
      open: { openai: 3 * HOUR },
      failClaude: new HarnessError('You have hit your usage limit', 'usage_cap'),
      request: { modelPins: { sources: {}, plan: 'claude-plan' } },
    });
    expect(called).toEqual(['claude-plan']);
    expect(outcome).toMatchObject({ state: 'released', reason: 'provider-cap' });
    expect(types(events)).not.toContain('fail');
  });

  it.each([
    ['no configured secondary', true],
    ['failover disabled', false],
  ])('a plan pin with %s releases provider-cap without calling another provider', async (_name, enabled) => {
    const { outcome, called } = await run({
      failClaude: new HarnessError('You have hit your usage limit', 'usage_cap'),
      request: { modelPins: { sources: {}, plan: 'claude-plan' }, failover: { ...request.failover, enabled } },
    });
    expect(called).toEqual(['claude-plan']);
    expect(outcome).toMatchObject({ state: 'released', reason: 'provider-cap' });
  });

  it('a non-provider PLAN failure (error, schema_invalid) still parks fail', async () => {
    for (const reason of ['error', 'schema_invalid'] as const) {
      const { outcome } = await run({
        open: { openai: 3 * HOUR },
        failClaude: new HarnessError('boom', reason),
      });
      expect(outcome).toMatchObject({ state: 'parked', reason: 'fail' });
    }
  });

  it('every plan provider auth-open parks all_providers_down before any model call', async () => {
    const { outcome, called, events, extras } = await run({ openAuth: ['anthropic', 'openai'] });
    expect(called).toEqual([]);
    expect(outcome).toMatchObject({
      state: 'parked',
      reason: 'all_providers_down',
      providersDown: { stage: 'plan', detail: 'untimed_breakers', providers: ['anthropic', 'openai'] },
    });
    expect(types(events).filter((t) => t === 'all_providers_down')).toHaveLength(1);
    expect(types(events)).not.toContain('fail');
    expect(extras).toEqual([
      [
        'all_providers_down',
        expect.objectContaining({
          stage: 'plan',
          detail: 'untimed_breakers',
          nextAvailableAt: null,
          issue: request.issue,
          providers: [
            { provider: 'anthropic', reason: 'error', until: 'credentials-change' },
            { provider: 'openai', reason: 'error', until: 'credentials-change' },
          ],
        }),
      ],
    ]);
  });

  it('only_metered_left from PLAN parks all_providers_down with one event', async () => {
    const { outcome, events, extras } = await run({
      failPlan: new ModelRouterError('only metered providers left', 'usage_cap', [], 'only_metered_left'),
      request: { modelPins: { sources: {}, plan: 'claude-plan' } },
    });
    expect(outcome).toMatchObject({
      state: 'parked',
      reason: 'all_providers_down',
      providersDown: { stage: 'plan', detail: 'only_metered_left', providers: [] },
    });
    expect(types(events).filter((t) => t === 'all_providers_down')).toHaveLength(1);
    expect(extras[0][1]).toMatchObject({
      detail: 'only_metered_left',
      providers: [{ provider: 'anthropic', reason: 'metered', until: null }],
    });
  });

  it('a blocked BUILD releases before buildPhase when every build candidate is timed-open', async () => {
    const breaker = new ProviderBreaker(breakerPath());
    const router = new ModelRouter(
      { ...modelsConfig(), tiers: { planners: ['claude-plan', 'gpt-plan'], worker: ['claude-plan'] } },
      {
        version: 1,
        routes: {
          plan: { tier: 'planners', description: 'stub' },
          build_claude: { tier: 'worker', description: 'stub' },
        },
      },
      false,
      { runModel: async () => 'x' },
    );
    const buildPhase: typeof realBuildPhase = async () => {
      throw new Error('build must not run');
    };
    const ports = stubPorts({
      router,
      breaker,
      planPhase: async () => {
        await breaker.open('anthropic', 'usage_cap', HOUR);
        return { ...PLAN_OK, route: 'claude' };
      },
      buildPhase,
    });
    const outcome = await runIssue({ ...request, failover: { ...request.failover, enabled: false } }, policy, ports);
    expect(outcome).toMatchObject({
      state: 'released',
      reason: 'provider-cap',
      providers: ['anthropic'],
      route: 'claude',
    });
  });
});

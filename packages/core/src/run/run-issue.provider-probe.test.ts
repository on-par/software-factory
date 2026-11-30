import { readFileSync } from 'node:fs';

import { afterAll, describe, expect, it } from 'vitest';

import type { ModelsConfig, RoutesConfig } from '../config/index.js';
import type { ProviderOrder } from '../config/provider-order.js';
import { createTempDirs } from '../harness/temp-dir.js';
import type { buildPhase as realBuildPhase } from '../phases/build.js';
import { recordArgs } from '../test-support/recorders.js';
import type { planPhase as realPlanPhase } from '../phases/plan.js';
import type { ProviderRestoredPayload } from '../events/payloads.js';
import { ProviderBreaker } from '../router/breaker.js';
import { ModelRouterError } from '../router/executor-error.js';
import { ModelRouter } from '../router/index.js';
import { makeRepo } from '../test-support/git-repo.js';
import type { ProviderProbe } from './provider-probe.js';
import { breakerPath, CHECK_OK, PLAN_OK, runPolicy, runRequest, stubPorts } from './run-issue-test-helpers.js';
import { runIssue } from './run-issue.js';

const ROUTES: RoutesConfig = {
  version: 1,
  routes: {
    plan: { tier: 'planners', description: 'stub' },
    build_claude: { tier: 'worker', description: 'stub', requires: 'claude' },
    build_codex: { tier: 'worker', description: 'stub', requires: 'codex' },
  },
};

const base = { costPerMtokInput: 0, costPerMtokOutput: 0, contextWindow: 1000, capabilities: [], envKey: null };
const claude = { ...base, provider: 'anthropic' as const, harness: 'claude-cli' };
const codex = { ...base, provider: 'openai' as const, harness: 'codex-cli', codex: true };
const opencodeGo = {
  ...base,
  provider: 'custom' as const,
  harness: 'opencode',
  providerModel: 'opencode-go/deepseek-v4-flash',
};

const MODELS: ModelsConfig = {
  version: 1,
  models: {
    'claude-boss': { ...claude, tier: 'planners' },
    'codex-boss': { ...codex, tier: 'planners' },
    'og-boss': { ...opencodeGo, tier: 'planners' },
    'claude-worker': { ...claude, tier: 'worker' },
    'codex-worker': { ...codex, tier: 'worker' },
    'og-worker': { ...opencodeGo, tier: 'worker' },
  },
  tiers: { planners: ['claude-boss', 'codex-boss', 'og-boss'], worker: ['claude-worker', 'codex-worker', 'og-worker'] },
  failover: { triggers: ['usage_cap'], maxRetries: 0, cooldownMs: 0 },
  routingRules: {},
};

const ORDER: ProviderOrder = {
  boss: ['claude-boss', 'codex-boss', 'og-boss'],
  worker: ['claude-worker', 'codex-worker', 'og-worker'],
  checker: ['claude-worker', 'codex-worker', 'og-worker'],
  triage: ['claude-worker', 'codex-worker', 'og-worker'],
};

const tempDirs = createTempDirs();
afterAll(() => tempDirs.cleanup());

const CAPPED_UNTIL_0700 = '2026-10-20T12:00:00.000Z';
const T_0630 = Date.parse('2026-10-20T11:30:00Z');
const T_0705 = Date.parse('2026-10-20T12:05:00Z');

interface Setup {
  startAt?: number;
  probe: ProviderProbe;
}

async function run(setup: Setup) {
  let t = setup.startAt ?? T_0630;
  const restored: ProviderRestoredPayload[] = [];
  const file = breakerPath();
  const breaker = new ProviderBreaker(file, () => t, { onClose: (r) => restored.push(r) });
  await breaker.open('anthropic', 'usage_cap', 30 * 60_000, { cappedUntil: CAPPED_UNTIL_0700 });
  const events: Array<[string, string]> = [];
  const router = new ModelRouter(MODELS, ROUTES);
  let stageSkip: ReadonlySet<string> | undefined;
  const original = router.setStageSkipProviders.bind(router);
  router.setStageSkipProviders = (providers) => {
    stageSkip = providers;
    original(providers);
  };
  const { calls: planned, fn: planPhase } = recordArgs<typeof realPlanPhase>(async (opts) => ({
    ...PLAN_OK,
    route: 'claude',
    model: opts.modelOverride ?? 'm',
  }));
  const { calls: built, fn: buildPhase } = recordArgs<typeof realBuildPhase>(async (opts) => {
    t = T_0705;
    return { ok: true, model: opts.modelOverride ?? 'm', route: opts.route };
  });
  let checkSkip: ReadonlySet<string> | undefined;
  const checkPhase = async () => ((checkSkip = stageSkip), CHECK_OK);
  const { calls: probed, fn: probeProvider } = recordArgs(setup.probe);
  const ports = stubPorts({
    router,
    workspace: { path: makeRepo(tempDirs, 'run-issue-repo-', { 'a.txt': 'a' }), dispose: async () => {} },
    events: () => (type: string, msg: string) => void events.push([type, msg]),
    breaker,
    probeProvider,
    planPhase,
    buildPhase,
    checkPhase,
  });
  const request = runRequest({
    failover: { enabled: true, cooldownMs: 60_000, fallbackModel: 'claude-sonnet-5' },
    providerOrder: ORDER,
  });
  const outcome = await runIssue(request, runPolicy(), ports);
  const entry = (JSON.parse(readFileSync(file, 'utf8')) as { providers: Record<string, { cappedUntil?: string }> })
    .providers.anthropic;
  return { outcome, events, restored, probed, planned, built, breaker, entry, checkSkip: () => checkSkip };
}

describe('runIssue — restore probe at the phase boundary (#3339)', () => {
  it('a capped preferred provider is probed after its reset and the next phase goes back to it (2026-10-20)', async () => {
    const r = await run({ probe: async () => {} });
    expect(r.outcome.state).toBe('ready');
    expect(r.built[0]?.[0].route).toBe('codex');
    expect(r.probed).toEqual([['claude-worker']]);
    expect(r.restored).toEqual([{ provider: 'anthropic', at: '2026-10-20T12:05:00.000Z', cause: 'probe' }]);
    expect(r.checkSkip()?.has('anthropic') ?? false).toBe(false);
    expect((await r.breaker.status('anthropic')).open).toBe(false);
  });

  it('a probe that hits usage_cap with no reset keeps CHECK on codex and re-caps claude until 08:05 CT with no provider_capped', async () => {
    const r = await run({
      probe: async () => {
        throw new ModelRouterError('cap', 'usage_cap', [{ model: 'claude-worker', reason: 'usage_cap', ok: false }]);
      },
    });
    expect(r.outcome.state).toBe('ready');
    expect(r.probed).toHaveLength(1);
    expect(r.checkSkip()?.has('anthropic')).toBe(true);
    expect(r.entry?.cappedUntil).toBe('2026-10-20T13:05:00.000Z');
    expect(r.events.map(([type]) => type)).not.toContain('provider_capped');
    expect(r.restored).toEqual([]);
  });

  it('a probe that fails for another reason keeps claude capped and logs it', async () => {
    const r = await run({
      probe: async () => {
        throw new ModelRouterError('slow', 'timeout', [{ model: 'claude-worker', reason: 'timeout', ok: false }]);
      },
    });
    expect(r.outcome.state).toBe('ready');
    expect(r.events.some(([type, msg]) => type === 'router' && msg.includes('restore probe failed'))).toBe(true);
    expect(r.checkSkip()?.has('anthropic')).toBe(true);
    expect((await r.breaker.status('anthropic')).open).toBe(true);
  });

  it("PLAN's boundary probes before the cap gate", async () => {
    const r = await run({ startAt: T_0705, probe: async () => {} });
    expect(r.probed).toHaveLength(1);
    expect(r.planned[0]?.[0].modelOverride).toBe('claude-boss');
    expect(r.restored.map((x) => x.cause)).toEqual(['probe']);
  });
});

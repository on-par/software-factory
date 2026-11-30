import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { loadModelsConfig, loadRoutesConfig, type ModelsConfig, type RoutesConfig } from '../config/index.js';
import { applyRepoConfig } from '../config/repo.js';
import { createTempDirs } from '../harness/temp-dir.js';
import { runnableBuildRoutes } from '../phases/plan.js';
import { HarnessError } from '../harness/index.js';
import type { SandboxPolicy } from '../sandbox/index.js';
import type { ExecFn, FailoverReason, FetchFn, ModelExecutorContext } from './index.js';
import { failoversFrom, ModelExecutorError, ModelRouter, ModelRouterError } from './index.js';
import { probeOllama, resetOllamaProbeCache } from './ollama-probe.js';
import { StubModelExecutor } from './stub.js';
import { recordArgs } from '../test-support/recorders.js';

type ModelDef = ModelsConfig['models'][string];
type StubScript = NonNullable<ConstructorParameters<typeof StubModelExecutor>[0]>['scripts'];
type Step = NonNullable<NonNullable<StubScript>['plan']>[number];

const def = (provider: ModelDef['provider'] = 'custom', extra: Partial<ModelDef> = {}): ModelDef => ({
  provider,
  tier: 'boss',
  costPerMtokInput: 0,
  costPerMtokOutput: 0,
  contextWindow: 1000,
  capabilities: [],
  envKey: null,
  ...extra,
});

const cfg = (defs: Record<string, ModelDef>, extra: Partial<ModelsConfig> = {}): ModelsConfig => ({
  version: 1,
  models: defs,
  tiers: { boss: Object.keys(defs) },
  failover: { triggers: ['rate_limit', 'unavailable', 'auth'], maxRetries: 2, cooldownMs: 0 },
  routingRules: {},
  ...extra,
});

const models = cfg({ 'stub-model': def() });
const twoModels = cfg({ 'model-a': def('anthropic'), 'model-b': def('anthropic') });
const providerModels = cfg({ 'claude-preferred': def('anthropic'), 'gpt-fallback': def('openai', { codex: true }) });
const sameProviderModels = cfg({ 'claude-preferred': def('anthropic'), 'claude-sibling': def('anthropic') });
const sameProviderThenOther = (triggers?: string[]): ModelsConfig => {
  const base = cfg({ 'anth-a': def('anthropic'), 'anth-b': def('anthropic'), 'oai-x': def('openai') });
  return triggers ? { ...base, failover: { ...base.failover, triggers } } : base;
};

const routes: RoutesConfig = {
  version: 1,
  routes: {
    plan: { tier: 'boss', description: 'stub' },
    build_claude: { tier: 'boss', description: 'stub' },
  },
};

const sd = (reason: string) => `msg="stub failure: ${reason}" exitCode=1`;
const failAt = (model: string, reason: FailoverReason) => ({ model, reason, ok: false, detail: sd(reason) });
const ok = (model: string) => ({ model, reason: null, ok: true });
const fail = (reason: FailoverReason): Step => ({ fail: reason });
const out = (output: string): Step => ({ output });

function stubbed(config: ModelsConfig, steps: Step[], task: 'plan' | 'build_claude' = 'plan', execFn?: ExecFn) {
  const stub = new StubModelExecutor({ scripts: { [task]: steps } });
  const router = new ModelRouter(config, routes, false, stub, undefined, undefined, execFn);
  return { stub, router };
}

function logger() {
  const logs: string[] = [];
  return { logs, onLog: (m: string) => void logs.push(m) };
}

const caught = (p: Promise<unknown>): Promise<any> => p.catch((e) => e);

function scripted(failures: Record<string, () => Error>, output?: string) {
  const seen: string[] = [];
  return {
    seen,
    runModel: async (model: string) => {
      seen.push(model);
      const failure = failures[model];
      if (failure) throw failure();
      return output ?? `OUT ${model}`;
    },
  };
}

async function drainMicrotasksAndYield(): Promise<void> {
  for (let i = 0; i < 100; i++) await Promise.resolve();
  await new Promise((resolve) => setTimeout(resolve, 0));
}

const unreachableOllama = async () => ({
  reachable: false as const,
  endpoint: 'http://127.0.0.1:11434',
  reason: 'ECONNREFUSED',
});

describe('shipped routing', () => {
  const realModels = loadModelsConfig();
  const realRoutes = loadRoutesConfig();
  const stub = new StubModelExecutor({ scripts: {} });

  it('drops claude-cli models when only the codex CLI is on PATH (#2406)', () => {
    const router = new ModelRouter(realModels, realRoutes);
    const probed: string[] = [];
    router.skipMissingHarnessClis((cmd) => {
      probed.push(cmd);
      return cmd === 'codex';
    });
    expect(router.resolveAll('build_claude')).toEqual([]);
    expect(router.resolveAll('build_codex').length).toBeGreaterThan(0);
    const plan = router.resolveAll('plan');
    expect(plan).toContain('gpt-5.6-terra-high');
    expect(plan.some((m) => router.registryRef.getHarnessId(m) === 'claude-cli')).toBe(false);
    expect(router.resolveAll('triage')).toContain('gpt-5.6-luna-high');
    expect(probed.filter((c) => c === 'claude')).toHaveLength(1);
  });

  it('drops codex-cli models when only the claude CLI is on PATH and keeps all without a filter', () => {
    const router = new ModelRouter(realModels, realRoutes);
    expect(router.resolveAll('build_codex').length).toBeGreaterThan(0);
    router.skipMissingHarnessClis((cmd) => cmd === 'claude');
    expect(router.resolveAll('build_codex')).toEqual([]);
    expect(router.resolveAll('build_claude').length).toBeGreaterThan(0);
    expect(router.resolve('plan')).toBe('claude-opus-5');
  });

  it('routes readiness_judge to claude-haiku-5-5 ahead of claude-sonnet-5 only (#783)', () => {
    const router = new ModelRouter(realModels, realRoutes);
    expect(router.getTier('readiness_judge')).toBe('triage_cheap');
    const judge = router.resolveAll('readiness_judge');
    expect(judge.indexOf('claude-haiku-5-5')).toBeGreaterThanOrEqual(0);
    expect(judge.indexOf('claude-haiku-5-5')).toBe(judge.indexOf('claude-sonnet-5') - 1);
    for (const task of ['decompose', 'triage']) {
      expect(router.resolveAll(task)).not.toContain('claude-haiku-5-5');
    }
  });

  it('resolves build_codex to Terra medium first and lets modelOverride win (#529)', async () => {
    const overrideStub = new StubModelExecutor({ scripts: { build_codex: [out('FROM SOL')] } });
    const router = new ModelRouter(realModels, realRoutes, false, overrideStub, false, false);
    expect(router.resolveAll('build_codex')).toEqual(['gpt-5.6-terra-medium', 'gpt-5.6-sol', 'gpt-5.1-codex']);
    const result = await router.run('build_codex', 'do it', { modelOverride: 'gpt-5.6-sol' });
    expect(result.model).toBe('gpt-5.6-sol');
  });

  it('resolves plan to Terra high under the Codex GPT provider path (#529)', () => {
    const codexOnlyModels = applyRepoConfig(realModels, {
      version: 2,
      providers: { anthropic: false, ollama: false },
      models: { pins: { triage: 'gpt-5.1-codex' } },
    });
    const router = new ModelRouter(codexOnlyModels, realRoutes, false, stub, false, false);
    expect(router.resolve('plan')).toBe('gpt-5.6-terra-high');
    expect(router.registryRef.getCodexFlag('gpt-5.6-terra-high')).toContain('model_reasoning_effort=high');
  });
});

describe('triage-tier failover to Codex (#2466)', () => {
  const realModels = loadModelsConfig();
  const realRoutes = loadRoutesConfig();

  function signedOut() {
    const calls: string[] = [];
    const router: ModelRouter = new ModelRouter(realModels, realRoutes, false, {
      probeOllama: unreachableOllama,
      runModel: async (model: string) => {
        calls.push(model);
        if (router.registryRef.getHarnessId(model) === 'claude-cli') {
          throw new HarnessError('Failed to authenticate: OAuth session expired', 'local_auth');
        }
        return 'DONE';
      },
    });
    const harnessOf = (model: string) => router.registryRef.getHarnessId(model);
    return { router, calls, harnessOf };
  }

  it('stays on Claude in one call, then skips the signed-out Claude for the run (#3228, #2495)', async () => {
    const { router, calls, harnessOf } = signedOut();
    const { logs, onLog } = logger();
    await expect(router.run('triage', 'triage', { onLog })).rejects.toMatchObject({ reason: 'local_auth' });
    expect(calls.length).toBeGreaterThan(0);
    expect(calls.every((m) => harnessOf(m) === 'claude-cli')).toBe(true);
    await router.run('plan', 'plan', { onLog });
    await router.run('triage', 'triage', { onLog });
    expect(calls.filter((m) => harnessOf(m) === 'claude-cli')).toHaveLength(1);
    expect(logs).toContain('claude-cli is not signed in; skipping it for the rest of this run');
    expect(router.resolveAll('build_claude')).toEqual([]);
    expect(runnableBuildRoutes(router)).toEqual(['codex']);
    await expect(router.run('build_claude', 'build')).rejects.toMatchObject({ reason: 'local_auth' });
  });

  it('reports a local_auth failure to the local-auth sink once, naming only the agent (#2733)', async () => {
    const { router } = signedOut();
    const { calls: reported, fn: sink } = recordArgs(() => {});
    router.setLocalAuthSink(sink);
    await router.run('triage', 'triage').catch(() => undefined);
    await router.run('plan', 'plan');
    expect(reported).toEqual([['claude']]);
  });

  it('a throwing local-auth sink never breaks failover (#2733)', async () => {
    const { router } = signedOut();
    router.setLocalAuthSink(() => {
      throw new Error('disk full');
    });
    await expect(router.run('triage', 'triage')).rejects.toMatchObject({ reason: 'local_auth' });
    expect((await router.run('plan', 'plan')).output).toBe('DONE');
  });

  it('never attempts Claude when only the codex CLI is installed', async () => {
    const { router, calls, harnessOf } = signedOut();
    router.skipMissingHarnessClis((cmd) => cmd === 'codex');
    const result = await router.run('triage', 'triage');
    expect(calls.every((m) => harnessOf(m) === 'codex-cli')).toBe(true);
    expect(result.model).toBe('gpt-5.6-luna-high');
  });

  it('fails with one error naming the task when no agent CLI is installed', async () => {
    const { router } = signedOut();
    router.skipMissingHarnessClis(() => false);
    await expect(router.run('triage', 'triage')).rejects.toThrow(/triage/);
  });
});

describe('ModelRouter with StubModelExecutor', () => {
  it('returns canned responses without invoking a CLI', async () => {
    const { stub, router } = stubbed(models, [out('SCRIPTED PLAN')]);
    const result = await router.run('plan', 'do it');
    expect(result.output).toBe('SCRIPTED PLAN');
    expect(result.model).toBe('stub-model');
    expect(result.attempts).toEqual([ok('stub-model')]);
    expect(result.failoverReason).toBeUndefined();
    expect(stub.calls).toHaveLength(1);
    expect('cost' in result).toBe(false);
  });

  it('ends the call on usage cap without retry or cross-provider fallback and reports the provider (#3228)', async () => {
    const config = cfg({ 'model-a': def('anthropic'), 'model-b': def('openai') });
    const { stub, router } = stubbed(config, [fail('usage_cap'), out('RECOVERED')]);
    const { calls: infos, fn: onProviderFailure } = recordArgs(() => {});
    const err = await caught(router.run('plan', 'do it', { onProviderFailure }));
    expect(err).toBeInstanceOf(ModelRouterError);
    expect(err.reason).toBe('usage_cap');
    expect(err.attempts).toEqual([failAt('model-a', 'usage_cap')]);
    expect(stub.calls.map((c) => c.model)).toEqual(['model-a']);
    expect(infos).toEqual([[expect.objectContaining({ provider: 'anthropic', reason: 'usage_cap' })]]);
  });

  it('opens a failed provider and ends an override call instead of using a cross-provider fallback (#3228)', async () => {
    const { stub, router } = stubbed(providerModels, [fail('usage_cap'), out('FROM GPT')]);
    const { calls: infos, fn: onProviderFailure } = recordArgs(() => {});
    await expect(
      router.run('plan', 'do it', {
        modelOverride: 'claude-preferred',
        modelFallbacks: ['gpt-fallback'],
        onProviderFailure,
      }),
    ).rejects.toMatchObject({ reason: 'usage_cap' });
    expect(stub.calls).toHaveLength(1);
    expect(infos).toEqual([[expect.objectContaining({ provider: 'anthropic', reason: 'usage_cap' })]]);
  });

  it('does not retry or fail over a local_auth model and opens no provider breaker (#2494)', async () => {
    const { stub, router } = stubbed(sameProviderModels, [fail('local_auth'), out('AGAIN'), out('SIBLING')]);
    const { calls: infos, fn: onProviderFailure } = recordArgs(() => {});
    const err = await caught(
      router.run('plan', 'do it', {
        modelOverride: 'claude-preferred',
        modelFallbacks: ['claude-sibling'],
        onProviderFailure,
      }),
    );
    expect(err).toBeInstanceOf(ModelRouterError);
    expect(err.reason).toBe('local_auth');
    expect(err.attempts.map((a: { model: string }) => a.model)).toEqual(['claude-preferred']);
    expect(stub.calls).toHaveLength(1);
    expect(infos).toEqual([]);
  });

  it('retries a simulated rate limit and then succeeds', async () => {
    const { stub, router } = stubbed(models, [fail('rate_limit'), out('RECOVERED')]);
    const result = await router.run('plan', 'do it');
    expect(result.output).toBe('RECOVERED');
    expect(result.attempts).toEqual([failAt('stub-model', 'rate_limit'), ok('stub-model')]);
    expect(stub.calls).toHaveLength(2);
  });

  it.each([
    ['one model retried', models, 'error', ['stub-model', 'stub-model']],
    ['two models', twoModels, 'timeout', ['model-a', 'model-b']],
  ] as const)('lists each attempt when all models are exhausted (%s)', async (_label, config, reason, chain) => {
    const { stub, router } = stubbed(config, [fail(reason), fail(reason)]);
    const err = await caught(router.run('plan', 'do it'));
    expect(err).toBeInstanceOf(ModelRouterError);
    expect(err.message).toBe(
      `All models failed for task 'plan': ${chain.map((m) => `${m}(${reason}: ${sd(reason)})`).join(', ')}`,
    );
    expect(err.reason).toBe(reason);
    expect(err.attempts).toEqual(chain.map((m) => failAt(m, reason)));
    expect(stub.calls).toHaveLength(2);
  });

  it.each([
    ['429 too many', 1, 'rate_limit'],
    ['quota exceeded', 1, 'usage_cap'],
    ['anything', 124, 'timeout'],
    ['no content', 1, 'empty_response'],
    ['Error: boom', 1, 'error'],
    ['mysterious', 1, 'unknown'],
    ['rate limit hit', 1, 'rate_limit'],
    ['insufficient credit', 1, 'usage_cap'],
    ['Failed to authenticate: OAuth session expired and could not be refreshed', 1, 'local_auth'],
    ['schema_invalid: proposal must be an object', 1, 'schema_invalid'],
    ['apply_failed: file could not be read', 1, 'apply_failed'],
    ['verification failed: exit 1', 1, 'verify_failed'],
  ] as const)('classifies %j with exit code %i as %s', (stderr, exitCode, expected) => {
    expect(new ModelRouter(models, routes).classifyFailure(stderr, exitCode)).toBe(expected);
  });

  it('retries rate limits then fails over to the next model', async () => {
    const steps = [fail('rate_limit'), fail('rate_limit'), fail('rate_limit'), out('RECOVERED')];
    const { stub, router } = stubbed(twoModels, steps);
    const result = await router.run('plan', 'do it');
    expect(result.output).toBe('RECOVERED');
    expect(result.model).toBe('model-b');
    expect(stub.calls).toHaveLength(4);
    expect(result.attempts).toEqual([...Array(3).fill(failAt('model-a', 'rate_limit')), ok('model-b')]);
  });

  it('awaits cooldown between rate-limit retries', async () => {
    const config: ModelsConfig = { ...twoModels, failover: { ...twoModels.failover, cooldownMs: 1000 } };
    const stub = new StubModelExecutor({
      scripts: { plan: [fail('rate_limit'), fail('rate_limit'), fail('rate_limit'), out('RECOVERED')] },
    });
    const sleepCalls: number[] = [];
    let releaseSleep!: () => void;
    const sleepFn = (ms: number) => {
      sleepCalls.push(ms);
      return new Promise<void>((resolve) => {
        releaseSleep = resolve;
      });
    };
    const router = new ModelRouter(config, routes, false, stub, undefined, undefined, undefined, sleepFn);
    let settled = false;
    const promise = router.run('plan', 'do it');
    const settle = () => {
      settled = true;
    };
    void promise.then(settle, settle);

    await drainMicrotasksAndYield();
    expect(settled).toBe(false);
    expect(stub.calls).toHaveLength(1);

    for (let releases = 0; !settled; releases++) {
      if (releases >= 10) throw new Error(`router.run did not settle (sleeps=${JSON.stringify(sleepCalls)})`);
      releaseSleep();
      await drainMicrotasksAndYield();
    }
    const result = await promise;
    expect(sleepCalls).toEqual([1000, 1000]);
    expect(result.output).toBe('RECOVERED');
    expect(result.model).toBe('model-b');
  });

  it("throws when a route's tier has no available models", async () => {
    const { stub, router } = stubbed({ ...models, tiers: { boss: [] } }, []);
    await expect(router.run('plan', 'do it')).rejects.toThrow("No available models for task 'plan'");
    expect(stub.calls).toHaveLength(0);
  });

  it.each([
    ['timeout', [fail('timeout'), out('RECOVERED')]],
    ['empty_response', [fail('empty_response'), out('RECOVERED')]],
    ['error', [fail('error'), fail('error'), out('RECOVERED')]],
  ] as const)('surfaces failoverReason %s on the winning result after failing over', async (reason, steps) => {
    const { stub, router } = stubbed(twoModels, [...steps]);
    const result = await router.run('plan', 'do it');
    expect(result.model).toBe('model-b');
    expect(result.output).toBe('RECOVERED');
    expect(result.failoverReason).toBe(reason);
    expect(result.attempts.at(0)).toEqual(failAt('model-a', reason));
    expect(stub.calls).toHaveLength(steps.length);
  });

  it('preserves detail when a bare error collapses to unknown (regression)', async () => {
    const exec = scripted({ 'stub-model': () => new Error('spawn claude EAGAIN') });
    const { logs, onLog } = logger();
    const err = await caught(new ModelRouter(models, routes, false, exec).run('plan', 'do it', { onLog }));
    expect(exec.seen).toHaveLength(1);
    expect(err.attempts).toEqual([
      { model: 'stub-model', reason: 'unknown', ok: false, detail: 'msg="spawn claude EAGAIN"' },
    ]);
    expect(logs).toContain('stub-model failed (unknown) on plan');
    expect(logs).toContain('stub-model failure detail on plan: msg="spawn claude EAGAIN"');
    expect(err.message).toContain('unknown: msg="spawn claude EAGAIN"');
  });

  it('carries sanitized child-process fields in the failure detail', async () => {
    const exec = scripted({
      'stub-model': () =>
        Object.assign(new Error('Command failed: claude'), {
          code: 'EAGAIN',
          signal: 'SIGKILL',
          killed: true,
          stderr: `ANTHROPIC_API_KEY=sk-live-abc123 ${'x'.repeat(1000)}`,
        }),
    });
    const { logs, onLog } = logger();
    await new ModelRouter(models, routes, false, exec).run('plan', 'do it', { onLog }).catch(() => {});
    const detailLog = logs.find((msg) => msg.includes('failure detail'));
    for (const part of ['code=EAGAIN', 'signal=SIGKILL', 'killed=true', '…', '[redacted]']) {
      expect(detailLog).toContain(part);
    }
    expect(detailLog).not.toContain('x'.repeat(1000));
    expect(detailLog).not.toContain('sk-live-abc123');
  });

  it.each(['', '   \n\t '])('records one empty_response attempt for output %j without retrying', async (output) => {
    const { stub, router } = stubbed(models, [out(output)]);
    const { logs, onLog } = logger();
    const err = await caught(router.run('plan', 'do it', { onLog }));
    expect(err.attempts).toEqual([{ model: 'stub-model', reason: 'empty_response', ok: false }]);
    expect(logs).toContain('stub-model failed (empty_response) on plan');
    expect(err.message).toBe("All models failed for task 'plan': stub-model(empty_response)");
    expect(err.reason).toBe('empty_response');
    expect(stub.calls).toHaveLength(1);
  });

  it('fails over to the next model after an empty_response attempt', async () => {
    const { router } = stubbed(twoModels, [out(''), out('RECOVERED')]);
    const result = await router.run('plan', 'do it');
    expect(result.output).toBe('RECOVERED');
    expect(result.attempts).toEqual([{ model: 'model-a', reason: 'empty_response', ok: false }, ok('model-b')]);
  });

  it.each(['schema_invalid', 'apply_failed', 'verify_failed'] as const)(
    'stops the failover chain on a non-retryable %s reason',
    async (reason) => {
      const { stub, router } = stubbed(twoModels, [fail(reason), out('SHOULD NOT BE REACHED')]);
      const { logs, onLog } = logger();
      const err = await caught(router.run('plan', 'do it', { onLog }));
      expect(err).toBeInstanceOf(ModelRouterError);
      expect(err.reason).toBe(reason);
      expect(err.attempts).toEqual([failAt('model-a', reason)]);
      expect(stub.calls).toEqual([{ model: 'model-a', prompt: 'do it', task: 'plan' }]);
      expect(logs).toContain(`model-a failed (${reason}) on plan`);
      expect(logs).toContain(`model-a failed (${reason}) on plan — non-retryable, not failing over`);
    },
  );

  it.each([
    [false, 'real-model'],
    [true, 'exp-model'],
  ])('with allowExperimental=%s resolves %s first', (allow, expected) => {
    const config = cfg({ 'exp-model': def('custom', { experimental: true }), 'real-model': def() });
    const router = new ModelRouter(config, routes, false, new StubModelExecutor(), allow);
    expect(router.resolve('plan')).toBe(expected);
  });

  it('filters resolved models to non-cloud Ollama models in local-only mode', () => {
    const config = cfg({
      'codex-model': def('openai', { codex: true }),
      'ollama-cloud': def('ollama', { providerModel: 'glm-5.2:cloud' }),
      'ollama-local': def('ollama', { providerModel: 'qwen2.5-coder:14b' }),
    });
    const router = new ModelRouter(config, routes, false, new StubModelExecutor(), true, true);
    expect(router.resolveAll('plan')).toEqual(['ollama-local']);
  });

  it('keeps agentic harness models for a build task and drops non-agentic ones', () => {
    const declared = { command: 'agent {model}', prompt: 'stdin', output: 'stdout', usage: 'none' } as const;
    const declaredModels = cfg(
      {
        'declared-agentic': def('custom', { codex: true, harness: 'my-agent' }),
        'declared-chat': def('custom', { codex: true, harness: 'chat-only' }),
      },
      { harnesses: { 'my-agent': { ...declared, agentic: true }, 'chat-only': { ...declared, agentic: false } } },
    );
    const builtIn = cfg({ 'agentic-model': def('anthropic'), 'non-agentic-model': def('ollama') });
    const resolve = (config: ModelsConfig) =>
      new ModelRouter(config, routes, false, new StubModelExecutor()).resolveAll('build_claude');
    expect(resolve(declaredModels)).toEqual(['declared-agentic']);
    expect(resolve(builtIn)).toEqual(['agentic-model']);
  });

  it.each([
    ['a typed ModelExecutorError', () => new ModelExecutorError('cap', 'usage_cap', { exitCode: 1 }), 'usage_cap'],
    ['a HarnessError', () => new HarnessError('timed out', 'timeout'), 'timeout'],
    [
      'stderr, ignoring a bolted-on reason',
      () => Object.assign(new Error('boom'), { reason: 'usage_cap', stderr: 'quota exceeded', exitCode: 1 }),
      'usage_cap',
    ],
  ] as const)('reads the failover reason from %s without retrying', async (_label, error, reason) => {
    const exec = scripted({ 'stub-model': error });
    const err = await caught(new ModelRouter(models, routes, false, exec).run('plan', 'do it'));
    expect(err.attempts[0]).toMatchObject({ model: 'stub-model', reason, ok: false });
    expect(exec.seen).toHaveLength(1);
  });

  it('sets failoverReason when a typed error with zero retries fails over to the second model', async () => {
    const config: ModelsConfig = { ...twoModels, failover: { ...twoModels.failover, maxRetries: 0 } };
    const exec = scripted({ 'model-a': () => new ModelExecutorError('cap', 'rate_limit', { exitCode: 1 }) });
    const result = await new ModelRouter(config, routes, false, exec).run('plan', 'do it');
    expect(result.model).toBe('model-b');
    expect(result.failoverReason).toBe('rate_limit');
    expect(exec.seen).toHaveLength(2);
  });

  it('records the tracePath detail from a ModelExecutorError', async () => {
    const exec = scripted({
      'stub-model': () => new ModelExecutorError('failed', 'error', { tracePath: '/tmp/t.json' }),
    });
    const err = await caught(new ModelRouter(models, routes, false, exec).run('plan', 'do it'));
    expect(err.attempts[0].detail).toContain('trace=/tmp/t.json');
  });
});

describe('ModelRouter sandbox threading', () => {
  const sandboxPolicy: SandboxPolicy = {
    runtime: 'sandbox-exec',
    worktree: '/tmp/factory-worktree',
    writablePaths: ['/tmp/factory-worktree'],
    writableFilePrefixes: [],
    allowHosts: [],
    cpuMs: 300_000,
    memMb: 4096,
  };

  function ctxRouter() {
    const seen: ModelExecutorContext[] = [];
    const router = new ModelRouter(models, routes, false, {
      runModel: async (_m: string, _p: string, ctx: ModelExecutorContext) => {
        seen.push(ctx);
        return 'ok';
      },
    });
    return { seen, router };
  }

  it('threads the sandbox policy into the executor context', async () => {
    const { seen, router } = ctxRouter();
    await router.run('plan', 'do it', { sandbox: sandboxPolicy });
    expect(seen[0].sandbox).toBe(sandboxPolicy);
  });

  it('leaves ctx.sandbox undefined and threads Codex workspace settings', async () => {
    const { seen, router } = ctxRouter();
    router.setCodexFullAccessTasks(['build_codex']);
    router.setCodexWorkspacePaths({ primaryRepoRoot: '/repo', writableRoots: ['/repo/.factory/state'] });
    await router.run('plan', 'do it');
    expect(seen[0].sandbox).toBeUndefined();
    expect(seen[0].codexFullAccessTasks).toEqual(['build_codex']);
    expect(seen[0].writableRoots).toEqual(['/repo/.factory/state']);
    expect(seen[0].primaryRepoRoot).toBe('/repo');
  });

  it('invokes onSandboxEvent for a sandbox_violation and still fails over', async () => {
    const exec = scripted({
      'model-a': () => new HarnessError('denied', 'timeout', { stderr: 'Operation not permitted' }),
    });
    const events: { type: string; detail: string }[] = [];
    const result = await new ModelRouter(twoModels, routes, false, exec).run('plan', 'do it', {
      sandbox: sandboxPolicy,
      onSandboxEvent: (type, detail) => events.push({ type, detail }),
    });
    expect(events).toEqual([{ type: 'sandbox_violation', detail: 'Operation not permitted' }]);
    expect(result.model).toBe('model-b');
    expect(exec.seen).toHaveLength(2);
  });

  it.each([undefined, { ...sandboxPolicy, runtime: 'none' as const }])(
    'does not call onSandboxEvent without an outer sandbox (%j)',
    async (sandbox) => {
      const exec = scripted({
        'stub-model': () => new HarnessError('denied', 'error', { stderr: 'Operation not permitted' }),
      });
      const events: string[] = [];
      await new ModelRouter(models, routes, false, exec)
        .run('plan', 'do it', { sandbox, onSandboxEvent: (type) => events.push(type) })
        .catch(() => {});
      expect(events).toEqual([]);
    },
  );
});

describe('ModelRouter worktree reset guard', () => {
  const tempDirs = createTempDirs();
  let worktree: string;

  beforeEach(async () => {
    worktree = await tempDirs.make('router-worktree-guard-');
  });
  afterEach(() => tempDirs.cleanup());

  function fakeGit(opts: { toplevel?: Error; resetError?: Error } = {}) {
    const calls: string[] = [];
    let statusCalls = 0;
    const execFn: ExecFn = async (cmd) => {
      calls.push(cmd);
      const reply = (stdout: string) => ({ stdout, stderr: '' });
      if (/git rev-parse --show-toplevel/.test(cmd)) {
        if (opts.toplevel) throw opts.toplevel;
        return reply(`${worktree}\n`);
      }
      if (/git rev-parse HEAD/.test(cmd)) return reply('abc123\n');
      if (/git status --porcelain/.test(cmd)) return reply(++statusCalls === 1 ? '' : ' M src/x.ts\n?? junk.txt\n');
      if (/git diff HEAD/.test(cmd)) return reply('diff text\n');
      if (/git reset --hard/.test(cmd)) {
        if (opts.resetError) throw opts.resetError;
        return reply('');
      }
      if (/git clean -fd/.test(cmd)) return reply('');
      throw new Error(`unhandled fake git command: ${cmd}`);
    };
    const resetIndex = () => calls.findIndex((c) => c.startsWith('git reset --hard'));
    return { execFn, calls, resetIndex };
  }

  it.each([
    ['a failed attempt', fail('timeout')],
    ['the empty-output backstop', out('')],
  ])('resets the worktree after %s before failing over', async (_label, first) => {
    const { execFn, calls, resetIndex } = fakeGit();
    const { router } = stubbed(twoModels, [first, out('RECOVERED')], 'build_claude', execFn);
    const { logs, onLog } = logger();
    const result = await router.run('build_claude', 'do it', { worktree, onLog });
    expect(result.model).toBe('model-b');
    expect(result.output).toBe('RECOVERED');
    expect(calls).toContain(`git reset --hard 'abc123'`);
    expect(resetIndex()).toBeGreaterThanOrEqual(0);
    expect(calls.findIndex((c) => c.startsWith('git clean -fd'))).toBeGreaterThan(resetIndex());
    expect(logs.some((m) => m.includes('Reset worktree to pre-attempt state after model-a failure'))).toBe(true);
  });

  it('issues zero git commands for non-agentic tasks', async () => {
    const { execFn, calls } = fakeGit();
    const { router } = stubbed(twoModels, [fail('timeout'), out('OK')], 'plan', execFn);
    expect((await router.run('plan', 'do it', { worktree })).model).toBe('model-b');
    expect(calls).toHaveLength(0);
  });

  it('failover still works when the worktree guard is disabled', async () => {
    const { execFn, resetIndex } = fakeGit({ toplevel: new Error('not a repo') });
    const { router } = stubbed(twoModels, [fail('timeout'), out('OK')], 'build_claude', execFn);
    expect((await router.run('build_claude', 'do it', { worktree })).model).toBe('model-b');
    expect(resetIndex()).toBe(-1);
  });

  it.each([
    ['timeout', fail('timeout')],
    ['empty_response', out('')],
  ])('aborts failover when the reset after %s fails', async (reason, first) => {
    const { execFn } = fakeGit({ resetError: new Error('reset exploded') });
    const { stub, router } = stubbed(twoModels, [first, out('OK')], 'build_claude', execFn);
    const err = await caught(router.run('build_claude', 'do it', { worktree }));
    expect(err.message).toMatch(/aborting failover to avoid mixing attempt state/);
    expect(err.message).toContain(reason);
    expect(stub.calls).toHaveLength(1);
  });

  it('skips the reset on a non-retryable failure', async () => {
    const { execFn, resetIndex } = fakeGit();
    const { router } = stubbed(twoModels, [fail('verify_failed'), out('NOPE')], 'build_claude', execFn);
    const err = await caught(router.run('build_claude', 'do it', { worktree }));
    expect(err.reason).toBe('verify_failed');
    expect(resetIndex()).toBe(-1);
  });
});

describe('failoversFrom', () => {
  type Attempts = Parameters<typeof failoversFrom>[0];
  it.each<[string, Attempts, ReturnType<typeof failoversFrom>]>([
    [
      'a same-model retry then success',
      [
        { model: 'A', reason: 'rate_limit', ok: false },
        { model: 'A', reason: null, ok: true },
      ],
      [],
    ],
    [
      'one model switch',
      [
        { model: 'A', reason: 'rate_limit', ok: false, detail: 'boom' },
        { model: 'B', reason: null, ok: true },
      ],
      [{ model: 'A', reason: 'rate_limit', detail: 'boom' }],
    ],
    [
      'mixed retries and multi-hop failover',
      [
        { model: 'A', reason: 'rate_limit', ok: false },
        { model: 'A', reason: 'rate_limit', ok: false, detail: 'still limited' },
        { model: 'B', reason: 'error', ok: false, detail: 'boom on B' },
        { model: 'C', reason: null, ok: true },
      ],
      [
        { model: 'A', reason: 'rate_limit', detail: 'still limited' },
        { model: 'B', reason: 'error', detail: 'boom on B' },
      ],
    ],
    ['a final failure with nothing to switch to', [{ model: 'A', reason: 'error', ok: false, detail: 'boom' }], []],
  ])('handles %s', (_label, attempts, expected) => {
    expect(failoversFrom(attempts)).toEqual(expected);
  });
});

describe('Ollama reachability probe', () => {
  beforeEach(() => {
    resetOllamaProbeCache();
    vi.stubEnv('OLLAMA_BASE_URL', 'http://127.0.0.1:11434');
  });
  afterEach(() => vi.unstubAllEnvs());

  const ollamaModels = cfg({ 'qwen2.5-coder:14b': def('ollama'), 'claude-sonnet-5': def('anthropic') });
  const claudeOnly = cfg({ 'claude-sonnet-5': def('anthropic') });
  const okResponse = { ok: true, status: 200, statusText: 'OK', text: async () => '', json: async () => ({}) };

  const setup = (fetchStub: FetchFn, withProbe = true) => {
    const { calls: seen, fn: runModel } = recordArgs(async (_model: string) => 'OK');
    const executor = withProbe ? { runModel, probeOllama: () => probeOllama(fetchStub) } : { runModel };
    return { seen, executor };
  };
  const down = () =>
    recordArgs(async () => {
      throw new TypeError('fetch failed', { cause: { code: 'ECONNREFUSED' } });
    });

  it('skips Ollama models with one log line, probing once across routed tasks', async () => {
    const { calls: urls, fn } = down();
    const { seen, executor } = setup(fn);
    const { logs, onLog } = logger();
    const result = await new ModelRouter(ollamaModels, routes, false, executor).run('plan', 'p', { onLog });
    await new ModelRouter(ollamaModels, routes, false, executor).run('plan', 'p', { onLog });
    expect(result.model).toBe('claude-sonnet-5');
    expect(logs.filter((l) => l.startsWith('Trying qwen'))).toEqual([]);
    expect(
      logs.filter((l) => l.startsWith('Skipping Ollama models: http://127.0.0.1:11434 unreachable (')),
    ).toHaveLength(1);
    expect(seen.some(([m]) => m === 'qwen2.5-coder:14b')).toBe(false);
    expect(urls).toHaveLength(1);
  });

  it('keeps Ollama-first ordering when the Ollama probe succeeds', async () => {
    const { executor } = setup(recordArgs(async () => okResponse).fn);
    const { logs, onLog } = logger();
    await new ModelRouter(ollamaModels, routes, false, executor).run('plan', 'p', { onLog });
    expect(logs.find((l) => l.startsWith('Trying'))).toContain('qwen2.5-coder:14b');
    expect(logs.some((l) => l.startsWith('Skipping Ollama'))).toBe(false);
  });

  it('does not probe when the executor has no probeOllama', async () => {
    const { seen, executor } = setup(down().fn, false);
    const result = await new ModelRouter(ollamaModels, routes, false, executor).run('plan', 'p');
    expect(result.model).toBe('qwen2.5-coder:14b');
    expect(seen).toHaveLength(1);
  });

  it('throws unavailable naming the endpoint when every model is Ollama and unreachable', async () => {
    const { executor } = setup(down().fn);
    const router = new ModelRouter(ollamaModels, routes, false, executor);
    const err = await caught(router.run('plan', 'p', { modelOverride: 'qwen2.5-coder:14b', modelFallbacks: [] }));
    expect(err).toBeInstanceOf(ModelRouterError);
    expect(err.reason).toBe('unavailable');
    expect(err.message).toContain('http://127.0.0.1:11434');
    expect(err.attempts).toEqual([]);
  });

  it('does not probe for chains with no Ollama model', async () => {
    const { calls: urls, fn } = down();
    await new ModelRouter(claudeOnly, routes, false, setup(fn).executor).run('plan', 'p');
    expect(urls).toHaveLength(0);
  });
});

describe('missing harness CLI (#2629)', () => {
  const realModels = loadModelsConfig();
  const realRoutes = loadRoutesConfig();
  const codexOnly = (cmd: string) => cmd === 'codex';

  function setup() {
    const calls: string[] = [];
    const router = new ModelRouter(realModels, realRoutes, false, {
      probeOllama: unreachableOllama,
      runModel: async (model: string) => {
        calls.push(model);
        return 'OK';
      },
    });
    return { router, calls, harnessOf: (model: string) => router.registryRef.getHarnessId(model) };
  }

  it('never attempts a claude-cli override or fallback when the claude CLI is missing', async () => {
    const { router, calls, harnessOf } = setup();
    router.skipMissingHarnessClis(codexOnly);
    const result = await router.run('plan', 'p', {
      modelOverride: 'claude-opus-5',
      modelFallbacks: ['gpt-5.6-terra-high'],
    });
    expect(calls.some((m) => harnessOf(m) === 'claude-cli')).toBe(false);
    expect(result.model).toBe('gpt-5.6-terra-high');
    expect(result.attempts.some((a) => harnessOf(a.model) === 'claude-cli')).toBe(false);
    calls.length = 0;
    expect(harnessOf((await router.run('plan', 'p')).model)).toBe('codex-cli');
    expect(calls.some((m) => harnessOf(m) === 'claude-cli')).toBe(false);
  });

  it('logs exactly one skip line per missing harness across repeated runs', async () => {
    const { router } = setup();
    router.skipMissingHarnessClis(codexOnly);
    const { logs, onLog } = logger();
    for (const task of ['plan', 'plan', 'plan', 'triage']) await router.run(task, 'p', { onLog });
    expect(logs.filter((l) => l.includes('claude-cli') && l.includes('claude CLI not found on PATH'))).toHaveLength(1);
    expect(logs.some((l) => /Trying claude-/.test(l))).toBe(false);
  });

  it('keeps boss-tier selection identical when every harness CLI is present', async () => {
    const a = setup();
    const b = setup();
    a.router.skipMissingHarnessClis(() => true);
    expect(a.router.resolveAll('plan')).toEqual(b.router.resolveAll('plan'));
    const { logs, onLog } = logger();
    const ra = await a.router.run('plan', 'p', { onLog });
    const rb = await b.router.run('plan', 'p', { onLog });
    expect(ra.model).toBe('claude-opus-5');
    expect(ra.model).toBe(rb.model);
    expect(ra.attempts).toEqual(rb.attempts);
    expect(logs.some((l) => l.includes('not found on PATH'))).toBe(false);
  });

  it('throws an unavailable error naming the CLI when every override candidate is missing', async () => {
    const { router, calls } = setup();
    router.skipMissingHarnessClis(codexOnly);
    await expect(router.run('plan', 'p', { modelOverride: 'claude-opus-5' })).rejects.toMatchObject({
      reason: 'unavailable',
      message: expect.stringMatching(/plan.*claude CLI not found on PATH/),
    });
    expect(calls).toHaveLength(0);
  });
});

describe('OpenCode Zen failover guard (#3334)', () => {
  const zenModels = cfg({
    'claude-m': def('anthropic', { harness: 'claude-cli' }),
    'zen-model': def('custom', { harness: 'opencode', providerModel: 'opencode/x' }),
    'codex-m': def('openai', { harness: 'codex-cli' }),
  });

  it('never calls a Zen failover candidate and logs provider_failover_zen_skip', async () => {
    const { stub, router } = stubbed(zenModels, [fail('timeout'), out('FROM CODEX')]);
    const { logs, onLog } = logger();
    await expect(
      router.run('plan', 'do it', { modelOverride: 'claude-m', modelFallbacks: ['zen-model', 'codex-m'], onLog }),
    ).rejects.toMatchObject({ reason: 'timeout' });
    expect(stub.calls.map((c) => c.model)).toEqual(['claude-m']);
    expect(logs.some((l) => l.startsWith('provider_failover_zen_skip:') && l.includes('zen-model'))).toBe(true);
  });

  it('runs an explicit Zen primary with one metered_primary_route warning', async () => {
    const { router } = stubbed(zenModels, [out('A'), out('B')]);
    const { logs, onLog } = logger();
    for (let i = 0; i < 2; i++) {
      expect((await router.run('plan', 'do it', { modelOverride: 'zen-model', onLog })).model).toBe('zen-model');
    }
    expect(logs.filter((l) => l.startsWith('metered_primary_route:'))).toHaveLength(1);
  });
});

describe('provider failure kinds', () => {
  const failing = (err: Error) => scripted({ 'claude-preferred': () => err }, 'FROM SIBLING');
  const runWith = async (err: Error) => {
    const router = new ModelRouter(sameProviderModels, routes, false, failing(err));
    const infos: unknown[] = [];
    const settled = await caught(
      router.run('plan', 'do it', {
        modelOverride: 'claude-preferred',
        modelFallbacks: ['claude-sibling'],
        onProviderFailure: async (info) => void infos.push(info),
      }),
    );
    return { settled, infos };
  };

  it('forwards kind and resetAt from a HarnessError to onProviderFailure', async () => {
    const resetAt = '2026-10-20T12:00:00.000Z';
    const { infos, settled } = await runWith(new HarnessError('cap', 'usage_cap', { kind: 'usage_cap', resetAt }));
    expect(settled).toMatchObject({ reason: 'usage_cap' });
    expect(infos).toEqual([
      expect.objectContaining({ provider: 'anthropic', reason: 'usage_cap', kind: 'usage_cap', resetAt }),
    ]);
  });

  it('error fails over to the same-provider sibling without calling onProviderFailure', async () => {
    const { settled, infos } = await runWith(new HarnessError('x', 'error'));
    expect(settled.model).toBe('claude-sibling');
    expect(infos).toEqual([]);
  });

  it('stops failover on kind other', async () => {
    const router = new ModelRouter(providerModels, routes, false, failing(new HarnessError('x', 'schema_invalid')));
    await expect(
      router.run('plan', 'do it', { modelOverride: 'claude-preferred', modelFallbacks: ['gpt-fallback'] }),
    ).rejects.toBeInstanceOf(ModelRouterError);
  });

  it('reports a rejected key as kind auth with model and harness (#3232)', async () => {
    const { infos } = await runWith(new HarnessError('authentication_error: invalid x-api-key', 'local_auth'));
    expect(infos).toEqual([
      expect.objectContaining({ provider: 'anthropic', reason: 'local_auth', kind: 'auth', model: 'claude-preferred' }),
    ]);
    expect(infos[0]).toHaveProperty('harness');
  });

  it('opens the breaker for kind auth even when the reason is error', async () => {
    const { infos } = await runWith(new HarnessError('x', 'error', { kind: 'auth' }));
    expect(infos).toEqual([expect.objectContaining({ kind: 'auth' })]);
  });

  it('setProviderHold skips a held provider, and a throwing hold counts as not held (#3232)', async () => {
    const exec = failing(new HarnessError('x', 'error'));
    const router = new ModelRouter(providerModels, routes, false, exec);
    const opts = { modelOverride: 'claude-preferred', modelFallbacks: ['gpt-fallback'] };
    router.setProviderHold(async (p) => p === 'anthropic');
    await router.run('plan', 'do it', opts);
    expect(exec.seen).toEqual(['gpt-fallback']);
    router.setProviderHold(async () => {
      throw new Error('boom');
    });
    await router.run('plan', 'do it', opts).catch(() => undefined);
    expect(exec.seen).toContain('claude-preferred');
  });
});

describe('failover.triggers (#3228)', () => {
  const run = (exec: { runModel: (model: string) => Promise<string> }, triggers?: string[], opts = {}) =>
    new ModelRouter(sameProviderThenOther(triggers), routes, false, exec).run('plan', 'p', opts);
  const unavailable = () => new HarnessError('5xx', 'unavailable');

  it('falls back to the next same-provider model on unavailable and never calls the other provider', async () => {
    expect((await run(scripted({ 'anth-a': unavailable }))).model).toBe('anth-b');
    const both = scripted({ 'anth-a': unavailable, 'anth-b': unavailable });
    await expect(run(both)).rejects.toBeInstanceOf(ModelRouterError);
    expect(both.seen).not.toContain('oai-x');
  });

  it.each([
    ['a kind not in triggers', () => new HarnessError('slow', 'timeout'), ['rate_limit'], 'timeout'],
    ['empty triggers', unavailable, [], 'unavailable'],
  ])('throws on %s without calling the next model', async (_label, error, triggers, reason) => {
    const exec = scripted({ 'anth-a': error });
    await expect(run(exec, triggers)).rejects.toMatchObject({ reason });
    expect(exec.seen).toEqual(['anth-a']);
  });

  it("auth kind (details.kind 'auth') falls back within the provider", async () => {
    const exec = scripted({ 'anth-a': () => new HarnessError('bad key', 'error', { kind: 'auth' }) });
    expect((await run(exec)).model).toBe('anth-b');
    expect(exec.seen).not.toContain('oai-x');
  });

  it('the empty-output backstop throws when unavailable is not in triggers', async () => {
    const exec = scripted({}, '  ');
    await expect(run(exec, ['rate_limit'])).rejects.toMatchObject({ reason: 'empty_response' });
    expect(exec.seen).toEqual(['anth-a']);
    exec.seen.length = 0;
    await expect(run(exec)).rejects.toMatchObject({ reason: 'empty_response' });
    expect(exec.seen).toEqual(['anth-a', 'anth-b']);
  });

  it('a cross-provider modelFallbacks entry is skipped with a log line', async () => {
    const exec = scripted({ 'anth-a': unavailable });
    const { logs, onLog } = logger();
    await expect(
      run(exec, undefined, { modelOverride: 'anth-a', modelFallbacks: ['oai-x'], onLog }),
    ).rejects.toBeInstanceOf(ModelRouterError);
    expect(exec.seen).not.toContain('oai-x');
    expect(logs.some((l) => l.includes('Skipping oai-x') && l.includes('openai differs from anthropic'))).toBe(true);
  });

  it('models skipped before any attempt (held provider) do not pin the provider', async () => {
    const exec = scripted({});
    const router = new ModelRouter(sameProviderThenOther(), routes, false, exec);
    router.setProviderHold(async (p) => p === 'anthropic');
    expect((await router.run('plan', 'p')).model).toBe('oai-x');
    expect(exec.seen).toEqual(['oai-x']);
  });

  it('skipProviders skips a breaker-open provider without calling or pinning it (#3226)', async () => {
    const exec = scripted({});
    const { logs, onLog } = logger();
    const result = await run(exec, undefined, { skipProviders: new Set(['anthropic']), onLog });
    expect(result.model).toBe('oai-x');
    expect(exec.seen).toEqual(['oai-x']);
    expect(logs.some((l) => l.includes('Skipping anth-a') && l.includes('anthropic breaker open'))).toBe(true);
  });

  it('skipProviders throws unavailable when every provider is skipped (#3226)', async () => {
    const exec = scripted({});
    await expect(run(exec, undefined, { skipProviders: new Set(['anthropic', 'openai']) })).rejects.toMatchObject({
      reason: 'unavailable',
      message: expect.stringContaining('provider breaker open for anthropic, openai'),
    });
    expect(exec.seen).toEqual([]);
  });

  it('skipProviders also applies on the modelOverride + modelFallbacks path (#3226)', async () => {
    const exec = scripted({});
    const opts = { modelOverride: 'anth-a', modelFallbacks: ['oai-x'], skipProviders: new Set(['anthropic']) };
    expect((await run(exec, undefined, opts)).model).toBe('oai-x');
    expect(exec.seen).toEqual(['oai-x']);
  });
});

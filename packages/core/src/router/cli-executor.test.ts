import { existsSync, readFileSync } from 'node:fs';
import { writeFile as realWriteFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import type { ModelsConfig, RoutesConfig } from '../config/index.js';
import { LEGACY_CODEX_OLLAMA_HARNESS } from '../harness/catalog.js';
import { HarnessError, KNOWN_HARNESS_IDS } from '../harness/index.js';
import { StubCodingHarness } from '../harness/stub.js';
import { createTempDirs } from '../harness/temp-dir.js';
import { ModelRegistry } from '../models/index.js';
import { CliModelExecutor, ModelRouter } from './index.js';
import { resetOllamaProbeCache } from './ollama-probe.js';

type ModelDef = ModelsConfig['models'][string];

const model = (extra: Partial<ModelDef> = {}): ModelDef =>
  ({
    provider: 'anthropic',
    tier: 'boss',
    costPerMtokInput: 0,
    costPerMtokOutput: 0,
    contextWindow: 1000,
    capabilities: [],
    envKey: null,
    ...extra,
  }) as ModelDef;

const models: Record<string, ModelDef> = {
  'claude-model': model({ claudeFlag: 'claude-sonnet-5' }),
  'claude-no-flag': model(),
  'codex-model': model({ provider: 'openai', codex: true, codexFlag: '--model gpt-5-codex' }),
  'ollama-model': model({
    provider: 'ollama',
    contextWindow: 32768,
    providerModel: 'qwen2.5-coder:14b',
    providerOptions: { num_ctx: 16384, temperature: 0.2 },
  }),
  'ollama-codex-model': model({
    provider: 'ollama',
    contextWindow: 32768,
    providerModel: 'qwen2.5-coder:14b',
    codex: true,
    codexFlag: '--oss --local-provider ollama -m qwen2.5-coder:14b',
  }),
  'ollama-declared-claude-cli': model({ provider: 'ollama', harness: 'claude-cli', claudeFlag: 'claude-sonnet-5' }),
  'opencode-declared': model({ provider: 'custom', harness: 'opencode', providerModel: 'anthropic/claude-sonnet-5' }),
  'ollama-agentic-declared': model({
    provider: 'ollama',
    contextWindow: 32768,
    harness: 'ollama-agentic',
    providerModel: 'qwen3.5:9b',
    providerOptions: { num_ctx: 8192 },
  }),
};

const modelsConfig: ModelsConfig = {
  version: 1,
  models,
  tiers: { boss: Object.keys(models) },
  failover: { triggers: ['rate_limit', 'unavailable', 'auth'], maxRetries: 2, cooldownMs: 0 },
  routingRules: {},
};

const routesConfig: RoutesConfig = {
  version: 1,
  routes: {
    plan: { tier: 'boss', description: 'stub' },
    build_codex: { tier: 'boss', description: 'stub', requires: 'codex' },
  },
};

const registry = new ModelRegistry(modelsConfig);
const worktree = '/tmp/factory worktree';
const timeoutSeconds = 7;
const tempDirs = createTempDirs();

afterEach(() => tempDirs.cleanup());

function recordingExec(
  result: { stdout?: string; stderr?: string } = {},
  onCmd?: (cmd: string) => Promise<void> | void,
) {
  const calls: { cmd: string; opts: any }[] = [];
  const fn = async (cmd: string, opts: any) => {
    if (cmd !== 'opencode --version') calls.push({ cmd, opts });
    if (onCmd) await onCmd(cmd);
    return { stdout: result.stdout ?? '', stderr: result.stderr ?? '' };
  };
  return { fn, calls };
}

const ollamaFetch = (body: unknown) => async (_input?: string, _init?: any) => ({
  ok: true,
  status: 200,
  statusText: 'OK',
  text: async () => '',
  json: async () => body,
});

type Ctx = Partial<Parameters<CliModelExecutor['runModel']>[2]>;

const run = (executor: CliModelExecutor, modelId: string, ctx: Ctx = {}, prompt = 'draft plan') =>
  executor.runModel(modelId, prompt, { worktree, timeoutSeconds, task: 'plan', registry, routesConfig, ...ctx });

const runErr = (executor: CliModelExecutor, modelId: string, ctx: Ctx = {}): Promise<any> =>
  run(executor, modelId, ctx).catch((e) => e);

const registryWith = (extra: Record<string, ModelDef>) =>
  new ModelRegistry({
    ...modelsConfig,
    models: { ...models, ...extra },
    tiers: { boss: [...modelsConfig.tiers.boss, ...Object.keys(extra)] },
  });

describe('CliModelExecutor', () => {
  it('runs Claude with the expected invocation shape and forwards env and onPgid', async () => {
    const rec = recordingExec({ stdout: 'CLAUDE OUTPUT' });
    const onPgid = () => {};
    const env = { PORT: '3142', FACTORY_APP_PORT: '3142', FACTORY_BASE_URL: 'http://127.0.0.1:3142' };

    const output = await run(new CliModelExecutor(rec.fn), 'claude-model', { env, onPgid });

    expect(output).toBe('CLAUDE OUTPUT');
    expect(rec.calls).toHaveLength(1);
    const { cmd, opts } = rec.calls[0];
    expect(cmd).toContain('claude -p');
    expect(cmd).toContain("--model 'claude-sonnet-5'");
    expect(cmd).toContain('--output-format stream-json');
    expect(cmd).toContain('--permission-mode bypassPermissions');
    expect(cmd).toMatch(/< '?[^']*factory-claude-prompt-[^']+\/prompt\.txt'?$/);
    expect(opts.cwd).toBe(worktree);
    expect(opts.timeoutMs).toBe(timeoutSeconds * 1000);
    expect(opts.env).toEqual(env);
    expect(opts.onPgid).toBe(onPgid);
  });

  it('reports parsed HarnessUsage to ctx.onUsage when the claude CLI returns a JSON envelope', async () => {
    const envelope = JSON.stringify({
      type: 'result',
      subtype: 'success',
      is_error: false,
      result: 'CLAUDE OUTPUT',
      total_cost_usd: 0.0123,
      usage: {
        input_tokens: 12,
        cache_creation_input_tokens: 4500,
        cache_read_input_tokens: 230000,
        output_tokens: 890,
      },
    });
    const usages: unknown[] = [];

    const output = await run(new CliModelExecutor(recordingExec({ stdout: envelope }).fn), 'claude-model', {
      onUsage: (u) => usages.push(u),
    });

    expect(output).toBe('CLAUDE OUTPUT');
    expect(usages).toEqual([
      {
        inputTokens: 12 + 4500 + 230000,
        outputTokens: 890,
        rawInputTokens: 12,
        cacheReadTokens: 230000,
        cacheCreationTokens: 4500,
        costUsd: 0.0123,
      },
    ]);
  });

  it('runs Claude without a model flag when none is configured', async () => {
    const rec = recordingExec({ stdout: 'CLAUDE OUTPUT' });
    await run(new CliModelExecutor(rec.fn), 'claude-no-flag');

    expect(rec.calls).toHaveLength(1);
    expect(rec.calls[0].cmd).toContain('claude -p');
    expect(rec.calls[0].cmd).not.toMatch(/(^|\s)--model(\s|$)/);
  });

  it('runs Codex with flags, output file, and prompt-file stdin redirect', async () => {
    const rec = recordingExec();

    const err = await runErr(new CliModelExecutor(rec.fn), 'codex-model', {
      task: 'build_codex',
      codexSandbox: 'workspace-write',
    });

    expect(err).toBeInstanceOf(HarnessError);
    expect(err.reason).toBe('empty_response');
    expect(rec.calls).toHaveLength(1);
    const { cmd, opts } = rec.calls[0];
    expect(cmd).toContain('network_access=false -C ');
    expect(cmd).toContain(`-C '${worktree}'`);
    expect(cmd).toContain('--model gpt-5-codex');
    expect(cmd).toMatch(/ - < '\/.*factory-codex-[^']+'$/);
    expect(cmd).toMatch(/ -o '\/.*factory-codex-out-[^']+' - </);
    expect(opts.timeoutMs).toBe(timeoutSeconds * 1000);
  });

  it('reports parsed HarnessUsage to ctx.onUsage on the codex route (AC 1, failover attribution)', async () => {
    const stdout = [
      '{"type":"thread.started","thread_id":"019ff914-ffab-7d32-9e8d-2b202a31c34f"}',
      '{"type":"turn.started"}',
      '{"type":"item.completed","item":{"id":"item_0","type":"agent_message","text":"ok"}}',
      '{"type":"turn.completed","usage":{"input_tokens":15785,"cached_input_tokens":9984,"output_tokens":5,"reasoning_output_tokens":0}}',
    ].join('\n');
    const rec = recordingExec({ stdout }, async (cmd) => {
      const match = cmd.match(/-o '([^']+)'/);
      if (!match) throw new Error(`could not find outFile in cmd: ${cmd}`);
      await realWriteFile(match[1], 'CODEX OUTPUT');
    });
    const usages: unknown[] = [];

    const output = await run(new CliModelExecutor(rec.fn), 'codex-model', {
      task: 'build_codex',
      env: { CODEX_HOME: '/nonexistent-codex-home' },
      onUsage: (u) => usages.push(u),
    });

    expect(output).toBe('CODEX OUTPUT');
    expect(usages).toEqual([{ inputTokens: 15785, outputTokens: 5, rawInputTokens: 5801, cacheReadTokens: 9984 }]);
  });

  it('runs Ollama through the native chat API with provider options', async () => {
    const calls: { input: string; init: any }[] = [];
    const respond = ollamaFetch({ message: { content: 'OLLAMA OUTPUT' } });
    const fetchFn = async (input: string, init: any) => {
      calls.push({ input, init });
      return respond();
    };

    const output = await run(new CliModelExecutor(recordingExec().fn, fetchFn), 'ollama-model');

    expect(output).toBe('OLLAMA OUTPUT');
    expect(calls).toHaveLength(1);
    expect(calls[0].input).toBe('http://127.0.0.1:11434/api/chat');
    expect(JSON.parse(calls[0].init.body)).toEqual({
      model: 'qwen2.5-coder:14b',
      stream: false,
      messages: [{ role: 'user', content: 'draft plan' }],
      options: { num_ctx: 16384, temperature: 0.2 },
    });
  });

  it('dispatches through a declared harness instead of inferring from provider', async () => {
    const rec = recordingExec({ stdout: 'CLAUDE OUTPUT' });

    expect(await run(new CliModelExecutor(rec.fn), 'ollama-declared-claude-cli')).toBe('CLAUDE OUTPUT');
    expect(rec.calls).toHaveLength(1);
    expect(rec.calls[0].cmd).toContain("--model 'claude-sonnet-5'");
  });

  it('dispatches through the opencode harness', async () => {
    const rec = recordingExec({ stdout: 'OC OUT' });

    expect(await run(new CliModelExecutor(rec.fn), 'opencode-declared')).toBe('OC OUT');
    expect(rec.calls).toHaveLength(1);
    expect(rec.calls[0].cmd).toMatch(/^opencode run /);
    expect(rec.calls[0].opts.cwd).toBe(worktree);
  });

  it('records a non-estimated cost row with real tokens for an OpenCode JSON run', async () => {
    const stdout = readFileSync(
      fileURLToPath(new URL('../__fixtures__/opencode/run-json.jsonl', import.meta.url)),
      'utf8',
    );
    const router = new ModelRouter(
      { ...modelsConfig, tiers: { boss: ['opencode-declared'] } },
      routesConfig,
      false,
      new CliModelExecutor(recordingExec({ stdout }).fn),
    );
    const rows: any[] = [];
    router.setCostSink((e) => rows.push(e));

    await router.run('plan', 'do it', { worktree, timeoutSeconds });

    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ estimated: false, inputTokens: 9200, outputTokens: 140 });
  });

  it('dispatches through the ollama-agentic harness', async () => {
    const tmpWorktree = await tempDirs.make('factory-ollama-agentic-');
    const content = JSON.stringify({
      summary: 'add first-green marker',
      changes: [{ file: 'docs/local-small-first-green.md', find: '', replace: '# Local-Small First Green\n' }],
      verifyCommand: 'test -f docs/local-small-first-green.md',
    });
    const executor = new CliModelExecutor(recordingExec().fn, ollamaFetch({ message: { content } }));

    const output = await run(executor, 'ollama-agentic-declared', { worktree: tmpWorktree, task: 'build_codex' });

    expect(output).toContain('APPLIED:');
    expect(existsSync(join(tmpWorktree, 'docs/local-small-first-green.md'))).toBe(true);
  });

  it.each(['build_claude', 'build_codex'] as const)(
    'rejects a non-agentic harness on build task %s, naming the model and harness',
    async (task) => {
      await expect(run(new CliModelExecutor(recordingExec().fn), 'ollama-model', { task })).rejects.toThrow(
        /ollama-model.*ollama-http.*cannot edit files/s,
      );
    },
  );

  it('rejects with an unknown-model error when the registry has no definition for it', async () => {
    await expect(run(new CliModelExecutor(recordingExec().fn), 'no-such-model')).rejects.toThrow(
      'Unknown model: no-such-model',
    );
  });

  it('rejects with an unknown-harness error when the declared harness id has no dispatch entry', async () => {
    const bogusRegistry = registryWith({
      'bogus-harness-model': model({ provider: 'custom', harness: 'totally-bogus' }),
    });

    await expect(
      run(new CliModelExecutor(recordingExec().fn), 'bogus-harness-model', { registry: bogusRegistry }),
    ).rejects.toThrow(/declares unknown harness 'totally-bogus'/);
  });

  it('throws a clear missing-harness error when no harness id resolves', async () => {
    class NoHarnessRegistry extends ModelRegistry {
      override getHarnessId(): undefined {
        return undefined;
      }
    }

    await expect(
      run(new CliModelExecutor(recordingExec().fn), 'claude-model', { registry: new NoHarnessRegistry(modelsConfig) }),
    ).rejects.toThrow(/has no resolvable harness id/);
  });

  it.each([
    ['claude-model', 'plan', { stderr: 'rate limit exceeded', code: 1 }, 'rate_limit'],
    ['claude-model', 'plan', { stderr: '429 too many', code: 1 }, 'rate_limit'],
    ['codex-model', 'build_codex', { stderr: 'quota exceeded', code: 1 }, 'usage_cap'],
    ['claude-model', 'plan', { stderr: 'no content', code: 1 }, 'empty_response'],
    ['claude-model', 'plan', { stderr: 'Error: boom', code: 1 }, 'error'],
    ['claude-model', 'plan', { stderr: 'mysterious', code: 1 }, 'unknown'],
    ['claude-model', 'plan', { killed: true }, 'timeout'],
  ] as const)('classifies %s %s exec failure %j as %s', async (modelId, task, fields, expected) => {
    const executor = new CliModelExecutor(async () => {
      throw Object.assign(new Error('boom'), fields);
    });

    expect((await runErr(executor, modelId, { task })).reason).toBe(expected);
  });

  it('keeps the dispatch table in sync with HARNESS_CATALOG, even with an override, and only contract-verified ids', () => {
    const ids = new CliModelExecutor(recordingExec().fn).supportedHarnessIds();
    expect([...ids].sort()).toEqual([...KNOWN_HARNESS_IDS].sort());
    expect(ids).not.toContain(LEGACY_CODEX_OLLAMA_HARNESS);
    expect([...ids].sort()).toEqual(
      ['claude-cli', 'codex-cli', 'opencode', 'pi', 'copilot-cli', 'ollama-http', 'ollama-agentic', 'command'].sort(),
    );

    const overridden = new CliModelExecutor(recordingExec().fn, undefined, {
      'codex-cli': new StubCodingHarness([], { id: 'codex-cli', defaultOutput: 'stub-output' }),
    });
    expect([...overridden.supportedHarnessIds()].sort()).toEqual([...KNOWN_HARNESS_IDS].sort());
  });
});

describe('CliModelExecutor retired ollama-command-agent', () => {
  const routesWithPlan: RoutesConfig = { version: 1, routes: { plan: { tier: 'boss', description: 'stub' } } };
  const reachableFetch = async () => ({
    ok: true,
    status: 200,
    statusText: 'OK',
    text: async () => '{}',
    json: async () => ({}),
  });

  async function runLegacy(modelDef: Record<string, unknown>, prompts: string[]) {
    const config: ModelsConfig = {
      ...modelsConfig,
      models: { legacy: { ...models['ollama-codex-model'], ...modelDef } } as ModelsConfig['models'],
      tiers: { boss: ['legacy'] },
      ollamaConfigured: true,
    };
    const stub = new StubCodingHarness([], { id: 'ollama-agentic', defaultOutput: 'AGENTIC OUT' });
    const executor = new CliModelExecutor(recordingExec().fn, reachableFetch, { 'ollama-agentic': stub });
    const router = new ModelRouter(config, routesWithPlan, false, executor);
    const logs: string[] = [];
    for (const p of prompts) await router.run('plan', p, { onLog: (m) => logs.push(m) });
    return { stub, notices: logs.filter((l) => l.includes('retired')) };
  }

  it.each([
    ['codex+ollama inference', {}],
    ['explicit harness', { harness: 'ollama-command-agent' }],
  ])('routes a legacy model (%s) through ollama-agentic and logs the retired-harness notice once', async (_n, def) => {
    const { stub, notices } = await runLegacy(def, ['p1', 'p2']);

    expect(stub.calls).toHaveLength(2);
    expect(notices).toHaveLength(1);
    expect(notices[0]).toContain('ollama-agentic');
    expect(notices[0]).toContain('ollama-command-agent');
  });

  it('logs no notice for a model already on ollama-agentic', async () => {
    const { stub, notices } = await runLegacy({ harness: 'ollama-agentic' }, ['p1']);

    expect(stub.calls).toHaveLength(1);
    expect(notices).toEqual([]);
  });
});

describe('CliModelExecutor declared command harness', () => {
  const declaration = {
    command: 'my-agent --model {model} --cd {worktree}',
    prompt: 'arg',
    output: 'stdout',
    agentic: true,
    usage: 'none',
  } as const;
  const base = model({ provider: 'custom', codex: true });
  const declaredRegistry = (harnesses: ModelsConfig['harnesses']) =>
    new ModelRegistry({
      ...modelsConfig,
      models: {
        mine: { ...base, harness: 'my-agent', providerModel: 'prov/model' },
        chat: { ...base, harness: 'chat-agent' },
        bare: { ...base, harness: 'command' },
      },
      tiers: { boss: ['mine', 'chat', 'bare'] },
      harnesses,
    });

  it('dispatches a declared id to the command harness with the substituted command and cwd', async () => {
    const rec = recordingExec({ stdout: 'AGENT OUTPUT' });
    const out = await run(
      new CliModelExecutor(rec.fn),
      'mine',
      { task: 'build_codex', registry: declaredRegistry({ 'my-agent': declaration }) },
      'do it',
    );
    expect(out).toBe('AGENT OUTPUT');
    expect(rec.calls[0].cmd).toBe(`my-agent --model 'prov/model' --cd '${worktree}' 'do it' < /dev/null`);
    expect(rec.calls[0].opts.cwd).toBe(worktree);
  });

  it.each([
    ['chat', 'build_codex', { 'chat-agent': { ...declaration, agentic: false } }, /non-agentic harness 'chat-agent'/],
    ['bare', 'plan', { 'my-agent': declaration }, /command harness, which needs a matching entry under 'harnesses'/],
  ] as const)('rejects model %s on %s with a clear error', async (modelId, task, harnesses, message) => {
    await expect(
      run(new CliModelExecutor(recordingExec().fn), modelId, { task, registry: declaredRegistry(harnesses) }),
    ).rejects.toThrow(message);
  });
});

describe('CliModelExecutor harness injection', () => {
  it('lets an injected harness handle the run for its id', async () => {
    const rec = recordingExec({ stdout: 'REAL CLAUDE' });
    const seen: { model: string; prompt: string }[] = [];
    const executor = new CliModelExecutor(rec.fn, undefined, {
      'claude-cli': {
        id: 'claude-cli',
        agentic: true,
        run: async ({ model: m, prompt }) => {
          seen.push({ model: m, prompt });
          return { output: 'FAKE HARNESS OUTPUT' };
        },
      },
    });

    expect(await run(executor, 'claude-model')).toBe('FAKE HARNESS OUTPUT');
    expect(seen).toEqual([{ model: 'claude-model', prompt: 'draft plan' }]);
    expect(rec.calls).toEqual([]);
  });

  it('leaves other default harnesses intact when only one id is overridden', async () => {
    const rec = recordingExec({ stdout: 'OC OUT' });
    const executor = new CliModelExecutor(rec.fn, undefined, {
      'claude-cli': new StubCodingHarness([], { id: 'claude-cli', defaultOutput: 'FAKE HARNESS OUTPUT' }),
    });

    expect(await run(executor, 'opencode-declared')).toBe('OC OUT');
    expect(rec.calls[0].cmd).toMatch(/^opencode run /);
  });

  it('lets the injected map add a brand-new harness id', async () => {
    const fakeRegistry = registryWith({ 'fake-harness-model': model({ provider: 'custom', harness: 'fake-harness' }) });
    const executor = new CliModelExecutor(recordingExec().fn, undefined, {
      'fake-harness': new StubCodingHarness([], { id: 'fake-harness', agentic: false, defaultOutput: 'NEW ID OUTPUT' }),
    });

    expect(await run(executor, 'fake-harness-model', { registry: fakeRegistry })).toBe('NEW ID OUTPUT');
    await expect(run(executor, 'fake-harness-model', { registry: fakeRegistry, task: 'build_claude' })).rejects.toThrow(
      /cannot edit files/,
    );
  });
});

describe('CliModelExecutor shared empty-response propagation', () => {
  const emptyOllamaFetch = ollamaFetch({ message: { content: '' } });

  it.each([
    ['claude-cli', 'claude-model', 'plan', false],
    ['codex-cli', 'codex-model', 'build_codex', false],
    ['opencode', 'opencode-declared', 'plan', false],
    ['ollama-http', 'ollama-model', 'plan', false],
    ['ollama-agentic', 'ollama-agentic-declared', 'build_codex', true],
  ] as const)(
    'propagates an empty_response from %s instead of resolving empty output',
    async (_h, modelId, task, tmp) => {
      const ctx: Ctx = { task };
      if (tmp) ctx.worktree = await tempDirs.make('factory-empty-agentic-');
      const err = await runErr(new CliModelExecutor(recordingExec().fn, emptyOllamaFetch), modelId, ctx);
      expect(err).toBeInstanceOf(HarnessError);
      expect(err.reason).toBe('empty_response');
    },
  );

  it('reports exitCode 0 on an empty Claude response', async () => {
    expect((await runErr(new CliModelExecutor(recordingExec().fn), 'claude-model')).details.exitCode).toBe(0);
  });

  describe('probeOllama', () => {
    beforeEach(resetOllamaProbeCache);

    it('uses the injected fetchFn to GET /api/version', async () => {
      const urls: string[] = [];
      const fetchFn = async (input: string) => {
        urls.push(input);
        return { ok: true, status: 200 } as any;
      };

      const result = await new CliModelExecutor(recordingExec().fn, fetchFn).probeOllama();

      expect(result.reachable).toBe(true);
      expect(urls).toHaveLength(1);
      expect(urls[0]).toMatch(/\/api\/version$/);
    });
  });
});

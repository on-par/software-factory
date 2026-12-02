import { readdirSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import { describe, expect, it } from 'vitest';

import {
  defaultEvidenceCaps,
  defaultFactoryConfig,
  defaultLaneBreakerThreshold,
  defaultModelsConfig,
  defaultRoutesConfig,
  retiredModels,
  type ModelDefaults,
} from './defaults.js';

describe('shipped defaults', () => {
  it.each<[string, unknown, unknown]>([
    ['pr.footer', defaultFactoryConfig.pr.footer, 'This PR was made by Software Factory'],
    ['queue.max_review_rework_runs (#3565)', defaultFactoryConfig.queue.max_review_rework_runs, 2],
    ['lane breaker threshold (#1915)', defaultLaneBreakerThreshold, 2],
    ['host.maxAgentJobs (#3047)', defaultFactoryConfig.host.maxAgentJobs, 1],
    ['host.maxBuilds (#3043)', defaultFactoryConfig.host.maxBuilds, 2],
    ['host.loadGuard (#3048)', defaultFactoryConfig.host.loadGuard, { enabled: true, retrySeconds: 60 }],
    ['sandbox.codexFullAccessTasks', defaultFactoryConfig.sandbox.codexFullAccessTasks, []],
    ['intake.enforce', defaultFactoryConfig.intake.enforce, 'warn'],
    ['intake.trustedApprovers', defaultFactoryConfig.intake.trustedApprovers, undefined],
    ['timeouts.plan_seconds', defaultFactoryConfig.timeouts.plan_seconds, 1800],
    ['timeouts.build_seconds', defaultFactoryConfig.timeouts.build_seconds, 7200],
    ['sizeGate.maxSlices', defaultFactoryConfig.sizeGate.maxSlices, 10],
    ['worktree.gcTtlDays', defaultFactoryConfig.worktree.gcTtlDays, 7],
    ['filing.maxPerDay', defaultFactoryConfig.filing.maxPerDay, 20],
    ['ingest.maxPerCycle', defaultFactoryConfig.ingest.maxPerCycle, 20],
    ['design.blockUnresolvedRegressions', defaultFactoryConfig.design.blockUnresolvedRegressions, false],
    ['readiness', defaultFactoryConfig.readiness, { judge: 'advisory' }],
    [
      'failover',
      defaultModelsConfig.failover,
      { triggers: ['rate_limit', 'unavailable', 'auth'], maxRetries: 2, cooldownMs: 5000 },
    ],
    ['evidence caps (#1842)', defaultEvidenceCaps, { maxExcerptChars: 2000, maxBodyChars: 8000 }],
  ])('ships %s', (_label, actual, expected) => {
    expect(actual).toStrictEqual(expected);
  });

  it('drops worktree.prefix and sizeGate.mode', () => {
    expect(defaultFactoryConfig.worktree).not.toHaveProperty('prefix');
    expect(defaultFactoryConfig.sizeGate).not.toHaveProperty('mode');
  });

  it('describes build_claude as driving its own commits without publishing (#1870)', () => {
    const description = defaultRoutesConfig.routes['build_claude']?.description ?? '';
    expect(description).toContain('drives its own commits');
    expect(description).toContain('commit-only');
    expect(description).not.toMatch(/\bpush|pull request|\bopens? (a )?PR\b|wait(s)? for CI/i);
  });

  it('defaults the host-wide agent job cap to 1 (#3047)', () => {
    expect(defaultFactoryConfig.host.maxAgentJobs).toBe(1);
  });

  it('ships no deepseek-v3 model and no tier lists it (ADR-0163)', () => {
    expect(Object.hasOwn(defaultModelsConfig.models, 'deepseek-v3')).toBe(false);
    for (const [tier, ids] of Object.entries(defaultModelsConfig.tiers)) {
      expect(ids, `tier '${tier}'`).not.toContain('deepseek-v3');
    }
  });

  it('ships no direct DeepSeek model (ADR-0163)', () => {
    for (const [id, model] of Object.entries(defaultModelsConfig.models)) {
      expect(model.provider, `model '${id}' provider`).not.toBe('deepseek');
      expect(model.envKey, `model '${id}' envKey`).not.toBe('DEEPSEEK_API_KEY');
    }
  });

  it('points the retired deepseek-v3 at a packaged replacement (ADR-0163)', () => {
    const retired = retiredModels['deepseek-v3'];
    expect(retired?.adr).toBe('ADR-0163');
    expect(defaultModelsConfig.models[retired?.replacement ?? '']).toBeDefined();
  });

  it('has 27 models with the expected harness-bearing spot checks', () => {
    const modelIds = Object.keys(defaultModelsConfig.models);
    expect(modelIds).toHaveLength(27);

    for (const id of [
      'claude-opus-5',
      'claude-opus-5-5',
      'claude-fable-5',
      'claude-sonnet-5',
      'claude-sonnet-5-5',
      'claude-haiku-5-5',
      'gpt-5.6-terra-high',
      'gpt-5.6-terra-medium',
      'gpt-5.6-luna-high',
      'gpt-6-astra',
      'gpt-5.6-sol',
      'gpt-5.1-codex',
      'opencode-deepseek-v4-flash',
      'opencode-deepseek-v4-pro',
      'pi-openrouter-deepseek-v4-flash',
      'pi-openrouter-deepseek-v4-pro',
      'qwen2.5-coder:14b',
    ]) {
      expect(modelIds, `missing model ${id}`).toContain(id);
    }

    expect(defaultModelsConfig.models['claude-fable-5'].harness).toBe('claude-cli');
    expect(defaultModelsConfig.models['gpt-5.6-terra-high'].harness).toBe('codex-cli');
    expect(defaultModelsConfig.models['gpt-5.6-luna-high'].harness).toBe('codex-cli');
    expect(defaultModelsConfig.models['qwen3.5:9b'].harness).toBe('ollama-http');
    expect(defaultModelsConfig.models['codex-ollama-qwen3.5:9b'].harness).toBe('ollama-agentic');
    expect(defaultModelsConfig.models['opencode-deepseek-v4-flash'].harness).toBe('opencode');
    expect(defaultModelsConfig.models['pi-openrouter-deepseek-v4-flash'].harness).toBe('pi');
  });

  it('registers pi-openrouter-deepseek-v4-flash and -pro as experimental pin-only Pi models via OpenRouter (#2904)', () => {
    for (const id of ['pi-openrouter-deepseek-v4-flash', 'pi-openrouter-deepseek-v4-pro']) {
      const model = defaultModelsConfig.models[id];
      expect(model, id).toMatchObject({
        provider: 'custom',
        harness: 'pi',
        envKey: 'OPENROUTER_API_KEY',
        contextWindow: 1000000,
        experimental: true,
      });
      expect(model.providerModel, id).toMatch(/^openrouter\/deepseek\//);
      for (const list of Object.values(defaultModelsConfig.tiers)) {
        expect(list, id).not.toContain(id);
      }
    }
  });

  it('registers claude-openrouter-deepseek-v4-flash as an experimental pin-only claude-cli model via OpenRouter (#2908)', () => {
    const id = 'claude-openrouter-deepseek-v4-flash';
    const model = defaultModelsConfig.models[id];
    expect(model).toMatchObject({
      provider: 'custom',
      harness: 'claude-cli',
      endpoint: 'https://openrouter.ai/api',
      envKey: 'OPENROUTER_API_KEY',
      claudeFlag: 'deepseek/deepseek-v4.1-flash',
      experimental: true,
    });
    const url = new URL(model.endpoint!);
    expect(url.protocol).toBe('https:');
    expect(url.hostname).toBe('openrouter.ai');
    expect(model.costPerMtokInput).toBeGreaterThan(0);
    expect(model.costPerMtokOutput).toBeGreaterThan(0);
    for (const list of Object.values(defaultModelsConfig.tiers)) {
      expect(list).not.toContain(id);
    }
  });

  it('documents dated tools, thinking and ZDR verification in the claude-openrouter-deepseek-v4-flash JSDoc (#2908)', () => {
    const lines = readFileSync(new URL('./defaults.ts', import.meta.url), 'utf8').split('\n');
    const idx = lines.findIndex((l) => l.includes("'claude-openrouter-deepseek-v4-flash': {"));
    expect(idx).toBeGreaterThan(0);
    const doc = lines[idx - 1];
    expect(doc).toMatch(/Verified \d{4}-\d{2}-\d{2}/);
    expect(doc).toMatch(/tools (PASS|FAIL)/i);
    expect(doc).toMatch(/thinking (PASS|FAIL)/i);
    expect(doc).toMatch(/ZDR (PASS|FAIL)/i);
    expect(doc).toContain('live `claude -p`');
  });

  it('ships no pi model with an azure/ or deepseek/ prefix (ADR-0163)', () => {
    for (const [id, model] of Object.entries(defaultModelsConfig.models)) {
      if (model.harness !== 'pi') continue;
      const pm = model.providerModel?.toLowerCase();
      expect(pm, id).toBeDefined();
      expect(pm!.startsWith('azure/'), id).toBe(false);
      expect(pm!.startsWith('deepseek/'), id).toBe(false);
    }
  });

  it('points opencode-deepseek-v4-flash at OpenCode Go V4.1 Flash at the published prices (#2898)', () => {
    expect(defaultModelsConfig.models['opencode-deepseek-v4-flash']).toMatchObject({
      harness: 'opencode',
      providerModel: 'opencode-go/deepseek-v4.1-flash',
      costPerMtokInput: 0.3,
      costPerMtokOutput: 1.2,
      envKey: 'OPENCODE_API_KEY',
    });
  });

  it('registers opencode-deepseek-v4-pro as an experimental pin-only OpenCode Go model (#2898)', () => {
    expect(defaultModelsConfig.models['opencode-deepseek-v4-pro']).toMatchObject({
      harness: 'opencode',
      providerModel: 'opencode-go/deepseek-v4-pro',
      envKey: 'OPENCODE_API_KEY',
      contextWindow: 1000000,
      costPerMtokInput: 1.74,
      costPerMtokOutput: 3.48,
      experimental: true,
    });
    for (const ids of Object.values(defaultModelsConfig.tiers)) {
      expect(ids).not.toContain('opencode-deepseek-v4-pro');
    }
  });

  it('offers Astra through subscription-authenticated Codex without changing tier defaults', () => {
    expect(defaultModelsConfig.models['gpt-6-astra']).toMatchObject({
      provider: 'openai',
      codex: true,
      harness: 'codex-cli',
      envKey: null,
      codexFlag: '-m gpt-6-astra -c model_reasoning_effort=medium',
    });
  });

  it('registers Opus 5.5 and Sonnet 5.5 for repo pins without adding them to any default tier', () => {
    expect(defaultModelsConfig.models['claude-opus-5-5']).toMatchObject({
      provider: 'anthropic',
      tier: 'boss',
      costPerMtokInput: 4,
      costPerMtokOutput: 20,
      envKey: null,
      harness: 'claude-cli',
      claudeFlag: 'claude-opus-5-5',
    });
    expect(defaultModelsConfig.models['claude-sonnet-5-5']).toMatchObject({
      provider: 'anthropic',
      tier: ['checker', 'boss_fallback', 'worker_fallback'],
      costPerMtokInput: 2,
      costPerMtokOutput: 10,
      envKey: null,
      harness: 'claude-cli',
      claudeFlag: 'claude-sonnet-5-5',
    });

    for (const ids of Object.values(defaultModelsConfig.tiers)) {
      expect(ids).not.toContain('claude-opus-5-5');
      expect(ids).not.toContain('claude-sonnet-5-5');
    }
  });

  it('every tier entry exists in models, with the expected tier lengths', () => {
    const modelIds = new Set(Object.keys(defaultModelsConfig.models));

    for (const [tier, ids] of Object.entries(defaultModelsConfig.tiers)) {
      for (const id of ids) {
        expect(modelIds.has(id), `tier '${tier}' references unknown model '${id}'`).toBe(true);
      }
    }

    expect(defaultModelsConfig.tiers.boss).toHaveLength(8);
    expect(defaultModelsConfig.tiers.worker).toHaveLength(11);
    expect(defaultModelsConfig.tiers.checker).toHaveLength(7);
    expect(defaultModelsConfig.tiers.triage).toHaveLength(4);
    expect(defaultModelsConfig.tiers.triage_cheap).toHaveLength(5);
  });

  it('ships no OpenCode Zen (opencode/) model (#3334)', () => {
    for (const [id, def] of Object.entries(defaultModelsConfig.models)) {
      expect(id.startsWith('opencode/'), id).toBe(false);
      expect(def.providerModel?.startsWith('opencode/') ?? false, id).toBe(false);
    }
    expect(defaultModelsConfig.models['opencode-deepseek-v4-flash-free']).toBeUndefined();
  });

  it('ships the per-role providerOrder lists (#3334)', () => {
    expect(defaultModelsConfig.providerOrder).toEqual({
      boss: ['claude-opus-5', 'gpt-5.6-terra-high', 'opencode-deepseek-v4-flash'],
      worker: ['gpt-5.6-terra-medium', 'claude-sonnet-5', 'opencode-deepseek-v4-flash'],
      checker: ['claude-sonnet-5', 'gpt-5.6-luna-high', 'opencode-deepseek-v4-flash'],
      triage: ['claude-sonnet-5', 'gpt-5.6-luna-high', 'opencode-deepseek-v4-flash'],
    });
  });

  it('lists no trainsOnPrompts model in a tier', () => {
    const tiered = new Set(Object.values(defaultModelsConfig.tiers).flat());
    expect(tiered.has('opencode-deepseek-v4-flash-free')).toBe(false);
    for (const [id, def] of Object.entries(defaultModelsConfig.models)) {
      if (def.trainsOnPrompts) expect(tiered.has(id), `trainsOnPrompts model '${id}' is in a tier`).toBe(false);
    }
  });

  it('preserves tier order invariants the router depends on', () => {
    expect(defaultModelsConfig.tiers.boss[0]).toBe('claude-opus-5');

    const workerIdx = (id: string) => defaultModelsConfig.tiers.worker.indexOf(id);
    expect(workerIdx('gpt-5.6-terra-medium')).toBeGreaterThanOrEqual(0);
    expect(workerIdx('gpt-5.6-terra-medium')).toBeLessThan(workerIdx('gpt-5.6-sol'));
    expect(workerIdx('gpt-5.6-sol')).toBeLessThan(workerIdx('gpt-5.1-codex'));

    const checkerIdx = (id: string) => defaultModelsConfig.tiers.checker.indexOf(id);
    expect(checkerIdx('claude-sonnet-5')).toBeGreaterThanOrEqual(0);
    expect(checkerIdx('claude-sonnet-5')).toBeLessThan(checkerIdx('gpt-5.6-luna-high'));
    expect(checkerIdx('gpt-5.6-luna-high')).toBeGreaterThanOrEqual(0);
  });

  it('has 25 routes, each pointing at a known tier', () => {
    const routeIds = Object.keys(defaultRoutesConfig.routes);
    expect(routeIds).toHaveLength(25);
    expect(routeIds).not.toContain('readiness_enrich');
    const tierIds = new Set(Object.keys(defaultModelsConfig.tiers));
    for (const [route, def] of Object.entries(defaultRoutesConfig.routes)) {
      expect(tierIds.has(def.tier), `route '${route}' references unknown tier '${def.tier}'`).toBe(true);
    }

    expect(defaultRoutesConfig.routes.build_codex.requires).toBe('codex');
  });
});

describe('docs live as JSDoc, not as note/comment data', () => {
  const REQUIRED_COMMENT_PATHS = new Set(['merge', 'worktree', 'byok', 'cost_tracking']);
  const OPTIONAL_PRESERVED_COMMENT_PATHS = new Set([
    'kpis',
    'ci',
    'sweep',
    'plan_approval',
    'sandbox',
    'discovery',
    'filing',
    'ingest',
    'environment.ports',
    'environment.proxy',
    'auto_failover',
    'queue',
    'host',
    'disk',
  ]);
  const ALLOWED_COMMENT_PATHS = new Set([...REQUIRED_COMMENT_PATHS, ...OPTIONAL_PRESERVED_COMMENT_PATHS]);

  function walk(value: unknown, path: string[], allowNote: boolean) {
    if (value === null || typeof value !== 'object') return;
    if (Array.isArray(value)) {
      value.forEach((item, i) => walk(item, [...path, String(i)], allowNote));
      return;
    }
    for (const [key, child] of Object.entries(value as Record<string, unknown>)) {
      const childPath = [...path, key];
      if (key === 'note' && !allowNote) {
        expect.fail(`unexpected 'note' data field at ${childPath.join('.')} — should be JSDoc, not data`);
      }
      if (key === 'comment') {
        expect(
          ALLOWED_COMMENT_PATHS.has(path.join('.')),
          `unexpected 'comment' data field at ${childPath.join('.')}`,
        ).toBe(true);
      }
      const nextAllowNote = allowNote || (path.length === 0 && key === 'routingRules');
      walk(child, childPath, nextAllowNote);
    }
  }

  it('carries model/route docs as JSDoc, never as a note data field (routingRules.*.note is the documented exception)', () => {
    walk(defaultModelsConfig, [], false);
    walk(defaultRoutesConfig, [], false);
  });

  it('only carries a comment data field at the four required plus ten byte-identical-preserved paths', () => {
    walk(defaultFactoryConfig, [], true);
  });
});

describe('no JSON ships from this package', () => {
  it('has no .json / .json.bak files under src or dist', () => {
    const offenders: string[] = [];

    for (const dir of ['src', 'dist']) {
      const abs = fileURLToPath(new URL(`../${dir}/`, import.meta.url));
      let entries: string[];
      try {
        entries = readdirSync(abs, { recursive: true }) as string[];
      } catch {
        continue;
      }
      for (const entry of entries) {
        if (entry.endsWith('.json') || entry.endsWith('.json.bak')) {
          offenders.push(`${dir}/${entry}`);
        }
      }
    }

    expect(offenders).toEqual([]);
  });
});

describe('tool-less routes', () => {
  it.each([
    ['detect_checks', { tier: 'triage', allowedTools: [], output: 'json' }],
    ['readiness_judge', { tier: 'triage_cheap', allowedTools: [], output: 'json' }],
    ['steward', { tier: 'boss', allowedTools: [], output: 'json' }],
    ['issue_draft', { tier: 'triage', allowedTools: [] }],
  ])('%s is tool-less with no model pin', (id, expected) => {
    const route = defaultRoutesConfig.routes[id];
    expect(route).toMatchObject(expected);
    expect(route?.model).toBeUndefined();
    expect(route?.output).toBe((expected as { output?: string }).output);
  });

  it('leaves every route without a model pin, and every route but steward, detect_checks, readiness_judge, feedback_triage and issue_draft without allowedTools/output', () => {
    for (const [id, def] of Object.entries(defaultRoutesConfig.routes)) {
      expect(def.model, id).toBeUndefined();
      if (id === 'issue_draft') {
        expect(def.output, id).toBeUndefined();
        continue;
      }
      if (id === 'steward' || id === 'detect_checks' || id === 'readiness_judge' || id === 'feedback_triage') continue;
      expect(def.allowedTools, id).toBeUndefined();
      expect(def.output, id).toBeUndefined();
    }
  });

  it('ships no model that pairs the claude-cli harness with a non-anthropic provider unless it sets an endpoint', () => {
    const offenders = claudeCliOffenders(defaultModelsConfig.models);
    expect(offenders).toEqual([]);
    expect(defaultModelsConfig.tiers.checker).not.toContain('gpt-4.1-mini');
  });

  it('exempts a claude-cli model with an endpoint from the non-anthropic guard', () => {
    const base = { ...defaultModelsConfig.models['claude-fable-5'], provider: 'custom' as const };
    expect(claudeCliOffenders({ a: base, b: { ...base, endpoint: 'https://openrouter.ai/api' } })).toEqual(['a']);
  });
});

function claudeCliOffenders(models: Record<string, ModelDefaults>): string[] {
  return Object.entries(models)
    .filter(([, def]) => {
      const harness =
        def.harness ??
        (def.codex && def.provider === 'ollama'
          ? 'ollama-agentic'
          : def.codex
            ? 'codex-cli'
            : def.provider === 'ollama'
              ? 'ollama-http'
              : 'claude-cli');
      return harness === 'claude-cli' && def.provider !== 'anthropic' && !def.endpoint;
    })
    .map(([id]) => id);
}

import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import { describe, expect, it, vi } from 'vitest';

import { createTempDirs } from '@on-par/factory-core/testing';
import type { ModelsConfig, RoutesConfig } from '../config/index.js';
import type { HarnessUsage } from '../harness/index.js';
import type { CostEntry } from '../types/index.js';
import { aggregateCosts, readCostsFile } from '../costs/index.js';
import { ModelRouter } from './index.js';
import { StubModelExecutor, type StubModelExecutorOptions } from './stub.js';

const routes: RoutesConfig = {
  version: 1,
  routes: { plan: { tier: 'boss', description: 'stub' }, build_claude: { tier: 'boss', description: 'stub' } },
};
type CostRowInput = Parameters<Parameters<ModelRouter['setCostSink']>[0]>[0];
type Script = NonNullable<NonNullable<StubModelExecutorOptions['scripts']>[string]>;
type Usage = HarnessUsage;

const model = (provider: 'custom' | 'anthropic') => ({
  provider,
  tier: 'boss',
  costPerMtokInput: 3,
  costPerMtokOutput: 15,
  contextWindow: 1000,
  capabilities: [],
  envKey: null,
});
const failover = { triggers: ['rate_limit', 'unavailable', 'auth'], maxRetries: 2, cooldownMs: 0 } as const;
const costModels: ModelsConfig = {
  version: 1,
  models: { 'stub-model': model('custom') },
  tiers: { boss: ['stub-model'] },
  failover: { ...failover, triggers: [...failover.triggers] },
  routingRules: {},
};
const costTwoModels: ModelsConfig = {
  ...costModels,
  models: { 'model-a': model('anthropic'), 'model-b': model('anthropic') },
  tiers: { boss: ['model-a', 'model-b'] },
};

const usage = (u: Usage, output = 'X') => ({
  output,
  effect: (ctx: { onUsage?: (u: Usage) => void }) => ctx.onUsage?.(u),
});

async function runRows(
  plan: Script,
  {
    models = costModels,
    unpriced = false,
    retryCause,
  }: { models?: ModelsConfig; unpriced?: boolean; retryCause?: 'checker' } = {},
) {
  const router = new ModelRouter(models, routes, false, new StubModelExecutor({ scripts: { plan } }));
  if (unpriced) vi.spyOn(router.registryRef, 'estimateCost').mockReturnValue({ cost: null, cachedRateMissing: false });
  const rows: CostRowInput[] = [];
  router.setCostSink((entry) => rows.push(entry));
  const result = await router.run('plan', 'do it', retryCause ? { retryCause } : undefined);
  return { rows, result };
}

describe('ModelRouter cost sink', () => {
  it('records exactly one estimated cost row for a successful run, without retryCause', async () => {
    const { rows } = await runRows([{ output: 'SCRIPTED PLAN' }]);

    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ task: 'plan', model: 'stub-model', estimated: true });
    expect(rows[0].inputTokens).toBeGreaterThan(0);
    expect(rows[0].outputTokens).toBeGreaterThan(0);
    expect(rows[0].cost).toBeGreaterThan(0);
    for (const key of [
      'unpriced',
      'numTurns',
      'durationMs',
      'durationApiMs',
      'rawInputTokens',
      'cacheReadTokens',
      'cacheCreationTokens',
    ] as const) {
      expect(rows[0][key]).toBeUndefined();
    }
    expect('retryCause' in rows[0]).toBe(false);
    expect(rows[0].duration).toBeGreaterThanOrEqual(0);
  });

  it('records an unpriced row (cost null) when the model has no known price', async () => {
    const { rows } = await runRows([usage({ inputTokens: 1, outputTokens: 1, numTurns: 2 })], { unpriced: true });

    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ cost: null, unpriced: true, numTurns: 2 });
    expect(rows[0].costPerCallUsd).toBeUndefined();
  });

  it('keeps a harness-reported costUsd priced even when the model has no known price', async () => {
    const { rows } = await runRows([usage({ inputTokens: 10, outputTokens: 5, costUsd: 0.05 })], { unpriced: true });

    expect(rows[0].cost).toBe(0.05);
    expect('unpriced' in rows[0]).toBe(false);
  });

  it('derives a per-call average for valid counts including zero cost', async () => {
    const { rows } = await runRows([usage({ inputTokens: 1, outputTokens: 1, costUsd: 0, numTurns: 2 })]);
    expect(rows[0].costPerCallUsd).toBe(0);
  });

  it('omits per-call average when the final cost is non-finite', async () => {
    const { rows } = await runRows([
      usage({ inputTokens: 1, outputTokens: 1, costUsd: Number.POSITIVE_INFINITY, numTurns: 2 }),
    ]);
    expect(rows[0].cost).toBe(Number.POSITIVE_INFINITY);
    expect(rows[0].costPerCallUsd).toBeUndefined();
  });

  it.each([undefined, 0, -1, Number.NaN, Number.POSITIVE_INFINITY])(
    'omits per-call average for invalid or missing count %s',
    async (numTurns) => {
      const { rows } = await runRows([
        usage({ inputTokens: 1, outputTokens: 1, costUsd: 0.1, ...(numTurns !== undefined ? { numTurns } : {}) }),
      ]);
      expect(rows[0].costPerCallUsd).toBeUndefined();
      expect(rows[0].peakInputTokens).toBeUndefined();
      expect(rows[0].contextWindow).toBeUndefined();
    },
  );

  it('records real usage and marks estimated false when the harness reports it', async () => {
    const reported = {
      inputTokens: 1200,
      outputTokens: 340,
      rawInputTokens: 100,
      cacheReadTokens: 1000,
      cacheCreationTokens: 100,
      numTurns: 7,
      peakInputTokens: 198303,
      contextWindow: 272000,
      durationMs: 60000,
      durationApiMs: 55000,
    };
    const { rows } = await runRows([usage({ ...reported, costUsd: 0.05 })]);

    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ ...reported, cost: 0.05, estimated: false, costPerCallUsd: 0.05 / 7 });
  });

  it('falls back to registry cost estimation when real usage lacks costUsd', async () => {
    const { rows } = await runRows([usage({ inputTokens: 1000, outputTokens: 500 })]);

    expect(rows[0]).toMatchObject({ inputTokens: 1000, outputTokens: 500, estimated: false });
    expect(rows[0].cost).toBeCloseTo(0.0105, 10);
  });

  it('does not record a cost row when all models fail', async () => {
    const rows: unknown[] = [];
    const router = new ModelRouter(
      costModels,
      routes,
      false,
      new StubModelExecutor({ scripts: { plan: [{ fail: 'error' }, { fail: 'error' }, { fail: 'error' }] } }),
    );
    router.setCostSink((entry) => rows.push(entry));

    await expect(router.run('plan', 'do it')).rejects.toThrow();
    expect(rows).toEqual([]);
  });

  it.each([
    ['no usage', { output: 'FROM B' }, { estimated: true }],
    [
      'codex-shaped usage (AC 1 + verification bullet 3)',
      usage({ inputTokens: 15785, outputTokens: 5, rawInputTokens: 5801, cacheReadTokens: 9984 }, 'FROM B'),
      { estimated: false, inputTokens: 15785, outputTokens: 5, rawInputTokens: 5801, cacheReadTokens: 9984 },
    ],
  ] as const)('records failoverReason on the winning row after a failover with %s', async (_n, winner, expected) => {
    const { rows, result } = await runRows([{ fail: 'timeout' }, winner], { models: costTwoModels });

    expect(result.model).toBe('model-b');
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ model: 'model-b', failoverReason: 'timeout', ...expected });
    expect(rows[0].numTurns).toBeUndefined();
    expect(rows[0].peakInputTokens).toBeUndefined();
    expect(rows[0].contextWindow).toBeUndefined();
    expect(rows[0].costPerCallUsd).toBeUndefined();
  });

  it('does not leak usage reported by a failed attempt onto the next attempt row', async () => {
    const { rows } = await runRows(
      [
        { fail: 'timeout', effect: (ctx) => ctx.onUsage?.({ inputTokens: 999, outputTokens: 999 }) },
        { output: 'FROM B' },
      ],
      { models: costTwoModels },
    );

    expect(rows).toHaveLength(1);
    expect(rows[0].estimated).toBe(true);
  });

  it('records retryCause on the row when the caller passes options.retryCause', async () => {
    const { rows } = await runRows([{ output: 'SCRIPTED PLAN' }], { retryCause: 'checker' });
    expect(rows[0].retryCause).toBe('checker');
  });

  it('reads and aggregates claude-shaped and codex-shaped cost rows through one schema, no route branch (AC 2)', async () => {
    const tempDirs = createTempDirs();
    const dir = await tempDirs.make('factory-costs-');
    const file = join(dir, 'costs.jsonl');
    try {
      const claudeRow: CostEntry = {
        ts: '2026-08-12T00:00:00.000Z',
        issue: '425',
        task: 'plan',
        model: 'claude-model',
        inputTokens: 12 + 4500 + 230000,
        outputTokens: 890,
        cost: 0.0123,
        estimated: false,
        rawInputTokens: 12,
        cacheReadTokens: 230000,
        cacheCreationTokens: 4500,
      };
      const codexRow: CostEntry = {
        ts: '2026-08-12T00:00:01.000Z',
        issue: '425',
        task: 'build_codex',
        model: 'codex-model',
        inputTokens: 15785,
        outputTokens: 5,
        cost: 0.02,
        estimated: false,
        rawInputTokens: 5801,
        cacheReadTokens: 9984,
        numTurns: 3,
        peakInputTokens: 198303,
        contextWindow: 272000,
        costPerCallUsd: 0.006,
      };
      await writeFile(file, `${JSON.stringify(claudeRow)}\n${JSON.stringify(codexRow)}\n`);

      const { entries, skipped } = readCostsFile(file);

      expect(skipped).toBe(0);
      expect(entries).toHaveLength(2);
      expect(entries[1]).toMatchObject({
        numTurns: 3,
        peakInputTokens: 198303,
        contextWindow: 272000,
        costPerCallUsd: 0.006,
      });

      const summary = aggregateCosts(entries);

      expect(summary.total.inputTokens).toBe(claudeRow.inputTokens + codexRow.inputTokens);
      expect(summary.total.outputTokens).toBe(claudeRow.outputTokens + codexRow.outputTokens);
      expect(summary.total.cost).toBeCloseTo((claudeRow.cost ?? 0) + (codexRow.cost ?? 0), 10);
    } finally {
      await tempDirs.cleanup();
    }
  });
});

import { describe, expect, it } from 'vitest';

import type { ModelsConfig, RoutesConfig } from '../config/index.js';
import { ModelRouter } from '../router/index.js';
import { ModelRouterError } from '../router/executor-error.js';
import { stubModel, stubModelsConfig } from '../test-support/index.js';
import { opencodeCapError, opencodeCapResetAt, pickOpencodeFallback } from './build-opencode-failover.js';

const ROUTES: RoutesConfig = {
  version: 1,
  routes: {
    build_claude: { tier: 'worker', description: 'stub', requires: 'claude' },
    build_codex: { tier: 'worker', description: 'stub', requires: 'codex' },
  },
};

function routerWith(defs: Record<string, { provider: string; codex?: boolean }>): ModelRouter {
  const models: ModelsConfig = {
    ...stubModelsConfig(
      Object.fromEntries(
        Object.entries(defs).map(([id, def]) => [
          id,
          stubModel({
            provider: def.provider as ModelsConfig['models'][string]['provider'],
            tier: 'worker',
            ...(def.codex ? { codex: true } : {}),
          }),
        ]),
      ),
      { worker: Object.keys(defs) },
    ),
    failover: { triggers: [], maxRetries: 0, cooldownMs: 0 },
  };
  return new ModelRouter(models, ROUTES);
}

describe('pickOpencodeFallback (#2891)', () => {
  const claude = { provider: 'anthropic' };
  const codex = { provider: 'openai', codex: true };

  it.each([
    [
      'prefers the first build_claude worker',
      { 'claude-a': claude, 'gpt-a': codex },
      false,
      { route: 'claude', task: 'build_claude', model: 'claude-a' },
    ],
    [
      'falls back to build_codex without a claude worker',
      { 'gpt-a': codex },
      false,
      { route: 'codex', task: 'build_codex', model: 'gpt-a' },
    ],
    ['returns undefined when codex is disabled and there is no claude worker', { 'gpt-a': codex }, true, undefined],
  ])('%s', (_name, defs, codexDisabled, expected) => {
    expect(pickOpencodeFallback(routerWith(defs), codexDisabled)).toEqual(expected);
  });
});

describe('opencodeCapResetAt (#3034)', () => {
  const now = Date.parse('2026-10-15T00:00:00Z');
  const attempt = (detail?: string) => ({ model: 'oc-a', ok: false, reason: 'usage_cap' as const, detail });

  it.each([
    ['the absolute reset instant', [attempt('resets at 2026-11-01T00:00:00Z')], '2026-11-01T00:00:00.000Z'],
    ['a relative hint added to now', [attempt('Resets in 3hr 17min')], new Date(now + 197 * 60_000).toISOString()],
    [
      'the latest reset across attempts',
      [attempt('Resets in 1hr'), attempt('Resets in 5hr'), attempt()],
      new Date(now + 5 * 3_600_000).toISOString(),
    ],
    ['undefined without a detail or hint', [attempt(), attempt('boom')], undefined],
  ])('returns %s', (_name, attempts, expected) => {
    expect(opencodeCapResetAt(attempts, now)).toBe(expected);
  });

  it('opencodeCapError keeps reason and attempts and includes the original message', () => {
    const attempts = [attempt('Resets in 1hr')];
    const error = opencodeCapError({
      err: new Error('All models failed'),
      reason: 'usage_cap',
      attempts,
      why: 'no-harness',
      now,
    });
    expect(error).toBeInstanceOf(ModelRouterError);
    expect(error.reason).toBe('usage_cap');
    expect(error.attempts).toBe(attempts);
    expect(error.message).toContain('All models failed');
    expect(error.message).toContain('no other build harness allowed');
  });
});

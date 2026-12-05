import { describe, expect, it } from 'vitest';

import type { ModelsConfig, RoutesConfig } from '../config/index.js';
import { ModelRouter } from '../router/index.js';
import { StubModelExecutor } from '../router/stub.js';
import { buildEgressAllowlist, HARNESS_ALLOW_HOSTS, isAllowedHost, isTelemetryHost } from './egress-proxy.js';

const base = {
  provider: 'custom' as const,
  tier: [] as string[],
  costPerMtokInput: 0,
  costPerMtokOutput: 0,
  contextWindow: 1000,
  capabilities: [],
  envKey: null,
};

function routerWith(worker: string[]): ModelRouter {
  const models: ModelsConfig = {
    version: 1,
    models: {
      claude: { ...base, harness: 'claude-cli' },
      codex: { ...base, harness: 'codex-cli' },
      copilot: { ...base, harness: 'copilot-cli' },
      'opencode-go': { ...base, harness: 'opencode', providerModel: 'opencode-go/deepseek-v4.1-flash' },
      'opencode-or': { ...base, harness: 'opencode', providerModel: 'openrouter/deepseek/deepseek-v4.1-flash' },
      'pi-or': { ...base, harness: 'pi', providerModel: 'deepseek/deepseek-v4.1-flash' },
    },
    tiers: { worker },
    failover: { triggers: [], maxRetries: 0, cooldownMs: 0 },
    routingRules: {},
  };
  const routes: RoutesConfig = { version: 1, routes: { plan: { tier: 'worker', description: 'stub' } } };
  return new ModelRouter(models, routes, false, new StubModelExecutor({ scripts: {} }));
}

describe('configured harness egress hosts (#4387)', () => {
  it('adds only the hosts of harnesses a route or pin can use', () => {
    expect(routerWith([]).configuredHarnessHosts({})).toEqual([]);
    expect(routerWith(['claude']).configuredHarnessHosts({})).toEqual([...HARNESS_ALLOW_HOSTS['claude-cli']]);
    expect(routerWith(['claude']).configuredHarnessHosts({ build: 'copilot' })).toEqual([
      ...HARNESS_ALLOW_HOSTS['claude-cli'],
      ...HARNESS_ALLOW_HOSTS['copilot-cli'],
    ]);
    expect(new Set(routerWith(['codex', 'pi-or']).configuredHarnessHosts({}))).toEqual(
      new Set([...HARNESS_ALLOW_HOSTS['codex-cli'], ...HARNESS_ALLOW_HOSTS.pi]),
    );
  });

  it('adds openrouter.ai for opencode only when an openrouter/* model is configured', () => {
    expect(routerWith(['opencode-go']).configuredHarnessHosts({})).toEqual([...HARNESS_ALLOW_HOSTS.opencode]);
    expect(routerWith(['opencode-go', 'opencode-or']).configuredHarnessHosts({})).toContain('openrouter.ai');
    expect(routerWith(['claude', 'codex', 'copilot']).configuredHarnessHosts({})).not.toContain('openrouter.ai');
  });

  it('dedupes against the allowlist and keeps the user entries', () => {
    const hosts = routerWith(['claude', 'codex']).configuredHarnessHosts({ plan: 'claude' });
    const list = buildEgressAllowlist(['api.anthropic.com', 'github.com', 'npm.internal.example.com'], '', hosts);
    expect(list.filter((h) => h === 'api.anthropic.com')).toHaveLength(1);
    expect(new Set(hosts).size).toBe(hosts.length);
    for (const host of ['npm.internal.example.com', 'github.com', 'platform.claude.com', 'chatgpt.com']) {
      expect(isAllowedHost(host, list)).toBe(true);
    }
    expect(buildEgressAllowlist([], '', hosts)).toEqual([]);
  });
});

describe('Copilot telemetry hosts (#4387)', () => {
  it('matches the Copilot telemetry hosts exactly, not their API siblings (#4387)', () => {
    for (const host of ['telemetry.individual.githubcopilot.com', 'copilot-telemetry.githubusercontent.com']) {
      expect(isTelemetryHost(host)).toBe(true);
    }
    expect(isTelemetryHost('default.exp-tas.com')).toBe(true);
    expect(isTelemetryHost('api.individual.githubcopilot.com')).toBe(false);
    expect(isTelemetryHost('x.default.exp-tas.com')).toBe(false);
  });
});

import { loadFactoryConfig, loadModelsConfig, type FactoryConfig } from '@on-par/factory-core';
import { afterEach, describe, expect, it, vi } from 'vitest';

import type { DoctorCheck } from './doctor.js';
import {
  gitSshRewriteCheck,
  insertSandboxNetworkCheck,
  routesUseCodex,
  sandboxNetworkCheck,
  type SandboxNetworkProbes,
} from './doctor-sandbox-network.js';

const defaults = loadFactoryConfig().sandbox;
const withMode = (mode: 'report' | 'enforce'): FactoryConfig['sandbox'] => ({
  ...defaults,
  network: { ...defaults.network, mode },
});
const probes = (over: Partial<SandboxNetworkProbes> = {}): SandboxNetworkProbes => ({
  readSandbox: () => defaults,
  env: {},
  ...over,
});
const exitStatus = (status: number) => () => {
  throw Object.assign(new Error('git failed'), { status });
};

afterEach(() => {
  vi.restoreAllMocks();
});

describe('sandbox network doctor row (#4387)', () => {
  it('reports enforce for the packaged defaults and outside a repo, and names the hosts it blocks', () => {
    for (const readSandbox of [() => defaults, () => undefined]) {
      const row = sandboxNetworkCheck(probes({ readSandbox }));
      expect(row).toMatchObject({ name: 'sandbox network', ok: true, optional: true });
      expect(row.detail).toMatch(/^enforce: /);
      for (const host of ['api.github.com', 'pypi.org', 'proxy.golang.org', 'index.crates.io']) {
        expect(row.detail).toContain(host);
      }
    }
  });

  it('adds the Codex MCP note only under enforce with Codex configured', () => {
    const mcp = /MCP servers/;
    expect(sandboxNetworkCheck(probes({ codexConfigured: () => true })).detail).toMatch(mcp);
    expect(sandboxNetworkCheck(probes({ codexConfigured: () => false })).detail).not.toMatch(mcp);
    expect(
      sandboxNetworkCheck(probes({ readSandbox: () => withMode('report'), codexConfigured: () => true })).detail,
    ).not.toMatch(mcp);
  });

  it('names the config key when sandbox.network.mode selects report', () => {
    expect(sandboxNetworkCheck(probes({ readSandbox: () => withMode('report') })).detail).toMatch(
      /^report \(sandbox\.network\.mode\): /,
    );
  });

  it('names FACTORY_SANDBOX_NETWORK when the env override decides the mode', () => {
    const detail = (mode: 'report' | 'enforce', value: string) =>
      sandboxNetworkCheck(probes({ readSandbox: () => withMode(mode), env: { FACTORY_SANDBOX_NETWORK: value } }))
        .detail;
    expect(detail('enforce', 'report')).toMatch(/^report \(FACTORY_SANDBOX_NETWORK\): /);
    expect(detail('report', 'enforce')).toMatch(/^enforce \(FACTORY_SANDBOX_NETWORK\): /);
    expect(detail('report', 'off')).toMatch(/^report \(sandbox\.network\.mode\): /);
  });

  it('falls back to the default when the repo config cannot be read', () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const unreadable = (): FactoryConfig['sandbox'] => {
      throw new Error('bad config');
    };
    expect(sandboxNetworkCheck(probes({ readSandbox: unreadable })).detail).toMatch(/^enforce: /);
  });

  it('inserts the rows right after the sandbox runtime row', () => {
    const row = (name: string): DoctorCheck => ({ name, ok: true, detail: '' });
    const checks = [row('gh auth'), row('sandbox runtime'), row('.factory initialized')];
    insertSandboxNetworkCheck(
      checks,
      probes({ gitUrlRewrites: () => 'url.git@github.com:.insteadof https://github.com/' }),
    );
    expect(checks.map((c) => c.name)).toEqual([
      'gh auth',
      'sandbox runtime',
      'sandbox network',
      'git ssh rewrite',
      '.factory initialized',
    ]);
    const without = [row('gh auth')];
    insertSandboxNetworkCheck(without, probes());
    expect(without.map((c) => c.name)).toEqual(['gh auth', 'sandbox network']);
  });
});

describe('git ssh rewrite doctor row (#4387)', () => {
  it('warns about a global insteadOf rule that sends https remotes over ssh', () => {
    for (const base of ['git@github.com:', 'ssh://git@github.com/']) {
      const row = gitSshRewriteCheck(probes({ gitUrlRewrites: () => `url.${base}.insteadof https://github.com/\n` }));
      expect(row).toMatchObject({ name: 'git ssh rewrite', ok: false, optional: true });
      expect(row?.detail).toContain(base);
    }
  });

  it('masks credentials embedded in a rewrite rule', () => {
    const rule = () => 'url.ssh://git:pw1@github.com/.insteadof https://x-access-token:pw2@github.com/';
    const detail = gitSshRewriteCheck(probes({ gitUrlRewrites: rule }))?.detail ?? '';
    expect(detail).toContain('ssh://***@github.com/ instead of https://***@github.com/');
    expect(detail).not.toMatch(/pw1|pw2/);
  });

  it('stays quiet for https rewrites, no url entries, report mode, or no probe', () => {
    const httpsOnly = () => 'url.https://mirror.example.com/.insteadof https://github.com/';
    expect(gitSshRewriteCheck(probes({ gitUrlRewrites: httpsOnly }))).toBeUndefined();
    expect(gitSshRewriteCheck(probes({ gitUrlRewrites: exitStatus(1) }))).toBeUndefined();
    const sshRule = () => 'url.git@github.com:.insteadof https://github.com/';
    const report = probes({ readSandbox: () => withMode('report'), gitUrlRewrites: sshRule });
    expect(gitSshRewriteCheck(report)).toBeUndefined();
    expect(gitSshRewriteCheck(probes())).toBeUndefined();
  });

  it('adds no row when git itself fails', () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    expect(gitSshRewriteCheck(probes({ gitUrlRewrites: exitStatus(128) }))).toBeUndefined();
  });
});

describe('routesUseCodex (#4387)', () => {
  const codexModels = loadModelsConfig();
  const claudeOnly = {
    ...codexModels,
    tiers: Object.fromEntries(Object.keys(codexModels.tiers).map((t) => [t, ['claude-sonnet-5']])),
  };

  it('is true only when a route can run on codex-cli', () => {
    expect(routesUseCodex({ loadModelsConfig: () => codexModels, loadRepoConfig: () => null }, '/repo')).toBe(true);
    expect(routesUseCodex({ loadModelsConfig: () => claudeOnly, loadRepoConfig: () => null }, '/repo')).toBe(false);
  });

  it('is false when the model config cannot be read', () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const broken = () => {
      throw new Error('bad models');
    };
    expect(routesUseCodex({ loadModelsConfig: broken, loadRepoConfig: () => null }, '/repo')).toBe(false);
  });
});

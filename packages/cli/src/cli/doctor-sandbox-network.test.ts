import { loadFactoryConfig, type FactoryConfig } from '@on-par/factory-core';
import { describe, expect, it } from 'vitest';

import type { DoctorCheck } from './doctor.js';
import { insertSandboxNetworkCheck, sandboxNetworkCheck } from './doctor-sandbox-network.js';

const defaults = loadFactoryConfig().sandbox;
const withMode = (mode: 'report' | 'enforce'): FactoryConfig['sandbox'] => ({
  ...defaults,
  network: { ...defaults.network, mode },
});

describe('sandbox network doctor row (#4387)', () => {
  it('reports enforce for the packaged defaults and outside a repo', () => {
    for (const read of [() => defaults, () => undefined]) {
      expect(sandboxNetworkCheck(read, {})).toEqual({
        name: 'sandbox network',
        ok: true,
        optional: true,
        detail: 'enforce: sandbox-exec refuses hosts not on sandbox.network.allow',
      });
    }
  });

  it('names the config key when sandbox.network.mode selects report', () => {
    expect(sandboxNetworkCheck(() => withMode('report'), {}).detail).toBe(
      'report (sandbox.network.mode): sandbox-exec forwards and logs hosts not on sandbox.network.allow',
    );
  });

  it('names FACTORY_SANDBOX_NETWORK when the env override decides the mode', () => {
    expect(sandboxNetworkCheck(() => defaults, { FACTORY_SANDBOX_NETWORK: 'report' }).detail).toMatch(
      /^report \(FACTORY_SANDBOX_NETWORK\): /,
    );
    expect(sandboxNetworkCheck(() => withMode('report'), { FACTORY_SANDBOX_NETWORK: 'enforce' }).detail).toMatch(
      /^enforce \(FACTORY_SANDBOX_NETWORK\): /,
    );
    expect(sandboxNetworkCheck(() => withMode('report'), { FACTORY_SANDBOX_NETWORK: 'off' }).detail).toMatch(
      /^report \(sandbox\.network\.mode\): /,
    );
  });

  it('falls back to the default when the repo config cannot be read', () => {
    const unreadable = (): FactoryConfig['sandbox'] => {
      throw new Error('bad config');
    };
    expect(sandboxNetworkCheck(unreadable, {}).detail).toMatch(/^enforce: /);
  });

  it('inserts the row right after the sandbox runtime row', () => {
    const row = (name: string): DoctorCheck => ({ name, ok: true, detail: '' });
    const checks = [row('gh auth'), row('sandbox runtime'), row('.factory initialized')];
    insertSandboxNetworkCheck(checks, () => defaults);
    expect(checks.map((c) => c.name)).toEqual([
      'gh auth',
      'sandbox runtime',
      'sandbox network',
      '.factory initialized',
    ]);
    const without = [row('gh auth')];
    insertSandboxNetworkCheck(without, () => defaults);
    expect(without.map((c) => c.name)).toEqual(['gh auth', 'sandbox network']);
  });
});

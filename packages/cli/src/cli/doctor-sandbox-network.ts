import type { FactoryConfig } from '@on-par/factory-core';
import { resolveSandboxNetworkMode } from '@on-par/factory-core/internal';

import type { DoctorCheck } from './doctor.js';

export function sandboxNetworkCheck(
  readSandbox: () => FactoryConfig['sandbox'] | undefined,
  env: NodeJS.ProcessEnv = process.env,
): DoctorCheck {
  let configured: FactoryConfig['sandbox']['network']['mode'];
  try {
    configured = readSandbox()?.network.mode;
  } catch {
    configured = undefined;
  }
  const mode = resolveSandboxNetworkMode(configured, env);
  let source = '';
  if (mode === env.FACTORY_SANDBOX_NETWORK) source = ' (FACTORY_SANDBOX_NETWORK)';
  else if (mode === 'report') source = ' (sandbox.network.mode)';
  const effect =
    mode === 'enforce'
      ? 'sandbox-exec refuses hosts not on sandbox.network.allow'
      : 'sandbox-exec forwards and logs hosts not on sandbox.network.allow';
  return { name: 'sandbox network', ok: true, optional: true, detail: `${mode}${source}: ${effect}` };
}

export function insertSandboxNetworkCheck(
  checks: DoctorCheck[],
  readSandbox: () => FactoryConfig['sandbox'] | undefined,
): void {
  const at = checks.findIndex((c) => c.name === 'sandbox runtime');
  checks.splice(at === -1 ? checks.length : at + 1, 0, sandboxNetworkCheck(readSandbox));
}

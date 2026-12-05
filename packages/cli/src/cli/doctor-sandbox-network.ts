import {
  applyRepoConfig,
  type FactoryConfig,
  loadRoutesConfig,
  ModelRouter,
  resolveEffectiveModelPins,
} from '@on-par/factory-core';
import {
  buildEgressAllowlist,
  isAllowedHost,
  resolveEffectiveConfig,
  resolveSandboxNetworkMode,
} from '@on-par/factory-core/internal';

import type { DoctorCheck, DoctorRuntime } from './doctor.js';
import { newRunRouter } from './repo-router.js';

const NOTABLE_HOSTS: readonly (readonly [string, readonly string[]])[] = [
  ['gh', ['api.github.com']],
  ['git archive downloads', ['codeload.github.com']],
  ['pip', ['pypi.org', 'files.pythonhosted.org']],
  ['Go', ['proxy.golang.org', 'sum.golang.org']],
  ['cargo', ['index.crates.io', 'static.crates.io', 'crates.io']],
];

const ENFORCE_TAIL =
  'npm and NuGet registries are allowed when the repo has a package.json or a .NET project. To allow a host, add it to sandbox.network.allow in .factory/config.yaml. Git over ssh (git@github.com:) cannot be allowed this way: use https remotes, or set sandbox.network.mode: report.';

const CODEX_MCP_DETAIL = ' MCP servers from your Codex config (~/.codex/config.toml) are blocked.';

export interface ConfiguredHarnesses {
  codex: boolean;
  hosts: readonly string[];
}

const NO_HARNESSES: ConfiguredHarnesses = { codex: false, hosts: [] };

export interface SandboxNetworkProbes {
  readSandbox: () => FactoryConfig['sandbox'] | undefined;
  repoRoot?: string;
  harnesses?: () => ConfiguredHarnesses;
  gitUrlRewrites?: () => string;
  env?: NodeJS.ProcessEnv;
}

type ResolvedMode = { mode: ReturnType<typeof resolveSandboxNetworkMode>; source: string; allow: readonly string[] };

function resolvedMode(probes: SandboxNetworkProbes): ResolvedMode {
  const env = probes.env ?? process.env;
  let sandbox: FactoryConfig['sandbox'] | undefined;
  try {
    sandbox = probes.readSandbox();
  } catch (err) {
    console.warn(`doctor: sandbox network: repo config unreadable (${err instanceof Error ? err.name : 'error'})`);
    sandbox = undefined;
  }
  const mode = resolveSandboxNetworkMode(sandbox?.network.mode, env);
  let source = '';
  if (mode === env.FACTORY_SANDBOX_NETWORK) source = ' (FACTORY_SANDBOX_NETWORK)';
  else if (mode === 'report') source = ' (sandbox.network.mode)';
  return { mode, source, allow: sandbox?.network.allow ?? [] };
}

function enforceDetail(probes: SandboxNetworkProbes, resolved: ResolvedMode): string {
  const harnesses = probes.harnesses?.() ?? NO_HARNESSES;
  const allow = buildEgressAllowlist(resolved.allow, probes.repoRoot ?? '', harnesses.hosts);
  const blocked = NOTABLE_HOSTS.map(([use, hosts]) => [use, hosts.filter((h) => !isAllowedHost(h, allow))] as const)
    .filter(([, hosts]) => hosts.length > 0)
    .map(([use, hosts]) => `${use} (${hosts.join(', ')})`);
  const blockedText = blocked.length > 0 ? ` Blocked here: ${blocked.join(', ')}.` : '';
  return `on sandbox-exec only allowlisted hosts are reachable.${blockedText} ${ENFORCE_TAIL}${harnesses.codex ? CODEX_MCP_DETAIL : ''}`;
}

export function sandboxNetworkCheck(probes: SandboxNetworkProbes, resolved = resolvedMode(probes)): DoctorCheck {
  const { mode, source } = resolved;
  const effect =
    mode === 'enforce'
      ? enforceDetail(probes, resolved)
      : 'sandbox-exec forwards and logs hosts not on sandbox.network.allow';
  return { name: 'sandbox network', ok: true, optional: true, detail: `${mode}${source}: ${effect}` };
}

export function gitSshRewriteCheck(
  probes: SandboxNetworkProbes,
  resolved = resolvedMode(probes),
): DoctorCheck | undefined {
  if (resolved.mode !== 'enforce' || !probes.gitUrlRewrites) return undefined;
  let output: string;
  try {
    output = probes.gitUrlRewrites();
  } catch (err) {
    const status = (err as { status?: unknown }).status;
    if (status === 1) return undefined;
    console.warn(`doctor: git ssh rewrite: git config --get-regexp failed (status ${String(status)})`);
    return undefined;
  }
  const ssh = output
    .split('\n')
    .map((line) => /^url\.(.+)\.insteadof\s+(.+)$/i.exec(line.trim()))
    .filter((m) => m !== null && (m[1].startsWith('ssh://') || /^[^/:]+@[^/:]+:/.test(m[1])));
  if (ssh.length === 0) return undefined;
  const rules = ssh.map((m) => `${withoutUserinfo(m?.[1])} instead of ${withoutUserinfo(m?.[2])}`).join(', ');
  return {
    name: 'git ssh rewrite',
    ok: false,
    optional: true,
    detail: `global git config rewrites to ssh (${rules}); git over ssh loses network under sandbox enforce. Remove the url.*.insteadOf rule, or set sandbox.network.mode: report`,
  };
}

function withoutUserinfo(url: string | undefined): string {
  return (url ?? '').replace(/^([a-z][a-z0-9+.-]*):\/\/([^/@]*)@/i, (whole, scheme: string, userinfo: string) =>
    scheme.toLowerCase() === 'ssh' && !userinfo.includes(':') ? whole : `${scheme}://***@`,
  );
}

export function configuredHarnesses(
  loaders: Pick<DoctorRuntime['configLoaders'], 'loadModelsConfig' | 'loadRepoConfig'>,
  repoRoot: string,
  commandAvailable: (cmd: string) => boolean,
): ConfiguredHarnesses {
  try {
    const repo = loaders.loadRepoConfig(repoRoot);
    const models = applyRepoConfig(loaders.loadModelsConfig(), repo);
    const router = newRunRouter(
      ModelRouter,
      models,
      loadRoutesConfig(),
      resolveEffectiveConfig(repo),
      commandAvailable,
    );
    const pins = resolveEffectiveModelPins(router.registryRef, repo);
    return {
      codex: router.configuredModels(pins).some((m) => router.registryRef.getHarnessId(m) === 'codex-cli'),
      hosts: router.configuredHarnessHosts(pins),
    };
  } catch (err) {
    console.warn(`doctor: sandbox network: model config unreadable (${err instanceof Error ? err.name : 'error'})`);
    return NO_HARNESSES;
  }
}

export function sandboxNetworkProbes(
  rt: Pick<DoctorRuntime, 'configLoaders' | 'shellOps'> & {
    coreOps: Pick<DoctorRuntime['coreOps'], 'isCommandAvailable'>;
  },
  repoRoot: string | null,
  readSandbox: SandboxNetworkProbes['readSandbox'],
): SandboxNetworkProbes {
  return {
    readSandbox,
    repoRoot: repoRoot ?? undefined,
    harnesses: () =>
      repoRoot === null ? NO_HARNESSES : configuredHarnesses(rt.configLoaders, repoRoot, rt.coreOps.isCommandAvailable),
    gitUrlRewrites: () => rt.shellOps.execSync("git config --global --get-regexp '^url\\.'", { stdio: 'pipe' }),
  };
}

export function insertSandboxNetworkCheck(checks: DoctorCheck[], probes: SandboxNetworkProbes): void {
  const at = checks.findIndex((c) => c.name === 'sandbox runtime');
  const resolved = resolvedMode(probes);
  const rows = [sandboxNetworkCheck(probes, resolved), gitSshRewriteCheck(probes, resolved)].filter(
    (c) => c !== undefined,
  );
  checks.splice(at === -1 ? checks.length : at + 1, 0, ...rows);
}

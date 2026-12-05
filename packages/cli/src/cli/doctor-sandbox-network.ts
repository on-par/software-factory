import {
  applyRepoConfig,
  type FactoryConfig,
  loadRoutesConfig,
  ModelRouter,
  resolveEffectiveModelPins,
} from '@on-par/factory-core';
import { resolveEffectiveConfig, resolveSandboxNetworkMode } from '@on-par/factory-core/internal';

import type { DoctorCheck, DoctorRuntime } from './doctor.js';

const ENFORCE_DETAIL =
  'only hosts on sandbox.network.allow are reachable. Not allowed by default: gh (api.github.com) and git archive downloads (codeload.github.com), and package installs for pip (pypi.org, files.pythonhosted.org), Go (proxy.golang.org, sum.golang.org) and cargo (index.crates.io, static.crates.io, crates.io). npm and NuGet registries are allowed when the repo has a package.json or a .NET project. To allow one, add its host to sandbox.network.allow in .factory/config.yaml. Git over ssh (git@github.com:) cannot be allowed this way: use https remotes, or set sandbox.network.mode: report.';

const CODEX_MCP_DETAIL = ' MCP servers from your Codex config (~/.codex/config.toml) are blocked.';

export interface SandboxNetworkProbes {
  readSandbox: () => FactoryConfig['sandbox'] | undefined;
  codexConfigured?: () => boolean;
  gitUrlRewrites?: () => string;
  env?: NodeJS.ProcessEnv;
}

type ResolvedMode = { mode: 'report' | 'enforce'; source: string };

function resolvedMode(probes: SandboxNetworkProbes): ResolvedMode {
  const env = probes.env ?? process.env;
  let configured: FactoryConfig['sandbox']['network']['mode'];
  try {
    configured = probes.readSandbox()?.network.mode;
  } catch (err) {
    console.warn(`doctor: sandbox network: repo config unreadable (${err instanceof Error ? err.name : 'error'})`);
    configured = undefined;
  }
  const mode = resolveSandboxNetworkMode(configured, env);
  let source = '';
  if (mode === env.FACTORY_SANDBOX_NETWORK) source = ' (FACTORY_SANDBOX_NETWORK)';
  else if (mode === 'report') source = ' (sandbox.network.mode)';
  return { mode, source };
}

export function sandboxNetworkCheck(probes: SandboxNetworkProbes, resolved = resolvedMode(probes)): DoctorCheck {
  const { mode, source } = resolved;
  const effect =
    mode === 'enforce'
      ? `${ENFORCE_DETAIL}${probes.codexConfigured?.() ? CODEX_MCP_DETAIL : ''}`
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

export function routesUseCodex(
  loaders: Pick<DoctorRuntime['configLoaders'], 'loadModelsConfig' | 'loadRepoConfig'>,
  repoRoot: string,
): boolean {
  try {
    const repo = loaders.loadRepoConfig(repoRoot);
    const effective = resolveEffectiveConfig(repo);
    const router = new ModelRouter(
      applyRepoConfig(loaders.loadModelsConfig(), repo),
      loadRoutesConfig(),
      false,
      undefined,
      effective.allowExperimental,
      effective.localOnly,
    );
    const pins = resolveEffectiveModelPins(router.registryRef, repo);
    return router.configuredModels(pins).some((m) => router.registryRef.getHarnessId(m) === 'codex-cli');
  } catch (err) {
    console.warn(`doctor: sandbox network: model config unreadable (${err instanceof Error ? err.name : 'error'})`);
    return false;
  }
}

export function sandboxNetworkProbes(
  rt: Pick<DoctorRuntime, 'configLoaders' | 'shellOps'>,
  repoRoot: string | null,
  readSandbox: SandboxNetworkProbes['readSandbox'],
): SandboxNetworkProbes {
  return {
    readSandbox,
    codexConfigured: () => repoRoot !== null && routesUseCodex(rt.configLoaders, repoRoot),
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

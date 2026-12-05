// src/sandbox/index.ts — OS-level containment for agentic BUILD/rework runs.
//
// v1 wraps the underlying claude/codex CLI invocation in a platform sandbox
// (macOS sandbox-exec, Linux firejail) that restricts filesystem writes to the
// worktree + known state dirs (reads of host credential dirs ~/.ssh, ~/.aws, ~/.gnupg, ~/.config/gh are denied, #1586) (plus ecosystem cache defaults, #3567, and operator-listed sandbox.writablePaths, #3454) and gates network by an allowlist. Per-host
// network filtering is not expressible in either runtime without a proxy —
// see resolveSandboxPolicy's caller for the 'sandbox-degraded' warning this
// implies when the allowlist is non-empty. On sandbox-exec, egress goes through a per-lane proxy
// (egress-proxy.ts, #2214): enforced by default (sandbox.network.mode, #2215, #4387), where the profile denies
// direct outbound except loopback and the proxy 403s unlisted hosts; mode = report forwards everything. `docker-sandbox` is a selectable
// runtime backed by a microVM lifecycle (create/mount/teardown, #653) owned by
// utils/microvm.ts and driven from setupWorktree/cleanupWorktree; the VM itself is
// the containment boundary, so it is not a command prefix and wraps nothing here.

import { homedir, tmpdir } from 'node:os';
import { isAbsolute, relative, resolve } from 'node:path';

import type { FactoryConfig } from '../config/index.js';
import { HarnessError } from '../harness/index.js';
import { isCommandAvailable } from '../models/index.js';
import { claudeConfigDirOverride } from '../utils/claude-config.js';
import { shellEscape } from '../utils/index.js';

import { buildEgressAllowlist } from './egress-proxy.js';
import { resolveConfiguredWritablePaths, resolveEcosystemWritablePaths } from './writable-paths.js';

export type SandboxRuntime = 'sandbox-exec' | 'firejail' | 'docker-sandbox' | 'none';

/** The configurable form of SandboxRuntime: the concrete runtimes plus 'auto',
 *  which defers to host detection. This is what `sandbox.runtime` in
 *  .factory/config.json and FACTORY_SANDBOX_RUNTIME accept. */
export type SandboxRuntimeSetting = SandboxRuntime | 'auto';

const SANDBOX_RUNTIME_SETTINGS: readonly SandboxRuntimeSetting[] = [
  'auto',
  'sandbox-exec',
  'firejail',
  'docker-sandbox',
  'none',
];

export type SandboxNetworkMode = 'report' | 'enforce';

const SANDBOX_NETWORK_MODES: readonly SandboxNetworkMode[] = ['report', 'enforce'];

/** Host credential dirs (relative to $HOME) the sandboxed agent may never read (#1586).
 *  Harness auth stays readable: ~/.claude, ~/.claude.json, a CLAUDE_CONFIG_DIR profile,
 *  ~/.codex and the macOS keychain are deliberately absent. */
const HOST_CREDENTIAL_DIRS = ['.ssh', '.aws', '.gnupg', '.config/gh'] as const;

export interface SandboxPolicy {
  runtime: SandboxRuntime;
  worktree: string;
  /** Absolute paths the agent may write (worktree, repo .git, tmp, agent state dirs). */
  writablePaths: string[];
  /** sandbox.writablePaths entries, resolved (#3454); also in writablePaths. */
  configuredWritablePaths?: string[];
  /** Absolute path PREFIXES the agent may write. Covers a home-root state file plus the
   *  sibling temp/backup files an atomic write creates — e.g. ~/.claude.json,
   *  ~/.claude.json.backup, ~/.claude.json.tmp.<pid>.<hash> (#1008). A subpath rule does
   *  NOT cover those siblings, which is why this is a separate field. */
  writableFilePrefixes: string[];
  /** Absolute dirs the agent may not read: host credentials (#1586). A deny wins over an overlapping writable path. */
  deniedReadPaths?: string[];
  allowHosts: string[];
  /** Report-only egress proxy URL (#2214); set only for sandbox-exec with a non-empty allowlist. */
  proxyUrl?: string;
  /** Egress proxy refuses telemetry hosts with 403 (#2667); off unless config sets it true. */
  blockTelemetry?: boolean;
  /** Egress control on sandbox-exec (#2215): report forwards everything; enforce blocks direct egress and unlisted hosts. */
  networkMode?: SandboxNetworkMode;
  /** Allow loopback outbound when allowHosts is empty (sandbox-exec). Set only for evidence commands (#3748). */
  allowLoopback?: boolean;
  cpuMs: number;
  memMb: number;
}

export type SandboxEventType = 'sandbox_violation' | 'resource_limit' | 'sandbox_auth_denied';

/** Which sandbox runtime (if any) is usable on this host.
 *  `includeDockerSandbox` is opt-in and defaults to false: docker-sandbox has no VM
 *  lifecycle yet (#653), so the `auto` path must never select it — see the ADR. */
export function detectSandboxRuntime(
  platform: NodeJS.Platform,
  isAvailable: (cmd: string) => boolean = isCommandAvailable,
  opts: { includeDockerSandbox?: boolean } = {},
): SandboxRuntime {
  if (opts.includeDockerSandbox === true && isAvailable('sbx')) return 'docker-sandbox';
  if (platform === 'darwin' && isAvailable('sandbox-exec')) return 'sandbox-exec';
  if (platform === 'linux' && isAvailable('firejail')) return 'firejail';
  return 'none';
}

function sandboxRuntimeFromEnv(env: NodeJS.ProcessEnv): SandboxRuntimeSetting | undefined {
  const raw = env.FACTORY_SANDBOX_RUNTIME;
  return SANDBOX_RUNTIME_SETTINGS.find((s) => s === raw);
}

/** Resolves the egress mode for one run (#2215). FACTORY_SANDBOX_NETWORK wins over
 *  `sandbox.network.mode` when it is exactly report|enforce; anything else is ignored. */
export function resolveSandboxNetworkMode(
  configured: SandboxNetworkMode | undefined,
  env: NodeJS.ProcessEnv = process.env,
): SandboxNetworkMode {
  return SANDBOX_NETWORK_MODES.find((m) => m === env.FACTORY_SANDBOX_NETWORK) ?? configured ?? 'enforce';
}

/** Resolves the concrete runtime for one run. FACTORY_SANDBOX_RUNTIME wins over the
 *  config field (mirroring FACTORY_SANDBOX over `sandbox.enabled`); an unrecognized env
 *  value is ignored, exactly as FACTORY_SANDBOX ignores anything that is not 0 or 1.
 *  Only 'auto' probes the host — an explicit runtime is honored verbatim so an operator
 *  opting into docker-sandbox is never silently downgraded. */
export function resolveSandboxRuntime(
  configured: SandboxRuntimeSetting | undefined,
  opts: {
    env?: NodeJS.ProcessEnv;
    platform?: NodeJS.Platform;
    isAvailable?: (cmd: string) => boolean;
  } = {},
): SandboxRuntime {
  const env = opts.env ?? process.env;
  const setting = sandboxRuntimeFromEnv(env) ?? configured ?? 'auto';
  if (setting !== 'auto') return setting;
  return detectSandboxRuntime(opts.platform ?? process.platform, opts.isAvailable ?? isCommandAvailable);
}

/** FNV-1a hash of a lane ID reduced to a stable 0..99 bucket. Deterministic across
 *  processes so the same lane always lands in the same A/B cohort (#655). */
function laneHashBucket(laneId: string): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < laneId.length; i++) {
    h ^= laneId.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return (h >>> 0) % 100;
}

/** Deterministic A/B cohort assignment (#655). Returns 'docker-sandbox' when this lane
 *  falls in the rollout bucket, else undefined. Only ever *promotes* a lane into the
 *  docker-sandbox cohort — it never picks another runtime. */
export function resolveRolloutRuntime(
  laneId: string | undefined,
  rolloutPercent: number,
): 'docker-sandbox' | undefined {
  if (!laneId) return undefined;
  if (!(rolloutPercent > 0)) return undefined;
  return laneHashBucket(laneId) < Math.min(100, rolloutPercent) ? 'docker-sandbox' : undefined;
}

/** True when the runtime is pinned by env or explicit config (not 'auto'), meaning the
 *  #655 rollout must not touch it (#655). */
function isSandboxRuntimePinned(configured: SandboxRuntimeSetting | undefined, env: NodeJS.ProcessEnv): boolean {
  return sandboxRuntimeFromEnv(env) !== undefined || (configured !== undefined && configured !== 'auto');
}

function sandboxDisabled(
  cfg: FactoryConfig['sandbox'],
  cliDisabled: boolean | undefined,
  env: NodeJS.ProcessEnv,
): boolean {
  if (cliDisabled) return true;
  if (env.FACTORY_SANDBOX === '0') return true;
  if (env.FACTORY_SANDBOX === '1') return false;
  return !cfg.enabled;
}

function dedupeAbsolutePaths(paths: string[]): string[] {
  return [...new Set(paths.filter((p) => p.length > 0))];
}

/** Resolves the containment policy for one agentic run, or undefined when the
 *  sandbox is off (explicit opt-out, env kill-switch, or config). */
export function resolveSandboxPolicy(
  cfg: FactoryConfig['sandbox'],
  opts: {
    worktree: string;
    repoRoot: string;
    /** Resolved factory state directory; may be relocated outside the checkout. */
    factoryStateDir?: string;
    cliDisabled?: boolean;
    env?: NodeJS.ProcessEnv;
    platform?: NodeJS.Platform;
    isAvailable?: (cmd: string) => boolean;
    homedir?: string;
    tmpdir?: string;
    laneId?: string;
    harnessHosts?: readonly string[];
  },
): SandboxPolicy | undefined {
  const env = opts.env ?? process.env;
  if (sandboxDisabled(cfg, opts.cliDisabled, env)) return undefined;

  const platform = opts.platform ?? process.platform;
  const isAvailable = opts.isAvailable ?? isCommandAvailable;
  const home = opts.homedir ?? homedir();
  const tmp = opts.tmpdir ?? tmpdir();
  // A non-default Claude profile (CLAUDE_CONFIG_DIR) keeps its credentials, .claude.json,
  // and transcripts in that dir, so it must be writable too. ~/.claude stays writable:
  // profiles commonly symlink shared items (settings, skills, plugins) back into it.
  const claudeProfileDir = claudeConfigDirOverride(env);

  const runtime = resolveSandboxRuntime(cfg.runtime, { env, platform, isAvailable });
  const rollout = isSandboxRuntimePinned(cfg.runtime, env)
    ? undefined
    : resolveRolloutRuntime(opts.laneId, cfg.docker?.rolloutPercent ?? 0);
  const effectiveRuntime = rollout ?? runtime;

  const factoryState =
    opts.factoryStateDir && isAbsolute(opts.factoryStateDir) ? resolve(opts.factoryStateDir) : undefined;
  const fromStateToRepo = factoryState === undefined ? undefined : relative(factoryState, resolve(opts.repoRoot));
  const safeFactoryState =
    fromStateToRepo !== undefined && (fromStateToRepo.startsWith('..') || isAbsolute(fromStateToRepo));
  const ecosystemPaths = resolveEcosystemWritablePaths(opts.worktree, { home, repoRoot: opts.repoRoot });
  const configured = resolveConfiguredWritablePaths(cfg.writablePaths, { home, repoRoot: opts.repoRoot });
  const writablePaths = dedupeAbsolutePaths([
    opts.worktree,
    ...(safeFactoryState && factoryState ? [factoryState] : []),
    resolve(opts.repoRoot, '.git'),
    tmp,
    resolve(home, '.claude'),
    ...(claudeProfileDir ? [resolve(claudeProfileDir)] : []),
    resolve(home, '.codex'),
    resolve(home, '.copilot'),
    resolve(home, '.openclaw'),
    resolve(home, '.npm'),
    resolve(home, '.cache'),
    resolve(home, '.config'),
    resolve(home, '.local'),
    ...(platform === 'darwin'
      ? [
          '/tmp',
          '/private/tmp',
          '/private/var/folders',
          resolve(home, 'Library/Caches'),
          resolve(home, 'Library/Logs'),
          resolve(home, 'Library/Keychains'),
        ]
      : []),
    ...ecosystemPaths,
    ...configured,
  ]);

  const writableFilePrefixes = dedupeAbsolutePaths([resolve(home, '.claude.json')]);

  const deniedReadPaths = dedupeAbsolutePaths(HOST_CREDENTIAL_DIRS.map((d) => resolve(home, d)));

  return {
    runtime: effectiveRuntime,
    worktree: opts.worktree,
    writablePaths,
    configuredWritablePaths: configured,
    writableFilePrefixes,
    deniedReadPaths,
    allowHosts: buildEgressAllowlist(cfg.network.allow, opts.repoRoot, opts.harnessHosts),
    blockTelemetry: cfg.network.blockTelemetry === true,
    networkMode: resolveSandboxNetworkMode(cfg.network.mode, env),
    cpuMs: cfg.resources.cpuMs,
    memMb: cfg.resources.memMb,
  };
}

const DARWIN_LOOPBACK_ALLOW = '(allow network-outbound (remote ip "localhost:*"))';

function sbplPath(path: string): string {
  return `"${path.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;
}

/** Anchored SBPL regex literal for a writable path prefix. Regex-escape first, then
 *  escape for the SBPL string literal (backslashes are doubled so they survive to the
 *  regex engine) — backslash and quote are escaped in a single pass so the quote step
 *  can never see (and re-escape) a backslash the backslash step just inserted. */
function sbplRegexPrefix(path: string): string {
  const escaped = path.replace(/[\\^$.|?*+()[\]{}]/g, '\\$&');
  const sbplEscaped = escaped.replace(/[\\"]/g, (ch) => (ch === '\\' ? '\\\\' : '\\"'));
  return `#"^${sbplEscaped}"`;
}

/** Renders the macOS Seatbelt (SBPL) profile for a resolved policy. */
export function buildDarwinProfile(policy: SandboxPolicy): string {
  const writeRules = policy.writablePaths.map((p) => `(allow file-write* (subpath ${sbplPath(p)}))`).join('\n');
  const prefixRules = policy.writableFilePrefixes
    .map((p) => `(allow file-write* (regex ${sbplRegexPrefix(p)}))`)
    .join('\n');
  const readDenyRules = (policy.deniedReadPaths ?? [])
    .map((p) => `(deny file-read* (subpath ${sbplPath(p)}))`)
    .join('\n');
  const readDeny = readDenyRules ? `\n${readDenyRules}` : '';
  let networkDeny = '';
  if (policy.allowHosts.length === 0) {
    networkDeny = policy.allowLoopback
      ? `\n(deny network-outbound)\n${DARWIN_LOOPBACK_ALLOW}`
      : '\n(deny network-outbound)';
  } else if (policy.networkMode === 'enforce') {
    // Loopback (the lane proxy, leased dev servers) and DNS via mDNSResponder stay open; all else is denied (#2215).
    networkDeny = `\n(deny network-outbound)\n${DARWIN_LOOPBACK_ALLOW}\n(allow network-outbound (remote unix-socket (path-literal "/private/var/run/mDNSResponder")))`;
  }

  return `(version 1)
(allow default)${readDeny}
(deny file-write*)
${writeRules}
${prefixRules}
(allow file-write* (literal "/dev/null") (literal "/dev/stdout") (literal "/dev/stderr") (subpath "/dev/fd"))${networkDeny}`;
}

/** True when an egress proxy should run for this policy (#2214). */
export function shouldProxyEgress(policy: SandboxPolicy | undefined): policy is SandboxPolicy {
  return policy?.runtime === 'sandbox-exec' && policy.allowHosts.length > 0;
}

/** True when the allowlist is enforced: sandbox-exec, enforce mode, non-empty allowlist (#2215). */
export function isEgressEnforced(policy: SandboxPolicy | undefined): boolean {
  return policy?.runtime === 'sandbox-exec' && policy.networkMode === 'enforce' && policy.allowHosts.length > 0;
}

/** Proxy env vars injected into the sandbox-exec agent command; loopback stays direct. */
export function egressProxyEnv(proxyUrl: string): Record<string, string> {
  const noProxy = 'localhost,127.0.0.1,::1';
  return {
    HTTPS_PROXY: proxyUrl,
    HTTP_PROXY: proxyUrl,
    https_proxy: proxyUrl,
    http_proxy: proxyUrl,
    NO_PROXY: noProxy,
    no_proxy: noProxy,
  };
}

/** Wraps `cmd` with the platform sandbox + resource-limit prefix. Pure —
 *  runtime 'none' returns cmd unchanged. */
export function wrapCommandInSandbox(cmd: string, policy: SandboxPolicy): string {
  // docker-sandbox is a VM runtime, not a command prefix; its create/teardown lifecycle
  // is owned by utils/microvm.ts (#653). It wraps nothing here — and must never fall
  // through to the firejail branch below.
  if (policy.runtime === 'none' || policy.runtime === 'docker-sandbox') return cmd;

  const cpuSeconds = Math.ceil(policy.cpuMs / 1000);
  const ulimitPrefix =
    policy.runtime === 'firejail' ? `ulimit -t ${cpuSeconds} -v ${policy.memMb * 1024}` : `ulimit -t ${cpuSeconds}`;

  if (policy.runtime === 'sandbox-exec') {
    const proxyExports = policy.proxyUrl
      ? `export ${Object.entries(egressProxyEnv(policy.proxyUrl))
          .map(([k, v]) => `${k}=${shellEscape(v)}`)
          .join(' ')}; `
      : '';
    const inner = `/bin/sh -c ${shellEscape(`${proxyExports}${ulimitPrefix}; ${cmd}`)}`;
    return `sandbox-exec -p ${shellEscape(buildDarwinProfile(policy))} ${inner}`;
  }

  const inner = `/bin/sh -c ${shellEscape(`${ulimitPrefix}; ${cmd}`)}`;
  const writeFlags = [...policy.writablePaths, ...policy.writableFilePrefixes]
    .map((p) => `--read-write=${shellEscape(p)}`)
    .join(' ');
  const blacklist = (policy.deniedReadPaths ?? []).map((p) => `--blacklist=${shellEscape(p)}`).join(' ');
  const blacklistFlags = blacklist ? ` ${blacklist}` : '';
  // --net=none keeps a loopback interface, so allowLoopback needs no firejail flag (#3748).
  const netFlag = policy.allowHosts.length === 0 ? ' --net=none' : '';
  return `firejail --quiet --noprofile --private-tmp --read-only=/ ${writeFlags}${blacklistFlags}${netFlag} -- ${inner}`;
}

const RESOURCE_LIMIT_STDERR = /cpu time limit exceeded/i;
const SANDBOX_VIOLATION_STDERR = /operation not permitted|read-only file system|sandbox.*deny|deny\(1\) file-write/i;
const LOCAL_AUTH_TEXT = /failed to authenticate|oauth session expired|could not be refreshed|please (run )?\/?login/i;

/** Classifies a harness failure as a sandbox-caused event, or undefined when
 *  it isn't one. Reads stderr/stdout/signal off both plain exec errors and
 *  HarnessError.details. This is only ever called by the router when a
 *  sandbox is active (packages/core/src/router/index.ts, the `if (sandbox)`
 *  guard), so an auth failure it sees is by construction a failure under
 *  containment, not a bare provider auth problem. */
export function sandboxEventFromError(err: unknown): { type: SandboxEventType; detail: string } | undefined {
  let stderr = '';
  let stdout = '';
  let signal: string | undefined;
  let reason: string | undefined;

  if (err instanceof HarnessError) {
    stderr = err.details.stderr ?? '';
    stdout = err.details.stdout ?? '';
    signal = err.details.signal;
    reason = err.reason;
  } else if (err && typeof err === 'object') {
    const e = err as { stderr?: unknown; stdout?: unknown; signal?: unknown };
    stderr = typeof e.stderr === 'string' ? e.stderr : '';
    stdout = typeof e.stdout === 'string' ? e.stdout : '';
    signal = typeof e.signal === 'string' ? e.signal : undefined;
  }

  const text = [stderr, stdout].filter(Boolean).join('\n');

  if (signal === 'SIGXCPU' || RESOURCE_LIMIT_STDERR.test(stderr)) {
    return { type: 'resource_limit', detail: stderr || `signal ${signal}` };
  }
  if (reason === 'local_auth' || LOCAL_AUTH_TEXT.test(text)) {
    return { type: 'sandbox_auth_denied', detail: text || 'claude reported local_auth under the sandbox' };
  }
  if (SANDBOX_VIOLATION_STDERR.test(stderr)) {
    return { type: 'sandbox_violation', detail: stderr };
  }
  return undefined;
}

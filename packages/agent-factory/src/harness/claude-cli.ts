import { childEnv, runCommand } from '../support/exec.js';
import { createTempDirs } from '../support/temp-dirs.js';
import { claudeCredentials, type CredentialProbes, SYSTEM_PROBES } from './credentials.js';
import { classifyFailure, commandFailure, withoutOutput } from './provider-failure.js';
import {
  type CodingHarness,
  type CredentialCheck,
  type CredentialRequest,
  HarnessError,
  type HarnessRequest,
  type HarnessResult,
  type HarnessSubagent,
  type HarnessUsage,
} from './types.js';

export const MIN_SUBAGENT_CLI_VERSION = '2.1.327';
export const READ_ONLY_TOOLS: readonly string[] = ['Read', 'Grep', 'Glob'];
export const SUBAGENT_SETTINGS = JSON.stringify({ disableAllHooks: true });
export const NO_SAFE_MODE_NOTICE =
  'this step declares sub-agents, so the agent CLI runs without --safe-mode: it gets an empty config directory, no setting sources, no hooks and no MCP servers, but keeps every built-in tool and may still read CLAUDE.md from the checkout';
const VERSION_TIMEOUT_MS = 30_000;

interface ResultEnvelope {
  type?: unknown;
  subtype?: unknown;
  is_error?: unknown;
  result?: unknown;
  total_cost_usd?: unknown;
  usage?: {
    input_tokens?: unknown;
    output_tokens?: unknown;
    cache_creation_input_tokens?: unknown;
    cache_read_input_tokens?: unknown;
  };
}

function count(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : 0;
}

function envelopeFrom(stdout: string): ResultEnvelope | undefined {
  const lines = stdout.trim().split('\n').reverse();
  for (const line of lines) {
    try {
      const parsed = JSON.parse(line) as ResultEnvelope;
      if (parsed.type === 'result') return parsed;
    } catch {
      continue;
    }
  }
  return undefined;
}

function usageFrom(envelope: ResultEnvelope): HarnessUsage | undefined {
  if (envelope.usage === undefined) return undefined;
  const u = envelope.usage;
  const cost = envelope.total_cost_usd;
  return {
    inputTokens: count(u.input_tokens) + count(u.cache_creation_input_tokens) + count(u.cache_read_input_tokens),
    outputTokens: count(u.output_tokens),
    ...(typeof cost === 'number' && Number.isFinite(cost) ? { costUsd: cost } : {}),
  };
}

export function parseClaudeResult(stdout: string): HarnessResult {
  const envelope = envelopeFrom(stdout);
  if (envelope === undefined || typeof envelope.result !== 'string') {
    const failure = classifyFailure(stdout.slice(-4000));
    throw new HarnessError(withoutOutput(failure, `claude printed no result envelope (${failure.kind})`));
  }
  if (envelope.is_error === true) {
    const subtype =
      typeof envelope.subtype === 'string' && /^[a-z_]{1,40}$/.test(envelope.subtype) ? envelope.subtype : 'error';
    const failure = classifyFailure(envelope.result);
    throw new HarnessError(withoutOutput(failure, `claude reported ${subtype} (${failure.kind})`));
  }
  const usage = usageFrom(envelope);
  return { output: envelope.result, ...(usage ? { usage } : {}) };
}

function subagentTools(agent: HarnessSubagent): readonly string[] | undefined {
  return agent.readOnly === true ? READ_ONLY_TOOLS : agent.tools;
}

export function claudeAgentsJson(subagents: readonly HarnessSubagent[]): string {
  const agents = Object.fromEntries(
    subagents.map((agent) => {
      const tools = subagentTools(agent);
      return [
        agent.name,
        {
          description: agent.description,
          prompt: agent.prompt,
          ...(agent.model ? { model: agent.model } : {}),
          ...(tools ? { tools: [...tools] } : {}),
        },
      ];
    }),
  );
  return JSON.stringify(agents);
}

export function claudeArgv(request: HarnessRequest): string[] {
  const subagents = request.subagents ?? [];
  const isolation =
    subagents.length > 0
      ? [
          '--strict-mcp-config',
          '--setting-sources',
          '',
          '--settings',
          SUBAGENT_SETTINGS,
          '--agents',
          claudeAgentsJson(subagents),
        ]
      : ['--safe-mode'];
  return [
    'claude',
    '-p',
    '--model',
    request.model,
    ...(request.effort ? ['--effort', request.effort] : []),
    '--output-format',
    'json',
    ...isolation,
    '--permission-mode',
    'bypassPermissions',
  ];
}

function versionParts(text: string): number[] | undefined {
  const match = /(\d+)\.(\d+)\.(\d+)/.exec(text);
  return match ? [Number(match[1]), Number(match[2]), Number(match[3])] : undefined;
}

export function versionAtLeast(actual: string, minimum: string): boolean {
  const have = versionParts(actual) ?? [0, 0, 0];
  const need = versionParts(minimum) ?? [0, 0, 0];
  for (let i = 0; i < 3; i++) {
    if (have[i] !== need[i]) return have[i] > need[i];
  }
  return true;
}

export class ClaudeCliHarness implements CodingHarness {
  readonly id = 'claude-cli';
  private checkedVersion: Promise<void> | undefined;

  constructor(private readonly probes: CredentialProbes = SYSTEM_PROBES) {}

  credentials(request: CredentialRequest): CredentialCheck {
    return claudeCredentials(childEnv(process.env, request.env), (request.subagents ?? []).length > 0, this.probes);
  }

  async preflight(request: HarnessRequest): Promise<string[]> {
    const check = this.credentials(request);
    if (!check.ready) throw new HarnessError({ kind: 'auth', message: check.problem });
    if ((request.subagents ?? []).length === 0) return [];
    this.checkedVersion ??= this.checkVersion(request);
    await this.checkedVersion;
    return [NO_SAFE_MODE_NOTICE];
  }

  private async checkVersion(request: HarnessRequest): Promise<void> {
    const result = await runCommand(['claude', '--version'], {
      cwd: request.worktree,
      timeoutMs: VERSION_TIMEOUT_MS,
      ...(request.env ? { env: request.env } : {}),
    });
    const version = result.exitCode === 0 ? versionParts(result.stdout)?.join('.') : undefined;
    if (version === undefined) {
      throw new HarnessError({
        kind: 'cli-version',
        message: `could not read the claude version (exit ${result.exitCode}); a step with sub-agents needs ${MIN_SUBAGENT_CLI_VERSION} or later`,
      });
    }
    if (!versionAtLeast(version, MIN_SUBAGENT_CLI_VERSION)) {
      throw new HarnessError({
        kind: 'cli-version',
        message: `claude ${version} is older than ${MIN_SUBAGENT_CLI_VERSION}, which a step with sub-agents needs; upgrade the agent CLI`,
      });
    }
  }

  async run(request: HarnessRequest): Promise<HarnessResult> {
    const isolated = (request.subagents ?? []).length > 0;
    const temps = createTempDirs();
    try {
      const configDir = isolated ? await temps.make('agent-factory-claude-config-') : undefined;
      const env = { ...request.env, ...(configDir ? { CLAUDE_CONFIG_DIR: configDir } : {}) };
      const result = await runCommand(claudeArgv(request), {
        cwd: request.worktree,
        timeoutMs: request.timeoutMs,
        stdin: request.prompt,
        env,
      });
      if (result.timedOut || (result.exitCode !== 0 && envelopeFrom(result.stdout) === undefined)) {
        throw new HarnessError(commandFailure('claude', result, request.timeoutMs));
      }
      return parseClaudeResult(result.stdout);
    } finally {
      await temps.cleanup();
    }
  }
}

import { runCommand } from '../support/exec.js';
import { classifyFailure, commandFailure } from './provider-failure.js';
import {
  type CodingHarness,
  HarnessError,
  type HarnessRequest,
  type HarnessResult,
  type HarnessSubagent,
  type HarnessUsage,
} from './types.js';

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
    throw new HarnessError(classifyFailure(`claude printed no result envelope: ${stdout.slice(-400)}`));
  }
  if (envelope.is_error === true) {
    throw new HarnessError(classifyFailure(`${String(envelope.subtype ?? 'error')}: ${envelope.result}`));
  }
  const usage = usageFrom(envelope);
  return { output: envelope.result, ...(usage ? { usage } : {}) };
}

export function claudeAgentsJson(subagents: readonly HarnessSubagent[]): string {
  const agents = Object.fromEntries(
    subagents.map((agent) => [
      agent.name,
      { description: agent.description, prompt: agent.prompt, ...(agent.model ? { model: agent.model } : {}) },
    ]),
  );
  return JSON.stringify(agents);
}

export function claudeArgv(request: HarnessRequest): string[] {
  const subagents = request.subagents ?? [];
  const isolation =
    subagents.length > 0 ? ['--strict-mcp-config', '--agents', claudeAgentsJson(subagents)] : ['--safe-mode'];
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

export class ClaudeCliHarness implements CodingHarness {
  readonly id = 'claude-cli';

  async run(request: HarnessRequest): Promise<HarnessResult> {
    const result = await runCommand(claudeArgv(request), {
      cwd: request.worktree,
      timeoutMs: request.timeoutMs,
      stdin: request.prompt,
      ...(request.env ? { env: request.env } : {}),
    });
    if (result.timedOut || (result.exitCode !== 0 && envelopeFrom(result.stdout) === undefined)) {
      throw new HarnessError(commandFailure('claude', result, request.timeoutMs));
    }
    return parseClaudeResult(result.stdout);
  }
}

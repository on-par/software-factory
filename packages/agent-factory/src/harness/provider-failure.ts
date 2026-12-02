import type { CommandResult } from '../support/exec.js';
import type { ProviderFailure } from './types.js';

const DETAIL_MAX_CHARS = 400;

const KIND_PATTERNS: ReadonlyArray<readonly [string, RegExp]> = [
  ['rate-limit', /usage limit|rate.?limit|hit your (?:weekly |session |5-hour )?limit|too many requests|\b429\b/i],
  ['auth', /not logged in|invalid api key|authentication|unauthori[sz]ed|\b401\b|please run \/login|oauth token/i],
  [
    'unavailable',
    /overloaded|\b5\d\d\b|service unavailable|connection (?:refused|reset)|ENOTFOUND|ETIMEDOUT|command not found|ENOENT/i,
  ],
  ['context', /context (?:window|length)|prompt is too long/i],
];

export function resetAtFrom(text: string): string | undefined {
  const epoch = /limit[^|\n]*\|(\d{10})\b/i.exec(text);
  if (epoch) return new Date(Number(epoch[1]) * 1000).toISOString();
  const iso = /reset[^\n]*?(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:\d{2}))/i.exec(text);
  return iso ? new Date(iso[1]).toISOString() : undefined;
}

export function classifyFailure(text: string): ProviderFailure {
  const kind = KIND_PATTERNS.find(([, pattern]) => pattern.test(text))?.[0] ?? 'error';
  const trimmed = text.trim();
  const message = trimmed.length > DETAIL_MAX_CHARS ? `${trimmed.slice(0, DETAIL_MAX_CHARS)}...` : trimmed;
  const resetAt = kind === 'rate-limit' ? resetAtFrom(text) : undefined;
  return { kind, message: message || 'the agent CLI failed without output', ...(resetAt ? { resetAt } : {}) };
}

export function withoutOutput(failure: ProviderFailure, message: string): ProviderFailure {
  return { kind: failure.kind, message, ...(failure.resetAt ? { resetAt: failure.resetAt } : {}) };
}

export function commandFailure(cli: string, result: CommandResult, timeoutMs: number): ProviderFailure {
  if (result.timedOut) {
    return { kind: 'timeout', message: `${cli} did not finish within ${Math.round(timeoutMs / 1000)}s` };
  }
  const failure = classifyFailure(`${result.stderr}\n${result.stdout}`);
  return withoutOutput(failure, `${cli} exited ${result.exitCode} (${failure.kind})`);
}

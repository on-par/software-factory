import { chmodSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import { createTempDirs } from '../support/temp-dirs.js';
import { claudeArgv, ClaudeCliHarness, parseClaudeResult } from './claude-cli.js';
import { CodexCliHarness } from './codex-cli.js';
import { classifyFailure, resetAtFrom } from './provider-failure.js';
import { STUB_CHANGE_FILE, StubHarness } from './stub.js';
import { HarnessError, type HarnessRequest } from './types.js';

const temps = createTempDirs();
afterEach(() => temps.cleanup());

function fakeBin(dir: string, name: string, body: string): NodeJS.ProcessEnv {
  const bin = join(dir, name);
  writeFileSync(bin, `#!/bin/sh\n${body}\n`);
  chmodSync(bin, 0o755);
  return { PATH: `${dir}:${process.env.PATH ?? ''}` };
}

function request(worktree: string, patch: Partial<HarnessRequest> = {}): HarnessRequest {
  return {
    model: 'claude-opus-5-5',
    prompt: 'do the thing',
    worktree,
    timeoutMs: 20_000,
    role: 'step',
    step: 'build',
    specPath: '.factory/run/r/spec.md',
    ...patch,
  };
}

const RESULT =
  '{"type":"result","subtype":"success","is_error":false,"result":"done","total_cost_usd":0.5,"usage":{"input_tokens":3,"cache_read_input_tokens":2,"output_tokens":4}}';

describe('ClaudeCliHarness against a fake claude CLI', () => {
  it('passes sub-agents inline with --agents and drops --safe-mode, which would make the CLI ignore them', async () => {
    const dir = await temps.make('agent-factory-claude-');
    const argsLog = join(dir, 'args.log');
    const stdinLog = join(dir, 'stdin.log');
    const env = fakeBin(dir, 'claude', `printf '%s\\n' "$@" > '${argsLog}'\ncat > '${stdinLog}'\necho '${RESULT}'`);
    const result = await new ClaudeCliHarness().run(
      request(dir, {
        env,
        effort: 'high',
        subagents: [
          { name: 'test-writer', description: 'writes tests', prompt: 'write tests', model: 'claude-sonnet-5-5' },
          { name: 'reader', description: 'reads code', prompt: 'read' },
        ],
      }),
    );
    expect(result).toEqual({ output: 'done', usage: { inputTokens: 5, outputTokens: 4, costUsd: 0.5 } });
    const args = readFileSync(argsLog, 'utf8').trim().split('\n');
    expect(args).toContain('--strict-mcp-config');
    expect(args).not.toContain('--safe-mode');
    expect(args.slice(args.indexOf('--effort'), args.indexOf('--effort') + 2)).toEqual(['--effort', 'high']);
    expect(JSON.parse(args[args.indexOf('--agents') + 1])).toEqual({
      'test-writer': { description: 'writes tests', prompt: 'write tests', model: 'claude-sonnet-5-5' },
      reader: { description: 'reads code', prompt: 'read' },
    });
    expect(readFileSync(stdinLog, 'utf8')).toBe('do the thing');
  });

  it('keeps --safe-mode for a step without sub-agents', () => {
    const args = claudeArgv(request('/w'));
    expect(args).toContain('--safe-mode');
    expect(args).not.toContain('--agents');
    expect(args.slice(0, 4)).toEqual(['claude', '-p', '--model', 'claude-opus-5-5']);
  });

  it('maps a usage-limit failure to a rate-limit step failure with its reset time', async () => {
    const dir = await temps.make('agent-factory-claude-');
    const env = fakeBin(dir, 'claude', `cat > /dev/null\necho 'Claude AI usage limit reached|1767225600' >&2\nexit 1`);
    const error = await new ClaudeCliHarness().run(request(dir, { env })).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(HarnessError);
    expect((error as HarnessError).failure).toMatchObject({ kind: 'rate-limit', resetAt: '2026-01-01T00:00:00.000Z' });
  });

  it('maps an error envelope and a missing envelope to failures', () => {
    const errorEnvelope =
      '{"type":"result","subtype":"error_during_execution","is_error":true,"result":"Not logged in"}';
    expect(() => parseClaudeResult(errorEnvelope)).toThrow(/Not logged in/);
    try {
      parseClaudeResult(errorEnvelope);
    } catch (e) {
      expect((e as HarnessError).failure.kind).toBe('auth');
    }
    expect(() => parseClaudeResult('garbage')).toThrow(/no result envelope/);
    expect(parseClaudeResult('{"type":"result","result":"ok"}')).toEqual({ output: 'ok' });
  });

  it('reports a timeout as a timeout failure', async () => {
    const dir = await temps.make('agent-factory-claude-');
    const env = fakeBin(dir, 'claude', 'sleep 5');
    const error = (await new ClaudeCliHarness()
      .run(request(dir, { env, timeoutMs: 200 }))
      .catch((e: unknown) => e)) as HarnessError;
    expect(error.failure.kind).toBe('timeout');
  });
});

describe('CodexCliHarness against a fake codex CLI', () => {
  it('runs codex exec with the model, effort and sandbox and returns the last message file', async () => {
    const dir = await temps.make('agent-factory-codex-');
    const argsLog = join(dir, 'args.log');
    const body = `printf '%s\\n' "$@" > '${argsLog}'\nout=''\nprev=''\nfor a in "$@"; do [ "$prev" = "-o" ] && out="$a"; prev="$a"; done\ncat > /dev/null\necho 'final answer' > "$out"`;
    const env = fakeBin(dir, 'codex', body);
    const result = await new CodexCliHarness().run(
      request(dir, { env, model: 'gpt-x', effort: 'low', role: 'review' }),
    );
    expect(result.output.trim()).toBe('final answer');
    const args = readFileSync(argsLog, 'utf8').trim().split('\n');
    expect(args.slice(0, 4)).toEqual(['exec', '--model', 'gpt-x', '-c']);
    expect(args).toContain('model_reasoning_effort=low');
    expect(args[args.indexOf('--sandbox') + 1]).toBe('read-only');
  });

  it('maps a failing codex run to a step failure', async () => {
    const dir = await temps.make('agent-factory-codex-');
    const env = fakeBin(dir, 'codex', 'cat > /dev/null\necho "401 Unauthorized" >&2\nexit 2');
    const error = (await new CodexCliHarness().run(request(dir, { env })).catch((e: unknown) => e)) as HarnessError;
    expect(error.failure).toMatchObject({ kind: 'auth' });
    expect(error.failure.message).toMatch(/codex exited 2/);
  });
});

describe('StubHarness', () => {
  it('writes the spec first, then records a change per build round, and always passes review', async () => {
    const dir = await temps.make('agent-factory-stub-');
    const stub = new StubHarness();
    await stub.run(request(dir, { step: 'plan' }));
    expect(existsSync(join(dir, '.factory/run/r/spec.md'))).toBe(true);
    expect(existsSync(join(dir, STUB_CHANGE_FILE))).toBe(false);
    await stub.run(request(dir));
    expect(readFileSync(join(dir, STUB_CHANGE_FILE), 'utf8')).toBe('- build\n');
    const review = await stub.run(request(dir, { role: 'review' }));
    expect(review.output).toMatch(/VERDICT: PASS$/);
    expect(review.usage?.costUsd).toBe(0);
  });
});

describe('provider failure classification', () => {
  it('names the failure kind and finds reset times', () => {
    expect(classifyFailure('429 Too Many Requests').kind).toBe('rate-limit');
    expect(classifyFailure('API Error: 529 overloaded').kind).toBe('unavailable');
    expect(classifyFailure('prompt is too long').kind).toBe('context');
    expect(classifyFailure('').message).toMatch(/without output/);
    expect(classifyFailure('x'.repeat(500)).message).toHaveLength(403);
    expect(resetAtFrom('limit resets at 2026-12-02T05:00:00Z')).toBe('2026-12-02T05:00:00.000Z');
    expect(resetAtFrom('no time here')).toBeUndefined();
  });
});

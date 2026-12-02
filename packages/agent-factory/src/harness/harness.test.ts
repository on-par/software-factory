import { chmodSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { afterEach, describe, expect, it, vi } from 'vitest';

import { createTempDirs } from '../support/temp-dirs.js';
import { FAKE_OAUTH_TOKEN } from '../test-support/fake-agent.js';
import {
  claudeArgv,
  ClaudeCliHarness,
  MIN_SUBAGENT_CLI_VERSION,
  NO_SAFE_MODE_NOTICE,
  parseClaudeResult,
  READ_ONLY_TOOLS,
  SUBAGENT_SETTINGS,
  versionAtLeast,
} from './claude-cli.js';
import { CodexCliHarness } from './codex-cli.js';
import { classifyFailure, resetAtFrom } from './provider-failure.js';
import { STUB_CHANGE_FILE, StubHarness } from './stub.js';
import { HarnessError, type HarnessRequest } from './types.js';

const temps = createTempDirs();
afterEach(async () => {
  vi.unstubAllEnvs();
  await temps.cleanup();
});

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
  it('runs a sub-agent step with an empty config dir, no setting sources, hooks off and a scrubbed environment', async () => {
    const dir = await temps.make('agent-factory-claude-');
    const argsLog = join(dir, 'args.log');
    const stdinLog = join(dir, 'stdin.log');
    const envLog = join(dir, 'env.log');
    vi.stubEnv('GH_TOKEN', 'gh-secret');
    vi.stubEnv('GITHUB_TOKEN', 'github-secret');
    vi.stubEnv('FACTORY_WORKFLOW_TOKEN', 'wf-secret');
    vi.stubEnv('FACTORY_WORKFLOW_URL', 'https://example.test/w.yaml');
    const script = [
      `printf '%s\\n' "$@" > '${argsLog}'`,
      `cat > '${stdinLog}'`,
      `{ echo "dir=$CLAUDE_CONFIG_DIR"; echo "entries=$(ls -A "$CLAUDE_CONFIG_DIR" | wc -l | tr -d ' ')"; env | grep -E '^(GH_TOKEN|GITHUB_TOKEN|FACTORY_WORKFLOW_[A-Z]+)=' ; } > '${envLog}'`,
      `echo '${RESULT}'`,
    ].join('\n');
    const env = { ...fakeBin(dir, 'claude', script), FACTORY_WORKFLOW_JSON: '{}' };
    const result = await new ClaudeCliHarness().run(
      request(dir, {
        env,
        effort: 'high',
        subagents: [
          { name: 'test-writer', description: 'writes tests', prompt: 'write tests', model: 'claude-sonnet-5-5' },
          { name: 'reader', description: 'reads code', prompt: 'read', readOnly: true },
          { name: 'runner', description: 'runs tests', prompt: 'run', tools: ['Bash', 'Read'] },
        ],
      }),
    );
    expect(result).toEqual({ output: 'done', usage: { inputTokens: 5, outputTokens: 4, costUsd: 0.5 } });
    const args = readFileSync(argsLog, 'utf8').split('\n').slice(0, -1);
    expect(args).toEqual([
      '-p',
      '--model',
      'claude-opus-5-5',
      '--effort',
      'high',
      '--output-format',
      'json',
      '--strict-mcp-config',
      '--setting-sources',
      '',
      '--settings',
      SUBAGENT_SETTINGS,
      '--agents',
      args[13],
      '--permission-mode',
      'bypassPermissions',
    ]);
    expect(JSON.parse(SUBAGENT_SETTINGS)).toEqual({ disableAllHooks: true });
    expect(JSON.parse(args[13])).toEqual({
      'test-writer': { description: 'writes tests', prompt: 'write tests', model: 'claude-sonnet-5-5' },
      reader: { description: 'reads code', prompt: 'read', tools: [...READ_ONLY_TOOLS] },
      runner: { description: 'runs tests', prompt: 'run', tools: ['Bash', 'Read'] },
    });
    expect(readFileSync(stdinLog, 'utf8')).toBe('do the thing');
    const seen = readFileSync(envLog, 'utf8').trim().split('\n');
    const configDir = seen[0].slice('dir='.length);
    expect(configDir).toMatch(/agent-factory-claude-config-/);
    expect(seen.slice(1)).toEqual(['entries=0']);
    expect(existsSync(configDir)).toBe(false);
  });

  it('checks the CLI version before a sub-agent step and warns that it runs without safe mode', async () => {
    vi.stubEnv('CLAUDE_CODE_OAUTH_TOKEN', FAKE_OAUTH_TOKEN);
    const subagents = [{ name: 'reader', description: 'reads', prompt: 'read' }];
    const fresh = await temps.make('agent-factory-claude-');
    const ok = new ClaudeCliHarness();
    const notices = await ok.preflight(
      request(fresh, { subagents, env: fakeBin(fresh, 'claude', `echo '${MIN_SUBAGENT_CLI_VERSION} (Claude Code)'`) }),
    );
    expect(notices).toEqual([NO_SAFE_MODE_NOTICE]);
    expect(await ok.preflight(request(fresh))).toEqual([]);

    const old = await temps.make('agent-factory-claude-');
    const tooOld = (await new ClaudeCliHarness()
      .preflight(request(old, { subagents, env: fakeBin(old, 'claude', "echo '2.1.326 (Claude Code)'") }))
      .catch((e: unknown) => e)) as HarnessError;
    expect(tooOld.failure).toEqual({
      kind: 'cli-version',
      message: `claude 2.1.326 is older than ${MIN_SUBAGENT_CLI_VERSION}, which a step with sub-agents needs; upgrade the agent CLI`,
    });
    const broken = await temps.make('agent-factory-claude-');
    const unreadable = (await new ClaudeCliHarness()
      .preflight(request(broken, { subagents, env: fakeBin(broken, 'claude', 'echo nope; exit 3') }))
      .catch((e: unknown) => e)) as HarnessError;
    expect(unreadable.failure.kind).toBe('cli-version');
    expect(unreadable.failure.message).toMatch(/could not read the claude version \(exit 3\)/);
  });

  it('compares dotted versions numerically', () => {
    expect(versionAtLeast('2.1.327', '2.1.327')).toBe(true);
    expect(versionAtLeast('2.1.1000', '2.1.327')).toBe(true);
    expect(versionAtLeast('2.2.0', '2.1.327')).toBe(true);
    expect(versionAtLeast('2.1.99', '2.1.327')).toBe(false);
    expect(versionAtLeast('1.9.999', '2.1.327')).toBe(false);
    expect(versionAtLeast('garbage', '2.1.327')).toBe(false);
  });

  it('keeps --safe-mode for a step without sub-agents', () => {
    const args = claudeArgv(request('/w'));
    expect(args).toContain('--safe-mode');
    expect(args).not.toContain('--agents');
    expect(args.slice(0, 4)).toEqual(['claude', '-p', '--model', 'claude-opus-5-5']);
  });

  it('maps a usage-limit failure to a rate-limit step failure with its reset time', async () => {
    const dir = await temps.make('agent-factory-claude-');
    const env = fakeBin(
      dir,
      'claude',
      `cat > /dev/null\necho 'Claude AI usage limit reached|1767225600 for private-detail' >&2\nexit 1`,
    );
    const error = await new ClaudeCliHarness().run(request(dir, { env })).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(HarnessError);
    expect((error as HarnessError).failure).toEqual({
      kind: 'rate-limit',
      message: 'claude exited 1 (rate-limit)',
      resetAt: '2026-01-01T00:00:00.000Z',
    });
  });

  it('maps an error envelope and a missing envelope to failures without copying the CLI output', () => {
    const failureOf = (stdout: string): HarnessError => {
      try {
        parseClaudeResult(stdout);
      } catch (e) {
        return e as HarnessError;
      }
      throw new Error('expected a failure');
    };
    const errorEnvelope =
      '{"type":"result","subtype":"error_during_execution","is_error":true,"result":"Not logged in, key private-detail"}';
    expect(failureOf(errorEnvelope).failure).toEqual({
      kind: 'auth',
      message: 'claude reported error_during_execution (auth)',
    });
    expect(failureOf('{"type":"result","subtype":"$(x)","is_error":true,"result":"x"}').failure.message).toBe(
      'claude reported error (error)',
    );
    expect(failureOf('garbage private-detail').failure).toEqual({
      kind: 'error',
      message: 'claude printed no result envelope (error)',
    });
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

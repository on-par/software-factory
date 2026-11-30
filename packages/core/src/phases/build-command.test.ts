import { workKeyFromIssue } from '../work/work-key.js';
import { execFileSync } from 'node:child_process';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import type { ModelsConfig, RoutesConfig } from '../config/index.js';
import { createTempDirs } from '../harness/temp-dir.js';
import { CliModelExecutor, ModelRouter } from '../router/index.js';
import { StubModelExecutor } from '../router/stub.js';
import type { SandboxPolicy } from '../sandbox/index.js';
import { stubModel, stubModelsConfig } from '../test-support/index.js';
import { buildPhase } from './build.js';

const models: ModelsConfig = {
  ...stubModelsConfig({ 'my-model': stubModel({ tier: 'worker', harness: 'my-agent' }) }, { worker: ['my-model'] }),
  harnesses: {
    'my-agent': { command: 'my-agent {model}', prompt: 'stdin', output: 'stdout', agentic: true, usage: 'none' },
  },
};

const routes: RoutesConfig = {
  version: 1,
  routes: {
    build_claude: { tier: 'worker', description: 'stub', requires: 'claude' },
    build_codex: { tier: 'worker', description: 'stub', requires: 'codex' },
    build_command: { tier: 'worker', description: 'stub', requires: 'command' },
  },
};

const tempDirs = createTempDirs();
afterEach(() => tempDirs.cleanup());

async function run(
  router: ModelRouter,
  issue: number,
  opts: { worktree?: string; model?: string; sandbox?: SandboxPolicy; logs?: string[] } = {},
) {
  const worktree = opts.worktree ?? (await tempDirs.make('build-phase-test-'));
  return buildPhase({
    issue: workKeyFromIssue(issue),
    repo: 'on-par/software-factory',
    worktree,
    specPath: join(worktree, `issue-${issue}.md`),
    branch: `ship-it/${issue}-command`,
    route: 'command',
    router,
    constitution: null,
    log: (type) => {
      opts.logs?.push(type);
    },
    modelOverride: opts.model ?? 'my-model',
    sandbox: opts.sandbox,
  });
}

async function gitWorktree() {
  const worktree = await tempDirs.make('build-phase-git-');
  const git = (...args: string[]) => execFileSync('git', args, { cwd: worktree, encoding: 'utf8' }).trim();
  git('init', '-q');
  git('config', 'user.name', 'Test');
  git('config', 'user.email', 'test@example.com');
  git('config', 'commit.gpgsign', 'false');
  await writeFile(join(worktree, 'README.md'), 'hi\n');
  git('add', '.');
  git('commit', '-q', '-m', 'init');
  const calls: string[] = [];
  const committingExec = (stdout: string) => async (cmd: string, opts: { cwd?: string }) => {
    calls.push(cmd);
    const cwd = opts.cwd ?? worktree;
    await writeFile(join(cwd, 'feature.txt'), 'feature\n');
    execFileSync('git', ['add', '.'], { cwd });
    execFileSync('git', ['commit', '-q', '-m', 'feat: add feature'], { cwd });
    return { stdout, stderr: '' };
  };
  return { worktree, git, calls, committingExec };
}

describe('buildPhase command route (#2872)', () => {
  it('route command runs build_command with the commit-only prompt and the pinned model', async () => {
    const stub = new StubModelExecutor({ scripts: { build_command: [{ output: 'command output' }] } });
    const logs: string[] = [];

    const result = await run(new ModelRouter(models, routes, false, stub), 2872, { logs });

    expect(result.ok).toBe(true);
    expect(stub.calls).toHaveLength(1);
    expect(stub.calls[0].task).toBe('build_command');
    expect(stub.calls[0].model).toBe('my-model');
    expect(stub.calls[0].prompt).toMatch(/^Implement issue #/);
    expect(logs).not.toContain('model_override_ignored');
  });

  it('a Pi build pin runs PiHarness on the command route and leaves a local commit (#2909)', async () => {
    const { worktree, git, calls, committingExec } = await gitWorktree();
    const piModels: ModelsConfig = {
      ...models,
      models: {
        'pi-model': stubModel({
          tier: 'worker',
          harness: 'pi',
          providerModel: 'openrouter/deepseek/deepseek-v4-flash',
        }),
      },
      tiers: { worker: ['pi-model'] },
      harnesses: undefined,
    };
    const exec = committingExec(
      '{"type":"message_end","message":{"role":"assistant","content":[{"type":"text","text":"done"}],"stopReason":"stop"}}\n{"type":"agent_settled","aborted":false}\n',
    );

    const result = await run(new ModelRouter(piModels, routes, false, new CliModelExecutor(exec)), 2909, {
      worktree,
      model: 'pi-model',
    });

    expect(result).toMatchObject({ ok: true, route: 'command', model: 'pi-model' });
    expect(calls[0]?.startsWith('pi -p --mode json')).toBe(true);
    expect(git('rev-list', '--count', 'HEAD')).toBe('2');
  });

  it('a declared agentic harness build pin runs the sandboxed declared command and leaves a local commit (#3064)', async () => {
    const { worktree, git, calls, committingExec } = await gitWorktree();
    const sandbox: SandboxPolicy = {
      runtime: 'sandbox-exec',
      worktree,
      writablePaths: [worktree],
      writableFilePrefixes: [],
      allowHosts: [],
      cpuMs: 300_000,
      memMb: 4096,
    };

    const result = await run(
      new ModelRouter(models, routes, false, new CliModelExecutor(committingExec('done'))),
      3064,
      {
        worktree,
        sandbox,
      },
    );

    expect(result).toMatchObject({ ok: true, route: 'command', model: 'my-model' });
    expect(calls).toHaveLength(1);
    expect(calls[0].startsWith('sandbox-exec -p ')).toBe(true);
    expect(calls[0]).toContain('my-agent');
    for (const packaged of ['claude -p', 'codex exec', 'opencode run', 'pi -p']) {
      expect(calls[0]).not.toContain(packaged);
    }
    expect(git('rev-list', '--count', 'HEAD')).toBe('2');
    expect(git('log', '-1', '--format=%s')).toBe('feat: add feature');
    expect(git('status', '--porcelain')).toBe('');
  });

  it('rethrows a usage_cap failure with no claude/codex cross-harness failover', async () => {
    const stub = new StubModelExecutor({ scripts: { build_command: [{ fail: 'usage_cap' }] } });

    await expect(run(new ModelRouter(models, routes, false, stub), 2873)).rejects.toThrow();
    expect(stub.calls.every((c) => c.task === 'build_command')).toBe(true);
  });
});

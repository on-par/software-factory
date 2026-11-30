import { workKeyFromIssue } from '../work/work-key.js';
import { execFileSync } from 'node:child_process';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import { createTempDirs } from '@on-par/factory-core/testing';
import type { ModelsConfig, RoutesConfig } from '../config/index.js';
import { CliModelExecutor, ModelRouter } from '../router/index.js';
import { StubModelExecutor } from '../router/stub.js';
import type { SandboxPolicy } from '../sandbox/index.js';
import type { CheckSummary } from '../types/index.js';
import { checkPhase, reworkWorker } from './check.js';
import { runnableBuildRoutes } from './plan-routes.js';
import { afterEach, describe, expect, it } from 'vitest';

const failover: ModelsConfig['failover'] = {
  triggers: ['rate_limit', 'unavailable', 'auth'],
  maxRetries: 2,
  cooldownMs: 0,
};
type Model = ModelsConfig['models'][string];
const model = (tier: string, provider: Model['provider'], extra: Partial<Model>): Model => ({
  provider,
  tier,
  costPerMtokInput: 0,
  costPerMtokOutput: 0,
  contextWindow: 1000,
  capabilities: [],
  envKey: null,
  ...extra,
});

const commandModels: ModelsConfig = {
  version: 1,
  models: { 'my-model': model('worker', 'custom', { harness: 'my-agent' }) },
  tiers: { worker: ['my-model'] },
  failover,
  routingRules: {},
  harnesses: {
    'my-agent': { command: 'my-agent {model}', prompt: 'stdin', output: 'stdout', agentic: true, usage: 'none' },
  },
};

const commandRoutes: RoutesConfig = {
  version: 1,
  routes: {
    build_claude: { tier: 'worker', description: 'stub', requires: 'claude' },
    build_codex: { tier: 'worker', description: 'stub', requires: 'codex' },
    build_command: { tier: 'worker', description: 'stub', requires: 'command' },
  },
};

const codexModels: ModelsConfig = {
  version: 1,
  models: {
    'codex-worker': model('boss', 'openai', { capabilities: ['codex'], codex: true }),
    'claude-worker': model('boss', 'anthropic', { capabilities: ['claude'] }),
  },
  tiers: { boss: ['codex-worker', 'claude-worker'] },
  failover,
  routingRules: {},
};

const codexRoutes: RoutesConfig = {
  version: 1,
  routes: {
    build_codex: { tier: 'boss', description: 'codex', requires: 'codex' },
    build_claude: { tier: 'boss', description: 'claude', requires: 'claude' },
  },
};

const tempDirs = createTempDirs();
afterEach(() => tempDirs.cleanup());

const stubOf = (...routes: string[]) =>
  new StubModelExecutor({ scripts: Object.fromEntries(routes.map((r) => [r, [{ output: 'rework complete' }]])) });

async function makeFailingWorktree(): Promise<{ worktree: string; specPath: string }> {
  const worktree = await tempDirs.make('check-command-rework-');
  await writeFile(join(worktree, 'package.json'), JSON.stringify({ scripts: { test: 'exit 1' } }));
  const specPath = join(worktree, 'issue-2873.md');
  await writeFile(specPath, '# Spec: failing checks\n');
  return { worktree, specPath };
}

async function runCheck(router: ModelRouter, reworkModel?: string) {
  const logs: Array<[string, string]> = [];
  await checkPhase({
    issue: workKeyFromIssue(2873),
    ...(await makeFailingWorktree()),
    router,
    constitution: null,
    log: (type, msg) => logs.push([type, msg]),
    maxReworkRounds: 1,
    reworkRoute: 'command',
    reworkModel,
  });
  return logs;
}

describe('checkPhase auto rework on the command route (#2873)', () => {
  it('keeps rework on the command route with the pinned declared-harness model', { timeout: 120_000 }, async () => {
    const stub = stubOf('build_command');
    const logs = await runCheck(new ModelRouter(commandModels, commandRoutes, false, stub), 'my-model');
    expect(stub.calls[0]).toMatchObject({ task: 'build_command', model: 'my-model' });
    expect(logs.some(([, msg]) => msg.includes('rework route command has no runnable model'))).toBe(false);
  });

  it('reroutes an unrunnable command rework route and logs why', { timeout: 120_000 }, async () => {
    const stub = stubOf('build_codex', 'build_claude');
    const router = new ModelRouter(codexModels, codexRoutes, false, stub);
    const logs = await runCheck(router);
    const override = logs.find(([type]) => type === 'model-override');
    expect(override?.[1]).toContain('rework route command has no runnable model on this machine, rerouting to');
    expect(stub.calls[0].task).toBe(`build_${runnableBuildRoutes(router)[0]}`);
  });
});

const failingSummary: CheckSummary = {
  failures: 1,
  passes: 0,
  skips: 0,
  total: 1,
  results: [{ checker: 'tests', result: 'FAIL', details: 'exit 1' }],
};

describe('reworkWorker on a declared agentic harness (#3066)', () => {
  it('runs the sandboxed declared harness command and adds a local commit', async () => {
    const worktree = await tempDirs.make('check-rework-declared-');
    const git = (...args: string[]) => execFileSync('git', args, { cwd: worktree, encoding: 'utf8' }).trim();
    git('init', '-q');
    git('config', 'user.name', 'Test');
    git('config', 'user.email', 'test@example.com');
    git('config', 'commit.gpgsign', 'false');
    await writeFile(join(worktree, 'README.md'), 'hi\n');
    git('add', '.');
    git('commit', '-q', '-m', 'init');

    const policy: SandboxPolicy = {
      runtime: 'sandbox-exec',
      worktree,
      writablePaths: [worktree],
      writableFilePrefixes: [],
      allowHosts: [],
      cpuMs: 300_000,
      memMb: 4096,
    };
    const calls: string[] = [];
    const stubExec = async (cmd: string, opts: { cwd?: string }) => {
      calls.push(cmd);
      const cwd = opts.cwd ?? worktree;
      await writeFile(join(cwd, 'fix.txt'), 'fix\n');
      execFileSync('git', ['add', '.'], { cwd });
      execFileSync('git', ['commit', '-q', '-m', 'fix: repair failing check'], { cwd });
      return { stdout: 'done', stderr: '' };
    };
    const logs: Array<[string, string]> = [];

    const result = await reworkWorker({
      issue: workKeyFromIssue(3066),
      worktree,
      specPath: join(worktree, 'issue-3066.md'),
      summary: failingSummary,
      constitution: null,
      router: new ModelRouter(commandModels, commandRoutes, false, new CliModelExecutor(stubExec)),
      log: (type, msg) => logs.push([type, msg]),
      sandbox: policy,
      reworkRoute: 'command',
      reworkModel: 'my-model',
    });

    expect(result.modelCompleted).toBe(true);
    expect(calls).toHaveLength(1);
    expect(calls[0].startsWith('sandbox-exec -p ')).toBe(true);
    expect(calls[0]).toContain('my-agent');
    for (const packaged of ['claude -p', 'codex exec', 'opencode run', 'pi -p']) {
      expect(calls[0]).not.toContain(packaged);
    }
    expect(git('rev-list', '--count', 'HEAD')).toBe('2');
    expect(git('log', '-1', '--format=%s')).toBe('fix: repair failing check');
    expect(git('status', '--porcelain')).toBe('');
    expect(logs.some(([type]) => type === 'model-override')).toBe(false);
  });

  it('packaged route rework keeps the claude route and built model', async () => {
    const stub = stubOf('build_claude');
    const logs: Array<[string, string]> = [];
    await reworkWorker({
      issue: workKeyFromIssue(3066),
      ...(await makeFailingWorktree()),
      summary: failingSummary,
      constitution: null,
      router: new ModelRouter(codexModels, codexRoutes, false, stub),
      log: (type, msg) => logs.push([type, msg]),
      reworkRoute: 'claude',
      reworkModel: 'claude-worker',
    });
    expect(stub.calls[0]).toMatchObject({ task: 'build_claude', model: 'claude-worker' });
    expect(logs.some(([type]) => type === 'model-override')).toBe(false);
  });
});

import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import type { Octokit } from '@octokit/rest';
import { afterAll, describe, expect, it, vi } from 'vitest';

import { testsChecker } from '../checkers/index.js';
import type { ModelsConfig, RoutesConfig } from '../config/index.js';
import { VERIFY_SANDBOX_ENV_MARKER } from '../environment/sandbox-env.js';
import { createTempDirs } from '../harness/temp-dir.js';
import { buildPhase as realBuildPhase } from '../phases/build.js';
import { checkPhase as realCheckPhase } from '../phases/check.js';
import { ProviderBreaker } from '../router/breaker.js';
import { ModelRouter } from '../router/index.js';
import { StubModelExecutor } from '../router/stub.js';
import type { CheckSummary } from '../types/index.js';
import type { CommandResult } from '../utils/command-runner.js';
import type { Workspace } from './ports.js';
import { recordArgs } from '../test-support/recorders.js';
import { runIssue, type RunPorts } from './run-issue.js';
import { BUILD_OK, MODELS, PLAN_OK, ROUTES, runPolicy, runRequest } from './run-test-helpers.js';

const tempDirs = createTempDirs();
afterAll(() => tempDirs.cleanup());

const BUILD_MODELS: ModelsConfig = {
  ...MODELS,
  models: {
    'stub-worker': {
      provider: 'custom',
      tier: 'worker',
      costPerMtokInput: 0,
      costPerMtokOutput: 0,
      contextWindow: 1000,
      capabilities: [],
      envKey: null,
    },
  },
  tiers: { worker: ['stub-worker'] },
};
const BUILD_ROUTES: RoutesConfig = { version: 1, routes: { build_claude: { tier: 'worker', description: 'stub' } } };

const request = runRequest({ localOnly: true });
const policy = runPolicy();

async function worktreeWithVerify(): Promise<string> {
  const dir = tempDirs.makeSync('sandbox-env-park-');
  await mkdir(join(dir, 'scripts'), { recursive: true });
  await writeFile(join(dir, 'scripts', 'verify.sh'), '#!/usr/bin/env bash\n');
  return dir;
}

function basePorts(events: [string, string][], worktree: string): Omit<RunPorts, 'buildPhase' | 'checkPhase'> {
  return {
    router: new ModelRouter(MODELS, ROUTES),
    octokit: {} as Octokit,
    workspace: { path: worktree, dispose: async () => {} } as Workspace,
    events: () => (k, m) => events.push([k, m]),
    breaker: new ProviderBreaker(join(tempDirs.makeSync('sandbox-env-breaker-'), 'breaker.json')),
    resolveConstitution: () => null,
    planPhase: vi.fn().mockResolvedValue(PLAN_OK),
    shipPhase: vi.fn(),
  };
}

function testsResult(over: Partial<CommandResult>): (cmd: readonly string[]) => Promise<CommandResult> {
  return async (command) => ({
    command,
    stdout: '',
    stderr: '',
    exitCode: 1,
    killed: false,
    timedOut: false,
    ok: false,
    ...over,
  });
}

function checkPorts(events: [string, string][], worktree: string, verify: Partial<CommandResult>) {
  const runBaseline = recordArgs(async (..._a: unknown[]) => ({ baseSha: 'abc', checkers: [] }));
  const runCheckers = recordArgs(async (ctx: Parameters<typeof testsChecker>[0]): Promise<CheckSummary> => {
    const tests = await testsChecker({ ...ctx, runCommand: testsResult(verify) });
    return { failures: 1, passes: 0, skips: 0, total: 1, results: [tests] };
  });
  const checkPhase: RunPorts['checkPhase'] = (o) =>
    realCheckPhase({
      ...o,
      worktree,
      diffBase: 'abc',
      runCheckers: runCheckers.fn as never,
      runBaseline: runBaseline.fn,
      runEvidence: vi.fn().mockResolvedValue(undefined) as never,
    });
  const ports: RunPorts = {
    ...basePorts(events, worktree),
    buildPhase: vi.fn().mockResolvedValue(BUILD_OK),
    checkPhase,
  };
  return { ports, baselineCalls: runBaseline.calls, checkerCalls: runCheckers.calls };
}

describe('runIssue — sandbox environment park (#3332)', () => {
  it('a loopback EPERM from verify.sh parks sandbox-env on the first hit with no rework (#3283, 2026-10-19)', async () => {
    const worktree = await worktreeWithVerify();
    const events: [string, string][] = [];
    const { ports, baselineCalls, checkerCalls } = checkPorts(events, worktree, {
      exitCode: 78,
      stdout: `${VERIFY_SANDBOX_ENV_MARKER}\n`,
    });

    const outcome = await runIssue(request, policy, ports);

    expect(outcome).toMatchObject({ state: 'parked', reason: 'sandbox-env' });
    expect(baselineCalls).toEqual([]);
    expect(checkerCalls).toHaveLength(1);
    expect(events.some(([k]) => k === 'sandbox-env')).toBe(true);
  });

  it('a BUILD ENV-ERROR line parks sandbox-env with the line in the park message and never runs CHECK', async () => {
    const worktree = await worktreeWithVerify();
    const events: [string, string][] = [];
    const line = `ENV-ERROR: ${VERIFY_SANDBOX_ENV_MARKER}`;
    const stub = new StubModelExecutor({ scripts: { build_claude: [{ output: `tried\n${line}` }] } });
    const checkPhase = recordArgs(async (..._a: Parameters<NonNullable<RunPorts['checkPhase']>>): Promise<never> => {
      throw new Error('CHECK must not run');
    });
    const ports: RunPorts = {
      ...basePorts(events, worktree),
      buildPhase: (o) =>
        realBuildPhase({ ...o, router: new ModelRouter(BUILD_MODELS, BUILD_ROUTES, false, stub), route: 'claude' }),
      checkPhase: checkPhase.fn,
    };

    const outcome = await runIssue(request, policy, ports);
    expect(outcome).toMatchObject({ state: 'parked', reason: 'sandbox-env' });
    expect(checkPhase.calls).toEqual([]);
    expect(events.find(([k]) => k === 'sandbox-env')?.[1]).toContain(line);
  });

  it('a tests exit 1 without the marker still goes to rework as a tests FAIL', async () => {
    const worktree = await worktreeWithVerify();
    const events: [string, string][] = [];
    const { ports, baselineCalls } = checkPorts(events, worktree, { exitCode: 1, stdout: 'listen EPERM' });

    const outcome = await runIssue(request, policy, ports);

    expect(baselineCalls).toEqual([]);
    expect(outcome).not.toMatchObject({ reason: 'sandbox-env' });
  });
});

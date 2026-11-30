import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import { createTempDirs } from '@on-par/factory-core/testing';
import { afterAll, describe, expect, it, vi } from 'vitest';

import type { buildPhase as realBuildPhase } from '../phases/build.js';
import type { checkPhase as realCheckPhase } from '../phases/check.js';
import type { planPhase as realPlanPhase } from '../phases/plan.js';
import type { shipPhase as realShipPhase } from '../phases/ship.js';
import { ModelRouter } from '../router/index.js';
import type { CommandResult } from '../utils/command-runner.js';
import { installLaneDependencies } from './lane-install.js';
import type { Workspace } from './ports.js';
import {
  COMMAND_MODELS as MODELS,
  COMMAND_ROUTES as ROUTES,
  runPolicy,
  runRequest,
  stubPorts,
} from './run-issue-test-helpers.js';
import { runIssue } from './run-issue.js';

const dirs = createTempDirs();
afterAll(() => dirs.cleanup());

const request = runRequest();

const policy = runPolicy({ models: MODELS, routes: ROUTES });

function commandResult(over: Partial<CommandResult> = {}): CommandResult {
  return { command: [], stdout: '', stderr: '', exitCode: 0, killed: false, timedOut: false, ok: true, ...over };
}

async function harness(files: string[], installResult: CommandResult = commandResult()) {
  const wt = await dirs.make('lane-wt-');
  for (const f of files) {
    if (f === 'node_modules') await mkdir(join(wt, f));
    else await writeFile(join(wt, f), '');
  }
  const order: string[] = [];
  const installStub = vi.fn(async (_argv: readonly string[], _opts?: { cwd?: string }) => {
    order.push('install');
    return installResult;
  });
  const buildPhase = vi.fn<typeof realBuildPhase>(async () => {
    order.push('build');
    return { ok: false, model: 'm', route: 'claude', reason: 'no_diff' };
  });
  const planPhase = vi
    .fn<typeof realPlanPhase>()
    .mockResolvedValue({ ok: true, route: 'claude', specPath: '/tmp/wt/spec.md', model: 'm', designArtifact: null });
  const events: Array<[string, string]> = [];
  const ports = stubPorts({
    router: new ModelRouter(MODELS, ROUTES),
    workspace: { path: wt, dispose: async () => {} } as Workspace,
    events: () => (t: string, m: string) => {
      events.push([t, m]);
    },
    planPhase,
    buildPhase,
    checkPhase: vi.fn<typeof realCheckPhase>(),
    shipPhase: vi.fn<typeof realShipPhase>(),
    installLaneDependencies: (o: Parameters<typeof installLaneDependencies>[0]) =>
      installLaneDependencies({ ...o, runCommand: installStub }),
  });
  return { wt, order, installStub, buildPhase, events, ports };
}

describe('runIssue — lane dependency install (#3370)', () => {
  it('installs lane dependencies with the frozen lockfile install before the BUILD worker (T14)', async () => {
    const h = await harness(['package.json', 'package-lock.json']);
    await runIssue(request, policy, h.ports);
    expect(h.order[0]).toBe('install');
    expect(h.order.indexOf('install')).toBeLessThan(h.order.indexOf('build'));
    expect(h.installStub).toHaveBeenCalledTimes(1);
    expect(h.installStub.mock.calls[0][0]).toEqual(['npm', 'ci', '--no-audit', '--no-fund']);
    expect(h.installStub.mock.calls[0][1]?.cwd).toBe(h.wt);
  });

  it('runs the pnpm frozen install in the worktree before the BUILD worker when pnpm-lock.yaml is present', async () => {
    const h = await harness(['package.json', 'pnpm-lock.yaml']);
    await runIssue(request, policy, h.ports);
    expect(h.installStub.mock.calls[0][0]).toEqual(['pnpm', 'install', '--frozen-lockfile']);
    expect(h.installStub.mock.calls[0][1]?.cwd).toBe(h.wt);
    expect(h.order).toEqual(['install', 'build']);
  });

  it('skips the install and logs the reason when node_modules already exists', async () => {
    const h = await harness(['package.json', 'package-lock.json', 'node_modules']);
    await runIssue(request, policy, h.ports);
    expect(h.installStub).not.toHaveBeenCalled();
    expect(h.events.some(([t, m]) => t === 'lane_install' && m.includes('node_modules'))).toBe(true);
    expect(h.buildPhase).toHaveBeenCalled();
  });

  it('logs lane_install_failed with the command and still calls the BUILD worker when the install exits non-zero', async () => {
    const h = await harness(
      ['package.json', 'pnpm-lock.yaml'],
      commandResult({ ok: false, exitCode: 1, stderr: 'ERR_PNPM_OUTDATED_LOCKFILE' }),
    );
    await runIssue(request, policy, h.ports);
    const failed = h.events.find(([t]) => t === 'lane_install_failed');
    expect(failed?.[1]).toContain('pnpm install --frozen-lockfile');
    expect(failed?.[1]).toContain('ERR_PNPM_OUTDATED_LOCKFILE');
    expect(h.buildPhase).toHaveBeenCalledTimes(1);
  });

  it('does not abort the run when an injected install port rejects', async () => {
    const h = await harness([]);
    h.ports.installLaneDependencies = async () => {
      throw new Error('boom');
    };
    await runIssue(request, policy, h.ports);
    expect(h.events.some(([t, m]) => t === 'lane_install_failed' && m.includes('boom'))).toBe(true);
    expect(h.buildPhase).toHaveBeenCalledTimes(1);
  });
});

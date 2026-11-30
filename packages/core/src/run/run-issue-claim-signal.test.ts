import { rmSync } from 'node:fs';
import { join } from 'node:path';

import type { Octokit } from '@octokit/rest';
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';

import type { ShipResult, shipPhase as realShipPhase } from '../phases/ship.js';
import { createTempDirs } from '../harness/temp-dir.js';
import { BUILD_OK, phaseMocks, runPolicy, runRequest, stubPorts } from './run-issue-test-helpers.js';
import { runIssue, type RunPorts } from './run-issue.js';

const { phases, reset } = phaseMocks();
const { buildPhase, shipPhase } = phases;
const shipCalls: Parameters<typeof realShipPhase>[0][] = [];
const events: unknown[][] = [];
const log: ReturnType<RunPorts['events']> = (...args) => events.push(args);

const tempDirs = createTempDirs();
const tmp = tempDirs.makeSync('run-issue-no-pr-');
afterAll(() => tempDirs.cleanup());
const keepsFile = join(tmp, 'worktree-keeps.json');

const request = runRequest({ sizeGateMode: 'stack', worktreeKeepsPath: keepsFile });

const policy = runPolicy();

type Log = ReturnType<RunPorts['events']>;

function ports(log: Log, octokit: Octokit = {} as Octokit): RunPorts {
  return stubPorts({
    octokit,
    events: () => log,
    ...phases,
  });
}

beforeEach(() => {
  reset();
  rmSync(keepsFile, { force: true });
  shipCalls.length = events.length = 0;
  vi.mocked(shipPhase)
    .mockReset()
    .mockImplementation(async (opts) => (shipCalls.push(opts), { ok: true, prNumber: 42 } satisfies ShipResult));
});

describe('runIssue — claimSignal (#3146)', () => {
  it('an abort after BUILD stops at the SHIP boundary: shipPhase never runs, the error is rethrown, nothing parks', async () => {
    const controller = new AbortController();
    const lost = new Error('claim on #1 lost (released)');
    vi.mocked(buildPhase).mockImplementation(async () => {
      controller.abort(lost);
      return BUILD_OK;
    });
    await expect(runIssue(request, policy, { ...ports(log), claimSignal: controller.signal })).rejects.toBe(lost);
    expect(shipCalls).toEqual([]);
    expect(events.some(([type]) => type === 'parked' || type === 'escalate')).toBe(false);
  });

  it('a signal that never aborts leaves the run unchanged', async () => {
    const controller = new AbortController();
    const outcome = await runIssue(request, policy, { ...ports(log), claimSignal: controller.signal });
    expect(outcome).toMatchObject({ state: 'ready' });
    expect(shipCalls).toHaveLength(1);
    expect(shipCalls[0].run).toBeTypeOf('function');
  });

  it('an abort during the first shipPhase rethrows even when ship reports ok:false', async () => {
    const controller = new AbortController();
    const lost = new Error('lost');
    vi.mocked(shipPhase).mockImplementation(async () => {
      controller.abort(lost);
      return { ok: false, reason: 'push refused' } as ShipResult;
    });
    await expect(runIssue(request, policy, { ...ports(log), claimSignal: controller.signal })).rejects.toBe(lost);
  });

  it('without a claimSignal shipPhase gets no guarded runner', async () => {
    await runIssue(request, policy, ports(log));
    expect(shipCalls[0]).not.toHaveProperty('run');
  });
});

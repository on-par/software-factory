import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { eventTraitsFor } from '../events/kinds.js';
import { StubModelExecutor } from '../router/stub.js';
import { buildPhase as realBuild } from '../phases/build.js';
import type { ModelsConfig, RoutesConfig } from '../config/index.js';
import { createTempDirs } from '../harness/temp-dir.js';
import { ModelRouter } from '../router/index.js';
import type { Workspace } from './ports.js';
import type { reworkWorker as realReworkWorker } from '../phases/check.js';
import {
  CHECK_OK,
  EMPTY_MODELS as MODELS,
  phaseMocks,
  PLAN_OK,
  runPolicy,
  runRequest,
  stubPorts,
} from './run-issue-test-helpers.js';
import { runIssue, type RunPorts } from './run-issue.js';

const { phases, reset } = phaseMocks();
const { planPhase, checkPhase, shipPhase } = phases;
const reworkWorker = vi.fn<typeof realReworkWorker>();
const readWorktreeHead = vi.fn<(worktree: string) => Promise<string>>();
const readReworkDiff = vi.fn<(worktree: string, fromSha: string) => Promise<string>>();
const listPrChangedFiles = vi.fn<(...args: unknown[]) => Promise<string[]>>();
const listBaseFailingChecks =
  vi.fn<(...args: unknown[]) => Promise<{ baseRef: string; baseSha: string; failing: string[] }>>();

const request = runRequest();

const policy = runPolicy();

const tmp = createTempDirs();
afterAll(() => tmp.cleanup());

function ports(types: string[]): RunPorts {
  return stubPorts({
    events: () => (t) => types.push(t),
    ...phases,
    reworkWorker,
    readWorktreeHead,
    readReworkDiff,
    listPrChangedFiles: listPrChangedFiles as RunPorts['listPrChangedFiles'],
    listBaseFailingChecks: listBaseFailingChecks as RunPorts['listBaseFailingChecks'],
  });
}

beforeEach(() => {
  reset();
  shipPhase.mockReset();
  reworkWorker.mockReset().mockResolvedValue({ failovers: [], modelCompleted: true });
  readWorktreeHead.mockReset().mockResolvedValue('a'.repeat(40));
  readReworkDiff.mockReset().mockResolvedValue('');
  listPrChangedFiles.mockReset().mockResolvedValue(['packages/core/src/sandbox/egress-proxy.ts']);
  listBaseFailingChecks.mockReset().mockResolvedValue({ baseRef: 'main', baseSha: 'b'.repeat(40), failing: [] });
});

afterEach(() => {
  vi.unstubAllEnvs();
});

const terminals = (types: string[]): string[] => types.filter((t) => eventTraitsFor(t).isTerminal);

describe('runIssue logs exactly one terminal event (#3435)', () => {
  it('build escalation (real buildPhase) logs one escalate', async () => {
    const dir = tmp.makeSync('terminal-events-');
    try {
      const models: ModelsConfig = {
        ...MODELS,
        models: {
          w: {
            provider: 'custom',
            tier: 'worker',
            costPerMtokInput: 0,
            costPerMtokOutput: 0,
            contextWindow: 1000,
            capabilities: [],
            envKey: null,
          },
        },
        tiers: { worker: ['w'] },
      };
      const routes: RoutesConfig = { version: 1, routes: { build_claude: { tier: 'worker', description: 'stub' } } };
      const stub = new StubModelExecutor({ scripts: { build_claude: [{ output: 'ESCALATE: spec is ambiguous' }] } });
      const types: string[] = [];
      vi.mocked(planPhase).mockResolvedValue({ ...PLAN_OK, route: 'claude' });
      const p: RunPorts = {
        ...ports(types),
        router: new ModelRouter(models, routes, false, stub),
        workspace: { path: dir, dispose: async () => {} } as Workspace,
        buildPhase: realBuild,
      };
      const outcome = await runIssue(request, { ...policy, models, routes }, p);
      expect(outcome).toMatchObject({ state: 'escalated' });
      expect(terminals(types)).toEqual(['escalate']);
    } finally {
      await tmp.cleanup();
    }
  });

  it('a CHECK stuck run logs escalate with no earlier fail', async () => {
    vi.mocked(checkPhase).mockImplementation(async (opts) => {
      opts.log('fail', 'check stuck');
      return { ...CHECK_OK, passed: false, stuck: true, failureSignature: 's' };
    });
    const types: string[] = [];
    expect(await runIssue(request, policy, ports(types))).toMatchObject({ state: 'parked', reason: 'escalate' });
    expect(terminals(types)).toEqual(['escalate']);
  });

  it('a shipped run logs one ready', async () => {
    shipPhase.mockImplementation(async (opts) => {
      opts.log('ready', 'PR #9 ready');
      return { ok: true, prNumber: 9, ciOutcome: 'success' };
    });
    const types: string[] = [];
    expect(await runIssue(request, policy, ports(types))).toMatchObject({ state: 'ready' });
    expect(terminals(types)).toEqual(['ready']);
  });
});

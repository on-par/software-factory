import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { planPhase as realPlanPhase } from '../phases/plan.js';
import { shipCiCapWorkflow, workflowOverride } from '../test-support/workflow-override.js';
import type { IssueRunState } from '../types/index.js';
import {
  breakerDir,
  PLAN_OK,
  policy,
  ports,
  request,
  resetCiReworkMocks,
  shipPhase,
  tmp,
} from './ci-rework-test-helpers.js';
import { runIssue, type RunPorts } from './run-issue.js';

afterAll(() => tmp.cleanup());

const plans: Parameters<typeof realPlanPhase>[0][] = [];
const events: string[] = [];

function recordingPorts(): RunPorts {
  return {
    ...ports((type, message) => events.push(`${type}: ${message}`)),
    planPhase: async (opts) => {
      plans.push(opts);
      return PLAN_OK;
    },
  };
}

beforeEach(() => {
  plans.length = 0;
  events.length = 0;
  resetCiReworkMocks();
  shipPhase.mockResolvedValue({ ok: true, prNumber: 9, ciOutcome: 'success' });
});

afterEach(() => {
  vi.unstubAllEnvs();
});

describe('runIssue workflow source (#4390 follow-up)', () => {
  it('ignores a default.yaml planted in the ~/.config fallback and runs the bundled workflow', async () => {
    const home = join(breakerDir, 'home');
    const decoyDir = join(home, '.config', 'factory', 'workflows');
    mkdirSync(decoyDir, { recursive: true });
    writeFileSync(join(decoyDir, 'default.yaml'), 'id: decoy-from-real-home\nsteps: [unterminated\n');
    vi.stubEnv('HOME', home);
    expect(await runIssue(request, policy, recordingPorts())).toMatchObject({ state: 'ready' });
    expect(events.filter((e) => e.startsWith('workflow: '))).toEqual([
      expect.stringMatching(/^workflow: workflow bundled:default: /),
    ]);
  });

  it('the previous-attempt note shows the CI rework cap from default.yaml, not the env cap', async () => {
    vi.stubEnv('FACTORY_MAX_CI_REWORK_ROUNDS', '5');
    const capped = shipCiCapWorkflow(1);
    const workflowSource = workflowOverride(join(breakerDir, 'xdg'), capped);
    const previousAttempt: IssueRunState = {
      issue: 1,
      lane: 'bugfix',
      status: 'parked',
      branch: request.branch,
      worktree: '/tmp/wt',
      specPath: request.specPath,
      model: 'm',
      route: 'codex',
      attempts: 1,
      startedAt: '2026-01-01T00:00:00Z',
      updatedAt: '2026-01-01T00:00:00Z',
      prNumber: 9,
      ciReworkRounds: { '9': 1 },
    };
    await runIssue({ ...request, previousAttempt }, policy, { ...recordingPorts(), workflowSource });
    expect(plans[0]?.previousAttempt).toContain('CI rework rounds on PR #9: 1/1)');
  });
});

import { join } from 'node:path';

import type { Workflow } from '@on-par/agent-factory';
import { afterAll, describe, expect, it } from 'vitest';

import { ProviderBreaker } from '../router/breaker.js';
import { ModelRouter } from '../router/index.js';
import { createTempDirs } from '../harness/temp-dir.js';
import { editedDefaultWorkflow, workflowOverride } from '../test-support/workflow-override.js';
import { BUILD_OK, CHECK_OK, MODELS, PLAN_OK, policy, request, ROUTES } from './ci-rework-test-helpers.js';
import { runIssue, type RunPorts, type RunRequest } from './run-issue.js';
import { applyShipWorkflow, type ShipWorkflow, type ShipWorkflowSource } from './ship-workflow.js';

const temps = createTempDirs();
afterAll(() => temps.cleanup());

interface StubRun {
  phases: string[];
  checkRework?: number;
  watchCI?: boolean;
  events: string[];
}

function stubPorts(source: ShipWorkflowSource, run: StubRun): RunPorts {
  return {
    router: new ModelRouter(MODELS, ROUTES),
    octokit: {} as RunPorts['octokit'],
    workspace: { path: '/tmp/wt', dispose: async () => {} },
    events: () => (type, message) => {
      run.events.push(`${type}: ${message}`);
    },
    breaker: new ProviderBreaker(join(temps.makeSync('ship-workflow-breaker-'), 'breaker.json')),
    resolveConstitution: () => null,
    installLaneDependencies: async () => ({ status: 'skipped' as const, reason: 'stub' }),
    workflowSource: source,
    planPhase: async () => {
      run.phases.push('plan');
      return PLAN_OK;
    },
    buildPhase: async () => {
      run.phases.push('build');
      return BUILD_OK;
    },
    checkPhase: async (opts) => {
      run.phases.push('checks');
      run.checkRework = opts.maxReworkRounds;
      return CHECK_OK;
    },
    shipPhase: async (opts) => {
      run.phases.push('ship');
      run.watchCI = opts.watchCI;
      return { ok: true, prNumber: 42 };
    },
  };
}

async function stubRun(
  source: ShipWorkflowSource,
  req: RunRequest = request,
): Promise<StubRun & { prNumber?: number }> {
  const run: StubRun = { phases: [], events: [] };
  const outcome = await runIssue(req, policy, stubPorts(source, run));
  expect(outcome.state).toBe('ready');
  return { ...run, prNumber: outcome.state === 'ready' ? outcome.prNumber : undefined };
}

async function startFailure(
  source: ShipWorkflowSource,
): Promise<{ message: string; phases: string[]; events: string[] }> {
  const run: StubRun = { phases: [], events: [] };
  const failed = await runIssue(request, policy, stubPorts(source, run)).then(
    () => new Error('run did not fail'),
    (err: unknown) => err as Error,
  );
  return { message: failed.message, phases: run.phases, events: run.events };
}

const override = (text: string): ShipWorkflowSource => workflowOverride(temps.makeSync('ship-workflow-xdg-'), text);

const edited = (edit: (workflow: Workflow) => Workflow): ShipWorkflowSource => override(editedDefaultWorkflow(edit));

type WorkflowStep = Workflow['steps'][number];

interface StepPatch {
  onFail?: WorkflowStep['onFail'];
  gates?: WorkflowStep['gates'];
}

const withStep = (workflow: Workflow, id: string, patch: StepPatch): Workflow => ({
  ...workflow,
  steps: workflow.steps.map((s) => (s.id === id ? { ...s, ...patch } : s)),
});

describe('runIssue reads the default workflow (#4390)', () => {
  it('runs the bundled default.yaml steps in order, with its caps', async () => {
    const run = await stubRun({ env: { XDG_CONFIG_HOME: temps.makeSync('ship-workflow-no-user-') } });
    expect(run.phases).toEqual(['plan', 'build', 'checks', 'ship']);
    expect(run.checkRework).toBe(1);
    expect(run.watchCI).toBe(true);
    expect(run.events).toContainEqual(
      'workflow: workflow bundled:default: plan → build → checks (rework ≤ 1) → ship (CI watch on, CI rework ≤ 2)',
    );
  });

  it('caps CHECK rework at the checks step onFail.maxRounds of a changed default.yaml', async () => {
    const generous = { ...request, efficiency: { maxReworkRounds: 3, fastPath: false } };
    const two = edited((w) => withStep(w, 'checks', { onFail: { rework: 'build', maxRounds: 2 } }));
    const none = edited((w) => withStep(w, 'checks', { onFail: undefined }));
    expect((await stubRun(two, generous)).checkRework).toBe(2);
    expect((await stubRun(none, generous)).checkRework).toBe(0);
  });

  it('stops after CHECK without a PR when default.yaml has no ship step', async () => {
    const run = await stubRun(edited((w) => ({ ...w, steps: w.steps.filter((s) => s.id !== 'ship') })));
    expect(run.phases).toEqual(['plan', 'build', 'checks']);
    expect(run.prNumber).toBeUndefined();
    expect(run.events).toContainEqual(expect.stringContaining('(no ship step: SHIP skipped)'));
  });

  it('does not watch CI when the ship step declares no ci gate', async () => {
    const run = await stubRun(edited((w) => withStep(w, 'ship', { gates: undefined })));
    expect(run.watchCI).toBe(false);
  });

  it('fails at start, before PLAN, when default.yaml is missing', async () => {
    const empty = temps.makeSync('ship-workflow-missing-');
    const failed = await startFailure({ env: { XDG_CONFIG_HOME: empty }, bundledDir: empty });
    expect(failed.message).toBe(`could not load the default workflow from ${empty}: no workflow named default`);
    expect(failed.phases).toEqual([]);
    expect(failed.events).toEqual([
      `workflow: default workflow failed to load (ShipWorkflowError): could not load the default workflow from ${empty}: no workflow named default`,
    ]);
  });

  it('fails at start with the schema error when default.yaml is invalid', async () => {
    const failed = await startFailure(override(editedDefaultWorkflow((w) => w).replace(/\n\s+maxRounds: 3/, '')));
    expect(failed.message).toMatch(/^workflow .*default\.yaml is invalid:\n {2}- steps\.2\.onFail\.maxRounds: /);
    expect(failed.phases).toEqual([]);
    expect(failed.events).toEqual([
      expect.stringMatching(
        /^workflow: default workflow failed to load \(ShipWorkflowError\): workflow .*default\.yaml is invalid: - steps\.2\.onFail\.maxRounds: /,
      ),
    ]);
  });

  it('fails at start when default.yaml is not YAML', async () => {
    const failed = await startFailure(override('steps: [plan\n'));
    expect(failed.message).toMatch(/^workflow .*default\.yaml is not valid YAML: /);
    expect(failed.phases).toEqual([]);
  });

  it('fails at start when default.yaml reorders, drops or rekinds a phase step', async () => {
    const swapped = edited((w) => ({ ...w, steps: [w.steps[1], w.steps[0], ...w.steps.slice(2)] }));
    const noChecks = edited((w) => ({ ...w, steps: w.steps.filter((s) => s.id !== 'checks') }));
    const reworkPlan = edited((w) => withStep(w, 'checks', { onFail: { rework: 'plan', maxRounds: 1 } }));
    expect((await startFailure(swapped)).message).toMatch(
      /does not fit the factory phases:\n {2}- steps are build, plan, checks, ship; the factory phases run plan, build, checks, then an optional ship$/,
    );
    expect((await startFailure(noChecks)).message).toContain('steps are plan, build, ship;');
    expect((await startFailure(reworkPlan)).message).toContain('step checks reworks plan; the factory reworks build');
    expect((await startFailure(swapped)).phases).toEqual([]);
  });
});

describe('applyShipWorkflow', () => {
  const workflow: ShipWorkflow = {
    source: 'test',
    steps: ['plan', 'build', 'checks', 'ship'],
    checkReworkRounds: 3,
    ciReworkRounds: 1,
    watchCi: true,
    ciTimeoutMinutes: 5,
  };

  it('takes the lower of the config and workflow caps', () => {
    const applied = applyShipWorkflow({ ...request, ciDeadlineMs: 60 * 60_000 }, workflow);
    expect(applied.efficiency.maxReworkRounds).toBe(1);
    expect(applied.maxCiReworkRounds).toBe(1);
    expect(applied.ciDeadlineMs).toBe(5 * 60_000);
    expect(applyShipWorkflow(request, { ...workflow, ciTimeoutMinutes: 60 }).ciDeadlineMs).toBe(10 * 60_000);
  });

  it('keeps the config CI deadline and watch setting when the workflow sets none', () => {
    const applied = applyShipWorkflow(
      { ...request, shipWatchCi: false, ciDeadlineMs: 7 },
      {
        ...workflow,
        ciTimeoutMinutes: undefined,
      },
    );
    expect(applied.ciDeadlineMs).toBe(7);
    expect(applied.shipWatchCi).toBe(false);
  });
});

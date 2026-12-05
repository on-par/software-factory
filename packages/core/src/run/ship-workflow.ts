import { BUNDLED_WORKFLOWS_DIR, loadWorkflowSource, parseWorkflow, type Workflow } from '@on-par/agent-factory';
import { parse as parseYaml } from 'yaml';

import { errorMessage } from '../checkers/preview-wait.js';
import type { GateKind } from '../checkers/gate-kinds.js';
import { DEFAULT_CI_DEADLINE_MS } from '../utils/ci-deadline.js';
import { resolveMaxCiReworkRounds } from './ci-rework.js';
import type { RunRequest } from './run-issue.js';

type WorkflowStep = Workflow['steps'][number];

const PHASE_STEPS: readonly { id: string; kind: WorkflowStep['kind'] }[] = [
  { id: 'plan', kind: 'agent' },
  { id: 'build', kind: 'agent' },
  { id: 'checks', kind: 'checks' },
  { id: 'ship', kind: 'ship' },
];

const REWORK_TARGET = 'build';

const FACTORY_GATE_KINDS = {
  'readiness judge': 'review',
  'size gate': 'diff',
  'CI watch': 'ci',
  'preview gate': 'file',
  'land merge gates': 'ci',
} as const satisfies Readonly<Record<string, GateKind>>;

export interface ShipWorkflow {
  source: string;
  steps: readonly string[];
  checkReworkRounds: number;
  ciReworkRounds: number;
  watchCi: boolean;
  ciTimeoutMinutes?: number;
}

export interface ShipWorkflowSource {
  env?: NodeJS.ProcessEnv;
  bundledDir?: string;
}

class ShipWorkflowError extends Error {
  override name = 'ShipWorkflowError';
}

function failure(message: string, problems: readonly string[]): ShipWorkflowError {
  return new ShipWorkflowError([message, ...problems.map((p) => `  - ${p}`)].join('\n'));
}

function phaseProblems(steps: readonly WorkflowStep[]): string[] {
  const ids = steps.map((s) => s.id);
  const expected = PHASE_STEPS.filter((p) => p.id !== 'ship' || ids.includes('ship'));
  const problems: string[] = [];
  if (ids.join(',') !== expected.map((p) => p.id).join(',')) {
    problems.push(`steps are ${ids.join(', ')}; the factory phases run plan, build, checks, then an optional ship`);
  }
  for (const step of steps) {
    const phase = PHASE_STEPS.find((p) => p.id === step.id);
    if (phase && phase.kind !== step.kind) problems.push(`step ${step.id} is kind ${step.kind}, not ${phase.kind}`);
    if (step.onFail && step.onFail.rework !== REWORK_TARGET) {
      problems.push(`step ${step.id} reworks ${step.onFail.rework}; the factory reworks ${REWORK_TARGET}`);
    }
  }
  return problems;
}

function shipWorkflowFrom(workflow: Workflow, source: string): ShipWorkflow {
  const problems = phaseProblems(workflow.steps);
  if (problems.length > 0) throw failure(`workflow ${source} does not fit the factory phases:`, problems);
  const step = (id: string): WorkflowStep | undefined => workflow.steps.find((s) => s.id === id);
  const ship = step('ship');
  const ci = ship?.gates?.find((g) => g.type === FACTORY_GATE_KINDS['CI watch']);
  return {
    source,
    steps: workflow.steps.map((s) => s.id),
    checkReworkRounds: step('checks')?.onFail?.maxRounds ?? 0,
    ciReworkRounds: ship?.onFail?.maxRounds ?? 0,
    watchCi: ci !== undefined,
    ...(ci?.type === 'ci' && ci.timeoutMinutes !== undefined ? { ciTimeoutMinutes: ci.timeoutMinutes } : {}),
  };
}

export async function loadShipWorkflow(from: ShipWorkflowSource = {}): Promise<ShipWorkflow> {
  const bundledDir = from.bundledDir ?? BUNDLED_WORKFLOWS_DIR;
  let loaded: { source: string; text: string };
  try {
    loaded = await loadWorkflowSource({ workflow: 'default', env: from.env ?? process.env, bundledDir });
  } catch (err) {
    throw new ShipWorkflowError(`could not load the default workflow from ${bundledDir}: ${errorMessage(err)}`, {
      cause: err,
    });
  }
  let raw: unknown;
  try {
    raw = parseYaml(loaded.text);
  } catch (err) {
    throw new ShipWorkflowError(`workflow ${loaded.source} is not valid YAML: ${errorMessage(err)}`, { cause: err });
  }
  const parsed = parseWorkflow(raw);
  if (!parsed.ok) throw failure(`workflow ${loaded.source} is invalid:`, parsed.errors);
  return shipWorkflowFrom(parsed.workflow, loaded.source);
}

export async function workflowCiReworkCap(from?: ShipWorkflowSource): Promise<number> {
  return (await loadShipWorkflow(from)).ciReworkRounds;
}

export function applyShipWorkflow(request: RunRequest, workflow: ShipWorkflow): RunRequest {
  const ciDeadlineMs =
    workflow.ciTimeoutMinutes === undefined
      ? request.ciDeadlineMs
      : Math.min(request.ciDeadlineMs ?? DEFAULT_CI_DEADLINE_MS, workflow.ciTimeoutMinutes * 60_000);
  return {
    ...request,
    noPr: request.noPr || !workflow.steps.includes('ship'),
    efficiency: {
      ...request.efficiency,
      maxReworkRounds: Math.min(request.efficiency.maxReworkRounds, workflow.checkReworkRounds),
    },
    maxCiReworkRounds: Math.min(resolveMaxCiReworkRounds(), workflow.ciReworkRounds),
    shipWatchCi: workflow.watchCi ? request.shipWatchCi : false,
    ciDeadlineMs,
  };
}

export function describeShipWorkflow(workflow: ShipWorkflow, request: RunRequest): string {
  const ship = workflow.steps.includes('ship')
    ? ` → ship (CI watch ${workflow.watchCi ? 'on' : 'off'}, CI rework ≤ ${request.maxCiReworkRounds ?? 0})`
    : ' (no ship step: SHIP skipped)';
  return `workflow ${workflow.source}: plan → build → checks (rework ≤ ${request.efficiency.maxReworkRounds})${ship}`;
}

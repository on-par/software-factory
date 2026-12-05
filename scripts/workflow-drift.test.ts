import { realpathSync } from 'node:fs';
import { join, resolve } from 'node:path';

import { describe, expect, it } from 'vitest';
import { parse as parseYaml } from 'yaml';

import { BUNDLED_WORKFLOWS_DIR, loadWorkflowSource, parseWorkflow } from '../packages/agent-factory/src/index.js';
import { withTempDir } from '../packages/core/src/harness/temp-dir.js';
import type { RoutesConfig } from '../packages/core/src/config/index.js';
import { ProviderBreaker } from '../packages/core/src/router/breaker.js';
import { ModelRouter } from '../packages/core/src/router/index.js';
import type { RunPolicy } from '../packages/core/src/run/policy.js';
import type { Workspace } from '../packages/core/src/run/ports.js';
import { runIssue, type RunPorts, type RunRequest } from '../packages/core/src/run/run-issue.js';

const REPO_ROOT = resolve(import.meta.dirname, '..');
const DEFAULT_WORKFLOW = join(BUNDLED_WORKFLOWS_DIR, 'default.yaml');

const FACTORY_PHASE_TO_STEP: Readonly<Record<string, string>> = {
  PLAN: 'plan',
  BUILD: 'build',
  CHECK: 'checks',
  SHIP: 'ship',
};

async function workflowStepIds(): Promise<string[]> {
  const source = await loadWorkflowSource({ workflow: DEFAULT_WORKFLOW, env: {}, bundledDir: BUNDLED_WORKFLOWS_DIR });
  const parsed = parseWorkflow(parseYaml(source.text));
  if (!parsed.ok) throw new Error(`default workflow is invalid:\n${parsed.errors.join('\n')}`);
  return parsed.workflow.steps.map((step) => step.id);
}

const ROUTES: RoutesConfig = {
  version: 1,
  routes: { build_codex: { tier: 'worker', description: 'stub', requires: 'codex' } },
};

const POLICY = {
  routes: ROUTES,
  models: {
    version: 1,
    routingRules: {},
    models: {},
    tiers: {},
    failover: { cooldownMs: 0, maxRetries: 0, triggers: [] },
  },
  sandbox: { enabled: false },
  budget: {},
  effective: {},
} as RunPolicy;

const REQUEST = {
  issue: 1,
  repo: 'o/r',
  branch: 'issue-1-drift',
  specPath: '/tmp/wt/spec.md',
  work: { id: 'github-issue:o/r#1', kind: 'github-issue', title: 'Drift', brief: 'drift', acceptanceCriteria: [] },
  startedAt: '2026-01-01T00:00:00.000Z',
  options: { autoRework: true, interactive: false, approvePlan: false, sandboxDisabled: false },
  timeouts: { plan: 60, build: 60, check: 60, approval: 60, tests: 60 },
  modelPins: { sources: {} },
  failover: { enabled: false },
  efficiency: { maxReworkRounds: 1, fastPath: false },
} as RunRequest;

async function factoryPhaseOrder(): Promise<string[]> {
  const calls: string[] = [];
  const outcome = await withTempDir('workflow-drift-', (dir) => {
    const ports: RunPorts = {
      router: new ModelRouter(POLICY.models, ROUTES),
      octokit: {} as RunPorts['octokit'],
      workspace: { path: '/tmp/wt', dispose: async () => {} } as Workspace,
      events: () => () => {},
      breaker: new ProviderBreaker(join(dir, 'breaker.json')),
      resolveConstitution: () => null,
      workflowSource: { env: { XDG_CONFIG_HOME: join(dir, 'no-user-workflows') } },
      installLaneDependencies: async () => ({ status: 'skipped' as const, reason: 'stub' }),
      planPhase: async () => {
        calls.push('PLAN');
        return { ok: true, route: 'codex', specPath: REQUEST.specPath, model: 'm', designArtifact: null };
      },
      buildPhase: async () => {
        calls.push('BUILD');
        return { ok: true, model: 'm', route: 'codex' };
      },
      checkPhase: async () => {
        calls.push('CHECK');
        return { passed: true, summary: { failures: 0, passes: 1, skips: 0, total: 1, results: [] }, reworkRounds: 0 };
      },
      shipPhase: async () => {
        calls.push('SHIP');
        return { ok: true, prNumber: 42 };
      },
    };
    return runIssue(REQUEST, POLICY, ports);
  });
  expect(outcome.state).toBe('ready');
  return calls;
}

describe('default workflow drift (#4390)', () => {
  it('reads the repo copy of default.yaml by absolute path, so no env or user override can hide drift', () => {
    expect(realpathSync(DEFAULT_WORKFLOW)).toBe(
      realpathSync(join(REPO_ROOT, 'packages/agent-factory/workflows/default.yaml')),
    );
  });

  it('keeps the plan, build, checks and ship steps, so the default run still opens a PR', async () => {
    expect(await workflowStepIds()).toEqual(['plan', 'build', 'checks', 'ship']);
  });

  it('factory runs its phases in the bundled default.yaml step order', async () => {
    const [stepIds, phases] = await Promise.all([workflowStepIds(), factoryPhaseOrder()]);
    const mapped = phases.map((phase) => FACTORY_PHASE_TO_STEP[phase] ?? `unmapped factory phase ${phase}`);
    expect(mapped).toEqual(stepIds);
  });
});

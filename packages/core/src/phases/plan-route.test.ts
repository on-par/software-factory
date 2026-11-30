import { workKeyFromIssue } from '../work/work-key.js';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import { stubModel, stubModelsConfig } from '../test-support/index.js';
import type { ModelsConfig, RoutesConfig } from '../config/index.js';
import { createTempDirs } from '../harness/temp-dir.js';
import { ModelRouter } from '../router/index.js';
import type { SandboxPolicy } from '../sandbox/index.js';
import { writeSpec } from '../spec/index.js';
import { planPhase } from './plan.js';
import { StubModelExecutor } from './plan-test-helpers.js';
import { settlePlanRoute } from './plan-route.js';
import type { RouteCapabilities } from './route-capabilities.js';

const models = stubModelsConfig({ 'stub-model': stubModel() }, { boss: ['stub-model'] });

const routes: RoutesConfig = {
  version: 1,
  routes: {
    plan: { tier: 'boss', description: 'stub' },
    decompose: { tier: 'boss', description: 'stub' },
  },
};

const declaredModels: ModelsConfig = {
  ...models,
  models: { ...models.models, 'my-model': stubModel({ tier: 'worker', harness: 'my-agent' }) },
  tiers: { boss: ['stub-model'], worker: ['my-model'] },
  harnesses: {
    'my-agent': { command: 'my-agent {model}', prompt: 'stdin', output: 'stdout', agentic: true, usage: 'none' },
  },
};
const declaredRoutes: RoutesConfig = {
  ...routes,
  routes: { ...routes.routes, build_command: { tier: 'worker', description: 'stub', requires: 'command' } },
};

const issueBody = `## Problem statement
Status output has an extra blank line.
## In scope
- Update packages/cli/src/status.ts and its test.
## Out of scope
- Changing output format.
## Acceptance criteria
- [ ] Status has no blank line.
## Verification
npm test`;

const tempDirs = createTempDirs();
afterEach(() => tempDirs.cleanup());

const open: RouteCapabilities = { codexDisabled: false, codexBreakerOpen: false, localOnly: false };

describe('settlePlanRoute command route (#2872)', () => {
  it.each([
    [
      'a pin overrides the planned route and rewrites the spec to command',
      'claude',
      'command',
      undefined,
      {},
      'command',
    ],
    ['an unrunnable planner-written command with no pin falls back', 'command', undefined, undefined, {}, 'claude'],
    [
      'a planner-written command is rewritten even when the pin equals the fallback',
      'command',
      'claude',
      undefined,
      {},
      'claude',
    ],
    [
      'a planner-written command is kept when build_command is runnable',
      'command',
      undefined,
      ['claude', 'codex', 'command'],
      {},
      'command',
    ],
    ['the planned route is kept when runnable and unpinned', 'codex', undefined, undefined, {}, 'codex'],
    [
      'route claude is frozen when the codex breaker is open before PLAN (#664)',
      'codex',
      undefined,
      undefined,
      { codexBreakerOpen: true },
      'claude',
    ],
  ] as const)('%s', async (_name, parsedRoute, preferredRoute, runnableNow, caps, expected) => {
    const specPath = join(await tempDirs.make('plan-route-test-'), 'spec.md');
    await writeSpec(specPath, { body: '# Spec\n', data: { route: parsedRoute } });
    const route = await settlePlanRoute({
      runnableNow: runnableNow ?? ['claude', 'codex'],
      capabilities: { ...open, ...caps },
      log: () => {},
      parsedRoute,
      preferredRoute,
      specPath,
    });
    expect(route).toBe(expected);
    expect(await readFile(specPath, 'utf8')).toContain(`route: ${expected}`);
  });
});

async function runPlan(opts: {
  plannerRoute: string;
  preferredRoute?: 'command';
  sandbox?: (worktree: string) => SandboxPolicy;
  models?: ModelsConfig;
  routes?: RoutesConfig;
  issue?: { title: string; body: string };
}) {
  const worktree = await tempDirs.make('plan-phase-test-');
  const specPath = join(worktree, 'issue-2872.md');
  let seenSandbox: SandboxPolicy | undefined;
  const stub = new StubModelExecutor({
    scripts: {
      plan: [
        {
          output: `---\nroute: ${opts.plannerRoute}\n---\n# Spec\n\n## Files / approach\nUpdate a scoped source file.\n`,
          effect: (ctx) => {
            seenSandbox = ctx.sandbox;
          },
        },
      ],
    },
  });
  const sandbox = opts.sandbox?.(worktree);
  const result = await planPhase({
    issue: workKeyFromIssue(2872),
    repo: 'on-par/software-factory',
    worktree,
    specPath,
    router: new ModelRouter(opts.models ?? models, opts.routes ?? routes, false, stub),
    constitution: null,
    sandbox,
    octokit: {
      rest: {
        issues: { get: async () => ({ data: opts.issue ?? { title: 'Fix status output', body: issueBody } }) },
      },
    } as any,
    log: () => {},
    ...(opts.preferredRoute ? { preferredRoute: opts.preferredRoute } : {}),
  });
  return { result, specPath, sandbox, seenSandbox };
}

describe('planPhase command route (#2872, #2874)', () => {
  it('passes a runtime-none policy to the plan router call', async () => {
    const { result, sandbox, seenSandbox } = await runPlan({
      plannerRoute: 'codex',
      issue: { title: 'Fix sandbox default', body: 'Use workspace-write' },
      sandbox: (worktree) => ({
        runtime: 'none',
        worktree,
        writablePaths: [worktree],
        writableFilePrefixes: [],
        allowHosts: [],
        cpuMs: 300_000,
        memMb: 4096,
      }),
    });
    expect(result.ok).toBe(true);
    expect(seenSandbox).toBe(sandbox);
  });

  it.each([
    ['preferredRoute command overrides the planned route and rewrites the spec', 'claude', 'command', false, 'command'],
    ['a planner-written route command with no pin is no choice', 'command', undefined, false, 'claude'],
    [
      'a planner-written route command is honored when build_command is runnable',
      'command',
      undefined,
      true,
      'command',
    ],
  ] as const)('%s', async (_name, plannerRoute, preferredRoute, declared, expected) => {
    const { result, specPath } = await runPlan({
      plannerRoute,
      preferredRoute,
      ...(declared ? { models: declaredModels, routes: declaredRoutes } : {}),
    });
    expect(result.ok).toBe(true);
    expect(result.route).toBe(expected);
    expect(await readFile(specPath, 'utf8')).toContain(`route: ${expected}`);
  });
});

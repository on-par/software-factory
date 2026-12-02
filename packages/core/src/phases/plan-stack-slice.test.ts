import { workKeyFromIssue } from '../work/work-key.js';
import { join } from 'node:path';

import { afterEach, describe, expect, it, vi } from 'vitest';

import { stubModel, stubModelsConfig } from '../test-support/index.js';
import type { RoutesConfig } from '../config/index.js';
import { createTempDirs } from '../harness/temp-dir.js';
import { parseDecompositionOutput } from '../readiness/decompose.js';
import { renderSlicePlanComment, slicePlanFromDecomposition } from '../readiness/slice-plan.js';
import { ModelRouter } from '../router/index.js';
import { planPhase } from './plan.js';
import { specWithDesign, StubModelExecutor } from './plan-test-helpers.js';

const models = stubModelsConfig({ 'stub-model': stubModel() }, { boss: ['stub-model'] });

const routes: RoutesConfig = {
  version: 1,
  routes: {
    plan: { tier: 'boss', description: 'stub' },
    decompose: { tier: 'boss', description: 'stub' },
  },
};

const tempDirs = createTempDirs();
afterEach(() => tempDirs.cleanup());

const BOT = 42;

const oversizedBody = `## Problem statement
The import queue stalls under load and loses jobs.

## In scope
${Array.from({ length: 6 }, (_, i) => `- Item ${i + 1}`).join('\n')}

## Out of scope
Changing the queue API.

## Acceptance criteria
${Array.from({ length: 6 }, (_, i) => `- [ ] Criterion ${i + 1}`).join('\n')}

## Verification
npm run test`;

const storyJson = (n: number) => ({
  title: `Story ${n}`,
  role: 'operator',
  want: `thing ${n} works`,
  soThat: 'value',
  problemStatement: `Problem for slice ${n}`,
  inScope: [`Scope ${n}`],
  outOfScope: ['Persistent storage'],
  acceptanceCriteria: [
    { name: `ac ${n}`, given: [], when: ['run'], then: ['works'], tracesTo: ['P1', 'P2', 'P3', 'P4', 'P5', 'P6'] },
  ],
  verification: [{ command: 'npm test', passWhen: 'passes' }],
  tracesTo: ['INT-PROBLEM-01'],
});

const planComment = () => {
  const stories = [1, 2].map(storyJson);
  const parsed = parseDecompositionOutput(
    JSON.stringify({
      epic: { title: 'Epic', why: 'why', doneWhen: ['done'], children: stories.map((s) => s.title) },
      stories,
    }),
  );
  if (!parsed.ok) throw new Error(parsed.reason);
  const built = slicePlanFromDecomposition(607, parsed.decomposition);
  if (!built.ok) throw new Error(built.reason);
  return renderSlicePlanComment(built.plan);
};

async function run(opts: { mode: 'off' | 'stack'; sliceIndex?: number }) {
  const worktree = await tempDirs.make('plan-stack-slice-test-');
  const stub = new StubModelExecutor({ scripts: { plan: [{ output: specWithDesign('Spec') }] } });
  const router = new ModelRouter(models, routes, false, stub);
  const messages: string[] = [];
  const result = await planPhase({
    issue: workKeyFromIssue(607),
    repo: 'on-par/software-factory',
    worktree,
    specPath: join(worktree, 'issue-607.md'),
    router,
    constitution: null,
    octokit: {
      rest: {
        users: { getAuthenticated: async () => ({ data: { id: BOT } }) },
        issues: {
          get: async () => ({ data: { title: 'Harden the import queue', body: oversizedBody } }),
          listComments: async () => ({ data: [{ id: 1, user: { id: BOT }, body: planComment() }] }),
          createComment: vi.fn(),
          updateComment: vi.fn(),
          addLabels: vi.fn().mockResolvedValue({}),
        },
      },
      request: vi.fn().mockResolvedValue({ data: [] }),
    } as any,
    log: (_type, msg) => messages.push(msg),
    sizeGateMode: opts.mode,
    sliceIndex: opts.sliceIndex,
  });
  const prompt = stub.calls.find((call) => call.task === 'plan')?.prompt ?? '';
  return { result, stub, prompt, messages };
}

describe('planPhase sliceIndex (ADR-0161 stack mode)', () => {
  it('stack mode plans the explicit sliceIndex instead of the current slice', async () => {
    const { result, stub, prompt } = await run({ mode: 'stack', sliceIndex: 2 });
    expect(result.ok).toBe(true);
    expect(stub.calls.map((call) => call.task)).toEqual(['plan']);
    expect(prompt).toContain('Problem for slice 2');
    expect(prompt).not.toContain('Problem for slice 1');
    expect(result.slice?.index).toBe(2);
  });

  it('stack mode without sliceIndex plans the current slice and logs no stale line', async () => {
    const { result, prompt, messages } = await run({ mode: 'stack' });
    expect(result.ok).toBe(true);
    expect(prompt).toContain('Problem for slice 1');
    expect(result.slice?.index).toBe(1);
    expect(messages.some((m) => m.includes('not built yet'))).toBe(false);
  });

  it('stack mode parks when sliceIndex is not in the slice plan', async () => {
    const { result, stub } = await run({ mode: 'stack', sliceIndex: 5 });
    expect(result.ok).toBe(false);
    expect(result.escalate).toContain('slice 5 is not in the slice plan');
    expect(stub.calls.map((call) => call.task)).not.toContain('plan');
  });
});

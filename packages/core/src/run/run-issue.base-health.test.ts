import { rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { createTempDirs } from '@on-par/factory-core/testing';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { ModelRouter } from '../router/index.js';
import type { Constitution } from '../types/index.js';
import type { PlanResult, planPhase as realPlanPhase } from '../phases/plan.js';
import {
  COMMAND_MODELS as MODELS,
  COMMAND_ROUTES as ROUTES,
  runPolicy,
  runRequest,
  stubPorts,
} from './run-issue-test-helpers.js';
import { runIssue, type RunPorts } from './run-issue.js';

const tempDirs = createTempDirs();
afterEach(() => tempDirs.cleanup());

const request = runRequest({
  timeouts: { plan: 60, build: 60, check: 60, approval: 60, tests: 600, compile: 900 },
  modelPins: { build: 'my-model', sources: { build: 'repo' } },
});

const policy = runPolicy({ models: MODELS, routes: ROUTES });

const PLAN_PARKED: PlanResult = {
  ok: false,
  route: 'claude',
  specPath: '/tmp/wt/spec.md',
  model: 'm',
  designArtifact: null,
  escalate: 'stop here',
};

describe('runIssue — no pre-PLAN base health (#4029)', () => {
  const healthChecks: unknown[] = [];
  const red = { kind: 'red', baseSha: 'a'.repeat(40), failingChecks: ['tests'], cached: false };
  const spy = async (...args: unknown[]) => (healthChecks.push(args), red);
  const makePorts = (extra: Partial<RunPorts> = {}) => {
    const events: Array<[string, string]> = [];
    const log = (type: string, msg: string) => events.push([type, msg]);
    const plans: unknown[] = [];
    const planPhase = vi.fn<typeof realPlanPhase>(async (opts) => (plans.push(opts), PLAN_PARKED));
    const ports = stubPorts({
      router: new ModelRouter(MODELS, ROUTES),
      events: () => log,
      planPhase,
      ...extra,
    });
    return { ports, events, plans };
  };

  it('runs no base health check before PLAN even when a red checker is supplied', async () => {
    const { ports, plans } = makePorts();
    const loose = { ...ports, checkBaseHealth: spy } as RunPorts;
    await runIssue(request, policy, loose);
    expect(healthChecks).toEqual([]);
    expect(plans).toHaveLength(1);
  });

  it('a red origin/main no longer releases the issue before PLAN', async () => {
    const { ports, events } = makePorts();
    const outcome = await runIssue(request, policy, { ...ports, checkBaseHealth: spy } as RunPorts);
    expect(outcome).not.toMatchObject({ state: 'released', reason: 'environment' });
    expect(events.filter((c) => c[0] === 'environment-released')).toEqual([]);
  });

  it('config preflight still parks a bad config before PLAN with no base health run', async () => {
    const dir = await tempDirs.make('run-issue-no-base-health-');
    try {
      const path = join(dir, 'constitution.md');
      writeFileSync(path, '---\nproduct: acme\nversion: 1\ncheckers:\n  - bogus_checker\n---\nbody');
      const { ports, plans } = makePorts({
        resolveConstitution: (): Constitution => ({
          source: 'repo',
          product: 'acme',
          version: 1,
          checkers: ['bogus_checker'],
          body: 'stds',
          path,
          requireTests: true,
          repoInstance: { relPath: '.factory/constitution.md', absPath: path },
        }),
      });
      const outcome = await runIssue(request, policy, { ...ports, checkBaseHealth: spy } as RunPorts);
      expect(outcome).toMatchObject({ state: 'parked', reason: 'config' });
      expect(plans).toEqual([]);
      expect(healthChecks).toEqual([]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

import { writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { createTempDirs } from '@on-par/factory-core/testing';
import type { Octokit } from '@octokit/rest';
import { afterAll, describe, expect, it, vi } from 'vitest';

import type { buildPhase as realBuildPhase } from '../phases/build.js';
import type { checkPhase as realCheckPhase } from '../phases/check.js';
import type { planPhase as realPlanPhase } from '../phases/plan.js';
import type { shipPhase as realShipPhase } from '../phases/ship.js';
import { ProviderBreaker } from '../router/breaker.js';
import { ModelRouter } from '../router/index.js';
import { recordArgs } from '../test-support/recorders.js';
import {
  breakerPath,
  COMMAND_MODELS as MODELS,
  COMMAND_ROUTES as ROUTES,
  runPolicy,
  WORK,
} from './run-issue-test-helpers.js';
import { runIssue, type RunRequest } from './run-issue.js';

const dirs = createTempDirs();
afterAll(() => dirs.cleanup());

const baseRequest: RunRequest = {
  issue: 1,
  repo: 'o/r',
  branch: 'issue-1-fix-the-thing',
  specPath: '/tmp/wt/spec.md',
  work: WORK,
  startedAt: '2026-01-01T00:00:00.000Z',
  options: { interactive: false, autoRework: true, approvePlan: false, sandboxDisabled: false },
  timeouts: { plan: 60, build: 60, check: 60, approval: 60, tests: 60 },
  modelPins: { sources: {} },
  codexDisabled: false,
  skipCI: false,
  failover: { enabled: false, cooldownMs: 60_000, fallbackModel: 'claude-sonnet-5' },
  efficiency: { maxReworkRounds: 1, fastPath: false },
  processGroupGraceMs: 50,
};

const policy = runPolicy({ models: MODELS, routes: ROUTES });

describe('runIssue unknown config keys (#3568)', () => {
  async function eventsFor(config: string): Promise<Array<[string, string]>> {
    const absPath = join(dirs.makeSync('unknown-keys-cfg-'), 'config.yaml');
    writeFileSync(absPath, config);
    const plan = recordArgs<typeof realPlanPhase>(async (_o: Parameters<typeof realPlanPhase>[0]) => ({
      ok: true,
      route: 'claude',
      specPath: '/tmp/wt/spec.md',
      model: 'm',
      designArtifact: null,
    }));
    const events: Array<[string, string]> = [];
    await runIssue({ ...baseRequest, repoConfigFile: { absPath, relPath: '.factory/config.yaml' } }, policy, {
      router: new ModelRouter(MODELS, ROUTES),
      octokit: {} as Octokit,
      workspace: { path: '/tmp/wt', dispose: async () => {} },
      events: () => (t, m) => events.push([t, m]),
      breaker: new ProviderBreaker(breakerPath()),
      resolveConstitution: () => null,
      planPhase: plan.fn,
      buildPhase: vi
        .fn<typeof realBuildPhase>()
        .mockResolvedValue({ ok: false, model: 'm', route: 'claude', reason: 'no_diff' }),
      checkPhase: vi.fn<typeof realCheckPhase>(),
      shipPhase: vi.fn<typeof realShipPhase>(),
    });
    expect(plan.calls).toHaveLength(1);
    return events;
  }

  it('logs one config_unknown_key warning naming sandbox.foo and proceeds to PLAN', async () => {
    const events = await eventsFor('sandbox:\n  foo: 1\n');
    const warnings = events.filter(([type]) => type === 'config_unknown_key');
    expect(warnings).toHaveLength(1);
    expect(warnings[0][1]).toContain('.factory/config.yaml:2');
    expect(warnings[0][1]).toContain('sandbox.foo');
  });

  it('logs nothing for a config of known keys', async () => {
    const events = await eventsFor('sandbox:\n  writablePaths: []\n');
    expect(events.some(([type]) => type === 'config_unknown_key')).toBe(false);
  });

  it('logs one config_invalid_value warning for an unknown sandbox.codexSandbox and proceeds to PLAN (#3829)', async () => {
    const events = await eventsFor('sandbox:\n  codexSandbox: read-only\n');
    const warnings = events.filter(([type]) => type === 'config_invalid_value');
    expect(warnings).toHaveLength(1);
    expect(warnings[0][1]).toContain('.factory/config.yaml:2');
    expect(warnings[0][1]).toContain('read-only');
    expect(warnings[0][1]).toContain('set sandbox.codexSandbox to "danger-full-access" or "workspace-write"');
  });

  it('logs one config_invalid_value warning for an unknown sizeGate.mode and proceeds to PLAN (#3850)', async () => {
    const events = await eventsFor('sizeGate:\n  mode: bogus\n');
    const warnings = events.filter(([type]) => type === 'config_invalid_value');
    expect(warnings).toHaveLength(1);
    expect(warnings[0][1]).toContain('sizeGate.mode');
    expect(warnings[0][1]).toContain('"bogus"');
    expect(warnings[0][1]).toContain('off, stack');
  });

  it('logs no config warning for sizeGate.mode off (#3850)', async () => {
    const events = await eventsFor('sizeGate:\n  mode: off\n');
    expect(events.some(([type]) => type === 'config_invalid_value')).toBe(false);
  });

  it('logs no config warning for a valid sandbox.codexSandbox (#3829)', async () => {
    const events = await eventsFor('sandbox:\n  codexSandbox: workspace-write\n');
    expect(events.some(([type]) => type === 'config_invalid_value' || type === 'config_unknown_key')).toBe(false);
  });
});

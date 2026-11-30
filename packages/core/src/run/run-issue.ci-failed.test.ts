import { beforeEach, describe, expect, it } from 'vitest';

import type { CiFailureEvidence } from '../types/index.js';
import { phaseMocks, runPolicy, runRequest, stubPorts } from './run-issue-test-helpers.js';
import { runIssue, type RunPorts } from './run-issue.js';

const { phases, reset } = phaseMocks();
const { shipPhase } = phases;

const request = runRequest();

const policy = runPolicy();

type Log = ReturnType<RunPorts['events']>;
const events: Parameters<Log>[] = [];
const log: Log = (...args) => events.push(args);

function ports(log: Log): RunPorts {
  return stubPorts({
    events: () => log,
    ...phases,
  });
}

beforeEach(() => {
  reset();
  events.length = 0;
});

describe('runIssue — SHIP CI failure parks as ci-failed (#2814)', () => {
  const EVIDENCE: CiFailureEvidence = {
    failingChecks: [{ name: 'CodeQL', conclusion: 'failure', summary: '1 new alert' }],
    alerts: [{ ruleId: 'js/request-forgery', location: 'packages/core/src/sandbox/egress-proxy.ts:130', message: 'm' }],
    truncated: false,
  };

  it('parks a ship CI failure as ci-failed with the evidence on the park event', async () => {
    shipPhase.mockResolvedValue({
      ok: false,
      prNumber: 9,
      reason: 'CI failed for PR #9',
      ciOutcome: 'failure',
      ciFailure: EVIDENCE,
    });
    const outcome = await runIssue(request, policy, ports(log));
    expect(outcome).toMatchObject({ state: 'parked', reason: 'ci-failed' });
    expect(events).toContainEqual([
      'ci-failed',
      'ship phase failed: CI failed for PR #9',
      expect.objectContaining({ ciFailure: EVIDENCE }),
    ]);
    expect(events.some(([type]) => type === 'fail')).toBe(false);
  });

  it('still parks a non-CI ship failure as fail', async () => {
    shipPhase.mockResolvedValue({ ok: false, reason: 'push failed' });
    const outcome = await runIssue(request, policy, ports(log));
    expect(outcome).toMatchObject({ state: 'parked', reason: 'fail' });
    expect(events).toContainEqual([
      'fail',
      'ship phase failed: push failed',
      expect.objectContaining({ attribution: expect.anything() }),
    ]);
  });

  it('keeps ci-infra and escalate parks unchanged', async () => {
    shipPhase.mockResolvedValue({ ok: false, reason: 'infra', ciOutcome: 'infra-failure' });
    expect(await runIssue(request, policy, ports(log))).toMatchObject({ reason: 'ci-infra' });
    shipPhase.mockResolvedValue({ ok: false, denied: true, deniedReason: 'no' });
    expect(await runIssue(request, policy, ports(log))).toMatchObject({ reason: 'escalate' });
  });
});

import { describe, expect, it } from 'vitest';

import type { FactoryEvent } from '../types/index.js';
import {
  EVENT_TRAITS,
  eventTraitsFor,
  isParkKind,
  laneStatusOf,
  severityOf,
  UNKNOWN_EVENT_TRAITS,
  type LanePausedPayload,
  type StewardTriggeredPayload,
} from './kinds.js';

const VALID_SEVERITIES = new Set(['debug', 'info', 'warn', 'error']);
const VALID_LANE_STATUSES = new Set(['running', 'waiting-merge', 'ready', 'merged', 'failed', 'parked', 'stopped']);

describe('EVENT_TRAITS', () => {
  it('classifies pr_opened as non-park info (#2388)', () => {
    expect(EVENT_TRAITS.pr_opened).toEqual({ severity: 'info', isPark: false, isTerminal: false });
  });

  it('classifies land conflict detection and resolution as non-terminal evidence', () => {
    expect(EVENT_TRAITS.conflict_detected).toEqual({ severity: 'warn', isPark: false, isTerminal: false });
    expect(EVENT_TRAITS.conflict_resolved).toEqual({ severity: 'info', isPark: false, isTerminal: false });
  });

  it('gives every EventKind member a well-formed traits entry', () => {
    const entries = Object.entries(EVENT_TRAITS);
    expect(entries.length).toBeGreaterThan(0);

    for (const [kind, traits] of entries) {
      expect(VALID_SEVERITIES.has(traits.severity), `${kind}: severity`).toBe(true);
      expect(typeof traits.isPark, `${kind}: isPark`).toBe('boolean');
      expect(typeof traits.isTerminal, `${kind}: isTerminal`).toBe('boolean');
      if (traits.laneStatus !== undefined) {
        expect(VALID_LANE_STATUSES.has(traits.laneStatus), `${kind}: laneStatus`).toBe(true);
      }
    }
  });

  it('classifies size_gate_cohesive as non-park info (#3351)', () => {
    expect(EVENT_TRAITS.size_gate_cohesive).toEqual({ severity: 'info', isPark: false, isTerminal: false });
  });

  it('classifies the red-main pause and recovery events', () => {
    expect(EVENT_TRAITS['red-main']).toEqual({ severity: 'warn', isPark: false, isTerminal: false });
    expect(EVENT_TRAITS['red-main-cleared']).toEqual({ severity: 'info', isPark: false, isTerminal: false });
  });

  it('classifies base-hold-cleared as non-park info (#2350)', () => {
    expect(EVENT_TRAITS['base-hold-cleared']).toEqual({ severity: 'info', isPark: false, isTerminal: false });
  });

  it('classifies baseline-cache-invalidated as non-park info (#3540)', () => {
    expect(EVENT_TRAITS['baseline-cache-invalidated']).toEqual({ severity: 'info', isPark: false, isTerminal: false });
  });

  it('classifies ci-rescued as non-park info (#2365)', () => {
    expect(EVENT_TRAITS['ci-rescued']).toEqual({ severity: 'info', isPark: false, isTerminal: false });
  });

  it('classifies ci-infra as a failed park and ci-rescue-failed as a non-park warning (#2366)', () => {
    expect(EVENT_TRAITS['ci-infra']).toEqual({
      severity: 'error',
      isPark: true,
      isTerminal: true,
      laneStatus: 'failed',
    });
    expect(EVENT_TRAITS['ci-rescue-failed']).toEqual({ severity: 'warn', isPark: false, isTerminal: false });
    expect(isParkKind('ci-infra')).toBe(true);
    expect(isParkKind('ci-rescue-failed')).toBe(false);
  });

  it('classifies sandbox-env as a parked terminal event (#3332)', () => {
    expect(EVENT_TRAITS['sandbox-env']).toEqual({
      severity: 'error',
      isPark: true,
      isTerminal: true,
      laneStatus: 'parked',
    });
    expect(isParkKind('sandbox-env')).toBe(true);
  });

  it('classifies check-infra as a parked terminal event and check_triage as info (#3371)', () => {
    expect(EVENT_TRAITS['check-infra']).toEqual({
      severity: 'error',
      isPark: true,
      isTerminal: true,
      laneStatus: 'parked',
    });
    expect(isParkKind('check-infra')).toBe(true);
    expect(EVENT_TRAITS.check_triage).toEqual({ severity: 'info', isPark: false, isTerminal: false });
    expect(isParkKind('check_triage')).toBe(false);
  });

  it('classifies time-budget as a parked terminal event (#4264)', () => {
    expect(EVENT_TRAITS['time-budget']).toEqual({
      severity: 'error',
      isPark: true,
      isTerminal: true,
      laneStatus: 'parked',
    });
    expect(isParkKind('time-budget')).toBe(true);
  });

  it('classifies not-ready as a warn-level parked terminal event (#3470)', () => {
    expect(EVENT_TRAITS['not-ready']).toEqual({
      severity: 'warn',
      isPark: true,
      isTerminal: true,
      laneStatus: 'parked',
    });
    expect(isParkKind('not-ready')).toBe(true);
  });

  it('classifies flaky_tests as non-park evidence (#2302)', () => {
    expect(EVENT_TRAITS.flaky_tests).toEqual({ severity: 'info', isPark: false, isTerminal: false });
  });

  it('classifies stop-file-set as a non-terminal, non-park warning', () => {
    expect(EVENT_TRAITS['stop-file-set']).toEqual({ severity: 'warn', isPark: false, isTerminal: false });
  });
});

describe('command output export kinds (#3995)', () => {
  it('resolves both kinds to their severities through eventTraitsFor', () => {
    expect(eventTraitsFor('command_output_export')).toEqual({ severity: 'info', isPark: false, isTerminal: false });
    expect(eventTraitsFor('command_output_export_degraded')).toEqual({
      severity: 'warn',
      isPark: false,
      isTerminal: false,
    });
  });
});

describe('eventTraitsFor', () => {
  it('treats issue_unparked as a non-park info event', () => {
    expect(eventTraitsFor('issue_unparked')).toEqual({ severity: 'info', isPark: false, isTerminal: false });
  });

  it('treats issue_deferred as a non-park, non-terminal info event', () => {
    expect(eventTraitsFor('issue_deferred')).toEqual({ severity: 'info', isPark: false, isTerminal: false });
  });

  it('classifies github_api_deprecated as a non-park warning', () => {
    expect(eventTraitsFor('github_api_deprecated')).toEqual({ severity: 'warn', isPark: false, isTerminal: false });
  });

  it('classifies the GitHub credential source events', () => {
    expect(eventTraitsFor('github_credentials')).toEqual({ severity: 'info', isPark: false, isTerminal: false });
    expect(eventTraitsFor('github_credentials_ambient')).toEqual({
      severity: 'warn',
      isPark: false,
      isTerminal: false,
    });
  });

  it('classifies merge-gated-override as a non-park warning', () => {
    expect(eventTraitsFor('merge-gated-override')).toEqual({ severity: 'warn', isPark: false, isTerminal: false });
  });

  it('returns the matching EVENT_TRAITS entry for a known kind', () => {
    expect(eventTraitsFor('plan')).toEqual(EVENT_TRAITS.plan);
  });

  it('classifies a retired ADR-writer kind from an older log as unknown', () => {
    expect(eventTraitsFor('adr_written')).toEqual(UNKNOWN_EVENT_TRAITS);
  });

  it('returns UNKNOWN_EVENT_TRAITS for a string outside EventKind, never a default that looks like success', () => {
    const traits = eventTraitsFor('some-made-up-legacy-kind');
    expect(traits).toEqual(UNKNOWN_EVENT_TRAITS);
    expect(traits.severity).toBe('unknown');
    expect(traits).not.toEqual({ severity: 'info', isPark: false, isTerminal: false });
  });
});

describe('severityOf', () => {
  it('maps a known kind to its real LogLevel', () => {
    expect(severityOf('warn')).toBe('warn');
    expect(severityOf('fail')).toBe('error');
    expect(severityOf('plan')).toBe('info');
  });

  it('maps an unknown kind to info (matches the historical default)', () => {
    expect(severityOf('some-made-up-legacy-kind')).toBe('info');
  });

  it('maps sandbox_auth_denied to warn and it is never a park kind', () => {
    expect(severityOf('sandbox_auth_denied')).toBe('warn');
    expect(isParkKind('sandbox_auth_denied')).toBe(false);
  });

  it('maps provider_capped to a non-park, non-terminal warn (#3337)', () => {
    expect(EVENT_TRAITS.provider_capped).toEqual({ severity: 'warn', isPark: false, isTerminal: false });
    expect(isParkKind('provider_capped')).toBe(false);
  });
});

describe('provider_failover (#3338)', () => {
  it('is a non-park, non-terminal warn', () => {
    expect(EVENT_TRAITS.provider_failover).toEqual({ severity: 'warn', isPark: false, isTerminal: false });
    expect(isParkKind('provider_failover')).toBe(false);
  });
});

describe('provider_refused (#3335)', () => {
  it('is a non-park, non-terminal warn', () => {
    expect(EVENT_TRAITS.provider_refused).toEqual({ severity: 'warn', isPark: false, isTerminal: false });
    expect(isParkKind('provider_refused')).toBe(false);
  });
});

describe('isParkKind', () => {
  it('is true for every ParkReason-shaped kind', () => {
    for (const kind of ['escalate', 'timeout', 'fail', 'conflict', 'ci-failed', 'parked', 'stuck']) {
      expect(isParkKind(kind), kind).toBe(true);
    }
  });

  it('is false for a non-park kind and an unknown kind', () => {
    expect(isParkKind('plan')).toBe(false);
    expect(isParkKind('ship_denied')).toBe(false);
    expect(isParkKind('some-made-up-legacy-kind')).toBe(false);
  });
});

describe('laneStatusOf', () => {
  it('maps phase-transition kinds to running', () => {
    for (const kind of ['plan', 'build', 'check', 'ship', 'rework']) {
      expect(laneStatusOf(kind), kind).toBe('running');
    }
  });

  it('maps genuine-error kinds to failed, including the ci-failed regression (#663)', () => {
    for (const kind of ['fail', 'ship_denied', 'timeout', 'conflict', 'ci-failed']) {
      expect(laneStatusOf(kind), kind).toBe('failed');
    }
  });

  // A lane that self-parks on ambiguity (an oversized issue, a conflicting PR, a
  // decision it can't make alone) stopped safely, not because anything broke — it
  // must read differently from a real error in the TUI, so it uses the word
  // "parked" (2026-08-20).
  it('maps self-parked kinds to parked, distinct from a genuine failure', () => {
    for (const kind of ['escalate', 'parked', 'held', 'blocked']) {
      expect(laneStatusOf(kind), kind).toBe('parked');
    }
  });

  it('is undefined for a kind that does not drive lane status', () => {
    expect(laneStatusOf('adr_context')).toBeUndefined();
    expect(laneStatusOf('some-made-up-legacy-kind')).toBeUndefined();
  });
});

// Regression (#663): 'ci-failed' is a real ParkReason emitted when CI fails on land,
// but was absent from every downstream classification set — logged at info instead of
// error, rendered as a dim "other" TUI line, left the lane 'running', and invisible to
// human-intervention metrics. EVENT_TRAITS is now the single source of truth all of that
// reads from, so this one entry fixes every consumer at once.
describe('ci-failed classification (#663 regression)', () => {
  it('is error severity, park-ish, terminal, and marks the lane failed', () => {
    expect(EVENT_TRAITS['ci-failed']).toEqual({
      severity: 'error',
      isPark: true,
      isTerminal: true,
      laneStatus: 'failed',
    });
  });
});

// A refused run-lock acquisition (#598) is a warning the operator should notice,
// but it neither parks a lane (nothing started) nor ends one (nothing was running).
describe('run_lock_conflict classification (#598)', () => {
  it('is warn severity, not park, not terminal', () => {
    expect(EVENT_TRAITS.run_lock_conflict).toEqual({ severity: 'warn', isPark: false, isTerminal: false });
  });
});

// A rework round where the router threw before any model produced output (#642) is a
// warning the operator should notice, but the bounded rework loop keeps running.
describe('rework_model_failed classification (#642)', () => {
  it('is warn severity, not park, not terminal', () => {
    expect(EVENT_TRAITS.rework_model_failed).toEqual({ severity: 'warn', isPark: false, isTerminal: false });
  });
});

// An oversized factory-task issue parked by the enforced size gate (#607) is a warning
// the operator should notice, but the terminal park is still logged as 'escalate' by the
// CLI's parkEvents — so this event must not double-count as its own park.
describe('size-gate-escalated classification (#607)', () => {
  it('is warn severity, not park, not terminal', () => {
    expect(EVENT_TRAITS['size-gate-escalated']).toEqual({ severity: 'warn', isPark: false, isTerminal: false });
  });
});

describe('decompose_skipped classification (#728)', () => {
  it('is warn severity, not park, not terminal', () => {
    expect(EVENT_TRAITS.decompose_skipped).toEqual({ severity: 'warn', isPark: false, isTerminal: false });
  });
});

describe('size-gate-decomposed classification (#2662)', () => {
  it('is info severity, not park, not terminal', () => {
    expect(EVENT_TRAITS['size-gate-decomposed']).toEqual({ severity: 'info', isPark: false, isTerminal: false });
  });
});

describe('size-gate-sliced classification (ADR-0147)', () => {
  it('is info severity, not park, not terminal', () => {
    expect(EVENT_TRAITS['size-gate-sliced']).toEqual({ severity: 'info', isPark: false, isTerminal: false });
  });
});

// A run refused before any resource was committed because the target issue was already
// closed (#681) is a clean terminal outcome, not a park — human-intervention metrics must
// never count it, and isParkKind must agree.
// Phase/checker timing events (#1321) are inert bookkeeping — info severity,
// never a park or terminal outcome, so they cannot affect park accounting.
describe('phase/checker timing event classification (#1321)', () => {
  it('is info severity, not park, not terminal for all four new kinds', () => {
    for (const kind of ['phase_started', 'phase_completed', 'checker_started', 'checker_completed'] as const) {
      expect(EVENT_TRAITS[kind], kind).toEqual({ severity: 'info', isPark: false, isTerminal: false });
    }
  });
});

describe('skipped-already-closed classification (#681)', () => {
  it('is info severity, not park, terminal', () => {
    expect(EVENT_TRAITS['skipped-already-closed']).toEqual({ severity: 'info', isPark: false, isTerminal: true });
  });

  it('isParkKind is false — a skip must never count as human intervention', () => {
    expect(isParkKind('skipped-already-closed')).toBe(false);
  });
});

describe('environment-released (#1928)', () => {
  it('is a terminal warn that is not a park', () => {
    expect(EVENT_TRAITS['environment-released']).toEqual({ severity: 'warn', isPark: false, isTerminal: true });
  });
});

describe('provider-cap-released (#3226)', () => {
  it('is a terminal warn that is not a park', () => {
    expect(EVENT_TRAITS['provider-cap-released']).toEqual({ severity: 'warn', isPark: false, isTerminal: true });
  });
});

describe('config park (#2584)', () => {
  it('classifies config as a terminal park (#2584)', () => {
    const traits = { severity: 'error', isPark: true, isTerminal: true, laneStatus: 'parked' };
    expect(EVENT_TRAITS.config).toEqual(traits);
    expect(eventTraitsFor('config')).toEqual(traits);
  });
});

describe('disk_low', () => {
  it('is a warn, non-park, non-terminal kind', () => {
    expect(EVENT_TRAITS.disk_low).toEqual({ severity: 'warn', isPark: false, isTerminal: false });
    expect(eventTraitsFor('disk_low')).not.toBe(UNKNOWN_EVENT_TRAITS);
    expect(isParkKind('disk_low')).toBe(false);
    expect(laneStatusOf('disk_low')).toBeUndefined();
  });
});

describe('lane-paused', () => {
  it('is registered in EVENT_TRAITS', () => {
    expect(Object.hasOwn(EVENT_TRAITS, 'lane-paused')).toBe(true);
    expect(EVENT_TRAITS['lane-paused']).toEqual({ severity: 'warn', isPark: false, isTerminal: false });
  });

  it('classifies as a warn, non-park, status-less kind', () => {
    expect(eventTraitsFor('lane-paused')).not.toBe(UNKNOWN_EVENT_TRAITS);
    expect(severityOf('lane-paused')).toBe('warn');
    expect(isParkKind('lane-paused')).toBe(false);
    expect(laneStatusOf('lane-paused')).toBeUndefined();
  });

  it('requires lane, signature, failing checks and both issue numbers', () => {
    const payload: LanePausedPayload = {
      lane: 'lane-1',
      signature: 'tests|lint',
      failingChecks: ['tests', 'lint'],
      firstIssue: 10,
      secondIssue: 11,
    };
    const event: FactoryEvent = {
      ts: '2026-01-01T00:00:00.000Z',
      type: 'lane-paused',
      issue: '11',
      msg: 'lane paused',
      lanePaused: payload,
    };
    expect(event.lanePaused).toEqual(payload);

    // @ts-expect-error lane is required
    const noLane: LanePausedPayload = { signature: 's', failingChecks: [], firstIssue: 1, secondIssue: 2 };
    // @ts-expect-error signature is required
    const noSignature: LanePausedPayload = { lane: 'l', failingChecks: [], firstIssue: 1, secondIssue: 2 };
    // @ts-expect-error failingChecks is required
    const noChecks: LanePausedPayload = { lane: 'l', signature: 's', firstIssue: 1, secondIssue: 2 };
    // @ts-expect-error firstIssue is required
    const noFirst: LanePausedPayload = { lane: 'l', signature: 's', failingChecks: [], secondIssue: 2 };
    // @ts-expect-error secondIssue is required
    const noSecond: LanePausedPayload = { lane: 'l', signature: 's', failingChecks: [], firstIssue: 1 };
    expect([noLane, noSignature, noChecks, noFirst, noSecond]).toHaveLength(5);
  });
});

describe('steward-triggered classification (#2084)', () => {
  it('is a registered EventKind, not unknown', () => {
    expect(Object.hasOwn(EVENT_TRAITS, 'steward-triggered')).toBe(true);
    expect(eventTraitsFor('steward-triggered')).not.toBe(UNKNOWN_EVENT_TRAITS);
    expect(eventTraitsFor('steward-triggered')).toEqual({ severity: 'info', isPark: false, isTerminal: false });
  });

  it('is never a park kind and drives no lane status', () => {
    expect(isParkKind('steward-triggered')).toBe(false);
    expect(laneStatusOf('steward-triggered')).toBeUndefined();
    expect(severityOf('steward-triggered')).toBe('info');
  });

  it('accepts a trigger and a failure signature in its payload', () => {
    const withSignature: StewardTriggeredPayload = { trigger: 'check-exhausted', failureSignature: 'tests:abc' };
    const bare: StewardTriggeredPayload = { trigger: 'ship-failed' };
    const event: FactoryEvent = {
      ts: '2026-01-01T00:00:00.000Z',
      type: 'steward-triggered',
      issue: '1',
      msg: 'steward triggered',
    };
    expect(event.type).toBe('steward-triggered');
    expect(withSignature).toEqual({ trigger: 'check-exhausted', failureSignature: 'tests:abc' });
    expect(bare.failureSignature).toBeUndefined();

    // @ts-expect-error 'budget' is not an ADR-0155 trigger
    const invalid: StewardTriggeredPayload = { trigger: 'budget' };
    expect(invalid).toBeDefined();
  });
});

describe('blocked park kind (#2315)', () => {
  it('is a warn terminal park with lane status parked', () => {
    expect(EVENT_TRAITS.blocked).toEqual({ severity: 'warn', isPark: true, isTerminal: true, laneStatus: 'parked' });
    expect(laneStatusOf('blocked')).toBe('parked');
  });
});

describe('provider_auth_rejected kind (#3232)', () => {
  it('is a warn, non-park, non-terminal event', () => {
    expect(EVENT_TRAITS.provider_auth_rejected).toEqual({ severity: 'warn', isPark: false, isTerminal: false });
  });
});

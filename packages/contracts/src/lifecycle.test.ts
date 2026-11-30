import { describe, expect, it } from 'vitest';

import {
  LANE_LIFECYCLE_PHASES,
  LaneLifecycleEventSchema,
  LaneLifecyclePhaseSchema,
  LaneLifecycleStatusSchema,
  RepositoryLaneLifecycleEventSchema,
} from './lifecycle.js';

const baseEvent = {
  ts: '2026-08-19T00:00:00.000Z',
  laneId: 'lane-1',
  issueId: '591',
  phase: 'plan',
  status: 'started',
  detail: 'plan started',
  worktreePath: '/tmp/worktree',
};

describe('lane lifecycle schemas', () => {
  it('parses a fully-populated event with every phase and status', () => {
    expect(LaneLifecycleEventSchema.parse(baseEvent)).toEqual(baseEvent);
    for (const phase of LANE_LIFECYCLE_PHASES) {
      expect(LaneLifecycleEventSchema.parse({ ...baseEvent, phase }).phase).toBe(phase);
      expect(LaneLifecyclePhaseSchema.parse(phase)).toBe(phase);
    }
    for (const status of ['started', 'progress', 'done', 'failed'] as const) {
      expect(LaneLifecycleEventSchema.parse({ ...baseEvent, status }).status).toBe(status);
    }
  });

  it.each<Record<string, unknown>>([{ phase: 'deploy' }, { status: 'queued' }, { worktreePath: undefined }])(
    'LaneLifecycleEventSchema rejects %j',
    (patch) => {
      expect(() => LaneLifecycleEventSchema.parse({ ...baseEvent, ...patch })).toThrow();
    },
  );

  it('RepositoryLaneLifecycleEventSchema requires a non-empty repo', () => {
    expect(RepositoryLaneLifecycleEventSchema.parse({ ...baseEvent, repo: 'on-par/software-factory' }).repo).toBe(
      'on-par/software-factory',
    );
    expect(() => RepositoryLaneLifecycleEventSchema.parse(baseEvent)).toThrow();
    expect(() => RepositoryLaneLifecycleEventSchema.parse({ ...baseEvent, repo: '' })).toThrow();
  });

  it('LaneLifecycleStatusSchema rejects a non-string value', () => {
    expect(() => LaneLifecycleStatusSchema.parse(42)).toThrow();
  });
});

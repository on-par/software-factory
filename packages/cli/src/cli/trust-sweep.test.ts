import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { getFactoryPaths, readEvents } from '@on-par/factory-core';
import { createTempDirs } from '@on-par/factory-core/testing';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { runEndOfRunTrustSweep, TRUST_SWEEP_NOOP_MESSAGE } from './trust-sweep.js';

const RUN_START = '2026-10-17T10:00:00.000Z';
const DURING = '2026-10-17T10:05:00.000Z';

const tmp = createTempDirs();
let root: string;
let paths: ReturnType<typeof getFactoryPaths>;

beforeEach(() => {
  root = tmp.makeSync('trust-sweep-cli-');
  paths = getFactoryPaths(root, join(root, '.factory'));
  mkdirSync(paths.state, { recursive: true });
});
afterEach(() => tmp.cleanup());

function writeEvents(...events: Array<{ type: string; ts: string; issue?: string }>): void {
  const lines = events.map((e) => JSON.stringify({ issue: '1', msg: '', ...e }));
  writeFileSync(paths.events, `${lines.join('\n')}\n`);
}

function runtime(result: { partial: boolean; error: string | null } = { partial: false, error: null }) {
  return { recordTrustOutcomes: vi.fn(async () => result) };
}

const loggedOfType = (type: string) => readEvents(paths.events).filter((e) => e.type === type);

describe('runEndOfRunTrustSweep', () => {
  it('skips a no-op run (claim/release/pause only) without touching GitHub and logs why', async () => {
    writeEvents(
      { type: 'merged', ts: '2026-10-17T09:00:00.000Z' },
      { type: 'lane-start', ts: DURING },
      { type: 'lane-paused', ts: DURING },
      { type: 'parked', ts: DURING },
      { type: 'run-done', ts: DURING },
    );
    const rt = runtime();
    await runEndOfRunTrustSweep(paths, 'factory', RUN_START, rt);
    expect(loggedOfType('trust-sweep')).toEqual([]);
    expect(loggedOfType('trust-sweep-skipped').map((e) => e.msg)).toEqual([TRUST_SWEEP_NOOP_MESSAGE]);
  });

  it('records trust outcomes after a run that opened a PR', async () => {
    writeEvents({ type: 'pr_opened', ts: DURING });
    const rt = runtime();
    await runEndOfRunTrustSweep(paths, 'factory', RUN_START, rt);
    expect(loggedOfType('trust-sweep').map((e) => e.msg)).toEqual([
      `trust outcomes recorded to ${paths.classifierOutcomes} and ${paths.tierDemotions}`,
    ]);
    expect(loggedOfType('warn')).toEqual([]);
  });

  it('warns when the GitHub reconstruction was partial', async () => {
    writeEvents({ type: 'merged', ts: DURING });
    const rt = runtime({ partial: true, error: 'PR sweep skipped: GitHub REST core budget low' });
    await runEndOfRunTrustSweep(paths, 'factory', RUN_START, rt);
    expect(loggedOfType('warn').map((e) => e.msg)).toEqual([
      'trust outcome sweep partial: GitHub human-event reconstruction failed: PR sweep skipped: GitHub REST core budget low',
    ]);
    expect(loggedOfType('trust-sweep')).toHaveLength(1);
  });

  it('logs and swallows a failure', async () => {
    writeEvents({ type: 'landed', ts: DURING });
    const rt = runtime();
    rt.recordTrustOutcomes.mockRejectedValueOnce(new Error('disk full'));
    await runEndOfRunTrustSweep(paths, 'factory', RUN_START, rt);
    expect(loggedOfType('warn').map((e) => e.msg)).toEqual(['trust outcome sweep failed: disk full']);
  });
});

import { readEvents } from '@on-par/factory-core';
import { logEvent, runProducedPrOrMerge } from '@on-par/factory-core/internal';

import type { RunRuntime } from './run.js';

export const TRUST_SWEEP_NOOP_MESSAGE = 'trust outcome sweep skipped: this run opened no PR and merged nothing';

export async function runEndOfRunTrustSweep(
  paths: { events: string; classifierOutcomes: string; tierDemotions: string },
  branchPrefix: string,
  runStartedAt: string,
  rt: Pick<RunRuntime, 'recordTrustOutcomes'>,
): Promise<void> {
  try {
    const events = readEvents(paths.events, { includeSegments: true });
    if (!runProducedPrOrMerge(events, runStartedAt)) {
      logEvent(paths.events, 'trust-sweep-skipped', 'all', TRUST_SWEEP_NOOP_MESSAGE);
      return;
    }
    const result = await rt.recordTrustOutcomes(events, branchPrefix);
    if (result.partial) {
      logEvent(
        paths.events,
        'warn',
        'all',
        `trust outcome sweep partial: GitHub human-event reconstruction failed: ${result.error}`,
      );
    }
    logEvent(
      paths.events,
      'trust-sweep',
      'all',
      `trust outcomes recorded to ${paths.classifierOutcomes} and ${paths.tierDemotions}`,
    );
  } catch (err: any) {
    logEvent(paths.events, 'warn', 'all', `trust outcome sweep failed: ${err.message}`);
  }
}

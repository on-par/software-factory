import { describe, expect, it } from 'vitest';

import { superviseLoop } from './index.js';

describe('superviseLoop', () => {
  function stopHarness(marker: { source: 'manual' | 'usage-watchdog' | 'unknown'; at: string }) {
    const lines: string[] = [];
    const events: Array<[string, string | number, string]> = [];
    let runQueueCalls = 0;
    let stopPresent = false;
    let waitPolls = 0;
    const run = () =>
      superviseLoop({
        pollMs: 1000,
        stopFile: '/repo/.factory/STOP',
        eventsFile: '/repo/.factory/events.ndjson',
        pathExists: () => {
          if (stopPresent && waitPolls >= 3) stopPresent = false;
          return stopPresent;
        },
        readStopMarker: () => (stopPresent ? marker : null),
        sleep: async () => {
          waitPolls++;
        },
        emitEvent: (_eventsFile: string, type: string, issue: string | number, msg: string) => {
          events.push([type, issue, msg]);
        },
        writeLine: (line) => lines.push(line),
        runQueue: async () => {
          runQueueCalls++;
          if (runQueueCalls === 1) stopPresent = true;
        },
      });
    return { run, lines, events, runs: () => runQueueCalls, polls: () => waitPolls };
  }

  it('waits out a manual STOP set mid-run, then runs the queue again', async () => {
    const h = stopHarness({ source: 'manual', at: '2026-01-01T00:00:00.000Z' });
    await h.run();
    expect(h.polls()).toBe(3);
    expect(h.runs()).toBe(2);
    expect(
      h.lines.filter((l) => l.includes('STOP set by manual at 2026-01-01T00:00:00.000Z; waiting for factory resume')),
    ).toHaveLength(1);
  });

  it('treats a leftover usage-watchdog STOP like any other STOP and waits for factory resume', async () => {
    const h = stopHarness({ source: 'usage-watchdog', at: '2026-01-01T00:00:00.000Z' });
    await h.run();
    expect(h.polls()).toBe(3);
    expect(h.runs()).toBe(2);
    expect(h.lines.some((l) => l.includes('STOP set by usage-watchdog'))).toBe(true);
  });

  it('emits one resumed event per cycle and ends with supervisor-done', async () => {
    const h = stopHarness({ source: 'unknown', at: '2026-01-01T00:00:00.000Z' });
    await h.run();
    expect(h.events.filter(([type]) => type === 'resumed').map(([, , msg]) => msg)).toEqual([
      'supervise cycle 1: starting run',
      'supervise cycle 2: starting run',
    ]);
    expect(h.events.at(-1)?.[0]).toBe('supervisor-done');
  });

  it('without an ingest dep, runs the queue once and exits when STOP is absent', async () => {
    const calls: string[] = [];

    await superviseLoop({
      pollMs: 1000,
      stopFile: '/repo/.factory/STOP',
      eventsFile: '/repo/.factory/events.ndjson',
      pathExists: () => false,
      readStopMarker: () => null,
      sleep: async () => {
        calls.push('sleep');
      },
      emitEvent: () => {},
      writeLine: () => {},
      runQueue: async () => {
        calls.push('runQueue');
      },
    });

    expect(calls).toEqual(['runQueue']);
  });

  it('with an ingest dep, polls again after runQueue while STOP stays absent, and logs appended counts', async () => {
    const calls: Array<[string, string?]> = [];
    let ingestCalls = 0;
    let runQueueCalls = 0;

    await expect(
      superviseLoop({
        pollMs: 1000,
        stopFile: '/repo/.factory/STOP',
        eventsFile: '/repo/.factory/events.ndjson',
        pathExists: () => false,
        readStopMarker: () => null,
        sleep: async () => {
          calls.push(['sleep']);
        },
        emitEvent: () => {},
        writeLine: (line) => calls.push(['writeLine', line]),
        runQueue: async () => {
          runQueueCalls++;
          calls.push(['runQueue']);
        },
        ingest: async () => {
          ingestCalls++;
          if (ingestCalls >= 3) throw new Error('stop the test loop');
          return ingestCalls === 1 ? 2 : 0;
        },
      }),
    ).rejects.toThrow('stop the test loop');

    expect(runQueueCalls).toBe(2);
    expect(calls.filter((c) => c[0] === 'sleep')).toHaveLength(2);
    expect(calls).toContainEqual(['writeLine', '[factory] supervise: auto-ingest appended 2 ready issue(s)']);
  });
});

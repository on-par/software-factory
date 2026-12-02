import { describe, expect, it } from 'vitest';

import { checkRunEventStream, RunEventSchema } from './run-events.js';

const ts = '2026-12-01T00:00:00.000Z';
const sha = 'b'.repeat(64);

function started(seq: number, extra: Record<string, unknown> = {}) {
  return {
    v: 1,
    seq,
    ts,
    run: 'r1',
    kind: 'run.started',
    data: {
      runner: { version: '0.0.0' },
      workflow: {
        id: 'default',
        name: 'Default',
        sha256: sha,
        source: 'bundled:default',
        steps: [{ id: 'build', kind: 'agent' }],
      },
      work: { issue: 7 },
      branch: 'b',
      baseSha: 'abc',
      ...extra,
    },
  };
}

function ev(seq: number, kind: string, data: Record<string, unknown>, step?: string) {
  return { v: 1, seq, ts, run: 'r1', kind, ...(step ? { step, attempt: 1 } : {}), data };
}

const finished = (seq: number, outcome = 'completed') =>
  ev(seq, 'run.finished', { outcome, durationMs: 5, totalUsd: 0 });

function ndjson(events: unknown[]): string {
  return `${events.map((e) => JSON.stringify(e)).join('\n')}\n`;
}

const goodRun = [
  started(1),
  ev(2, 'step.started', { kind: 'agent', label: 'Build' }, 'build'),
  ev(3, 'agent', { harness: 'stub', model: 'm', role: 'step', summary: 'ok' }, 'build'),
  ev(4, 'usage', { inputTokens: 1, outputTokens: 2, costUsd: 0.1, totalUsd: 0.1 }, 'build'),
  ev(5, 'gate.started', { gate: 'diff', type: 'diff' }, 'build'),
  ev(6, 'gate.finished', { gate: 'diff', type: 'diff', verdict: 'pass', durationMs: 1 }, 'build'),
  ev(7, 'step.finished', { ok: true, durationMs: 3 }, 'build'),
  ev(8, 'checkpoint', { ref: 'refs/x', sha: 'c', afterStep: 'build', stateFile: 's.json', reason: 'step' }, 'build'),
  ev(9, 'log', { level: 'info', message: 'hi' }),
  ev(10, 'artifact', { name: 'spec', path: '.factory/run/spec.md' }),
  ev(11, 'rework', { from: 'checks', target: 'build', round: 1, maxRounds: 3, gates: ['tests'] }, 'checks'),
  finished(12),
];

describe('RunEventSchema', () => {
  it('accepts every kind in a well-formed run', () => {
    for (const event of goodRun) expect(RunEventSchema.safeParse(event).success).toBe(true);
  });

  it('rejects unknown keys, a wrong version and an unknown outcome', () => {
    expect(RunEventSchema.safeParse({ ...goodRun[1], prompt: 'secret' }).success).toBe(false);
    expect(RunEventSchema.safeParse({ ...goodRun[1], v: 2 }).success).toBe(false);
    expect(RunEventSchema.safeParse(finished(1, 'shipped')).success).toBe(false);
    const failure = ev(1, 'step.finished', {
      ok: false,
      durationMs: 1,
      failure: { kind: 'rate_limit', message: 'x', resetAt: ts },
    });
    expect(RunEventSchema.safeParse(failure).success).toBe(true);
  });
});

describe('checkRunEventStream', () => {
  it('passes a gapless stream that starts and finishes once', () => {
    const report = checkRunEventStream(ndjson(goodRun));
    expect(report.errors).toEqual([]);
    expect(report.events).toHaveLength(12);
  });

  it('flags bad JSON, schema-invalid lines and an empty stream', () => {
    expect(checkRunEventStream('{nope\n').errors).toContain('line 1: not JSON');
    expect(checkRunEventStream(ndjson([{ v: 1 }])).errors[0]).toMatch(/^line 1:/);
    expect(checkRunEventStream('').errors).toEqual(['no events']);
  });

  it('flags seq gaps, a changed run id and a missing start or finish', () => {
    const gap = [started(1), finished(3)];
    expect(checkRunEventStream(ndjson(gap)).errors.join()).toMatch(/expected 2/);
    const runId = [started(1), { ...finished(2), run: 'other' }];
    expect(checkRunEventStream(ndjson(runId)).errors.join()).toMatch(/run id changed/);
    const noStart = [ev(1, 'log', { level: 'info', message: 'x' }), finished(2)];
    expect(checkRunEventStream(ndjson(noStart)).errors).toEqual(
      expect.arrayContaining(['seq 1: log outside a run segment', 'first event is not run.started']),
    );
    expect(checkRunEventStream(ndjson([started(1)])).errors).toContain('last event is not run.finished');
  });

  it('flags interleaved and unbalanced steps', () => {
    const nested = [
      started(1),
      ev(2, 'step.started', { kind: 'agent', label: 'a' }, 'a'),
      ev(3, 'step.started', { kind: 'agent', label: 'b' }, 'b'),
      ev(4, 'log', { level: 'warn', message: 'x' }, 'a'),
      ev(5, 'step.finished', { ok: true, durationMs: 1 }, 'a'),
      finished(6),
    ];
    const errors = checkRunEventStream(ndjson(nested)).errors.join('\n');
    expect(errors).toMatch(/step b started inside step a/);
    expect(errors).toMatch(/log for a interleaved into step b/);
    expect(errors).toMatch(/step.finished for a without its start/);
  });

  it('accepts a resumed segment after an interrupted or killed one, and rejects two terminal finishes', () => {
    const resumed = { resumedFrom: { step: 'build', seq: 2 } };
    const interrupted = [started(1), finished(2, 'interrupted'), started(3, resumed), finished(4)];
    expect(checkRunEventStream(ndjson(interrupted)).errors).toEqual([]);
    const killed = [
      started(1),
      ev(2, 'step.started', { kind: 'agent', label: 'a' }, 'a'),
      started(3, resumed),
      finished(4, 'pr-open'),
    ];
    expect(checkRunEventStream(ndjson(killed)).errors).toEqual([]);
    expect(checkRunEventStream(ndjson([started(1), started(2), finished(3)])).errors.join()).toMatch(/resumedFrom/);
    const twice = [started(1), finished(2), started(3, resumed), finished(4)];
    expect(checkRunEventStream(ndjson(twice)).errors).toContain('2 terminal run.finished events');
  });
});

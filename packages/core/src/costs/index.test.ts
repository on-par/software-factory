import { writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import { createTempDirs } from '../harness/temp-dir.js';
import type { CostEntry } from '../types/index.js';
import { aggregateCosts, formatCostTotal, readCostsFile } from './index.js';

const tmp = createTempDirs();

function mkdtemp(): string {
  return tmp.makeSync('factory-costs-');
}

afterEach(async () => {
  await tmp.cleanup();
});

describe('readCostsFile', () => {
  it('returns zero entries and zero skipped when the file is missing', () => {
    const dir = mkdtemp();
    expect(readCostsFile(join(dir, 'costs.jsonl'))).toEqual({ entries: [], skipped: 0 });
  });

  it('parses valid lines and counts malformed JSON and wrong-shape lines as skipped', () => {
    const dir = mkdtemp();
    const file = join(dir, 'costs.jsonl');
    const valid: CostEntry = {
      ts: '2026-07-10T11:30:00Z',
      issue: '61',
      task: 'build',
      model: 'claude-sonnet-5',
      inputTokens: 100,
      outputTokens: 50,
      cost: 0.01,
    };
    writeFileSync(
      file,
      [
        JSON.stringify(valid),
        'not valid json {{{',
        JSON.stringify({ ts: '2026-07-10T11:31:00Z', task: 'build', cost: 'not-a-number' }),
      ].join('\n') + '\n',
    );

    const result = readCostsFile(file);
    expect(result.entries).toEqual([valid]);
    expect(result.skipped).toBe(2);
  });

  it('handles a trailing newline without producing a phantom skipped line', () => {
    const dir = mkdtemp();
    const file = join(dir, 'costs.jsonl');
    const valid: CostEntry = {
      ts: '2026-07-10T11:30:00Z',
      issue: '61',
      task: 'build',
      model: 'claude-sonnet-5',
      inputTokens: 100,
      outputTokens: 50,
      cost: 0.01,
    };
    writeFileSync(file, JSON.stringify(valid) + '\n\n');
    expect(readCostsFile(file)).toEqual({ entries: [valid], skipped: 0 });
  });

  it('accepts sandboxRuntime/duration/reworkRoundCount without counting the row as skipped (#655)', () => {
    const dir = mkdtemp();
    const file = join(dir, 'costs.jsonl');
    const valid: CostEntry = {
      ts: '2026-07-10T11:30:00Z',
      issue: '61',
      task: 'build',
      model: 'claude-sonnet-5',
      inputTokens: 100,
      outputTokens: 50,
      cost: 0.01,
      sandboxRuntime: 'docker-sandbox',
      duration: 4200,
      reworkRoundCount: 1,
    };
    writeFileSync(file, JSON.stringify(valid) + '\n');
    expect(readCostsFile(file)).toEqual({ entries: [valid], skipped: 0 });
  });

  it('accepts workspaceBackend "worktree" or "disposable-docker" without counting the row as skipped (#1532)', () => {
    const dir = mkdtemp();
    const file = join(dir, 'costs.jsonl');
    const worktree: CostEntry = {
      ts: '2026-07-10T11:30:00Z',
      issue: '61',
      task: 'build',
      model: 'claude-sonnet-5',
      inputTokens: 100,
      outputTokens: 50,
      cost: 0.01,
      workspaceBackend: 'worktree',
    };
    const dockerBacked: CostEntry = { ...worktree, issue: '62', workspaceBackend: 'disposable-docker' };
    writeFileSync(file, [JSON.stringify(worktree), JSON.stringify(dockerBacked)].join('\n') + '\n');
    expect(readCostsFile(file)).toEqual({ entries: [worktree, dockerBacked], skipped: 0 });
  });

  it('counts a line with an unrecognized workspaceBackend value as skipped (#1532)', () => {
    const dir = mkdtemp();
    const file = join(dir, 'costs.jsonl');
    const invalid = {
      ts: '2026-07-10T11:30:00Z',
      issue: '61',
      task: 'build',
      model: 'claude-sonnet-5',
      inputTokens: 100,
      outputTokens: 50,
      cost: 0.01,
      workspaceBackend: 'host',
    };
    writeFileSync(file, JSON.stringify(invalid) + '\n');
    expect(readCostsFile(file)).toEqual({ entries: [], skipped: 1 });
  });

  it('counts a line with non-numeric token fields as skipped instead of admitting it for aggregation', () => {
    const dir = mkdtemp();
    const file = join(dir, 'costs.jsonl');
    const valid: CostEntry = {
      ts: '2026-07-10T11:30:00Z',
      issue: '61',
      task: 'build',
      model: 'claude-sonnet-5',
      inputTokens: 100,
      outputTokens: 50,
      cost: 0.01,
    };
    const corruptTokens = {
      ts: '2026-07-10T11:31:00Z',
      issue: '62',
      task: 'build',
      model: 'gpt-5',
      inputTokens: '1000',
      outputTokens: 50,
      cost: 0.01,
    };
    writeFileSync(file, [JSON.stringify(valid), JSON.stringify(corruptTokens)].join('\n') + '\n');

    const result = readCostsFile(file);
    expect(result.entries).toEqual([valid]);
    expect(result.skipped).toBe(1);
  });

  it('skips lines that parse to null or a non-object JSON value', () => {
    const dir = mkdtemp();
    const file = join(dir, 'costs.jsonl');
    writeFileSync(file, ['null', '42'].join('\n') + '\n');

    const result = readCostsFile(file);
    expect(result.entries).toEqual([]);
    expect(result.skipped).toBe(2);
  });

  it('accepts a line with a string failoverReason and skips one with a non-string failoverReason', () => {
    const dir = mkdtemp();
    const file = join(dir, 'costs.jsonl');
    const withReason: CostEntry = {
      ts: '2026-07-10T11:30:00Z',
      issue: '61',
      task: 'build',
      model: 'claude-sonnet-5',
      inputTokens: 100,
      outputTokens: 50,
      cost: 0.01,
      failoverReason: 'rate_limit',
    };
    const badReason = {
      ts: '2026-07-10T11:31:00Z',
      issue: '62',
      task: 'build',
      model: 'claude-sonnet-5',
      inputTokens: 100,
      outputTokens: 50,
      cost: 0.01,
      failoverReason: 404,
    };
    writeFileSync(file, [JSON.stringify(withReason), JSON.stringify(badReason)].join('\n') + '\n');

    const result = readCostsFile(file);
    expect(result.entries).toEqual([withReason]);
    expect(result.skipped).toBe(1);
  });

  it('accepts a line with a boolean estimated field and skips one with a non-boolean estimated field', () => {
    const dir = mkdtemp();
    const file = join(dir, 'costs.jsonl');
    const withEstimated: CostEntry = {
      ts: '2026-07-10T11:30:00Z',
      issue: '61',
      task: 'build',
      model: 'claude-sonnet-5',
      inputTokens: 100,
      outputTokens: 50,
      cost: 0.01,
      estimated: true,
    };
    const badEstimated = {
      ts: '2026-07-10T11:31:00Z',
      issue: '62',
      task: 'build',
      model: 'claude-sonnet-5',
      inputTokens: 100,
      outputTokens: 50,
      cost: 0.01,
      estimated: 'yes',
    };
    writeFileSync(file, [JSON.stringify(withEstimated), JSON.stringify(badEstimated)].join('\n') + '\n');

    const result = readCostsFile(file);
    expect(result.entries).toEqual([withEstimated]);
    expect(result.skipped).toBe(1);
  });

  it('accepts a line with all six telemetry fields and skips one with a non-numeric numTurns', () => {
    const dir = mkdtemp();
    const file = join(dir, 'costs.jsonl');
    const withTelemetry: CostEntry = {
      ts: '2026-07-10T11:30:00Z',
      issue: '61',
      task: 'build',
      model: 'claude-sonnet-5',
      inputTokens: 100,
      outputTokens: 50,
      cost: 0.01,
      rawInputTokens: 12,
      cacheReadTokens: 60,
      cacheCreationTokens: 28,
      numTurns: 7,
      durationMs: 60000,
      durationApiMs: 55000,
    };
    const badTelemetry = {
      ts: '2026-07-10T11:31:00Z',
      issue: '62',
      task: 'build',
      model: 'claude-sonnet-5',
      inputTokens: 100,
      outputTokens: 50,
      cost: 0.01,
      numTurns: 'seven',
    };
    writeFileSync(file, [JSON.stringify(withTelemetry), JSON.stringify(badTelemetry)].join('\n') + '\n');

    const result = readCostsFile(file);
    expect(result.entries).toEqual([withTelemetry]);
    expect(result.skipped).toBe(1);
  });
});

describe('aggregateCosts', () => {
  it('returns empty perIssue and zero totals for empty input', () => {
    expect(aggregateCosts([])).toEqual({
      perIssue: [],
      total: { inputTokens: 0, outputTokens: 0, cost: 0, unpricedCount: 0 },
    });
  });

  it('sums per-issue, nests per-model, and computes a grand total, preserving first-seen issue order', () => {
    const entries: CostEntry[] = [
      {
        ts: 't1',
        issue: '61',
        task: 'build',
        model: 'claude-sonnet-5',
        inputTokens: 100,
        outputTokens: 50,
        cost: 0.01,
      },
      { ts: 't2', issue: '62', task: 'plan', model: 'gpt-5', inputTokens: 200, outputTokens: 100, cost: 0.02 },
      { ts: 't3', issue: '61', task: 'check', model: 'claude-sonnet-5', inputTokens: 10, outputTokens: 5, cost: 0.001 },
      { ts: 't4', issue: '61', task: 'ship', model: 'claude-haiku-5', inputTokens: 1, outputTokens: 1, cost: 0.0001 },
    ];

    const summary = aggregateCosts(entries);

    expect(summary.perIssue.map((r) => r.issue)).toEqual(['61', '62']);

    const issue61 = summary.perIssue[0];
    expect(issue61.inputTokens).toBe(111);
    expect(issue61.outputTokens).toBe(56);
    expect(issue61.cost).toBeCloseTo(0.0111, 10);
    expect(issue61.perModel).toEqual([
      { model: 'claude-sonnet-5', inputTokens: 110, outputTokens: 55, cost: 0.011, unpricedCount: 0, tasks: 2 },
      { model: 'claude-haiku-5', inputTokens: 1, outputTokens: 1, cost: 0.0001, unpricedCount: 0, tasks: 1 },
    ]);

    const issue62 = summary.perIssue[1];
    expect(issue62).toEqual({
      issue: '62',
      inputTokens: 200,
      outputTokens: 100,
      cost: 0.02,
      unpricedCount: 0,
      perModel: [{ model: 'gpt-5', inputTokens: 200, outputTokens: 100, cost: 0.02, unpricedCount: 0, tasks: 1 }],
    });

    expect(summary.total.inputTokens).toBe(311);
    expect(summary.total.outputTokens).toBe(156);
    expect(summary.total.cost).toBeCloseTo(0.0311, 10);
  });

  it('defaults missing token fields to zero', () => {
    const entries = [{ ts: 't1', issue: '61', task: 'build', model: 'claude-sonnet-5', cost: 0.01 } as CostEntry];
    const summary = aggregateCosts(entries);
    expect(summary.perIssue[0].inputTokens).toBe(0);
    expect(summary.perIssue[0].outputTokens).toBe(0);
  });

  it('treats a missing cost as unpriced', () => {
    const entries = [{ ts: 't1', issue: '61', task: 'build', model: 'claude-sonnet-5' } as CostEntry];
    const summary = aggregateCosts(entries);
    expect(summary.perIssue[0].cost).toBeNull();
    expect(summary.total.cost).toBeNull();
    expect(summary.total.unpricedCount).toBe(1);
  });

  it('excludes unpriced rows from dollar sums but counts them and their tokens', () => {
    const entries: CostEntry[] = [
      { ts: 't1', issue: '61', task: 'build', model: 'a', inputTokens: 100, outputTokens: 50, cost: 0.02 },
      {
        ts: 't2',
        issue: '61',
        task: 'build',
        model: 'b',
        inputTokens: 10,
        outputTokens: 5,
        cost: null,
        unpriced: true,
      },
    ];
    const s = aggregateCosts(entries);
    expect(s.total).toEqual({ inputTokens: 110, outputTokens: 55, cost: 0.02, unpricedCount: 1 });
    expect(s.perIssue[0].cost).toBe(0.02);
    expect(s.perIssue[0].unpricedCount).toBe(1);
    expect(s.perIssue[0].perModel.map((m) => [m.model, m.cost, m.unpricedCount])).toEqual([
      ['a', 0.02, 0],
      ['b', null, 1],
    ]);
  });

  it('never reports $0 for an all-unpriced total', () => {
    const entries: CostEntry[] = [
      { ts: 't1', issue: '1', task: 'x', model: 'a', inputTokens: 1, outputTokens: 1, cost: null, unpriced: true },
      { ts: 't2', issue: '1', task: 'x', model: 'a', inputTokens: 1, outputTokens: 1, cost: null, unpriced: true },
    ];
    const s = aggregateCosts(entries);
    expect(s.total.cost).toBeNull();
    expect(formatCostTotal(s.total.cost, s.total.unpricedCount)).toBe('unknown (2 unpriced)');
  });

  it('aggregates legacy numeric rows with unpricedCount 0', () => {
    const s = aggregateCosts([
      { ts: 't1', issue: '1', task: 'x', model: 'a', inputTokens: 1, outputTokens: 1, cost: 0 },
      { ts: 't2', issue: '1', task: 'x', model: 'a', inputTokens: 1, outputTokens: 1, cost: 0.5 },
    ]);
    expect(s.total).toEqual({ inputTokens: 2, outputTokens: 2, cost: 0.5, unpricedCount: 0 });
  });
});

describe('readCostsFile unpriced rows', () => {
  it('keeps legacy and unpriced rows and skips a non-boolean unpriced', () => {
    const dir = mkdtemp();
    const file = join(dir, 'costs.jsonl');
    const base = { ts: 't', issue: '1', task: 'build', model: 'm', inputTokens: 1, outputTokens: 1 };
    writeFileSync(
      file,
      [
        JSON.stringify({ ...base, cost: 0.1 }),
        JSON.stringify({ ...base, cost: null, unpriced: true }),
        JSON.stringify({ ...base, cost: null, unpriced: 'yes' }),
      ].join('\n') + '\n',
    );
    const r = readCostsFile(file);
    expect(r.entries).toHaveLength(2);
    expect(r.skipped).toBe(1);
  });
});

describe('formatCostTotal', () => {
  it('formats priced, unknown, mixed and custom digits', () => {
    expect(formatCostTotal(0.03, 0)).toBe('$0.0300');
    expect(formatCostTotal(null, 0)).toBe('unknown');
    expect(formatCostTotal(0.03, 1)).toBe('$0.0300 (1 unpriced)');
    expect(formatCostTotal(0.03, 0, 2)).toBe('$0.03');
  });
});

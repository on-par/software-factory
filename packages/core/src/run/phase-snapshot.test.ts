import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import { createTempDirs } from '../harness/temp-dir.js';
import { workKeyFromIssue } from '../work/work-key.js';
import type { RunPhaseSnapshot } from './phase-snapshot.js';
import {
  phaseSnapshotFile,
  readPhaseSnapshot,
  summarizeEvent,
  touchLastEvent,
  touchRunActivity,
  writePhaseSnapshot,
} from './phase-snapshot.js';

const dirs = createTempDirs();
afterEach(() => dirs.cleanup());

const T0 = '2026-09-08T00:00:00.000Z';
const snap = (over: Partial<RunPhaseSnapshot> = {}): RunPhaseSnapshot => ({
  issue: 1325,
  phase: 'check',
  updatedAt: T0,
  lastActivityAt: T0,
  ...over,
});
const newFile = () => phaseSnapshotFile(dirs.makeSync('phase-snapshot-runs-'), workKeyFromIssue(1325));
const persisted = (file: string) => JSON.parse(readFileSync(file, 'utf-8')) as RunPhaseSnapshot;

describe('run/phase-snapshot', () => {
  it('names the file issue-<n>.phase.json inside runsDir', () => {
    expect(phaseSnapshotFile('/tmp/runs', workKeyFromIssue(1325))).toBe('/tmp/runs/issue-1325.phase.json');
  });

  describe('writePhaseSnapshot / readPhaseSnapshot', () => {
    it('writes into a not-yet-created directory, overwrites, and round-trips with lastEvent', async () => {
      const file = phaseSnapshotFile(
        join(dirs.makeSync('phase-snapshot-runs-'), 'nested', 'runs'),
        workKeyFromIssue(1),
      );
      await writePhaseSnapshot(file, snap({ phase: 'plan' }));
      expect(persisted(file)).toEqual(snap({ phase: 'plan' }));
      const latest = snap({ phase: 'build', updatedAt: '2026-09-08T00:01:00.000Z', lastEvent: 'build: compiling' });
      await writePhaseSnapshot(file, latest);
      expect(await readPhaseSnapshot(file)).toEqual(latest);
    });

    it('ignores a non-string lastEvent instead of failing the whole read (#1327)', async () => {
      const file = newFile();
      writeFileSync(file, JSON.stringify({ ...snap(), lastEvent: 42 }));
      expect(await readPhaseSnapshot(file)).toEqual(snap());
    });

    it.each([
      ['malformed JSON', 'not json'],
      ['array JSON', '[]'],
      ['an invalid phase', JSON.stringify(snap({ phase: 'building' as RunPhaseSnapshot['phase'] }))],
      ['a pre-#1326 snapshot without lastActivityAt', JSON.stringify({ issue: 1, phase: 'check', updatedAt: T0 })],
    ])('returns null for %s', async (_name, body) => {
      const file = newFile();
      writeFileSync(file, body);
      await expect(readPhaseSnapshot(file)).resolves.toBeNull();
    });

    it('returns null for a missing file', async () => {
      await expect(readPhaseSnapshot(newFile())).resolves.toBeNull();
    });
  });

  describe('touchRunActivity / touchLastEvent', () => {
    it('touchRunActivity bumps only lastActivityAt; touchLastEvent sets and overwrites only lastEvent', async () => {
      const file = newFile();
      await writePhaseSnapshot(file, snap());
      await touchRunActivity(file, '2026-09-08T00:05:00.000Z');
      expect(persisted(file)).toEqual(snap({ lastActivityAt: '2026-09-08T00:05:00.000Z' }));
      await touchLastEvent(file, 'build: compiling');
      await touchLastEvent(file, 'build: tests passing');
      expect(persisted(file)).toEqual(
        snap({ lastActivityAt: '2026-09-08T00:05:00.000Z', lastEvent: 'build: tests passing' }),
      );
    });

    it('both are no-ops when no snapshot exists yet', async () => {
      const file = newFile();
      await expect(touchRunActivity(file, T0)).resolves.toBeUndefined();
      await expect(touchLastEvent(file, 'build: compiling')).resolves.toBeUndefined();
      await expect(readPhaseSnapshot(file)).resolves.toBeNull();
    });
  });

  describe('summarizeEvent (#1327)', () => {
    it('joins type and message, falls back to the bare type, and truncates with an ellipsis', () => {
      expect(summarizeEvent('build', 'starting build phase')).toBe('build: starting build phase');
      expect(summarizeEvent('router', '   ')).toBe('router');
      const summary = summarizeEvent('check', 'x'.repeat(300));
      expect(summary.length).toBe(200);
      expect(summary.endsWith('…')).toBe(true);
      expect(summary.startsWith('check: ')).toBe(true);
    });
  });

  describe('concurrent touches apply in call order (#1371)', () => {
    it('touchLastEvent: the last call wins even when fired back-to-back without awaiting', async () => {
      const file = newFile();
      writeFileSync(file, JSON.stringify(snap()));
      for (let round = 0; round < 10; round++) {
        await Promise.all(Array.from({ length: 6 }, (_, i) => touchLastEvent(file, `event ${round}-${i}`)));
        expect(persisted(file).lastEvent).toBe(`event ${round}-5`);
      }
    });

    it('touchRunActivity and touchLastEvent share the chain, so neither clobbers the other', async () => {
      const file = newFile();
      writeFileSync(file, JSON.stringify(snap()));
      await Promise.all([
        touchLastEvent(file, 'check: running checkers'),
        touchRunActivity(file, '2026-01-01T00:05:00.000Z'),
        touchLastEvent(file, 'check: all checkers passed'),
      ]);
      expect(persisted(file)).toMatchObject({
        lastEvent: 'check: all checkers passed',
        lastActivityAt: '2026-01-01T00:05:00.000Z',
      });
    });

    it('a failed touch does not block the next one on the same file', async () => {
      const file = newFile();
      await Promise.all([touchLastEvent(file, 'noop 1'), touchLastEvent(file, 'noop 2')]);
      writeFileSync(file, JSON.stringify(snap({ phase: 'plan' })));
      await touchLastEvent(file, 'plan: started');
      expect(persisted(file).lastEvent).toBe('plan: started');
    });

    it('a phase write fired after a touch cannot be regressed by that touch landing later', async () => {
      const file = newFile();
      const base = snap({ phase: 'plan' });
      writeFileSync(file, JSON.stringify(base));
      const later = '2026-01-01T00:10:00.000Z';
      await Promise.all([
        touchLastEvent(file, 'plan: done'),
        writePhaseSnapshot(file, { ...base, phase: 'build', updatedAt: later, lastActivityAt: later }),
        touchLastEvent(file, 'build: started'),
      ]);
      expect(persisted(file)).toMatchObject({ phase: 'build', lastActivityAt: later, lastEvent: 'build: started' });
    });
  });
});

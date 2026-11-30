import { existsSync, readdirSync } from 'node:fs';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { createTempDirs } from '../harness/temp-dir.js';
import {
  emptyPrSweepCache,
  parsePrSweepCache,
  prunePrSweepCache,
  readPrSweepCache,
  writePrSweepCache,
  type CachedPr,
} from './sweep-cache.js';

const PREFIXES = ['factory', 'ship-it'];

function cachedPr(number: number, updatedAt: string): CachedPr {
  return { number, issue: String(number), updatedAt, mergedAt: null, closedAt: null, mergeCommitSha: null };
}

const tmp = createTempDirs();
let dir: string;
beforeEach(() => {
  dir = tmp.makeSync('pr-sweep-cache-');
});
afterEach(() => tmp.cleanup());

describe('PR sweep cache', () => {
  it('round-trips through write and read, creating the state dir', () => {
    const path = join(dir, 'state', 'pr-sweep-cache.json');
    const cache = {
      ...emptyPrSweepCache('o/r', PREFIXES),
      cursor: '2026-10-17T00:00:00Z',
      listEtag: 'W/"abc"',
      lastSweepAt: '2026-10-17T01:00:00.000Z',
      prs: { '1': cachedPr(1, '2026-10-16T00:00:00Z') },
    };
    writePrSweepCache(path, cache);
    expect(readPrSweepCache(path, 'o/r', PREFIXES)).toEqual(cache);
    expect(readdirSync(join(dir, 'state'))).toEqual(['pr-sweep-cache.json']);
  });

  it('reads a missing file as an empty cache', () => {
    const path = join(dir, 'nope.json');
    expect(readPrSweepCache(path, 'o/r', PREFIXES)).toEqual(emptyPrSweepCache('o/r', PREFIXES));
    expect(existsSync(path)).toBe(false);
  });

  it('discards a cache built for another repo, other prefixes, another version, or that is not JSON', () => {
    const empty = emptyPrSweepCache('o/r', PREFIXES);
    const valid = { ...empty, cursor: 'x', prs: { '1': cachedPr(1, 'x') } };
    expect(parsePrSweepCache(JSON.stringify(valid), 'o/r', PREFIXES)).toEqual(valid);
    expect(parsePrSweepCache(JSON.stringify(valid), 'o/other', PREFIXES)).toEqual(
      emptyPrSweepCache('o/other', PREFIXES),
    );
    expect(parsePrSweepCache(JSON.stringify(valid), 'o/r', ['sf', ...PREFIXES])).toEqual(
      emptyPrSweepCache('o/r', ['sf', ...PREFIXES]),
    );
    expect(parsePrSweepCache(JSON.stringify({ ...valid, version: 0 }), 'o/r', PREFIXES)).toEqual(empty);
    expect(parsePrSweepCache(JSON.stringify({ ...valid, prs: null }), 'o/r', PREFIXES)).toEqual(empty);
    expect(parsePrSweepCache('null', 'o/r', PREFIXES)).toEqual(empty);
    expect(parsePrSweepCache('{oops', 'o/r', PREFIXES)).toEqual(empty);
  });

  it('drops non-string cursor fields', () => {
    const raw = { ...emptyPrSweepCache('o/r', PREFIXES), cursor: 5, listEtag: {}, lastSweepAt: [] };
    expect(parsePrSweepCache(JSON.stringify(raw), 'o/r', PREFIXES)).toMatchObject({
      cursor: null,
      listEtag: null,
      lastSweepAt: null,
    });
  });

  it('prunes to the newest-updated PRs past the cap', () => {
    const cache = {
      ...emptyPrSweepCache('o/r', PREFIXES),
      prs: {
        '1': cachedPr(1, '2026-10-01T00:00:00Z'),
        '2': cachedPr(2, '2026-10-03T00:00:00Z'),
        '3': cachedPr(3, '2026-10-02T00:00:00Z'),
      },
    };
    expect(Object.keys(prunePrSweepCache(cache, 2).prs).sort()).toEqual(['2', '3']);
    expect(prunePrSweepCache(cache, 3)).toBe(cache);
  });
});

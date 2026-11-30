import { readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';

import { ensureDir } from '../utils/index.js';
import type { PrDetails } from './human.js';

export const PR_SWEEP_CACHE_VERSION = 1;

export const PR_SWEEP_MAX_CACHED_PRS = 500;

export interface CachedPrDetails extends PrDetails {
  updatedAt: string;
  final: boolean;
}

export interface CachedPr {
  number: number;
  issue: string;
  updatedAt: string;
  mergedAt: string | null;
  closedAt: string | null;
  mergeCommitSha: string | null;
  details?: CachedPrDetails;
}

export interface PrSweepCache {
  version: typeof PR_SWEEP_CACHE_VERSION;
  repo: string;
  prefixes: string[];
  lastSweepAt: string | null;
  cursor: string | null;
  listEtag: string | null;
  prs: Record<string, CachedPr>;
}

export function emptyPrSweepCache(repo: string, prefixes: readonly string[]): PrSweepCache {
  return {
    version: PR_SWEEP_CACHE_VERSION,
    repo,
    prefixes: [...prefixes],
    lastSweepAt: null,
    cursor: null,
    listEtag: null,
    prs: {},
  };
}

export function parsePrSweepCache(text: string, repo: string, prefixes: readonly string[]): PrSweepCache {
  const empty = emptyPrSweepCache(repo, prefixes);
  let parsed: Partial<PrSweepCache>;
  try {
    parsed = JSON.parse(text) as Partial<PrSweepCache>;
  } catch {
    return empty;
  }
  if (
    parsed === null ||
    typeof parsed !== 'object' ||
    parsed.version !== PR_SWEEP_CACHE_VERSION ||
    parsed.repo !== repo ||
    !Array.isArray(parsed.prefixes) ||
    parsed.prefixes.join('\n') !== prefixes.join('\n') ||
    parsed.prs === null ||
    typeof parsed.prs !== 'object'
  ) {
    return empty;
  }
  return {
    ...empty,
    lastSweepAt: typeof parsed.lastSweepAt === 'string' ? parsed.lastSweepAt : null,
    cursor: typeof parsed.cursor === 'string' ? parsed.cursor : null,
    listEtag: typeof parsed.listEtag === 'string' ? parsed.listEtag : null,
    prs: parsed.prs,
  };
}

export function readPrSweepCache(path: string, repo: string, prefixes: readonly string[]): PrSweepCache {
  let text: string;
  try {
    text = readFileSync(path, 'utf-8');
  } catch {
    return emptyPrSweepCache(repo, prefixes);
  }
  return parsePrSweepCache(text, repo, prefixes);
}

export function prunePrSweepCache(cache: PrSweepCache, max = PR_SWEEP_MAX_CACHED_PRS): PrSweepCache {
  const entries = Object.entries(cache.prs);
  if (entries.length <= max) return cache;
  entries.sort(([, a], [, b]) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt));
  return { ...cache, prs: Object.fromEntries(entries.slice(0, max)) };
}

export function writePrSweepCache(path: string, cache: PrSweepCache): void {
  ensureDir(dirname(path));
  const tmp = `${path}.${process.pid}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(cache)}\n`);
  renameSync(tmp, path);
}

import { readFileSync } from 'node:fs';
import { readFile, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { afterEach, describe, expect, it } from 'vitest';

import type { ProviderOrder } from '../config/provider-order.js';
import { createTempDirs } from '../harness/temp-dir.js';
import { pickOrderedProvider } from '../run/provider-breaker-gate.js';

import {
  DEFAULT_CAP_PROBE_MS,
  formatBreakerRemaining,
  gateBuildOnBreaker,
  MAX_REPORTED_COOLDOWN_MS,
  parseResetCooldownMs,
  ProviderBreaker,
  reportedCooldownMs,
} from './breaker.js';
import { recordArgs } from '../test-support/recorders.js';

const tempDirs = createTempDirs();

afterEach(() => tempDirs.cleanup());

async function tmpFile(): Promise<string> {
  return join(await tempDirs.make('breaker-test-'), 'breaker.json');
}

function opencodeCapMessage(): string {
  const raw = readFileSync(
    fileURLToPath(new URL('../__fixtures__/opencode/error-usage-cap.jsonl', import.meta.url)),
    'utf8',
  );
  const event = raw
    .split('\n')
    .filter((line) => line.trim() !== '')
    .map((line) => JSON.parse(line) as { type: string; error?: { data?: { responseBody?: string } } })
    .find((e) => e.type === 'error');
  const body = JSON.parse(event?.error?.data?.responseBody ?? '{}') as { error?: { message?: string } };
  return body.error?.message ?? '';
}

describe('ProviderBreaker', () => {
  it('open reports wasOpen false first, true on a repeat in the window, false after expiry', async () => {
    const file = await tmpFile();
    let t = 1_000_000;
    const breaker = new ProviderBreaker(file, () => t);

    expect(await breaker.open('openai', 'usage_cap', 1000)).toEqual({ wasOpen: false });
    t += 500;
    expect(await breaker.open('openai', 'usage_cap', 1000)).toEqual({ wasOpen: true });
    t += 1000;
    expect(await breaker.open('openai', 'usage_cap', 1000)).toEqual({ wasOpen: false });
  });

  it('open stores cappedUntil and probeDue only when a cap is passed (#3337)', async () => {
    const file = await tmpFile();
    const breaker = new ProviderBreaker(file, () => 1_000_000);
    const cappedUntil = new Date(1_000_000 + 5000).toISOString();

    await breaker.open('a', 'usage_cap', 5000, { cappedUntil, probeDue: true });
    await breaker.open('b', 'usage_cap', 5000, { cappedUntil });
    await breaker.open('c', 'rate_limit', 5000);

    const { providers } = JSON.parse(await readFile(file, 'utf-8'));
    expect(providers.a).toMatchObject({ cappedUntil, probeDue: true });
    expect(providers.b.cappedUntil).toBe(cappedUntil);
    expect(providers.b).not.toHaveProperty('probeDue');
    expect(providers.c).not.toHaveProperty('cappedUntil');
    expect(providers.c).not.toHaveProperty('probeDue');
  });

  it('DEFAULT_CAP_PROBE_MS is one hour', () => {
    expect(DEFAULT_CAP_PROBE_MS).toBe(3_600_000);
  });

  it('reports open with remainingMs within the cooldown window', async () => {
    const file = await tmpFile();
    let t = 1_000_000;
    const breaker = new ProviderBreaker(file, () => t);

    await breaker.open('openai', 'usage_cap', 1_800_000);
    t += 100_000;

    const status = await breaker.status('openai');
    expect(status.open).toBe(true);
    if (status.open) {
      expect(status.entry.reason).toBe('usage_cap');
      expect(status.remainingMs).toBe(1_800_000 - 100_000);
    }
  });

  it('closes once after cooldown expiry, prunes the file, and reports closed on a second call', async () => {
    const file = await tmpFile();
    let t = 0;
    const breaker = new ProviderBreaker(file, () => t);

    await breaker.open('openai', 'usage_cap', 1_800_000);
    t = 1_800_001;

    const firstStatus = await breaker.status('openai');
    expect(firstStatus).toEqual({
      open: false,
      justClosed: { reason: 'usage_cap', openedAt: expect.any(String), cooldownMs: 1_800_000 },
      closeCause: 'cooldown',
    });

    const secondStatus = await breaker.status('openai');
    expect(secondStatus).toEqual({ open: false });
  });

  it('refreshes openedAt when re-opening an already-open provider', async () => {
    const file = await tmpFile();
    let t = 0;
    const breaker = new ProviderBreaker(file, () => t);

    await breaker.open('openai', 'usage_cap', 1_800_000);
    t = 500_000;
    await breaker.open('openai', 'usage_cap', 1_800_000);

    const status = await breaker.status('openai');
    expect(status.open).toBe(true);
    if (status.open) expect(status.remainingMs).toBe(1_800_000);
  });

  it.each([false, true])('treats a missing or corrupt (%s) file as closed', async (corrupt) => {
    const file = await tmpFile();
    if (corrupt) await writeFile(file, 'not json{{{');
    const breaker = new ProviderBreaker(file);
    expect(await breaker.status('openai')).toEqual({ open: false });
    expect(await breaker.list()).toEqual([]);
  });

  it('list() excludes expired entries and never rewrites the file', async () => {
    const file = await tmpFile();
    let t = 0;
    const breaker = new ProviderBreaker(file, () => t);
    await breaker.open('openai', 'usage_cap', 1_800_000);
    t = 900_000;

    const before = await readFile(file, 'utf-8');
    const list = await breaker.list();
    expect(list).toEqual([
      { provider: 'openai', reason: 'usage_cap', openedAt: expect.any(String), remainingMs: 900_000 },
    ]);
    const after = await readFile(file, 'utf-8');
    expect(after).toBe(before);

    t = 1_800_001;
    const expiredList = await breaker.list();
    expect(expiredList).toEqual([]);
    const stillAfter = await readFile(file, 'utf-8');
    expect(stillAfter).toBe(before);
  });
});

describe('gateBuildOnBreaker', () => {
  it.each([
    [
      100_000,
      true,
      [['provider_breaker_skip', expect.stringMatching(/breaker open for openai \(usage_cap\).*29m remaining/)]],
    ],
    [
      1_800_001,
      false,
      [['provider_breaker_close', 'breaker closed for openai (cooldown) — codex workers eligible again']],
    ],
    [null, false, []],
  ] as const)('at t=%s blocks codex=%s with the matching logs', async (at, blocked, expected) => {
    let t = 0;
    const breaker = new ProviderBreaker(await tmpFile(), () => t);
    if (at !== null) {
      await breaker.open('openai', 'usage_cap', 1_800_000);
      t = at;
    }
    const logs: Array<[string, string]> = [];
    const result = await gateBuildOnBreaker({
      breaker,
      providers: ['openai'],
      log: (type, msg) => logs.push([type, msg]),
    });

    expect(result.codexBlocked).toBe(blocked);
    expect(logs).toEqual(expected);
  });
});

describe('parseResetCooldownMs', () => {
  const oct31 = Date.parse('2026-10-31T00:00:00Z');
  const buf = 2 * 60_000;

  it('parses the recorded OpenCode Go usage-cap fixture message to its reset instant, then null once past', () => {
    const msg = opencodeCapMessage();
    expect(msg).toContain('resets at 2026-11-01T00:00:00Z');
    expect(parseResetCooldownMs(msg, undefined, oct31)).toBe(Date.parse('2026-11-01T00:00:00Z') - oct31 + buf);
    expect(parseResetCooldownMs(msg, 0, oct31)).toBe(86_400_000);
    expect(parseResetCooldownMs(msg, undefined, Date.parse('2026-11-02T00:00:00Z'))).toBeNull();
  });

  it.each([
    ['Resets in 1hr 30min.', 0, 90 * 60_000],
    ['Resets in 1hr 30min.', undefined, 90 * 60_000 + buf],
    [
      'AI_APICallError: Weekly usage limit reached. Resets in 3hr 17min. To continue using this model now, enable usage from your available balance: https://opencode.ai/workspace/wrk_x/go',
      undefined,
      (3 * 60 + 17) * 60_000 + buf,
    ],
    ['Weekly usage limit reached. Resets in 50min.', undefined, 50 * 60_000 + buf],
    ['Resets in 1hr 60min.', undefined, 120 * 60_000 + buf],
    ['Resets in 10min.', 0, 10 * 60_000],
    ['Your limit resets at 2026-11-01T00:00:00Z.', undefined, 86_520_000],
    ['Your limit RESETS AT 2026-11-01T00:00:00Z.', undefined, 86_520_000],
    ['Your limit resets at 2026-11-01T02:00:00+02:00.', undefined, 86_520_000],
    [`resets at ${new Date(oct31 + 90 * 24 * 60 * 60_000).toISOString()}`, undefined, MAX_REPORTED_COOLDOWN_MS],
    ['AI_APICallError: Service Unavailable', undefined, null],
    ['', undefined, null],
    ['Your quota resets in a little while.', undefined, null],
    ['resets at 2026-10-30T00:00:00Z', undefined, null],
    ['resets at 2026-10-31T00:00:00Z', undefined, null],
    ['resets at 2026-13-45T99:00:00Z', undefined, null],
    ['resets at 2026-11-01T00:00:00', undefined, null],
    ['resets at noon', undefined, null],
  ] as const)('parses %j (buffer %s) as %s', (text, buffer, expected) => {
    expect(parseResetCooldownMs(text, buffer, oct31)).toBe(expected);
  });
});

describe('reportedCooldownMs', () => {
  const now = Date.parse('2026-10-18T22:39:00Z');

  it('prefers a future resetAt plus the buffer, capped', () => {
    expect(reportedCooldownMs('2026-10-20T12:00:00.000Z', 'Resets in 1hr', now)).toBe(
      Date.parse('2026-10-20T12:02:00Z') - now,
    );
    expect(reportedCooldownMs('2099-01-01T00:00:00Z', undefined, now)).toBe(MAX_REPORTED_COOLDOWN_MS);
  });

  it('falls back to the detail hint, then null', () => {
    expect(reportedCooldownMs('2026-10-01T00:00:00Z', 'Resets in 1hr', now)).toBe(62 * 60_000);
    expect(reportedCooldownMs('garbage', 'nothing', now)).toBeNull();
    expect(reportedCooldownMs(undefined, undefined, now)).toBeNull();
  });
});

describe('auth entries (#3232)', () => {
  const HOUR = 3_600_000;

  it('stays open after 48h with an unchanged fingerprint and closes with creds_changed when it changes', async () => {
    const file = await tmpFile();
    let clock = Date.parse('2026-10-20T00:00:00Z');
    let fp = 'fp1';
    const breaker = new ProviderBreaker(file, () => clock, { fingerprint: () => fp });
    expect(await breaker.openUntilCredentialsChange('anthropic', 'local_auth')).toEqual({ wasOpen: false });
    clock += 48 * HOUR;
    const open = await breaker.status('anthropic');
    expect(open).toMatchObject({ open: true, remainingMs: Number.POSITIVE_INFINITY });
    expect(await breaker.list()).toEqual([
      expect.objectContaining({ provider: 'anthropic', until: 'credentials-change', remainingMs: Infinity }),
    ]);
    expect(await breaker.openUntilCredentialsChange('anthropic', 'local_auth')).toEqual({ wasOpen: true });

    fp = 'fp2';
    expect(await breaker.list()).toEqual([]);
    const closed = await breaker.status('anthropic');
    expect(closed).toMatchObject({ open: false, closeCause: 'creds_changed' });
    expect(await breaker.status('anthropic')).toEqual({ open: false });
    expect(JSON.parse(await readFile(file, 'utf-8')).providers).toEqual({});
  });

  it('isHeldUntilCredentialsChange reads without pruning, so status() still reports creds_changed once', async () => {
    const file = await tmpFile();
    let fp = 'fp1';
    const breaker = new ProviderBreaker(file, () => 5, { fingerprint: () => fp });
    expect(await breaker.isHeldUntilCredentialsChange('anthropic')).toBe(false);
    await breaker.openUntilCredentialsChange('anthropic', 'local_auth');
    expect(await breaker.isHeldUntilCredentialsChange('anthropic')).toBe(true);
    fp = 'fp2';
    expect(await breaker.isHeldUntilCredentialsChange('anthropic')).toBe(false);
    expect(await breaker.status('anthropic')).toMatchObject({ open: false, closeCause: 'creds_changed' });
  });

  it('stores only the fingerprint, no cooldown semantics', async () => {
    const file = await tmpFile();
    const breaker = new ProviderBreaker(file, () => 5, { fingerprint: () => 'abc' });
    await breaker.openUntilCredentialsChange('anthropic', 'local_auth');
    expect(JSON.parse(await readFile(file, 'utf-8')).providers.anthropic).toEqual({
      reason: 'local_auth',
      openedAt: new Date(5).toISOString(),
      cooldownMs: 0,
      until: 'credentials-change',
      credentialFingerprint: 'abc',
    });
  });

  it('closes an entry with no stored fingerprint, and maps a throwing fingerprint to <error>', async () => {
    const file = await tmpFile();
    const hand = new ProviderBreaker(file, () => 1, { fingerprint: () => 'x' });
    await hand.openUntilCredentialsChange('p', 'local_auth');
    const raw = JSON.parse(await readFile(file, 'utf-8'));
    delete raw.providers.p.credentialFingerprint;
    await writeFile(file, JSON.stringify(raw));
    expect(await hand.status('p')).toMatchObject({ open: false, closeCause: 'creds_changed' });

    const throwing = new ProviderBreaker(file, () => 1, {
      fingerprint: () => {
        throw new Error('nope');
      },
    });
    await throwing.openUntilCredentialsChange('p', 'local_auth');
    expect(JSON.parse(await readFile(file, 'utf-8')).providers.p.credentialFingerprint).toBe('<error>');
    expect((await throwing.status('p')).open).toBe(true);
  });

  it('reset removes the entry and returns it, or undefined when absent', async () => {
    const file = await tmpFile();
    const breaker = new ProviderBreaker(file, () => 1, { fingerprint: () => 'x' });
    expect(await breaker.reset('anthropic')).toBeUndefined();
    await breaker.openUntilCredentialsChange('anthropic', 'local_auth');
    expect(await breaker.reset('anthropic')).toMatchObject({ until: 'credentials-change' });
    expect(await breaker.status('anthropic')).toEqual({ open: false });
  });

  it('closes on a real fingerprint when the auth file content changes', async () => {
    const dir = dirname(await tmpFile());
    const authFile = join(dir, '.credentials.json');
    const { credentialFingerprint } = await import('./credential-fingerprint.js');
    const fingerprint = (p: string) =>
      credentialFingerprint(p, { env: { CLAUDE_CONFIG_DIR: dir }, homedir: () => dir });
    await writeFile(authFile, 'one');
    const breaker = new ProviderBreaker(await tmpFile(), () => 1, { fingerprint });
    await breaker.openUntilCredentialsChange('anthropic', 'local_auth');
    expect((await breaker.status('anthropic')).open).toBe(true);
    await writeFile(authFile, 'two');
    expect(await breaker.status('anthropic')).toMatchObject({ open: false, closeCause: 'creds_changed' });
  });

  it('formatBreakerRemaining handles finite and infinite input', () => {
    expect(formatBreakerRemaining(90_000)).toBe('2m remaining');
    expect(formatBreakerRemaining(Number.POSITIVE_INFINITY)).toBe('until credentials change');
  });

  it('gateBuildOnBreaker logs the close cause and an until-credentials skip', async () => {
    const breaker = new ProviderBreaker(await tmpFile(), () => 1, { fingerprint: () => 'x' });
    await breaker.openUntilCredentialsChange('anthropic', 'local_auth');
    const logs: Array<{ type: string; msg: string; extra?: unknown }> = [];
    const log = (type: string, msg: string, extra?: unknown) => logs.push({ type, msg, extra });
    await gateBuildOnBreaker({ breaker, providers: ['anthropic'], log });
    expect(logs[0].msg).toContain('until credentials change');
    await breaker.reset('anthropic');
    let clock = 0;
    const timed = new ProviderBreaker(await tmpFile(), () => clock);
    await timed.open('openai', 'rate_limit', 1);
    clock = 5000;
    await gateBuildOnBreaker({ breaker: timed, providers: ['openai'], log });
    expect(logs[1]).toMatchObject({
      type: 'provider_breaker_close',
      extra: { providerBreakerClose: { provider: 'openai', cause: 'cooldown' } },
    });
  });
});

describe('restore probe claim across lanes (#3339)', () => {
  const CAPPED_UNTIL = '2026-10-20T12:00:00.000Z';
  const T_0705 = Date.parse('2026-10-20T12:05:00Z');

  async function lanes() {
    const file = await tmpFile();
    let t = T_0705 - 35 * 60_000;
    const a = new ProviderBreaker(file, () => t);
    const b = new ProviderBreaker(file, () => t);
    await a.open('anthropic', 'usage_cap', 30 * 60_000, { cappedUntil: CAPPED_UNTIL });
    t = T_0705;
    return { a, b };
  }

  it("two lanes sharing the breaker file at 07:05 CT run exactly one probe for claude's cappedUntil", async () => {
    const { a, b } = await lanes();
    const claims = await Promise.all([a.claimProbe('anthropic'), b.claimProbe('anthropic')]);
    expect([...claims].sort()).toEqual(['claimed', 'taken']);
    expect(await b.status('anthropic')).toMatchObject({ open: true, remainingMs: 0 });
    expect(await b.probeDue('anthropic')).toBeDefined();

    const { a: c, b: d } = await lanes();
    const { calls: probeCalls, fn: probe } = recordArgs(async () => {});
    const registryRef = { get: () => ({ provider: 'anthropic', harness: 'claude-cli' }) } as never;
    const order: ProviderOrder = { boss: [], worker: ['claude-w'], checker: [], triage: [] };
    await Promise.all(
      [c, d].map((breaker) =>
        pickOrderedProvider({ router: { registryRef }, breaker, probe }, order, 'build', new Set()),
      ),
    );
    expect(probeCalls).toHaveLength(1);
  });
});

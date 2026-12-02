import { writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { afterEach, describe, expect, it, vi } from 'vitest';

import { redactSecretValues, secretEnvValues } from '../support/redact.js';
import { createTempDirs } from '../support/temp-dirs.js';
import { FAKE_API_KEY, FAKE_OAUTH_TOKEN } from '../test-support/fake-agent.js';
import { ClaudeCliHarness } from './claude-cli.js';
import { CodexCliHarness } from './codex-cli.js';
import {
  CLAUDE_NO_CREDENTIAL,
  CLAUDE_NO_ENV_CREDENTIAL,
  claudeCredentials,
  claudeKeychainService,
  CODEX_NO_CREDENTIAL,
  codexCredentials,
  type CredentialProbes,
  SYSTEM_PROBES,
} from './credentials.js';
import { HarnessError } from './types.js';

const temps = createTempDirs();
afterEach(async () => {
  vi.unstubAllEnvs();
  await temps.cleanup();
});

const NOW = Date.parse('2026-12-01T00:00:00Z');
const HOUR = 60 * 60 * 1000;

interface FakeProbes extends CredentialProbes {
  calls: string[];
}

function probes(
  options: { platform?: NodeJS.Platform; files?: Record<string, string | Error>; passing?: string[] } = {},
): FakeProbes {
  const calls: string[] = [];
  const files = options.files ?? {};
  return {
    calls,
    platform: options.platform ?? 'linux',
    home: () => '/home/fixture',
    exists: (path) => path in files,
    read: (path) => {
      const value = files[path];
      if (value === undefined || value instanceof Error) throw value ?? new Error('missing');
      return value;
    },
    succeeds: (file, args) => {
      const line = [file, ...args].join(' ');
      calls.push(line);
      return (options.passing ?? []).some((prefix) => line.startsWith(prefix));
    },
    now: () => NOW,
  };
}

const CLAUDE_FILE = '/home/fixture/.claude/.credentials.json';
const CODEX_FILE = '/home/fixture/.codex/auth.json';

function oauthFile(oauth: Record<string, unknown>): Record<string, string> {
  return { [CLAUDE_FILE]: JSON.stringify({ claudeAiOauth: oauth }) };
}

function jwt(expSeconds: number): string {
  return `h.${Buffer.from(JSON.stringify({ exp: expSeconds })).toString('base64url')}.s`;
}

describe('claude-cli credentials follow software-factory precedence', () => {
  it('accepts CLAUDE_CODE_OAUTH_TOKEN alone, ANTHROPIC_API_KEY alone, and prefers ANTHROPIC_API_KEY when both are set', () => {
    const p = probes();
    expect(claudeCredentials({ CLAUDE_CODE_OAUTH_TOKEN: FAKE_OAUTH_TOKEN }, false, p)).toEqual({
      ready: true,
      credential: 'CLAUDE_CODE_OAUTH_TOKEN',
    });
    expect(claudeCredentials({ ANTHROPIC_API_KEY: FAKE_API_KEY }, true, p)).toEqual({
      ready: true,
      credential: 'ANTHROPIC_API_KEY',
    });
    const both = { ANTHROPIC_API_KEY: FAKE_API_KEY, CLAUDE_CODE_OAUTH_TOKEN: FAKE_OAUTH_TOKEN };
    expect(claudeCredentials(both, false, p)).toEqual({ ready: true, credential: 'ANTHROPIC_API_KEY' });
    expect(p.calls).toEqual([]);
  });

  it('ignores blank values and gives the software-factory message when nothing usable is set', () => {
    const p = probes();
    expect(claudeCredentials({ CLAUDE_CODE_OAUTH_TOKEN: '  ', ANTHROPIC_API_KEY: '' }, false, p)).toEqual({
      ready: false,
      problem: CLAUDE_NO_CREDENTIAL,
    });
  });

  it('needs an environment credential for a sub-agent step and never looks for a stored login there', () => {
    const p = probes({ platform: 'darwin', passing: ['security'] });
    expect(claudeCredentials({}, true, p)).toEqual({ ready: false, problem: CLAUDE_NO_ENV_CREDENTIAL });
    expect(p.calls).toEqual([]);
  });

  it('accepts a stored keychain login on macOS under the service name claude uses for the config dir', () => {
    const p = probes({ platform: 'darwin', passing: ['security find-generic-password'] });
    expect(claudeCredentials({}, false, p)).toEqual({ ready: true, credential: 'stored login' });
    expect(p.calls).toEqual(['security find-generic-password -s Claude Code-credentials']);
    expect(claudeCredentials({}, false, probes({ platform: 'linux', passing: ['security'] })).ready).toBe(false);
  });

  it('hashes the config dir into the keychain service name, with CLAUDE_SECURESTORAGE_CONFIG_DIR taking priority', () => {
    expect(claudeKeychainService({})).toBe('Claude Code-credentials');
    expect(claudeKeychainService({ CLAUDE_CONFIG_DIR: '' })).toBe('Claude Code-credentials');
    const custom = claudeKeychainService({ CLAUDE_CONFIG_DIR: '/a' });
    expect(custom).toMatch(/^Claude Code-credentials-[0-9a-f]{8}$/);
    expect(claudeKeychainService({ CLAUDE_CONFIG_DIR: '/b' })).not.toBe(custom);
    expect(claudeKeychainService({ CLAUDE_CONFIG_DIR: '/b', CLAUDE_SECURESTORAGE_CONFIG_DIR: '/a' })).toBe(custom);
    expect(claudeKeychainService({ CLAUDE_CONFIG_DIR: '/a', CLAUDE_SECURESTORAGE_CONFIG_DIR: '' })).toBe(
      'Claude Code-credentials',
    );
  });

  it('accepts a usable credentials file and rejects a missing, broken or expired one', () => {
    const ready = (files: Record<string, string | Error>, env: NodeJS.ProcessEnv = {}) =>
      claudeCredentials(env, false, probes({ files })).ready;
    expect(ready({})).toBe(false);
    expect(ready({ [CLAUDE_FILE]: new Error('EACCES') })).toBe(true);
    expect(ready({ [CLAUDE_FILE]: 'not json' })).toBe(false);
    expect(ready({ [CLAUDE_FILE]: 'null' })).toBe(false);
    expect(ready({ [CLAUDE_FILE]: '{}' })).toBe(true);
    expect(ready(oauthFile({ accessToken: 'a', expiresAt: NOW + HOUR }))).toBe(true);
    expect(ready(oauthFile({ accessToken: 'a', expiresAt: NOW - HOUR }))).toBe(false);
    expect(ready(oauthFile({ accessToken: 'a', expiresAt: NOW - HOUR, refreshToken: 'r' }))).toBe(true);
    expect(ready(oauthFile({ accessToken: 'a' }))).toBe(true);
    expect(ready(oauthFile({ accessToken: ' ' }))).toBe(false);
    expect(ready({ '/custom/.credentials.json': '{}' }, { CLAUDE_CONFIG_DIR: '/custom' })).toBe(true);
  });

  it('treats a probe that throws as no stored login', () => {
    const p = probes();
    p.exists = () => {
      throw new Error('boom');
    };
    expect(claudeCredentials({}, false, p)).toEqual({ ready: false, problem: CLAUDE_NO_CREDENTIAL });
  });
});

describe('codex-cli credentials follow software-factory precedence', () => {
  it('accepts CODEX_API_KEY without running codex', () => {
    const p = probes();
    expect(codexCredentials({ CODEX_API_KEY: FAKE_API_KEY }, p)).toEqual({ ready: true, credential: 'CODEX_API_KEY' });
    expect(p.calls).toEqual([]);
  });

  it('does not accept OPENAI_API_KEY alone, and gives the software-factory message', () => {
    const p = probes();
    expect(codexCredentials({ OPENAI_API_KEY: FAKE_API_KEY }, p)).toEqual({
      ready: false,
      problem: CODEX_NO_CREDENTIAL,
    });
    expect(p.calls).toEqual(['codex login status']);
  });

  it('accepts a codex login unless its stored session is unusable', () => {
    const ready = (files: Record<string, string | Error>, env: NodeJS.ProcessEnv = {}) =>
      codexCredentials(env, probes({ files, passing: ['codex login status'] }));
    expect(ready({})).toEqual({ ready: true, credential: 'codex login' });
    expect(ready({ [CODEX_FILE]: JSON.stringify({ OPENAI_API_KEY: 'k' }) }).ready).toBe(true);
    expect(ready({ [CODEX_FILE]: JSON.stringify({ tokens: { access_token: jwt(NOW / 1000 + 3600) } }) }).ready).toBe(
      true,
    );
    expect(ready({ [CODEX_FILE]: JSON.stringify({ tokens: { access_token: jwt(NOW / 1000 - 3600) } }) }).ready).toBe(
      false,
    );
    const refreshable = { tokens: { access_token: jwt(NOW / 1000 - 3600), refresh_token: 'r' } };
    expect(ready({ [CODEX_FILE]: JSON.stringify(refreshable) }).ready).toBe(true);
    expect(ready({ [CODEX_FILE]: JSON.stringify({ tokens: { access_token: 'opaque' } }) }).ready).toBe(true);
    expect(ready({ [CODEX_FILE]: JSON.stringify({ tokens: null }) }).ready).toBe(false);
    expect(ready({ [CODEX_FILE]: 'not json' }).ready).toBe(false);
    expect(ready({ '/codex-home/auth.json': '{}' }, { CODEX_HOME: '/codex-home' }).ready).toBe(false);
  });
});

describe('harness preflight and credential reporting', () => {
  it('fails the claude-cli and codex-cli preflight with failure kind auth when nothing usable is set', async () => {
    vi.stubEnv('CLAUDE_CODE_OAUTH_TOKEN', undefined);
    vi.stubEnv('ANTHROPIC_API_KEY', undefined);
    vi.stubEnv('CODEX_API_KEY', undefined);
    const base = { model: 'm', prompt: 'p', worktree: '.', timeoutMs: 1000, role: 'step', step: 's', specPath: 'x' };
    const claude = (await new ClaudeCliHarness(probes())
      .preflight({ ...base, role: 'step' })
      .catch((e: unknown) => e)) as HarnessError;
    expect(claude).toBeInstanceOf(HarnessError);
    expect(claude.failure).toEqual({ kind: 'auth', message: CLAUDE_NO_CREDENTIAL });
    const codex = (await new CodexCliHarness(probes())
      .preflight({ ...base, role: 'step' })
      .catch((e: unknown) => e)) as HarnessError;
    expect(codex.failure).toEqual({ kind: 'auth', message: CODEX_NO_CREDENTIAL });
    expect(
      await new CodexCliHarness(probes()).preflight({ ...base, role: 'step', env: { CODEX_API_KEY: 'k' } }),
    ).toEqual([]);
  });

  it('checks the environment the agent CLI will get: the process environment plus the request overlay', () => {
    vi.stubEnv('ANTHROPIC_API_KEY', undefined);
    vi.stubEnv('CLAUDE_CODE_OAUTH_TOKEN', FAKE_OAUTH_TOKEN);
    const harness = new ClaudeCliHarness(probes());
    expect(harness.credentials({})).toEqual({ ready: true, credential: 'CLAUDE_CODE_OAUTH_TOKEN' });
    expect(harness.credentials({ env: { ANTHROPIC_API_KEY: FAKE_API_KEY } })).toEqual({
      ready: true,
      credential: 'ANTHROPIC_API_KEY',
    });
  });

  it('redacts every harness credential by exact value', () => {
    const env = {
      CLAUDE_CODE_OAUTH_TOKEN: FAKE_OAUTH_TOKEN,
      ANTHROPIC_API_KEY: FAKE_API_KEY,
      CODEX_API_KEY: 'codex-fake-value',
    };
    expect(secretEnvValues(env)).toEqual(expect.arrayContaining(Object.values(env)));
    expect(redactSecretValues(`a ${FAKE_OAUTH_TOKEN} b ${FAKE_API_KEY} c codex-fake-value`, env)).toBe(
      'a <secret> b <secret> c <secret>',
    );
  });

  it('runs system probes without output and reports their exit status', async () => {
    const dir = await temps.make('agent-factory-probes-');
    const file = join(dir, 'f.txt');
    writeFileSync(file, 'x');
    const env = { PATH: process.env.PATH ?? '' };
    expect(SYSTEM_PROBES.succeeds('true', [], env)).toBe(true);
    expect(SYSTEM_PROBES.succeeds('false', [], env)).toBe(false);
    expect(SYSTEM_PROBES.read(file)).toBe('x');
    expect(SYSTEM_PROBES.exists(file)).toBe(true);
    expect(typeof SYSTEM_PROBES.home()).toBe('string');
    expect(SYSTEM_PROBES.now()).toBeGreaterThan(0);
  });
});

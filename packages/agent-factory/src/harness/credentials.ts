import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';

import { CLAUDE_CREDENTIAL_ENV, CODEX_CREDENTIAL_ENV } from '../support/credential-env.js';
import type { CredentialCheck } from './types.js';

export const CLAUDE_NO_CREDENTIAL = 'no ANTHROPIC_API_KEY, CLAUDE_CODE_OAUTH_TOKEN or stored login';
export const CLAUDE_NO_ENV_CREDENTIAL =
  'missing required environment: CLAUDE_CODE_OAUTH_TOKEN or ANTHROPIC_API_KEY (a step with sub-agents gets an empty config directory, so a stored login is not used)';
export const CODEX_NO_CREDENTIAL =
  'no CODEX_API_KEY or codex login; API billing: codex login --with-api-key; headless: codex login --device-auth';
export const STORED_LOGIN = 'stored login';
export const CODEX_LOGIN = 'codex login';

export interface CredentialProbes {
  platform: NodeJS.Platform;
  home: () => string;
  exists: (path: string) => boolean;
  read: (path: string) => string;
  succeeds: (file: string, args: readonly string[], env: NodeJS.ProcessEnv) => boolean;
  now: () => number;
}

const PROBE_TIMEOUT_MS = 10_000;

export const SYSTEM_PROBES: CredentialProbes = {
  platform: process.platform,
  home: homedir,
  exists: existsSync,
  read: (path) => readFileSync(path, 'utf8'),
  succeeds: (file, args, env) => {
    try {
      execFileSync(file, [...args], { env, stdio: 'ignore', timeout: PROBE_TIMEOUT_MS });
      return true;
    } catch {
      return false;
    }
  },
  now: Date.now,
};

const EXPIRY_SKEW_MS = 5 * 60 * 1000;
const KEYCHAIN_SERVICE = 'Claude Code-credentials';
const KEYCHAIN_HASH_CHARS = 8;

function present(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

function firstSet(env: NodeJS.ProcessEnv, names: readonly string[]): string | undefined {
  return names.find((name) => present(env[name]));
}

function sessionUsable(access: unknown, refresh: unknown, expiresAtMs: unknown, now: number): boolean {
  if (present(refresh)) return true;
  if (!present(access)) return false;
  return typeof expiresAtMs !== 'number' || expiresAtMs > now + EXPIRY_SKEW_MS;
}

function parsedObject(text: string): Record<string, unknown> | undefined {
  try {
    const value: unknown = JSON.parse(text);
    return typeof value === 'object' && value !== null ? (value as Record<string, unknown>) : undefined;
  } catch {
    return undefined;
  }
}

function storedFileUsable(
  path: string,
  probes: CredentialProbes,
  usable: (doc: Record<string, unknown>) => boolean,
): boolean {
  let text: string;
  try {
    text = probes.read(path);
  } catch {
    return true;
  }
  const doc = parsedObject(text);
  return doc !== undefined && usable(doc);
}

export function claudeKeychainService(env: NodeJS.ProcessEnv): string {
  const secure = env.CLAUDE_SECURESTORAGE_CONFIG_DIR;
  const dir = secure === undefined ? env.CLAUDE_CONFIG_DIR : secure;
  if (!dir) return KEYCHAIN_SERVICE;
  const hash = createHash('sha256').update(dir.normalize('NFC')).digest('hex');
  return `${KEYCHAIN_SERVICE}-${hash.slice(0, KEYCHAIN_HASH_CHARS)}`;
}

function claudeCredentialsFile(env: NodeJS.ProcessEnv, home: string): string {
  const dir = env.CLAUDE_CONFIG_DIR ? env.CLAUDE_CONFIG_DIR.normalize('NFC') : join(home, '.claude');
  return resolve(dir, '.credentials.json');
}

function claudeOauthUsable(doc: Record<string, unknown>, now: number): boolean {
  const oauth = doc.claudeAiOauth;
  if (typeof oauth !== 'object' || oauth === null) return true;
  const { accessToken, refreshToken, expiresAt } = oauth as Record<string, unknown>;
  return sessionUsable(accessToken, refreshToken, expiresAt, now);
}

function claudeStoredLogin(env: NodeJS.ProcessEnv, probes: CredentialProbes): boolean {
  try {
    const keychainArgs = ['find-generic-password', '-s', claudeKeychainService(env)];
    if (probes.platform === 'darwin' && probes.succeeds('security', keychainArgs, env)) return true;
    const file = claudeCredentialsFile(env, probes.home());
    if (!probes.exists(file)) return false;
    return storedFileUsable(file, probes, (doc) => claudeOauthUsable(doc, probes.now()));
  } catch {
    return false;
  }
}

function jwtExpiryMs(token: unknown): number | undefined {
  if (typeof token !== 'string') return undefined;
  try {
    const payload = parsedObject(Buffer.from(token.split('.')[1] ?? '', 'base64url').toString('utf8'));
    return typeof payload?.exp === 'number' ? payload.exp * 1000 : undefined;
  } catch {
    return undefined;
  }
}

function codexAuthUsable(doc: Record<string, unknown>, now: number): boolean {
  if (present(doc.OPENAI_API_KEY)) return true;
  const tokens = (typeof doc.tokens === 'object' && doc.tokens !== null ? doc.tokens : {}) as Record<string, unknown>;
  return sessionUsable(tokens.access_token, tokens.refresh_token, jwtExpiryMs(tokens.access_token), now);
}

function codexStoredLogin(env: NodeJS.ProcessEnv, probes: CredentialProbes): boolean {
  try {
    if (!probes.succeeds('codex', ['login', 'status'], env)) return false;
    const dir = env.CODEX_HOME?.trim() || join(probes.home(), '.codex');
    return storedFileUsable(join(dir, 'auth.json'), probes, (doc) => codexAuthUsable(doc, probes.now()));
  } catch {
    return false;
  }
}

export function claudeCredentials(
  env: NodeJS.ProcessEnv,
  isolated: boolean,
  probes: CredentialProbes = SYSTEM_PROBES,
): CredentialCheck {
  const name = firstSet(env, CLAUDE_CREDENTIAL_ENV);
  if (name !== undefined) return { ready: true, credential: name };
  if (isolated) return { ready: false, problem: CLAUDE_NO_ENV_CREDENTIAL };
  return claudeStoredLogin(env, probes)
    ? { ready: true, credential: STORED_LOGIN }
    : { ready: false, problem: CLAUDE_NO_CREDENTIAL };
}

export function codexCredentials(env: NodeJS.ProcessEnv, probes: CredentialProbes = SYSTEM_PROBES): CredentialCheck {
  const name = firstSet(env, CODEX_CREDENTIAL_ENV);
  if (name !== undefined) return { ready: true, credential: name };
  return codexStoredLogin(env, probes)
    ? { ready: true, credential: CODEX_LOGIN }
    : { ready: false, problem: CODEX_NO_CREDENTIAL };
}

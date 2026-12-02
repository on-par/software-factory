import { HARNESS_CREDENTIAL_ENV } from './credential-env.js';

const SECRET = '<secret>';

const SECRET_PATTERNS: ReadonlyArray<readonly [RegExp, string]> = [
  [/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z ]*PRIVATE KEY-----|$)/g, SECRET],
  [/\bgh[pousr]_[A-Za-z0-9]{20,}/g, SECRET],
  [/\bgithub_pat_[A-Za-z0-9_]{20,}/g, SECRET],
  [/\bsk-[A-Za-z0-9_-]{16,}/g, SECRET],
  [/\bAKIA[0-9A-Z]{16}/g, SECRET],
  [/\bxox[abprs]-[A-Za-z0-9-]{10,}/g, SECRET],
  [/\beyJ[\w-]+\.[\w-]+\.[\w-]+/g, SECRET],
  [/\b(authorization\s*[:=]\s*)(?:(?:basic|bearer|digest|token)\s+)?[^\s<]+/gi, `$1${SECRET}`],
  [/Bearer\s+[^\s<]+/g, `Bearer ${SECRET}`],
  [/\b(https?|ssh|git|ftp):\/\/[^\s/@]+@/gi, `$1://${SECRET}@`],
  [/\b(token|secret|password|passwd|api[_-]?key)(\s*[:=]\s*)[^\s<]+/gi, `$1$2${SECRET}`],
];

const COMMIT_SHA = /^[0-9a-f]{40}$/;
const KEY_RUN_MIN_CHARS = 32;
const RANDOM_SEGMENT_MIN_CHARS = 16;

function looksLikeKey(run: string): boolean {
  return /[A-Za-z]/.test(run) && /\d/.test(run);
}

function looksRandom(segment: string): boolean {
  return (
    segment.length >= RANDOM_SEGMENT_MIN_CHARS && /[A-Z]/.test(segment) && /[a-z]/.test(segment) && /\d/.test(segment)
  );
}

function looksLikePath(run: string): boolean {
  if (!run.includes('/') || /[+=]/.test(run)) return false;
  return run.split('/').every((segment) => segment.length < KEY_RUN_MIN_CHARS && !looksRandom(segment));
}

function redactKeyRun(run: string): string {
  return looksLikeKey(run) && !COMMIT_SHA.test(run) && !looksLikePath(run) ? SECRET : run;
}

const SECRET_ENV_NAME =
  /TOKEN|SECRET|PASSWORD|PASSWD|API_?KEY|CREDENTIAL|PRIVATE_KEY|AUTHORIZATION|WEBHOOK|(?:^|_)(?:O?AUTH|KEY|PAT|PASS|DSN)(?:_|$)/i;
const SECRET_ENV_MIN_CHARS = 8;

export function secretEnvValues(env: NodeJS.ProcessEnv): string[] {
  const values = Object.entries(env)
    .filter(([name]) => HARNESS_CREDENTIAL_ENV.includes(name) || SECRET_ENV_NAME.test(name))
    .filter(([, value]) => (value?.trim().length ?? 0) >= SECRET_ENV_MIN_CHARS)
    .map(([, value]) => (value ?? '').trim());
  return [...new Set(values)].sort((a, b) => b.length - a.length);
}

export function redactSecretValues(input: string, env: NodeJS.ProcessEnv = process.env): string {
  return secretEnvValues(env).reduce((text, value) => text.split(value).join(SECRET), input);
}

function redactKnownSecrets(input: string, env: NodeJS.ProcessEnv): string {
  const exact = redactSecretValues(input, env);
  return SECRET_PATTERNS.reduce((text, [pattern, replacement]) => text.replace(pattern, replacement), exact);
}

export function redactSecrets(input: string, env: NodeJS.ProcessEnv = process.env): string {
  return redactKnownSecrets(input, env).replace(/[A-Za-z0-9+/=_-]{32,}/g, redactKeyRun);
}

function withoutQuery(text: string): string {
  return text.replace(/[?#].*$/s, '');
}

const ENCODED_SECRET = encodeURI(SECRET);

export function redactUrl(input: string, env: NodeJS.ProcessEnv = process.env): string {
  const raw = redactSecretValues(input, env);
  let cleaned = raw;
  try {
    const url = new URL(raw);
    if (url.username === '' && url.password === '' && !/[?#]/.test(raw)) return redactKnownSecrets(raw, env);
    url.username = '';
    url.password = '';
    url.search = '';
    url.hash = '';
    cleaned = url.href.split(ENCODED_SECRET).join(SECRET);
  } catch {
    cleaned = withoutQuery(raw);
  }
  return redactKnownSecrets(cleaned, env);
}

export function redactPath(input: string, env: NodeJS.ProcessEnv = process.env): string {
  return redactKnownSecrets(input, env);
}

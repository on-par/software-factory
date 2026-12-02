const SECRET = '<secret>';

const SECRET_PATTERNS: ReadonlyArray<readonly [RegExp, string]> = [
  [/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z ]*PRIVATE KEY-----|$)/g, SECRET],
  [/gh[pousr]_[A-Za-z0-9]{20,}/g, SECRET],
  [/github_pat_[A-Za-z0-9_]{20,}/g, SECRET],
  [/sk-[A-Za-z0-9_-]{16,}/g, SECRET],
  [/AKIA[0-9A-Z]{16}/g, SECRET],
  [/xox[abprs]-[A-Za-z0-9-]{10,}/g, SECRET],
  [/eyJ[\w-]+\.[\w-]+\.[\w-]+/g, SECRET],
  [/Bearer\s+[^\s<]+/g, `Bearer ${SECRET}`],
  [/\b(https?|ssh|git|ftp):\/\/[^\s/@]+@/gi, `$1://${SECRET}@`],
  [/\b(token|secret|password|passwd|api[_-]?key|authorization)(\s*[:=]\s*)[^\s<]+/gi, `$1$2${SECRET}`],
];

function looksLikeKey(run: string): boolean {
  return /[A-Za-z]/.test(run) && /\d/.test(run);
}

const SECRET_ENV_NAME = /TOKEN|SECRET|PASSWORD|PASSWD|API_?KEY|CREDENTIAL|PRIVATE_KEY|AUTH/i;
const SECRET_ENV_MIN_CHARS = 8;

export function secretEnvValues(env: NodeJS.ProcessEnv): string[] {
  const values = Object.entries(env)
    .filter(([name, value]) => SECRET_ENV_NAME.test(name) && (value?.trim().length ?? 0) >= SECRET_ENV_MIN_CHARS)
    .map(([, value]) => (value ?? '').trim());
  return [...new Set(values)].sort((a, b) => b.length - a.length);
}

export function redactSecrets(input: string, env: NodeJS.ProcessEnv = process.env): string {
  const exact = secretEnvValues(env).reduce((text, value) => text.split(value).join(SECRET), input);
  const masked = SECRET_PATTERNS.reduce((text, [pattern, replacement]) => text.replace(pattern, replacement), exact);
  return masked.replace(/[A-Za-z0-9+/=_-]{32,}/g, (run) => (looksLikeKey(run) ? SECRET : run));
}

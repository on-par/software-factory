import { type ChildProcessWithoutNullStreams, spawn } from 'node:child_process';

export interface CommandResult {
  exitCode: number;
  stdout: string;
  stderr: string;
  timedOut: boolean;
  startFailed?: boolean;
}

export interface CommandOptions {
  cwd: string;
  timeoutMs: number;
  env?: NodeJS.ProcessEnv;
  stdin?: string;
  keepGithubToken?: boolean;
}

export const WITHHELD_ENV: readonly string[] = [
  'FACTORY_WORKFLOW_TOKEN',
  'FACTORY_WORKFLOW_JSON',
  'FACTORY_WORKFLOW_URL',
];
export const GITHUB_TOKEN_ENV: readonly string[] = ['GH_TOKEN', 'GITHUB_TOKEN'];

export function childEnv(
  base: NodeJS.ProcessEnv,
  extra: NodeJS.ProcessEnv = {},
  keepGithubToken = false,
): NodeJS.ProcessEnv {
  const dropFromBase = new Set([...WITHHELD_ENV, ...(keepGithubToken ? [] : GITHUB_TOKEN_ENV)]);
  const withheld = new Set(WITHHELD_ENV);
  return Object.fromEntries([
    ...Object.entries(base).filter(([name]) => !dropFromBase.has(name)),
    ...Object.entries(extra).filter(([name]) => !withheld.has(name)),
  ]);
}

const MAX_CAPTURE_CHARS = 4 * 1024 * 1024;
const active = new Set<number>();

function appendCapped(buffer: string, chunk: Buffer): string {
  const next = buffer + chunk.toString('utf8');
  return next.length > MAX_CAPTURE_CHARS ? next.slice(-MAX_CAPTURE_CHARS) : next;
}

function killGroup(pid: number | undefined): void {
  if (pid === undefined) return;
  try {
    process.kill(-pid, 'SIGKILL');
  } catch {
    try {
      process.kill(pid, 'SIGKILL');
    } catch {}
  }
}

export function killActiveCommands(): number {
  const pids = [...active];
  for (const pid of pids) killGroup(pid);
  active.clear();
  return pids.length;
}

export function runCommand(argv: readonly string[], options: CommandOptions): Promise<CommandResult> {
  const [file, ...args] = argv;
  return new Promise((resolve) => {
    let stdout = '';
    let stderr = '';
    let timedOut = false;
    let settled = false;
    let child: ChildProcessWithoutNullStreams;
    try {
      child = spawn(file, args, {
        cwd: options.cwd,
        env: childEnv(process.env, options.env, options.keepGithubToken === true),
        detached: true,
        stdio: ['pipe', 'pipe', 'pipe'],
      });
    } catch (err) {
      resolve({ exitCode: 127, stdout: '', stderr: (err as Error).message, timedOut: false, startFailed: true });
      return;
    }
    if (child.pid !== undefined) active.add(child.pid);
    const timer = setTimeout(() => {
      timedOut = true;
      killGroup(child.pid);
    }, options.timeoutMs);
    const settle = (exitCode: number, extra = '', startFailed = false): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (child.pid !== undefined) active.delete(child.pid);
      resolve({ exitCode, stdout, stderr: `${stderr}${extra}`, timedOut, ...(startFailed ? { startFailed } : {}) });
    };
    child.stdout.on('data', (chunk: Buffer) => {
      stdout = appendCapped(stdout, chunk);
    });
    child.stderr.on('data', (chunk: Buffer) => {
      stderr = appendCapped(stderr, chunk);
    });
    child.stdin.on('error', () => undefined);
    child.on('error', (err) => settle(127, err.message, child.pid === undefined));
    child.on('close', (code, signal) => settle(code ?? (signal === null ? 1 : 128)));
    child.stdin.end(options.stdin ?? '');
  });
}

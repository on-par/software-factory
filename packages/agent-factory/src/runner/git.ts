import { closeSync, mkdirSync, openSync, readFileSync, rmSync, writeSync } from 'node:fs';
import { devNull } from 'node:os';
import { join } from 'node:path';

import { runCommand } from '../support/exec.js';

export const RUN_SCRATCH_DIR = '.factory/run';
const GIT_TIMEOUT_MS = 120_000;

export class WorkflowGitError extends Error {
  constructor(args: readonly string[], detail: string) {
    super(`git ${args.join(' ')} failed: ${detail}`);
    this.name = 'WorkflowGitError';
  }
}

const NO_HOOKS = ['-c', `core.hooksPath=${devNull}`];

async function runGit(
  cwd: string,
  args: readonly string[],
  env: NodeJS.ProcessEnv | undefined,
  keepGithubToken: boolean,
): Promise<string> {
  const result = await runCommand(['git', ...NO_HOOKS, ...args], {
    cwd,
    timeoutMs: GIT_TIMEOUT_MS,
    env,
    keepGithubToken,
  });
  if (result.exitCode !== 0) throw new WorkflowGitError(args, (result.stderr || result.stdout).trim());
  return result.stdout.trim();
}

export function git(cwd: string, args: readonly string[], env?: NodeJS.ProcessEnv): Promise<string> {
  return runGit(cwd, args, env, false);
}

export function gitNetwork(cwd: string, args: readonly string[]): Promise<string> {
  return runGit(cwd, args, undefined, true);
}

export async function gitDir(cwd: string): Promise<string> {
  return git(cwd, ['rev-parse', '--absolute-git-dir']);
}

export async function excludeRunScratch(cwd: string): Promise<void> {
  const info = join(await gitDir(cwd), 'info');
  mkdirSync(info, { recursive: true });
  const fd = openSync(join(info, 'exclude'), 'a+');
  try {
    const current = readFileSync(fd, 'utf8');
    if (current.split('\n').includes(`/${RUN_SCRATCH_DIR}/`)) return;
    writeSync(fd, `${current.length > 0 && !current.endsWith('\n') ? '\n' : ''}/${RUN_SCRATCH_DIR}/\n`);
  } finally {
    closeSync(fd);
  }
}

export async function workingChanges(cwd: string): Promise<string[]> {
  const out = await git(cwd, ['status', '--porcelain', '--untracked-files=all']);
  return out.length === 0 ? [] : out.split('\n');
}

export async function changedSinceBase(cwd: string, baseSha: string): Promise<string[]> {
  const committed = await git(cwd, ['diff', '--name-only', baseSha, 'HEAD']);
  const names = new Set(committed.length === 0 ? [] : committed.split('\n'));
  for (const line of await workingChanges(cwd)) names.add(line.slice(3));
  return [...names];
}

export async function commitsAhead(cwd: string, baseSha: string): Promise<number> {
  return Number(await git(cwd, ['rev-list', '--count', `${baseSha}..HEAD`]));
}

async function identityArgs(cwd: string): Promise<string[]> {
  const email = await runCommand(['git', 'config', 'user.email'], { cwd, timeoutMs: GIT_TIMEOUT_MS });
  if (email.exitCode === 0 && email.stdout.trim().length > 0) return [];
  return ['-c', 'user.name=factory', '-c', 'user.email=factory@users.noreply.github.com'];
}

export async function commitAll(cwd: string, message: string): Promise<boolean> {
  if ((await workingChanges(cwd)).length === 0) return false;
  await git(cwd, ['add', '-A']);
  await git(cwd, [...(await identityArgs(cwd)), 'commit', '-m', message]);
  return true;
}

export async function snapshotCommit(cwd: string, message: string, scratchIndex: string): Promise<string> {
  rmSync(scratchIndex, { force: true });
  const env = { GIT_INDEX_FILE: scratchIndex };
  try {
    await git(cwd, ['read-tree', 'HEAD'], env);
    await git(cwd, ['add', '-A'], env);
    const tree = await git(cwd, ['write-tree'], env);
    return await git(cwd, [...(await identityArgs(cwd)), 'commit-tree', tree, '-p', 'HEAD', '-m', message]);
  } finally {
    rmSync(scratchIndex, { force: true });
  }
}

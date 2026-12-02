import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { DEPENDENCY_INSTALL_TIMEOUT_MS, dependencyInstallCommand } from '../support/detect-commands.js';
import { git } from './git.js';
import type { GateCommandRunner } from './ports.js';
import { runCommands } from './gates.js';

export type BaseVerdict = 'fails-on-base' | 'clean-on-base' | 'unknown';

export interface BaseCheckOptions {
  repoDir: string;
  baseSha: string;
  commands: readonly string[][];
  timeoutMs: number;
  run: GateCommandRunner;
  label?: string;
  env?: Record<string, string>;
  makeTempDir?: () => Promise<string>;
}

export async function commandsOnBase(options: BaseCheckOptions): Promise<{ verdict: BaseVerdict; summary: string }> {
  const parent = await (options.makeTempDir ?? (() => mkdtemp(join(tmpdir(), 'factory-workflow-base-'))))();
  const worktree = join(parent, 'base');
  try {
    await git(options.repoDir, ['worktree', 'add', '--detach', worktree, options.baseSha]);
  } catch (err) {
    await rm(parent, { recursive: true, force: true });
    return { verdict: 'unknown', summary: `could not check out the base commit: ${(err as Error).message}` };
  }
  try {
    const install = dependencyInstallCommand(worktree);
    if (install) {
      const installed = await runCommands([install], {
        label: 'dependency install',
        cwd: worktree,
        timeoutMs: DEPENDENCY_INSTALL_TIMEOUT_MS,
        run: options.run,
      });
      if (!installed.ok)
        return { verdict: 'unknown', summary: `dependency install failed on base: ${installed.summary}` };
    }
    const result = await runCommands(options.commands, {
      label: options.label ?? 'the command',
      cwd: worktree,
      timeoutMs: options.timeoutMs,
      run: options.run,
      ...(options.env ? { env: options.env } : {}),
    });
    if (result.startFailed)
      return { verdict: 'unknown', summary: `could not start on the base commit: ${result.summary}` };
    return result.ok
      ? { verdict: 'clean-on-base', summary: 'passes on the base commit' }
      : { verdict: 'fails-on-base', summary: `also fails on the base commit: ${result.summary}` };
  } finally {
    await git(options.repoDir, ['worktree', 'remove', '--force', worktree]).catch(() => undefined);
    await rm(parent, { recursive: true, force: true });
  }
}

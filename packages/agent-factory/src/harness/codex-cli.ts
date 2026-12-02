import { readFile } from 'node:fs/promises';
import { join } from 'node:path';

import { childEnv, runCommand } from '../support/exec.js';
import { createTempDirs } from '../support/temp-dirs.js';
import { codexCredentials, type CredentialProbes, SYSTEM_PROBES } from './credentials.js';
import { commandFailure } from './provider-failure.js';
import {
  type CodingHarness,
  type CredentialCheck,
  type CredentialRequest,
  HarnessError,
  type HarnessRequest,
  type HarnessResult,
} from './types.js';

export function codexArgv(request: HarnessRequest, outFile: string): string[] {
  return [
    'codex',
    'exec',
    '--model',
    request.model,
    ...(request.effort ? ['-c', `model_reasoning_effort=${request.effort}`] : []),
    '--sandbox',
    request.role === 'review' ? 'read-only' : 'workspace-write',
    '-c',
    'approval_policy=never',
    '-C',
    request.worktree,
    '-o',
    outFile,
    '-',
  ];
}

export class CodexCliHarness implements CodingHarness {
  readonly id = 'codex-cli';

  constructor(private readonly probes: CredentialProbes = SYSTEM_PROBES) {}

  credentials(request: CredentialRequest): CredentialCheck {
    return codexCredentials(childEnv(process.env, request.env), this.probes);
  }

  preflight(request: HarnessRequest): Promise<string[]> {
    const check = this.credentials(request);
    if (!check.ready) return Promise.reject(new HarnessError({ kind: 'auth', message: check.problem }));
    return Promise.resolve([]);
  }

  async run(request: HarnessRequest): Promise<HarnessResult> {
    const temps = createTempDirs();
    try {
      const outFile = join(await temps.make('agent-factory-codex-'), 'last-message.txt');
      const result = await runCommand(codexArgv(request, outFile), {
        cwd: request.worktree,
        timeoutMs: request.timeoutMs,
        stdin: request.prompt,
        ...(request.env ? { env: request.env } : {}),
      });
      if (result.timedOut || result.exitCode !== 0) {
        throw new HarnessError(commandFailure('codex', result, request.timeoutMs));
      }
      const output = await readFile(outFile, 'utf8').catch(() => result.stdout);
      return { output };
    } finally {
      await temps.cleanup();
    }
  }
}

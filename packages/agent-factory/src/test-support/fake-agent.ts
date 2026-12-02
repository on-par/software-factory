import { type ChildProcess, spawn } from 'node:child_process';
import { chmodSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { BIN_PATH } from './build-bin.js';

export const FAKE_CLAUDE_VERSION = '2.1.331';

export const HANGING_WORKFLOW = `schemaVersion: 1
id: hang
name: Hang in the build step
steps:
  - { id: plan, label: Plan, kind: agent, agent: { harness: claude-cli, model: claude-sonnet-5-5 }, prompt: { text: "PLAN" } }
  - { id: build, label: Build, kind: agent, agent: { harness: claude-cli, model: claude-sonnet-5-5 }, prompt: { text: "BUILD" } }
  - { id: checks, label: Checks, kind: checks, gates: [{ type: diff }] }
`;

export function writeFakeClaude(dir: string, version = FAKE_CLAUDE_VERSION): string {
  const bin = join(dir, 'claude');
  writeFileSync(
    bin,
    [
      '#!/bin/sh',
      `case " $* " in *" --version "*) echo "${version} (Claude Code)"; exit 0;; esac`,
      'prompt=$(cat)',
      'case "$prompt" in',
      '  BUILD*)',
      '    if [ -n "$FAKE_HANG" ]; then echo $$ > "$FAKE_AGENT_PID"; exec sleep 300; fi',
      '    echo built >> built.txt ;;',
      'esac',
      `printf '%s\\n' '{"type":"result","subtype":"success","is_error":false,"result":"done"}'`,
      '',
    ].join('\n'),
  );
  chmodSync(bin, 0o755);
  return dir;
}

export interface BinRun {
  child: ChildProcess;
  stdout: () => string;
  stderr: () => string;
  exited: Promise<{ code: number | null; signal: NodeJS.Signals | null }>;
}

export function spawnBin(args: readonly string[], cwd: string, env: NodeJS.ProcessEnv): BinRun {
  const child = spawn(process.execPath, [BIN_PATH, ...args], { cwd, env, stdio: ['ignore', 'pipe', 'pipe'] });
  let out = '';
  let err = '';
  child.stdout.on('data', (chunk: Buffer) => {
    out += chunk.toString('utf8');
  });
  child.stderr.on('data', (chunk: Buffer) => {
    err += chunk.toString('utf8');
  });
  const exited = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolveExit) => {
    child.on('close', (code, signal) => resolveExit({ code, signal }));
  });
  return { child, stdout: () => out, stderr: () => err, exited };
}

export async function waitUntil(check: () => boolean, timeoutMs = 20_000): Promise<boolean> {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    if (check()) return true;
    await new Promise((done) => setTimeout(done, 25));
  }
  return check();
}

export function processAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

export function readPid(file: string): number | undefined {
  if (!existsSync(file)) return undefined;
  const text = readFileSync(file, 'utf8').trim();
  return text.length > 0 ? Number(text) : undefined;
}

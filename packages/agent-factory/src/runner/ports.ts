import { runCommand } from '../support/exec.js';

export interface WorkflowPr {
  number: number;
  url: string;
}

export interface CiVerdict {
  verdict: 'pass' | 'fail';
  summary: string;
  detail: string;
}

export interface OpenPrInput {
  branch: string;
  base: string;
  title: string;
  body: string;
  draft: boolean;
}

export interface WorkflowGithub {
  openPr(input: OpenPrInput): Promise<WorkflowPr>;
  watchCi(input: { sha: string; timeoutMs: number; base?: string }): Promise<CiVerdict>;
  enableAutoMerge(pr: WorkflowPr): Promise<void>;
}

export interface CommandOutcome {
  exitCode: number;
  output: string;
  timedOut: boolean;
  startFailed?: boolean;
}

export interface GateCommandOptions {
  cwd: string;
  timeoutMs: number;
  env?: Record<string, string>;
}

export type GateCommandRunner = (argv: readonly string[], options: GateCommandOptions) => Promise<CommandOutcome>;

export type PushResult = { ok: true; sha: string } | { ok: false; reason: string };
export type BranchPusher = (cwd: string, branch: string) => Promise<PushResult>;

export const defaultGateCommandRunner: GateCommandRunner = async (argv, options) => {
  const result = await runCommand(argv, {
    cwd: options.cwd,
    timeoutMs: options.timeoutMs,
    ...(options.env ? { env: options.env } : {}),
  });
  return {
    exitCode: result.exitCode,
    output: `${result.stdout}${result.stderr}`,
    timedOut: result.timedOut,
    ...(result.startFailed ? { startFailed: true } : {}),
  };
};

import { existsSync, statSync } from 'node:fs';
import { relative, resolve } from 'node:path';

import type { GateVerdict } from '../contracts/run-events.js';
import {
  AUTO_COMMAND_GATES,
  COMMAND_GATE_ENV,
  WORKFLOW_TEMPLATE_VARIABLES,
  type WorkflowAgent,
} from '../contracts/workflow.js';

import { type AutoCommandGate, detectCommands } from '../support/detect-commands.js';
import { changedSinceBase } from './git.js';
import type { GateCommandRunner, WorkflowGithub, WorkflowPr } from './ports.js';
import type { ResolvedGate } from './resolver.js';
import { renderShellTemplate, renderTemplate, type TemplateVars } from './template.js';

export const DEFAULT_GATE_TIMEOUT_MINUTES = 30;
export const DEFAULT_CI_TIMEOUT_MINUTES = 60;
const DETAIL_TAIL_CHARS = 6000;
const ENV_VALUE_MAX_BYTES = 100 * 1024;

export interface GateResult {
  verdict: GateVerdict;
  summary: string;
  detail?: string;
  commands?: string[][];
}

export interface GateContext {
  repoDir: string;
  baseSha: string;
  baseBranch?: string;
  vars: TemplateVars;
  runCommand: GateCommandRunner;
  runReview: (agent: WorkflowAgent, prompt: string, timeoutMs: number) => Promise<string>;
  github?: WorkflowGithub;
  pr?: WorkflowPr;
  headSha: () => Promise<string>;
  remainingMs: () => number | undefined;
}

function tail(text: string): string {
  return text.length > DETAIL_TAIL_CHARS ? `...${text.slice(-DETAIL_TAIL_CHARS)}` : text;
}

function boundedMs(minutes: number, ctx: GateContext): number {
  const ms = minutes * 60_000;
  const remaining = ctx.remainingMs();
  return remaining === undefined ? ms : Math.max(1000, Math.min(ms, remaining));
}

function isAutoGate(name: string): name is AutoCommandGate {
  return (AUTO_COMMAND_GATES as readonly string[]).includes(name);
}

export function commandGateArgv(
  gate: Extract<ResolvedGate, { type: 'command' }>,
  repoDir: string,
  vars: TemplateVars,
): string[][] {
  if (gate.run !== 'auto') return [['sh', '-c', renderShellTemplate(gate.run, vars)]];
  return isAutoGate(gate.name) ? detectCommands(gate.name, repoDir) : [];
}

function capBytes(value: string, maxBytes: number): string {
  const bytes = Buffer.from(value, 'utf8');
  if (bytes.length <= maxBytes) return value;
  let end = maxBytes;
  while (end > 0 && (bytes[end] & 0xc0) === 0x80) end -= 1;
  return bytes.subarray(0, end).toString('utf8');
}

export function commandGateEnv(vars: TemplateVars): Record<string, string> {
  return Object.fromEntries(
    WORKFLOW_TEMPLATE_VARIABLES.map((name) => [COMMAND_GATE_ENV[name], capBytes(vars[name], ENV_VALUE_MAX_BYTES)]),
  );
}

export interface RunCommandsOptions {
  label: string;
  cwd: string;
  timeoutMs: number;
  run: GateCommandRunner;
  env?: Record<string, string>;
}

export async function runCommands(
  commands: readonly string[][],
  options: RunCommandsOptions,
): Promise<{ ok: boolean; summary: string; detail: string; startFailed?: boolean }> {
  for (const [index, argv] of commands.entries()) {
    const outcome = await options.run(argv, {
      cwd: options.cwd,
      timeoutMs: options.timeoutMs,
      ...(options.env ? { env: options.env } : {}),
    });
    if (outcome.exitCode !== 0 || outcome.timedOut) {
      const how = outcome.startFailed
        ? 'could not be started'
        : outcome.timedOut
          ? 'timed out'
          : `exited ${outcome.exitCode}`;
      const which = commands.length > 1 ? ` (command ${index + 1} of ${commands.length})` : '';
      return {
        ok: false,
        summary: `${options.label}${which} ${how}`,
        detail: `Command: ${argv.join(' ')}\n\n${tail(outcome.output)}`,
        ...(outcome.startFailed ? { startFailed: true } : {}),
      };
    }
  }
  return { ok: true, summary: `${options.label}: ${commands.length} command(s) passed`, detail: '' };
}

async function commandGate(gate: Extract<ResolvedGate, { type: 'command' }>, ctx: GateContext): Promise<GateResult> {
  const commands = commandGateArgv(gate, ctx.repoDir, ctx.vars);
  if (commands.length === 0) return { verdict: 'pass', summary: `no ${gate.name} command found; skipped` };
  const timeoutMs = boundedMs(gate.timeoutMinutes ?? DEFAULT_GATE_TIMEOUT_MINUTES, ctx);
  const result = await runCommands(commands, {
    label: gate.name,
    cwd: ctx.repoDir,
    timeoutMs,
    run: ctx.runCommand,
    env: commandGateEnv(ctx.vars),
  });
  return { verdict: result.ok ? 'pass' : 'fail', summary: result.summary, detail: result.detail, commands };
}

export function parseReviewVerdict(output: string): 'pass' | 'fail' | undefined {
  const matches = [...output.matchAll(/^\s*`?VERDICT:\s*(PASS|FAIL)`?\s*$/gim)];
  const last = matches.at(-1);
  return last === undefined ? undefined : last[1].toUpperCase() === 'PASS' ? 'pass' : 'fail';
}

async function reviewGate(gate: Extract<ResolvedGate, { type: 'review' }>, ctx: GateContext): Promise<GateResult> {
  const prompt = renderTemplate(gate.prompt.text, ctx.vars);
  const output = await ctx.runReview(gate.agent, prompt, boundedMs(DEFAULT_GATE_TIMEOUT_MINUTES, ctx));
  const verdict = parseReviewVerdict(output);
  if (verdict === undefined) return { verdict: 'fail', summary: 'review gave no VERDICT line', detail: tail(output) };
  return { verdict, summary: `review verdict ${verdict}`, detail: verdict === 'fail' ? tail(output) : '' };
}

function fileGate(gate: Extract<ResolvedGate, { type: 'file' }>, ctx: GateContext): GateResult {
  const path = resolve(ctx.repoDir, renderTemplate(gate.path, ctx.vars));
  if (relative(ctx.repoDir, path).startsWith('..')) {
    return { verdict: 'fail', summary: 'file gate path leaves the checkout', detail: gate.path };
  }
  const present = existsSync(path) && statSync(path).isFile() && statSync(path).size > 0;
  const shown = relative(ctx.repoDir, path);
  return present
    ? { verdict: 'pass', summary: `${shown} exists` }
    : { verdict: 'fail', summary: `${shown} is missing or empty`, detail: `Expected a non-empty file at ${shown}.` };
}

async function diffGate(ctx: GateContext): Promise<GateResult> {
  const changed = await changedSinceBase(ctx.repoDir, ctx.baseSha);
  return changed.length > 0
    ? { verdict: 'pass', summary: `${changed.length} file(s) changed` }
    : {
        verdict: 'fail',
        summary: 'no changes against the base commit',
        detail: 'The branch has no changes against its base. Make the change the spec asks for.',
      };
}

async function ciGate(gate: Extract<ResolvedGate, { type: 'ci' }>, ctx: GateContext): Promise<GateResult> {
  if (ctx.github === undefined || ctx.pr === undefined) {
    return { verdict: 'fail', summary: 'no pull request to watch CI on' };
  }
  const result = await ctx.github.watchCi({
    sha: await ctx.headSha(),
    ...(ctx.baseBranch ? { base: ctx.baseBranch } : {}),
    timeoutMs: boundedMs(gate.timeoutMinutes ?? DEFAULT_CI_TIMEOUT_MINUTES, ctx),
  });
  return { verdict: result.verdict, summary: result.summary, detail: result.detail };
}

export async function evaluateGate(gate: ResolvedGate, ctx: GateContext): Promise<GateResult> {
  switch (gate.type) {
    case 'command':
      return commandGate(gate, ctx);
    case 'review':
      return reviewGate(gate, ctx);
    case 'file':
      return fileGate(gate, ctx);
    case 'diff':
      return diffGate(ctx);
    case 'ci':
      return ciGate(gate, ctx);
  }
}

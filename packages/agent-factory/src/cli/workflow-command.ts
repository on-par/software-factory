import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';

import { checkRunEventStream } from '../contracts/run-events.js';
import { WorkflowLoadError } from '../runner/loader.js';
import { WorkflowRunError } from '../runner/runner.js';
import {
  cmdWorkflowRun,
  loadBundle,
  type WorkflowCliDeps,
  type WorkflowRunFlags,
  WorkflowUsageError,
} from './workflow-run.js';

export type ExitCode = 0 | 1 | 2;

function writers(deps: WorkflowCliDeps): { out: (text: string) => void; err: (text: string) => void } {
  return {
    out: deps.out ?? ((text: string) => process.stdout.write(text)),
    err: deps.err ?? ((text: string) => process.stderr.write(text)),
  };
}

function usageExit(error: unknown, deps: WorkflowCliDeps): ExitCode {
  if (error instanceof WorkflowLoadError || error instanceof WorkflowUsageError || error instanceof WorkflowRunError) {
    writers(deps).err(`agent-factory workflow: ${error.message}\n`);
    return 2;
  }
  throw error;
}

function asWorkflowRef(file: string, cwd: string): string {
  if (file.includes('/') || /\.(ya?ml|json)$/i.test(file)) return file;
  return existsSync(resolve(cwd, file)) ? `./${file}` : file;
}

export async function cmdWorkflowValidate(file: string, deps: WorkflowCliDeps = {}): Promise<ExitCode> {
  try {
    const { workflow, sha256, source } = await loadBundle(asWorkflowRef(file, deps.cwd ?? process.cwd()), deps);
    const steps = workflow.steps.map((s) => `  ${s.id} (${s.kind}): ${(s.gates ?? []).length} gate(s)`).join('\n');
    writers(deps).out(
      `valid: ${workflow.id} (schemaVersion ${workflow.schemaVersion}, ${workflow.steps.length} steps)\nsource: ${source}\nsha256: ${sha256}\n${steps}\n`,
    );
    return 0;
  } catch (error) {
    return usageExit(error, deps);
  }
}

export async function cmdWorkflowShow(name: string, deps: WorkflowCliDeps = {}): Promise<ExitCode> {
  try {
    const bundle = await loadBundle(name, deps);
    writers(deps).out(
      `${JSON.stringify({ source: bundle.source, sha256: bundle.sha256, workflow: bundle.workflow }, null, 2)}\n`,
    );
    return 0;
  } catch (error) {
    return usageExit(error, deps);
  }
}

export function cmdWorkflowEvents(file: string, deps: WorkflowCliDeps = {}): ExitCode {
  const { out, err } = writers(deps);
  let text: string;
  try {
    text = readFileSync(file, 'utf8');
  } catch (error) {
    err(`agent-factory workflow: cannot read ${file}: ${(error as Error).message}\n`);
    return 2;
  }
  const report = checkRunEventStream(text);
  const finished = report.events.filter((e) => e.kind === 'run.finished').length;
  const summary = `${report.events.length} events, seq 1..${report.events.at(-1)?.seq ?? 0}, ${finished} run.finished`;
  if (report.errors.length === 0) {
    out(`valid: ${summary}\n`);
    return 0;
  }
  err(`invalid: ${summary}\n${report.errors.map((e) => `  - ${e}`).join('\n')}\n`);
  return 1;
}

export async function cmdWorkflowRunExit(flags: WorkflowRunFlags, deps: WorkflowCliDeps = {}): Promise<ExitCode> {
  try {
    return (await cmdWorkflowRun(flags, deps)).exitCode;
  } catch (error) {
    return usageExit(error, deps);
  }
}

import { parseArgs } from 'node:util';

import { RUN_EVENTS_VERSION } from '../contracts/run-events.js';
import { createHarnessResolver } from '../harness/registry.js';
import type { CredentialCheck } from '../harness/types.js';
import { killActiveCommands } from '../support/exec.js';
import { packageVersion } from '../support/version.js';
import { WORKFLOW_SCHEMA_VERSION } from '../contracts/workflow.js';
import {
  cmdWorkflowEvents,
  cmdWorkflowRunExit,
  cmdWorkflowShow,
  cmdWorkflowValidate,
  type ExitCode,
} from './workflow-command.js';
import type { WorkflowCliDeps } from './workflow-run.js';

export const BIN_NAME = 'agent-factory';

export const USAGE = `Usage: ${BIN_NAME} <command> [options]

Commands:
  workflow run (--issue <n> | --brief <file>) [options]
                                 Run a workflow against this checkout and stream v1 events
      --repo <owner/name>        GitHub repository (default: the origin remote)
      --clone <dir>              Clone --repo into this directory and run there
      --workflow <name|path|url> Workflow name, file or https URL (default: the source ladder)
      --events <path|->          Write NDJSON events to this file, or - for stdout
      --state-dir <dir>          Directory for the checkpoint state file
      --resume <file>            Resume from a checkpoint state file
      --deadline <iso|ms>        Stop by this ISO time, epoch milliseconds, or milliseconds from now
      --stub                     No-cost smoke run: stub agents, no push, no GitHub calls
  workflow validate <file|name>  Validate a workflow and its prompts; exit 2 when invalid
  workflow show <name>           Print a resolved workflow with its sha256
  workflow events <file>         Check an NDJSON event stream against the v1 schema and ordering rules
  --version [--json]             Print the version, or the version, contract versions and harness credentials

Exit codes: 0 pr-open or completed, 1 any other run outcome, 2 invalid workflow or flags.
`;

const RUN_OPTIONS = {
  issue: { type: 'string' },
  brief: { type: 'string' },
  repo: { type: 'string' },
  clone: { type: 'string' },
  workflow: { type: 'string' },
  events: { type: 'string' },
  'state-dir': { type: 'string' },
  resume: { type: 'string' },
  deadline: { type: 'string' },
  stub: { type: 'boolean' },
} as const;

export const CREDENTIAL_HARNESSES = ['claude-cli', 'codex-cli'] as const;

export function versionJson(version: string, harnesses?: Record<string, CredentialCheck>): string {
  return JSON.stringify({
    version,
    contracts: { workflow: [WORKFLOW_SCHEMA_VERSION], events: [RUN_EVENTS_VERSION] },
    ...(harnesses ? { harnesses } : {}),
  });
}

function harnessCredentials(deps: WorkflowCliDeps): Record<string, CredentialCheck> {
  const harnessFor = deps.harnessFor ?? createHarnessResolver();
  return Object.fromEntries(
    CREDENTIAL_HARNESSES.flatMap((id) => {
      const check = harnessFor(id).credentials?.({});
      return check ? [[id, check]] : [];
    }),
  );
}

function runWorkflowCommand(args: string[], deps: WorkflowCliDeps): Promise<ExitCode> {
  const { values } = parseArgs({ args, options: RUN_OPTIONS, strict: true, allowPositionals: false });
  return cmdWorkflowRunExit(
    {
      ...(values.issue === undefined ? {} : { issue: values.issue }),
      ...(values.brief === undefined ? {} : { brief: values.brief }),
      ...(values.repo === undefined ? {} : { repo: values.repo }),
      ...(values.clone === undefined ? {} : { clone: values.clone }),
      ...(values.workflow === undefined ? {} : { workflow: values.workflow }),
      ...(values.events === undefined ? {} : { events: values.events }),
      ...(values['state-dir'] === undefined ? {} : { stateDir: values['state-dir'] }),
      ...(values.resume === undefined ? {} : { resume: values.resume }),
      ...(values.deadline === undefined ? {} : { deadline: values.deadline }),
      ...(values.stub === true ? { stub: true } : {}),
    },
    deps,
  );
}

function oneArgument(args: string[], what: string): string {
  const { positionals } = parseArgs({ args, options: {}, strict: true, allowPositionals: true });
  if (positionals.length !== 1) throw new TypeError(`expected exactly one ${what}`);
  return positionals[0];
}

async function workflowCommand(args: string[], deps: WorkflowCliDeps): Promise<ExitCode | undefined> {
  const [sub, ...rest] = args;
  if (sub === 'run') return runWorkflowCommand(rest, deps);
  if (sub === 'validate') return cmdWorkflowValidate(oneArgument(rest, 'workflow file or name'), deps);
  if (sub === 'show') return cmdWorkflowShow(oneArgument(rest, 'workflow name'), deps);
  if (sub === 'events') return cmdWorkflowEvents(oneArgument(rest, 'events file'), deps);
  return undefined;
}

export async function main(args: string[], deps: WorkflowCliDeps = {}): Promise<ExitCode> {
  const out = deps.out ?? ((text: string) => process.stdout.write(text));
  const err = deps.err ?? ((text: string) => process.stderr.write(text));
  if (args.includes('--version') || args.includes('-V')) {
    const json = args.includes('--json');
    out(`${json ? versionJson(packageVersion(), harnessCredentials(deps)) : packageVersion()}\n`);
    return 0;
  }
  if (args.length === 0 || args[0] === 'help' || args.includes('--help') || args.includes('-h')) {
    out(USAGE);
    return 0;
  }
  try {
    const code = args[0] === 'workflow' ? await workflowCommand(args.slice(1), deps) : undefined;
    if (code !== undefined) return code;
    err(`${BIN_NAME}: unknown command: ${args.join(' ')}\n\n${USAGE}`);
    return 2;
  } catch (error) {
    if (!(error instanceof TypeError)) throw error;
    err(`${BIN_NAME}: ${error.message}\n`);
    return 2;
  }
}

export interface SignalTarget {
  on(event: 'SIGTERM' | 'SIGINT' | 'exit', listener: () => void): unknown;
  off(event: 'SIGTERM' | 'SIGINT' | 'exit', listener: () => void): unknown;
  exit(code: number): void;
}

export const SIGNAL_EXIT_CODE = 1;

export function onTerminate(
  stop: () => Promise<boolean>,
  boundMs: () => number,
  target: SignalTarget = process,
): () => void {
  let signalled = false;
  const exitNow = (): void => {
    killActiveCommands();
    target.exit(SIGNAL_EXIT_CODE);
  };
  const listener = (): void => {
    if (signalled) {
      exitNow();
      return;
    }
    signalled = true;
    setTimeout(exitNow, boundMs()).unref();
    stop().then((stopped) => {
      if (stopped) exitNow();
    }, exitNow);
  };
  target.on('SIGTERM', listener);
  target.on('SIGINT', listener);
  target.on('exit', killActiveCommands);
  return () => {
    if (signalled) return;
    target.off('SIGTERM', listener);
    target.off('SIGINT', listener);
    target.off('exit', killActiveCommands);
  };
}

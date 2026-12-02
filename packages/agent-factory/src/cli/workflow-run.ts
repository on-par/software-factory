import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

import type { RunEvent } from '../contracts/run-events.js';
import { createHarnessResolver, type HarnessResolver } from '../harness/registry.js';
import { BUNDLED_WORKFLOWS_DIR } from '../runner/bundled.js';
import { type CheckpointState, loadCheckpoint } from '../runner/checkpoint.js';
import { fileEventSink } from '../runner/events.js';
import { RUN_SCRATCH_DIR } from '../runner/git.js';
import { createGithubClient, repoSlugFromRemote, type WorkflowGithubClient } from '../runner/github.js';
import { parseDeadline } from '../runner/limits.js';
import { loadWorkflowSource, type WorkflowFetch } from '../runner/loader.js';
import { resolveWorkflow, type WorkflowBundle } from '../runner/resolver.js';
import { newRunId, runWorkflow, type RunWorkflowResult } from '../runner/runner.js';
import { createStubGithub, stubPusher } from '../runner/stub-github.js';
import type { WorkflowWork } from '../runner/template.js';

export interface WorkflowRunFlags {
  issue?: string;
  brief?: string;
  repo?: string;
  clone?: string;
  workflow?: string;
  events?: string;
  stateDir?: string;
  resume?: string;
  deadline?: string;
  stub?: boolean;
}

export interface WorkflowCliDeps {
  env?: NodeJS.ProcessEnv;
  cwd?: string;
  out?: (text: string) => void;
  err?: (text: string) => void;
  harnessFor?: HarnessResolver;
  github?: (slug: string, token: string | undefined) => WorkflowGithubClient | undefined;
  fetch?: WorkflowFetch;
  now?: () => number;
  onSignal?: (handler: () => void) => () => void;
}

export class WorkflowUsageError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'WorkflowUsageError';
  }
}

function gitOut(cwd: string, args: string[]): string | undefined {
  try {
    return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
  } catch {
    return undefined;
  }
}

export function workflowFlagFromSource(source: string): string | undefined {
  if (source.startsWith('bundled:')) return source.slice('bundled:'.length);
  if (source.startsWith('env:')) return undefined;
  return source;
}

export async function loadBundle(workflow: string | undefined, deps: WorkflowCliDeps): Promise<WorkflowBundle> {
  const source = await loadWorkflowSource({
    workflow,
    env: deps.env ?? process.env,
    cwd: deps.cwd ?? process.cwd(),
    bundledDir: BUNDLED_WORKFLOWS_DIR,
    ...(deps.fetch ? { fetch: deps.fetch } : {}),
  });
  return resolveWorkflow(source, BUNDLED_WORKFLOWS_DIR);
}

function readBrief(path: string): WorkflowWork {
  if (!existsSync(path)) throw new WorkflowUsageError(`brief file not found: ${path}`);
  const body = readFileSync(path, 'utf8');
  const first = body.split('\n').find((line) => line.trim().length > 0) ?? '';
  const title = first.replace(/^#+\s*/, '').trim() || 'brief';
  return { brief: path, title, body };
}

function parseIssue(value: string): number {
  if (!/^\d+$/.test(value) || Number(value) <= 0) {
    throw new WorkflowUsageError(`--issue must be a positive number: ${value}`);
  }
  return Number(value);
}

function defaultGithub(slug: string, token: string | undefined): WorkflowGithubClient | undefined {
  return token ? createGithubClient(slug, { token }) : undefined;
}

function repoDirFor(flags: WorkflowRunFlags, cwd: string): string {
  if (flags.clone) {
    const dir = resolve(cwd, flags.clone);
    if (!existsSync(join(dir, '.git'))) {
      if (!flags.repo) throw new WorkflowUsageError('--clone needs --repo <owner/name>');
      execFileSync('git', ['clone', '--quiet', `https://github.com/${flags.repo}.git`, dir], { stdio: 'inherit' });
    }
    return dir;
  }
  const top = gitOut(cwd, ['rev-parse', '--show-toplevel']);
  if (!top) throw new WorkflowUsageError('run inside a git checkout, or pass --repo and --clone <dir>');
  return top;
}

export function progressLine(event: RunEvent): string {
  const where = event.step ? ` ${event.step}${event.attempt && event.attempt > 1 ? `#${event.attempt}` : ''}` : '';
  const data = event.data as Record<string, unknown>;
  const detail = ['verdict', 'outcome', 'gate', 'ok', 'reason', 'message', 'target']
    .filter((key) => data[key] !== undefined)
    .map((key) => `${key}=${String(data[key])}`)
    .join(' ');
  return `[agent-factory] ${event.seq} ${event.kind}${where}${detail ? ` ${detail}` : ''}\n`;
}

function githubFor(
  flags: WorkflowRunFlags,
  slug: string | undefined,
  deps: WorkflowCliDeps,
): WorkflowGithubClient | undefined {
  if (flags.stub) return createStubGithub();
  if (!slug) return undefined;
  const env = deps.env ?? process.env;
  const token = env.GH_TOKEN?.trim() || env.GITHUB_TOKEN?.trim() || undefined;
  return (deps.github ?? defaultGithub)(slug, token);
}

async function workFor(
  flags: WorkflowRunFlags,
  github: WorkflowGithubClient | undefined,
  cwd: string,
): Promise<WorkflowWork> {
  if (flags.brief !== undefined) return readBrief(resolve(cwd, flags.brief));
  if (!github) {
    throw new WorkflowUsageError(
      '--issue needs GitHub access: set GH_TOKEN and run in a GitHub checkout or pass --repo',
    );
  }
  return github.fetchIssue(parseIssue(flags.issue ?? ''));
}

export async function cmdWorkflowRun(flags: WorkflowRunFlags, deps: WorkflowCliDeps = {}): Promise<RunWorkflowResult> {
  const cwd = deps.cwd ?? process.cwd();
  const out = deps.out ?? ((text) => process.stdout.write(text));
  const err = deps.err ?? ((text) => process.stderr.write(text));
  if (!flags.resume && (flags.issue === undefined) === (flags.brief === undefined)) {
    throw new WorkflowUsageError('pass exactly one of --issue <n> or --brief <file>');
  }
  const resumeState: CheckpointState | undefined = flags.resume
    ? loadCheckpoint(resolve(cwd, flags.resume))
    : undefined;
  const bundle = await loadBundle(
    flags.workflow ?? (resumeState ? workflowFlagFromSource(resumeState.workflowSource) : undefined),
    deps,
  );
  const repoDir = resumeState?.repoDir ?? repoDirFor(flags, cwd);
  const slug =
    flags.repo ?? resumeState?.repo ?? repoSlugFromRemote(gitOut(repoDir, ['remote', 'get-url', 'origin']) ?? '');
  const github = githubFor(flags, slug, deps);
  const work = resumeState ? undefined : await workFor(flags, github, cwd);
  const now = deps.now ?? Date.now;
  const deadlineMs = flags.deadline === undefined ? undefined : parseDeadline(flags.deadline, now());
  const runId = resumeState?.runId ?? newRunId(now());
  const eventsPath =
    flags.events === '-'
      ? undefined
      : resolve(cwd, flags.events ?? resumeState?.eventsPath ?? join(repoDir, RUN_SCRATCH_DIR, runId, 'events.ndjson'));
  const fileSink = eventsPath ? fileEventSink(eventsPath) : undefined;
  const sink = (line: string): void => {
    if (fileSink) fileSink(line);
    else out(line);
    err(progressLine(JSON.parse(line) as RunEvent));
  };
  let interrupt: (() => Promise<void>) | undefined;
  const removeSignal = deps.onSignal?.(() => void interrupt?.()) ?? (() => undefined);
  try {
    const result = await runWorkflow({
      bundle,
      repoDir,
      ...(slug ? { repo: slug } : {}),
      ...(work ? { work } : {}),
      ...(resumeState ? { resume: resumeState } : {}),
      sink,
      ...(eventsPath ? { eventsPath } : {}),
      ...(flags.stateDir ? { stateDir: resolve(cwd, flags.stateDir) } : {}),
      ...(deadlineMs === undefined ? {} : { deadlineMs }),
      harnessFor: deps.harnessFor ?? createHarnessResolver({ stubAll: flags.stub === true }),
      ...(github ? { github } : {}),
      ...(flags.stub ? { push: stubPusher } : {}),
      runId,
      now,
      onReady: (handle) => {
        interrupt = handle.interrupt;
      },
    });
    const pr = result.pr ? ` ${result.pr.url}` : '';
    err(`[agent-factory] ${result.outcome}${result.reason ? `: ${result.reason}` : ''}${pr}\n`);
    if (eventsPath) err(`[agent-factory] events: ${eventsPath}\n[agent-factory] state: ${result.stateFile}\n`);
    return result;
  } finally {
    removeSignal();
  }
}

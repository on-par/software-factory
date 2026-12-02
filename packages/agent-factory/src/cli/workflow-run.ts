import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

import type { RunEvent } from '../contracts/run-events.js';
import { createHarnessResolver, type HarnessResolver } from '../harness/registry.js';
import type { CredentialRequest } from '../harness/types.js';
import { BUNDLED_WORKFLOWS_DIR } from '../runner/bundled.js';
import { type CheckpointState, loadCheckpoint } from '../runner/checkpoint.js';
import { fileEventSink, safeSummary, safeUrl } from '../runner/events.js';
import { RUN_SCRATCH_DIR } from '../runner/git.js';
import { createGithubClient, parseRepoSlug, repoSlugFromRemote, type WorkflowGithubClient } from '../runner/github.js';
import { parseDeadline } from '../runner/limits.js';
import { loadWorkflowSource, type WorkflowFetch } from '../runner/loader.js';
import { type ResolvedWorkflow, resolveWorkflow, type WorkflowBundle } from '../runner/resolver.js';
import { INTERRUPTED_REASON, newRunId, type RunHandle, runWorkflow, type RunWorkflowResult } from '../runner/runner.js';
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
  onSignal?: (stop: () => Promise<boolean>, boundMs: () => number) => () => void;
}

export const SIGNAL_GRACE_MS = 60_000;
const SIGNAL_MIN_GRACE_MS = 1000;

export function signalBoundMs(deadlineMs: number | undefined, nowMs: number): number {
  if (deadlineMs === undefined) return SIGNAL_GRACE_MS;
  return Math.max(SIGNAL_MIN_GRACE_MS, Math.min(SIGNAL_GRACE_MS, deadlineMs - nowMs));
}

export class WorkflowUsageError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = 'WorkflowUsageError';
  }
}

function oneLine(error: unknown): string {
  return (error instanceof Error ? error.message : String(error)).split('\n')[0].trim();
}

function asUsage<T>(what: string, run: () => T): T {
  try {
    return run();
  } catch (error) {
    throw new WorkflowUsageError(`${what}: ${oneLine(error)}`, { cause: error });
  }
}

async function asUsageAsync<T>(what: string, run: () => Promise<T>): Promise<T> {
  try {
    return await run();
  } catch (error) {
    if (error instanceof WorkflowUsageError) throw error;
    throw new WorkflowUsageError(`${what}: ${oneLine(error)}`, { cause: error });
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

function workflowAgents(workflow: ResolvedWorkflow): Array<CredentialRequest & { harness: string }> {
  return workflow.steps.flatMap((step) => [
    ...(step.kind === 'agent' ? [step.agent] : []),
    ...(step.gates ?? []).flatMap((gate) => (gate.type === 'review' ? [gate.agent] : [])),
  ]);
}

export function credentialProblem(workflow: ResolvedWorkflow, harnessFor: HarnessResolver): string | undefined {
  const seen = new Set<string>();
  for (const agent of workflowAgents(workflow)) {
    const request: CredentialRequest = agent.subagents ? { subagents: agent.subagents } : {};
    const key = `${agent.harness}:${(agent.subagents ?? []).length > 0}`;
    if (seen.has(key)) continue;
    seen.add(key);
    const check = harnessFor(agent.harness).credentials?.(request);
    if (check && !check.ready) return `${agent.harness}: ${check.problem}`;
  }
  return undefined;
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

interface RepoPlan {
  dir: string;
  cloneUrl?: string;
}

function planRepo(flags: WorkflowRunFlags, cwd: string): RepoPlan {
  if (flags.clone) {
    if (flags.clone.startsWith('-')) throw new WorkflowUsageError(`--clone must be a directory: ${flags.clone}`);
    const dir = resolve(cwd, flags.clone);
    if (existsSync(join(dir, '.git'))) return { dir };
    if (!flags.repo) throw new WorkflowUsageError('--clone needs --repo <owner/name>');
    const { owner, repo } = parseRepoSlug(flags.repo);
    return { dir, cloneUrl: `https://github.com/${owner}/${repo}.git` };
  }
  const top = gitOut(cwd, ['rev-parse', '--show-toplevel']);
  if (!top) throw new WorkflowUsageError('run inside a git checkout, or pass --repo and --clone <dir>');
  return { dir: top };
}

function cloneRepo(plan: RepoPlan): void {
  if (plan.cloneUrl === undefined) return;
  execFileSync('git', ['clone', '--quiet', '--', plan.cloneUrl, plan.dir], { stdio: 'inherit' });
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

type WorkPlan = { work: WorkflowWork } | { issue: number; github: WorkflowGithubClient };

function planWork(flags: WorkflowRunFlags, github: WorkflowGithubClient | undefined, cwd: string): WorkPlan {
  if (flags.brief !== undefined) return { work: readBrief(resolve(cwd, flags.brief)) };
  if (!github) {
    throw new WorkflowUsageError(
      '--issue needs GitHub access: set GH_TOKEN and run in a GitHub checkout or pass --repo',
    );
  }
  return { issue: parseIssue(flags.issue ?? ''), github };
}

async function fetchWork(plan: WorkPlan): Promise<WorkflowWork> {
  if ('work' in plan) return plan.work;
  const { issue, github } = plan;
  return asUsageAsync(`could not fetch issue #${issue}`, () => github.fetchIssue(issue));
}

interface SignalWatch {
  ready: (handle: RunHandle | undefined) => void;
  remove: () => void;
}

function watchSignals(
  deps: WorkflowCliDeps,
  onStopped: (run: RunHandle) => void,
  deadline: () => number | undefined,
): SignalWatch {
  let ready: (handle: RunHandle | undefined) => void = () => undefined;
  const handle = new Promise<RunHandle | undefined>((resolveHandle) => {
    ready = resolveHandle;
  });
  const now = deps.now ?? Date.now;
  const stop = async (): Promise<boolean> => {
    const run = await handle;
    if (run === undefined) return false;
    const stopped = await run.interrupt();
    if (stopped) onStopped(run);
    return stopped;
  };
  const remove = deps.onSignal?.(stop, () => signalBoundMs(deadline(), now())) ?? (() => undefined);
  return { ready, remove };
}

export async function cmdWorkflowRun(flags: WorkflowRunFlags, deps: WorkflowCliDeps = {}): Promise<RunWorkflowResult> {
  const cwd = deps.cwd ?? process.cwd();
  const out = deps.out ?? ((text) => process.stdout.write(text));
  const err = deps.err ?? ((text) => process.stderr.write(text));
  let reported = false;
  let eventsPath = '';
  let deadlineMs: number | undefined;
  const report = (outcome: string, reason: string | undefined, prUrl: string | undefined, stateFile: string): void => {
    if (reported) return;
    reported = true;
    const pr = prUrl === undefined ? '' : ` ${safeUrl(prUrl)}`;
    err(`[agent-factory] ${safeSummary(`${outcome}${reason ? `: ${reason}` : ''}`)}${pr}\n`);
    err(`[agent-factory] events: ${eventsPath}\n[agent-factory] state: ${stateFile}\n`);
  };
  const signals = watchSignals(
    deps,
    (run) => report('interrupted', INTERRUPTED_REASON, undefined, run.stateFile),
    () => deadlineMs,
  );
  try {
    if (!flags.resume && (flags.issue === undefined) === (flags.brief === undefined)) {
      throw new WorkflowUsageError('pass exactly one of --issue <n> or --brief <file>');
    }
    const resumeState: CheckpointState | undefined = flags.resume
      ? asUsage('invalid --resume', () => loadCheckpoint(resolve(cwd, flags.resume ?? '')))
      : undefined;
    const now = deps.now ?? Date.now;
    const parseDeadlineFlag = (): number | undefined =>
      flags.deadline === undefined
        ? undefined
        : asUsage('invalid --deadline', () => parseDeadline(flags.deadline ?? '', now()));
    parseDeadlineFlag();
    if (flags.repo !== undefined) asUsage('invalid --repo', () => parseRepoSlug(flags.repo ?? ''));
    const repoPlan: RepoPlan = resumeState ? { dir: resumeState.repoDir } : planRepo(flags, cwd);
    const repoDir = repoPlan.dir;
    const slug =
      flags.repo ?? resumeState?.repo ?? repoSlugFromRemote(gitOut(repoDir, ['remote', 'get-url', 'origin']) ?? '');
    const github = asUsage('invalid --repo', () => githubFor(flags, slug, deps));
    const workPlan = resumeState ? undefined : planWork(flags, github, cwd);
    const bundle = await loadBundle(
      flags.workflow ?? (resumeState ? workflowFlagFromSource(resumeState.workflowSource) : undefined),
      deps,
    );
    const harnessFor = deps.harnessFor ?? createHarnessResolver({ stubAll: flags.stub === true });
    const problem = credentialProblem(bundle.workflow, harnessFor);
    if (problem !== undefined) throw new WorkflowUsageError(problem);
    cloneRepo(repoPlan);
    const work = workPlan ? await fetchWork(workPlan) : undefined;
    deadlineMs = parseDeadlineFlag();
    const runId = resumeState?.runId ?? newRunId(now());
    const toStdout = flags.events === '-';
    eventsPath =
      flags.events !== undefined && !toStdout
        ? resolve(cwd, flags.events)
        : resolve(cwd, resumeState?.eventsPath ?? join(repoDir, RUN_SCRATCH_DIR, runId, 'events.ndjson'));
    const log = fileEventSink(eventsPath);
    const sink = (line: string): void => {
      log(line);
      if (toStdout) out(line);
      err(progressLine(JSON.parse(line) as RunEvent));
    };
    const result = await runWorkflow({
      bundle,
      repoDir,
      ...(slug ? { repo: slug } : {}),
      ...(work ? { work } : {}),
      ...(resumeState ? { resume: resumeState } : {}),
      sink,
      eventsPath,
      ...(flags.stateDir ? { stateDir: resolve(cwd, flags.stateDir) } : {}),
      ...(deadlineMs === undefined ? {} : { deadlineMs }),
      harnessFor,
      ...(github ? { github } : {}),
      ...(flags.stub ? { push: stubPusher } : {}),
      runId,
      now,
      onReady: signals.ready,
    });
    report(result.outcome, result.reason, result.pr?.url, result.stateFile);
    return result;
  } finally {
    signals.ready(undefined);
    signals.remove();
  }
}

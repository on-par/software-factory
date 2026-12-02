import { randomBytes } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { basename, isAbsolute, join, relative } from 'node:path';

import type { RunFailureKind, RunOutcomeKind } from '../contracts/run-events.js';
import type { HarnessResolver } from '../harness/registry.js';
import { killActiveCommands } from '../support/exec.js';
import { redactSecretValues } from '../support/redact.js';
import { slugify } from '../support/slug.js';
import { packageVersion } from '../support/version.js';
import { type CheckpointState, restoreCheckpoint, saveCheckpoint } from './checkpoint.js';
import { type EngineResult, type EngineState, WorkflowEngine } from './engine.js';
import { lastSeqInFile, RunEventWriter, type RunEventSink } from './events.js';
import { excludeRunScratch, git, RUN_SCRATCH_DIR, workingChanges } from './git.js';
import { RunLimits } from './limits.js';
import { RunControl } from './run-control.js';
import {
  type BranchPusher,
  defaultGateCommandRunner,
  type GateCommandRunner,
  type WorkflowGithub,
  type WorkflowPr,
} from './ports.js';
import type { WorkflowBundle } from './resolver.js';
import { defaultBranchPusher } from './ship.js';
import type { WorkflowWork } from './template.js';

export class WorkflowRunError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'WorkflowRunError';
  }
}

export interface RunWorkflowOptions {
  bundle: WorkflowBundle;
  repoDir: string;
  repo?: string;
  work?: WorkflowWork;
  sink: RunEventSink;
  eventsPath?: string;
  stateDir?: string;
  resume?: CheckpointState;
  deadlineMs?: number;
  harnessFor: HarnessResolver;
  github?: WorkflowGithub;
  runCommand?: GateCommandRunner;
  push?: BranchPusher;
  env?: Record<string, string>;
  runId?: string;
  now?: () => number;
  onReady?: (handle: RunHandle) => void;
  stopChildren?: () => void;
}

export interface RunHandle {
  interrupt: () => Promise<boolean>;
  stateFile: string;
}

export const INTERRUPTED_REASON = 'stopped by a signal; resume from the checkpoint';

export interface RunWorkflowResult {
  runId: string;
  outcome: RunOutcomeKind;
  kind?: RunFailureKind;
  reason?: string;
  exitCode: 0 | 1;
  stateFile: string;
  branch: string;
  pr?: WorkflowPr;
}

const STANDARDS_FILES = ['.factory/constitution.md', 'AGENTS.md', 'CLAUDE.md'];
const STANDARDS_MAX_CHARS = 30_000;

export function readStandards(repoDir: string): string {
  const sections = STANDARDS_FILES.filter((file) => existsSync(join(repoDir, file))).map(
    (file) => `### ${file}\n\n${readFileSync(join(repoDir, file), 'utf8').trim()}`,
  );
  if (sections.length === 0) return '';
  const text = `## Standards for this repository\n\n${sections.join('\n\n')}`;
  return text.length > STANDARDS_MAX_CHARS ? `${text.slice(0, STANDARDS_MAX_CHARS)}\n\n(truncated)` : text;
}

export function publicSource(source: string): string {
  if (source.startsWith('bundled:') || source.startsWith('env:')) return source;
  if (/^https:\/\//i.test(source)) {
    try {
      const url = new URL(source);
      return `${url.origin}${url.pathname}`;
    } catch {
      return 'url';
    }
  }
  return `file:${basename(source)}`;
}

function publicPath(repoDir: string, path: string): string {
  const rel = relative(repoDir, path);
  return rel.length > 0 && !rel.startsWith('..') && !isAbsolute(rel) ? rel : basename(path);
}

export function newRunId(now: number): string {
  const stamp = new Date(now).toISOString().replace(/[-:]/g, '').replace(/\..*$/, '').replace('T', '-');
  return `wf-${stamp}-${randomBytes(3).toString('hex')}`;
}

const WORK_BRANCH_PREFIX = 'factory/';

export function workflowBranch(work: WorkflowWork): string {
  const key = work.issue === undefined ? 'brief' : String(work.issue);
  return `${WORK_BRANCH_PREFIX}${key}-${slugify(redactSecretValues(work.title)) || 'work'}`;
}

async function branchExists(repoDir: string, branch: string): Promise<boolean> {
  const out = await git(repoDir, ['branch', '--list', branch]);
  return out.length > 0;
}

async function returnToStart(repoDir: string, startRef: string): Promise<void> {
  if ((await workingChanges(repoDir)).length > 0) return;
  await git(repoDir, ['checkout', '--quiet', startRef]).catch(() => undefined);
}

interface Prepared {
  runId: string;
  startRef: string;
  branch: string;
  baseSha: string;
  baseBranch: string;
  work: WorkflowWork;
  specPath: string;
  startSeq: number;
  startedAtMs: number;
  activeMs: number;
  spentUsd: number;
  state: EngineState;
  resumedFrom?: { step: string; seq: number };
}

async function prepareFresh(o: RunWorkflowOptions, now: number): Promise<Prepared> {
  if (o.work === undefined) throw new WorkflowRunError('a run needs --issue or --brief');
  const dirty = await workingChanges(o.repoDir);
  if (dirty.length > 0)
    throw new WorkflowRunError(`the checkout has uncommitted changes: ${dirty.slice(0, 3).join(', ')}`);
  const runId = o.runId ?? newRunId(now);
  const baseSha = await git(o.repoDir, ['rev-parse', 'HEAD']);
  const current = await git(o.repoDir, ['rev-parse', '--abbrev-ref', 'HEAD']);
  if (current.startsWith(WORK_BRANCH_PREFIX)) {
    throw new WorkflowRunError(
      `HEAD is on the work branch ${current}; check out the base branch first, or resume that run with --resume`,
    );
  }
  const branch = workflowBranch(o.work);
  if (await branchExists(o.repoDir, branch)) {
    throw new WorkflowRunError(
      `branch ${branch} already exists; delete it (git branch -D ${branch}) or resume its run with --resume`,
    );
  }
  await git(o.repoDir, ['checkout', '--quiet', '-b', branch]);
  return {
    runId,
    branch,
    baseSha,
    baseBranch: current === 'HEAD' ? 'main' : current,
    startRef: current === 'HEAD' ? baseSha : current,
    work: o.work,
    specPath: `${RUN_SCRATCH_DIR}/${runId}/spec.md`,
    startSeq: 1,
    startedAtMs: now,
    activeMs: 0,
    spentUsd: 0,
    state: { nextStep: 0, rounds: {}, attempts: {} },
  };
}

async function prepareResume(o: RunWorkflowOptions, s: CheckpointState): Promise<Prepared> {
  if (s.workflowSha256 !== o.bundle.sha256) {
    throw new WorkflowRunError(`the workflow changed since the checkpoint (was ${s.workflowSha256.slice(0, 12)})`);
  }
  if (s.nextStep >= o.bundle.workflow.steps.length) {
    throw new WorkflowRunError(`run ${s.runId} already finished every step; nothing to resume`);
  }
  await restoreCheckpoint(s);
  const logs = [o.eventsPath, s.eventsPath].filter((path): path is string => path !== undefined);
  const eventsSeq = Math.max(0, ...logs.map(lastSeqInFile));
  return {
    runId: s.runId,
    startRef: s.baseBranch,
    branch: s.branch,
    baseSha: s.baseSha,
    baseBranch: s.baseBranch,
    work: s.work,
    specPath: s.specPath,
    startSeq: Math.max(eventsSeq, s.seq) + 1,
    startedAtMs: s.startedAtMs,
    activeMs: s.activeMs,
    spentUsd: s.spentUsd,
    state: {
      nextStep: s.nextStep,
      rounds: { ...s.rounds },
      attempts: { ...s.attempts },
      pr: s.pr,
      lastCompleted: s.afterStep,
    },
    resumedFrom: { step: s.afterStep, seq: s.seq },
  };
}

export async function runWorkflow(o: RunWorkflowOptions): Promise<RunWorkflowResult> {
  const nowFn = o.now ?? Date.now;
  const sessionStartMs = nowFn();
  await excludeRunScratch(o.repoDir);
  const p = o.resume ? await prepareResume(o, o.resume) : await prepareFresh(o, sessionStartMs);
  const stateFile = join(o.stateDir ?? join(o.repoDir, RUN_SCRATCH_DIR, p.runId), 'state.json');
  const repo = o.repo ?? basename(o.repoDir);
  const writer = new RunEventWriter({ run: p.runId, sink: o.sink, startSeq: p.startSeq, now: () => new Date(nowFn()) });
  const limits = new RunLimits({
    maxUsd: o.bundle.workflow.limits?.maxUsd,
    maxMinutes: o.bundle.workflow.limits?.maxMinutes,
    deadlineMs: o.deadlineMs,
    startedAtMs: sessionStartMs,
    activeMsBefore: p.activeMs,
    spentUsd: p.spentUsd,
    now: nowFn,
  });
  writer.emit('run.started', {
    runner: { version: packageVersion() },
    workflow: {
      id: o.bundle.workflow.id,
      name: o.bundle.workflow.name,
      sha256: o.bundle.sha256,
      source: publicSource(o.bundle.source),
      steps: o.bundle.workflow.steps.map((step) => ({ id: step.id, kind: step.kind })),
    },
    work: p.work.issue === undefined ? { brief: p.work.title } : { issue: p.work.issue },
    repo,
    branch: p.branch,
    baseSha: p.baseSha,
    ...(p.resumedFrom ? { resumedFrom: p.resumedFrom } : {}),
  });

  const control = new RunControl(writer, nowFn);
  const saveAndEmit = async (afterStep: string, reason: 'step' | 'signal'): Promise<void> => {
    const saved = await saveCheckpoint(
      {
        runId: p.runId,
        workflowSha256: o.bundle.sha256,
        workflowSource: o.bundle.source,
        repoDir: o.repoDir,
        ...(o.repo ? { repo: o.repo } : {}),
        branch: p.branch,
        baseSha: p.baseSha,
        baseBranch: p.baseBranch,
        afterStep,
        nextStep: p.state.nextStep,
        seq: writer.lastSeq + (reason === 'signal' ? 2 : 1),
        ...(o.eventsPath ? { eventsPath: o.eventsPath } : {}),
        specPath: p.specPath,
        work: p.work,
        rounds: p.state.rounds,
        attempts: p.state.attempts,
        spentUsd: limits.spentUsd,
        startedAtMs: p.startedAtMs,
        activeMs: Math.round(limits.activeMs()),
        ...(p.state.pr ? { pr: p.state.pr } : {}),
      },
      stateFile,
    );
    const emitter = reason === 'signal' ? writer : control.events;
    emitter.emit('checkpoint', {
      ref: saved.ref,
      sha: saved.sha,
      afterStep,
      stateFile: publicPath(o.repoDir, stateFile),
      reason,
    });
  };
  const checkpoint = (afterStep: string, reason: 'step' | 'signal'): Promise<void> =>
    control.serialize(() => saveAndEmit(afterStep, reason));

  const finish = (result: EngineResult): void => {
    if (writer.finished) return;
    writer.emit('run.finished', {
      outcome: result.outcome,
      ...(result.kind ? { kind: result.kind } : {}),
      ...(result.reason ? { reason: result.reason } : {}),
      ...(result.pr ? { pr: result.pr } : {}),
      durationMs: Math.round(limits.activeMs()),
      totalUsd: limits.spentUsd,
    });
  };

  const interrupted = (): EngineResult => ({
    outcome: 'interrupted',
    kind: 'signal',
    reason: INTERRUPTED_REASON,
    pr: p.state.pr,
  });
  const interrupt = (): Promise<boolean> =>
    control.stop({
      kill: o.stopChildren ?? killActiveCommands,
      checkpoint: () => saveAndEmit(p.state.lastCompleted ?? 'start', 'signal'),
      finish: () => finish(interrupted()),
    });
  o.onReady?.({ interrupt, stateFile });

  let result: EngineResult;
  try {
    result = await new WorkflowEngine({
      bundle: o.bundle,
      writer: control.events,
      stopping: () => control.stopped,
      limits,
      repoDir: o.repoDir,
      repo,
      branch: p.branch,
      baseSha: p.baseSha,
      baseBranch: p.baseBranch,
      work: p.work,
      specPath: p.specPath,
      specFile: join(o.repoDir, p.specPath),
      standards: readStandards(o.repoDir),
      harnessFor: o.harnessFor,
      github: o.github,
      runCommand: o.runCommand ?? defaultGateCommandRunner,
      push: o.push ?? defaultBranchPusher,
      state: p.state,
      checkpoint: (afterStep) => checkpoint(afterStep, 'step'),
      env: o.env,
      now: nowFn,
    }).run();
  } catch (err) {
    result = { outcome: 'failed', kind: 'error', reason: (err as Error).message, pr: p.state.pr };
  }
  const stop = control.pendingStop;
  if (stop !== undefined && (await stop)) result = interrupted();
  finish(result);
  if (result.outcome !== 'interrupted') await returnToStart(o.repoDir, p.startRef);
  return {
    runId: p.runId,
    outcome: result.outcome,
    ...(result.kind ? { kind: result.kind } : {}),
    ...(result.reason ? { reason: result.reason } : {}),
    exitCode: result.outcome === 'pr-open' || result.outcome === 'completed' ? 0 : 1,
    stateFile,
    branch: p.branch,
    ...(result.pr ? { pr: result.pr } : {}),
  };
}

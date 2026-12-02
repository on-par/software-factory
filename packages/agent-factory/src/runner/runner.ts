import { randomBytes } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { basename, join } from 'node:path';

import type { RunFailureKind, RunOutcomeKind } from '../contracts/run-events.js';
import type { HarnessResolver } from '../harness/registry.js';
import { slugify } from '../support/slug.js';
import { type CheckpointState, restoreCheckpoint, saveCheckpoint } from './checkpoint.js';
import { type EngineResult, type EngineState, WorkflowEngine } from './engine.js';
import { lastSeqInFile, RunEventWriter, type RunEventSink } from './events.js';
import { excludeRunScratch, git, RUN_SCRATCH_DIR, workingChanges } from './git.js';
import { RunLimits } from './limits.js';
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
  onReady?: (handle: { interrupt: () => Promise<void> }) => void;
}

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

export function newRunId(now: number): string {
  const stamp = new Date(now).toISOString().replace(/[-:]/g, '').replace(/\..*$/, '').replace('T', '-');
  return `wf-${stamp}-${randomBytes(3).toString('hex')}`;
}

export function workflowBranch(work: WorkflowWork): string {
  const key = work.issue === undefined ? 'brief' : String(work.issue);
  return `factory/${key}-${slugify(work.title) || 'work'}`;
}

interface Prepared {
  runId: string;
  branch: string;
  baseSha: string;
  baseBranch: string;
  work: WorkflowWork;
  specPath: string;
  startSeq: number;
  startedAtMs: number;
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
  const branch = workflowBranch(o.work);
  await git(o.repoDir, ['checkout', '-B', branch]);
  return {
    runId,
    branch,
    baseSha,
    baseBranch: current === 'HEAD' ? 'main' : current,
    work: o.work,
    specPath: `${RUN_SCRATCH_DIR}/${runId}/spec.md`,
    startSeq: 1,
    startedAtMs: now,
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
  const eventsSeq = o.eventsPath === undefined ? 0 : lastSeqInFile(o.eventsPath);
  return {
    runId: s.runId,
    branch: s.branch,
    baseSha: s.baseSha,
    baseBranch: s.baseBranch,
    work: s.work,
    specPath: s.specPath,
    startSeq: Math.max(eventsSeq, s.seq) + 1,
    startedAtMs: s.startedAtMs,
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
  await excludeRunScratch(o.repoDir);
  const p = o.resume ? await prepareResume(o, o.resume) : await prepareFresh(o, nowFn());
  const stateFile = join(o.stateDir ?? join(o.repoDir, RUN_SCRATCH_DIR, p.runId), 'state.json');
  const repo = o.repo ?? basename(o.repoDir);
  const writer = new RunEventWriter({ run: p.runId, sink: o.sink, startSeq: p.startSeq, now: () => new Date(nowFn()) });
  const limits = new RunLimits({
    maxUsd: o.bundle.workflow.limits?.maxUsd,
    maxMinutes: o.bundle.workflow.limits?.maxMinutes,
    deadlineMs: o.deadlineMs,
    startedAtMs: p.startedAtMs,
    spentUsd: p.spentUsd,
    now: nowFn,
  });
  writer.emit('run.started', {
    workflow: { id: o.bundle.workflow.id, sha256: o.bundle.sha256, source: o.bundle.source },
    work: p.work.issue === undefined ? { brief: p.work.title } : { issue: p.work.issue },
    repo,
    branch: p.branch,
    baseSha: p.baseSha,
    ...(p.resumedFrom ? { resumedFrom: p.resumedFrom } : {}),
  });

  const checkpoint = async (afterStep: string, reason: 'step' | 'signal'): Promise<void> => {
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
        seq: writer.lastSeq + 1,
        ...(o.eventsPath ? { eventsPath: o.eventsPath } : {}),
        specPath: p.specPath,
        work: p.work,
        rounds: p.state.rounds,
        attempts: p.state.attempts,
        spentUsd: limits.spentUsd,
        startedAtMs: p.startedAtMs,
        ...(p.state.pr ? { pr: p.state.pr } : {}),
      },
      stateFile,
    );
    writer.emit('checkpoint', { ref: saved.ref, sha: saved.sha, afterStep, stateFile, reason });
  };

  const finish = (result: EngineResult): void => {
    if (writer.finished) return;
    writer.emit('run.finished', {
      outcome: result.outcome,
      ...(result.kind ? { kind: result.kind } : {}),
      ...(result.reason ? { reason: result.reason } : {}),
      ...(result.pr ? { pr: result.pr } : {}),
      durationMs: Math.max(0, nowFn() - p.startedAtMs),
      totalUsd: limits.spentUsd,
    });
  };

  let interrupted = false;
  const interrupt = async (): Promise<void> => {
    if (writer.finished || interrupted) return;
    interrupted = true;
    await checkpoint(p.state.lastCompleted ?? 'start', 'signal').catch(() => undefined);
    finish({ outcome: 'interrupted', kind: 'signal', reason: 'stopped by a signal; resume from the checkpoint' });
  };
  o.onReady?.({ interrupt });

  let result: EngineResult;
  try {
    result = await new WorkflowEngine({
      bundle: o.bundle,
      writer,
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
    result = interrupted
      ? { outcome: 'interrupted', kind: 'signal' }
      : { outcome: 'failed', kind: 'error', reason: (err as Error).message, pr: p.state.pr };
  }
  if (interrupted) result = { outcome: 'interrupted', kind: 'signal', pr: p.state.pr };
  finish(result);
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

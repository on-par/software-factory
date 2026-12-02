import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

import { z } from 'zod';

import { redactSecretValues } from '../support/redact.js';
import { git, snapshotCommit } from './git.js';

const Sha = z.string().regex(/^[0-9a-f]{40}(?:[0-9a-f]{24})?$/, 'must be a full commit sha');
const RunId = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/, 'must be a run id');
const WorkBranch = z.string().regex(/^factory\/[a-z0-9][a-z0-9-]{0,80}$/, 'must be a factory/ work branch');
const BaseBranch = z
  .string()
  .regex(/^(?![-./])(?!.*\.\.)(?!.*@\{)[^\s\p{Cc}~^:?*[\\]{1,255}$/u, 'must be a branch name');

export const CheckpointStateSchema = z.strictObject({
  version: z.literal(1),
  runId: RunId,
  workflowSha256: z.string().min(1),
  workflowSource: z.string().min(1),
  repoDir: z.string().min(1),
  repo: z.string().optional(),
  branch: WorkBranch,
  baseSha: Sha,
  baseBranch: BaseBranch,
  headSha: Sha,
  wip: z.strictObject({ ref: z.string().regex(/^refs\/factory\/wip\/[A-Za-z0-9._-]+$/), sha: Sha }),
  afterStep: z.string().min(1),
  nextStep: z.number().int().nonnegative(),
  seq: z.number().int().positive(),
  eventsPath: z.string().optional(),
  specPath: z.string().regex(/^\.factory\/run\/[A-Za-z0-9._-]+\/spec\.md$/, 'must be the run spec path'),
  work: z.strictObject({
    issue: z.number().int().positive().optional(),
    brief: z.string().optional(),
    title: z.string(),
    body: z.string(),
  }),
  rounds: z.record(z.string(), z.number().int().nonnegative()),
  attempts: z.record(z.string(), z.number().int().nonnegative()),
  spentUsd: z.number().nonnegative(),
  startedAtMs: z.number().int().nonnegative(),
  activeMs: z.number().int().nonnegative(),
  pr: z.strictObject({ number: z.number().int().positive(), url: z.string() }).optional(),
});

export type CheckpointState = z.infer<typeof CheckpointStateSchema>;
export type CheckpointInput = Omit<CheckpointState, 'version' | 'headSha' | 'wip'>;

function workWithoutSecrets(work: CheckpointState['work']): CheckpointState['work'] {
  return Object.fromEntries(
    Object.entries(work).map(([key, value]) => [key, typeof value === 'string' ? redactSecretValues(value) : value]),
  ) as CheckpointState['work'];
}

export function wipRef(runId: string): string {
  return `refs/factory/wip/${runId}`;
}

export async function saveCheckpoint(
  input: CheckpointInput,
  stateFile: string,
): Promise<{ state: CheckpointState; ref: string; sha: string }> {
  const repoDir = input.repoDir;
  const headSha = await git(repoDir, ['rev-parse', 'HEAD']);
  const ref = wipRef(input.runId);
  mkdirSync(dirname(stateFile), { recursive: true });
  const sha = await snapshotCommit(
    repoDir,
    `factory workflow checkpoint after ${input.afterStep}`,
    join(dirname(stateFile), 'checkpoint.index'),
  );
  await git(repoDir, ['update-ref', ref, sha]);
  const parsed = CheckpointStateSchema.safeParse({ version: 1, ...input, headSha, wip: { ref, sha } });
  if (!parsed.success) throw new Error(`cannot save checkpoint: ${parsed.error.issues[0].message}`);
  const state = parsed.data;
  writeFileSync(stateFile, `${JSON.stringify({ ...state, work: workWithoutSecrets(state.work) }, null, 2)}\n`);
  return { state, ref, sha };
}

export function loadCheckpoint(stateFile: string): CheckpointState {
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(stateFile, 'utf8'));
  } catch (err) {
    throw new Error(`cannot read checkpoint ${stateFile}: ${(err as Error).message}`, { cause: err });
  }
  const parsed = CheckpointStateSchema.safeParse(raw);
  if (!parsed.success) throw new Error(`checkpoint ${stateFile} is invalid: ${parsed.error.issues[0].message}`);
  return parsed.data;
}

export async function restoreCheckpoint(state: CheckpointState): Promise<void> {
  const cwd = state.repoDir;
  await git(cwd, ['checkout', '-f', '-B', state.branch, state.headSha]);
  await git(cwd, ['clean', '-fd']);
  await git(cwd, ['read-tree', '--reset', '-u', state.wip.sha]);
  await git(cwd, ['reset', '--mixed', '--quiet', state.headSha]);
}

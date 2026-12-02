import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

import { z } from 'zod';

import { git, snapshotCommit } from './git.js';

export const CheckpointStateSchema = z.strictObject({
  version: z.literal(1),
  runId: z.string().min(1),
  workflowSha256: z.string().min(1),
  workflowSource: z.string().min(1),
  repoDir: z.string().min(1),
  repo: z.string().optional(),
  branch: z.string().min(1),
  baseSha: z.string().min(1),
  baseBranch: z.string().min(1),
  headSha: z.string().min(1),
  wip: z.strictObject({ ref: z.string().min(1), sha: z.string().min(1) }),
  afterStep: z.string().min(1),
  nextStep: z.number().int().nonnegative(),
  seq: z.number().int().positive(),
  eventsPath: z.string().optional(),
  specPath: z.string().min(1),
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
  pr: z.strictObject({ number: z.number().int().positive(), url: z.string() }).optional(),
});

export type CheckpointState = z.infer<typeof CheckpointStateSchema>;
export type CheckpointInput = Omit<CheckpointState, 'version' | 'headSha' | 'wip'>;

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
  const state: CheckpointState = { version: 1, ...input, headSha, wip: { ref, sha } };
  writeFileSync(stateFile, `${JSON.stringify(state, null, 2)}\n`);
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

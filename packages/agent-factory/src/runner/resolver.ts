import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { isAbsolute, join, relative, resolve } from 'node:path';

import {
  unknownTemplateVariables,
  type Workflow,
  type WorkflowGate,
  type WorkflowPrompt,
  type WorkflowStep,
} from '../contracts/workflow.js';

import { parseWorkflowText, WorkflowLoadError, type WorkflowSourceText } from './loader.js';

export interface ResolvedPrompt {
  text: string;
}

type ReviewGate = Extract<WorkflowGate, { type: 'review' }>;
type WithGates<T> = Omit<T, 'gates'> & { gates?: ResolvedGate[] };
export type ResolvedReviewGate = Omit<ReviewGate, 'prompt'> & { prompt: ResolvedPrompt };
export type ResolvedGate = Exclude<WorkflowGate, { type: 'review' }> | ResolvedReviewGate;
export type ResolvedAgentStep = Omit<WithGates<Extract<WorkflowStep, { kind: 'agent' }>>, 'prompt'> & {
  prompt: ResolvedPrompt;
};
export type ResolvedStep =
  | ResolvedAgentStep
  | WithGates<Extract<WorkflowStep, { kind: 'checks' }>>
  | WithGates<Extract<WorkflowStep, { kind: 'ship' }>>;

export interface ResolvedWorkflow extends Omit<Workflow, 'steps'> {
  steps: ResolvedStep[];
}

export interface WorkflowBundle {
  workflow: ResolvedWorkflow;
  sha256: string;
  source: string;
}

export function sha256Hex(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

function canonical(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonical);
  if (typeof value === 'object' && value !== null) {
    return Object.fromEntries(
      Object.keys(value)
        .sort()
        .map((key) => [key, canonical((value as Record<string, unknown>)[key])]),
    );
  }
  return value;
}

function verifySha(text: string, expected: string | undefined, label: string): void {
  if (expected !== undefined && sha256Hex(text) !== expected) {
    throw new WorkflowLoadError(`prompt ${label} does not match its sha256`);
  }
}

interface ResolveContext {
  source: WorkflowSourceText;
  bundledDir: string;
}

function readPromptFile(file: string, ctx: ResolveContext): string {
  if (ctx.source.baseDir === undefined) {
    throw new WorkflowLoadError(`prompt file ${file} is not allowed in a workflow from ${ctx.source.source}`);
  }
  const path = resolve(ctx.source.baseDir, file);
  const rel = relative(ctx.source.baseDir, path);
  if (isAbsolute(file) || rel.startsWith('..')) {
    throw new WorkflowLoadError(`prompt file ${file} must stay inside the workflow's directory`);
  }
  if (!existsSync(path)) throw new WorkflowLoadError(`prompt file not found: ${file}`);
  return readFileSync(path, 'utf8');
}

function resolvePrompt(prompt: WorkflowPrompt, ctx: ResolveContext, label: string): ResolvedPrompt {
  if ('builtin' in prompt) {
    return { text: readFileSync(join(ctx.bundledDir, 'prompts', `${prompt.builtin}.md`), 'utf8') };
  }
  if ('file' in prompt) {
    const text = readPromptFile(prompt.file, ctx);
    verifySha(text, prompt.sha256, label);
    const unknown = unknownTemplateVariables(text);
    if (unknown.length > 0) {
      throw new WorkflowLoadError(`prompt ${label} uses unknown template variables: ${unknown.join(', ')}`);
    }
    return { text };
  }
  verifySha(prompt.text, prompt.sha256, label);
  return { text: prompt.skill ? `Use the ${prompt.skill} skill for this step.\n\n${prompt.text}` : prompt.text };
}

function resolveGate(gate: WorkflowGate, ctx: ResolveContext, label: string): ResolvedGate {
  if (gate.type !== 'review') return gate;
  return { ...gate, prompt: resolvePrompt(gate.prompt, ctx, label) };
}

function resolveStep(step: WorkflowStep, ctx: ResolveContext): ResolvedStep {
  const gates = step.gates?.map((gate, i) => resolveGate(gate, ctx, `${step.id}.gates.${i}`));
  if (step.kind === 'agent') return { ...step, gates, prompt: resolvePrompt(step.prompt, ctx, step.id) };
  return { ...step, gates };
}

export function resolveWorkflow(source: WorkflowSourceText, bundledDir: string): WorkflowBundle {
  const parsed = parseWorkflowText(source.text, source.source);
  const ctx: ResolveContext = { source, bundledDir };
  const workflow: ResolvedWorkflow = { ...parsed, steps: parsed.steps.map((step) => resolveStep(step, ctx)) };
  return { workflow, sha256: sha256Hex(JSON.stringify(canonical(workflow))), source: source.source };
}

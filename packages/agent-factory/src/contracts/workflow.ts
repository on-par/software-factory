import { z } from 'zod';

export const WORKFLOW_SCHEMA_VERSION = 1 as const;
export const WORKFLOW_MAX_STEPS = 12;
export const WORKFLOW_TEMPLATE_VARIABLES = ['issue', 'repo', 'branch', 'specPath', 'standards', 'failures'] as const;
export const WORKFLOW_HARNESSES = ['claude-cli', 'codex-cli', 'stub'] as const;
export const SUBAGENT_HARNESSES = ['claude-cli', 'stub'] as const;
export const AUTO_COMMAND_GATES = ['compile', 'tests', 'lint'] as const;
export const BUILTIN_PROMPTS = ['plan', 'build', 'implement', 'review'] as const;
export const AGENT_EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max'] as const;

export const COMMAND_TEMPLATE_VARIABLES = ['repo', 'branch', 'specPath'] as const;

export type WorkflowTemplateVariable = (typeof WORKFLOW_TEMPLATE_VARIABLES)[number];

export const COMMAND_GATE_ENV: Readonly<Record<WorkflowTemplateVariable, string>> = {
  issue: 'AGENT_FACTORY_ISSUE',
  repo: 'AGENT_FACTORY_REPO',
  branch: 'AGENT_FACTORY_BRANCH',
  specPath: 'AGENT_FACTORY_SPEC_PATH',
  standards: 'AGENT_FACTORY_STANDARDS',
  failures: 'AGENT_FACTORY_FAILURES',
};

const COMMAND_RUN_DESCRIPTION =
  'Shell command, or "auto" for the compile, tests and lint gates. It may use only {{repo}}, {{branch}} and {{specPath}}; ' +
  'the issue, the standards and the failures reach the command as the AGENT_FACTORY_ISSUE, AGENT_FACTORY_STANDARDS and ' +
  'AGENT_FACTORY_FAILURES environment variables.';

const TEMPLATE_TOKEN = /\{\{\s*([^{}]*?)\s*\}\}/g;

export function templateVariablesIn(text: string): string[] {
  return [...text.matchAll(TEMPLATE_TOKEN)].map((match) => match[1] ?? '');
}

export function unknownTemplateVariables(text: string): string[] {
  const known = new Set<string>(WORKFLOW_TEMPLATE_VARIABLES);
  return [...new Set(templateVariablesIn(text).filter((name) => !known.has(name)))];
}

const IdSchema = z.string().regex(/^[a-z][a-z0-9-]{0,39}$/, 'must be lower-case letters, digits or dashes');
const MinutesSchema = z
  .number()
  .int()
  .positive()
  .max(24 * 60);

export const WorkflowPromptSchema = z.union([
  z.strictObject({ builtin: z.enum(BUILTIN_PROMPTS) }),
  z.strictObject({
    skill: z.string().min(1).optional(),
    text: z.string().min(1),
    sha256: z
      .string()
      .regex(/^[a-f0-9]{64}$/)
      .optional(),
  }),
  z.strictObject({
    file: z.string().min(1),
    sha256: z
      .string()
      .regex(/^[a-f0-9]{64}$/)
      .optional(),
  }),
]);

const ToolNameSchema = z
  .string()
  .regex(/^[A-Za-z][A-Za-z0-9_]{0,63}$/, 'must be a tool name such as Read, Grep or Bash')
  .meta({ description: 'An agent CLI tool name, for example Read, Grep, Glob, Edit or Bash.' });

export const WorkflowSubagentSchema = z
  .strictObject({
    name: IdSchema,
    description: z.string().min(1).max(500),
    prompt: z.string().min(1).max(4000),
    model: z.string().min(1).optional(),
    tools: z
      .array(ToolNameSchema)
      .min(1)
      .max(32)
      .optional()
      .meta({ description: 'Allowlist of tools this sub-agent may use. Omit for the agent CLI default.' }),
    readOnly: z
      .boolean()
      .optional()
      .meta({ description: 'When true, the sub-agent may only use Read, Grep and Glob.' }),
  })
  .refine((agent) => !(agent.readOnly === true && agent.tools !== undefined), {
    message: 'set either tools or readOnly on a sub-agent, not both',
    path: ['tools'],
  });

export const WorkflowAgentSchema = z.strictObject({
  harness: z.enum(WORKFLOW_HARNESSES),
  model: z.string().min(1),
  effort: z.enum(AGENT_EFFORTS).optional(),
  subagents: z.array(WorkflowSubagentSchema).min(1).max(8).optional(),
});

export const WorkflowGateSchema = z.discriminatedUnion('type', [
  z.strictObject({
    type: z.literal('command'),
    name: IdSchema,
    run: z.string().min(1).meta({ description: COMMAND_RUN_DESCRIPTION }),
    timeoutMinutes: MinutesSchema.optional(),
  }),
  z.strictObject({
    type: z.literal('review'),
    name: IdSchema,
    agent: WorkflowAgentSchema,
    prompt: WorkflowPromptSchema,
  }),
  z.strictObject({ type: z.literal('file'), name: IdSchema.optional(), path: z.string().min(1) }),
  z.strictObject({ type: z.literal('diff'), name: IdSchema.optional() }),
  z.strictObject({ type: z.literal('ci'), name: IdSchema.optional(), timeoutMinutes: MinutesSchema.optional() }),
]);

const OnFailSchema = z.strictObject({
  rework: IdSchema,
  maxRounds: z.number().int().min(1).max(5),
});

const stepBase = {
  id: IdSchema,
  label: z.string().min(1),
  timeoutMinutes: MinutesSchema.optional(),
  gates: z.array(WorkflowGateSchema).max(10).optional(),
  onFail: OnFailSchema.optional(),
};

export const WorkflowStepSchema = z.discriminatedUnion('kind', [
  z.strictObject({ ...stepBase, kind: z.literal('agent'), agent: WorkflowAgentSchema, prompt: WorkflowPromptSchema }),
  z.strictObject({ ...stepBase, kind: z.literal('checks') }),
  z.strictObject({
    ...stepBase,
    kind: z.literal('ship'),
    pr: z.strictObject({ draft: z.boolean().optional(), merge: z.enum(['none', 'auto']).optional() }).optional(),
  }),
]);

const WorkflowDocumentSchema = z.strictObject({
  schemaVersion: z.literal(WORKFLOW_SCHEMA_VERSION),
  id: IdSchema,
  name: z.string().min(1),
  description: z.string().min(1).optional(),
  limits: z.strictObject({ maxUsd: z.number().positive().optional(), maxMinutes: MinutesSchema.optional() }).optional(),
  steps: z.array(WorkflowStepSchema).min(1).max(WORKFLOW_MAX_STEPS),
});

export type WorkflowPrompt = z.infer<typeof WorkflowPromptSchema>;
export type WorkflowAgent = z.infer<typeof WorkflowAgentSchema>;
export type WorkflowGate = z.infer<typeof WorkflowGateSchema>;
export type WorkflowStep = z.infer<typeof WorkflowStepSchema>;
export type Workflow = z.infer<typeof WorkflowDocumentSchema>;

export function gateName(gate: WorkflowGate): string {
  return gate.name ?? gate.type;
}

function promptTexts(prompt: WorkflowPrompt): string[] {
  return 'text' in prompt ? [prompt.text] : [];
}

function agentIssues(agent: WorkflowAgent, path: (string | number)[], ctx: z.RefinementCtx): void {
  if (agent.subagents && !(SUBAGENT_HARNESSES as readonly string[]).includes(agent.harness)) {
    ctx.addIssue({
      code: 'custom',
      path: [...path, 'subagents'],
      message: `harness ${agent.harness} does not support subagents (supported: ${SUBAGENT_HARNESSES.join(', ')})`,
    });
  }
  const names = (agent.subagents ?? []).map((s) => s.name);
  if (new Set(names).size !== names.length) {
    ctx.addIssue({ code: 'custom', path: [...path, 'subagents'], message: 'duplicate subagent name' });
  }
}

function templateIssues(texts: string[], path: (string | number)[], ctx: z.RefinementCtx): void {
  for (const text of texts) {
    for (const name of unknownTemplateVariables(text)) {
      ctx.addIssue({ code: 'custom', path, message: `unknown template variable {{${name}}}` });
    }
  }
}

function commandTemplateIssues(run: string, path: (string | number)[], ctx: z.RefinementCtx): void {
  const allowed = new Set<string>(COMMAND_TEMPLATE_VARIABLES);
  for (const name of new Set(templateVariablesIn(run))) {
    if (allowed.has(name) || !(WORKFLOW_TEMPLATE_VARIABLES as readonly string[]).includes(name)) continue;
    const env = COMMAND_GATE_ENV[name as WorkflowTemplateVariable];
    ctx.addIssue({
      code: 'custom',
      path: [...path, 'run'],
      message: `{{${name}}} is not allowed in a command gate's run string (only {{repo}}, {{branch}} and {{specPath}} are); read the ${env} environment variable instead`,
    });
  }
}

function gateIssues(step: WorkflowStep, index: number, ctx: z.RefinementCtx): void {
  const gates = step.gates ?? [];
  const names = gates.map(gateName);
  if (new Set(names).size !== names.length) {
    ctx.addIssue({ code: 'custom', path: ['steps', index, 'gates'], message: 'duplicate gate name in step' });
  }
  gates.forEach((gate, g) => {
    const path = ['steps', index, 'gates', g];
    if (gate.type === 'ci' && step.kind !== 'ship') {
      ctx.addIssue({ code: 'custom', path, message: 'a ci gate is only allowed on a ship step' });
    }
    if (gate.type === 'command') {
      if (gate.run === 'auto' && !(AUTO_COMMAND_GATES as readonly string[]).includes(gate.name)) {
        ctx.addIssue({
          code: 'custom',
          path,
          message: `run: auto needs a gate named ${AUTO_COMMAND_GATES.join(', ')}`,
        });
      }
      templateIssues([gate.run], path, ctx);
      commandTemplateIssues(gate.run, path, ctx);
    }
    if (gate.type === 'file') templateIssues([gate.path], path, ctx);
    if (gate.type === 'review') {
      agentIssues(gate.agent, [...path, 'agent'], ctx);
      templateIssues(promptTexts(gate.prompt), [...path, 'prompt'], ctx);
    }
  });
}

function workflowIssues(workflow: Workflow, ctx: z.RefinementCtx): void {
  const seen = new Map<string, number>();
  workflow.steps.forEach((step, index) => {
    if (seen.has(step.id)) {
      ctx.addIssue({ code: 'custom', path: ['steps', index, 'id'], message: `duplicate step id ${step.id}` });
    }
    seen.set(step.id, index);
    if (step.kind === 'agent') {
      agentIssues(step.agent, ['steps', index, 'agent'], ctx);
      templateIssues(promptTexts(step.prompt), ['steps', index, 'prompt'], ctx);
    }
    if (step.kind === 'ship' && index !== workflow.steps.length - 1) {
      ctx.addIssue({ code: 'custom', path: ['steps', index, 'kind'], message: 'a ship step must be the last step' });
    }
    gateIssues(step, index, ctx);
    if (step.onFail) {
      const rework = step.onFail.rework;
      const target = workflow.steps.findIndex((s) => s.id === rework);
      if (target < 0 || target >= index || workflow.steps[target].kind !== 'agent') {
        ctx.addIssue({
          code: 'custom',
          path: ['steps', index, 'onFail', 'rework'],
          message: `rework target ${rework} must be an earlier agent step`,
        });
      }
    }
  });
}

export const WorkflowSchema = WorkflowDocumentSchema.superRefine(workflowIssues);

export type WorkflowParseResult = { ok: true; workflow: Workflow } | { ok: false; errors: string[] };

export function formatZodIssues(error: z.ZodError): string[] {
  return error.issues.map((issue) => {
    const path = issue.path.map(String).join('.');
    return path.length > 0 ? `${path}: ${issue.message}` : issue.message;
  });
}

export function parseWorkflow(input: unknown): WorkflowParseResult {
  const result = WorkflowSchema.safeParse(input);
  return result.success ? { ok: true, workflow: result.data } : { ok: false, errors: formatZodIssues(result.error) };
}

import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { BUNDLED_WORKFLOWS_DIR, parseWorkflow, type Workflow } from '@on-par/agent-factory';
import { parse, stringify } from 'yaml';

import type { ShipWorkflowSource } from '../run/ship-workflow.js';

export function bundledDefaultWorkflow(): Workflow {
  const parsed = parseWorkflow(parse(readFileSync(join(BUNDLED_WORKFLOWS_DIR, 'default.yaml'), 'utf8')));
  if (!parsed.ok) throw new Error(`bundled default workflow is invalid: ${parsed.errors.join('; ')}`);
  return parsed.workflow;
}

export function editedDefaultWorkflow(edit: (workflow: Workflow) => Workflow): string {
  return stringify(edit(bundledDefaultWorkflow()));
}

export function shipCiCapWorkflow(maxRounds: number): string {
  return editedDefaultWorkflow((w) => ({
    ...w,
    steps: w.steps.map((s) => (s.id === 'ship' ? { ...s, onFail: { rework: 'build', maxRounds } } : s)),
  }));
}

export function workflowOverride(configHome: string, text: string): ShipWorkflowSource {
  const dir = join(configHome, 'factory', 'workflows');
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'default.yaml'), text);
  return { env: { XDG_CONFIG_HOME: configHome } };
}

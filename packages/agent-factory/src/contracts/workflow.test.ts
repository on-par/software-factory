import { describe, expect, it } from 'vitest';

import { gateName, parseWorkflow, templateVariablesIn, unknownTemplateVariables, type Workflow } from './workflow.js';

const agent = { harness: 'claude-cli', model: 'claude-sonnet-5-5' };

function minimal(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    schemaVersion: 1,
    id: 'mini',
    name: 'Mini',
    steps: [
      { id: 'build', label: 'Build', kind: 'agent', agent, prompt: { builtin: 'build' } },
      {
        id: 'checks',
        label: 'Checks',
        kind: 'checks',
        gates: [{ type: 'command', name: 'tests', run: 'auto' }, { type: 'diff' }],
        onFail: { rework: 'build', maxRounds: 3 },
      },
      { id: 'ship', label: 'Ship', kind: 'ship', pr: { draft: true, merge: 'none' }, gates: [{ type: 'ci' }] },
    ],
    ...overrides,
  };
}

function errorsOf(input: unknown): string[] {
  const result = parseWorkflow(input);
  return result.ok ? [] : result.errors;
}

function withStep(index: number, patch: Record<string, unknown>): Record<string, unknown> {
  const wf = minimal();
  const steps = wf.steps as Record<string, unknown>[];
  steps[index] = { ...steps[index], ...patch };
  return wf;
}

describe('parseWorkflow', () => {
  it('accepts a plan, checks and ship workflow with limits', () => {
    const result = parseWorkflow(minimal({ limits: { maxUsd: 5, maxMinutes: 60 }, description: 'small' }));
    expect(result.ok).toBe(true);
    const wf = (result as { workflow: Workflow }).workflow;
    expect(wf.steps.map((s) => s.kind)).toEqual(['agent', 'checks', 'ship']);
  });

  it('accepts text and file prompts with known template variables and a sha256', () => {
    const wf = withStep(0, {
      prompt: { skill: 'tdd', text: 'Fix {{issue}} on {{ branch }} using {{specPath}}', sha256: 'a'.repeat(64) },
    });
    expect(errorsOf(wf)).toEqual([]);
    expect(errorsOf(withStep(0, { prompt: { file: 'prompts/build.md' } }))).toEqual([]);
  });

  it('accepts subagents on claude-cli', () => {
    const wf = withStep(0, {
      agent: { ...agent, effort: 'high', subagents: [{ name: 'tester', description: 'writes tests', prompt: 'p' }] },
    });
    expect(errorsOf(wf)).toEqual([]);
  });

  it('rejects unknown keys at every level', () => {
    expect(errorsOf(minimal({ env: { A: '1' } })).join()).toMatch(/env/);
    expect(errorsOf(withStep(0, { argv: ['x'] })).join()).toMatch(/argv/);
    expect(errorsOf(withStep(1, { condition: 'x' })).join()).toMatch(/condition/);
    expect(errorsOf(withStep(1, { parallel: true })).join()).toMatch(/parallel/);
    expect(errorsOf(withStep(0, { agent: { ...agent, secret: 'x' } })).join()).toMatch(/secret/);
  });

  it('rejects a wrong schema version, no steps and more than 12 steps', () => {
    expect(errorsOf(minimal({ schemaVersion: 2 }))).not.toEqual([]);
    expect(errorsOf(minimal({ steps: [] }))).not.toEqual([]);
    const many = Array.from({ length: 13 }, (_, i) => ({ id: `s${i}`, label: 'x', kind: 'checks' }));
    expect(errorsOf(minimal({ steps: many }))).not.toEqual([]);
  });

  it('rejects duplicate step ids', () => {
    expect(errorsOf(withStep(1, { id: 'build' }))).toContain('steps.1.id: duplicate step id build');
  });

  it('rejects a rework target that is not an earlier agent step', () => {
    const missing = withStep(1, { onFail: { rework: 'nope', maxRounds: 1 } });
    expect(errorsOf(missing)).toContain('steps.1.onFail.rework: rework target nope must be an earlier agent step');
    const later = withStep(1, { onFail: { rework: 'ship', maxRounds: 1 } });
    expect(errorsOf(later).join()).toMatch(/earlier agent step/);
    const nonAgent = withStep(2, { onFail: { rework: 'checks', maxRounds: 1 } });
    expect(errorsOf(nonAgent).join()).toMatch(/earlier agent step/);
    const self = withStep(0, { onFail: { rework: 'build', maxRounds: 1 } });
    expect(errorsOf(self).join()).toMatch(/earlier agent step/);
    expect(errorsOf(withStep(1, { onFail: { rework: 'build', maxRounds: 6 } }))).not.toEqual([]);
  });

  it('rejects unknown template variables in prompts, command gates, file gates and review prompts', () => {
    expect(errorsOf(withStep(0, { prompt: { text: 'hi {{secret}}' } }))).toEqual([
      'steps.0.prompt: unknown template variable {{secret}}',
    ]);
    expect(errorsOf(withStep(1, { gates: [{ type: 'command', name: 'x', run: 'echo {{env}}' }] })).join()).toMatch(
      /\{\{env\}\}/,
    );
    expect(errorsOf(withStep(1, { gates: [{ type: 'file', path: '{{home}}/x' }] })).join()).toMatch(/\{\{home\}\}/);
    const review = { type: 'review', name: 'review', agent, prompt: { text: '{{token}}' } };
    expect(errorsOf(withStep(1, { gates: [review] })).join()).toMatch(/\{\{token\}\}/);
  });

  it('rejects {{issue}}, {{failures}} and {{standards}} in a command gate and names the environment variable', () => {
    const run = (text: string) => errorsOf(withStep(1, { gates: [{ type: 'command', name: 'x', run: text }] }));
    expect(run('echo "{{issue}}"')).toEqual([
      "steps.1.gates.0.run: {{issue}} is not allowed in a command gate's run string (only {{repo}}, {{branch}} and {{specPath}} are); read the AGENT_FACTORY_ISSUE environment variable instead",
    ]);
    expect(run('grep x {{ failures }}').join()).toMatch(/\{\{failures\}\} is not allowed.*AGENT_FACTORY_FAILURES/);
    expect(run('echo {{standards}} {{standards}}')).toHaveLength(1);
    expect(run('echo {{standards}}').join()).toMatch(/AGENT_FACTORY_STANDARDS/);
    expect(run('test -f {{specPath}} && git log {{branch}} -- {{repo}}')).toEqual([]);
    const review = { type: 'review', name: 'review', agent, prompt: { text: '{{issue}} {{failures}} {{standards}}' } };
    expect(errorsOf(withStep(1, { gates: [review] }))).toEqual([]);
  });

  it('accepts a sub-agent tool allowlist or a read-only flag, but not both, and only plain tool names', () => {
    const sub = (patch: Record<string, unknown>) =>
      errorsOf(
        withStep(0, { agent: { ...agent, subagents: [{ name: 'r', description: 'd', prompt: 'p', ...patch }] } }),
      );
    expect(sub({ readOnly: true })).toEqual([]);
    expect(sub({ tools: ['Read', 'Grep', 'mcp__docs__search'] })).toEqual([]);
    expect(sub({ readOnly: true, tools: ['Read'] })).toEqual([
      'steps.0.agent.subagents.0.tools: set either tools or readOnly on a sub-agent, not both',
    ]);
    expect(sub({ tools: ['Bash(rm -rf /)'] }).join()).toMatch(/must be a tool name/);
    expect(sub({ tools: [] })).not.toEqual([]);
  });

  it('rejects subagents on a harness that does not support them, in steps and review gates', () => {
    const sub = [{ name: 'a', description: 'd', prompt: 'p' }];
    expect(errorsOf(withStep(0, { agent: { harness: 'codex-cli', model: 'm', subagents: sub } }))).toEqual([
      'steps.0.agent.subagents: harness codex-cli does not support subagents (supported: claude-cli, stub)',
    ]);
    const review = {
      type: 'review',
      name: 'review',
      agent: { harness: 'codex-cli', model: 'm', subagents: sub },
      prompt: { builtin: 'review' },
    };
    expect(errorsOf(withStep(1, { gates: [review] })).join()).toMatch(/does not support subagents/);
    expect(errorsOf(withStep(0, { agent: { harness: 'pi', model: 'm' } })).join()).toMatch(/harness/);
    const dup = { ...agent, subagents: [...sub, ...sub] };
    expect(errorsOf(withStep(0, { agent: dup })).join()).toMatch(/duplicate subagent name/);
  });

  it('rejects misplaced ship and ci gates, auto commands with unknown names and duplicate gates', () => {
    const wf = minimal();
    const steps = wf.steps as unknown[];
    expect(errorsOf({ ...wf, steps: [steps[0], steps[2], steps[1]] }).join()).toMatch(/ship step must be the last/);
    expect(errorsOf(withStep(1, { gates: [{ type: 'ci' }] })).join()).toMatch(/only allowed on a ship step/);
    expect(errorsOf(withStep(1, { gates: [{ type: 'command', name: 'e2e', run: 'auto' }] })).join()).toMatch(
      /run: auto needs/,
    );
    expect(errorsOf(withStep(1, { gates: [{ type: 'diff' }, { type: 'diff' }] })).join()).toMatch(/duplicate gate/);
  });

  it('reports a root-level issue without a path', () => {
    expect(errorsOf('not an object')).toHaveLength(1);
  });
});

describe('template helpers', () => {
  it('lists variables and the unknown ones once', () => {
    expect(templateVariablesIn('{{issue}} {{ x }} {{x}}')).toEqual(['issue', 'x', 'x']);
    expect(unknownTemplateVariables('{{issue}} {{ x }} {{x}}')).toEqual(['x']);
  });

  it('names a gate by its name or its type', () => {
    expect(gateName({ type: 'diff' })).toBe('diff');
    expect(gateName({ type: 'command', name: 'tests', run: 'auto' })).toBe('tests');
  });
});

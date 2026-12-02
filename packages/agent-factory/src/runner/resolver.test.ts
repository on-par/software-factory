import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import { BUNDLED_WORKFLOWS_DIR } from './bundled.js';

import { createTempDirs } from '../support/temp-dirs.js';
import { writeFiles } from '../test-support/workflow-fixtures.js';
import { resolveWorkflow, sha256Hex } from './resolver.js';

const temps = createTempDirs();
afterEach(() => temps.cleanup());

const withPrompt = (prompt: string, gates = '') => `schemaVersion: 1
id: r
name: R
steps:
  - id: build
    label: Build
    kind: agent
    agent: { harness: claude-cli, model: m }
    prompt: ${prompt}
  - id: checks
    label: Checks
    kind: checks
    gates: [{ type: diff }${gates}]
`;

async function dirWith(files: Record<string, string>): Promise<string> {
  return writeFiles(await temps.make('agent-factory-resolve-'), files);
}

describe('resolveWorkflow', () => {
  it('inlines both bundled workflows and computes a stable sha256', () => {
    for (const name of ['default', 'advisor']) {
      const source = {
        source: `bundled:${name}`,
        text: readFileSync(join(BUNDLED_WORKFLOWS_DIR, `${name}.yaml`), 'utf8'),
        baseDir: BUNDLED_WORKFLOWS_DIR,
        bundled: true,
      };
      const a = resolveWorkflow(source, BUNDLED_WORKFLOWS_DIR);
      const b = resolveWorkflow(source, BUNDLED_WORKFLOWS_DIR);
      expect(a.sha256).toMatch(/^[a-f0-9]{64}$/);
      expect(a.sha256).toBe(b.sha256);
      for (const step of a.workflow.steps) {
        if (step.kind === 'agent') expect(step.prompt.text.length).toBeGreaterThan(100);
      }
    }
  });

  it('inlines a prompt file next to the workflow, checks its sha256 and changes the workflow sha256 with it', async () => {
    const dir = await dirWith({ 'prompts/build.md': 'Build {{issue}}' });
    const ok = resolveWorkflow(
      {
        source: 'f',
        text: withPrompt(`{ file: prompts/build.md, sha256: ${sha256Hex('Build {{issue}}')} }`),
        baseDir: dir,
        bundled: false,
      },
      BUNDLED_WORKFLOWS_DIR,
    );
    expect(ok.workflow.steps[0]).toMatchObject({ prompt: { text: 'Build {{issue}}' } });
    writeFileSync(join(dir, 'prompts/build.md'), 'Build {{issue}} now');
    const changed = resolveWorkflow(
      { source: 'f', text: withPrompt('{ file: prompts/build.md }'), baseDir: dir, bundled: false },
      BUNDLED_WORKFLOWS_DIR,
    );
    expect(changed.sha256).not.toBe(ok.sha256);
    expect(() =>
      resolveWorkflow(
        {
          source: 'f',
          text: withPrompt(`{ file: prompts/build.md, sha256: "${'0'.repeat(64)}" }`),
          baseDir: dir,
          bundled: false,
        },
        BUNDLED_WORKFLOWS_DIR,
      ),
    ).toThrow(/does not match its sha256/);
  });

  it('rejects prompt files outside the workflow directory, missing files, unknown variables and remote sources', async () => {
    const dir = await dirWith({ 'p.md': 'Use {{password}}' });
    const resolve = (prompt: string, baseDir?: string) =>
      resolveWorkflow(
        { source: 'src', text: withPrompt(prompt), ...(baseDir ? { baseDir } : {}), bundled: false },
        BUNDLED_WORKFLOWS_DIR,
      );
    expect(() => resolve('{ file: ../escape.md }', dir)).toThrow(/must stay inside/);
    expect(() => resolve('{ file: missing.md }', dir)).toThrow(/not found/);
    expect(() => resolve('{ file: p.md }', dir)).toThrow(/unknown template variables: password/);
    expect(() => resolve('{ file: p.md }')).toThrow(/not allowed in a workflow from src/);
  });

  it('checks inline text sha256, prefixes a skill and resolves review gate prompts', () => {
    const text = 'Do it';
    const resolved = resolveWorkflow(
      {
        source: 's',
        text: withPrompt(
          `{ skill: tdd, text: "${text}", sha256: ${sha256Hex(text)} }`,
          ', { type: review, name: review, agent: { harness: claude-cli, model: m }, prompt: { builtin: review } }',
        ),
        bundled: false,
      },
      BUNDLED_WORKFLOWS_DIR,
    );
    expect(resolved.workflow.steps[0]).toMatchObject({ prompt: { text: 'Use the tdd skill for this step.\n\nDo it' } });
    const gate = resolved.workflow.steps[1].gates?.[1];
    expect(gate?.type === 'review' && gate.prompt.text).toContain('VERDICT: PASS');
    expect(() =>
      resolveWorkflow(
        { source: 's', text: withPrompt(`{ text: "x", sha256: "${'1'.repeat(64)}" }`), bundled: false },
        BUNDLED_WORKFLOWS_DIR,
      ),
    ).toThrow(/sha256/);
  });
});

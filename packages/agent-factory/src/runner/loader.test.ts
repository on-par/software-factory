import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import { BUNDLED_WORKFLOWS_DIR } from './bundled.js';

import { createTempDirs } from '../support/temp-dirs.js';
import { bundledWorkflow } from '../test-support/workflow-fixtures.js';
import { loadWorkflowSource, parseWorkflowText, type WorkflowFetch, WorkflowLoadError, workflowUrl } from './loader.js';

const temps = createTempDirs();
afterEach(() => temps.cleanup());

const tiny = (id: string) =>
  `schemaVersion: 1\nid: ${id}\nname: ${id}\nsteps:\n  - { id: c, label: C, kind: checks, gates: [{ type: diff }] }\n`;

function fakeFetch(
  body: string,
  status = 200,
): { fetch: WorkflowFetch; seen: { url: string; headers: Record<string, string> }[] } {
  const seen: { url: string; headers: Record<string, string> }[] = [];
  return {
    seen,
    fetch: async (url, init) => {
      seen.push({ url, headers: init.headers });
      return new Response(body, { status });
    },
  };
}

async function xdg(): Promise<string> {
  const home = await temps.make('factory-xdg-');
  mkdirSync(join(home, 'factory/workflows'), { recursive: true });
  return home;
}

describe('loadWorkflowSource ladder', () => {
  it('uses the bundled default when nothing else is set', async () => {
    const src = await loadWorkflowSource({ env: { XDG_CONFIG_HOME: await xdg() }, bundledDir: BUNDLED_WORKFLOWS_DIR });
    expect(src).toMatchObject({ source: 'bundled:default', bundled: true, baseDir: BUNDLED_WORKFLOWS_DIR });
  });

  it('prefers a user default under XDG_CONFIG_HOME over the bundled default', async () => {
    const home = await xdg();
    writeFileSync(join(home, 'factory/workflows/default.yaml'), tiny('mine'));
    const src = await loadWorkflowSource({ env: { XDG_CONFIG_HOME: home }, bundledDir: BUNDLED_WORKFLOWS_DIR });
    expect(parseWorkflowText(src.text, src.source).id).toBe('mine');
  });

  it('prefers FACTORY_WORKFLOW_URL with a bearer token over the XDG default', async () => {
    const home = await xdg();
    writeFileSync(join(home, 'factory/workflows/default.yaml'), tiny('mine'));
    const f = fakeFetch(tiny('remote'));
    const env = {
      XDG_CONFIG_HOME: home,
      FACTORY_WORKFLOW_URL: 'https://example.test/wf.yaml',
      FACTORY_WORKFLOW_TOKEN: 'tok',
    };
    const src = await loadWorkflowSource({ env, bundledDir: BUNDLED_WORKFLOWS_DIR, fetch: f.fetch });
    expect(src).toMatchObject({ source: 'https://example.test/wf.yaml', bundled: false });
    expect(src.baseDir).toBeUndefined();
    expect(f.seen[0].headers.authorization).toBe('Bearer tok');
  });

  it('prefers FACTORY_WORKFLOW_JSON over FACTORY_WORKFLOW_URL', async () => {
    const env = { FACTORY_WORKFLOW_JSON: JSON.stringify({ x: 1 }), FACTORY_WORKFLOW_URL: 'https://example.test/wf' };
    const src = await loadWorkflowSource({ env, bundledDir: BUNDLED_WORKFLOWS_DIR, fetch: fakeFetch('').fetch });
    expect(src.source).toBe('env:FACTORY_WORKFLOW_JSON');
  });

  it('prefers --workflow over every env source, as a path, a name or an https URL', async () => {
    const env = { FACTORY_WORKFLOW_JSON: '{}', XDG_CONFIG_HOME: await xdg() };
    const dir = await temps.make('factory-wf-');
    writeFileSync(join(dir, 'mine.yml'), tiny('file'));
    const byPath = await loadWorkflowSource({ workflow: 'mine.yml', cwd: dir, env, bundledDir: BUNDLED_WORKFLOWS_DIR });
    expect(byPath).toMatchObject({ source: join(dir, 'mine.yml'), baseDir: dir });
    const byName = await loadWorkflowSource({ workflow: 'advisor', env, bundledDir: BUNDLED_WORKFLOWS_DIR });
    expect(byName.source).toBe('bundled:advisor');
    writeFileSync(join(env.XDG_CONFIG_HOME, 'factory/workflows/advisor.yaml'), tiny('override'));
    expect((await loadWorkflowSource({ workflow: 'advisor', env, bundledDir: BUNDLED_WORKFLOWS_DIR })).bundled).toBe(
      false,
    );
    const f = fakeFetch(tiny('u'));
    const byUrl = await loadWorkflowSource({
      workflow: 'https://example.test/a.yaml',
      env: { ...env, FACTORY_WORKFLOW_TOKEN: 'tok' },
      bundledDir: BUNDLED_WORKFLOWS_DIR,
      fetch: f.fetch,
    });
    expect(byUrl.source).toBe('https://example.test/a.yaml');
    expect(f.seen[0].headers.authorization).toBeUndefined();
  });

  it('never reads a workflow from the target repo implicitly', async () => {
    const repo = await temps.make('factory-repo-');
    mkdirSync(join(repo, '.factory/workflows'), { recursive: true });
    writeFileSync(join(repo, '.factory/workflows/default.yaml'), tiny('repo'));
    const src = await loadWorkflowSource({
      cwd: repo,
      env: { XDG_CONFIG_HOME: await xdg() },
      bundledDir: BUNDLED_WORKFLOWS_DIR,
    });
    expect(src.source).toBe('bundled:default');
  });

  it('rejects plain http, missing files, bad names, unknown names and fetch failures', async () => {
    const opts = { env: {}, bundledDir: BUNDLED_WORKFLOWS_DIR };
    await expect(loadWorkflowSource({ ...opts, workflow: 'http://example.test/a' })).rejects.toThrow(/must use https/);
    await expect(loadWorkflowSource({ ...opts, workflow: './nope.yaml' })).rejects.toThrow(/not found/);
    await expect(loadWorkflowSource({ ...opts, workflow: 'Bad Name' })).rejects.toThrow(/not a workflow name/);
    await expect(
      loadWorkflowSource({ ...opts, workflow: 'nope', env: { XDG_CONFIG_HOME: await xdg() } }),
    ).rejects.toThrow(/no workflow named nope/);
    const url = 'https://example.test/a';
    await expect(loadWorkflowSource({ ...opts, workflow: url, fetch: fakeFetch('', 404).fetch })).rejects.toThrow(
      /HTTP 404/,
    );
    await expect(
      loadWorkflowSource({ ...opts, workflow: url, fetch: fakeFetch('x'.repeat(300_000)).fetch }),
    ).rejects.toThrow(/larger than 256 KiB/);
    const broken: WorkflowFetch = async () => {
      throw new Error('offline');
    };
    await expect(loadWorkflowSource({ ...opts, workflow: url, fetch: broken })).rejects.toThrow(/offline/);
    await expect(
      loadWorkflowSource({ env: { XDG_CONFIG_HOME: await xdg() }, bundledDir: '/nonexistent' }),
    ).rejects.toThrow(/bundled default workflow missing/);
  });
});

describe('parseWorkflowText', () => {
  it('validates a workflow URL from a flag, the environment or a checkpoint before fetching it', async () => {
    const fetched: string[] = [];
    const fetchFn = (url: string) => {
      fetched.push(url);
      return Promise.resolve(new Response('schemaVersion: 1'));
    };
    const bad = [
      'https://user:secret@example.test/w.yaml',
      'https://exa mple.test/w.yaml',
      'https://-bad.example.test/w.yaml',
      'https://localhost/w.yaml',
      'https://10.0.0.1/w.yaml',
      'https://example.test/w.yaml#frag',
      'file:///etc/passwd',
    ];
    for (const workflow of bad) {
      await expect(
        loadWorkflowSource({ workflow, env: {}, bundledDir: BUNDLED_WORKFLOWS_DIR, fetch: fetchFn }),
      ).rejects.toThrow(WorkflowLoadError);
    }
    await expect(
      loadWorkflowSource({
        env: { FACTORY_WORKFLOW_URL: 'https://user:secret@example.test/w' },
        bundledDir: BUNDLED_WORKFLOWS_DIR,
        fetch: fetchFn,
      }),
    ).rejects.toThrow(/must not carry credentials/);
    expect(fetched).toEqual([]);
    expect(workflowUrl('https://Example.test/a/../w.yaml?ref=main')).toBe('https://example.test/w.yaml?ref=main');
  });

  it('sends FACTORY_WORKFLOW_TOKEN on resume only when the stored URL is FACTORY_WORKFLOW_URL', async () => {
    const auth: (string | undefined)[] = [];
    const fetchFn = (_url: string, init: RequestInit) => {
      auth.push((init.headers as Record<string, string>).authorization);
      return Promise.resolve(new Response(tiny('u')));
    };
    const env = {
      FACTORY_WORKFLOW_URL: 'https://example.test/flows/w.yaml?ref=main',
      FACTORY_WORKFLOW_TOKEN: 'wf-tok',
    };
    const opts = { env, bundledDir: BUNDLED_WORKFLOWS_DIR, fetch: fetchFn };
    const first = await loadWorkflowSource(opts);
    await loadWorkflowSource({ ...opts, workflow: first.source });
    await loadWorkflowSource({ ...opts, workflow: 'https://example.test/flows/other.yaml' });
    await loadWorkflowSource({ ...opts, env: { ...env, FACTORY_WORKFLOW_URL: 'not a url' }, workflow: first.source });
    expect(auth).toEqual(['Bearer wf-tok', 'Bearer wf-tok', undefined, undefined]);
  });

  it('parses YAML and JSON and reports schema errors with paths', () => {
    expect(parseWorkflowText(tiny('a'), 't').id).toBe('a');
    expect(
      parseWorkflowText(
        JSON.stringify({ schemaVersion: 1, id: 'j', name: 'J', steps: [{ id: 'c', label: 'C', kind: 'checks' }] }),
        't',
      ).id,
    ).toBe('j');
    expect(() => parseWorkflowText('a: [', 't')).toThrow(/not valid YAML or JSON/);
    try {
      parseWorkflowText(`${tiny('a')}env: { A: b }\n`, 't');
      expect.unreachable();
    } catch (err) {
      expect(err).toBeInstanceOf(WorkflowLoadError);
      expect((err as WorkflowLoadError).errors.join()).toMatch(/env/);
    }
  });

  it('refuses subagents on a harness that does not support them', () => {
    const yaml = `schemaVersion: 1
id: s
name: S
steps:
  - id: b
    label: B
    kind: agent
    agent: { harness: codex-cli, model: m, subagents: [{ name: helper, description: d, prompt: p }] }
    prompt: { builtin: build }
`;
    expect(() => parseWorkflowText(yaml, 't')).toThrow(/does not support subagents/);
  });
});

describe('the bundled workflows', () => {
  it('set a budget and a time limit, and use only the model ids confirmed against the agent CLI', () => {
    const confirmed = new Set(['claude-opus-5-5', 'claude-sonnet-5-5', 'claude-haiku-5-5', 'claude-fable-5-2']);
    for (const name of ['default', 'advisor'] as const) {
      const { workflow } = bundledWorkflow(name);
      expect(workflow.limits?.maxUsd).toBeGreaterThan(0);
      expect(workflow.limits?.maxMinutes).toBeGreaterThan(0);
      const agents = workflow.steps.flatMap((step) => [
        ...(step.kind === 'agent' ? [step.agent] : []),
        ...(step.gates ?? []).flatMap((gate) => (gate.type === 'review' ? [gate.agent] : [])),
      ]);
      const models = agents.flatMap((agent) => [agent.model, ...(agent.subagents ?? []).flatMap((s) => s.model ?? [])]);
      expect(models.filter((model) => !confirmed.has(model))).toEqual([]);
    }
    const reader = bundledWorkflow('advisor').workflow.steps.flatMap((step) =>
      step.kind === 'agent' ? (step.agent.subagents ?? []) : [],
    );
    expect(reader.find((s) => s.name === 'code-reader')).toMatchObject({ readOnly: true });
  });
});

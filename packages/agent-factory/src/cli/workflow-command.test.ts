import { execFileSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { afterEach, describe, expect, it, vi } from 'vitest';

import { checkRunEventStream } from '../contracts/run-events.js';
import type { CodingHarness, CredentialCheck, HarnessRequest, HarnessResult } from '../harness/types.js';
import { BUNDLED_WORKFLOWS_DIR } from '../runner/bundled.js';
import { createTempDirs } from '../support/temp-dirs.js';
import { type CapturedIo, captureIo } from '../test-support/workflow-fixtures.js';
import { cmdWorkflowEvents, cmdWorkflowRunExit, cmdWorkflowShow, cmdWorkflowValidate } from './workflow-command.js';
import { cmdWorkflowRun, progressLine, workflowFlagFromSource } from './workflow-run.js';

const temps = createTempDirs();
afterEach(() => temps.cleanup());

const capture = (): CapturedIo => captureIo();

function fixtureRepo(): string {
  const repo = temps.makeSync('agent-factory-cli-');
  const git = (...args: string[]) => execFileSync('git', args, { cwd: repo, encoding: 'utf8' });
  git('init', '-q', '-b', 'main');
  git('config', 'user.email', 'fixture@example.com');
  git('config', 'user.name', 'Fixture');
  git('config', 'commit.gpgsign', 'false');
  writeFileSync(join(repo, 'README.md'), '# fixture\n');
  git('add', '-A');
  git('commit', '-q', '-m', 'start');
  return repo;
}

class WritingHarness implements CodingHarness {
  readonly id = 'stub';
  run(request: HarnessRequest): Promise<HarnessResult> {
    writeFileSync(join(request.worktree, 'out.txt'), 'built\n');
    return Promise.resolve({ output: 'done' });
  }
}

const NO_CREDENTIAL = 'no credential in this test';

class UnreadyHarness extends WritingHarness {
  credentials(): CredentialCheck {
    return { ready: false, problem: NO_CREDENTIAL };
  }
}

const unready = (): CodingHarness => new UnreadyHarness();
const ready = (): CodingHarness => new WritingHarness();

const localWorkflow = `schemaVersion: 1
id: local
name: Local
steps:
  - { id: build, label: Build, kind: agent, agent: { harness: stub, model: m }, prompt: { text: "BUILD {{issue}}" } }
  - { id: checks, label: Checks, kind: checks, gates: [{ type: diff }, { type: command, name: built, run: "test -f out.txt" }] }
`;

const twoAgentWorkflow = `schemaVersion: 1
id: two
name: Two
steps:
  - { id: first, label: First, kind: agent, agent: { harness: stub, model: m }, prompt: { text: "FIRST" } }
  - { id: second, label: Second, kind: agent, agent: { harness: stub, model: m }, prompt: { text: "SECOND" } }
  - { id: checks, label: Checks, kind: checks, gates: [{ type: diff }] }
`;

describe('agent-factory workflow validate and show', () => {
  it('validates both bundled workflows', async () => {
    for (const name of ['default', 'advisor']) {
      const c = capture();
      expect(await cmdWorkflowValidate(join(BUNDLED_WORKFLOWS_DIR, `${name}.yaml`), c.deps)).toBe(0);
      expect(c.out.join('')).toMatch(new RegExp(`^valid: ${name} \\(schemaVersion 1, 4 steps\\)`));
    }
  });

  it('exits 2 with the schema errors for an invalid file', async () => {
    const dir = await temps.make('agent-factory-cli-wf-');
    writeFileSync(join(dir, 'bad.yaml'), 'schemaVersion: 1\nid: bad\nname: Bad\nsteps: []\nenv: {}\n');
    const c = capture();
    expect(await cmdWorkflowValidate(join(dir, 'bad.yaml'), c.deps)).toBe(2);
    expect(c.err.join('')).toMatch(/env/);
    const missing = capture();
    expect(await cmdWorkflowValidate('missing', { ...missing.deps, cwd: dir })).toBe(2);
    expect(missing.err.join('')).toMatch(/no workflow named missing/);
    writeFileSync(join(dir, 'plain'), 'schemaVersion: 1\n');
    const plain = capture();
    expect(await cmdWorkflowValidate('plain', { ...plain.deps, cwd: dir })).toBe(2);
    expect(plain.err.join('')).toMatch(/is invalid/);
  });

  it('shows a resolved bundled workflow with its sha256 and fails on an unknown name', async () => {
    const c = capture();
    expect(await cmdWorkflowShow('advisor', c.deps)).toBe(0);
    const shown = JSON.parse(c.out.join('')) as {
      source: string;
      sha256: string;
      workflow: { steps: { id: string }[] };
    };
    expect(shown.source).toBe('bundled:advisor');
    expect(shown.workflow.steps.map((s) => s.id)).toEqual(['plan', 'implement', 'checks', 'ship']);
    const bad = capture();
    expect(await cmdWorkflowShow('nope', bad.deps)).toBe(2);
  });
});

describe('agent-factory workflow run', () => {
  it('runs a brief with a stub harness, writes valid NDJSON to stdout and progress to stderr', async () => {
    const repo = fixtureRepo();
    writeFileSync(join(repo, 'wf.yaml'), localWorkflow);
    writeFileSync(join(repo, 'brief.md'), '# Build the output\n\nWrite out.txt.\n');
    execFileSync('git', ['add', '-A'], { cwd: repo });
    execFileSync('git', ['commit', '-q', '-m', 'add workflow'], { cwd: repo });
    const c = capture();
    const result = await cmdWorkflowRun(
      { brief: 'brief.md', workflow: './wf.yaml', events: '-' },
      { ...c.deps, cwd: repo, harnessFor: () => new WritingHarness() },
    );
    expect(result).toMatchObject({ outcome: 'completed', exitCode: 0, branch: 'factory/brief-build-the-output' });
    const report = checkRunEventStream(c.out.join(''));
    expect(report.errors).toEqual([]);
    expect(report.events.filter((e) => e.kind === 'run.finished')).toHaveLength(1);
    expect(c.err.join('')).toContain('[agent-factory] 1 run.started');
    expect(c.err.join('')).toContain('outcome=completed');
    const stream = c.out.join('');
    expect(stream).not.toContain(repo);
    expect(report.events[0]).toMatchObject({ data: { workflow: { source: 'file:wf.yaml' } } });
    expect(report.events.find((e) => e.kind === 'checkpoint')).toMatchObject({
      data: { stateFile: `.factory/run/${result.runId}/state.json` },
    });
  });

  it('redacts secrets in the final summary line on stderr', async () => {
    const repo = fixtureRepo();
    writeFileSync(join(repo, 'wf.yaml'), localWorkflow);
    writeFileSync(join(repo, 'brief.md'), '# Leak\n');
    execFileSync('git', ['add', '-A'], { cwd: repo });
    execFileSync('git', ['commit', '-q', '-m', 'add workflow'], { cwd: repo });
    const token = `ghp_${'z9'.repeat(15)}`;
    const leaking: CodingHarness = { id: 'stub', run: () => Promise.reject(new Error(`push failed with ${token}`)) };
    const c = capture();
    const result = await cmdWorkflowRun(
      { brief: 'brief.md', workflow: './wf.yaml', events: '-' },
      { ...c.deps, cwd: repo, harnessFor: () => leaking },
    );
    expect(result.outcome).toBe('failed');
    expect(c.err.join('')).toMatch(/\[agent-factory\] failed: push failed with <secret>/);
    expect(c.err.join('') + c.out.join('')).not.toContain(token);
  });

  it('reports a long pull request URL byte for byte in artifact.url, run.finished and the stderr summary', async () => {
    const repo = fixtureRepo();
    const remote = join(temps.makeSync('agent-factory-cli-remote-'), 'remote.git');
    execFileSync('git', ['init', '-q', '--bare', '-b', 'main', remote]);
    execFileSync('git', ['remote', 'add', 'origin', remote], { cwd: repo });
    writeFileSync(
      join(repo, 'wf.yaml'),
      `schemaVersion: 1
id: ships
name: Ships
steps:
  - { id: build, label: Build, kind: agent, agent: { harness: stub, model: m }, prompt: { text: "BUILD" } }
  - { id: ship, label: Ship, kind: ship }
`,
    );
    writeFileSync(join(repo, 'brief.md'), '# Ship it\n');
    execFileSync('git', ['add', '-A'], { cwd: repo });
    execFileSync('git', ['commit', '-q', '-m', 'add workflow'], { cwd: repo });
    execFileSync('git', ['push', '-q', 'origin', 'main'], { cwd: repo });
    const url = 'https://github.com/some-owner/some-long-repository-name/pull/1234';
    const github = {
      fetchIssue: () => Promise.reject(new Error('unused')),
      openPr: () => Promise.resolve({ number: 1234, url }),
      watchCi: () => Promise.resolve({ verdict: 'pass' as const, summary: 'CI passed', detail: '' }),
      enableAutoMerge: () => Promise.resolve(),
    };
    const events = join(repo, '.factory/run/ship.ndjson');
    const c = capture();
    const result = await cmdWorkflowRun(
      { brief: 'brief.md', workflow: './wf.yaml', events, repo: 'some-owner/some-long-repository-name' },
      { ...c.deps, cwd: repo, harnessFor: () => new WritingHarness(), github: () => github },
    );
    expect(result).toMatchObject({ outcome: 'pr-open', pr: { number: 1234, url } });
    const report = checkRunEventStream(readFileSync(events, 'utf8'));
    expect(report.errors).toEqual([]);
    const artifact = report.events.find((e) => e.kind === 'artifact');
    expect(artifact?.kind === 'artifact' && artifact.data.url).toBe(url);
    const finished = report.events.at(-1);
    expect(finished?.kind === 'run.finished' && finished.data.pr).toEqual({ number: 1234, url });
    expect(c.err.join('').split('\n')).toContain(`[agent-factory] pr-open ${url}`);
  });

  it('writes events to a file, stops on a signal and resumes from the checkpoint state file', async () => {
    const repo = fixtureRepo();
    mkdirSync(join(repo, 'flows'));
    writeFileSync(join(repo, 'flows/wf.yaml'), twoAgentWorkflow);
    writeFileSync(join(repo, 'brief.md'), 'Make it\n');
    execFileSync('git', ['add', '-A'], { cwd: repo });
    execFileSync('git', ['commit', '-q', '-m', 'add workflow'], { cwd: repo });
    const events = join(repo, '.factory/run/e.ndjson');
    const c = capture();
    let signal: (() => Promise<boolean>) | undefined;
    let removed = false;
    const stopping: CodingHarness = {
      id: 'stub',
      run: (request) => {
        if (request.prompt.startsWith('SECOND')) void signal?.();
        return new WritingHarness().run(request);
      },
    };
    const first = await cmdWorkflowRun(
      { brief: 'brief.md', workflow: 'flows/wf.yaml', events, deadline: '600000' },
      {
        ...c.deps,
        cwd: repo,
        harnessFor: () => stopping,
        onSignal: (handler) => {
          signal = handler;
          return () => {
            removed = true;
          };
        },
      },
    );
    expect(first.outcome).toBe('interrupted');
    expect(removed).toBe(true);
    const again = await cmdWorkflowRun(
      { resume: first.stateFile },
      { ...c.deps, cwd: repo, harnessFor: () => new WritingHarness() },
    );
    expect(again).toMatchObject({ runId: first.runId, outcome: 'completed' });
    expect(checkRunEventStream(readFileSync(events, 'utf8')).errors).toEqual([]);
  });

  it('refuses ambiguous or missing work, an issue without GitHub access and a bad issue number', async () => {
    const repo = fixtureRepo();
    const c = capture();
    const deps = { ...c.deps, cwd: repo, harnessFor: unready };
    await expect(cmdWorkflowRun({}, deps)).rejects.toThrow(/exactly one of --issue/);
    await expect(cmdWorkflowRun({ issue: '1', brief: 'b.md' }, deps)).rejects.toThrow(/exactly one/);
    await expect(cmdWorkflowRun({ issue: '1' }, deps)).rejects.toThrow(/needs GitHub access/);
    await expect(cmdWorkflowRun({ brief: 'missing.md' }, deps)).rejects.toThrow(/brief file not found/);
    const withGithub = { ...deps, github: () => ({ fetchIssue: async () => ({ title: 't', body: '' }) }) as never };
    await expect(cmdWorkflowRun({ issue: 'x', repo: 'acme/w' }, withGithub)).rejects.toThrow(/positive number/);
    const outside = await temps.make('agent-factory-cli-outside-');
    await expect(cmdWorkflowRun({ brief: 'b.md' }, { ...deps, cwd: outside })).rejects.toThrow(/inside a git checkout/);
    await expect(cmdWorkflowRun({ brief: 'b.md', clone: 'x' }, { ...deps, cwd: outside })).rejects.toThrow(
      /--clone needs --repo/,
    );
  });

  it('maps usage errors to exit 2', async () => {
    const repo = fixtureRepo();
    const c = capture();
    expect(await cmdWorkflowRunExit({ issue: '1', brief: 'b.md' }, { ...c.deps, cwd: repo })).toBe(2);
    expect(c.err.join('')).toMatch(/exactly one/);
  });

  it('exits 2 with one line for a bad checkpoint, deadline, repo or issue fetch', async () => {
    const repo = fixtureRepo();
    writeFileSync(join(repo, 'brief.md'), '# B\n');
    writeFileSync(join(repo, 'state.json'), '{"version":1}');
    const failing = {
      fetchIssue: () => Promise.reject(new Error('GitHub GET /repos/acme/w/issues/5 returned HTTP 404\nmore')),
    };
    const cases: [Parameters<typeof cmdWorkflowRunExit>[0], RegExp, Record<string, unknown>][] = [
      [{ resume: 'state.json' }, /^agent-factory workflow: invalid --resume: checkpoint .* is invalid: /, {}],
      [{ resume: 'missing.json' }, /^agent-factory workflow: invalid --resume: cannot read checkpoint/, {}],
      [{ brief: 'brief.md', deadline: 'soon' }, /^agent-factory workflow: invalid --deadline: --deadline must be/, {}],
      [
        { brief: 'brief.md', repo: 'not a slug' },
        /^agent-factory workflow: invalid --repo: --repo must be owner\/name/,
        {},
      ],
      [
        { issue: '5', repo: 'acme/w' },
        /^agent-factory workflow: could not fetch issue #5: GitHub GET \/repos\/acme\/w\/issues\/5 returned HTTP 404$/,
        { github: () => failing, harnessFor: ready },
      ],
      [{ brief: 'brief.md' }, new RegExp(`^agent-factory workflow: claude-cli: ${NO_CREDENTIAL}$`), {}],
    ];
    for (const [flags, message, extra] of cases) {
      const io = capture();
      expect(await cmdWorkflowRunExit(flags, { ...io.deps, cwd: repo, harnessFor: unready, ...extra })).toBe(2);
      const text = io.err.join('');
      expect(text.trimEnd().split('\n')).toHaveLength(1);
      expect(text.trimEnd()).toMatch(message);
    }
  });
});

describe('agent-factory workflow events', () => {
  it('reports a valid stream, an invalid one and an unreadable file', async () => {
    const dir = await temps.make('agent-factory-cli-events-');
    const event = (seq: number, kind: string, data: Record<string, unknown>) =>
      JSON.stringify({ v: 1, seq, ts: '2026-12-01T00:00:00.000Z', run: 'r', kind, data });
    const started = {
      runner: { version: '0.0.0' },
      workflow: { id: 'w', name: 'W', sha256: 'a'.repeat(64), source: 's', steps: [{ id: 'build', kind: 'agent' }] },
      work: {},
      branch: 'b',
      baseSha: 'c',
    };
    const done = { outcome: 'completed', durationMs: 1, totalUsd: 0 };
    writeFileSync(join(dir, 'ok.ndjson'), `${event(1, 'run.started', started)}\n${event(2, 'run.finished', done)}\n`);
    writeFileSync(join(dir, 'gap.ndjson'), `${event(1, 'run.started', started)}\n${event(3, 'run.finished', done)}\n`);
    const ok = capture();
    expect(cmdWorkflowEvents(join(dir, 'ok.ndjson'), ok.deps)).toBe(0);
    expect(ok.out.join('')).toBe('valid: 2 events, seq 1..2, 1 run.finished\n');
    const gap = capture();
    expect(cmdWorkflowEvents(join(dir, 'gap.ndjson'), gap.deps)).toBe(1);
    expect(gap.err.join('')).toMatch(/expected 2/);
    const missing = capture();
    expect(cmdWorkflowEvents(join(dir, 'none.ndjson'), missing.deps)).toBe(2);
  });
});

describe('workflow helpers', () => {
  it('maps a checkpoint source back to a --workflow value', () => {
    expect(workflowFlagFromSource('bundled:advisor')).toBe('advisor');
    expect(workflowFlagFromSource('env:FACTORY_WORKFLOW_JSON')).toBeUndefined();
    expect(workflowFlagFromSource('https://example.test/w.yaml')).toBe('https://example.test/w.yaml');
  });

  it('renders a one-line progress summary', () => {
    const line = progressLine({
      v: 1,
      seq: 3,
      ts: '2026-12-01T00:00:00.000Z',
      run: 'r',
      kind: 'gate.finished',
      step: 'checks',
      attempt: 2,
      data: { gate: 'tests', type: 'command', verdict: 'fail', durationMs: 1 },
    });
    expect(line).toBe('[agent-factory] 3 gate.finished checks#2 verdict=fail gate=tests\n');
  });
});

describe('--repo and --clone validation', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('rejects option-like or malformed values before git runs, and passes -- before the clone arguments', async () => {
    const outside = await temps.make('agent-factory-clone-');
    const bin = await temps.make('agent-factory-fake-git-');
    const log = join(bin, 'git.log');
    writeFileSync(join(bin, 'git'), `#!/bin/sh\nprintf '%s\\n' "$@" >> '${log}'\nexit 1\n`);
    chmodSync(join(bin, 'git'), 0o755);
    vi.stubEnv('PATH', `${bin}:${process.env.PATH ?? ''}`);
    writeFileSync(join(outside, 'b.md'), '# B\n');
    const c = capture();
    const deps = { ...c.deps, cwd: outside, harnessFor: unready };
    await expect(
      cmdWorkflowRun({ brief: 'b.md', clone: 'dest', repo: '--upload-pack=touch pwned' }, deps),
    ).rejects.toThrow(/--repo must be owner\/name/);
    await expect(cmdWorkflowRun({ brief: 'b.md', clone: 'dest', repo: 'acme/w/../x' }, deps)).rejects.toThrow(
      /--repo must be owner\/name/,
    );
    await expect(cmdWorkflowRun({ brief: 'b.md', clone: '--upload-pack=x', repo: 'acme/w' }, deps)).rejects.toThrow(
      /--clone must be a directory/,
    );
    await expect(cmdWorkflowRun({ brief: 'b.md', clone: 'dest', repo: 'acme/widget' }, deps)).rejects.toThrow(
      NO_CREDENTIAL,
    );
    expect(existsSync(log)).toBe(false);
    await expect(
      cmdWorkflowRun({ brief: 'b.md', clone: 'dest', repo: 'acme/widget' }, { ...deps, harnessFor: ready }),
    ).rejects.toThrow();
    expect(readFileSync(log, 'utf8').split('\n').slice(0, -1)).toEqual([
      'clone',
      '--quiet',
      '--',
      'https://github.com/acme/widget.git',
      join(outside, 'dest'),
    ]);
  });
});

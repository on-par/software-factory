import { chmodSync, existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { afterEach, describe, expect, it, vi } from 'vitest';

import { createTempDirs } from '../support/temp-dirs.js';
import { makeFixtureRepo } from '../test-support/workflow-fixtures.js';
import { commandsOnBase } from './base-red.js';
import { RunEventFinishedError, RunEventWriter, safeSummary, SUMMARY_MAX_CHARS } from './events.js';
import { commandGateEnv, evaluateGate, type GateContext, parseReviewVerdict } from './gates.js';
import { commitAll, excludeRunScratch, git, gitNetwork, RUN_SCRATCH_DIR } from './git.js';
import { WORKFLOW_HARNESSES } from '../contracts/workflow.js';
import { createHarnessResolver } from '../harness/registry.js';
import { parseDeadline, RunLimits } from './limits.js';
import { defaultGateCommandRunner } from './ports.js';
import { FAKE_OAUTH_TOKEN } from '../test-support/fake-agent.js';
import { workflowBranch } from './runner.js';
import { prBody, prTitle } from './ship.js';
import { renderFailuresBlock, renderShellTemplate, renderTemplate, type TemplateVars } from './template.js';

const temps = createTempDirs();
afterEach(async () => {
  vi.unstubAllEnvs();
  await temps.cleanup();
});

const vars: TemplateVars = { issue: 'I', repo: 'acme/w', branch: "b'x", specPath: 's.md', standards: '', failures: '' };

describe('RunEventWriter', () => {
  it('numbers events from startSeq, redacts summaries and refuses events after run.finished', () => {
    const lines: string[] = [];
    const writer = new RunEventWriter({ run: 'r', sink: (l) => lines.push(l), startSeq: 5, now: () => new Date(0) });
    writer.emit('log', { level: 'info', message: `token=ghp_${'a'.repeat(30)}` }, { step: 's', attempt: 1 });
    writer.emit('run.finished', { outcome: 'completed', durationMs: 1, totalUsd: 0 });
    expect(lines.map((l) => (JSON.parse(l) as { seq: number }).seq)).toEqual([5, 6]);
    expect(lines[0]).not.toContain('ghp_');
    expect(writer.lastSeq).toBe(6);
    expect(writer.finished).toBe(true);
    expect(() => writer.emit('log', { level: 'info', message: 'late' })).toThrow(RunEventFinishedError);
  });

  it('caps every free-text field before validation, not only summaries', () => {
    const lines: string[] = [];
    const writer = new RunEventWriter({ run: 'r', sink: (line) => lines.push(line) });
    const event = writer.emit('artifact', { name: 'n'.repeat(5000), path: 'p'.repeat(5000) });
    expect(event.kind === 'artifact' && event.data.name.length).toBe(SUMMARY_MAX_CHARS);
    expect(event.kind === 'artifact' && event.data.path?.length).toBe(SUMMARY_MAX_CHARS);
  });

  it('keeps a long pull request URL and a long relative path byte for byte and cleans userinfo and a token query', () => {
    const lines: string[] = [];
    const writer = new RunEventWriter({ run: 'r', sink: (line) => lines.push(line) });
    const url = 'https://github.com/some-owner/some-long-repository-name/pull/1234';
    const path = '.factory/run/wf-20261202-142233-a1b2c3d4e5f6a7b8c9/spec.md';
    const kept = writer.emit('artifact', { name: 'pull-request', url, path });
    expect(kept.kind === 'artifact' && kept.data).toEqual({ name: 'pull-request', url, path });
    const cleaned = writer.emit('artifact', {
      name: 'pull-request',
      url: `https://x-access-token:ghp_${'a'.repeat(30)}@github.com/o/r/pull/1?token=${'t0k3n'.repeat(3)}`,
    });
    expect(cleaned.kind === 'artifact' && cleaned.data.url).toBe('https://github.com/o/r/pull/1');
    const finished = writer.emit('run.finished', {
      outcome: 'pr-open',
      pr: { number: 1234, url: `${url}?access_token=abc` },
      durationMs: 1,
      totalUsd: 0,
    });
    expect(finished.kind === 'run.finished' && finished.data.pr?.url).toBe(url);
    expect(lines.join('')).not.toContain('ghp_');
  });

  it('caps summaries', () => {
    expect(safeSummary('x '.repeat(SUMMARY_MAX_CHARS))).toHaveLength(SUMMARY_MAX_CHARS);
  });
});

describe('limits', () => {
  it('parses ISO deadlines, epoch milliseconds and durations', () => {
    expect(parseDeadline('2026-12-01T00:00:00Z', 0)).toBe(Date.parse('2026-12-01T00:00:00Z'));
    expect(parseDeadline('1800000000000', 0)).toBe(1_800_000_000_000);
    expect(parseDeadline('5000', 1000)).toBe(6000);
    expect(() => parseDeadline('soon', 0)).toThrow(/ISO-8601/);
  });

  it('reports the earliest of maxMinutes and the deadline and a spent budget', () => {
    let now = 0;
    const limits = new RunLimits({ maxUsd: 1, maxMinutes: 1, deadlineMs: 30_000, startedAtMs: 0, now: () => now });
    expect(limits.remainingMs()).toBe(30_000);
    expect(limits.check()).toBeNull();
    now = 30_000;
    expect(limits.check()).toMatchObject({ kind: 'timeout' });
    limits.addUsd(1);
    expect(limits.check()).toMatchObject({ kind: 'budget' });
    expect(new RunLimits({ startedAtMs: 0 }).remainingMs()).toBeUndefined();
  });

  it('counts maxMinutes from active time carried over from earlier sessions, and keeps the deadline absolute', () => {
    let now = 10_000_000;
    const limits = new RunLimits({ maxMinutes: 1, startedAtMs: now, activeMsBefore: 40_000, now: () => now });
    expect(limits.activeMs()).toBe(40_000);
    expect(limits.remainingMs()).toBe(20_000);
    now += 19_999;
    expect(limits.check()).toBeNull();
    now += 1;
    expect(limits.activeMs()).toBe(60_000);
    expect(limits.check()).toMatchObject({ kind: 'timeout' });
    const deadline = new RunLimits({ deadlineMs: 5000, startedAtMs: 10_000, activeMsBefore: 0, now: () => 10_000 });
    expect(deadline.check()).toMatchObject({ kind: 'timeout' });
  });
});

describe('templates and helpers', () => {
  it('renders known variables, shell-escapes in command gates and leaves unknown tokens', () => {
    expect(renderTemplate('{{ branch }} {{nope}}', vars)).toBe("b'x {{nope}}");
    expect(renderShellTemplate('echo {{branch}}', vars)).toBe(`echo 'b'\\''x'`);
    expect(renderFailuresBlock([])).toBe('');
  });

  it('parses the last review verdict line', () => {
    expect(parseReviewVerdict('VERDICT: FAIL\nfixed\n`VERDICT: PASS`')).toBe('pass');
    expect(parseReviewVerdict('verdict: fail')).toBe('fail');
    expect(parseReviewVerdict('nothing')).toBeUndefined();
  });

  it('builds the known harnesses once and names the known ones for an unknown id', () => {
    const resolve = createHarnessResolver();
    for (const id of WORKFLOW_HARNESSES) expect(resolve(id).id).toBe(id);
    expect(createHarnessResolver({ stubAll: true })('claude-cli').id).toBe('stub');
    expect(resolve('claude-cli')).toBe(resolve('claude-cli'));
    expect(() => resolve('nope')).toThrow(/unknown harness nope \(known: claude-cli/);
  });

  it('titles and describes the pull request', () => {
    expect(prTitle({ issue: 2, title: 'T', body: '' })).toBe('T (#2)');
    const body = prBody({
      work: { title: 'B', body: '' },
      specFile: '/nonexistent',
      workflowId: 'w',
      workflowSha: 'a'.repeat(64),
    });
    expect(body).toContain('Brief: B');
    expect(body).not.toContain('## Spec');
  });

  it('keeps a harness credential out of the branch name, pull request title and body', async () => {
    vi.stubEnv('CLAUDE_CODE_OAUTH_TOKEN', FAKE_OAUTH_TOKEN);
    const dir = await temps.make('agent-factory-spec-');
    const specFile = join(dir, 'spec.md');
    writeFileSync(specFile, `Uses ${FAKE_OAUTH_TOKEN} to sign in.\n`);
    const work = { title: `Rotate ${FAKE_OAUTH_TOKEN}`, body: '' };
    expect(workflowBranch(work)).toBe('factory/brief-rotate-secret');
    expect(prTitle({ ...work, issue: 3 })).toBe('Rotate <secret> (#3)');
    const body = prBody({ work, specFile, workflowId: 'w', workflowSha: 'a'.repeat(64) });
    expect(body.includes(FAKE_OAUTH_TOKEN)).toBe(false);
    expect(body).toContain('Uses <secret> to sign in.');
  });
});

describe('gates against a fixture checkout', () => {
  function ctx(repoDir: string, baseSha: string, more: Partial<GateContext> = {}): GateContext {
    return {
      repoDir,
      baseSha,
      vars,
      runCommand: defaultGateCommandRunner,
      runReview: async () => 'VERDICT: PASS',
      headSha: async () => baseSha,
      remainingMs: () => 5000,
      ...more,
    };
  }

  it('fails a file gate that leaves the checkout and a ci gate without a pull request', async () => {
    const { repoDir } = makeFixtureRepo(temps);
    expect(await evaluateGate({ type: 'file', path: '../outside' }, ctx(repoDir, 'HEAD'))).toMatchObject({
      verdict: 'fail',
    });
    expect(await evaluateGate({ type: 'ci' }, ctx(repoDir, 'HEAD'))).toMatchObject({
      verdict: 'fail',
      summary: 'no pull request to watch CI on',
    });
  });

  it('skips an auto command with nothing to run and runs every lint command', async () => {
    const { repoDir } = makeFixtureRepo(temps, {
      'tsconfig.json': '{}',
      'package.json': '{"scripts":{"lint":"exit 0"}}',
    });
    expect(await evaluateGate({ type: 'command', name: 'compile', run: 'auto' }, ctx(repoDir, 'HEAD'))).toMatchObject({
      verdict: 'pass',
      summary: 'no compile command found; skipped',
    });
    const lint = await evaluateGate({ type: 'command', name: 'lint', run: 'auto' }, ctx(repoDir, 'HEAD'));
    expect(lint.commands).toEqual([
      ['npm', 'run', 'lint'],
      ['npx', 'tsc', '--noEmit'],
    ]);
  });

  it('reports a timed-out command', async () => {
    const { repoDir } = makeFixtureRepo(temps);
    const slow = await evaluateGate(
      { type: 'command', name: 'slow', run: 'sleep 5' },
      ctx(repoDir, 'HEAD', { runCommand: async () => ({ exitCode: 0, output: 'x'.repeat(7000), timedOut: true }) }),
    );
    expect(slow).toMatchObject({ verdict: 'fail', summary: 'slow timed out' });
    expect(slow.detail).toMatch(/^Command: sh -c sleep 5\n\n\.\.\./);
  });

  it('passes the issue, standards and failures to a command gate as environment variables, never in the summary', async () => {
    const { repoDir } = makeFixtureRepo(temps);
    const hostile = {
      ...vars,
      issue: '"; touch pwned; echo "',
      failures: '$(touch pwned2)',
      standards: '`touch pwned3`',
    };
    const gate = {
      type: 'command' as const,
      name: 'echoes',
      run: 'printf "%s|%s|%s|%s" "$AGENT_FACTORY_ISSUE" "$AGENT_FACTORY_FAILURES" "$AGENT_FACTORY_STANDARDS" "$AGENT_FACTORY_BRANCH" > seen.txt; exit 3',
    };
    const result = await evaluateGate(gate, ctx(repoDir, 'HEAD', { vars: hostile }));
    expect(result).toMatchObject({ verdict: 'fail', summary: 'echoes exited 3' });
    expect(readFileSync(join(repoDir, 'seen.txt'), 'utf8')).toBe(
      `${hostile.issue}|${hostile.failures}|${hostile.standards}|b'x`,
    );
    expect(['pwned', 'pwned2', 'pwned3'].filter((f) => existsSync(join(repoDir, f)))).toEqual([]);
    const passing = await evaluateGate({ ...gate, run: 'true' }, ctx(repoDir, 'HEAD'));
    expect(passing).toMatchObject({ verdict: 'pass', summary: 'echoes: 1 command(s) passed' });
  });

  it('caps each AGENT_FACTORY_* value at 100 KiB of UTF-8 without splitting a character', () => {
    const issue = '\u20ac'.repeat(60_000);
    const env = commandGateEnv({ ...vars, issue, standards: 'short' });
    const capped = env.AGENT_FACTORY_ISSUE;
    expect(Buffer.byteLength(capped, 'utf8')).toBeLessThanOrEqual(100 * 1024);
    expect(Buffer.byteLength(capped, 'utf8')).toBeGreaterThan(100 * 1024 - 3);
    expect(issue.startsWith(capped)).toBe(true);
    expect(env.AGENT_FACTORY_STANDARDS).toBe('short');
  });

  it('does not call a command that cannot be started on the base commit a red base', async () => {
    const { repoDir } = makeFixtureRepo(temps);
    const head = await git(repoDir, ['rev-parse', 'HEAD']);
    const base = await commandsOnBase({
      repoDir,
      baseSha: head,
      commands: [['agent-factory-no-such-binary']],
      timeoutMs: 5000,
      run: defaultGateCommandRunner,
    });
    expect(base).toMatchObject({ verdict: 'unknown', summary: expect.stringContaining('could not start') });
    let calls = 0;
    const gate = await evaluateGate(
      { type: 'command', name: 'gone', run: 'agent-factory-no-such-binary' },
      ctx(repoDir, head, {
        runCommand: async () => {
          calls += 1;
          return { exitCode: 127, output: 'spawn E2BIG', timedOut: false, startFailed: true };
        },
      }),
    );
    expect(calls).toBe(1);
    expect(gate).toMatchObject({ verdict: 'fail', summary: 'gone could not be started' });
  });

  it('says unknown when the base commit cannot be checked out or its install fails', async () => {
    const { repoDir } = makeFixtureRepo(temps, { 'package.json': '{}' });
    const missing = await commandsOnBase({
      repoDir,
      baseSha: 'f'.repeat(40),
      commands: [['true']],
      timeoutMs: 5000,
      run: defaultGateCommandRunner,
    });
    expect(missing.verdict).toBe('unknown');
    const head = (
      await defaultGateCommandRunner(['git', 'rev-parse', 'HEAD'], { cwd: repoDir, timeoutMs: 5000 })
    ).output.trim();
    const install = await commandsOnBase({
      repoDir,
      baseSha: head,
      commands: [['true']],
      timeoutMs: 5000,
      run: async (argv) => ({ exitCode: argv[0] === 'npm' ? 1 : 0, output: '', timedOut: false }),
    });
    expect(install).toMatchObject({
      verdict: 'unknown',
      summary: expect.stringContaining('dependency install failed'),
    });
    writeFileSync(join(repoDir, 'scratch.txt'), 'x');
  });
});

describe('GitHub tokens in child processes', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('reach only the runner network git commands, not local git commands or a command gate', async () => {
    vi.stubEnv('GH_TOKEN', 'gh-token-value');
    vi.stubEnv('GITHUB_TOKEN', 'github-token-value');
    const { repoDir } = makeFixtureRepo(temps);
    const alias = ['-c', 'alias.token=!echo "${GH_TOKEN:-none} ${GITHUB_TOKEN:-none}"', 'token'];
    expect(await gitNetwork(repoDir, alias)).toBe('gh-token-value github-token-value');
    expect(await git(repoDir, alias)).toBe('none none');
    const gate = await defaultGateCommandRunner(['sh', '-c', 'printenv GH_TOKEN || echo none'], {
      cwd: repoDir,
      timeoutMs: 5000,
    });
    expect(gate.output.trim()).toBe('none');
  });
});

describe('runner git hooks', () => {
  it('do not run for the runner commits, checkouts or pushes', async () => {
    const { repoDir } = makeFixtureRepo(temps);
    const marker = join(repoDir, '..', 'hook-ran');
    for (const hook of ['pre-commit', 'post-commit', 'post-checkout', 'pre-push']) {
      const file = join(repoDir, '.git/hooks', hook);
      writeFileSync(file, `#!/bin/sh\necho ${hook} >> '${marker}'\n`);
      chmodSync(file, 0o755);
    }
    writeFileSync(join(repoDir, 'new.txt'), 'x');
    expect(await commitAll(repoDir, 'runner commit')).toBe(true);
    await git(repoDir, ['checkout', '--quiet', '-b', 'factory/hooks']);
    await gitNetwork(repoDir, ['push', '--quiet', 'origin', 'HEAD:refs/heads/factory/hooks']);
    expect(existsSync(marker)).toBe(false);
  });
});

describe('excludeRunScratch', () => {
  it('adds the run scratch directory once, after existing lines, through one open file', async () => {
    const { repoDir } = makeFixtureRepo(temps);
    const exclude = join(repoDir, '.git/info/exclude');
    rmSync(exclude, { force: true });
    await excludeRunScratch(repoDir);
    expect(readFileSync(exclude, 'utf8')).toBe(`/${RUN_SCRATCH_DIR}/\n`);
    writeFileSync(exclude, '*.log');
    await excludeRunScratch(repoDir);
    await excludeRunScratch(repoDir);
    expect(readFileSync(exclude, 'utf8')).toBe(`*.log\n/${RUN_SCRATCH_DIR}/\n`);
  });
});

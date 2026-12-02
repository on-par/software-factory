import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import { checkRunEventStream } from '../contracts/run-events.js';
import { CLAUDE_NO_CREDENTIAL, CODEX_NO_CREDENTIAL } from '../harness/credentials.js';
import { createTempDirs } from '../support/temp-dirs.js';
import {
  FAKE_API_KEY,
  FAKE_OAUTH_TOKEN,
  SEEN_CREDENTIAL_ENV,
  spawnBin,
  writeFailingTool,
  writeFakeClaude,
} from '../test-support/fake-agent.js';
import { makeFixtureRepo } from '../test-support/workflow-fixtures.js';

const temps = createTempDirs();
afterEach(() => temps.cleanup());

const WORKFLOW = `schemaVersion: 1
id: creds
name: Credentials
steps:
  - { id: build, label: Build, kind: agent, agent: { harness: claude-cli, model: claude-sonnet-5-5 }, prompt: { text: "BUILD" } }
  - { id: checks, label: Checks, kind: checks, gates: [{ type: diff }] }
`;

type SeenName = (typeof SEEN_CREDENTIAL_ENV)[number];

interface Sandbox {
  repoDir: string;
  tools: string;
  seen: string;
  stateDir: string;
  workflow: string;
  brief: string;
  env: (credentials: Partial<Record<SeenName, string>>) => NodeJS.ProcessEnv;
}

function sandbox(briefText = '# Add a file\n\nAdd built.txt.\n'): Sandbox {
  const { repoDir } = makeFixtureRepo(temps);
  const tools = temps.makeSync('agent-factory-creds-');
  writeFakeClaude(tools);
  writeFailingTool(tools, 'security');
  writeFailingTool(tools, 'codex');
  const seen = join(tools, 'seen');
  mkdirSync(seen);
  const workflow = join(tools, 'creds.yaml');
  const brief = join(tools, 'brief.md');
  writeFileSync(workflow, WORKFLOW);
  writeFileSync(brief, briefText);
  const env = (credentials: Partial<Record<SeenName, string>>): NodeJS.ProcessEnv => ({
    PATH: `${tools}:${process.env.PATH ?? ''}`,
    HOME: tools,
    XDG_CONFIG_HOME: join(tools, 'xdg'),
    CLAUDE_CONFIG_DIR: join(tools, 'claude-config'),
    FAKE_ENV_SEEN: seen,
    ...credentials,
  });
  return { repoDir, tools, seen, stateDir: join(tools, 'state'), workflow, brief, env };
}

async function runBin(box: Sandbox, credentials: Partial<Record<SeenName, string>>) {
  const run = spawnBin(
    ['workflow', 'run', '--brief', box.brief, '--workflow', box.workflow, '--events', '-', '--state-dir', box.stateDir],
    box.repoDir,
    box.env(credentials),
  );
  const { code } = await run.exited;
  return { code, stdout: run.stdout(), stderr: run.stderr() };
}

async function versionJson(box: Sandbox, credentials: Partial<Record<SeenName, string>>) {
  const run = spawnBin(['--version', '--json'], box.repoDir, box.env(credentials));
  const { code } = await run.exited;
  expect(code, run.stderr()).toBe(0);
  return { text: run.stdout(), parsed: JSON.parse(run.stdout()) as { harnesses: Record<string, unknown> } };
}

function seenBy(box: Sandbox, name: SeenName): string | undefined {
  const file = join(box.seen, name);
  return existsSync(file) ? readFileSync(file, 'utf8') : undefined;
}

function expectCompleted(result: { code: number | null; stdout: string; stderr: string }): void {
  expect(result.code, result.stderr).toBe(0);
  const report = checkRunEventStream(result.stdout);
  expect(report.errors).toEqual([]);
  expect(report.events.at(-1)).toMatchObject({ kind: 'run.finished', data: { outcome: 'completed' } });
}

describe('agent-factory accepts the credential setup software-factory accepts', () => {
  it('runs a claude-cli workflow with only CLAUDE_CODE_OAUTH_TOKEN set and the agent CLI receives that token', async () => {
    const box = sandbox();
    expectCompleted(await runBin(box, { CLAUDE_CODE_OAUTH_TOKEN: FAKE_OAUTH_TOKEN }));
    expect(seenBy(box, 'CLAUDE_CODE_OAUTH_TOKEN') === FAKE_OAUTH_TOKEN).toBe(true);
    expect(seenBy(box, 'ANTHROPIC_API_KEY')).toBeUndefined();
    expect(existsSync(join(box.repoDir, 'built.txt'))).toBe(true);
  });

  it('still runs with only ANTHROPIC_API_KEY set and the agent CLI receives that key', async () => {
    const box = sandbox();
    expectCompleted(await runBin(box, { ANTHROPIC_API_KEY: FAKE_API_KEY }));
    expect(seenBy(box, 'ANTHROPIC_API_KEY') === FAKE_API_KEY).toBe(true);
    expect(seenBy(box, 'CLAUDE_CODE_OAUTH_TOKEN')).toBeUndefined();
  });

  it('with both set, reports ANTHROPIC_API_KEY as the credential in use and passes both to the agent CLI unchanged', async () => {
    const box = sandbox();
    const both = { CLAUDE_CODE_OAUTH_TOKEN: FAKE_OAUTH_TOKEN, ANTHROPIC_API_KEY: FAKE_API_KEY };
    const version = await versionJson(box, both);
    expect(version.parsed.harnesses['claude-cli']).toEqual({ ready: true, credential: 'ANTHROPIC_API_KEY' });
    expectCompleted(await runBin(box, both));
    expect(seenBy(box, 'ANTHROPIC_API_KEY') === FAKE_API_KEY).toBe(true);
    expect(seenBy(box, 'CLAUDE_CODE_OAUTH_TOKEN') === FAKE_OAUTH_TOKEN).toBe(true);
  });

  it('with no credential and no stored login, stops before any agent starts with the software-factory message', async () => {
    const box = sandbox();
    const result = await runBin(box, {});
    expect(result.code).toBe(2);
    expect(result.stderr).toBe(`agent-factory workflow: claude-cli: ${CLAUDE_NO_CREDENTIAL}\n`);
    expect(result.stdout).toBe('');
    for (const name of SEEN_CREDENTIAL_ENV) expect(seenBy(box, name)).toBeUndefined();
    expect(existsSync(join(box.repoDir, 'built.txt'))).toBe(false);
    const version = await versionJson(box, {});
    expect(version.parsed.harnesses).toEqual({
      'claude-cli': { ready: false, problem: CLAUDE_NO_CREDENTIAL },
      'codex-cli': { ready: false, problem: CODEX_NO_CREDENTIAL },
    });
  });

  it('reports an OAuth-token-only setup as ready in --version --json, by name only', async () => {
    const box = sandbox();
    const version = await versionJson(box, { CLAUDE_CODE_OAUTH_TOKEN: FAKE_OAUTH_TOKEN });
    expect(version.parsed.harnesses['claude-cli']).toEqual({ ready: true, credential: 'CLAUDE_CODE_OAUTH_TOKEN' });
    expect(version.text.includes(FAKE_OAUTH_TOKEN)).toBe(false);
  });

  it('keeps the token out of events, progress logs, stdout and state.json even when the brief quotes it', async () => {
    const box = sandbox(`# Rotate ${FAKE_OAUTH_TOKEN}\n\nThe value ${FAKE_OAUTH_TOKEN} was pasted here.\n`);
    const result = await runBin(box, { CLAUDE_CODE_OAUTH_TOKEN: FAKE_OAUTH_TOKEN });
    expectCompleted(result);
    const runId = checkRunEventStream(result.stdout).events[0].run;
    const eventsFile = readFileSync(join(box.repoDir, '.factory/run', runId, 'events.ndjson'), 'utf8');
    const state = readFileSync(join(box.stateDir, 'state.json'), 'utf8');
    for (const text of [result.stdout, result.stderr, eventsFile, state]) {
      expect(text.includes(FAKE_OAUTH_TOKEN)).toBe(false);
    }
    expect(eventsFile).toContain('<secret>');
    expect(JSON.parse(state)).toMatchObject({ work: { title: 'Rotate <secret>' } });
  });
});

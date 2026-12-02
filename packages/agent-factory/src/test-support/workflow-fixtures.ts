import { execFileSync } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

import { checkRunEventStream, type RunEvent } from '../contracts/run-events.js';
import {
  type CodingHarness,
  HarnessError,
  type HarnessRequest,
  type HarnessResult,
  type HarnessUsage,
} from '../harness/types.js';
import { BUNDLED_WORKFLOWS_DIR } from '../runner/bundled.js';
import type { CiVerdict, OpenPrInput, WorkflowGithub, WorkflowPr } from '../runner/ports.js';
import { resolveWorkflow, type WorkflowBundle } from '../runner/resolver.js';
import { runWorkflow, type RunWorkflowOptions, type RunWorkflowResult } from '../runner/runner.js';
import type { createTempDirs } from '../support/temp-dirs.js';

export function writeFiles(dir: string, files: Record<string, string>): string {
  for (const [path, content] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, path)), { recursive: true });
    writeFileSync(join(dir, path), content);
  }
  return dir;
}

export interface CapturedIo {
  out: string[];
  err: string[];
  deps: { out: (text: string) => void; err: (text: string) => void; env: NodeJS.ProcessEnv; cwd?: string };
}

export function captureIo(cwd?: string): CapturedIo {
  const out: string[] = [];
  const err: string[] = [];
  const write = (into: string[]) => (text: string) => {
    into.push(text);
  };
  return {
    out,
    err,
    deps: { out: write(out), err: write(err), env: { XDG_CONFIG_HOME: '/nonexistent' }, ...(cwd ? { cwd } : {}) },
  };
}

export function sh(cwd: string, ...args: string[]): string {
  return execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
}

export function makeFixtureRepo(
  temps: ReturnType<typeof createTempDirs>,
  files: Record<string, string> = {},
): { repoDir: string; remote: string } {
  const root = temps.makeSync('agent-factory-fixture-');
  const remote = join(root, 'remote.git');
  const repoDir = join(root, 'repo');
  mkdirSync(repoDir);
  execFileSync('git', ['init', '-q', '--bare', '-b', 'main', remote]);
  sh(repoDir, 'init', '-q', '-b', 'main');
  sh(repoDir, 'config', 'user.email', 'fixture@example.com');
  sh(repoDir, 'config', 'user.name', 'Fixture');
  sh(repoDir, 'config', 'commit.gpgsign', 'false');
  writeFiles(repoDir, { 'README.md': '# fixture\n', 'scripts/verify.sh': 'exit 0\n', ...files });
  sh(repoDir, 'add', '-A');
  sh(repoDir, 'commit', '-q', '-m', 'fixture start');
  sh(repoDir, 'remote', 'add', 'origin', remote);
  sh(repoDir, 'push', '-q', '-u', 'origin', 'main');
  return { repoDir, remote };
}

export interface ScriptedTurn {
  output?: string;
  files?: Record<string, string>;
  spec?: string;
  commit?: string;
  usage?: HarnessUsage;
  fail?: HarnessError;
  hang?: boolean;
  before?: () => Promise<void> | void;
}

export type ScriptedRole = (request: HarnessRequest, call: number) => ScriptedTurn;

export class ScriptedHarness implements CodingHarness {
  readonly requests: HarnessRequest[] = [];
  private calls = 0;

  constructor(
    private readonly script: ScriptedRole,
    readonly id = 'scripted',
  ) {}

  get prompts(): string[] {
    return this.requests.map((request) => request.prompt);
  }

  async run(request: HarnessRequest): Promise<HarnessResult> {
    this.requests.push(request);
    this.calls += 1;
    const turn = this.script(request, this.calls);
    await turn.before?.();
    if (turn.hang) return new Promise<HarnessResult>(() => undefined);
    if (turn.fail) throw turn.fail;
    const files = { ...turn.files, ...(turn.spec === undefined ? {} : { [request.specPath]: turn.spec }) };
    for (const [path, content] of Object.entries(files)) {
      mkdirSync(dirname(join(request.worktree, path)), { recursive: true });
      writeFileSync(join(request.worktree, path), content);
    }
    if (turn.commit) {
      sh(request.worktree, 'add', '-A');
      sh(request.worktree, 'commit', '-q', '-m', turn.commit);
    }
    return { output: turn.output ?? 'done', ...(turn.usage ? { usage: turn.usage } : {}) };
  }
}

type Role = 'plan' | 'build' | 'review';

function roleOf(request: HarnessRequest): Role {
  if (request.role === 'review') return 'review';
  return request.step === 'plan' ? 'plan' : 'build';
}

const FALLBACKS: Record<Role, ScriptedRole> = {
  review: () => ({ output: 'Looks right.\nVERDICT: PASS' }),
  plan: () => ({ spec: '# Spec\n\nAdd hello.txt.\n' }),
  build: (_request, n) => ({ files: { 'hello.txt': `hello ${n}\n` } }),
};

export function byRole(roles: Partial<Record<Role, ScriptedRole>>): ScriptedRole {
  const counts: Record<Role, number> = { plan: 0, build: 0, review: 0 };
  return (request) => {
    const role = roleOf(request);
    counts[role] += 1;
    return (roles[role] ?? FALLBACKS[role])(request, counts[role]);
  };
}

export class FakeWorkflowGithub implements WorkflowGithub {
  readonly prs: (OpenPrInput & WorkflowPr)[] = [];
  readonly autoMerged: number[] = [];
  readonly watched: string[] = [];

  constructor(private readonly ci: CiVerdict[] = []) {}

  openPr(input: OpenPrInput): Promise<WorkflowPr> {
    const existing = this.prs.find((p) => p.branch === input.branch);
    if (existing) return Promise.resolve({ number: existing.number, url: existing.url });
    const pr = { ...input, number: 100 + this.prs.length, url: `https://example.test/pr/${100 + this.prs.length}` };
    this.prs.push(pr);
    return Promise.resolve({ number: pr.number, url: pr.url });
  }

  watchCi(input: { sha: string }): Promise<CiVerdict> {
    this.watched.push(input.sha);
    return Promise.resolve(this.ci.shift() ?? { verdict: 'pass', summary: 'CI passed', detail: '' });
  }

  enableAutoMerge(pr: WorkflowPr): Promise<void> {
    this.autoMerged.push(pr.number);
    return Promise.resolve();
  }
}

export function bundledWorkflow(name: 'default' | 'advisor'): WorkflowBundle {
  const path = join(BUNDLED_WORKFLOWS_DIR, `${name}.yaml`);
  return resolveWorkflow(
    {
      source: `bundled:${name}`,
      text: readFileSync(path, 'utf8'),
      baseDir: BUNDLED_WORKFLOWS_DIR,
      bundled: true,
    },
    BUNDLED_WORKFLOWS_DIR,
  );
}

export function inlineWorkflow(yamlOrJson: string): WorkflowBundle {
  return resolveWorkflow({ source: 'test', text: yamlOrJson, bundled: false }, BUNDLED_WORKFLOWS_DIR);
}

export interface FixtureRun {
  result: RunWorkflowResult;
  events: RunEvent[];
  errors: string[];
  lines: string;
}

export async function runFixture(options: Omit<RunWorkflowOptions, 'sink'>): Promise<FixtureRun> {
  let lines = '';
  const result = await runWorkflow({
    ...options,
    sink: (line) => {
      lines += line;
    },
  });
  const report = checkRunEventStream(lines);
  return { result, events: report.events, errors: report.errors, lines };
}

export function kinds(events: RunEvent[]): string[] {
  return events.map((e) => (e.step ? `${e.kind}:${e.step}` : e.kind));
}

export function failure(kind: string, resetAt?: string): HarnessError {
  return new HarnessError({ kind, message: `provider said ${kind}`, ...(resetAt ? { resetAt } : {}) });
}

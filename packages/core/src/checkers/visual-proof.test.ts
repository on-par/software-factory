import { resolve } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { createTempDirs } from '../harness/temp-dir.js';
import { VisualProofConfigSchema } from '../config/visual-proof-section.js';
import {
  classifyVisualProof,
  runVisualProofCapture,
  type VisualProofCaptureDeps,
  type VisualProofRoute,
} from './visual-proof.js';
import { validateVisualProofManifest } from './visual-proof-manifest.js';
import { cmdResult, noisePng } from '../test-support/visual-proof-test-helpers.js';

const HEAD = 'a'.repeat(40);
const RUN = 'run-1';
const VIEWPORT = { width: 1280, height: 800 };

const config = VisualProofConfigSchema.parse({
  uiPaths: ['src/ui/**', 'web/*.css'],
  routes: [
    { route: '/settings', assert: 'Settings', paths: ['src/ui/settings/**'] },
    { route: '/home', assert: 'Welcome', paths: ['src/ui/home/**'] },
    { route: '/about', assert: 'About', paths: ['src/ui/about/**'] },
    { route: '/help', assert: 'Help', paths: ['src/ui/help/**'] },
  ],
  command: ['node', 'capture.mjs'],
  maxCaptures: 2,
});

const route = (r: string, assert = 'Settings'): VisualProofRoute => ({
  route: r,
  state: 'default',
  assert,
  viewport: VIEWPORT,
});

describe('classifyVisualProof', () => {
  it('is not required without config or plan routes', () => {
    expect(classifyVisualProof({ changedFiles: ['src/ui/a.ts'], config: undefined, planRoutes: [] })).toEqual({
      required: false,
    });
  });

  it('requires visualProof config when the plan names a screenshot', () => {
    const r = classifyVisualProof({ changedFiles: [], config: undefined, planRoutes: ['/settings'] });
    expect(r).toEqual({
      required: true,
      routes: [],
      diagnostic:
        "visual proof required by the plan's screenshot entries (/settings) but .factory config has no visualProof section — add visualProof.uiPaths, routes and command",
    });
  });

  it('is not required for non-UI changes', () => {
    expect(classifyVisualProof({ changedFiles: ['README.md', 'src/server.ts'], config, planRoutes: [] })).toEqual({
      required: false,
    });
  });

  it('requires proof from uiPaths even when the plan has no screenshot entry', () => {
    const r = classifyVisualProof({ changedFiles: ['src/ui/settings/form.tsx'], config, planRoutes: [] });
    expect(r).toMatchObject({ required: true, routes: [{ route: '/settings', state: 'default', assert: 'Settings' }] });
    expect(r).not.toHaveProperty('diagnostic');
  });

  it('selects only configured routes whose paths match changed files, capped at maxCaptures', () => {
    const r = classifyVisualProof({
      changedFiles: ['src/ui/home/a.ts', 'src/ui/about/b.ts', 'src/ui/help/c.ts'],
      config,
      planRoutes: [],
    });
    expect(r).toMatchObject({ required: true });
    if (r.required) {
      expect(r.routes.map((x) => x.route)).toEqual(['/home', '/about']);
      expect(r.diagnostic).toBeUndefined();
    }
  });

  it('reports uncovered UI files as a non-success', () => {
    const r = classifyVisualProof({ changedFiles: ['src/ui/settings/a.ts', 'web/app.css'], config, planRoutes: [] });
    expect(r).toMatchObject({ required: true, uncovered: ['web/app.css'] });
    expect(r).not.toHaveProperty('diagnostic');
  });

  it('selects a configured plan route and never invents an unconfigured one', () => {
    const r = classifyVisualProof({ changedFiles: [], config, planRoutes: ['/help', '/nope'] });
    expect(r).toMatchObject({
      required: true,
      routes: [{ route: '/help' }],
      diagnostic: 'plan screenshot route /nope is not in visualProof.routes',
    });
  });
});

describe('classifyVisualProof test-file exclusion (#4300)', () => {
  const raw = {
    uiPaths: ['src/ui/**/*.tsx'],
    routes: [{ route: '/items', assert: 'Items', paths: ['src/ui/items/**/item-*.tsx'] }],
    command: ['node', 'capture.mjs'],
  };
  const config = VisualProofConfigSchema.parse(raw);

  it('does not require proof when the only UI-path changes are test files (#4300)', () => {
    const changedFiles = ['src/ui/items/item-row.spec.tsx', 'src/ui/other/x.test.tsx', 'src/ui/__tests__/y.tsx'];
    expect(classifyVisualProof({ changedFiles, config, planRoutes: [] })).toEqual({ required: false });
  });

  it('selects routes from the component alone and never reports its spec as uncovered (#4300)', () => {
    const changedFiles = ['src/ui/items/item-row.tsx', 'src/ui/items/item-row.spec.tsx'];
    const result = classifyVisualProof({ changedFiles, config, planRoutes: [] });
    expect(result.required).toBe(true);
    if (result.required) expect(result.routes.map((r) => r.route)).toEqual(['/items']);
    expect(result).not.toHaveProperty('uncovered');
  });

  it('still reports an uncovered non-test UI file next to excluded test files (#4300)', () => {
    const changedFiles = ['src/ui/other/panel.tsx', 'src/ui/other/panel.test.tsx'];
    const result = classifyVisualProof({ changedFiles, config, planRoutes: [] });
    expect(result).toMatchObject({ required: true, uncovered: ['src/ui/other/panel.tsx'] });
  });

  it('visualProof.excludePaths extends the default exclusions (#4300)', () => {
    const changedFiles = ['src/ui/other/a.stories.tsx', 'src/ui/other/a.spec.tsx'];
    const extended = VisualProofConfigSchema.parse({ ...raw, excludePaths: ['src/ui/**/*.stories.tsx'] });
    expect(classifyVisualProof({ changedFiles, config: extended, planRoutes: [] })).toEqual({ required: false });
    expect(classifyVisualProof({ changedFiles, config, planRoutes: [] })).toMatchObject({
      uncovered: ['src/ui/other/a.stories.tsx'],
    });
  });

  it('still requires proof for a plan route when every changed file is excluded (#4300)', () => {
    const result = classifyVisualProof({
      changedFiles: ['src/ui/items/item-row.spec.tsx'],
      config,
      planRoutes: ['/items'],
    });
    expect(result.required).toBe(true);
  });
});

describe('validateVisualProofManifest', () => {
  const outDir = resolve('/tmp/out');
  const png = (size = 4096): Buffer => {
    const real = noisePng(Math.min(size, 4096));
    return size > 4096 ? Buffer.concat([real, Buffer.alloc(size)]) : real;
  };
  const capture = (patch: Record<string, unknown> = {}) => ({
    route: '/settings',
    state: 'default',
    viewport: VIEWPORT,
    finalPath: '/settings',
    assertion: { target: 'Settings', passed: true },
    file: '0.png',
    ...patch,
  });
  const manifest = (caps: Record<string, unknown>[] = [capture()], patch: Record<string, unknown> = {}) => ({
    headSha: HEAD,
    runId: RUN,
    captures: caps,
    ...patch,
  });
  const check = (raw: unknown, file: Buffer = png()) =>
    validateVisualProofManifest(raw, { headSha: HEAD, runId: RUN, outDir, routes: [route('/settings')] }, () => file);

  it('accepts a valid manifest', () => {
    const r = check(manifest());
    expect(r).toEqual({
      ok: true,
      captures: [
        {
          route: '/settings',
          state: 'default',
          viewport: VIEWPORT,
          finalPath: '/settings',
          file: '0.png',
          bytes: png().length,
        },
      ],
    });
  });

  it.each<[string, unknown, string]>([
    ['another head', manifest([capture()], { headSha: 'b'.repeat(40) }), 'capture is for another head/run'],
    ['another run', manifest([capture()], { runId: 'other' }), 'capture is for another head/run'],
    ['an unconfigured route', manifest([capture({ route: '/admin' })]), 'unconfigured route /admin'],
    ['a selected route without a capture', manifest([]), 'no capture for selected route /settings'],
    [
      'a login redirect',
      manifest([capture({ finalPath: '/login' })]),
      'landed on /login, expected /settings — login redirect or wrong page',
    ],
    ['a failed assertion', manifest([capture({ assertion: { target: 'Settings', passed: false } })]), ''],
    ['an assertion on another target', manifest([capture({ assertion: { target: 'Other', passed: true } })]), ''],
    ['a different viewport', manifest([capture({ viewport: { width: 800, height: 600 } })]), '800x600'],
    ['a malformed manifest', { nope: true }, 'invalid capture manifest'],
    ['unknown keys', manifest([], { extra: 1 }), ''],
  ])('rejects %s', (_label, raw, diagnostic) => {
    expect(check(raw)).toMatchObject({ ok: false, diagnostic: expect.stringContaining(diagnostic) });
  });

  it('rejects files outside the out dir', () => {
    for (const file of ['/etc/passwd.png', '../x.png', 'a/../../x.png']) {
      expect(check(manifest([capture({ file })]))).toMatchObject({
        ok: false,
        diagnostic: expect.stringContaining('outside the capture directory'),
      });
    }
  });

  it('rejects a blank or non-PNG capture', () => {
    for (const [file, diagnostic] of [
      [Buffer.from('not a png'.repeat(500)), 'not a PNG'],
      [png(100), 'blank or empty image'],
      [png(6 * 1024 * 1024), '5 MiB'],
    ] as const) {
      expect(check(manifest(), file)).toMatchObject({ ok: false, diagnostic: expect.stringContaining(diagnostic) });
    }
  });

  it('rejects an unreadable image', () => {
    const unreadable = validateVisualProofManifest(
      manifest(),
      { headSha: HEAD, runId: RUN, outDir, routes: [route('/settings')] },
      () => {
        throw new Error('ENOENT');
      },
    );
    expect(unreadable).toMatchObject({ ok: false, diagnostic: expect.stringContaining('could not be read') });
  });
});

describe('runVisualProofCapture', () => {
  const tempDirs = createTempDirs();
  afterEach(() => tempDirs.cleanup());
  const logsDir = () => tempDirs.makeSync('vp-test-');
  const qa = { start: ['npm', 'start'], readyPath: '/', readyTimeoutSeconds: 5 };
  const requirement = { required: true as const, routes: [route('/settings')] };
  const png = noisePng();
  const goodManifest = Buffer.from(
    JSON.stringify({
      headSha: HEAD,
      runId: RUN,
      captures: [
        {
          route: '/settings',
          state: 'default',
          viewport: VIEWPORT,
          finalPath: '/settings',
          assertion: { target: 'Settings', passed: true },
          file: '0.png',
        },
      ],
    }),
  );
  type StartArgs = Parameters<VisualProofCaptureDeps['startApp']>;
  type RunArgs = Parameters<VisualProofCaptureDeps['runCommand']>;
  const deps = (patch: Partial<VisualProofCaptureDeps> = {}) => {
    const starts: { argv: StartArgs[0]; opts: StartArgs[1] }[] = [];
    const commands: { argv: RunArgs[0]; opts: RunArgs[1] }[] = [];
    const killed: number[] = [];
    const defaultStart: VisualProofCaptureDeps['startApp'] = () => ({
      pid: 1,
      exited: new Promise<never>(() => {}),
      output: () => '',
    });
    const innerStart = patch.startApp ?? defaultStart;
    const full: Partial<VisualProofCaptureDeps> = {
      probeReady: async () => 200,
      runCommand: async (argv, opts) => {
        commands.push({ argv, opts });
        return cmdResult();
      },
      killGroup: async (pgid) => {
        killed.push(pgid);
      },
      sleep: async () => {},
      now: Date.now,
      readFile: (p: string) => (p.endsWith('manifest.json') ? goodManifest : png),
      ...patch,
      startApp: (argv, opts) => {
        starts.push({ argv, opts });
        return innerStart(argv, opts);
      },
    };
    return { full, starts, commands, killed };
  };
  const input = (patch: Record<string, unknown> = {}) => ({
    requirement,
    qa,
    config,
    port: 3100,
    headSha: HEAD,
    runId: RUN,
    worktree: '/tmp/wt',
    logsDir: logsDir(),
    ...patch,
  });

  it('never starts the app or runs the command when proof is not required', async () => {
    const { full, starts, commands } = deps();
    const r = await runVisualProofCapture(input({ requirement: { required: false } }), full);
    expect(r.status).toBe('not-required');
    expect(starts).toEqual([]);
    expect(commands).toEqual([]);
  });

  it('fails with the requirement diagnostic', async () => {
    const { full, starts } = deps();
    const r = await runVisualProofCapture(input({ requirement: { ...requirement, diagnostic: 'uncovered' } }), full);
    expect(r).toMatchObject({ status: 'fail', diagnostic: 'uncovered' });
    expect(starts).toEqual([]);
  });

  it('is unavailable without qa.start', async () => {
    const r = await runVisualProofCapture(input({ qa: null }), deps().full);
    expect(r).toMatchObject({ status: 'unavailable', diagnostic: expect.stringContaining('qa.start missing') });
  });

  it('fails with a remedy when no lane port is leased', async () => {
    const { full, starts } = deps();
    const r = await runVisualProofCapture(input({ port: undefined }), full);
    expect(r).toMatchObject({ status: 'unavailable', diagnostic: 'no leased lane port — enable environment.ports' });
    expect(starts).toEqual([]);
  });

  it('passes with validated captures, scrubs secrets from the app env and kills the start group', async () => {
    vi.stubEnv('GITHUB_TOKEN', 'secret');
    vi.stubEnv('GH_TOKEN', 'secret');
    vi.stubEnv('FACTORY_MERGE', '1');
    const { full, starts, commands, killed } = deps({
      startApp: (_argv, opts) => {
        opts.onPgid?.(42);
        return { pid: 42, exited: new Promise<never>(() => {}), output: () => '' };
      },
    });
    const r = await runVisualProofCapture(input(), full);
    vi.unstubAllEnvs();
    expect(r.status).toBe('pass');
    expect(r.captures).toHaveLength(1);
    expect(killed).toEqual([42]);
    const { argv, opts } = commands[0] ?? {};
    expect(argv).toEqual(['node', 'capture.mjs']);
    expect(opts?.env).toMatchObject({
      VISUAL_PROOF_BASE_URL: 'http://127.0.0.1:3100',
      FACTORY_HEAD_SHA: HEAD,
      FACTORY_RUN_ID: RUN,
      HOST: '127.0.0.1',
      PORT: '3100',
    });
    expect(JSON.parse(opts?.env?.VISUAL_PROOF_ROUTES ?? '[]')).toEqual([route('/settings')]);
    expect(opts?.timeoutMs).toBe(300_000);
    const startEnv = starts[0]?.opts.env;
    for (const key of ['GITHUB_TOKEN', 'GH_TOKEN', 'FACTORY_MERGE']) expect(startEnv?.[key]).toBeUndefined();
    expect(startEnv).toMatchObject({ HOST: '127.0.0.1', PORT: '3100' });
  });

  it('is unavailable when start exits before ready', async () => {
    const { full, commands } = deps({
      startApp: () => ({ pid: 1, exited: Promise.resolve({ code: 1, signal: null }), output: () => 'boom' }),
      probeReady: async () => null,
    });
    const r = await runVisualProofCapture(input(), full);
    expect(r).toMatchObject({
      status: 'unavailable',
      diagnostic: expect.stringContaining('start exited (code 1) before ready: boom'),
    });
    expect(commands).toEqual([]);
  });

  it('is unavailable when the app never becomes ready', async () => {
    let t = 0;
    const { full } = deps({ probeReady: async () => 503, now: () => (t += 4000) });
    const r = await runVisualProofCapture(input(), full);
    expect(r).toMatchObject({
      status: 'unavailable',
      diagnostic: expect.stringContaining('not ready after 5s on http://127.0.0.1:3100/'),
    });
  });

  it('fails when the app answers 200 but the capture command exits non-zero', async () => {
    const { full } = deps({ runCommand: async () => cmdResult({ ok: false, exitCode: 2, stderr: 'browser missing' }) });
    const r = await runVisualProofCapture(input(), full);
    expect(r).toMatchObject({
      status: 'fail',
      diagnostic: 'after 3 attempts: capture command exited 2: browser missing',
    });
  });

  it('fails on a capture timeout', async () => {
    const { full } = deps({
      runCommand: async () => cmdResult({ ok: false, timedOut: true, killed: true, exitCode: -1 }),
    });
    const r = await runVisualProofCapture(input(), full);
    expect(r).toMatchObject({ status: 'fail', diagnostic: 'after 3 attempts: capture command timed out after 300s' });
  });

  it('fails when the manifest is missing or invalid', async () => {
    const missing = await runVisualProofCapture(
      input(),
      deps({
        readFile: () => {
          throw new Error('ENOENT');
        },
      }).full,
    );
    expect(missing).toMatchObject({ status: 'fail', diagnostic: expect.stringContaining('manifest.json') });
    const wrongHead = Buffer.from(JSON.stringify({ headSha: 'b'.repeat(40), runId: RUN, captures: [] }));
    const stale = await runVisualProofCapture(input(), deps({ readFile: () => wrongHead }).full);
    expect(stale).toMatchObject({ status: 'fail', diagnostic: 'after 3 attempts: capture is for another head/run' });
  });
});

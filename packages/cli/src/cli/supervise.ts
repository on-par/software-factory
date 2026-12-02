// packages/cli/src/cli/supervise.ts — the factory supervise handler, moved out of index.ts (#2797)

import { existsSync, readFileSync } from 'node:fs';

import type { Octokit } from '@octokit/rest';
import { getFactoryPaths, parseQueue, resolveIngestConfig } from '@on-par/factory-core';
import type { QueueDiagnostic } from '@on-par/factory-core';
import { createOctokitQueueClient, resolveQueueClaimSettleMs } from '@on-par/factory-core/internal';

import { selectQueueBackend } from './queue-backend-select.js';

import type {
  CliDeps,
  CliExitError,
  createIngestHook,
  createSuperviseRunQueue,
  superviseLoop,
  withRepoRunLock,
} from './index.js';

const SUPERVISE_POLL_MS = 180_000;

export interface SuperviseOptions {
  localQueue?: boolean;
  autoMerge?: boolean;
  branchPrefix?: string;
  notify?: string;
}

/** index.ts's helpers for `factory supervise`, built at call time so main() deps injection reaches the handler. */
export interface SuperviseRuntime {
  configLoaders: Required<Pick<CliDeps, 'loadFactoryConfigForRepo'>>;
  getRepoRoot: () => Promise<string>;
  getGitHubRepo: () => Promise<string>;
  getOctokit: () => Octokit;
  branchPrefixOrExit: (raw: string | undefined, configPath: string) => string;
  warnQueueDiagnostics: (diagnostics: QueueDiagnostic[]) => void;
  withRepoRunLock: typeof withRepoRunLock;
  superviseLoop: typeof superviseLoop;
  createSuperviseRunQueue: typeof createSuperviseRunQueue;
  createIngestHook: typeof createIngestHook;
  cmdRun: (opts: SuperviseOptions) => Promise<void>;
  CliExitError: typeof CliExitError;
}

export async function cmdSupervise(opts: SuperviseOptions, rt: SuperviseRuntime): Promise<void> {
  const repoRoot = await rt.getRepoRoot();
  const paths = getFactoryPaths(repoRoot);
  const branchPrefix = rt.branchPrefixOrExit(opts.branchPrefix, paths.config);
  const factoryConfig = rt.configLoaders.loadFactoryConfigForRepo(paths.config);
  const ingestCfg = resolveIngestConfig(factoryConfig);

  const countPending = async (): Promise<number> => {
    if (opts.localQueue === true) {
      const content = existsSync(paths.queue) ? readFileSync(paths.queue, 'utf-8') : '';
      const parsed = parseQueue(content);
      rt.warnQueueDiagnostics(parsed.diagnostics);
      return parsed.entries.length;
    }
    const ghRepo = await rt.getGitHubRepo();
    const [owner, repo] = ghRepo.split('/');
    const { backend } = selectQueueBackend({
      factoryConfig,
      ghRepo,
      env: process.env,
      github: () => ({
        client: createOctokitQueueClient(rt.getOctokit()),
        owner,
        repo,
        claimSettleMs: resolveQueueClaimSettleMs(factoryConfig),
      }),
      warn: () => undefined,
    });
    return (await backend.list()).length;
  };

  if ((await countPending()) === 0 && !ingestCfg.enabled) {
    throw new rt.CliExitError('queue empty — run factory init + triage first', 2);
  }

  await rt.withRepoRunLock(paths, 'factory supervise', () =>
    rt.superviseLoop({
      pollMs: SUPERVISE_POLL_MS,
      stopFile: paths.stop,
      eventsFile: paths.events,
      runQueue: rt.createSuperviseRunQueue(paths, ingestCfg, {
        cmdRunFn: () =>
          rt.cmdRun({
            localQueue: opts.localQueue,
            autoMerge: opts.autoMerge,
            branchPrefix: opts.branchPrefix,
            notify: opts.notify,
          }),
        pendingCount: countPending,
      }),
      ingest: ingestCfg.enabled ? rt.createIngestHook(repoRoot, paths, ingestCfg, { branchPrefix }) : undefined,
    }),
  );
}

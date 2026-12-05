// packages/cli/src/cli/repo-router.ts — the one-off repo model router for `factory check --deep` and
// `factory init --detect-checks`, moved out of index.ts.

import {
  applyRepoConfig,
  getFactoryPaths,
  type loadFactoryConfigForRepo,
  type loadModelsConfig,
  type loadRepoConfig,
  type loadRoutesConfig,
  type ModelRouter,
} from '@on-par/factory-core';
import { recordLocalAuthFailure, resolveEffectiveConfig } from '@on-par/factory-core/internal';

/** The config loaders the router reads; index.ts passes its resolved (test-overridable) instances. */
export interface RepoRouterLoaders {
  loadRepoConfig: typeof loadRepoConfig;
  loadModelsConfig: typeof loadModelsConfig;
  loadRoutesConfig: typeof loadRoutesConfig;
  loadFactoryConfigForRepo: typeof loadFactoryConfigForRepo;
}

/** A model router for a one-off CLI model call in this repo (repo config, sandbox and local-auth applied). */
export function newRepoRouter(repoRoot: string, loaders: RepoRouterLoaders, Router: typeof ModelRouter): ModelRouter {
  const repoConfig = loaders.loadRepoConfig(repoRoot);
  const effective = resolveEffectiveConfig(repoConfig);
  const router = new Router(
    applyRepoConfig(loaders.loadModelsConfig(), repoConfig),
    loaders.loadRoutesConfig(),
    false,
    undefined,
    effective.allowExperimental,
    effective.localOnly,
  );
  applyRouterSandbox(router, loaders.loadFactoryConfigForRepo(getFactoryPaths(repoRoot).config).sandbox);
  router.setLocalAuthSink?.(recordLocalAuthFailure);
  return router;
}

/** The run's model router as ship builds it: repo routing flags applied and harnesses whose CLI is not on PATH skipped. */
export function newRunRouter(
  Router: typeof ModelRouter,
  models: ReturnType<typeof loadModelsConfig>,
  routes: ReturnType<typeof loadRoutesConfig>,
  effective: Pick<ReturnType<typeof resolveEffectiveConfig>, 'allowExperimental' | 'localOnly'>,
  commandAvailable: (cmd: string) => boolean,
): ModelRouter {
  const router = new Router(models, routes, false, undefined, effective.allowExperimental, effective.localOnly);
  router.skipMissingHarnessClis(commandAvailable);
  return router;
}

export type RouterSandboxConfig = Pick<
  ReturnType<typeof loadFactoryConfigForRepo>['sandbox'],
  'codexFullAccessTasks' | 'codexSandbox' | 'copilotAllowAll'
>;

export function applyRouterSandbox(router: ModelRouter, sandbox: RouterSandboxConfig): void {
  router.setCodexFullAccessTasks?.(sandbox.codexFullAccessTasks);
  router.setCodexSandbox?.(sandbox.codexSandbox);
  router.setCopilotAllowAll?.(sandbox.copilotAllowAll);
}

export function applyRouterGuards(router: ModelRouter): void {
  router.setLocalAuthSink?.(recordLocalAuthFailure);
  router.setProviderPlanDeps?.({});
}

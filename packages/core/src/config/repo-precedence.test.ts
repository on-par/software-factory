import { describe, expect, it } from 'vitest';

import { ModelRouter } from '../router/index.js';
import { StubModelExecutor } from '../router/stub.js';
import { loadFactoryConfig, loadModelsConfig, loadRoutesConfig, resolveMergePolicy } from './index.js';
import { describeEffectiveConfig } from './repo.js';

const models = loadModelsConfig();
const routes = loadRoutesConfig();

describe('describeEffectiveConfig', () => {
  describe('Merge auto line matches resolveMergePolicy', () => {
    const base = loadFactoryConfig();
    it.each([
      [
        'drift: run.merge.auto false + FACTORY_MERGE=1',
        { ...base, run: { merge: { auto: false } } },
        { FACTORY_MERGE: '1' },
      ],
      ['run.merge.auto true', { ...base, run: { merge: { auto: true } } }, {}],
      ['legacy merge.auto true', { ...base, merge: { ...base.merge, auto: true } }, {}],
      ['env only', base, { FACTORY_MERGE: '1' }],
      ['default', base, {}],
    ])('%s', (_name, config, env) => {
      const router = new ModelRouter(models, routes, false, new StubModelExecutor({ scripts: {} }));
      const policy = resolveMergePolicy(config, env);
      const line = describeEffectiveConfig({
        router,
        repo: null,
        env,
        repoConfigPath: '.factory/config.json',
        mergePolicy: policy,
      }).find((l) => l.startsWith('Merge auto:'));
      const label = { repo: '(.factory/config.json)', env: '(env: FACTORY_MERGE)', default: '(default)', flag: '' }[
        policy.sources.auto
      ];
      expect(line).toBe(`Merge auto: ${policy.auto ? 'on' : 'off'} ${label}`);
    });

    it('without mergePolicy / prClassifier falls back to the env-only resolver result', () => {
      const router = new ModelRouter(models, routes, false, new StubModelExecutor({ scripts: {} }));
      const at = (env: NodeJS.ProcessEnv) => describeEffectiveConfig({ router, repo: null, env, repoConfigPath: 'c' });
      expect(at({})).toContainEqual('Merge auto: off (default)');
      expect(at({ FACTORY_MERGE: '1' })).toContainEqual('Merge auto: on (env: FACTORY_MERGE)');
      expect(at({ FACTORY_PR_CLASSIFIER: '1' })).toContainEqual('PR classifier: on (env: FACTORY_PR_CLASSIFIER)');
      expect(at({})).toContainEqual('PR classifier: off (default)');
    });
  });

  it('Branch prefix line shows run.branchPrefix with the repo config as its source', () => {
    const router = new ModelRouter(models, routes, false, new StubModelExecutor({ scripts: {} }));
    const line = (runtime?: { run?: { branchPrefix?: string } }) =>
      describeEffectiveConfig({ router, repo: null, env: {}, repoConfigPath: 'c', runtime }).find((l) =>
        l.startsWith('Branch prefix:'),
      );
    expect(line()).toBe('Branch prefix: factory (default)');
    expect(line({ run: {} })).toBe('Branch prefix: factory (default)');
    expect(line({ run: { branchPrefix: 'Acme' } })).toBe('Branch prefix: acme (c)');
  });
});

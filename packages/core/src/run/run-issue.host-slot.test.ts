import { describe, expect, it } from 'vitest';

import { ModelRouter } from '../router/index.js';
import { COMMAND_MODELS, COMMAND_ROUTES, runPolicy, runRequest, stubPorts } from './run-issue-test-helpers.js';
import { runIssue, type RunPorts } from './run-issue.js';

async function runWith(hostBuildSlot?: RunPorts['hostBuildSlot']): Promise<string[]> {
  const order: string[] = [];
  const ports = stubPorts({
    router: new ModelRouter(COMMAND_MODELS, COMMAND_ROUTES),
    buildPhase: async () => (order.push('build'), { ok: true, model: 'my-model', route: 'command' }),
    checkPhase: async () => (
      order.push('check'),
      { passed: true, summary: { failures: 0, passes: 1, skips: 0, total: 1, results: [] }, reworkRounds: 0 }
    ),
    hostBuildSlot:
      hostBuildSlot &&
      (async (phase, fn) => {
        order.push(`enter:${phase}`);
        try {
          return await fn();
        } finally {
          order.push(`exit:${phase}`);
        }
      }),
  });
  await runIssue(
    runRequest({ modelPins: { build: 'my-model', sources: { build: 'repo' } } }),
    runPolicy({ models: COMMAND_MODELS, routes: COMMAND_ROUTES }),
    ports,
  );
  return order;
}

describe('runIssue — host build slot (#3043)', () => {
  it('runs BUILD and CHECK inside the hostBuildSlot gate', async () => {
    const order = await runWith(async (_phase, fn) => fn());
    expect(order).toEqual(['enter:build', 'build', 'exit:build', 'enter:check', 'check', 'exit:check']);
  });

  it('is ungated when hostBuildSlot is not wired', async () => {
    expect(await runWith()).toEqual(['build', 'check']);
  });
});

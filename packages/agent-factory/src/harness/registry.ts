import { ClaudeCliHarness } from './claude-cli.js';
import { CodexCliHarness } from './codex-cli.js';
import { StubHarness } from './stub.js';
import type { CodingHarness } from './types.js';

export type HarnessResolver = (id: string) => CodingHarness;

const FACTORIES: Readonly<Record<string, () => CodingHarness>> = {
  'claude-cli': () => new ClaudeCliHarness(),
  'codex-cli': () => new CodexCliHarness(),
  stub: () => new StubHarness(),
};

export interface HarnessResolverOptions {
  stubAll?: boolean;
  overrides?: Readonly<Record<string, CodingHarness>>;
}

export function createHarnessResolver(options: HarnessResolverOptions = {}): HarnessResolver {
  const cache = new Map<string, CodingHarness>(Object.entries(options.overrides ?? {}));
  return (id) => {
    const key = options.stubAll ? 'stub' : id;
    const cached = cache.get(key);
    if (cached) return cached;
    const factory = FACTORIES[key];
    if (factory === undefined) throw new Error(`unknown harness ${id} (known: ${Object.keys(FACTORIES).join(', ')})`);
    const harness = factory();
    cache.set(key, harness);
    return harness;
  };
}

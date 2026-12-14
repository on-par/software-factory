import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const readmeAt = (...parts: string[]): string =>
  readFileSync(fileURLToPath(new URL(`../../../${parts.join('/')}`, import.meta.url)), 'utf8');
const rootReadme = readmeAt('README.md');
const cliReadme = readmeAt('packages', 'cli', 'README.md');

const INTRO_ENGINES = ['Claude', 'Codex', 'OpenCode', 'GitHub Copilot', 'Pi', 'Ollama'];
const OLD_INTRO =
  'Built in TypeScript. Routes work across Claude and Codex, with experimental local models through Ollama, and logs cost per task.';

const PRE_PI_INTRO =
  'Built in TypeScript. Routes work across Claude Code and Codex, with experimental support for OpenCode, GitHub Copilot CLI and local models through Ollama, and logs cost per task.';

function introEngineProblems(text: string): string[] {
  const intro = text.split('\n').find((l) => l.startsWith('Built in TypeScript.'));
  if (intro === undefined) return ['missing intro line'];
  return INTRO_ENGINES.filter((e) => !new RegExp(`\\b${e}\\b`).test(intro)).map((e) => `intro missing: ${e}`);
}

describe('README intro engines', () => {
  it('README.md and packages/cli/README.md intro names every engine', () => {
    expect(introEngineProblems(rootReadme)).toEqual([]);
    expect(introEngineProblems(cliReadme)).toEqual([]);
  });
});

describe('README intro engines guard self-test', () => {
  it('rejects the oldest intro that omits OpenCode, GitHub Copilot and Pi', () => {
    expect(introEngineProblems(OLD_INTRO)).toEqual([
      'intro missing: OpenCode',
      'intro missing: GitHub Copilot',
      'intro missing: Pi',
    ]);
  });

  it('rejects the intro that omits Pi', () => {
    expect(introEngineProblems(PRE_PI_INTRO)).toEqual(['intro missing: Pi']);
    expect(
      introEngineProblems('Built in TypeScript. Pipeline via Claude, Codex, OpenCode, GitHub Copilot and Ollama.'),
    ).toEqual(['intro missing: Pi']);
  });

  it('reports a missing intro line on an empty README', () => {
    expect(introEngineProblems('')).toEqual(['missing intro line']);
  });
});

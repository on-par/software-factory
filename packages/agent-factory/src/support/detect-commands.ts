import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

export type AutoCommandGate = 'compile' | 'tests' | 'lint';

interface PackageScripts {
  scripts?: Record<string, string>;
}

const NPM_PLACEHOLDER_TEST = /no test specified/;
const PYTEST_MARKERS = ['pytest.ini', 'conftest.py', 'tox.ini'];

function has(worktree: string, file: string): boolean {
  return existsSync(join(worktree, file));
}

function scripts(worktree: string): Record<string, string> {
  if (!has(worktree, 'package.json')) return {};
  try {
    const manifest = JSON.parse(readFileSync(join(worktree, 'package.json'), 'utf8')) as PackageScripts;
    return manifest.scripts ?? {};
  } catch {
    return {};
  }
}

function pythonTests(worktree: string): boolean {
  if (PYTEST_MARKERS.some((file) => has(worktree, file))) return true;
  if (!has(worktree, 'pyproject.toml')) return false;
  return /\[tool\.pytest/.test(readFileSync(join(worktree, 'pyproject.toml'), 'utf8')) || has(worktree, 'tests');
}

function compileCommands(worktree: string, npm: Record<string, string>): string[][] {
  if (npm.build) return [['npm', 'run', 'build']];
  if (npm.typecheck) return [['npm', 'run', 'typecheck']];
  if (has(worktree, 'Makefile')) return [['make']];
  if (has(worktree, 'Cargo.toml')) return [['cargo', 'build']];
  if (has(worktree, 'go.mod')) return [['go', 'build', './...']];
  return [];
}

function testCommands(worktree: string, npm: Record<string, string>): string[][] {
  if (has(worktree, 'scripts/verify.sh')) return [['bash', 'scripts/verify.sh', '--no-e2e']];
  if (npm.test && !NPM_PLACEHOLDER_TEST.test(npm.test)) return [['npm', 'test']];
  if (pythonTests(worktree)) return [['python3', '-m', 'pytest']];
  if (has(worktree, 'Cargo.toml')) return [['cargo', 'test']];
  if (has(worktree, 'go.mod')) return [['go', 'test', './...']];
  return [];
}

function lintCommands(worktree: string, npm: Record<string, string>): string[][] {
  const commands: string[][] = [];
  if (npm.lint) commands.push(['npm', 'run', 'lint']);
  if (has(worktree, 'tsconfig.json') && !npm.typecheck) commands.push(['npx', 'tsc', '--noEmit']);
  if (has(worktree, 'go.mod')) commands.push(['go', 'vet', './...']);
  return commands;
}

export function detectCommands(gate: AutoCommandGate, worktree: string): string[][] {
  const npm = scripts(worktree);
  if (gate === 'compile') return compileCommands(worktree, npm);
  if (gate === 'tests') return testCommands(worktree, npm);
  return lintCommands(worktree, npm);
}

const JS_INSTALLERS: ReadonlyArray<readonly [string, readonly string[]]> = [
  ['pnpm-lock.yaml', ['pnpm', 'install', '--frozen-lockfile']],
  ['yarn.lock', ['yarn', 'install', '--frozen-lockfile']],
  ['bun.lock', ['bun', 'install', '--frozen-lockfile']],
  ['package-lock.json', ['npm', 'ci', '--no-audit', '--no-fund']],
];

export const DEPENDENCY_INSTALL_TIMEOUT_MS = 10 * 60_000;

export function dependencyInstallCommand(worktree: string): string[] | undefined {
  if (!has(worktree, 'package.json')) return undefined;
  const match = JS_INSTALLERS.find(([lockfile]) => has(worktree, lockfile));
  return match ? [...match[1]] : ['npm', 'install', '--no-audit', '--no-fund', '--no-package-lock'];
}

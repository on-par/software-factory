import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

export interface Violation {
  file: string;
  line: number;
  message: string;
}

const SELF = '@on-par/agent-factory';
const SCANNED_DIRS = ['src', 'scripts'];
const SKIPPED_DIRS = new Set(['node_modules', 'dist', 'coverage']);
const SOURCE_FILE = /\.(?:[cm]?[jt]sx?)$/;
const BUNDLER_CONFIG = /^vite(?:st)?\.config\.(?:[cm]?[jt]s)$/;
const DEPENDENCY_FIELDS = ['dependencies', 'devDependencies', 'peerDependencies', 'optionalDependencies'];
const LOCAL_DEPENDENCY_PREFIXES = ['file:', 'link:', 'workspace:', 'portal:', 'npm:@on-par/', '.', '/', '~'];
const SPECIFIER_PATTERNS = [
  /\b(?:import|export)\s+(?:type\s+)?[^'"`;]*?\bfrom\s*['"]([^'"]+)['"]/g,
  /\bimport\s*['"]([^'"]+)['"]/g,
];
const LOADER_CALL = /\b(import|require)\s*\(/g;
const LITERAL_ARGUMENT = /\s*(['"])([^'"\\\n]*)\1\s*\)/y;
const META_RESOLVE_NAME = ['import', 'meta', 'resolve'].join('.');
const CREATE_REQUIRE = new RegExp(`\\b${['create', 'Require'].join('')}\\b`, 'g');
const META_RESOLVE = /\bimport\s*\.\s*meta\s*\.\s*resolve\b/g;
const ALIAS_KEY = /\balias\s*:/g;

function sourceFiles(dir: string): string[] {
  if (!existsSync(dir)) return [];
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) return SKIPPED_DIRS.has(name) ? [] : sourceFiles(path);
    return SOURCE_FILE.test(name) ? [path] : [];
  });
}

function rootConfigFiles(root: string): string[] {
  return readdirSync(root)
    .filter((name) => SOURCE_FILE.test(name))
    .map((name) => join(root, name));
}

function lineOf(text: string, index: number): number {
  return text.slice(0, index).split('\n').length;
}

function insideRoot(root: string, path: string): boolean {
  const rel = relative(root, path);
  return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel));
}

function specifierProblem(root: string, file: string, spec: string): string | undefined {
  if (spec.startsWith('@on-par/') && spec !== SELF && !spec.startsWith(`${SELF}/`)) {
    return `imports ${spec}; ${SELF} must not import another package of this monorepo (copy the code in instead)`;
  }
  if (spec.startsWith('.') && !insideRoot(root, resolve(dirname(file), spec))) {
    return `relative import ${spec} leaves packages/agent-factory`;
  }
  if (
    (isAbsolute(spec) || spec.startsWith('file:')) &&
    !insideRoot(root, spec.startsWith('file:') ? fileURLToPath(spec) : spec)
  ) {
    return `absolute import ${spec} points outside packages/agent-factory`;
  }
  return undefined;
}

function matches(text: string, pattern: RegExp): RegExpExecArray[] {
  return [...text.matchAll(pattern)];
}

function loaderProblems(root: string, file: string, text: string): { index: number; message: string }[] {
  const calls = matches(text, LOADER_CALL).flatMap((match) => {
    LITERAL_ARGUMENT.lastIndex = match.index + match[0].length;
    const literal = LITERAL_ARGUMENT.exec(text);
    if (literal === null) {
      return [
        {
          index: match.index,
          message: `${match[1]}() with a non-literal argument cannot be checked; use a plain string`,
        },
      ];
    }
    const message = specifierProblem(root, file, literal[2]);
    return message ? [{ index: match.index, message }] : [];
  });
  const requireFactories = matches(text, CREATE_REQUIRE).map((match) => ({
    index: match.index,
    message: `${match[0]} loads modules the boundary check cannot see`,
  }));
  const metaResolve = matches(text, META_RESOLVE).map((match) => ({
    index: match.index,
    message: `${META_RESOLVE_NAME} loads modules the boundary check cannot see`,
  }));
  return [...calls, ...requireFactories, ...metaResolve];
}

function aliasProblems(file: string, text: string): { index: number; message: string }[] {
  if (!BUNDLER_CONFIG.test(file.split('/').at(-1) ?? '')) return [];
  return matches(text, ALIAS_KEY).map((match) => ({
    index: match.index,
    message: 'alias entries can point imports outside packages/agent-factory; remove them',
  }));
}

function importViolations(root: string, file: string): Violation[] {
  const text = readFileSync(file, 'utf8');
  const shown = relative(root, file);
  const fromStatements = SPECIFIER_PATTERNS.flatMap((pattern) =>
    matches(text, pattern).flatMap((match) => {
      const message = specifierProblem(root, file, match[1]);
      return message ? [{ index: match.index, message }] : [];
    }),
  );
  return [...fromStatements, ...loaderProblems(root, file, text), ...aliasProblems(file, text)].map((problem) => ({
    file: shown,
    line: lineOf(text, problem.index),
    message: problem.message,
  }));
}

function dependencyValueProblem(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const prefix = LOCAL_DEPENDENCY_PREFIXES.find((p) => value.trim().startsWith(p));
  return prefix === undefined ? undefined : `points at ${value}, a local or monorepo source`;
}

function manifestViolations(root: string): Violation[] {
  const manifest = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')) as Record<string, unknown>;
  return DEPENDENCY_FIELDS.flatMap((field) => {
    const section = manifest[field];
    if (typeof section !== 'object' || section === null) return [];
    return Object.entries(section as Record<string, unknown>).flatMap(([name, value]) => {
      const problems: string[] = [];
      if (name.startsWith('@on-par/') && name !== SELF) problems.push(`lists ${name}`);
      const valueProblem = dependencyValueProblem(value);
      if (valueProblem) problems.push(`${name} ${valueProblem}`);
      return problems.map((problem) => ({
        file: 'package.json',
        line: 1,
        message: `${field} ${problem}; ${SELF} must stay isolated`,
      }));
    });
  });
}

interface PackageTsconfig {
  extends?: string | string[];
  references?: { path: string }[];
  include?: string[];
  files?: string[];
  compilerOptions?: {
    baseUrl?: string;
    paths?: Record<string, string[]>;
    rootDirs?: string[];
    typeRoots?: string[];
  };
}

function tsconfigProblems(root: string, config: PackageTsconfig): string[] {
  const outside = (base: string, target: string): boolean => !insideRoot(root, resolve(base, target));
  const options = config.compilerOptions ?? {};
  const pathBase = options.baseUrl === undefined ? root : resolve(root, options.baseUrl);
  const problems: string[] = [];
  for (const target of [config.extends ?? []].flat()) {
    if (!target.startsWith('.')) problems.push(`extends ${target}, a package outside packages/agent-factory`);
    else if (outside(root, target)) problems.push(`extends ${target}, outside packages/agent-factory`);
  }
  for (const ref of config.references ?? []) {
    if (outside(root, ref.path)) problems.push(`references ${ref.path}, outside packages/agent-factory`);
  }
  if (options.baseUrl !== undefined && outside(root, options.baseUrl)) {
    problems.push(`baseUrl ${options.baseUrl} is outside packages/agent-factory`);
  }
  for (const [key, targets] of Object.entries(options.paths ?? {})) {
    if (key.startsWith('@on-par/') && !key.startsWith(SELF)) problems.push(`paths maps ${key}, a monorepo package`);
    for (const target of targets) {
      if (outside(pathBase, target)) problems.push(`paths maps ${key} to ${target}, outside packages/agent-factory`);
    }
  }
  for (const field of ['rootDirs', 'typeRoots'] as const) {
    for (const target of options[field] ?? []) {
      if (outside(root, target)) problems.push(`${field} lists ${target}, outside packages/agent-factory`);
    }
  }
  for (const field of ['include', 'files'] as const) {
    for (const target of config[field] ?? []) {
      if (outside(root, target)) problems.push(`${field} lists ${target}, outside packages/agent-factory`);
    }
  }
  return problems;
}

function tsconfigViolations(root: string): Violation[] {
  return readdirSync(root)
    .filter((name) => /^tsconfig.*\.json$/.test(name))
    .flatMap((name) => {
      const config = JSON.parse(readFileSync(join(root, name), 'utf8')) as PackageTsconfig;
      return tsconfigProblems(root, config).map((message) => ({ file: name, line: 1, message }));
    });
}

export function findViolations(root: string): { files: number; violations: Violation[] } {
  const files = [...SCANNED_DIRS.flatMap((dir) => sourceFiles(join(root, dir))), ...rootConfigFiles(root)];
  const violations = [
    ...files.flatMap((file) => importViolations(root, file)),
    ...manifestViolations(root),
    ...tsconfigViolations(root),
  ];
  return { files: files.length, violations };
}

export function runCheck(root: string, log: (line: string) => void): number {
  const { files, violations } = findViolations(root);
  if (violations.length === 0) {
    log(`check-boundaries: OK (${files} files; no imports from other monorepo packages)`);
    return 0;
  }
  for (const v of violations) log(`${v.file}:${v.line}: ${v.message}`);
  log(`check-boundaries: FAIL (${violations.length} violation(s) in ${files} files)`);
  return 1;
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  process.exitCode = runCheck(fileURLToPath(new URL('..', import.meta.url)), (line) =>
    process.stdout.write(`${line}\n`),
  );
}

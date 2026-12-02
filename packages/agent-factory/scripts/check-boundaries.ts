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
const DEPENDENCY_FIELDS = ['dependencies', 'devDependencies', 'peerDependencies', 'optionalDependencies'];
const SPECIFIER_PATTERNS = [
  /\b(?:import|export)\s+(?:type\s+)?[^'"`;]*?\bfrom\s*['"]([^'"]+)['"]/g,
  /\bimport\s*['"]([^'"]+)['"]/g,
  /\bimport\s*\(\s*['"]([^'"]+)['"]\s*\)/g,
  /\brequire\s*\(\s*['"]([^'"]+)['"]\s*\)/g,
];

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

function importViolations(root: string, file: string): Violation[] {
  const text = readFileSync(file, 'utf8');
  const shown = relative(root, file);
  return SPECIFIER_PATTERNS.flatMap((pattern) =>
    [...text.matchAll(pattern)].flatMap((match) => {
      const message = specifierProblem(root, file, match[1]);
      return message ? [{ file: shown, line: lineOf(text, match.index), message }] : [];
    }),
  );
}

function manifestViolations(root: string): Violation[] {
  const manifest = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')) as Record<string, unknown>;
  return DEPENDENCY_FIELDS.flatMap((field) => {
    const section = manifest[field];
    if (typeof section !== 'object' || section === null) return [];
    return Object.keys(section)
      .filter((name) => name.startsWith('@on-par/') && name !== SELF)
      .map((name) => ({
        file: 'package.json',
        line: 1,
        message: `${field} lists ${name}; ${SELF} must stay isolated`,
      }));
  });
}

function tsconfigViolations(root: string): Violation[] {
  return readdirSync(root)
    .filter((name) => /^tsconfig.*\.json$/.test(name))
    .flatMap((name) => {
      const config = JSON.parse(readFileSync(join(root, name), 'utf8')) as {
        extends?: string | string[];
        references?: { path: string }[];
      };
      const targets = [config.extends ?? [], (config.references ?? []).map((r) => r.path)].flat();
      return targets
        .filter((target) => target.startsWith('.') && !insideRoot(root, resolve(root, target)))
        .map((target) => ({ file: name, line: 1, message: `points at ${target}, outside packages/agent-factory` }));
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

import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join, resolve } from 'node:path';

import { parseWorkflow, type Workflow } from '../contracts/workflow.js';
import { isDnsHostName } from '../support/hosts.js';
import { parse as parseYaml } from 'yaml';

export class WorkflowLoadError extends Error {
  constructor(
    message: string,
    readonly errors: readonly string[] = [],
  ) {
    super(errors.length > 0 ? `${message}\n${errors.map((e) => `  - ${e}`).join('\n')}` : message);
    this.name = 'WorkflowLoadError';
  }
}

export interface WorkflowSourceText {
  source: string;
  text: string;
  baseDir?: string;
  bundled: boolean;
}

export type WorkflowFetch = (url: string, init: { headers: Record<string, string> }) => Promise<Response>;

export interface WorkflowSourceOptions {
  workflow?: string;
  env?: NodeJS.ProcessEnv;
  cwd?: string;
  bundledDir: string;
  fetch?: WorkflowFetch;
}

const NAME = /^[a-z][a-z0-9-]{0,39}$/;
const MAX_REMOTE_BYTES = 256 * 1024;

export function workflowUrl(raw: string): string {
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    throw new WorkflowLoadError('workflow URL is not a valid URL');
  }
  if (parsed.protocol !== 'https:') throw new WorkflowLoadError(`workflow URL must use https: ${parsed.protocol}`);
  if (parsed.username || parsed.password) throw new WorkflowLoadError('workflow URL must not carry credentials');
  if (!isDnsHostName(parsed.hostname)) throw new WorkflowLoadError('workflow URL needs a plain DNS host name');
  if (parsed.hash) throw new WorkflowLoadError('workflow URL must not have a fragment');
  return parsed.href;
}

function readSource(path: string, source: string, bundled: boolean): WorkflowSourceText {
  return { source, text: readFileSync(path, 'utf8'), baseDir: dirname(path), bundled };
}

async function fetchSource(
  raw: string,
  token: string | undefined,
  fetchFn: WorkflowFetch,
): Promise<WorkflowSourceText> {
  const url = workflowUrl(raw);
  const headers: Record<string, string> = { accept: 'application/yaml, application/json, text/plain' };
  if (token) headers.authorization = `Bearer ${token}`;
  let response: Response;
  try {
    response = await fetchFn(url, { headers });
  } catch (err) {
    throw new WorkflowLoadError(`could not fetch workflow from ${url}: ${(err as Error).message}`);
  }
  if (!response.ok) throw new WorkflowLoadError(`could not fetch workflow from ${url}: HTTP ${response.status}`);
  const text = await response.text();
  if (text.length > MAX_REMOTE_BYTES) throw new WorkflowLoadError(`workflow from ${url} is larger than 256 KiB`);
  return { source: url, text, bundled: false };
}

function userWorkflowPath(name: string, env: NodeJS.ProcessEnv): string {
  const configHome = env.XDG_CONFIG_HOME?.trim() || join(homedir(), '.config');
  return join(configHome, 'factory', 'workflows', `${name}.yaml`);
}

function byName(name: string, env: NodeJS.ProcessEnv, bundledDir: string): WorkflowSourceText | undefined {
  const user = userWorkflowPath(name, env);
  if (existsSync(user)) return readSource(user, user, false);
  const bundled = join(bundledDir, `${name}.yaml`);
  if (existsSync(bundled)) return readSource(bundled, `bundled:${name}`, true);
  return undefined;
}

function looksLikePath(value: string): boolean {
  return value.includes('/') || value.includes('\\') || /\.(ya?ml|json)$/i.test(value);
}

function tokenForUrl(flag: string, env: NodeJS.ProcessEnv): string | undefined {
  const token = env.FACTORY_WORKFLOW_TOKEN?.trim();
  const envUrl = env.FACTORY_WORKFLOW_URL?.trim();
  if (!token || !envUrl) return undefined;
  try {
    return workflowUrl(flag) === workflowUrl(envUrl) ? token : undefined;
  } catch {
    return undefined;
  }
}

export async function loadWorkflowSource(options: WorkflowSourceOptions): Promise<WorkflowSourceText> {
  const env = options.env ?? process.env;
  const fetchFn = options.fetch ?? ((url, init) => fetch(url, init));
  const flag = options.workflow?.trim();
  if (flag) {
    if (/^[a-z]+:\/\//i.test(flag)) return fetchSource(flag, tokenForUrl(flag, env), fetchFn);
    if (looksLikePath(flag)) {
      const path = isAbsolute(flag) ? flag : resolve(options.cwd ?? process.cwd(), flag);
      if (!existsSync(path)) throw new WorkflowLoadError(`workflow file not found: ${flag}`);
      return readSource(path, path, false);
    }
    if (!NAME.test(flag)) throw new WorkflowLoadError(`not a workflow name, path or https URL: ${flag}`);
    const named = byName(flag, env, options.bundledDir);
    if (!named) throw new WorkflowLoadError(`no workflow named ${flag}`);
    return named;
  }
  const inline = env.FACTORY_WORKFLOW_JSON?.trim();
  if (inline) return { source: 'env:FACTORY_WORKFLOW_JSON', text: inline, bundled: false };
  const url = env.FACTORY_WORKFLOW_URL?.trim();
  if (url) return fetchSource(url, env.FACTORY_WORKFLOW_TOKEN?.trim() || undefined, fetchFn);
  const fallback = byName('default', env, options.bundledDir);
  if (!fallback) throw new WorkflowLoadError(`bundled default workflow missing from ${options.bundledDir}`);
  return fallback;
}

export function parseWorkflowText(text: string, source: string): Workflow {
  let raw: unknown;
  try {
    raw = parseYaml(text);
  } catch (err) {
    throw new WorkflowLoadError(`workflow ${source} is not valid YAML or JSON: ${(err as Error).message}`);
  }
  const parsed = parseWorkflow(raw);
  if (!parsed.ok) throw new WorkflowLoadError(`workflow ${source} is invalid`, parsed.errors);
  return parsed.workflow;
}

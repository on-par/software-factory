import type { WorkflowTemplateVariable } from '../contracts/workflow.js';

import { shellQuote } from '../support/shell.js';
import {
  UNTRUSTED_CHECKER_OUTPUT_NOTICE,
  UNTRUSTED_ISSUE_BODY_NOTICE,
  wrapUntrustedCheckerOutput,
  wrapUntrustedIssueBody,
} from '../support/untrusted.js';

export type TemplateVars = Record<WorkflowTemplateVariable, string>;

export interface WorkflowWork {
  issue?: number;
  brief?: string;
  title: string;
  body: string;
}

const TOKEN = /\{\{\s*([^{}]*?)\s*\}\}/g;

export function renderTemplate(text: string, vars: TemplateVars, escape: (value: string) => string = (v) => v): string {
  return text.replace(TOKEN, (match, name: string) =>
    Object.hasOwn(vars, name) ? escape(vars[name as WorkflowTemplateVariable]) : match,
  );
}

export function renderShellTemplate(text: string, vars: TemplateVars): string {
  return renderTemplate(text, vars, shellQuote);
}

export function renderIssueBlock(work: WorkflowWork): string {
  const heading = work.issue === undefined ? `## Brief: ${work.title}` : `## Issue #${work.issue}: ${work.title}`;
  return `${heading}\n\n${UNTRUSTED_ISSUE_BODY_NOTICE}\n\n${wrapUntrustedIssueBody(work.body)}`;
}

export interface GateFailureDetail {
  gate: string;
  detail: string;
}

export function renderFailuresBlock(failures: readonly GateFailureDetail[]): string {
  if (failures.length === 0) return '';
  const sections = failures.map((f) => `### ${f.gate}\n\n${wrapUntrustedCheckerOutput(f.detail)}`).join('\n\n');
  return `## Failures from the previous round\n\nFix these before you finish. ${UNTRUSTED_CHECKER_OUTPUT_NOTICE}\n\n${sections}`;
}

import { existsSync, readFileSync } from 'node:fs';

import type { CostEntry } from '../types/index.js';

export interface CostsRead {
  entries: CostEntry[];
  skipped: number;
}

function isValidCostEntry(value: unknown): value is CostEntry {
  if (typeof value !== 'object' || value === null) return false;
  const v = value as Record<string, unknown>;
  return (
    typeof v.issue === 'string' &&
    typeof v.model === 'string' &&
    (v.cost === null || Number.isFinite(v.cost)) &&
    (v.unpriced === undefined || typeof v.unpriced === 'boolean') &&
    (v.inputTokens === undefined || Number.isFinite(v.inputTokens)) &&
    (v.outputTokens === undefined || Number.isFinite(v.outputTokens)) &&
    (v.failoverReason === undefined || typeof v.failoverReason === 'string') &&
    (v.cachedRateMissing === undefined || typeof v.cachedRateMissing === 'boolean') &&
    (v.estimated === undefined || typeof v.estimated === 'boolean') &&
    (v.rawInputTokens === undefined || Number.isFinite(v.rawInputTokens)) &&
    (v.cacheReadTokens === undefined || Number.isFinite(v.cacheReadTokens)) &&
    (v.cacheCreationTokens === undefined || Number.isFinite(v.cacheCreationTokens)) &&
    (v.numTurns === undefined || Number.isFinite(v.numTurns)) &&
    (v.durationMs === undefined || Number.isFinite(v.durationMs)) &&
    (v.durationApiMs === undefined || Number.isFinite(v.durationApiMs)) &&
    (v.sandboxRuntime === undefined || typeof v.sandboxRuntime === 'string') &&
    (v.duration === undefined || Number.isFinite(v.duration)) &&
    (v.reworkRoundCount === undefined || Number.isFinite(v.reworkRoundCount)) &&
    (v.workspaceBackend === undefined ||
      v.workspaceBackend === 'worktree' ||
      v.workspaceBackend === 'disposable-docker')
  );
}

export function readCostsFile(costsFile: string): CostsRead {
  if (!existsSync(costsFile)) return { entries: [], skipped: 0 };

  const entries: CostEntry[] = [];
  let skipped = 0;

  for (const line of readFileSync(costsFile, 'utf-8').trim().split('\n').filter(Boolean)) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      skipped++;
      continue;
    }

    if (isValidCostEntry(parsed)) {
      entries.push(parsed);
    } else {
      skipped++;
    }
  }

  return { entries, skipped };
}

export interface ModelCostRow {
  model: string;
  inputTokens: number;
  outputTokens: number;
  cost: number | null;
  unpricedCount: number;
  tasks: number;
}

export interface IssueCostRow {
  issue: string;
  inputTokens: number;
  outputTokens: number;
  cost: number | null;
  unpricedCount: number;
  perModel: ModelCostRow[];
}

export interface CostsSummary {
  perIssue: IssueCostRow[];
  total: { inputTokens: number; outputTokens: number; cost: number | null; unpricedCount: number };
}

interface CostAcc {
  sum: number;
  priced: number;
  unpriced: number;
}

function finalizeCost(acc: CostAcc): number | null {
  return acc.priced === 0 && acc.unpriced > 0 ? null : acc.sum;
}

export function aggregateCosts(entries: CostEntry[]): CostsSummary {
  const issueOrder: string[] = [];
  const byIssue = new Map<string, IssueCostRow>();
  const issueAcc = new Map<string, CostAcc>();
  const modelByIssue = new Map<string, Map<string, ModelCostRow>>();
  const modelAcc = new Map<string, Map<string, CostAcc>>();
  const total = { inputTokens: 0, outputTokens: 0, cost: 0 as number | null, unpricedCount: 0 };
  const totalAcc: CostAcc = { sum: 0, priced: 0, unpriced: 0 };

  const add = (acc: CostAcc, cost: number | null): void => {
    if (cost === null) acc.unpriced += 1;
    else {
      acc.sum += cost;
      acc.priced += 1;
    }
  };

  for (const e of entries) {
    const inputTokens = e.inputTokens ?? 0;
    const outputTokens = e.outputTokens ?? 0;
    const cost = e.unpriced === true || e.cost === null || e.cost === undefined ? null : e.cost;

    if (!byIssue.has(e.issue)) {
      issueOrder.push(e.issue);
      byIssue.set(e.issue, {
        issue: e.issue,
        inputTokens: 0,
        outputTokens: 0,
        cost: 0,
        unpricedCount: 0,
        perModel: [],
      });
      issueAcc.set(e.issue, { sum: 0, priced: 0, unpriced: 0 });
      modelByIssue.set(e.issue, new Map());
      modelAcc.set(e.issue, new Map());
    }

    const issueRow = byIssue.get(e.issue)!;
    issueRow.inputTokens += inputTokens;
    issueRow.outputTokens += outputTokens;
    add(issueAcc.get(e.issue)!, cost);

    const models = modelByIssue.get(e.issue)!;
    const accs = modelAcc.get(e.issue)!;
    const modelRow = models.get(e.model) ?? {
      model: e.model,
      inputTokens: 0,
      outputTokens: 0,
      cost: 0,
      unpricedCount: 0,
      tasks: 0,
    };
    const mAcc = accs.get(e.model) ?? { sum: 0, priced: 0, unpriced: 0 };
    modelRow.inputTokens += inputTokens;
    modelRow.outputTokens += outputTokens;
    modelRow.tasks += 1;
    add(mAcc, cost);
    models.set(e.model, modelRow);
    accs.set(e.model, mAcc);

    total.inputTokens += inputTokens;
    total.outputTokens += outputTokens;
    add(totalAcc, cost);
  }

  const perIssue = issueOrder.map((issue) => {
    const row = byIssue.get(issue)!;
    const acc = issueAcc.get(issue)!;
    const accs = modelAcc.get(issue)!;
    const perModel = Array.from(modelByIssue.get(issue)!.values()).map((m) => {
      const a = accs.get(m.model)!;
      return { ...m, cost: finalizeCost(a), unpricedCount: a.unpriced };
    });
    return { ...row, cost: finalizeCost(acc), unpricedCount: acc.unpriced, perModel };
  });

  total.cost = finalizeCost(totalAcc);
  total.unpricedCount = totalAcc.unpriced;
  return { perIssue, total };
}

export function formatCostTotal(cost: number | null, unpricedCount: number, digits = 4): string {
  const base = cost === null ? 'unknown' : `$${cost.toFixed(digits)}`;
  return unpricedCount > 0 ? `${base} (${unpricedCount} unpriced)` : base;
}

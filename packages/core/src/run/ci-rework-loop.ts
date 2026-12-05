import { PREVIEW_REWORK_INSTRUCTIONS, previewReworkSummary, runPreviewCheck } from '../checkers/preview-check.js';
import { createOctokitPreviewGitHub } from '../checkers/preview-source-octokit.js';
import { publishVisualProofWithGh } from '../checkers/visual-proof-gh-attach.js';
import { classifyVisualProof, runVisualProofCapture } from '../checkers/visual-proof.js';
import type { PreviewConfig } from '../config/preview-section.js';
import { loadRepoConfig } from '../config/repo.js';
import type { VisualProofConfig } from '../config/visual-proof-section.js';
import { parseDesignArtifact } from '../design/index.js';
import { readSpec } from '../spec/index.js';
import type { VisualProofResult } from '../checkers/visual-proof.js';
import type { VisualProofGate } from '../phases/ship-visual-proof.js';
import { workKeyFromIssue } from '../work/work-key.js';
import {
  type checkPhase as checkPhaseDefault,
  type CheckPhaseResult,
  reworkWorker as reworkWorkerDefault,
} from '../phases/check.js';
import type { PlanResult } from '../phases/plan.js';
import { claimGuardedRunner } from '../phases/ship-git.js';
import { stackPositionFor } from '../phases/stack-order.js';
import type { shipPhase as shipPhaseDefault, ShipResult } from '../phases/ship.js';
import type { ReviewRouting } from '../review/routing.js';
import type {
  CiFailingCheck,
  CiFailureEvidence,
  CiJobLogExcerpt,
  CiSuppressionFinding,
  Constitution,
} from '../types/index.js';
import { collectFailingJobLogs as collectFailingJobLogsDefault } from '../utils/ci-evidence.js';
import type { runCommand } from '../utils/command-runner.js';
import {
  attributableCodeqlAlerts,
  attributeByJobLogs,
  attributeCiFailure,
  type BaseCodeqlAlerts,
  type BaseFailingChecks,
  CI_CHECK_REWORK_INSTRUCTIONS,
  CI_REWORK_INSTRUCTIONS,
  ciCheckReworkSummary,
  ciReworkSummary,
  listBaseCodeqlAlerts as listBaseCodeqlAlertsDefault,
  listBaseFailingChecks as listBaseFailingChecksDefault,
  listPrChangedFiles as listPrChangedFilesDefault,
  needsBaseAlerts,
  needsBaseChecks,
  resolveMaxCiReworkRounds,
} from './ci-rework.js';
import { renderCiFailureNote } from './ci-failure-note.js';
import { type CiReworkReentry, type CiReworkRoundPlan, runCiReworkRound } from './ci-rework-round.js';
import { ciReworkRoundLimit, type CiReworkResume, resumeReentry, reworkStopSuffix } from './ci-rework-resume.js';
import {
  describeSuppression,
  mergeBaseIntoWorktree as mergeBaseIntoWorktreeDefault,
  readReworkDiff as readReworkDiffDefault,
  readWorktreeHead as readWorktreeHeadDefault,
} from './ci-suppression-guard.js';
import type { BuildRoute, ParkReason, RunOutcome } from './outcome.js';
import type { RunPorts, RunRequest } from './run-issue.js';
import type { RunPolicy } from './policy.js';
import { shipParkReason } from './ship-park.js';

export interface CiReworkPorts {
  reworkWorker?: typeof reworkWorkerDefault;
  listPrChangedFiles?: typeof listPrChangedFilesDefault;
  listBaseFailingChecks?: typeof listBaseFailingChecksDefault;
  listBaseCodeqlAlerts?: typeof listBaseCodeqlAlertsDefault;
  readWorktreeHead?: typeof readWorktreeHeadDefault;
  readReworkDiff?: typeof readReworkDiffDefault;
  mergeBaseIntoWorktree?: typeof mergeBaseIntoWorktreeDefault;
  collectFailingJobLogs?: typeof collectFailingJobLogsDefault;
  claimSignal?: AbortSignal;
  loadPreviewConfig?: (worktree: string) => PreviewConfig | undefined;
  loadVisualProofConfig?: (worktree: string) => VisualProofConfig | undefined;
  captureVisualProof?: typeof runVisualProofCapture;
  runGh?: typeof runCommand;
}

export interface CiReworkLoopContext {
  request: RunRequest;
  ports: RunPorts;
  shipPhase: typeof shipPhaseDefault;
  checkPhase: typeof checkPhaseDefault;
  checkOpts: Parameters<typeof checkPhaseDefault>[0];
  check: Awaited<ReturnType<typeof checkPhaseDefault>>;
  constitution: Constitution | null;
  appPort: number | undefined;
  appBaseUrl: string | undefined;
  onPgid: (pgid: number) => void;
  runId: string;
  onRecheck: (recheck: CheckPhaseResult, round: number) => Promise<RunOutcome | undefined>;
}

export interface CiReworkShipInputs {
  builtRoute: BuildRoute;
  builtModel: string;
  reviewRouting: ReviewRouting | undefined;
  pinNote: string | undefined;
  planSlice: PlanResult['slice'];
  pr?: RunPolicy['pr'];
  resume?: CiReworkResume;
}

export interface ShipWithCiReworkResult {
  ship: ShipResult;
  outcome?: RunOutcome;
  parked?: {
    reason: ParkReason;
    message: string;
    checkFailure?: { failureSignature: string; failingChecks: string[] };
    ciFailure?: CiFailureEvidence;
  };
}

const errorMessage = (err: unknown): string => (err instanceof Error ? err.message : String(err));

function attributableNonCodeqlChecks(
  evidence: CiFailureEvidence | undefined,
  items: readonly { kind: string; ref: string; attributable: boolean }[],
): CiFailingCheck[] {
  if (!evidence) return [];
  const names = new Set(items.filter((i) => i.kind === 'check' && i.attributable).map((i) => i.ref));
  return evidence.failingChecks.filter((c) => names.has(c.name) && !/codeql/i.test(c.name));
}

const isPreviewRework = (ship: ShipResult): boolean =>
  !!ship.previewCheck && ship.previewCheck.status !== 'pass' && !ship.ciPending;

const loadPreviewConfigDefault = (worktree: string): PreviewConfig | undefined => loadRepoConfig(worktree)?.preview;

const loadVisualProofConfigDefault = (worktree: string): VisualProofConfig | undefined =>
  loadRepoConfig(worktree)?.visualProof;

async function readPlanScreenshotRoutes(specPath: string | undefined): Promise<{ routes: string[]; error?: string }> {
  if (!specPath) return { routes: [] };
  try {
    const { artifact } = parseDesignArtifact((await readSpec(specPath)).data);
    return { routes: (artifact?.evidencePlan ?? []).flatMap((e) => (e.kind === 'screenshot' ? [e.route] : [])) };
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return { routes: [] };
    const detail = err instanceof Error ? err.message : String(err);
    return { routes: [], error: `could not read the frozen plan's evidencePlan: ${detail}` };
  }
}

export async function shipWithCiRework(
  ctx: CiReworkLoopContext,
  inputs: CiReworkShipInputs,
): Promise<ShipWithCiReworkResult> {
  const { request, ports, shipPhase, check } = ctx;
  const rework = ports.reworkWorker ?? reworkWorkerDefault;
  const listChanged = ports.listPrChangedFiles ?? listPrChangedFilesDefault;
  const listBase = ports.listBaseFailingChecks ?? listBaseFailingChecksDefault;
  const listBaseAlerts = ports.listBaseCodeqlAlerts ?? listBaseCodeqlAlertsDefault;
  const readHead = ports.readWorktreeHead ?? readWorktreeHeadDefault;
  const readDiff = ports.readReworkDiff ?? readReworkDiffDefault;
  const mergeBase = ports.mergeBaseIntoWorktree ?? mergeBaseIntoWorktreeDefault;
  const collectLogs = ports.collectFailingJobLogs ?? collectFailingJobLogsDefault;
  const { builtRoute, builtModel, planSlice } = inputs;
  const log = ports.events();
  const [owner, repoName] = request.repo.split('/');
  const previewConfig = (ports.loadPreviewConfig ?? loadPreviewConfigDefault)(ports.workspace.path);
  const previewGate = previewConfig
    ? (pr: { prNumber: number; headSha: string }) =>
        runPreviewCheck({
          config: previewConfig,
          github: createOctokitPreviewGitHub(ports.octokit),
          owner,
          repo: repoName,
          prNumber: pr.prNumber,
          headSha: pr.headSha,
          worktree: ports.workspace.path,
          logsDir: request.logsDir,
          onPgid: ctx.onPgid,
        })
    : undefined;
  const visualProofConfig = (ports.loadVisualProofConfig ?? loadVisualProofConfigDefault)(ports.workspace.path);
  const { routes: planRoutes, error: planRoutesError } = await readPlanScreenshotRoutes(request.specPath);
  const visualProofMode = visualProofConfig?.mode ?? 'required';
  if (visualProofMode === 'off') ports.events('ship')('ship', 'visual proof is off by config (visualProof.mode: off)');
  const visualProofGate: VisualProofGate | undefined =
    visualProofMode !== 'off' && (visualProofConfig || planRoutes.length > 0 || planRoutesError)
      ? async (pr) => {
          const target = { owner, repo: repoName, prNumber: pr.prNumber };
          let result: VisualProofResult;
          try {
            if (planRoutesError) throw new Error(planRoutesError);
            const changedFiles = await listChanged(ports.octokit, owner, repoName, pr.prNumber);
            const requirement = classifyVisualProof({ changedFiles, config: visualProofConfig, planRoutes });
            const base = { headSha: pr.headSha, runId: ctx.runId, captures: [] };
            if (!requirement.required) return { status: 'not-required', ...base };
            result = visualProofConfig
              ? await (ports.captureVisualProof ?? runVisualProofCapture)({
                  requirement,
                  qa: loadRepoConfig(ports.workspace.path)?.qa ?? null,
                  config: visualProofConfig,
                  port: ctx.appPort,
                  headSha: pr.headSha,
                  runId: ctx.runId,
                  worktree: ports.workspace.path,
                  logsDir: request.logsDir,
                  onPgid: ctx.onPgid,
                  mode: visualProofMode,
                  log: (m) => ports.events('ship')('warn', m),
                })
              : { status: 'fail', ...base, diagnostic: requirement.diagnostic };
          } catch (err) {
            ports.events('ship')(
              'warn',
              `visual proof gate failed: ${err instanceof Error ? (err.stack ?? err.message) : String(err)}`,
            );
            result = {
              status: 'unavailable',
              headSha: pr.headSha,
              runId: ctx.runId,
              captures: [],
              diagnostic: err instanceof Error ? err.message : String(err),
            };
          }
          return publishVisualProofWithGh(ports.octokit, target, result, visualProofMode, ports.runGh);
        }
      : undefined;
  const shipOpts = {
    issue: workKeyFromIssue(request.issue),
    repo: request.repo,
    worktree: ports.workspace.path,
    branch: request.branch,
    recordedRemoteSha: ports.workspace.remoteBranch?.sha,
    octokit: ports.octokit,
    watchCI: !request.skipCI && request.shipWatchCi !== false,
    syncMain: true,
    ...(request.ciDeadlineMs === undefined ? {} : { ciDeadlineMs: request.ciDeadlineMs }),
    ...(inputs.pr?.draft ? { draft: true } : {}),
    footer: inputs.pr?.footer,
    ...(inputs.pr?.walkthrough ? { walkthrough: inputs.pr.walkthrough } : {}),
    ...(inputs.pr?.evidenceComment ? { evidenceComment: true } : {}),
    log: ports.events('ship'),
    approvalGate: request.options.interactive ? ports.createApprovalGate?.() : undefined,
    specPath: request.specPath,
    eventsFile: request.eventsFile,
    startedAt: request.startedAt,
    logsDir: request.logsDir,
    work: request.work,
    ...(ports.claimSignal ? { run: claimGuardedRunner(ports.claimSignal) } : {}),
    ...(previewGate ? { previewGate } : {}),
    ...(visualProofGate ? { visualProofGate } : {}),
    ...(visualProofGate && visualProofMode === 'advisory' ? { visualProofMode } : {}),
    laneId: request.lane,
    reviewRouting: inputs.reviewRouting,
    ...(inputs.pinNote ? { pinNotes: [inputs.pinNote] } : {}),
    slice: planSlice ? { index: planSlice.index, count: planSlice.plan.slices.length } : undefined,
    ...(request.parentBaseRef !== undefined && request.sizeGateMode !== 'stack'
      ? {
          baseBranch: request.parentBaseRef.replace(/^origin\//, ''),
          ...(request.prerequisiteStack ? { prerequisiteStack: request.prerequisiteStack } : {}),
        }
      : {}),
    ...(request.sizeGateMode === 'stack' && planSlice
      ? { stack: stackPositionFor(planSlice.plan, planSlice.index, request.parentBaseRef) }
      : {}),
  };
  ports.claimSignal?.throwIfAborted();
  let ship = await shipPhase({
    ...shipOpts,
    checkSummary: check.summary,
    reworkRounds: check.reworkRounds,
    ...resumeReentry(inputs.resume),
  });
  ports.claimSignal?.throwIfAborted();

  const maxRounds = request.maxCiReworkRounds ?? resolveMaxCiReworkRounds();
  const roundLimit = ciReworkRoundLimit(inputs.resume, maxRounds);
  let rounds = inputs.resume?.used ?? 0;
  let lastCiFailure = ship.ciFailure;
  let suffix = '';
  let diagnose = false;
  let noChange = false;
  const suppressionPark = (findings: CiSuppressionFinding[]): ShipWithCiReworkResult => {
    const described = describeSuppression(findings);
    ports.events('ship')('ship', `${described} after CI rework round ${rounds} (PR #${ship.prNumber})`);
    const message = ship.reason
      ? `ship phase failed: ${ship.reason} — ${described}`
      : `ship phase failed — ${described}`;
    const base = lastCiFailure ?? { failingChecks: [], alerts: [], truncated: false };
    return { ship, parked: { reason: 'ci-failed', message, ciFailure: { ...base, suppressionAttempt: findings } } };
  };
  const roundPorts = {
    ctx,
    rework,
    readHead,
    readDiff,
    builtRoute,
    builtModel,
    reship: (recheck: CheckPhaseResult, reentry: CiReworkReentry) =>
      shipPhase({ ...shipOpts, checkSummary: recheck.summary, reworkRounds: recheck.reworkRounds, reentry }),
  };
  while (
    !ship.ok &&
    !ship.ciFlaky &&
    ship.prNumber !== undefined &&
    (ship.ciOutcome === 'failure' || isPreviewRework(ship))
  ) {
    let plan: CiReworkRoundPlan & { label: string };
    if (ship.previewCheck && isPreviewRework(ship)) {
      if (rounds >= roundLimit) {
        suffix = reworkStopSuffix('preview', rounds, maxRounds);
        break;
      }
      rounds++;
      log(
        'rework',
        `CI rework round ${rounds}/${maxRounds}: preview check ${ship.previewCheck.status} on PR #${ship.prNumber}`,
      );
      plan = {
        label: 'preview',
        round: rounds,
        reentry: { prNumber: ship.prNumber, previousHeadSha: ship.headSha },
        summary: {
          failures: 1,
          passes: 0,
          skips: 0,
          total: 1,
          results: [{ checker: 'preview_check', result: 'FAIL', details: previewReworkSummary(ship.previewCheck) }],
        },
        extraInstructions: PREVIEW_REWORK_INSTRUCTIONS,
      };
    } else {
      lastCiFailure = ship.ciFailure ?? lastCiFailure;
      let changed: string[];
      try {
        changed = await listChanged(ports.octokit, owner, repoName, ship.prNumber);
      } catch (err) {
        const msg = `could not list PR #${ship.prNumber} files for CI attribution: ${errorMessage(err)}`;
        ports.events('ship')('ship', msg);
        break;
      }
      let base: BaseFailingChecks | undefined;
      if (needsBaseChecks(ship.ciFailure)) {
        try {
          base = await listBase(ports.octokit, owner, repoName, ship.prNumber);
        } catch (err) {
          ports.events('ship')('ship', `could not read base checks for PR #${ship.prNumber}: ${errorMessage(err)}`);
        }
      }
      let baseAlerts: BaseCodeqlAlerts | undefined;
      if (needsBaseAlerts(ship.ciFailure, changed)) {
        try {
          baseAlerts = await listBaseAlerts(ports.octokit, owner, repoName, ship.prNumber);
        } catch (err) {
          ports.events('ship')(
            'ship',
            `could not read base CodeQL alerts for PR #${ship.prNumber}: ${errorMessage(err)}`,
          );
        }
      }
      let attribution = attributeCiFailure(ship.ciFailure, changed, base, baseAlerts);
      let attributionLogs: CiJobLogExcerpt[] = [];
      const suspect = new Set(attribution.items.filter((i) => i.kind === 'check' && !i.attributable).map((i) => i.ref));
      const logCandidates = (ship.ciFailure?.failingChecks ?? [])
        .filter((c) => suspect.has(c.name) && !/codeql/i.test(c.name))
        .map((c) => c.name);
      if (logCandidates.length > 0) {
        const found = await collectLogs({
          octokit: ports.octokit,
          owner,
          repo: repoName,
          ref: ship.headSha ?? request.branch,
          checkNames: logCandidates,
          changedFiles: changed,
        });
        attributionLogs = found.jobLogs;
        attribution = attributeByJobLogs(attribution, attributionLogs, ship.ciFailure, changed);
      }
      if (ship.ciFailure) {
        lastCiFailure = {
          ...ship.ciFailure,
          attribution,
          ...(attributionLogs.length > 0 ? { jobLogs: attributionLogs } : {}),
        };
      }
      if (attribution.baseline) {
        const note = 'baseline: no CI failure is attributable to this PR';
        suffix = ` — ${note}`;
        diagnose = true;
        ports.events('ship')('ship', `${note} (PR #${ship.prNumber})`);
        break;
      }
      const attributable = attributableCodeqlAlerts(ship.ciFailure, changed, baseAlerts);
      const failingChecks =
        attributable.length === 0 && base ? attributableNonCodeqlChecks(ship.ciFailure, attribution.items) : [];
      if (attributable.length === 0 && failingChecks.length === 0) break;
      if (rounds >= roundLimit) {
        suffix = reworkStopSuffix('CI', rounds, maxRounds);
        diagnose = true;
        break;
      }
      rounds++;
      const skipped = attribution.items.filter((i) => !i.attributable).map((i) => i.ref);
      const what =
        attributable.length > 0
          ? `${attributable.length} attributable CodeQL alert(s)`
          : `attributable failing check(s) ${failingChecks.map((c) => c.name).join(', ')}`;
      log(
        'rework',
        `CI rework round ${rounds}/${maxRounds}: ${what} on PR #${ship.prNumber}` +
          (skipped.length > 0 ? `; non-attributable: ${skipped.join(', ')}` : ''),
        lastCiFailure ? { ciFailure: lastCiFailure } : undefined,
      );
      let logs: Awaited<ReturnType<typeof collectLogs>> = { jobLogs: [], errors: [] };
      if (attributable.length === 0 && base) {
        const merge = await mergeBase(ports.workspace.path, base.baseRef);
        if (!merge.ok && merge.conflict) {
          const message = `merge of origin/${base.baseRef} into ${request.branch} conflicts before CI rework round ${rounds}: ${merge.paths.join(', ')}`;
          ports.events('ship')('ship', message);
          return { ship, parked: { reason: 'conflict', message, ciFailure: lastCiFailure } };
        }
        if (!merge.ok) {
          suffix = ` — could not merge origin/${base.baseRef}: ${merge.message}`;
          break;
        }
        if (merge.merged) {
          ports.events('ship')(
            'ship',
            `merged origin/${base.baseRef} into ${request.branch} before CI rework round ${rounds}`,
          );
        }
        logs = await collectLogs({
          octokit: ports.octokit,
          owner,
          repo: repoName,
          ref: ship.headSha ?? request.branch,
          checkNames: failingChecks.map((c) => c.name),
          changedFiles: changed,
        });
        const fetched = new Set(logs.jobLogs.map((l) => l.name));
        lastCiFailure = {
          ...(lastCiFailure ?? { failingChecks: [], alerts: [], truncated: false }),
          jobLogs: [...(lastCiFailure?.jobLogs ?? []).filter((l) => !fetched.has(l.name)), ...logs.jobLogs],
        };
      }
      plan = {
        label: 'CI',
        round: rounds,
        reentry: { prNumber: ship.prNumber, previousHeadSha: ship.headSha },
        summary:
          attributable.length > 0
            ? ciReworkSummary(attributable)
            : ciCheckReworkSummary(failingChecks, logs.jobLogs, logs.errors),
        extraInstructions: attributable.length > 0 ? CI_REWORK_INSTRUCTIONS : CI_CHECK_REWORK_INSTRUCTIONS,
      };
    }
    const step = await runCiReworkRound(roundPorts, plan);
    if (step.kind === 'suppressed') return suppressionPark(step.findings);
    if (step.kind === 'ended') return { ship, outcome: step.outcome };
    if (step.kind === 'never-ran') {
      suffix = ` — ${plan.label} rework worker never ran`;
      break;
    }
    if (step.kind === 'no-change') {
      suffix = ` — ${plan.label} rework worker made no change (no new commit) on PR #${ship.prNumber} (${request.branch})`;
      noChange = true;
      break;
    }
    ship = step.ship;
  }
  if (ship.ok) return { ship };
  const note = diagnose ? renderCiFailureNote(lastCiFailure) : '';
  const message = ship.denied
    ? `ship denied: ${ship.deniedReason}`
    : ship.reason
      ? `ship phase failed: ${ship.reason}${suffix}`
      : `ship phase failed${suffix}`;
  const full = note && !ship.denied ? `${message}\n${note}` : message;
  const reason = noChange ? 'ci-rework-no-change' : shipParkReason(ship);
  return { ship, parked: { reason, message: full, ciFailure: lastCiFailure ?? ship.ciFailure } };
}

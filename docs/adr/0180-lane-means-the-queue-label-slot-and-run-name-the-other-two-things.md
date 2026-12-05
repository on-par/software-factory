# ADR-0180: Lane means the queue label; slot and run name the other two things

- Status: Accepted
- Date: 2026-12-05
- See also: [ADR-0029](0029-lane-lifecycle-events-are-an-in-process-fan-out-never-a-second-source-of-truth.md), [ADR-0103](0103-durable-isolated-daemon-delivery-lanes.md)

## Context

The code had one word for three things. The `factory:lane:<name>` label names a queue of issues. factoryd numbers its own queues and stores the number as `laneId`. One issue's attempt through the pipeline was also called a lane. ADR-0029 wrote "lane" where it meant a run, and ADR-0103 wrote "lane" where it meant a factoryd slot. A reader could not tell which thing a sentence meant.

## Decision

"Lane" means only the `factory:lane:<name>` queue label. The numbered factoryd queue is a "slot". One attempt on one issue is a "run". This ADR supersedes only that wording in ADR-0029 and ADR-0103. Their decisions stand, and those files are not edited.

The wire names keep their spelling for compatibility: the `laneId` field and the `run.isolated-lanes.v1` capability. factoryd's `POST /runs` answers `Invalid slot` and `Isolated slot execution unavailable`.

The core primitives, one meaning each. [CONTEXT.md](../../CONTEXT.md) has the full definitions.

| Primitive         | What it is                                                                                                                                                                                                                                       | Code                                                                                                                                                                                    |
| ----------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Issue**         | One unit of work from the tracker: a GitHub issue, a Linear issue or a local brief. Its identity is a `WorkKey` (`123`, `PROJ-123`).                                                                                                             | [work/work-key.ts](../../packages/core/src/work/work-key.ts)                                                                                                                            |
| **Lane**          | A named queue of issues, set by the `factory:lane:<name>` label (or a Linear label in the `laneLabelGroup` group). `factory run` takes one issue at a time from each lane and runs lanes in parallel, up to `run.maxLanes`.                      | [queue/github-queue.ts](../../packages/core/src/queue/github-queue.ts), [cli/run-lane.ts](../../packages/cli/src/cli/run-lane.ts), [cli/run.ts](../../packages/cli/src/cli/run.ts)      |
| **Slot**          | A numbered queue inside factoryd. Explicit runs in one slot go one at a time; different slots run in parallel. Stored as `laneId` (1 to 8, default 1) for compatibility.                                                                         | [daemon/run-runtime.ts](../../packages/core/src/daemon/run-runtime.ts)                                                                                                                  |
| **Run**           | One attempt to take one issue through PLAN → BUILD → CHECK → SHIP. It ends in a `RunOutcome`: shipped, parked, and so on. Its progress goes out on the lifecycle bus.                                                                            | [run/run-issue.ts](../../packages/core/src/run/run-issue.ts), [run/outcome.ts](../../packages/core/src/run/outcome.ts), [bus/index.ts](../../packages/core/src/bus/index.ts)            |
| **Worktree**      | The Git worktree a run builds in, one per issue. A factoryd run submitted with `laneId` also gets its own checkout under `factory-runs/<runId>`. The run's port lease is keyed to it. Worktree GC can remove it once its PR is merged or closed. | [utils/worktree-location.ts](../../packages/core/src/utils/worktree-location.ts), [worktree/worktree-gc.ts](../../packages/core/src/worktree/worktree-gc.ts)                            |
| **Gate**          | A check that decides whether work may go on. Examples: CHECK's checkers, the size gate, base hold and the merge trust tier. A failed gate holds the work, sends it to rework or parks the run.                                                   | [phases/check.ts](../../packages/core/src/phases/check.ts), [readiness/size.ts](../../packages/core/src/readiness/size.ts), [cli/base-hold.ts](../../packages/cli/src/cli/base-hold.ts) |
| **Park**          | Stopping a run without shipping. The issue gets the `factory:parked` label, a `ParkReason` and one comment that says why.                                                                                                                        | [run/outcome.ts](../../packages/core/src/run/outcome.ts), [run/park-comment.ts](../../packages/core/src/run/park-comment.ts)                                                            |
| **Claim / Lease** | A claim takes a queued issue for one claimant with labels (`factory:in-progress`, `factory:claimed-by:<id>`). The claim lease (`factory:claim-expires:<epoch>`) expires unless a heartbeat renews it.                                            | [queue/github-queue.ts](../../packages/core/src/queue/github-queue.ts), [queue/stale-claims.ts](../../packages/core/src/queue/stale-claims.ts)                                          |

How they fit: `factory run` reads the lanes. For each lane it claims the next issue, then starts a run in that issue's worktree. The run passes its gates and ships a PR, or it parks. When the run ends, the lane releases the claim and moves to its next issue. factoryd also takes explicit runs over `POST /runs` and queues each one in a slot.

## Consequences

- New code, docs and messages say "slot" for the factoryd queue and "run" for one attempt. "Lane" in prose means the queue label.
- Older ADRs and the `laneId` and `run.isolated-lanes.v1` wire names still say "lane". Read them through this ADR.
- `scripts/agents-layout.test.ts` fails if this map loses a primitive, if a second CONTEXT.md heading names a lane, if the Lane entry stops opening with the queue label, if CONTEXT.md or this ADR brings back a few known phrasings of the old meanings, or if AGENTS.md, CONTEXT.md or `docs/architecture.md` stop linking here.

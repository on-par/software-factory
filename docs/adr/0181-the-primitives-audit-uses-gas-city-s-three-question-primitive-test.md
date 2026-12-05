# ADR-0181: The primitives audit uses Gas City's three-question primitive test

- Status: Proposed
- Date: 2026-12-05
- See also: [ADR-0180](0180-lane-means-the-queue-label-slot-and-run-name-the-other-two-things.md)

## Context

The 11 cut verdicts in this audit are the audit's opinion. Each actual cut needs its own decision and PR. Patrick reviews the verdict list first.

[CONTEXT.md](../../CONTEXT.md) lists the factory's domain terms. Some are mechanisms that stop runs from racing each other. Others are policy, model judgment or content that sits on top of those mechanisms. We had no rule for telling them apart, so we could not say which terms are primitives, which are only documentation, and which should be a check.

Gas City's [primitive test](https://github.com/gastownhall/gascity/blob/main/engdocs/contributors/primitive-test.md) is such a rule.

## Decision

A capability is a primitive only if all three answers are yes:

1. **Atomic**: agents cannot do it safely without races.
2. **Model-proof**: a smarter model still needs it. It does not become less necessary as models improve.
3. **Transport**: it moves or records state and makes no judgment. There is no "if stuck then X" in it.

Every `###` term in CONTEXT.md gets one row in the table below, with the three answers, a verdict and a one-line reason. A verdict is one of:

- **keep**: all three answers are yes. The term is a primitive.
- **merge**: the term is part of another term's primitive. The reason names that term.
- **cut**: at least one answer is no. The term is not a primitive. It is policy, judgment or content built on primitives, so it is documentation or a check. Cut does not delete the term.
- **add**: all three answers are yes, but CONTEXT.md has no `###` heading for it yet.

This ADR renames and deletes no terms. `scripts/primitive-verdicts.test.ts` fails when a `###` term in CONTEXT.md has no row, when a row lacks one of the three answers, or when a keep or add row has a no answer, or a cut row has none.

## Verdicts

| Term           | Atomic | Model-proof | Transport | Verdict | Reason                                                                                                                                                                   |
| -------------- | ------ | ----------- | --------- | ------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Lane           | yes    | yes         | yes       | merge   | ADR-0180: Lane is only the `factory:lane:<name>` queue label, which routes and orders Claim; the old bus and daemon meanings are Run and Slot.                           |
| Slot           | yes    | yes         | yes       | keep    | `run-runtime.ts` runs one run at a time per slot, which no agent can enforce on its own.                                                                                 |
| Run            | yes    | yes         | yes       | keep    | A run is one attempt at one issue and records one `RunOutcome`; the outcome is a record, not a judgment.                                                                 |
| Run lock       | yes    | yes         | yes       | keep    | Two processes recreating the same worktree race; the lock fails fast, and that stays true for any model.                                                                 |
| Claim          | yes    | yes         | yes       | keep    | A label CAS verified by re-fetch decides which claimant takes an issue; agents cannot do that without racing.                                                            |
| Lease          | yes    | yes         | yes       | keep    | A claim lease expires on a timer and port and build-slot leases are reclaimed when the holder's pid is dead, so a dead holder's resource is taken back without guessing. |
| Heartbeat      | yes    | yes         | yes       | merge   | Renewing a claim lease's expiry is part of Lease.                                                                                                                        |
| Park           | yes    | yes         | yes       | keep    | The `factory:parked` label and `ParkReason` record a stop so no claimant re-takes the issue; deciding to park happens elsewhere.                                         |
| Release        | yes    | yes         | yes       | merge   | Giving back a claim or port lease is the other half of Claim and Lease.                                                                                                  |
| Rework round   | no     | no          | no        | cut     | Re-running BUILD on CHECK failures up to `MAX_REWORK_ROUNDS` is an "if it fails, try again" budget that a better model needs less.                                       |
| Feedback round | no     | no          | no        | cut     | Triaging review feedback and choosing to re-plan or rework is model judgment, not a guard against a race.                                                                |
| CHECK round    | no     | yes         | no        | cut     | Running checkers is verification a smarter model still needs, but it judges the work (some lenses are model-judged) and guards no race.                                  |
| Size gate      | no     | no          | no        | cut     | Splitting an issue on planned code size is a policy guess about what one pass can deliver, and that limit moves as models improve.                                       |
| Slice          | no     | no          | no        | cut     | A slice plan is a planning choice made by the size gate, not a mechanism.                                                                                                |
| Stack          | no     | no          | no        | cut     | Shipping slices as a stacked PR set is a size-gate mode, so it is policy.                                                                                                |
| Steward        | no     | no          | no        | cut     | It asks a model to diagnose stuck runs, which is "if stuck then X" by definition.                                                                                        |
| Trust tier     | no     | no          | no        | cut     | Choosing who merges is merge policy promoted on evidence, not a guard against a race.                                                                                    |
| Constitution   | no     | yes         | yes       | cut     | The engine carries the target repo's standards to the models; that is content, and no race depends on it.                                                                |
| Worktree GC    | no     | yes         | no        | cut     | Removing or keeping a worktree is decided from evidence and staleness heuristics, so it is judgment.                                                                     |
| Quarantine     | no     | yes         | no        | cut     | Moving a heuristically-stale worktree aside is one Worktree GC outcome, so it is judgment like Worktree GC.                                                              |
| factoryd       | yes    | yes         | yes       | keep    | The single-instance daemon holds the repo registry and the lane slots, and its loopback HTTP API only moves requests.                                                    |
| Base hold      | no     | yes         | no        | cut     | Pausing claims while `main` is red, and deciding when to clear the hold (strict CI re-check, `confirmedLocally`), is policy on CI evidence and guards no race.           |
| Worktree       | yes    | yes         | yes       | add     | `setupWorktree` in `packages/core/src/utils/index.ts` gives a run its own checkout and branch so parallel runs cannot overwrite each other.                              |

## Consequences

- A proposal for a new engine term answers the three questions first. A term that fails any of them belongs in docs or a check, not in the engine's vocabulary.
- A new `###` term in CONTEXT.md needs a row here in the same PR, or the test fails.
- Cut and merge verdicts are findings, not changes. Renaming, folding or removing a term is a separate issue.
- When a term's heading changes in CONTEXT.md, its row's Term cell changes with it.

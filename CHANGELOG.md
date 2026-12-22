# Changelog

All notable changes to this project are documented in this file. Each PR adds its
user- or ops-visible changes under `## Unreleased`; a stable release promotes that
section to `## X.Y.Z - date`. See
[docs/ops/docs-and-changelog.md](docs/ops/docs-and-changelog.md).

## Unreleased

### Added

- `factory status` prints a `== Needs you ==` section listing open issues that wait on a person: parked (`factory:parked`), held after PLAN (`factory:parked` plus `factory:needs-design`), or with an open factory PR whose run state is awaiting-review. Each row shows the issue, its state and a reason: the park reason from the factory's park comment, or `PR #<n> is waiting for review`. Issues with an active claim or a deferred land are not listed as awaiting-review, because the factory is still working on them. `factory status --json` carries the same rows as `needsYou`, each with `issue`, `state`, `reason` and `prNumber`. It is `null` only when GitHub cannot be read at all (no token, or the identity or issue/PR list calls fail) or the tracker is Linear. One failed read does not blank the section: a parked issue whose comments cannot be read shows as `parked`, and an open factory PR whose run state cannot be read shows its issue as `awaiting-review`, both with the reason `reason unavailable`, and the other rows are kept. Nothing new is stored (#4389)
- `factory doctor` and `factory doctor --json` add a `branch protection` row for the default branch. It lists the required checks when the branch is protected, warns when it is unprotected, and warns that protection could not be read when GitHub returns 403 (or any other error) on the protection or rulesets APIs, without claiming the branch is protected. It is report-only and never fails doctor's exit code (#4386)
- `factory constitution --checkers` prints a gate kind in brackets after each checker name. The kinds are the gate type ids of `@on-par/agent-factory`: `command`, `review`, `file`, `diff` and `ci`. `worker_output` is `diff`; `compile`, `tests`, `lint` and `app_smoke` are `command`; `design_smells` and `custom_<name>` checkers are `review`; `links` and `accessibility` are `file`, the closest kind, because they read the generated HTML files and run no command, and their descriptions say so. No checker decides differently (#4388)
- `factory status` writes one `needs_you_read_failed` line to `.factory/state/events.ndjson` when a Needs you read fails: `debug` for one issue's park comment or one PR's run state, `warn` when the whole section is unavailable. The line names the issue or PR number and the HTTP status or error code only, never the response body, error message, URL or token. Stdout is unchanged for that run; later `factory status` runs can show these lines under Last Events.

### Changed

- `factory ship` and every other run now read the default workflow, `packages/agent-factory/workflows/default.yaml` (or `$XDG_CONFIG_HOME/factory/workflows/default.yaml` when it exists), at the start of the run. Its steps must be plan, build and checks, in that order, then an optional ship. A file that is missing, not valid YAML, fails the workflow schema or orders the steps differently stops the run before PLAN with the error. Without a ship step the run stops after CHECK like `--no-pr`. The checks step's `onFail.maxRounds` caps CHECK rework, the ship step's `onFail.maxRounds` caps CI rework (also over `FACTORY_MAX_CI_REWORK_ROUNDS`), and the ship step's `ci` gate turns the CI watch on, with its `timeoutMinutes` as an upper bound on the CI wait. Config can lower these caps but not raise them. The bundled file keeps today's behavior. Each run logs one `workflow` event with the source and caps, or the load error when it stops at start. `factory resume --from ci-rework` refuses at the same workflow CI rework cap. `@on-par/factory-core` now depends on `@on-par/agent-factory`, and core's gate kinds come from agent-factory's workflow schema (#4390)
- Breaking: `sandbox.network.mode` now defaults to `enforce` (#4387). On `sandbox-exec` with a non-empty `sandbox.network.allow`, the egress proxy refuses hosts not on the allowlist and direct outbound connections are denied. The allowlist gains the hosts a normal run of each configured harness needs (claude-cli, codex-cli, copilot-cli, opencode, pi; see docs/egress.md); a harness that no route or pin uses adds nothing. Sign-in, update, plugin and telemetry hosts are not added. `gh`, git archive downloads, pip, Go and cargo installs, git over ssh and Codex MCP servers lose network until their hosts are added to `sandbox.network.allow`. Set `sandbox.network.mode: report` or `FACTORY_SANDBOX_NETWORK=report` to keep the old forward-and-log behavior; configs that set the mode keep it. `factory doctor` adds a `sandbox network` row that names the blocked hosts and a `git ssh rewrite` warning for a global `url.<ssh>.insteadOf` rule. The Copilot telemetry hosts `telemetry.individual.githubcopilot.com`, `copilot-telemetry.githubusercontent.com` and `default.exp-tas.com` are now classified as telemetry.
- agents: the experimental `copilot-cli` harness's JSON parser, activity events and error map now follow Copilot CLI 1.0.114's documented session events. They are tested against synthetic fixtures but not yet checked against a live run. A tool call denied without containment now goes back to the agent: a run that still ends with a non-empty final message and exit 0 keeps its result and logs the denial, and only an empty final message fails as `permission_denied`. The harness never passes `--trust-folder` (#4330)
- `factory constitution --checkers` describes the `links` checker as failing on placeholder `href="#"` links in generated HTML files. It used to say it checks that links resolve, which it does not do.
- docs: "lane" now means only the `factory:lane:<name>` queue label. The numbered factoryd queue is a "slot", and one issue's attempt is a "run". [ADR-0180](docs/adr/0180-lane-means-the-queue-label-slot-and-run-name-the-other-two-things.md) maps issue, lane, slot, run, worktree, gate, park, and claim and lease. factoryd's `POST /runs` now answers `Invalid slot` and `Isolated slot execution unavailable`; the `laneId` field and `run.isolated-lanes.v1` capability keep their names. The missing-port diagnostic in visual proof and `app_smoke` now says `no leased run port` (#4385)

### Fixed

- The previous-attempt note in a re-run's PLAN and BUILD prompts shows the CI rework cap the run applies, the default workflow's ship `onFail.maxRounds` bounded by `FACTORY_MAX_CI_REWORK_ROUNDS`, instead of the env cap alone (#4402)

### Fixed

- router: an empty `OLLAMA_BASE_URL` now falls back to the default Ollama endpoint for chat requests too, matching the readiness probe, instead of sending requests to a hostless `/api/chat` (#4346)

## 0.9.50 - 2026-11-25

A run can now take its whole project config from a directory outside the checkout with `--project-config <dir>` or `FACTORY_PROJECT_CONFIG_DIR`, so a repo with no `.factory/` folder can run, and container jobs can mount that directory (#4338, #4339, #4340, #4341). CI rework no longer wastes a round on a no-op, reruns a check with no base result once before rework, and gets log excerpts anchored on the failure (#4337).
All seven published `@on-par` packages move to 0.9.50 in lockstep.
Install or update with `npm install -g @on-par/factory-cli@latest`.

### Added

- `--project-config <dir>` / `FACTORY_PROJECT_CONFIG_DIR` read `config.yaml` and `constitution.md` from a directory outside the checkout, ranked below `--config` / `FACTORY_CONFIG_*` and the constitution overrides (#4338)
- `--project-config <dir>` / `FACTORY_PROJECT_CONFIG_DIR` also supply `agent-memory/`, `product` and `tests/`, in place of the checkout's `.factory/agent-memory/`, active product file and `.factory/tests/`. An invalid file there fails before PLAN with an error naming the source and the file (#4339)
- With `--project-config <dir>` / `FACTORY_PROJECT_CONFIG_DIR` set, the `factory: config:` line, the `config_source` event (new `projectConfig` field) and `factory doctor` (text and `--json` `sources.projectConfig`) name the external directory and list, by path only, the checkout `.factory/` inputs it replaced. `factory doctor` also checks the external `agent-memory/`, and the pytest probe names the external `tests/` directory. Output with no external source is unchanged (#4340)
- With `--project-config <dir>` / `FACTORY_PROJECT_CONFIG_DIR` set, `factory run-issue`, `ship` and `run-brief` run in a checkout that has no `.factory/` folder. The run adds `/.factory/state/` to the checkout's local git exclude file, so its run-time state never shows in `git status`. `factory constitution --product` writes the product to `<dir>/product`. `factory job` treats the directory as its in-container mount path: it checks the directory before it clones, ranks it below `FACTORY_CONFIG_YAML` / `FACTORY_CONSTITUTION` and above the repo files and container defaults, and passes its absolute path to the run. The ignored-inputs report no longer lists `.factory/state/product`, because files under `.factory/state/` are run-time state (#4341)

### Changed

- `factory --help` now names GitHub Copilot CLI among the supported coding agent CLIs in its prerequisites (#4355)
- The README intro now names OpenCode and GitHub Copilot CLI alongside Claude Code, Codex and Ollama (#4354)

### Fixed

- run: a CI or preview rework round whose worker makes no new commit now stops at once and parks `ci-rework-no-change`, with the original ship failure in the park message, instead of running the re-CHECK and SHIP again. A first ship now records the pushed remote head on a CI or preview failure, so the round-1 no-op guard has the head to compare against (#4337)
- ship: a failing CI check with no result on the PR's base commit, such as a PR-only smoke test, no longer goes straight to a CI rework round. SHIP first reruns its failed jobs once, sharing the one-rerun-per-head budget with the infra rerun. A green rerun ships with no rework round and logs `ci-flaky-rerun-green`. A rerun that still fails parks `ci-flaky` with the PR left open. Checks that pass or fail on base keep today's handling (#4337)
- ci-evidence: the job log excerpt a CI rework round gets is now anchored on the failure instead of the last 150 lines. It keeps context around the first `##[error]`, test-runner failure summaries and failed-test lines, preferring the failing step, and the excerpt header names that step. A log with no failure marker still falls back to the tail (#4337)

## 0.9.49 - 2026-11-23

Local model provider probing is now opt-in, so factory-cli no longer connects to a local Ollama port unless Ollama is configured (#4345). Releases stage on npm and move `latest` only after a clean-container install of factory-cli succeeds (#4344).
All seven published `@on-par` packages move to 0.9.49 in lockstep.
Install or update with `npm install -g @on-par/factory-cli@latest`.

### Fixed

- router: **heads-up:** factory-cli no longer probes a local model provider port without configuration. Ollama models are routed, and the Ollama endpoint is probed, only when Ollama is configured: `OLLAMA_BASE_URL` is set, local-only mode is on (`FACTORY_LOCAL_ONLY=1`), or the repo config sets `providers.ollama: true` or names an Ollama model in `tiers`, `models.pins` or `models.registry`. Otherwise Ollama models are skipped with no network attempt and routing moves to the next model, as when the probe reports Ollama unreachable. A local Ollama on the default port that relied on no configuration now needs `OLLAMA_BASE_URL=http://127.0.0.1:11434`
- release: a release no longer goes Latest before npm can install it. `publish.yml` publishes all seven packages under the `staging` dist-tag, with `@on-par/factory-core` first; the other six wait until it resolves on the registry, and it is republished up to 3 times if it does not. A new `promote` job installs `@on-par/factory-cli@<v>` in a clean `node:24-slim` container and checks `factory --version` before it moves `latest` or `next` for all seven. The GitHub release, the drift check and the factory-job image run only after that. The drift check covers every package and waits about 10 minutes. **Ops:** each package's npm trusted publisher must have **Allow npm dist-tag** turned on (docs/runbooks/npm-trusted-publishing.md).

## 0.9.48 - 2026-11-23

PLAN's readiness gate is now the ADR-0167 judge verdict instead of template headings. A not-ready ticket parks with questions, and enrichment no longer rewrites the issue body (#3470).
All seven published `@on-par` packages move to 0.9.48 in lockstep.
Install or update with `npm install -g @on-par/factory-cli@latest`.

### Added

- kpis: `factory kpis --json` reports `readinessVerdicts` (`ready`, `withAssumptions`, `notReady` runs by latest judge verdict), `notReadyParkRate` (runs parked `not-ready` over all runs) and `lateNotReadyRuns` (runs judged ready that PLAN then escalated as `missing-info` or `contradiction`) (#3470)

### Changed

- config: new `readiness.judge: enforce | advisory | off` key (default `advisory`, `FACTORY_READINESS_JUDGE` beats it) for the PLAN readiness judge (ADR-0167, #3470)
- config: **heads-up:** `readiness.updateIssueBody` and `FACTORY_READINESS_UPDATE_BODY` are deprecated and ignored, with one warning when the config loads; the factory no longer writes enriched sections back into the issue body (#3470)
- plan: **heads-up:** PLAN's readiness gate is the model verdict from `readiness_judge`, for every work source, not the template headings. `ready` and `ready-with-assumptions` proceed, and the assumptions go to PLAN in an untrusted block and to the PR body. In `enforce` mode a `not-ready` ticket parks `not-ready` with its questions in the park comment and no PLAN call, and a judge failure escalates; `advisory` logs and proceeds; `off` makes no judge call. The fast path needs a `ready` verdict (the heading score only in `off` mode). The `readiness` event is logged right after the verdict, also on fast-path runs, and carries an optional `judge` object. Enrichment and the `readiness_enrich` route are removed (ADR-0167, #3470)
- check: an epic, which the judge skips, no longer exits 1 for missing epic headings; the heading score stays advisory, as in PLAN (ADR-0167, #3470)

## 0.9.47 - 2026-11-21

### Added

- agents: GitHub Copilot CLI is a built-in, experimental `copilot-cli` harness for PLAN, BUILD (`route: copilot`, `build_copilot`), CHECK, review and triage when pinned to `copilot-default`. It streams live activity events and returns typed failures for a missing, rejected or classic token, a plan or policy denial, a used-up allowance and a denied tool call. It records token usage when the CLI reports it, at a zero registry price. The Copilot child receives only `COPILOT_GITHUB_TOKEN`, no other agent receives that token, and `--allow-all` is passed only under the `sandbox-exec` or `firejail` OS sandbox or with the new config-only `sandbox.copilotAllowAll: true`. `factory doctor` gains a GitHub Copilot CLI section, and `docs/agents.md` gains a Copilot-only recipe (#4330)

## 0.9.46 - 2026-11-21

The links and accessibility checkers skip HTML files under `docs/` by default, and `checkers.html.ignore` replaces that default when set (#4324, #4325).
All seven published `@on-par` packages move to 0.9.46 in lockstep.
Install or update with `npm install -g @on-par/factory-cli@latest`.

### Changed

- checkers: the links and accessibility checkers skip HTML files under `docs/` by default and say how many files they ignored; the new `checkers.html.ignore` repo config key takes a list of path prefixes or globs that replaces the `docs/**` default, and `checkers.html.ignore: []` scans every HTML file again (#4324)
- checkers: **heads-up:** a repo that publishes its site from `docs/` no longer has that HTML checked by the links and accessibility checkers; set `checkers.html.ignore: []` to keep checking it (#4324)

## 0.9.45 - 2026-11-20

`factory land --no-wait` and `land.waitForCi: false` now read the PR and its checks once instead of waiting on CI (#4307, #4308). `factory resume --from ci-rework` can start one CI rework round on a failing PR, with the cap held across processes (#4312, #4313).
All seven published `@on-par` packages move to 0.9.45 in lockstep.
Install or update with `npm install -g @on-par/factory-cli@latest`.

### Added

- resume: when `factory resume <issue> --from ci-rework` accepts a failing PR with rounds left, it runs exactly one CI rework round on the PR branch, records the round in run state, pushes the branch and hands back to SHIP; PLAN, BUILD and the first CHECK are skipped, a failed round or SHIP exits 1, and a later resume reads the recorded count from disk so the cap still holds across processes (#4313)
- land: the PR-land path has a no-wait mode, selected by a no-wait option or by `land.waitForCi: false` (the option wins when both are set): it reads the PR and its required checks once, using the same required-check selection as the CI watch, and merges only a mergeable head whose required checks are all green, pinned to the head SHA it read; pending or unreported checks, unknown mergeability or a head that needs a sync with main leave the PR open as `checks_pending` without pushing, syncing or rerunning, a failed required check is `checks_failed` and a conflict stays a conflict; the default still waits on CI as before, and the `factory land --no-wait` flag itself is not wired yet (#4307)
- land: `factory land <issue> --no-wait` and the `land.waitForCi: false` config key read the PR and its checks once instead of waiting on CI: a green, mergeable head merges (exit 0), pending checks leave the PR open as `checks_pending` (exit 75), a failed check keeps today's left-open line and exit 0, and the final JSON line is always printed in this mode; the flag wins over `land.waitForCi: true`, and with neither set `factory land` still waits on CI (#4308)
- resume: `factory resume <issue> --from ci-rework` checks the issue's open PR and says whether a CI rework round may start: a green PR, a PR with only pending checks, or no open PR exits 0 with no change; a PR that already used the CI rework cap (`FACTORY_MAX_CI_REWORK_ROUNDS`, default 2) is refused with exit 1 (#4312)

## 0.9.44 - 2026-11-20

`factory land --json` now prints a final JSON result and exits 75 when CI never went green (#4306). Run state now records CI rework rounds so a later process can read them against the cap (#4311).
All seven published `@on-par` packages move to 0.9.44 in lockstep.
Install or update with `npm install -g @on-par/factory-cli@latest`.

### Added

- `factory land --json` prints a final JSON result line (`checks_pending`, `merged`, `checks_failed`, `conflicting` or `closed`) with the PR, head SHA, pending or failed checks and mergeable state, and `factory land` exits `75` when CI never reached a green verdict and the PR was left open; other exit codes and human output are unchanged (#4306)
- run state: each CI rework round records its count per PR in the run state file (`ciReworkRounds`) before it pushes, so a later process can read the rounds used against the cap; the previous-attempt note shows it (#4311)

## 0.9.43 - 2026-11-20

SHIP can now open or update the PR and return without watching CI (`ship.watchCi: false`), while `factory land` still requires green CI (#4304).
All seven published `@on-par` packages move to 0.9.43 in lockstep.
Install or update with `npm install -g @on-par/factory-cli@latest`.

### Added

- ship: `ship.watchCi: false` makes SHIP open or update the PR and return without watching CI (the run result says CI was not watched), while `factory land` still requires green CI; `ci.skip` is unchanged (#4304)

## 0.9.42 - 2026-11-20

Visual proof no longer treats changed test files as UI files, so a run that edits a component spec no longer fails SHIP as uncovered (#4300).
All seven published `@on-par` packages move to 0.9.42 in lockstep.
Install or update with `npm install -g @on-par/factory-cli@latest`.

### Fixed

- Visual proof no longer counts changed test files (`*.spec.*`, `*.test.*`, `__tests__/`) as UI, so a component spec no longer fails SHIP as uncovered; `visualProof.excludePaths` adds more exclusions (#4300).

## 0.9.41 - 2026-11-19

SHIP now publishes UI visual proof as PR attachments through `gh pr edit --attach` (gh 2.103.0 or newer) instead of committing images to a side branch (#4284), fails the proof on a partial attach (#4285) and renders webm/mp4 clips as native video embeds (#4286). Breaking: the `visualProof.evidenceBranch` config option is removed; delete the key (#4287).
All seven published `@on-par` packages move to 0.9.41 in lockstep.
Install or update with `npm install -g @on-par/factory-cli@latest`.

### Changed

- SHIP publishes UI visual proof as PR attachments: it writes the PR body with the marked proof block and `./<file>` references into the capture directory and runs `gh pr edit --body-file <file> --attach` with each after and before screenshot and clip, so GitHub hosts the images and no proof is committed to a side branch. This needs gh 2.103.0 or newer; a missing or older gh, or a failed `gh pr edit`, fails the proof with the reason in the PR body and the `factory/visual-proof` status. A proof file name with a character other than letters, digits, `.`, `_`, `-` and a `/` between directories fails the proof before gh runs, so a name like `before (1).png` cannot break the proof block's markdown or leave uploads outside it (#4284).
- A partial visual-proof attach (gh uploaded some files, failed on others and still updated the PR) now fails the proof: SHIP rewrites the proof block to `Visual proof unavailable: partial attach: ...` with gh's error and no image references, and in `required` mode the `failure` status keeps land from merging the head. `advisory` mode still stamps an `advisory:` success, and `off` mode never runs gh (#4285).
- A webm or mp4 visual-proof clip renders as a `![clip](./<clip>)` embed alone in its own paragraph, which `gh pr edit --attach` turns into a bare asset URL that GitHub plays in a native video player. The `[▶ clip (<format>)](...)` link is gone; gif clips stay inline images (#4286).
- Breaking: the `visualProof.evidenceBranch` config option is removed, together with the Git Data API writer that committed proof images to a side branch. A config that still sets the key fails to load with `visualProof.evidenceBranch was removed: ... delete the key`. Delete the key; an existing proof branch is no longer written and can be deleted by hand. The README "UI visual proof gate" section now describes PR attachments, the gh 2.103.0 minimum and gh's token and host limits (#4287).

## 0.9.40 - 2026-11-19

CHECK can leave the full suite to the PR's required CI when a repo sets `tests.affected.fullGate: ci` (#4293), and the per-package line budget is gone (#4124, #4282). PLAN repairs a missing design block instead of re-planning the whole spec (#4289), and CHECK also skips the flaky re-run when only a format, lint or typecheck step failed (#4290).
All seven published `@on-par` packages move to 0.9.40 in lockstep.
Install or update with `npm install -g @on-par/factory-cli@latest`.

### Added

- Opt-in `tests.affected.fullGate: ci`: CHECK runs only the focused set (affected tests, focused typecheck, lint on changed files) in round 0 and every rework round and never runs the full gate; the PR's required checks are the full gate, and a failing one goes through the existing CI rework loop. `verify_scope` says `full gate: ci (required checks)`. A trigger file still runs the full suite in CHECK. Without code-health checks on the base branch CHECK logs `fullGate ci refused: …` and runs the full gate as with `check`, the default (#4293).

### Changed

- PLAN repairs a missing or invalid `design:` block by asking the planner for only that block and merging it into the kept spec, instead of archiving the spec and re-planning from scratch. Run logs show `design artifact repaired` (#4289).
- CHECK now also skips the flaky re-run when the tests checker failed only on a format (Prettier `--check`), lint (oxlint/ESLint errors, or warnings under `--deny-warnings` / `--max-warnings 0`) or typecheck (`error TS<n>:`) step, with no failing test. The skip logs `flaky re-run: skipped — deterministic gate failed (<gate>)` and the rework details list the matched lines (#4290).

### Removed

- The per-package line budget is gone: `loc-budget.json`, `npm run loc-budget` and its verify and CI `static` steps are removed, and CHECK no longer classifies a LOC budget failure as a deterministic gate. The per-file `max-lines` limit and its baseline guard are unchanged (#4124, #4282).

## 0.9.39 - 2026-11-17

Runs spend less time re-verifying: scoped checks stay focused through BUILD in a repo that set `buildVerify: focused`, even when its agent instruction files say to verify before every commit (#4272), CHECK skips the flaky re-run after a deterministic gate miss (#4263) and parks `time-budget` instead of starting a re-run or rework that cannot finish before the run deadline (#4264). A run stopped by its time budget or SIGTERM hands back a structured remaining-work handoff (#4269), `run-issue --continue-from <branch>` picks it up without re-planning (#4271), and `run-issue` parks on an open `Depends on:` prerequisite and lists it in `--json` (#4270).
All seven published `@on-par` packages move to 0.9.39 in lockstep.
Install or update with `npm install -g @on-par/factory-cli@latest`.

### Added

- `factory run-issue <N> --continue-from <branch> [--handoff <file>]` continues a budget-stopped run instead of re-planning. It reads the handoff from `--handoff` (a handoff or a `run-issue --json` result) or from the issue's handoff comment, checks that the branch head matches the handoff's head sha, reuses the frozen spec when PLAN had finished, and starts BUILD with only the remaining criteria and the last failing check as context; when every criterion is done it skips BUILD and runs the full gate once before SHIP. The PR opens from a new branch on the WIP head (`<branch>-cont-<sha7>`), so nothing is force-pushed. A missing branch or a head that does not match exits 2, naming both shas, before any worktree or PR exists (#4271).
- CHECK respects an optional run deadline: set `FACTORY_RUN_DEADLINE_AT` (epoch ms or ISO-8601) and CHECK skips a flake re-run or rework round that would not finish before it, logs `skipped <rerun|rework> — needs ~Xm, Ym left in the run budget`, and parks the issue `time-budget` with the real check failure. `check.timeBudget` (`verifyMinutes`, `reworkBuildMinutes`, `safetyMarginMinutes`) tunes the estimates. Without a deadline nothing changes (#4264).
- `factory run-issue` parks before PLAN when the issue declares an open `Depends on:` / `Prerequisite:` issue, logs `issue_deferred`, and `--json` lists those issues in a new `prerequisites` array (empty for every other run). `--stack` and `--base-branch` skip the check (#4270).
- A run stopped by its time budget or by SIGTERM hands back what is left: at the next safe point it commits the work to `wip/<branch>` and pushes it, posts one remaining-work handoff comment on the issue (marker `factory-handoff v1`, updated on a repeat stop) and parks `time-budget` with the handoff as the reason. `run-issue --json` reports `outcome: "budget_exhausted"` with a versioned `handoff` object (base sha, WIP branch and head sha, phase, frozen spec path, per-criterion status and proof, last failing check, next step, `fitsOneRun`). The run result moves to `schemaVersion` 4 and the `factory job` status line to `schemaVersion` 2 for the new outcome (#4269).

### Changed

- In a repo that sets `tests.affected.buildVerify: focused` explicitly, the BUILD verify rule says the focused commands satisfy a generic verify-before-commit rule in `CLAUDE.md` or `AGENTS.md`, so BUILD stops running the full verify before every commit. A frozen spec that demands full BUILD verification still wins, CHECK still runs one full gate before SHIP, and an unset `buildVerify` keeps today's wording. This repo's `AGENTS.md` and `CLAUDE.md` name the focused-handoff exception (#4272).
- CHECK skips the flaky re-run when the tests checker failed only on a deterministic gate (coverage threshold, test-time budget or LOC budget) with no failing test, logs `flaky re-run: skipped — deterministic gate failed (<gate>)`, and sends the threshold lines plus uncovered lines in changed files straight to rework (#4263).
- This repo's own factory runs turn on the BUILD-to-CHECK handoff: `.factory/config.yaml` sets `tests.affected` (`npx vitest related --run {files}`, `buildVerify: focused`) and `.factory/constitution.md` documents it, so BUILD verifies the changed paths and CHECK still runs the full gate before SHIP (#4004).
- Acceptance criteria are high-level outcomes by default: `factory check` accepts plain-language outcomes, warns on criteria that only describe code changes, and grades fenced gherkin Scenarios; `factory draft`, enrichment, decomposition and the readiness judge ask for outcomes, and Gherkin is optional (#3962).
- Removed the CI `LOC budget override guard`: raising a `loc-budget.json` number no longer needs a human-applied `loc-budget:override` label, and the factory no longer strips that label (#4261).

## 0.9.38 - 2026-11-17

Agent steps now stream live activity as `agent-event` log events, `[factory] agent-event` stdout lines and a `RunPorts.onAgentEvent` hook while Claude Code or Codex runs (#4246). Stable tags create the GitHub release from CHANGELOG.md (#4123), line budgets and knip/duplication/lint baselines can only shrink (#4124, #4125, #4126, #4051, #4052, #4053), and GitHub credentials are scoped per phase with no merge route outside land (#4120). Visual proof supports scripted steps and gif/video captures (#4054), worktree GC prunes old state backups (#4055), and `factory land` no longer tries to remove a direct checkout as a worktree (#4248).
All seven published `@on-par` packages move to 0.9.38 in lockstep.
Install or update with `npm install -g @on-par/factory-cli@latest`.

### Added

- Agent steps stream live activity: Claude Code and Codex tool calls, skills, MCP calls, text and results appear as `agent-event` log events, `[factory] agent-event {json}` stdout lines and a `RunPorts.onAgentEvent` hook while the agent runs (#4246).
- Scoped verification: `tests.affected.typecheck` and `tests.affected.buildVerify` let BUILD and CHECK rework iterate on focused typecheck, lint and tests, with one full gate before SHIP and a `verify_scope` run-log line (#4251).
- Stable tag publishes now create or update the GitHub release from CHANGELOG.md, and a drift check fails when npm latest and the GitHub latest release differ (#4123).
- Per-package line budget: `npm run loc-budget` in verify and CI `static` checks `loc-budget.json`, which may only fall; raising it needs a human-applied `loc-budget:override` label (#4124).
- Scoped per-phase GitHub credentials (App installation or fine-grained tokens) with no merge route outside land (#4120).
- `factory worktree gc` and the pre-run auto GC prune old `*.bak*`, `queue.bak.relaunch-*` and `*-relaunch.log` files in the state root, keeping the newest `worktree.stateBackupKeep` per kind and anything newer than `worktree.stateBackupMaxAgeDays` (#4055).
- `npm run knip` now reports unused exports of `@on-par/factory-core`'s entry points and test-only code (`knip --production`) against a shrink-only `knip-baseline.json` (#4126).
- `npm run duplication` runs jscpd in verify and CI `static` against a shrink-only `duplication-baseline.json` (#4125).
- Lint rule `anti-slop/no-comments` bans source comments except justified lint overrides and toolchain directives, with a shrink-only per-file baseline and a CI guard (#4053).
- Lint rule `anti-slop/package-boundaries` enforces the config ← core ← cli direction, a zero-dependency config, published-name cross-package imports and the ADR-0004 `/internal` and `/testing` subpath boundaries (#4052).
- Lint rule `anti-slop/no-call-assertions` bans call-count assertions and mock-call reads in tests, with a shrink-only per-file baseline and a CI guard (#4051).
- Visual proof: routes can declare scripted `steps` and `record: gif|video` for before/after captures and clips; capture retries (`visualProof.captureAttempts`), rejects blank images and always publishes proof or an unavailable reason (#4054).

### Deprecated

- Root `@on-par/factory-core` exports no in-repo consumer imports are deprecated and will be removed after one minor release: the value exports in `DEPRECATED_PUBLIC_API_KEYS` (`packages/core/src/public-api-keys.ts`), and the type-only root exports listed under `production|types|packages/core/src/index.ts|` in `knip-baseline.json` (#4126).

### Changed

- The test suite's default worker count (npm test and scripts/verify.sh) is now os.availableParallelism() instead of a fixed 4; FACTORY_TEST_MAX_WORKERS still overrides it, including 1 for serial runs (#4035).
- npm run lint fails on unused lint-disable directives; dead directives for unrun rules are removed and audited oxlint overrides are enabled or kept with a reason and follow-up issue (#4056).
- `npm run duplication` now fails only when the jscpd clone count rises above `duplication-baseline.json`; a drop passes and prints suggested lower numbers, and the percentage is informational (#4180).
- Direct `mkdtemp(tmpdir())` in tests is now an oxlint error (`anti-slop/no-direct-tmpdir-mkdtemp`), replacing the vitest guard, and a lefthook pre-commit hook runs `oxlint --fix` and `prettier --write` on staged files (#4050).
- Config defaults that core repeated as inline literals (FactoryConfigSchema defaults, resolver fallbacks, the 227 usage cap and the 0.75 watchdog stopAt) are now read from `@on-par/factory-config`, which exports `defaultBudget` and `defaultSchemaFields`; effective defaults are unchanged (#3444).

### Removed

- `@on-par/factory-core` no longer exports the unused `resolveAdrMandate`, and the dead config exports and re-exports reported by knip are deleted (#4155).
- `@on-par/factory-core/internal` no longer re-exports the last 56 unused names, the unused `createLinearTicketWriteback` is deleted, and the export-surface guard drops its allowlist so `internal.ts` must export exactly what consumers import (#3787).

### Fixed

- Worktree cleanup after ship and in `factory land` no longer runs `git worktree remove` on a direct (in-place or container) checkout, so the "is not a working tree" warning is gone (#4248).

## 0.9.37 - 2026-11-14

SHIP no longer parks a run just because CI is still pending at the CI-watch deadline: the visual-proof gate classifies and captures regardless of CI, leaving the usual CI-pending draft (#4047). Requiring UI proof is now configurable with `visualProof.mode` (`required` default, `advisory`, `off`) (#4047), visual proof uploads for factory-opened PRs (#4038), and queue preflight adopts a factory draft left without a draft reason (#4039).
All seven published `@on-par` packages move to 0.9.37 in lockstep.
Install or update with `npm install -g @on-par/factory-cli@latest`.

### Fixed

- Visual proof now uploads for factory-opened PRs; the guard refuses only an evidence branch equal to the PR head branch or under `factory/` (#4038).
- Queue preflight now adopts the issue's own factory draft PR left without a draft reason (an interrupted SHIP or a ci-failed park): green or pending CI lands it, red CI queues CI rework, instead of parking it as "is draft" (#4039).
- SHIP no longer parks a run just because CI is still pending: the visual-proof gate still classifies (non-UI changes are not required) and captures locally, so SHIP leaves the usual CI-pending draft; a capture failure still fails SHIP (#4047).
- New `visualProof.mode` (`required` default, `advisory`, `off`): `advisory` captures and embeds proof but only warns on a fail or unavailable result (SHIP, park and land are unaffected), and `off` skips the gate (#4047).

## 0.9.36 - 2026-11-12

Runs no longer run the full compile, lint and test suite before PLAN; CHECK is the only test gate and must end green (#4029). An in-place run that is killed after its PR opens now resumes on a fresh clone from the PR's frozen plan (#4025), and a 401 from GitHub re-reads credentials once instead of parking the run (#4027).
All seven published `@on-par` packages move to 0.9.36 in lockstep.
Install or update with `npm install -g @on-par/factory-cli@latest`.

### Fixed

- An in-place run killed after its PR opened and restarted on a fresh clone now restores its frozen plan from the PR and continues on the PR branch without re-running PLAN (#4025).
- A GitHub call that fails with 401 Bad credentials now re-reads `GITHUB_TOKEN`/`GH_TOKEN`/`gh auth token` once and retries with a newly valid token, instead of parking the run (#4027).
- The in-place dirty-checkout refusal now prints each file's git status code next to its path (`M README.md, ?? new.txt`) instead of paths alone (#4024).

### Changed

- Runs no longer run the base-health compile/lint/tests suite before PLAN; CHECK is the only test gate and fixes forward any failing test, including one already red on main, and `FACTORY_BASE_HEALTH_REPAIR` is deprecated and has no effect (#4029).

## 0.9.35 - 2026-11-11

A failed tests check now quotes the step that actually failed instead of a passing test's stderr, an override-only run no longer warns about a v1 config file it does not have, and `factory run-issue` accepts an explicit base-repair signal, `FACTORY_BASE_HEALTH_REPAIR=1` (#4018). The release also carries rendered UI proof in SHIP, opt-in OTLP export of CHECK command output, open PRs on `ci-failed` parks and a stacked-slice restack fix (#2232, #3994, #3995, #3996, #3998, #4010, #4011).
All seven published `@on-par` packages move to 0.9.35 in lockstep.
Install or update with `npm install -g @on-par/factory-cli@latest`.

### Added

- SHIP captures, embeds and enforces real rendered UI proof per head for configured UI changes; land refuses marked PRs without it (#2232).
- OTLP command output export now emits run-correlated session start/end records and flushes pending records within a bounded budget on normal exit, Ctrl-C (exit 130) and SIGTERM, reporting any loss (#3996).
- Opt-in export of redacted CHECK command output to any OTLP/HTTP endpoint (FACTORY_COMMAND_OUTPUT_EXPORT=otlp plus standard OTEL_EXPORTER_OTLP_* env), with a bounded queue, retry with backoff, and a per-CHECK sent/dropped/failed event (#3995).
- CHECK command output (checkers, verify, app smoke) is now captured live per line, redacted, and tagged with run, issue, lane, phase, command id and sequence number for an in-process sink; no exporter ships yet (#3994).
- `factory run-issue` accepts an explicit base-repair signal, `FACTORY_BASE_HEALTH_REPAIR=1` (exactly `1`). On a confirmed red pre-PLAN base the run records `base_repair_proceeding` with the failing checks and enters PLAN instead of releasing. An inconclusive base still releases, any other value changes nothing, and CHECK still compares against the base baseline (#4018).

### Changed

- A `ci-failed` park now leaves the PR open. A required check that is red on base but whose log names files the PR changed gets CI rework. Baseline and budget-exhausted park notes name each failing check, its run link and the files and commits it flagged, with secrets redacted (#3998).

### Fixed

- The `--no-pr` size-gate conflict test now drives `--size-gate stack` instead of the deprecated `slice` alias and captures the deprecation warning, so the verify gate writes no stray stderr and pre-PLAN base health stays green on main (#4011).
- A failed tests check (pre-PLAN base health and CHECK) now quotes the step that failed. Before, the evidence for a `verify.sh` that failed after its tests was the last warning a passing test wrote to stderr, so a green test was blamed (#4011, #4018). Test console output (`stdout | ` / `stderr | ` blocks) is no longer quoted as evidence, and with no failing-test marker the evidence is the end of the command's output in the order it was written (#4018).
- A run with `FACTORY_CONFIG_OVERRIDES` and no repo config file no longer warns that a `.factory/config.yaml` that does not exist is v1: the override snapshot is built on the v2 packaged defaults (#4018).
- A stacked slice now records its PR head SHA when it ships, so the restack after a lower slice merges force-pushes with a lease instead of parking after every slice; a slice already on current main is skipped, and an unreadable head parks at the ship with the reason instead of one slice later (#4010).

## 0.9.34 - 2026-11-07

A failing pre-PLAN base health checker's full output is now written to `<logsDir>/issue-<n>/check-base-health/`, the same way CHECK does (#3991).
All seven published `@on-par` packages move to 0.9.34 in lockstep.
Install or update with `npm install -g @on-par/factory-cli@latest`.

- The pre-PLAN base health check now writes a failing base checker's full output to `<logsDir>/issue-<n>/check-base-health/`, the same way CHECK does.

## 0.9.33 - 2026-11-07

A base check that could not run (timeout, environment exit, missing command or checker crash) is now reported as inconclusive and the base held instead of reported as failing tests, with bounded, redacted evidence (#3989).
All seven published `@on-par` packages move to 0.9.33 in lockstep.
Install or update with `npm install -g @on-par/factory-cli@latest`.

### Fixed

- The pre-PLAN base health check no longer reports a base check that could not run as failing tests. A timeout, an environment exit (78), a missing command (126/127, including `scripts/verify.ps1` without `pwsh` on PATH), a command with no exit code or a checker crash is now `inconclusive`: the issue is still released and the base held before any model call, but the released message, the lane-paused event, the base hold, `factory status` and the kept-hold lane warning say the base checks could not run (not a test failure) and name the command, exit code or timeout and a bounded, redacted output tail. These results are never cached, and older cached entries of this kind are ignored. A real test failure still releases as before, and those surfaces now carry the same bounded evidence.

## 0.9.32 - 2026-11-07

GitHub App installation tokens resolve the factory's own identity again: the GraphQL `viewer` fallback asks only valid `User` fields and is confirmed through REST (#3987).
All seven published `@on-par` packages move to 0.9.32 in lockstep.
Install or update with `npm install -g @on-par/factory-cli@latest`.

### Fixed

- GitHub App installation tokens resolve the factory's own identity again. The GraphQL `viewer` fallback added in 0.9.31 spread `... on Bot` inside `User`, so GitHub rejected the query for every token and stack-mode runs still parked on "slice plan lookup failed". The fallback now asks only `User` fields and accepts the viewer only when REST confirms its `[bot]` account is a Bot with the same numeric id. A new test checks every GraphQL document the factory sends against GitHub's published schema, and CI checks identity resolution with a real installation token (ADR-0176, #3987).

## 0.9.31 - 2026-11-06

The factory works under a GitHub App installation token wherever it checks its own comments, finished worktrees are evicted under a retention budget, a timed provider cap on a stage-pinned model falls through to the next provider, and releases take about 4 minutes (#3985, #3970, #3977).
All seven published `@on-par` packages move to 0.9.31 in lockstep.
Install or update with `npm install -g @on-par/factory-cli@latest`.

### Added

- Repository-wide `worktree.retainMax` retention budget evicts clean, fully pushed finished worktrees oldest first, and the disk guard reclaims them before holding BUILD/CHECK or claims (#3970).

### Changed

- Releases take about 4 minutes instead of 12: a tag whose tree equals a merged PR head with green CI skips the repeat Verify (`scripts/release-prior-ci.sh`), the factory-job image installs the tarballs the publish job packed instead of waiting for npm to show the release, and the image build reuses a layer cache.

### Fixed

- GitHub App installation tokens work wherever the factory checks its own comments: REST `GET /user` is refused for them (403), so the factory now resolves its App bot account through GraphQL `viewer`. Stack-mode runs no longer park on "slice plan lookup failed". Park comments, PR run state, decompose proposals, feedback rounds and stack approval recognize the factory's own comments and reviews, and still trust only that exact account (ADR-0176, #3985).
- A timed provider cap (`usage_cap` or `rate_limit`) on a stage-pinned model advances the stage to the next configured `models.providerOrder` provider instead of releasing without a secondary attempt (#3977).

## 0.9.30 - 2026-11-06

Daemon `factory run` lanes land a draft PR that SHIP left for pending CI instead of settling it done, and the `ghcr.io/on-par/factory-job` image builds again, so the npm packages and the image ship at the same version (#3968).
All seven published `@on-par` packages move to 0.9.30 in lockstep.
Install or update with `npm install -g @on-par/factory-cli@latest`.

### Changed

- Daemon `factory run` lanes land a draft SHIP left for pending CI through the normal land path (base sync, ready flip, CI verification, merge) instead of settling it done, and a later run adopts such a draft without rebuilding; `no-auto-merge`, auto-merge off and STOP still hold it (#3968)

### Fixed

- The `ghcr.io/on-par/factory-job` image builds again: `gh` is installed from its pinned GitHub release `.deb` with a checked SHA-256, because the cli.github.com apt repo only keeps the newest `gh` and the `gh=2.76.2` pin failed the 0.9.29 image job.

## 0.9.29 - 2026-11-06

Daemon `--auto-merge` lanes clean up worktrees of merged PRs and worktree GC stops re-quarantining quarantined trees (ENAMETOOLONG), land defers or re-syncs a PR on a moving base instead of parking it, and `factory run --issue`, `--json` / `--export` run results and the `factory job` image serve disposable hosts (#3966, #3957, #1887, #3908, #3907, #3902).
All seven published `@on-par` packages move to 0.9.29 in lockstep.
Install or update with `npm install -g @on-par/factory-cli@latest`.

### Added

- `factory job` container entrypoint and the `ghcr.io/on-par/factory-job` image, published for linux/amd64 and linux/arm64 on each release tag (#3902)
- `factory run --issue <n>` carries one issue to merged, closed, parked or awaiting-review, with `--wait stay|exit` for disposable hosts; the `--json` run result moves to `schemaVersion` 3 for the new `closed` and `awaiting-review` outcomes and the `closed` PR state (#3908)
- ship: `ship.ciWatchMinutes` sets the CI watch window, and a draft SHIP left for pending CI is landed (or sent to CI rework) by the run-start and between-issue sweep once CI finishes (#3932)
- `factory run-issue`, `run-brief` and `ship` take `--json` (a schemaVersion 1 run result on the last stdout line, schema in `schemas/run-result.schema.json`) and `--export <dir>` (copies the run's state, events and costs on every exit path) for disposable hosts (#3907)
- `factory run` caps open lanes with `run.maxLanes` / `--max-lanes <n>`; extra lanes wait and start in queue order, and `factory status` shows running lanes against the cap (#3958)

### Changed

- The stack restack scratch worktree is created inside the repo's git dir instead of the OS temp dir (#3908)
- Land defers a PR starved by a moving base instead of parking it ci-failed: the PR stays open and a host-local land-only retry queue retries it oldest first with 1, 2, 4 minute backoff under an exclusive landing slot, parking as ci-failed only after merge.maxLandDeferrals deferrals (default 3); `factory status` shows a Land deferred section, and `run-issue --merge` exits 14 with outcome `land-deferred` (#3957)
- Land re-syncs a PR that turns DIRTY again during the CI watch up to merge.maxConflictRounds times (default 2), re-watching CI each round, and parks as conflict with "conflict rounds exhausted (N/N)" instead of ci-failed or fail (#1887)

### Fixed

- Land and SHIP resolve a CHANGELOG.md `## Unreleased` merge when it has two subsections with the same heading (such as two `### Fixed`), instead of aborting the sync with "PR removed or edited an existing Unreleased line" and leaving the PR conflicting (#3949).
- Daemon `--auto-merge` lanes now release the claim and remove the worktree when a PR merges during the merge wait, and worktree GC no longer re-quarantines already-quarantined worktrees (whose names grew until ENAMETOOLONG) (#3966)

## 0.9.28 - 2026-11-04

Linear can feed the factory's queue end to end (a `tracker` key, a Linear work source and queue backend, and write-back on ship and park), `factory respond` runs a feedback round on a factory PR, an issue whose prerequisite has an open PR builds a stacked PR on it, `run-issue` gains `--in-place`, `--merge` and per-run config overrides for disposable hosts, and SHIP syncs a branch onto main before opening its PR so sibling CHANGELOG bullets no longer strand drafts (#3872, #3894, #3910, #3916, #3904, #3905, #3906, #3945).
All seven published `@on-par` packages move to 0.9.28 in lockstep.
Install or update with `npm install -g @on-par/factory-cli@latest`.

### Added

- Linear runs link their issue: the branch, PR title and body carry the key (`Fixes KEY` on the final slice, `Part of KEY` before it), park, env-failure and slice-plan comments go to the Linear issue, the no-auto-merge hold reads Linear labels, and KPIs count Linear keys (#3894)
- A queued issue whose prerequisite has an open factory PR now builds on it and opens a stacked PR against that branch, restacks onto main when the prerequisite merges or onto its new head when it moves, parks held when the prerequisite PR closes unmerged, and is never landed while its base is not main; `queue.stackOnOpenPrerequisite: false` restores waiting (#3916)
- Feedback rounds: review rework reads all trusted PR feedback, re-plans on scope changes, replies to each item, resolves fixed threads and re-requests review; `factory respond <pr>` starts one by hand (#3910)
- Per-run config and constitution overrides: `--config`/`FACTORY_CONFIG_PATH`/`FACTORY_CONFIG_YAML`, `--constitution`/`FACTORY_CONSTITUTION_PATH`/`FACTORY_CONSTITUTION`, and a `FACTORY_CONFIG_OVERRIDES` fragment; the run log and `factory doctor` name the source (#3906).
- `factory land` resolves a CHANGELOG.md conflict confined to `## Unreleased` by keeping main's entries and appending the PR's after them, and `.gitattributes` unions CHANGELOG.md on local merges (#3931).
- `factory run-issue --merge` and `run-brief --merge` drive the PR through the `factory run --auto-merge` gates to a merge, bounded by `--merge-timeout` or `ci.awaitingCiCapHours`, with distinct exit codes (0 merged, 10 held, 11 CI failed, 12 timed out, 13 land failed, 1 parked before a PR) (#3905)
- The compile gate and `factory doctor` fall back to `npm run typecheck` when no build command resolves, and doctor names the detected test runner per workspace (#3913).
- `factory run` starts lanes for work queued after it started, restarts finished lanes when new work arrives, and reaps expired claims mid-run; the interval is `queue.discovery_interval_ms` (default 60s) (#3920)
- `factory run-issue --in-place` (or `FACTORY_WORKSPACE=in-place`) runs the pipeline in the current clean checkout with no worktree, for disposable containers (#3904).
- With `tracker.kind: linear`, `factory run`, `factory supervise` and `factory status` take their queue from Linear through one composed `QueueBackend`. A claim writes the first lease attachment, and lanes release a Linear claim they cannot build yet (#3918).
- A run persists its resumable state (rework counters, handled reviews, status, spec summary) in a factory-owned PR comment and restores it on a fresh clone (#3909)
- Core has a Linear queue backend whose `list` orders a lane's ready Linear issues by priority, order label and age, and whose `claimNext` claims one with the claimed-by CAS; a Linear API error fails closed (#3892).
- A `tracker` config key selects `github` (default) or `linear` per repo, and `factory doctor` checks the Linear setup: a missing or rejected `LINEAR_API_KEY` and any project with ready issues but no repo mapping (#3891).
- Core has a read-only `linear-issue` work source that resolves `ON-12` or a Linear issue URL into a work request; it reads `LINEAR_API_KEY` only when used (#3889).
- Core has a Linear queue lifecycle that releases, parks and reaps Linear claims, keeping the claim lease in a factory-owned attachment's metadata; a failed Linear write warns and never fails the run (#3893).
- Documented an OpenCode Go profile and recipe that pin DeepSeek V4 Pro as the PLAN (boss) model and V4 Flash as the BUILD/CHECK (worker/checker) models.

### Fixed

- SHIP merges origin/main into the branch before it pushes a PR against main, auto-resolving `## Unreleased` CHANGELOG and ADR index conflicts as `factory land` does, so a sibling's CHANGELOG bullet no longer leaves the PR conflicting with no CI and stranded as a CI-pending draft; a conflict it cannot resolve is aborted and the branch ships unsynced as before (#3945).
- CHECK follows a root workspace fan-out `test` script into the owning npm/pnpm/yarn workspace and runs fail-to-pass selectors there with vitest or jest (#3913).

### Changed

- Lanes, `factory supervise` and the `factory status` queue band claim, heartbeat, release and list through the WorkKey queue seam, and run state is written with a string `key`. A GitHub issue's record also keeps its numeric `issue`, so a factory 0.9.27 or earlier on the same host still reads it (#3890).
- The queue's claim-time prerequisite defer also reads `Depends on: #N` lines, and both `Depends on:` and `Prerequisite:` accept a comma list such as `#3891, #3892` (#3915).
- The OpenCode supported version range widens to `>=1.18.0 <2.3.0`, so OpenCode 2.x (tested at 2.2.5) no longer triggers a doctor warning.

### Fixed

- The factory-run workflow uploads `.factory/state/events.ndjson`, verify fails when the `factory --help` fixture is stale, and help text, runbooks and the config example (stack mode builds every slice in one run for run-issue and run-brief) match the CLI (#3921).

## 0.9.27 - 2026-11-03

An opt-in preview gate checks a PR against its preview environment, SHIP fails closed when the CI watch itself fails, and trust-tier promotion evidence and demotion are recorded (#3880, #1957, #1959).
All seven published `@on-par` packages move to 0.9.27 in lockstep.
Install or update with `npm install -g @on-par/factory-cli@latest`.

### Added

- Opt-in `preview` config: after CI is green, SHIP finds the PR's preview (deployment status, or a PR comment from an allow-listed author via `authors` / `authorAssociations` that names or postdates the head commit), waits for it, runs a smoke command with `PREVIEW_URL`, and sends fail or `preview-unavailable` back to rework. Only public http(s) hosts are probed: `readyPath` must stay on the preview host, the probe connects only to the address the host check approved, and the host is checked again right before the smoke command starts. CI still pending, or a CI watch that fails, fails the gate closed. Evidence goes to `preview-check.json` (also when the gate throws), artifacts are copied into the run logs, and the result is written to the PR body (#3880).
- `@on-par/factory-core/testing` exports `createFakeGitHub` and `githubError`: a real `Octokit` answered by an in-memory route table, so tests can fake GitHub with strict types (#3880).
- `factory classifier report` (and `--json` as `tier`) shows trust-tier promotion evidence: configured tier, coverage ratchet, per-package mutation vs floor, human-intervention rate with a caveat, rule-of-three slips and `eligibleFor` with the unmet criteria; missing or stale evidence is `unknown`, never 0%; `npm run coverage-ratchet -- --out coverage-ratchet.json` writes the coverage evidence (#1957).
- A post-merge defect on a PR auto-merged under trust tier T1 or T2 records a tier demotion, lowers the effective tier one step, and comments once on the defect issue; `factory classifier ack-demotion` restores the configured tier (#1959).

### Fixed

- Ctrl-C / SIGTERM on factory run, ship, run-issue, run-brief and supervise now stops every detached agent process group (SIGTERM, then SIGKILL after 3s), writes STOP and exits 130; a second Ctrl-C exits at once (#1615)

- SHIP no longer marks a PR ready for review when the CI watch itself fails, for example on a GitHub API error. CI counts as unknown: SHIP fails with `CI unknown for PR #N: the CI watch failed (...)`, the PR is not marked ready, also in draft mode, and the run parks `fail` (#3880).
- An unknown `sizeGate.mode` (for example `Off`, `none`, `bogus`) still runs as stack but now warns at config load and run start, and shows a non-failing ⚠️ `factory doctor` row naming the value and `off, stack` (#3850).
- A CHECK environment release whose fresh base re-run fails while GitHub CI is green now writes a `confirmedLocally` base hold, so the lane no longer re-claims and rebuilds the issue every poll; `factory status` names the waiting issue (#3851).
- `factory resume N --from check` refuses with both SHAs and `factory run-issue N` when origin's default branch moved since the build was kept, instead of re-checking on the stale base; the preserved-build hint points at `run-issue` for fixes that land on main and only names log paths that exist (#3852).
- Land no longer stalls when a required check only runs on pull requests: a required context with no run on the base head is treated as no hosted base signal, merges proceed after a short grace and one warn event names the context (#3870).
- The base CI gate and base health treat a `skipped` or `neutral` required check as passing, like GitHub, so a skipped check on main no longer writes a permanent merge pause or marks `hosted-ci` failing; an existing pause clears on the next check (#3871).

### Changed

- `npm run mutation` now mutates the merge-gating review modules (`floor`, `risk`, `verdict`, `routing`) on Stryker 10.1.1, which runs mutants correctly under Vitest 5.

### Removed

- Removed the experimental discovery exports from `@on-par/factory-core`.
- Removed the unpublished dashboard and server packages; no shipped command used them.
- Removed the experimental, flag-gated `factory hosted` commands and hosted control plane and runner exports; contained fork-PR review is unchanged.
- `@on-par/factory-core` no longer exports `FactoryConfigV2Schema`, `factoryConfigV2JsonSchema`, `loadV2Config` and `parseV2Config`; no shipped command read them and repo config is unchanged (#3444).

## 0.9.26 - 2026-11-01

The factory never merges onto a red base: it honors hosted base CI before starting work or merging and pauses a repo's merges while its base is red, and stack mode sends a planner's split request to the stack splitter instead of parking the issue (#3856, #3855).
All seven published `@on-par` packages move to 0.9.26 in lockstep.
Install or update with `npm install -g @on-par/factory-cli@latest`.

### Fixed

- Honor hosted base CI before starting work or merging, and pause merges after a factory merge leaves the base red (#3856).
- Stack mode routes planner requests to split an oversized issue through the slice gate; missing information and contradictions still park (#3855).

## 0.9.25 - 2026-10-30

One stack engine for `run-issue` and `run-brief` (`--size-gate` takes `off` or `stack`, `file` and `slice` are deprecated aliases for `stack`, and `--run-children` is removed), PR bodies whose risk receipt no longer lists changed paths or internal plan names, and Codex running with no sandbox by default (#3832, #3817, #3824).
All seven published `@on-par` packages move to 0.9.25 in lockstep.
Install or update with `npm install -g @on-par/factory-cli@latest`.

### Added

- `sandbox.codexSandbox` config key (`danger-full-access` | `workspace-write`, unset by default); an unknown value is ignored with a run warning and a non-failing `factory doctor` row, and is not read yet (#3829).
- `factory run-issue <n> --stack` (or `--size-gate stack`) builds every slice of an oversized issue in one run, each slice's PR based on the previous slice's PR head; the stack stops at the first failed slice, `--base-branch` sets slice 1's base, `--no-pr` is refused, and `run-brief --stack` runs through the same stack engine (#3798).
- `factory run-brief <file> --stack` now slices an over-budget brief and builds the slices as stacked PRs in one run; the slice plan is kept in `.factory/state/slice-plans/` (#3813).
- `run-issue --stack` builds open same-repository blocked-by issues in prerequisite order (#3814).

### Changed

- `SIZE_GATE_MODES` and the `SizeGateMode` type in `@on-par/factory-core` now list only `off` and `stack`; `file` and `slice` stay accepted as deprecated `--size-gate` / `sizeGate.mode` inputs that run as stack, and slice-only code paths were removed (#3835).
- `factory status` no longer shows decomposed parents and landing a child no longer updates the parent's coverage comment; `status --json` keeps `decomposedParents` as a deprecated, always-empty array that a later release removes (#3834).
- The run lane's "lane complete" event no longer prints an always-zero decomposed count, and the core queue's unused enqueueAfter was removed (#3841).
- Codex now runs with --sandbox danger-full-access by default, like Claude; set sandbox.codexSandbox: workspace-write to keep Codex's own sandbox (#3824).
- The size gate defaults to stack; `file` and `slice` (config or `--size-gate`) are deprecated aliases for stack that print one warning, and `run-issue --run-children` was removed and exits 2 (#3832).
- PR receipts and verification summaries omit paths and plan evidence, and Proof reports TypeScript net line counts (#3817).

### Removed

- `@on-par/factory-core/internal` no longer re-exports 99 unused daemon and usage names, and the unused usage coordinator, grant ledger, lane scheduler, engine supervisor and run-repo modules are deleted (#3780).
- `@on-par/factory-core/internal` no longer re-exports 112 unused queue, local-small and land names, and the unused prerequisite-order module, local-small patch step and ProjectV2 board poller are deleted (#3782).
- `@on-par/factory-core/internal` no longer re-exports 64 unused filing, projects and garden names, and the unused ProjectV2 GraphQL poller module and filing-policy evaluator are deleted (#3783).
- core: trim unused `@on-par/factory-core/internal` re-exports for utils, worktree, config, models and router (#3784).
- `@on-par/factory-core/internal` no longer re-exports 89 unused harness, phases and readiness names (#3785).
- `@on-par/factory-core/internal` no longer re-exports 113 unused run, environment, admission, types, metrics, design, failure, hosted, eval, sandbox, kpis, events, blockers and CI names, and the unused token-coverage module is deleted (#3786).

## 0.9.24 - 2026-10-29

PR text without changed files or brief ids, stacked `run-brief`, and the `ship-it/` prefix and simulator removed (#3792, #3763, #3771, #3770).
All seven published `@on-par` packages move to 0.9.24 in lockstep.
Install or update with `npm install -g @on-par/factory-cli@latest`.

### Added

- `factory run-brief <file> [file...] --stack` opens the briefs as a PR stack: each brief starts from and targets the previous brief's PR head branch; a failed brief or one with no PR (`--no-pr`) stops the stack and the rest are skipped and reported (#3763).

### Changed

- PR descriptions no longer list changed files: the collapsed diff stat is gone from the body, and the large-PR walkthrough drops its Main files list. The PR's Files tab already shows them.
- PR titles and descriptions for `run-brief` work no longer say "local brief" or carry the brief's digest, path or a tracker-style id such as `ARA-12`. The Summary line is the brief's title, and when the PR is based on another open PR (`--stack` or `--base-branch`) it links that PR ("Builds on #N"). The leftover-output commit on a brief run no longer cites the run number as an issue, and the BUILD prompt asks for commit messages without brief ids.
- The approval-gate diff stat and the walkthrough size check now diff against the PR's real base branch instead of always `origin/main`, so a stacked PR counts only its own changes.
- Factory branch recognition no longer matches the legacy `ship-it/` prefix (`LEGACY_BRANCH_PREFIX` removed); `branchPrefixSlug()` and ingest now default to `factory`. The 11 stale remote `ship-it/*` branches are not deleted, and KPI history parsed from them is no longer counted (#3771).

### Removed

- The headless simulator (packages/core/src/sim/) and the `sim-monte-carlo` and `ship-phase-breakdown-report` npm scripts are gone, and `@on-par/factory-core/testing` no longer exports the simulator, Monte Carlo, jitter, regression-fixture or ship-phase-breakdown-report CLI symbols (`runSimulation`, `runMonteCarlo*`, `SimJitter*`, `SIM_*`, ...). `SimModelExecutor`, `createSimOctokit`, `createSimWorkspace`, `simCommitAll` and `simWorkspace` remain (#3770).

## 0.9.23 - 2026-10-28

`--base-branch` for ship/run-issue/run-brief, plus multi-file `run-brief` (#3764, #3762).
All seven published `@on-par` packages move to 0.9.23 in lockstep.
Install or update with `npm install -g @on-par/factory-cli@latest`.

### Added

- `factory ship`, `run-issue` and `run-brief` take `--base-branch <ref>`: the worktree starts from the freshly fetched `origin/<ref>`, the PR opens against `<ref>`, and pre-PLAN base health and CHECK compare against it; the run has the size gate off, and an empty or `-`-prefixed ref exits 2 before any worktree or PR (#3764).
- `factory run-brief <file> [file...]` takes several Markdown briefs and runs them one after another in argv order, with the same flags for each (#3762). A failed brief, including a missing or empty path, does not stop the rest. A per-brief summary is printed at the end, and the exit code is 1 if any brief failed. Each brief takes its own run lock as before. `--artifacts` still takes exactly one brief.

## 0.9.22 - 2026-10-28

`run.branchPrefix` lasting default, plus evidence/park fixes (#3748–#3751).
All seven published `@on-par` packages move to 0.9.22 in lockstep.
Install or update with `npm install -g @on-par/factory-cli@latest`.

### Added

- `run.branchPrefix` in `.factory/config.*` sets a lasting default branch-name prefix
  for the repo (#3747). Precedence: `--branch-prefix` > `run.branchPrefix` > `factory`.
  The value is slug-normalized like the flag, and a value with no letter or digit fails
  config validation. `FACTORY_BRANCH_PREFIX` is still ignored. Legacy `ship-it/`
  branches are still recognized. `factory status --kpis` shows the prefix's source.

### Changed

- A fail-to-pass evidence proof runs only the planner's named tests through the runner's own filter (vitest, jest, pytest), and SKIPs with "selector could not be used" instead of running the whole suite (#3750).

### Fixed

- Evidence commands on macOS `sandbox-exec` can reach loopback, so a `dotnet test` fail-to-pass proof no longer aborts connecting to its testhost; other outbound stays denied (#3748).
- A fail-to-pass proof that fails identically on base and head now gets one free CHECK re-run and parks `check-infra` instead of builder rework, and a test host it leaks is reported once inside the evidence failure rather than as a separate `side_effects` failure (#3749).
- A parked `run-brief` run no longer tries to comment on a nonexistent GitHub issue (which 404'd and logged a misleading warning); its park reason is reported in the event log and the CLI output. (#3751)

## 0.9.21 - 2026-10-27

Republish / recovery: npm phantom-staged `@on-par/factory-core@0.9.20`
(E409 on republish; packument never lists 0.9.20; known npm/cli#9889).
Installs of `@on-par/factory-cli@0.9.20` cannot resolve `factory-core@0.9.20`.
Same product content as 0.9.20. All seven published `@on-par` packages move
to 0.9.21 in lockstep. Install or update with
`npm install -g @on-par/factory-cli@latest`.

### Changed

- `factory-run.yml` installs `@on-par/factory-cli@0.9.21` (`FACTORY_CLI_VERSION`), the
  committed lockstep `package.json` versions are 0.9.21, and the runbook's external
  caller pins `@v0.9.21`. The runbook says to pin the tag of the CLI you want.

## 0.9.20 - 2026-10-27

SHIP's evidence pack PR comment is opt-in (`pr.evidenceComment: true`), and a
`run-brief` PR body no longer names the brief's filesystem path. Also: atomic
lane port leases (#1619) and `factory status` coverage of decomposed parents
(#3108). All seven published `@on-par` packages move to 0.9.20 in lockstep.
Install or update with `npm install -g @on-par/factory-cli@latest`.

### Changed

- SHIP no longer posts the evidence pack as a PR comment by default. Set `pr.evidenceComment: true` in the repo config to post it. The PR body is unchanged.

### Fixed

- A `run-brief` PR body no longer names the brief's file path, which is often gitignored or outside the repo. It names the brief by the first 12 characters of its sha256.

- Lane port leases write .factory/ports.json atomically (unique tmp file + rename) under the existing file lock, and a reader retries once on a parse error, so the lane proxy no longer drops every route mid-write (#1619).

### Added

- At classifier trust tier T2 an eligible class-A PR goes to the existing auto-merge path with a `t2-auto` receipt (event log and PR body), still behind required CI and the no-auto-merge gate; an active demotion drops the effective tier one rung, so a demoted T2 samples like T1 (#1960).
- `factory status` shows merged-child coverage of each decomposed parent's criteria, and a merge updates one coverage comment on the parent (#3108)
- `factory-run.yml` installs `@on-par/factory-cli@0.9.20` (`FACTORY_CLI_VERSION`), the
  committed lockstep `package.json` versions are 0.9.20, and the runbook's external
  caller pins `@v0.9.20`. The runbook says to pin the tag of the CLI you want.

## 0.9.19 - 2026-10-26

GitHub Actions runs now land after a successful `run-issue` or `ship` when
`FACTORY_MERGE=1` (#3727), so dogfood merge flags actually merge. Also: TUI idle
reasons, sandbox credential denials, Haiku triage routing, size-gate parent
criteria, design-smell park findings, and `factory draft`. All seven published
`@on-par` packages move to 0.9.19 in lockstep. Install or update with
`npm install -g @on-par/factory-cli@latest`.

### Added

- `factory cost` takes `--since <ISO8601>` (scopes rows, perModel and total) and `--limit <n>` (caps rows only), in text and `--json` output (#3187).
- At trust tier T1 the PR classifier gate holds a deterministic sample of class-A PRs (`sha256(repo#issue)` below `classifier.t1SampleRate`, default 0.25) by applying `no-auto-merge` and logging a `t1-sampled` merge-gated event (#1958).
- The size gate gives a parent issue's acceptance criteria ids (`P1`, `P2`, ...), has each child criterion trace to them, rejects a decomposition that leaves a parent criterion uncovered (naming it), and writes `Covers parent criteria: ...` into each child body (#3105).
- A design-smell park carries its finding (approach tried, why it stinks, recommendation) on the park event payload and in the issue park comment (#1513).
- `factory draft` turns a free-text idea (`--text`, `--file` or stdin) into a factory-check-ready issue draft: one triage-tier model call (new tool-less `issue_draft` route) plus at most one repair, scored with `check --no-judge`'s readiness code. Prints Markdown or, with `--json`, one `schemaVersion` 1 object. It never files an issue, writes the queue or writes files (#3171).
- This repo commits its own `.factory/config.yaml` and a Software Factory `.factory/constitution.md`, so the GitHub Actions dogfood run has config. Only `.factory/state/` is ignored, via `.factory/.gitignore`; the root `.gitignore` no longer ignores `.factory/` (#3689).

### Changed

- CHECK starts checker commands (compile, tests, lint, evidence, app_smoke) from an environment allow-list, so host secrets such as ANTHROPIC_API_KEY, OPENAI_API_KEY and cloud credentials no longer reach agent-written scripts; FACTORY_CHECKER_ENV_ALLOW=NAME,... passes extra variables (#1590).
- BUILD prompts on the codex and opencode routes no longer inline `AGENTS.md`, which those harnesses load from the worktree themselves. A one-line pointer replaces it. claude and command routes keep the full text (#1600).
- When merging `origin/main` into an open PR conflicts on source paths, the `factory run` lane rebuilds the issue once from its frozen spec, with no PLAN call, on a fresh `<branch>-rebuild` branch off `origin/main`. It opens a new PR that keeps `Closes #<issue>`, closes the old PR with a comment linking the new one, keeps the old branch, and logs `pr_refresh` with `action=rebuild newPr=#<n>`. A failed rebuild, or a conflict on an already rebuilt branch, parks `conflict` with the failing stage and the conflicting paths. Land itself never builds, and `factory land` still parks on the conflict (#3325).
- `factory tui`'s Active tab says why it is idle (`no active work — GitHub queue empty` or `— all runs parked/finished`), and the run detail header shows issue, title, phase, elapsed time and last activity in one block (#1365).
- The agent sandbox (`sandbox-exec` and `firejail`) now denies reads of `~/.ssh`, `~/.aws`, `~/.gnupg` and `~/.config/gh`. Harness auth files stay readable (#1586).
- Claude Haiku 5.5 (`claude-haiku-5-5`, $0.10/$0.50 per Mtok) is a packaged claude-cli model. The readiness judge (`readiness_judge`) now routes through the new `triage_cheap` tier, which tries Haiku before Sonnet. `models.pins.triage` and `tiers.triage` still apply to it (#783).
- With no OS sandbox runtime on PATH, `factory doctor`'s `codex installed` line reports the Codex sandbox preflight result, the mode Codex will use (`--sandbox workspace-write`, plus any `sandbox.codexFullAccessTasks`) and how to opt in to full access (#3082).
- GitHub-queue enqueue now converges when several hosts act at once. After writing its `factory:order:<n>` label an enqueue keeps one order label per issue and moves the higher-numbered issue off a shared position, emitting an `order_collision_repaired` event (at most 3 attempts). Lane scans read every page instead of the first 100. Blocked-park auto-unpark runs only on the host named by `FACTORY_FLEET_LEADER` when it is set; unset keeps every host polling (#3147).
- `factory-run.yml` sets `FACTORY_MERGE=1` and `FACTORY_MERGE_ADMIN=1` on the `Run factory` step, so GitHub Actions runs (including dogfood) merge their green PR, with admin bypass when `FACTORY_GITHUB_TOKEN` allows it. Callers pinned to `@vX.Y.Z` get this from the next tag.
- `factory-run.yml` installs `@on-par/factory-cli@0.9.19` (`FACTORY_CLI_VERSION`), the
  committed lockstep `package.json` versions are 0.9.19, and the runbook's external
  caller pins `@v0.9.19`. The runbook says to pin the tag of the CLI you want.
- The rendered constitution is capped at 8 KB with a `[truncated — see <file>]` marker. BUILD and rework prompts get only its Standards/Conventions/Rules/Guidelines sections, and fall back to the full text when none are found. PLAN keeps the full text (#1599).
- BUILD (commit-only, opencode, codex, local-small) inlines the frozen spec's body once, without YAML frontmatter or `adr:` drafts, and no longer points the worker at the spec file (#1595).
- The frozen spec's `route` now always matches the route that built the issue. One `RouteCapabilities` record per lane feeds both PLAN and BUILD, a single `resolveRoute` owns the codex→claude fallback, and a new `route-degraded` warn event is logged (and the spec rewritten) when the route changes after PLAN: breaker opened mid-lane, breaker gate swap, or failover inside BUILD (#664).

### Fixed

- GitHub Actions runs now merge. With `FACTORY_MERGE=1`, `factory-run.sh` runs `factory land <issue>` in the same job after `run-issue` or `ship` exits 0. Before, the `Run factory` step set `FACTORY_MERGE=1` but the job ended at a ready PR. A draft PR is not landed, CI pending still fails the job, and a failed land fails the job with land's exit code. `land` is still not an allowed `command` input (#3727).
- Worktree GC runs its git calls through execGit (120 s deadline, no terminal prompt), so a stalled remote can no longer hang GC or `factory doctor --reconcile`; a timed-out remote check keeps the worktree as held with reason "remote check timed out" (#1627).
- Two lanes sharing a breaker file no longer both run the usage-cap restore probe: a lane that claims the probe after another lane already closed or re-capped the provider drops its claim instead of probing again (#3708).
- Bare `factory logs`, `--json` and `--follow`, the `human-restarted` park check for ship/run-issue/run-brief, `factory feedback`, `factory filing preview` and `factory classifier backtest` now read rotated event-log segments, not only the live `events.ndjson` (#3711).
- SHIP CI attribution counts a CodeQL alert in a file the PR did not change as introduced by the PR when the alert is not open on the base branch, or, when base alerts can't be read, when the CodeQL check reports new alerts in code changed by the PR. Such alerts now get capped CI rework instead of a baseline ci-failed park (#3712).
- Queue preflight treats a declared prerequisite closed completed through merged child-issue PRs as met instead of parking the dependent `prerequisite #N closed unmerged` (#3703).
- `factory-run.yml` sets the git identity `Software Factory Actions <factory-actions[bot]@users.noreply.github.com>` on the caller checkout before `factory-run.sh`, so dogfood (which pins the script from tag `v0.9.18`) clears `git identity` without a new CLI release. `factory-run.sh` also sets the same identity when `user.name` or `user.email` is unset, for pinned external callers after the next tag. An existing identity in the script path is kept (#3197).
- The readiness size check counts only top-level In scope and acceptance-criteria items, so nested sub-bullets no longer inflate an atomic issue past the 5/5 hint, and `spike`-labeled issues are exempt from it (no `size_hint`, `factory check` reports runs-as-is) (#748).
- Actions dogfood: `factory-run.yml` checks out the caller repo with `FACTORY_GITHUB_TOKEN`, and `factory-run.sh` forces git's github.com auth header to that token, so pushes from `run-issue` and `ship` no longer land as `github-actions[bot]` with follow-up CI stuck at `action_required`. A `ship` that ends "left as draft (CI pending)" now exits 1 with an `::error::` instead of a green run (#3707).

## 0.9.18 - 2026-10-25

A dogfood GitHub Actions caller and a CLI pin to 0.9.18 for the reusable
`factory-run.yml` workflow, a disk guard, affected-test BUILD rounds, provider
failover across capped providers, and a `factory land` that syncs BEHIND PRs. All
seven published `@on-par` packages move to 0.9.18 in lockstep. Install or update with
`npm install -g @on-par/factory-cli@latest`.

### Added

- Docs and CHANGELOG process: every user- or ops-visible PR adds a `## Unreleased`
  entry and updates the README, `docs/status.md`, `docs/agents.md`, `docs/models.md`
  or `docs/ops/` in the same PR. A stable release promotes `Unreleased` to
  `## X.Y.Z - date`. The publish job refuses a `vX.Y.Z` tag, dry runs included, when
  `CHANGELOG.md` has no `## X.Y.Z` or `## [X.Y.Z]` section. Runbook:
  [docs/ops/docs-and-changelog.md](docs/ops/docs-and-changelog.md) (#3676).
- Disk guard: lanes hold new claims, and BUILD and CHECK wait, while free space on the
  worktree or state volume is under `disk.minFreeGb` (default 10). `0` or
  `FACTORY_MIN_FREE_GB=0` turns it off (#2284).
- Optional `tests.affected` command: BUILD and intermediate CHECK rework rounds run
  only the affected tests, and the full suite still runs before SHIP (#3260).
- Dogfood caller `.github/workflows/factory.yml`: a `workflow_dispatch`-only workflow
  that runs this repo's `factory-run.yml` (#3197) by relative path, with the same inputs
  and secrets. Runbook:
  [docs/runbooks/github-actions-run.md](docs/runbooks/github-actions-run.md).
- README: a GitHub Actions section that points outside callers at
  `uses: on-par/software-factory/.github/workflows/factory-run.yml@v0.9.18` and the
  runbook.
- Runbook: a Config section. `.factory/config.yaml` is optional and packaged defaults
  apply without it; commit config and constitution for real standards (only
  `.factory/state/` is ignored via `.factory/.gitignore`).

### Changed

- `factory land` syncs a BEHIND PR onto current main and merges only a CI-green synced
  head (ADR-0170) (#3654).
- `factory land` waits for a PR whose CI never started as `awaiting-ci`, re-checking
  with backoff, then parks it as `ci-never-started`. With no required checks it falls
  back to all checks on the head commit (#3208).
- A run whose claim lease is lost or has lapsed stops before push, PR or merge (#3146).
- Every `factory run` cycle releases claims whose lease has expired. When every queued
  issue waits on an open prerequisite, the cycle unqueues them and logs one
  `queue_deferred_only` event instead of idling (#3660).
- Claims no longer leave a new `factory:claim-expires:*` label behind on every claim
  and heartbeat. The heartbeat deletes the label it replaces, and the stale-claim
  reaper removes lease labels that no open issue carries (#1623).
- Provider failover: a phase that hits a usage cap reruns from its start on the next
  uncapped provider in `models.providerOrder` (#3338). When every provider is down and
  a reset time is known, the run emits one `all_providers_down` and releases the issue
  to `factory:queued` until the earliest reset (#3340). After a reset, a cheap probe
  restores the provider and emits `provider_restored` (#3339).
- When every lane-owned checker failure looks like infrastructure (timeout, network
  reset, missing tool), CHECK re-runs the checkers once with no model call, and parks
  `check-infra` if it repeats (#3371).
- The run lock is per issue and worktree, so parallel `run-brief` and `run-issue` runs
  can share one checkout (#3643).
- A loopback-bind `EPERM` in the sandbox stops `verify.sh` on the first hit and parks
  the issue as an environment error, with no rework (#3332).
- CHANGELOG: sections for 0.9.5 to 0.9.17 backfilled from the GitHub release notes;
  entries that sat under Unreleased moved to the release that shipped them (#3676).
- `factory-run.yml` installs `@on-par/factory-cli@0.9.18` (`FACTORY_CLI_VERSION`), the
  committed lockstep `package.json` versions are 0.9.18, and the runbook's external
  caller pins `@v0.9.18`. The runbook says to pin the tag of the CLI you want.
- CHECK lint runs the discovered linters and formatters and fails only on new
  findings (#1898, #3682).

### Fixed

- `factory init` no longer adds `.factory/` to `.git/info/exclude`, so
  `.factory/config.yaml` can be committed. Re-running init removes the bare `.factory/`
  line older inits added. `.factory/.gitignore` still ignores `state/` (#3689).
- A STOP during await-merge hands the issue back to the queue instead of releasing it
  as done, so the next run adopts and lands the green PR (#3291).
- Lane setup no longer fails when a `factory/<n>-*` branch already exists after a
  keep-branch close: it reuses the branch when no PR is open, else renames it aside
  (#3651).
- `factory init --detect-checks` picks `npm test` for a `package.json` repo instead of
  calling it ambiguous (#3603).
- `factory doctor` Verify rows and models-config errors name `config.yaml` on a
  `config.yaml` repo, not `.factory/config.json` (#3604).
- `decomposeOversizedIssue` no longer posts a duplicate PLAN-retry comment when the
  issue already has the decompose note (#728, #3681).
- OpenCode harness: empty output after retry, and unbounded hang, on the
  rework/`build_claude` route (#694, #3683).
- Queue refuses to reap leases when the local clock is skewed from GitHub; `factory
doctor` reports the skew (#3149, #3684).

## 0.9.17 - 2026-10-24

Review rework, provider failover that stays on subscription plans, and an optional
human checkpoint after PLAN. All seven published `@on-par` packages move to 0.9.17 in
lockstep. Install or update with `npm install -g @on-par/factory-cli@latest`.

### Added

- Review rework: a queued review rework runs BUILD rework on the same PR branch with
  only that review's comments, then re-runs CHECK. Runs are capped per issue (default
  2), and the issue parks with one comment naming the cap (#3564, #3565).
- A `/factory iterate` PR comment reruns rework on the same branch (#3625).
- Optional human checkpoint: issues labelled `factory:needs-design` pause after PLAN
  (#3621).
- A per-lane agent memory file is fed into PLAN prompts and updated through a PR
  (#3624).
- PLAN output has a vertical-slice outline with per-phase files and automated and
  manual checks (#3622).
- The evidence pack gets a walkthrough for large PRs (300 or more lines, or 5 or more
  files) (#3623).
- `factory check` prints the readiness verdict with its questions or assumptions, and
  exits 1 only when the ticket is `not-ready` (#3469). A `readiness` eval suite tracks
  the judge (#3468).
- `factory usage --json` reports the plan (subscription, api or unknown) detected from
  Claude Code auth (#3214). `factory status --json` adds `providers[]` (plan, breaker
  state) and `activeAlerts[]`, and a `provider_restored` event fires when a breaker
  closes (#3236).
- A recurring sweep closes factory draft PRs older than 24 hours with no active claim
  and requeues their issues (#3552).

### Changed

- Provider failover: a capped or failing provider fails over to the next configured
  provider for the stage, and the issue goes back to `factory:queued` only when every
  provider for the stage is blocked (#3226). With no known reset time, the run parks
  `all_providers_down` instead of spinning (#3235).
- Automatic failover never moves onto a metered (API-key or unknown-plan) provider.
  Claude or Codex in `models.providerOrder` signed in with an API key is refused and
  logged once as `provider_refused`. OpenCode Go runs only `opencode-go/` models
  (#3234, #3335).
- `failover.triggers` decides which non-cap failures fall back to another model at the
  same provider, and a usage cap ends the call. The unread
  `escalateAfterTierExhausted` key is removed (#3228). Codex usage limits are
  classified as `usage_cap` with the reset time (#3227).
- `factory unpark` queues at the back of the lane. `--keep-order` keeps the old order
  (#3554).
- Before merge, a PR whose base is stale is rebased and its checks re-run on current
  main, or the merge is refused (#3619). A base hold waits for green CI on the new main
  SHA, not only a SHA change (#3620).
- `events.ndjson` rotates by size (#1631).

## 0.9.16 - 2026-10-23

Review rework intake, baseline cache expiry, and config snapshots for one-shot runs.
All seven published `@on-par` packages move to 0.9.16 in lockstep. Install or update
with `npm install -g @on-par/factory-cli@latest`.

### Added

- A trusted "changes requested" review on a factory PR queues its issue for review
  rework, once per review id (#3563).
- `factory status` and `factory kpis` show the count of open factory draft PRs (#3553).
- `pr.footer` sets the PR body footer: a non-empty string replaces it, `""` removes it
  (#3602).

### Changed

- Baseline cache entries expire, are re-checked when GitHub CI disagrees, and can be
  cleared (#3540).

### Fixed

- One-shot runs (`ship`, `run-issue`, `run-brief`, `run` lanes) snapshot the source
  checkout's `.factory/config.*` for the whole run, as the daemon does. CHECK now runs
  the declared `checks.build`, `checks.test` and `checks.lint` when `.factory/` is
  untracked and so missing from the worktree. SKIP details name the file and directory
  probed, and `factory doctor` warns when `.factory/` is git-ignored or excluded
  (#3600).

## 0.9.15 - 2026-10-23

Repo-declared check commands and honest SKIPs in CHECK. All seven published `@on-par`
packages move to 0.9.15 in lockstep. Install or update with
`npm install -g @on-par/factory-cli@latest`.

### Added

- Repos can declare their build, test and lint commands under `checks`, and
  `factory init --detect-checks` fills them in (#3594).
- A rejected or revoked credential fails over, holds that provider's breaker open
  until the credentials change or `factory breaker reset`, and emits one
  `provider_auth_rejected` event (#3232).

### Changed

- A compile, tests or lint checker that finds no command reports SKIP, not PASS. The
  summary never says "All checkers passed" when nothing was built or tested (#3566).
- A same-file lane hold parks the issue as `held` (needs a human) instead of
  deferring it (#3576).
- Queue preflight and `factory land` adopt a DIRTY or still-UNKNOWN open PR: land
  merges origin/main into it with a plain push and re-runs CI (#3324).
- The readiness judge returns a strict-JSON verdict on its own `readiness_judge`
  route, cached per issue-body hash (#3467).

## 0.9.14 - 2026-10-22

Provider breakers, worktree keep and release, and a long list of queue, land and CI
rework fixes. All seven published `@on-par` packages move to 0.9.14 in lockstep.
Install or update with `npm install -g @on-par/factory-cli@latest`.

### Added

- `models.providerOrder` lists the subscription providers in failover order per role.
  OpenCode Zen models are refused there and as failover targets (#3334).
- A provider-agnostic error classifier feeds the breaker, with adapters for Claude's
  5-hour and weekly limits and OpenCode Go. A usage cap marks the provider capped
  until its reported reset, or re-probes after 1 hour, and emits one
  `provider_capped` event. The usage watchdog reads Claude's weekly window too
  (#3225, #3229, #3336, #3337).
- `factory worktree keep` and `factory worktree release` for manual work. A worktree
  is released on unpark or re-queue (#3318).
- `sandbox.writablePaths` adds directories the sandbox can write. A .NET worktree can
  write `~/.nuget` and `~/.dotnet` with no config (#3454, #3567).
- An `app_smoke` checker starts the built app on the lane port and runs the repo's
  smoke command (#3253).
- `factory doctor` shows the build, test and lint commands CHECK will run, where each
  came from, and whether each executable is on PATH (#3473). Doctor and run start warn
  about config keys the installed version does not know (#3568).
- `factory status` shows the build route the run will use (#3437).
- `factory daemon status --json` works on Linux and reports load (#3201).
- `build.contextCeiling` per harness (default `{ "codex-cli": 120000 }`) (#3327).
- An opt-in notify command fires on park and drain (#3512). `factory kpis` reports the
  open parked count and the median park-to-human time (#3513).
- `factory cost --json` adds cache token sums (#3212).
- `queue.claim_settle_ms` sets the claim settle delay (#3239).
- A factory command can run on a GitHub-hosted runner through `workflow_dispatch`, with
  a provider input (#3197, #3199).
- A repo with no `scripts/verify.sh` runs `scripts/verify.ps1` through `pwsh` (#3471).

### Changed

- A parked or failed run closes its draft PR with the park reason and keeps the
  branch (#3551).
- CI rework: an attributable non-CodeQL failure syncs main and runs capped BUILD
  rework on the failing job's log before it parks, and CodeQL alerts on the PR merge
  ref reach CI rework (#3537).
- SHIP reads the CI watch deadline from config and reports a timeout with checks still
  running as "CI pending" (#3569). A park comment says why SHIP failed (#3440).
- BUILD installs the lane worktree's JS dependencies with a frozen lockfile install
  first (#3370).
- Queue preflight re-reads an UNKNOWN merge state up to 3 times, then defers. An issue
  that a merged PR already closes parks before PLAN. `- Prerequisite: #N` bullets
  count as prerequisites (#3323, #3333, #3375).
- ADR readiness is a model-judged verdict (`ready`, `ready-with-assumptions`,
  `not-ready`), and PLAN never rewrites the ticket (#3457).
- The design critic skips docs-only and tests-only diffs (#3374).
- `factory migrate` reads YAML configs (#3436), and the auto-merge setting resolves the
  same way in the app and the engine (#3438).
- The legacy `ollama-command-agent` path is retired in favour of the `ollama-agentic`
  harness (#3445).
- README Quick start is short and provider-agnostic, provider setup lives in
  `docs/agents.md`, and the macOS LaunchAgent and keychain setup is an optional recipe
  (#1568). `CONTEXT.md` defines the domain terms (#3446).

### Fixed

- A heartbeat or claim that fails halfway never leaves a claimed issue without a lease
  (#3434). `release()` removes only its own `claimed-by` label, and the stale-claim
  reaper re-reads before it removes (#3240). One claim-liveness verdict is shared by
  the reaper, worktree GC and the lane-file guard (#3442).
- A decomposed issue's children are queued before the lane moves on (#3539).
- `factory land` syncs a conflicting (DIRTY) PR before it watches CI, and a land-time
  park updates the issue's park comment (#3533, #3534). PR lookup by issue checks the
  head repo and reports ambiguous matches (#3439).
- CHECK enforces the coverage thresholds, so a PR under CI's per-package threshold no
  longer passes CHECK and parks as `ci-failed` (#3536).
- Every run logs exactly one terminal event, and a CI re-CHECK parks with the same
  reasons as the first CHECK (#3435). A CI-failed park with a running heartbeat ends
  with the lane label plus `factory:parked` (#3427).
- `factory doctor` fails an empty or comment-only `.factory/config.yaml`, as the other
  commands already did (#3345).
- `factory status` no longer reads "idle" while a GitHub-label-queue lane is mid-run
  (#3344).
- `factory steer <url>` uses the URL's owner and repo (#3421).
- Every worktree removal goes through one GC decision (#3441, #3443).

## 0.9.13 - 2026-10-21

`--draft-pr` stops SHIP at a draft PR, and macOS sandbox lanes enforce the egress
allowlist. All seven published `@on-par` packages move to 0.9.13 in lockstep. Install
or update with `npm install -g @on-par/factory-cli@latest`.

### Added

- `--draft-pr` and `--no-draft-pr` on `factory ship`, `factory run-issue` and
  `factory run-brief`, with a repo default `run.pr.draft`. With draft on, SHIP opens
  the draft PR, waits for CI and runs CI rework as usual, then skips mark-ready and
  auto-merge. The run ends `ready` with the PR left as a draft (#3449).
- macOS sandbox lanes enforce the egress allowlist through the lane proxy (#2215).

### Changed

- scbench (private adapter): the workspace constitution sets `requireTests: true`,
  adds cross-checkpoint stability, spec-exact I/O and a hidden-test leak guard, and
  `compare` shows per-group pass-rate deltas (#1202, #1204, #1207).

### Fixed

- Reconcile and doctor flag lane-labelled issues that carry no state label (#3426).
- A failed `factory:parked` add is surfaced as a `fail` event naming the issue and
  label (#3425).
- `adapter-smoke` fails when the agent shim is missing from PATH (#2681).

## 0.9.12 - 2026-10-21

Claim-label race fixes for factory lanes. All seven published `@on-par` packages move
to 0.9.12 in lockstep. Install or update with
`npm install -g @on-par/factory-cli@latest`.

### Fixed

- A queue heartbeat re-reads the issue's labels before it writes a lease, and skips
  the write when the issue is no longer in progress or claimed by this host. Before, a
  heartbeat after release could put `factory:claim-expires:*` back on a released issue
  (#3422).
- The lane stops the issue's heartbeat timer and awaits any in-flight tick before
  every release, so a tick can't write labels while release removes them (#3423).
- Releasing as parked adds `factory:parked` first (retrying once), then removes the
  in-progress, order, claimed-by and claim-expires labels. Before, a crash between the
  removes and the add left an issue that nothing would queue, park or reap (#3424).

## 0.9.11 - 2026-10-21

Risk policy, steering events, `--no-pr`, one-slice-per-run stack mode, spend caps
inside BUILD, and a stricter CHECK. All seven published `@on-par` packages move to
0.9.11 in lockstep. Install or update with `npm install -g @on-par/factory-cli@latest`.

### Added

- Risk policy: a deterministic risk evaluator, a risk receipt on each PR, risk in
  `factory land` output and `factory doctor`, a `factory risk` command, and enforcement
  at land (labels, held high-risk PRs, a notification). The policy is an optional
  `risk:` section of `.factory/config.yaml` (#3380, #3381, #3385, #3386, #3387, #3418).
- Steering: a steer event schema and append-only store, a `factory steer` command, and
  a `steers_per_merged_pr` report by lane and week (#3400, #3401, #3403, #3404).
- `ship`, `run-issue` and `run-brief` take `--no-pr`. The run does PLAN, BUILD and
  CHECK in a normal factory worktree, then stops. It skips SHIP and writes nothing to
  GitHub: no push, PR, park comment, issue-body enrichment, flaky-test issue, or
  size-gate child issue (the size gate is off). The worktree and branch are kept,
  protected from GC by a keep record (#3357).
- Each run's PLAN and BUILD worker output is kept, redacted and capped, under
  `.factory/state/logs/issue-N/run-<runId>/`, with the last 5 runs per issue retained
  (#3274).
- CLI JSON contract: the read-only and write-action `--json` commands have zod
  definitions and committed JSON Schemas, shipped in the npm package under `schemas/`.
  CI fails a PR that removes, renames or retypes a field without bumping
  `schemaVersion`, and release notes list contract changes. New schemas: `cost`,
  `daemon-status`, `logs-line`, `queue-add`, `queue-list`, `resume`, `runs`,
  `runs-diffstat`, `status`, `stop`, `unpark`, `usage` (#3175, #3176, #3177, #3178,
  #3181, #3182).
- `factory logs --json --since <cursor> --limit N` reads only the tail of
  `events.ndjson` (#3174).
- CHECK runs the plan's evidence entries: each non-app `evidencePlan` command runs
  under the sandbox and allowlist after the other checkers are green, and a FAIL goes
  to rework naming the acceptance criterion. `expect.stdoutContains` must match,
  fail-to-pass entries must fail on base and pass on head, and leftover files or
  processes fail `side_effects` (#3256, #3257, #3258, #3259, #3263, #3264).
- `timeouts.compile_seconds` or `FACTORY_COMPILE_TIMEOUT` sets the compile checker
  timeout, which was a fixed 120 s (#3185).
- A claim-time preflight defers a queued issue whose declared prerequisite has not
  merged, before any PLAN call (#3267).
- `factory land` merges origin/main and auto-resolves the ADR index (#1886).

### Changed

- Cost control: BUILD stops mid-session once spend crosses the per-issue cap and parks
  with actual vs cap. Codex reports running token usage. Terminal events carry the
  plan and build model, provider and effort. Cached input is priced at a per-model
  cached rate. Every phase and harness writes a cost row, and Codex rows add model-call
  count, peak context and per-call cost (#3126, #3280, #3284, #3319, #3320, #3321).
- Codex agentic BUILD and rework sessions get a 120K auto-compact limit and a handoff
  prompt (#3326).
- Codex fails closed to `workspace-write`; full access needs a per-task config opt-in.
  `FACTORY_SANDBOX_RUNTIME=none` keeps Codex's own sandbox (#3233, #3247).
- Codex PLAN can write its spec under the resolved factory state directory, and
  worktree commits can update the primary repo's `.git` metadata. Codex grants GitHub
  egress to PLAN and publishing build tasks, keeps the configured allowlist for other
  agentic build tasks, and runs judges and classifiers without network access (#3249).
- Stack mode builds one slice per run and resumes at the next pending slice. Slice k's
  PR opens on slice k-1's branch and names the stack order. The queue can claim the
  next slice once the top slice PR is approved or merged, and after a lower slice is
  squash-merged the open slice PRs above it are rebased onto main (#3348, #3366,
  #3367, #3368).
- The size gate splits only when the plan's token estimate or changed-file count is
  over budget. The slicer keeps an issue whole when its slices mostly edit the same
  files, and the planner gets the size-gate verdict (#3275, #3350, #3351).
- CHECK runs checker commands with an empty global and system git config, and marks
  the build's untracked files intent-to-add first (#3271, #3272).
- Base health: only code-health checks (`baseHealth.checks`) decide whether the base is
  green. A green GitHub CI result overrides a local compile timeout, and a cached FAIL
  is re-checked once after CI goes green instead of looping (#3186, #3195, #3287,
  #3290, #3288).
- A keep record protects a parked issue's worktree until the issue closes, and a budget
  park writes one (#3316). Requeuing a `ci-failed` issue reuses its draft PR and branch
  (#2253).
- BUILD and rework prompts tell the worker to read the code it will change first, and a
  re-dispatched issue gets a short `## Previous attempt` note (#3372, #3373). A no-diff
  park records the worker's last output and a cause (#3273).
- PLAN parks `config` when the spec write is denied, and parks an invalid plan instead
  of spending a BUILD when the design artifact stays invalid (#3269, #3270).
- `factory harness check` proves an agentic harness commits in a scratch worktree
  (#2876).

### Fixed

- factoryd's LaunchAgent finds nvm's Node, so automatic self-update no longer fails
  with "npm not runnable" (#3122).
- factoryd accepts repos set up with `config.yaml` (#3092). Re-attaching a registered
  repo is a no-op: it does not resume a paused repo or reset `attachedAt` (#3200).
- `factory runs --json` shows status, branch and lane (#3194).
- `factory queue list` skips an issue with a bad `factory:order` label and reports it
  in `orderConflicts`, and a queued release always carries an order label (#3192,
  #3193).
- SHIP waits for a PR with no CI checks reported yet instead of skipping the wait and
  parking a PR that goes green (#3206).
- `factory supervise` no longer clears a manual STOP every cycle (#3209).
- The lane-file guard reaps a file claim left by a crashed run (#1618).
- SHIP skips the leftover-output commit when nothing is staged (#3262).

## 0.9.10 - 2026-10-17

Stops the end-of-run KPI sweep from exhausting the GitHub REST rate limit. All seven
published `@on-par` packages move to 0.9.10 in lockstep. Install or update with
`npm install -g @on-par/factory-cli@latest`.

### Fixed

- The end-of-run KPI snapshot no longer exhausts the GitHub REST rate limit. It used
  to make about 800 calls per run. Now runs that open no PR and merge nothing skip the
  sweep. A sweep reads `GET /rate_limit` first and skips, marking the snapshot partial,
  when less than 20% of the core budget is left. The sweep keeps a cursor and per-PR
  cache in `kpi-sweep-cache.json` in the state dir, sends a conditional (ETag) list
  request and fetches details only for PRs that changed, batched in GraphQL. Merged
  PRs are never fetched again. A steady-state run makes 1 REST call, usually a free
  304 (#3166, #3167, #3168, #3169).
- Queue label setup no longer POSTs `createLabel` for labels that already exist. The
  repo's label list is read once per client, and the 422 `already_exists` handling
  stays as a fallback for races.

## 0.9.9 - 2026-10-17

Queue, claim and ship fixes, and an explicit opt-in for Codex full access. All seven
published `@on-par` packages move to 0.9.9 in lockstep. Install or update with
`npm install -g @on-par/factory-cli@latest`.

### Changed

- Codex `danger-full-access` needs an explicit operator opt-in (#3080).
- `factory ship` on an issue that already has an open factory PR continues on that
  branch or refuses before PLAN (#3099).
- The host build cap applies together with `run.maxConcurrency` (#3049).

### Fixed

- Claims are released on `factory land` and auto-merge, and failed release writes are
  logged (#3067).
- The base health check uses the configured tests timeout instead of always 300 s
  (#3095).
- `factory queue list` and `factory status` report duplicate order positions, and
  duplicates are claimed by issue number. `queue add` rejects empty lane names and
  stops long names merging lanes (#3100, #3101).
- BUILD runs on a declared agentic harness through the commit-only command route, and
  CHECK rework stays on that harness (#3064, #3066).
- Octokit no longer logs a request line for every 4xx response (#1004).
- Test runs no longer leak temp dirs into the macOS `TMPDIR` (#3114).
- README and `docs/agents.md` corrections: Quick start covers Claude Code, triage does
  not always run `claude -p`, and the no-CI wait is about 112 s (#3096, #3097, #3098).

## 0.9.8 - 2026-10-16

The Pi harness, OpenCode hardening, host build slots, and a cleaner `factory doctor`.
All seven published `@on-par` packages move to 0.9.8 in lockstep. Install or update
with `npm install -g @on-par/factory-cli@latest`.

### Added

- Pi harness (experimental): PLAN and CHECK with token usage and cost, failure
  classification from the JSON event stream, effort as `--thinking`, BUILD through
  the commit-only route, and the Pi version and `pi auth check` in `factory doctor`.
  Pin-only DeepSeek models on Pi through OpenRouter (#2900, #2901, #2902, #2903, #2904,
  #2905, #2909, #2910).
- `factory harness check <id>` runs the contract kit on a declared harness (#2875).
- Host build slots cap concurrent BUILD and CHECK phases across runners. Slots left by
  crashed lanes are reclaimed, `factory status` shows slots in use, rescue and steward
  jobs hold a host agent job lease, and new claims wait while the host load average is
  high (#3043, #3044, #3045, #3047, #3048).
- A claude-cli model can use its own approved intermediary endpoint and credentials,
  priced from registry prices. Doctor warns when an intermediary's ZDR review date has
  passed. An experimental pin-only DeepSeek V4.1 Flash runs on Claude Code through
  OpenRouter (#2897, #2906, #2907, #2908).
- `factory init --yes` for non-interactive setup (#2546).
- `factory doctor --probe-inference` probes OpenCode auth live (#2892).
- SHIP pushes and verifies local rework commits on an existing PR, fails closed when
  the branch diverged or the push is rejected, and names the checked commit SHA in the
  evidence pack (#1812, #1813, #1815).
- Stack mode builds a chain of slice branches in one run, enforces `maxSlices` even
  when the gate is bypassed, and stops at a slice that fails CHECK (#3058, #3059,
  #3060, #3061).
- The BUILD prompt summarises the target repo's lint config (oxlint, ESLint, Biome)
  (#3039, #3040, #3041, #3042).

### Changed

- OpenCode: effort is passed as `--model provider/model#effort` on v2 (`--variant` on
  v1), runs pass `--standalone` on v2, only the final assistant message is returned,
  errors are classified by `error.type`, and BUILD fails over to another harness when
  OpenCode is capped or its breaker is open. Doctor flags an unsupported OpenCode
  version, and a failed login is reported with re-auth steps (#2878, #2879, #2881,
  #2883, #2885, #2886, #2887, #2889, #2890, #2891, #2880).
- The OpenCode Go DeepSeek model moves to V4.1 Flash, with a pin-only V4 Pro.
  Training-eligible models stay out of automatic tiers. Direct DeepSeek endpoints, keys
  and providers are refused at config load, and the broken `deepseek-v3` model is
  removed (#2894, #2895, #2898, #2899).
- `factory doctor`: each agent in one row, missing agents shown as optional when
  another is ready, the summary names the ready agents, the macOS keychain row is
  hidden on Linux, model reachability says "not checked" with how to run it, and
  SSH origins get SSH-specific git-auth guidance. claude-cli models with a
  non-Anthropic provider are reported as unsupported (#2723, #2896, #2939, #2940,
  #2996, #2997, #2998, #2999, #3000).
- Triage drops issues linked to an open factory branch PR and lists skipped issues in
  `queue.proposed` (#2981, #2982, #2983).
- `factory status` shows when STOP is set and how to clear it (#2544).
- Messages and model-override log lines name the loaded repo config file (#2497,
  #2570).
- SHIP skips the CI wait sooner when a repo has no CI (#2488).
- A PR-less ship removes a clean worktree and branch, and keeps and explains one that
  holds work (#3008, #3009).
- `self-update --to` names the failing doctor checks in its rollback error and records
  its outcome in `lastResult` (#2932, #2933).
- Factory allowed hosts map into the Codex workspace-write network config (#3079).
- Stale claims are reaped at the file-collision check, at run startup and at queue
  reconcile (#3063, #3065).

### Fixed

- `factory daemon start` no longer leaves factoryd unloaded (launchctl EIO) when it is
  already running (#2922).
- In a two-lane run, one lane's worktree sweep no longer deletes the other lane's fresh
  worktree (#2964).
- The breaker parses absolute "resets at <ISO time>" hints and waits for the real
  reset (#2884).
- An exit-0 OpenCode run with no final `step_finish` is retryable, and an auto-rejected
  permission fails as non-retryable, naming the tool (#2882, #2888).
- Queue: a duplicate `factory:order` in a lane is skipped instead of stalling the
  lane, order selection scans every open in-lane issue, and enqueue or unpark reports
  conflicting issues (#2977, #2987, #2988, #3014, #3015).
- The scaffold template has no live placeholders, so an unedited scaffold passes the
  preflight config check (#2973, #2974, #2975, #2976).
- `factory models` hides the raw "ollama: not found" shell error (#2724).

## 0.9.7 - 2026-10-14

Bring-your-own-agent harnesses, CI-failure rework in SHIP, and blocked-issue parking.
All seven published `@on-par` packages move to 0.9.7 in lockstep. Install or update
with `npm install -g @on-par/factory-cli@latest`.

### Added

- `.factory/config.yaml` can declare harnesses and pin a model to one. Doctor sees
  them, BUILD runs on a pinned agentic harness through a commit-only command route,
  CHECK rework stays on it, and PLAN or repo config can choose `route: command`. A
  non-agentic harness pinned for BUILD is refused at config load (#2869, #2870,
  #2871, #2872, #2873, #2874). `docs/agents.md` is now a "Bring your own agent"
  walkthrough (#2877).
- SHIP handles CI failures: it parks CI-watch failures as `ci-failed` with an evidence
  summary, sends attributable failures through capped BUILD rework and re-watches the
  new head, parks non-attributable ones as `ci-failed` baseline, and parks rework that
  tries to suppress findings (#2814, #2815, #2816, #2817, #2818).
- A `blocked` park reason. The factory files blocker child issues through GitHub issue
  dependencies and unparks the issue when its blockers resolve (#2315, #2316, #2318).

### Changed

- The planner is re-prompted with the validation errors when the design artifact is
  invalid, and the run says what it loses when it stays invalid (#2803, #2804).
- The BUILD prompt tells the worker to run lint and tsc when the repo has them, and
  keeps `verify.sh` primary (#2828, #2829, #2830).
- The park comment on an issue is one comment, updated in place (#2314).
- The TUI runs on Ink 8 (#2810, #2811).

### Fixed

- Lane worktree names no longer repeat `factory` segments (#2763).
- Issue-number arguments reject unsafe integers (#2836).

## 0.9.6 - 2026-10-14

Adds `factory self-update --to`. All seven published `@on-par` packages move to 0.9.6
in lockstep. Install or update with `npm install -g @on-par/factory-cli@latest`.

### Added

- `factory self-update --to <version>` installs an exact stable version next to the
  running Node, runs `factory doctor`, restarts factoryd, and rolls back on failure.
  factoryd runs a preflight before it drains for an update (#2355).

### Fixed

- Object-shaped `edgeInputs` entries in the design artifact are coerced instead of
  rejected (#2802).

## 0.9.5 - 2026-10-14

Config validation before PLAN, size-gate stack mode, agent-neutral runs, and OIDC npm
publishing. All seven published `@on-par` packages move to 0.9.5 in lockstep. Install
or update with `npm install -g @on-par/factory-cli@latest`.

### Added

- Preflight and `factory doctor` check the constitution and config before PLAN:
  unknown checker names, unfilled template tokens, placeholder checkers (with
  file:line and a fix) and schema errors. Both use one rule set (#2585, #2586, #2610,
  #2611, #2612).
- A config failure has its own `config` cause: CHECK classifies it, the issue parks
  with an actionable message, and the event kind, park reason and `factory status`
  show it (#2581, #2582, #2583, #2584, #2587).
- Size-gate stack mode (ADR-0161): an oversized issue can ship as a native GitHub
  stacked PR set, selected by config or a CLI flag. Too-big results route to slicing,
  the slice-plan comment records each slice's branch and PR, and the stack parks at a
  slice that fails CHECK or when review changes a lower slice. It falls back to slice
  mode when the stack API fails (#2619, #2660, #2662, #2663, #2665, #2668, #2670,
  #2671, #2672, #2673, #2674, #2675).
- Egress defaults per ecosystem: npm and yarn registries for Node repos, NuGet hosts
  for .NET repos. Telemetry hosts are classified separately in the egress summary, and
  a config switch blocks them (#2659, #2661, #2664, #2667, #2669).
- `factory doctor` shows an auth check for each installed agent CLI and fails an agent
  whose last run hit `local_auth` with no login since. An expired Claude login with no
  refresh token fails doctor (#2631, #2721, #2733).
- An agent-support issue form, linked from `docs/agents.md` (#2698, #2699).
- `FACTORY_GITHUB=stub` runs `factory ship` against an offline GitHub stub (#2652).
- Every merge to `main` that passes CI publishes an `X.Y.Z-next.N` prerelease to the
  `next` dist-tag (#2762, #2772).

### Changed

- npm publishing uses OIDC trusted publishing with provenance instead of the
  `NPM_TOKEN` classic token, and fails early on npm older than 11.5.1. Setup,
  verification and troubleshooting are in
  [docs/runbooks/npm-trusted-publishing.md](docs/runbooks/npm-trusted-publishing.md)
  (#2627, #2628, #2630).
- Agent-neutral runs: the router skips models whose CLI is missing, the steward model
  comes from the boss tier instead of a Claude pin, PLAN and CHECK rework fall back to
  a runnable route, and Codex-only and OpenCode-only runs complete the full loop. The
  usage watchdog says when it is not available for the agent, and a repo-pinned command
  harness counts as a coding agent (#2629, #2632, #2633, #2634, #2635, #2691).
- The `default-code` constitution runs only its declared checkers (#2455).
- `npm install` warns on Node below 24. The guard message pins the running CLI version
  in the reinstall line and offers nvm only when nvm is present (#2470, #2599, #2600).

### Fixed

- `gh` auth failures print `gh auth login` guidance, a rejected `GH_TOKEN` names the
  repo scope, and non-github.com remotes keep the no-GitHub-remote wording (#2592,
  #2593, #2594).
- `factory resume --from check` keeps the build output after a non-code CHECK failure
  (#2564).
- The baseline cache never stores config or validation errors as base results
  (#2563).
- `factory --help` shows the right proposed-queue path, and doctor does not suggest
  `models --doctor` outside a repo (#2472, #2603).

## 0.9.4 - 2026-10-12

Fixes the pre-PLAN base health check that read a green `main` as red in JS
repos, plus a `factory doctor` overhaul for first-run setup and broader
agent-neutral support. All seven published `@on-par` packages move to 0.9.4 in
lockstep. Install or update with `npm install -g @on-par/factory-cli@latest`.

### Added

- `factory doctor` walks a fresh install through setup: one section per
  harness with install checks, a sign-in check that makes no model call, git
  authentication to origin, and repo checks that print the next command
  (`factory init`, `gh auth login`, git identity). It runs outside a git repo
  and skips repo checks there (#2483, #2484, #2550, #2551, #2554, #2555,
  #2556, #2557).
- `factory --help` and the `factory init` Next hint name `factory doctor` as
  the first step (#2506, #2558).
- Any coding agent CLI satisfies the ship, run and doctor prerequisites, and
  the router only routes to agents that can run on this host (#1269, #2406).
- OpenCode: prompts go via stdin or a file, JSON output is parsed for the final
  message and token usage, failures are classified, and auth is probed as a
  CLI with an optional API key override (#2460, #2461, #2462, #2463).
- `docs/agents.md`: harness matrix, provider sections, config recipes and an
  add-your-own-agent section, linked from both READMEs (#2532, #2533, #2539,
  #2540, #2541).
- `factory models` and `factory doctor` mark repo-defined models and report
  invalid `models.registry` entries (#2442, #2443).

### Changed

- `factory triage` runs through the model router (#1650).
- A pinned build model fails over only on `usage_cap` or `rate_limit`, and the
  ready summary and PR evidence say when a build pin was overridden (#2510,
  #2511).
- A required check that cannot run fails CHECK instead of passing silently
  (#2493).
- A signed-out agent CLI trips a per-run breaker. A Codex 401 is reported as
  `local_auth` with a one-line `codex login` hint (#2494, #2495).

### Fixed

- The base worktree used by pre-PLAN base health and the CHECK baseline
  installs JS dependencies before running checkers. Without them `compile`
  failed with `tsc: command not found`, every issue was released to queued as
  `environment`, and the failure was cached (#2576).
- `factory doctor` checks `.factory/state/STOP`, not `.factory/STOP` (#2453).
- An expired Codex access token with a refresh token counts as signed in, and
  an expired ChatGPT session does not (#2509, #2516).
- `factory ship` and `factory run-issue` refuse a pull request number (#2492).
- `factory triage accept` accepts the queue `factory triage` just wrote
  (#2450).
- `factory init` hides the raw "ollama not found" shell error (#2507).

## 0.9.3 - 2026-10-12

First-run reliability fixes and the start of agent-neutral command harnesses.
All seven published `@on-par` packages move to 0.9.3 in lockstep. Install or
update with `npm install -g @on-par/factory-cli@latest`.

### Added

- Command harnesses: you can declare your own harness ids in config, and the
  factory runs a configured command harness with safe placeholder
  substitution inside the sandbox policy. Failures and usage are classified
  through the contract kit, and the adapter contract is documented (#2428,
  #2429, #2430, #2431, #2432).
- `factory doctor` and `factory models --doctor` probe configured command
  harnesses (#2433).
- Repos can declare models in `models.registry`; they are loaded and pinned,
  and redefining a packaged model id has defined, tested behaviour (#2440,
  #2441).
- A default code constitution and checker list. Runs use the repo's
  `.factory/constitution.md` (#2387).

### Changed

- Claude and Codex models count as reachable only with login evidence.
  Models with no auth evidence are reported as unverified, and `factory init`
  agrees with `factory doctor` (#2417, #2418, #2419).
- `factory models` agrees with `factory models --doctor` on provider
  availability (#2402).
- README first-run accuracy sweep: state paths, worktrees, the constitution
  flow and the new checks (#2389).
- `factory ship` logs a normal PR open as `pr_opened`, not recovered, and the
  remaining naming now says On PAR Dev's Software Factory (#2388).

### Fixed

- Lane worktree runs resolve the constitution from the main checkout and
  ignore constitutions authored in a worktree. An integration test proves an
  edited constitution reaches a lane run (#2411, #2412, #2413).

## 0.9.2 - 2026-10-11

Public-repo cleanup and first-run reliability fixes. All seven published
`@on-par` packages move to 0.9.2 in lockstep. Install or update with
`npm install -g @on-par/factory-cli@latest`.

### Changed

- `factory feedback` files its issue in your own repo: `--repo owner/name`,
  then the new `filing.repo` config key, then the checkout's `origin` remote.
  It no longer falls back to on-par/software-factory; with no repo it stops
  with a clear error. The issue leaves out your host name and local design and
  log paths unless you pass `--include-local-paths` (#2398).
- Upstream factory reports have no built-in target repo either. Without an
  explicit repo they are skipped with reason `no-target-repo` (#2398).
- Public-repo cleanup: removed internal operations notes and research from
  the docs and fixed broken doc links (#2398).
- The CLI refuses to start on Node below 24 with a clear message, before it
  loads `node:sqlite` (#2390).
- `factory doctor` runs outside a repo, checks your git identity, and warns
  when no sandbox runtime is available (#2391).
- Readiness keeps the original issue body when enriching it and adds an
  opt-out (#2395).

### Added

- factoryd checks for updates every 30 minutes, drains, self-updates and
  restarts via launchd, and skips versions that failed (#2375).

### Fixed

- The model router skips Ollama models when Ollama is unreachable, and triage
  logs the model it actually runs (#2394).
- `factory ship` detects a repo with no CI checks early and logs CI wait
  progress (#2396).

## 0.9.1 - 2026-10-11

Docs and metadata refresh for the npm page, plus the factory changes merged
since 0.9.0. All seven published `@on-par` packages move to 0.9.1 in lockstep.
Install or update with `npm install -g @on-par/factory-cli@latest`.

### Changed

- README rewrite for On PAR Dev's Software Factory: npm install Quick Start
  (`npm install -g @on-par/factory-cli`, `factory --version`, `factory doctor`),
  an accurate pitch, prerequisites (Claude Code signed in, `gh auth login`),
  and the safety note moved up under Quick Start. The `@on-par/factory-cli`
  README that npm shows, CONTRIBUTING.md and SECURITY.md match it (#2377,
  #2352, #2374).
- `@on-par/factory-cli` has a new npm description and keywords (#2377).
- Both READMEs open with a short GIF of a factory run (#2379).
- The footer the factory adds to its PR bodies now says "On PAR Dev's
  Software Factory" (#2377).
- KPIs count landed and admin-merged factory PRs as merges (#2373).

### Added

- `factory self-update --check [--json]` compares the running version with
  the npm `latest` dist-tag. It only reports; it installs nothing (#2370).
  Installing updates is still planned (#2355).
- `factory daemon run --update-mode manual|stable|prerelease` (default
  `stable` on npm installs) and `factory status` showing the update mode,
  current and available version and last update result. The mode is recorded
  only; factoryd does not install updates yet (#2367, #2372).
- Base holds: an environment pause persists a hold on the base SHA, claims
  are refused while it is active, `factory status` shows it, and it clears on
  a new SHA or green main CI (#2353, #2357, #2359, #2360).
- A pre-PLAN main-health check, cached per base SHA (#2362).
- State and config can live outside the checkout (`stateRoot` via flag or
  env), so a repo needs no in-repo `.factory/` (#2358).
- Infrastructure CI failures are classified separately from test failures,
  rerun once per PR head SHA, and parked as `ci-infra` (skipped by the
  steward) when they repeat (#2368, #2369, #2371).

### Fixed

- Reclaiming an issue released by an environment pause reuses its frozen
  plan instead of planning again (#2376).

## 0.9.0 - 2026-10-11

First npm release of the seven `@on-par` packages (`adr-kit`, `contracts`,
`repo-context`, `factory-config`, `factory-core`, `factory-tui`,
`factory-cli`). Versioning restarts at 0.9.0; nothing was published before,
and 1.0 follows once the release is proven.

### Changed

- Every workspace is now at version 0.9.0 (was 2.0.0), with `^0.9.0` ranges
  between the `@on-par` packages. `factory --version` prints 0.9.0 (#2244).
- The `Publish` workflow takes its version and npm dist-tag from the tag name:
  `vX.Y.Z-next.N` publishes `X.Y.Z-next.N` to `next`, `vX.Y.Z` publishes
  `X.Y.Z` to `latest`, and any other tag fails. `scripts/set-release-version.sh`
  sets the seven packages to one version with exact internal pins (and fails,
  naming the package, when they are not in lockstep).
  `scripts/publish-workspaces.sh --tag next|latest` refuses the wrong channel
  for the version and skips packages already on the registry, so a
  half-finished publish can be rerun (#2244).

### Security

- Agent CLI child processes (claude, codex, opencode), the commands they
  propose, and checker commands no longer inherit GitHub credentials
  (`GITHUB_TOKEN`, `GH_TOKEN`, `GITHUB_PAT`, `GH_ENTERPRISE_TOKEN`,
  `GITHUB_ENTERPRISE_TOKEN` and other `GITHUB_*`/`GH_*` token, PAT, secret or
  private-key variables). Only the factory's own `gh`/`git` calls receive them.
  Failed-command errors and output have GitHub credentials redacted. If a
  repo's build or test command needed `GITHUB_TOKEN`, it no longer gets it from
  the factory's environment.

### Fixed

- `factory init` no longer exits 2 when no GitHub token is available; it
  prints a warning and initializes `.factory/` anyway, since init never calls
  GitHub (`factory ship`/`run` still need a token). The `Publish` workflow's
  Quickstart smoke step now gets `GH_TOKEN`, like `ci.yml`'s job, so the v0.9.0
  publish no longer stops there. (#2346)
- The `Publish` workflow can no longer go green without publishing. When the
  v1.0 blockers are open, the ref is not a `v*` tag, or `npm publish` fails,
  the job fails. Every run writes `PUBLISHED <name@version ...>` or
  `NOT PUBLISHED: <reason>` to the job summary and sets the step output
  `published=true|false`. A manual run (`workflow_dispatch`, dry run by
  default) packs every package and reports `dry-run, not published` (#2335).

### Removed

- Removed the bundled `camp-somewhere-cli` constitution. This was a breaking
  change for anyone relying on the bundled constitution for that product; seed
  your own repo's constitution instead with `factory constitution --init <product>`.

### Packaging

- Every published `@on-par/*` tarball now carries a README and the MIT
  LICENSE, and ships `dist/` only: no test files, no `src/`, no
  `.tsbuildinfo`, and no `factory-core` test-support kit (#2336).
  `@on-par/factory-config` now bundles its constitution markdown under
  `dist/constitutions/` (the `./constitutions/*` export points there).
  `@on-par/factory-core/testing` stays the documented home for test doubles.
- `npm pack` (and so `npm publish`) fails when a package has no built `dist/`,
  instead of producing a tarball that holds only `package.json`.

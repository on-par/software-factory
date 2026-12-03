---
route: claude
design:
  restatedProblem: >-
    Two code paths work out the Ollama base URL from OLLAMA_BASE_URL. The readiness probe
    (`ollamaEndpoint` in packages/core/src/router/ollama-probe.ts) uses `||`, so an empty string
    falls back to http://127.0.0.1:11434. The Ollama chat harnesses (`OllamaHttpHarness.run` in
    packages/core/src/harness/ollama-http.ts:29, and the same inline expression in
    `OllamaAgenticHarness.run` at packages/core/src/harness/ollama-agentic.ts:109) use `??`, so an
    empty string counts as set. With OLLAMA_BASE_URL="" and a repo-config Ollama opt-in, the probe
    reaches the default endpoint and routes to the Ollama model, but the chat request then goes to
    the hostless URL "/api/chat". Both paths have to resolve the endpoint the same way.
  approach:
    chosen: >-
      Remove the inline `process.env.OLLAMA_BASE_URL ?? ...` expressions from both Ollama harnesses
      and call the existing exported `ollamaEndpoint()` from '../router/ollama-probe.js' instead.
      The probe and the chat path then share one resolver: empty or unset falls back to the
      default, and trailing slashes are stripped. Add regression tests in the harness test file and
      in the router opt-in spec.
    rejected:
      - option: Change only `??` to `||` in ollama-http.ts (and ollama-agentic.ts)
        reason: >-
          This fixes the symptom but leaves three copies of the default URL and the
          trailing-slash rule, which is how the paths drifted apart in the first place. ADR-0164
          prefers making the drift impossible (one resolver) over keeping copies in sync.
      - option: Fix ollama-http.ts only and leave ollama-agentic.ts alone
        reason: >-
          The agentic harness has the same `??` expression and also posts to `${baseUrl}/api/chat`,
          so the same empty-env opt-in would still send hostless requests whenever an
          ollama-agentic model is routed. The acceptance criterion is about chat requests in
          general, and the fix is one line.
      - option: Make ollamaEndpoint treat whitespace-only values as unset too
        reason: Out of scope. The issue asks only that the chat path match the probe's current behavior.
  interfacesTouched:
    - packages/core/src/harness/ollama-http.ts — OllamaHttpHarness.run resolves its base URL with ollamaEndpoint()
    - packages/core/src/harness/ollama-agentic.ts — OllamaAgenticHarness.run resolves its base URL with ollamaEndpoint()
    - packages/core/src/router/ollama-probe.ts — ollamaEndpoint (read only, unchanged)
  targetTypes:
    - name: OllamaHttpHarness
      file: packages/core/src/harness/ollama-http.ts
      kind: changed
    - name: OllamaAgenticHarness
      file: packages/core/src/harness/ollama-agentic.ts
      kind: changed
  signatures:
    - symbol: ollamaEndpoint
      file: packages/core/src/router/ollama-probe.ts
      signature: 'export function ollamaEndpoint(env: NodeJS.ProcessEnv = process.env): string'
    - symbol: OllamaHttpHarness.run
      file: packages/core/src/harness/ollama-http.ts
      signature: 'async run(request: HarnessRequest): Promise<HarnessResult>'
    - symbol: OllamaAgenticHarness.run
      file: packages/core/src/harness/ollama-agentic.ts
      signature: 'async run(request: HarnessRequest): Promise<HarnessResult>'
  callGraph:
    - from: OllamaHttpHarness.run
      to: ollamaEndpoint
      note: process.env goes in; the normalized base URL (default when unset or empty) comes back and is used for `${baseUrl}/api/chat`
    - from: OllamaAgenticHarness.run
      to: ollamaEndpoint
      note: same as above, used for `${baseUrl}/api/chat` in callModel
    - from: probeOllama
      to: ollamaEndpoint
      note: unchanged; the probe's default endpoint argument
  behaviorContract:
    - With OLLAMA_BASE_URL="" the ollama-http and ollama-agentic harnesses POST to http://127.0.0.1:11434/api/chat, not /api/chat.
    - The probe and both chat harnesses resolve OLLAMA_BASE_URL through the single function ollamaEndpoint.
    - Unset OLLAMA_BASE_URL still resolves to http://127.0.0.1:11434, and a non-empty value (trailing slashes stripped) is still used as is.
  verificationPlan:
    - command: npx vitest related --run packages/core/src/harness/ollama-http.ts packages/core/src/harness/ollama-agentic.ts
      passWhen: All related suites pass, including ollama-http.test.ts, ollama-agentic.test.ts, ollama-probe.test.ts and ollama-opt-in.test.ts.
    - command: npx vitest run packages/core/src/router/ollama-opt-in.test.ts packages/core/src/harness/ollama-http.test.ts packages/core/src/harness/ollama-agentic.test.ts packages/core/src/router/ollama-probe.test.ts
      passWhen: Exit 0 and the new empty-env tests pass.
    - command: bash scripts/verify.sh --no-e2e
      passWhen: Full gate green (CHECK runs it before SHIP).
  riskBlastRadius: >-
    Small. Only the Ollama harnesses' base URL changes, and only when OLLAMA_BASE_URL is the empty
    string, which used to produce a broken hostless URL. Unset and non-empty values resolve exactly
    as before because ollamaEndpoint has the same default and the same trailing-slash rule. A new
    import from harness into router/ollama-probe.js could in theory create a module cycle, but
    ollama-probe.ts only has a type import from router/index.js, and harness files already import
    from ../router/breaker.js.
  openQuestions: []
  evidencePlan:
    - kind: fail-to-pass-test
      claim: >-
        Empty OLLAMA_BASE_URL plus a repo-config opt-in sends chat requests to the endpoint the
        probe uses. With OLLAMA_BASE_URL="" and a repo pin of an Ollama model, the router probes
        http://127.0.0.1:11434/api/version and the chat request recorded next goes to
        http://127.0.0.1:11434/api/chat, not "/api/chat". The harness tests also check that both
        harnesses hit the default /api/chat when the env value is empty.
      test: packages/core/src/router/ollama-opt-in.test.ts "sends chat requests to the probed default endpoint when OLLAMA_BASE_URL is empty and the repo config pins an Ollama model" packages/core/src/harness/ollama-http.test.ts "falls back to the default endpoint when OLLAMA_BASE_URL is empty" packages/core/src/harness/ollama-agentic.test.ts "falls back to the default endpoint when OLLAMA_BASE_URL is empty"
    - kind: fail-to-pass-test
      claim: >-
        Behavior is unchanged when OLLAMA_BASE_URL is unset or set to a valid non-empty value. When
        unset, the harness POSTs to http://127.0.0.1:11434/api/chat. When set, the trailing-slash
        override still resolves to http://gpu-box:11434/api/chat, and the probe still uses
        OLLAMA_BASE_URL. These are regression guards that pass both before and after the change, so
        they show "unchanged" rather than fail-to-pass.
      test: packages/core/src/harness/ollama-http.test.ts "uses the default endpoint when OLLAMA_BASE_URL is unset" "strips a trailing slash from OLLAMA_BASE_URL" packages/core/src/router/ollama-opt-in.test.ts "probes the endpoint named by OLLAMA_BASE_URL"
  outline:
    - result: Both Ollama harnesses resolve the base URL through ollamaEndpoint, and an empty OLLAMA_BASE_URL makes them POST to http://127.0.0.1:11434/api/chat.
      files:
        - packages/core/src/harness/ollama-http.ts
        - packages/core/src/harness/ollama-http.test.ts
        - packages/core/src/harness/ollama-agentic.ts
        - packages/core/src/harness/ollama-agentic.test.ts
      automatedChecks:
        - npx vitest run packages/core/src/harness/ollama-http.test.ts packages/core/src/harness/ollama-agentic.test.ts
      manualChecks: []
    - result: The end-to-end opt-in spec shows the probe and the chat request using the same default endpoint when OLLAMA_BASE_URL is empty, and the changelog records the fix.
      files:
        - packages/core/src/router/ollama-opt-in.test.ts
        - CHANGELOG.md
      automatedChecks:
        - npx vitest run packages/core/src/router/ollama-opt-in.test.ts packages/core/src/router/ollama-probe.test.ts
      manualChecks:
        - Run with OLLAMA_BASE_URL= and a repo pin of an Ollama model, and confirm a local Ollama receives the chat call.
  edgeInputs:
    - OLLAMA_BASE_URL unset (undefined)
    - OLLAMA_BASE_URL="" (empty string)
    - OLLAMA_BASE_URL="http://gpu-box:11434/" (non-empty, trailing slash)
    - OLLAMA_BASE_URL="http://gpu-box:11434" (non-empty, no trailing slash)
    - OLLAMA_BASE_URL="   " (whitespace only, which is truthy)
  behaviorDelta:
    - input: OLLAMA_BASE_URL unset
      branch: default fallback
      before: http://127.0.0.1:11434/api/chat
      after: http://127.0.0.1:11434/api/chat
      verdict: same
    - input: OLLAMA_BASE_URL=""
      branch: before, kept the empty value; after, default fallback
      before: '"/api/chat" (hostless; fetch fails), even though the probe reported http://127.0.0.1:11434 reachable'
      after: http://127.0.0.1:11434/api/chat, matching the probe
      verdict: better
    - input: OLLAMA_BASE_URL="http://gpu-box:11434/"
      branch: configured value, trailing slashes stripped
      before: http://gpu-box:11434/api/chat
      after: http://gpu-box:11434/api/chat
      verdict: same
    - input: OLLAMA_BASE_URL="   "
      branch: configured value (truthy for both `??` and `||`)
      before: '"   /api/chat" in the harness; the probe uses the same "   " value'
      after: '"   /api/chat"; unchanged and still consistent with the probe'
      verdict: same
  externalLists: []
---
# Spec: Ollama chat path treats an empty OLLAMA_BASE_URL as set (#4346)

## Goal

Make the Ollama chat harnesses resolve `OLLAMA_BASE_URL` exactly the way the readiness probe
does. An empty value counts as unset and falls back to `http://127.0.0.1:11434`. Today, with
`OLLAMA_BASE_URL=""` and a repo-config Ollama opt-in, the probe reaches the default endpoint and
routes to the Ollama model, but the chat request goes to the hostless `/api/chat` and fails. This
is a follow-up to #4345.

## Files / approach

1. `packages/core/src/harness/ollama-http.ts`
   - Add `import { ollamaEndpoint } from '../router/ollama-probe.js';` and keep the import order
     the formatter and lint expect.
   - Line 29: replace
     `const baseUrl = (process.env.OLLAMA_BASE_URL ?? 'http://127.0.0.1:11434').replace(/\/+$/, '');`
     with `const baseUrl = ollamaEndpoint();`.
2. `packages/core/src/harness/ollama-agentic.ts`
   - Same import, and the same replacement at line 109 (`OllamaAgenticHarness.run`).
3. `packages/core/src/router/ollama-probe.ts` stays unchanged. `ollamaEndpoint(env = process.env)`
   is already exported and does `(env.OLLAMA_BASE_URL || 'http://127.0.0.1:11434').replace(/\/+$/, '')`.
4. `CHANGELOG.md`: under `## Unreleased`, add a `### Fixed` section if none exists. Put it after
   the existing `### Changed` block, following the section order used in released versions. Add
   one line, for example:
   `- router: an empty \`OLLAMA_BASE_URL\` now falls back to the default Ollama endpoint for chat requests too, matching the readiness probe, instead of sending requests to a hostless \`/api/chat\` (#4346)`
   No other user docs describe this edge case, so no other docs change.

Write no comments (ADR-0177).

## Tests

- `packages/core/src/harness/ollama-http.test.ts`, inside `describe('OllamaHttpHarness base URL override')`,
  which already has `afterEach(vi.unstubAllEnvs)`:
  - `it('falls back to the default endpoint when OLLAMA_BASE_URL is empty')`: `vi.stubEnv('OLLAMA_BASE_URL', '')`,
    use `recordingFetch()`, run `makeContractRequest({ model: 'ollama-model', registry })`, and expect
    `rec.calls[0].input` to be `'http://127.0.0.1:11434/api/chat'`. It fails before the fix because
    the input is `'/api/chat'`.
  - `it('uses the default endpoint when OLLAMA_BASE_URL is unset')`: `vi.stubEnv('OLLAMA_BASE_URL', undefined)`
    and expect `'http://127.0.0.1:11434/api/chat'`. This is a regression guard.
- `packages/core/src/harness/ollama-agentic.test.ts`: add
  `it('falls back to the default endpoint when OLLAMA_BASE_URL is empty')`. Copy the setup of the
  existing first-green fixture test (`describe('OllamaAgenticHarness first-green fixture')`), which
  uses the recorded proposal and a recording fetch. Stub the env to `''` with `vi.stubEnv`, add
  `vi` to the vitest import, and add `vi.unstubAllEnvs()` to an `afterEach`. Assert that the first
  fetch URL is `'http://127.0.0.1:11434/api/chat'`.
- `packages/core/src/router/ollama-opt-in.test.ts`: `beforeEach` already stubs `OLLAMA_BASE_URL` to `''`.
  Add, in the same describe:
  `it('sends chat requests to the probed default endpoint when OLLAMA_BASE_URL is empty and the repo config pins an Ollama model')`.
  Build `repo: RepoFactoryConfig = { version: 2, models: { pins: { triage: 'qwen2.5-coder:14b' } } }`
  and call `setup(applyRepoConfig(loadModelsConfig(), repo))`, then `await judge(router)`. Expect
  `urls[0]` to be `'http://127.0.0.1:11434/api/version'`, `urls[1]` to be
  `'http://127.0.0.1:11434/api/chat'`, and `judgeModel(gate)` to be `'qwen2.5-coder:14b'`. Before
  the fix, `urls[1]` is `'/api/chat'`.
- Focused BUILD command (from `.factory/config.yaml`):
  `npx vitest related --run packages/core/src/harness/ollama-http.ts packages/core/src/harness/ollama-agentic.ts packages/core/src/router/ollama-opt-in.test.ts`
- CHECK runs the full gate: `bash scripts/verify.sh --no-e2e`.

## Constitution compliance

- Verify gate: BUILD runs the focused `tests.affected` command, reports the command and its
  result, and notes that the full gate is still pending. CHECK runs `bash scripts/verify.sh --no-e2e`.
- Coverage: no thresholds are lowered. The change removes duplicate logic and adds tests. If the
  ratchet reports a rise, raise the threshold in the same PR.
- No skipped or deleted tests and no inline lint disables.
- No comments are added (ADR-0177), and `comments-baseline.json` is untouched.
- Colocated tests: `ollama-http.test.ts` and `ollama-agentic.test.ts` are updated next to their
  sources. The opt-in spec in `router/` gives the acceptance-level regression test.
- Bug fix with regression test: three new tests fail before the change.
- Architecture: the import stays inside `core` (harness → router, which already exists for
  `breaker.js`) and uses a relative `.js` extension. Package boundaries and model routing are
  untouched, and no model ids are added.
- Domain terms: probe, opt-in and harness are used as in CONTEXT.md.
- Docs/changelog: there is a user-visible fix, so `CHANGELOG.md` gets a `## Unreleased` → `### Fixed`
  line ending in (#4346). No `package.json` version edits, and `docs/config.example.yaml` is untouched.
- Safety: no secrets, and no shell built from inputs.
- No ADR is needed. This is a bug fix inside existing decisions.

## Non-goals

- Changing the default endpoint value, or how `OLLAMA_BASE_URL` is used by other integrations
  (`models/index.ts` diagnose probes, `router/index.ts` `ollamaConfigured`).
- Treating whitespace-only values as unset, or any broader rework of the Ollama config and opt-in flow.
- Empty-value handling for other environment variables.

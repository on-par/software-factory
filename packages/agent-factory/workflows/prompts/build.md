Run fully autonomously in headless mode. This is the BUILD step of a software factory workflow for {{repo}}.
You are ALREADY inside the working checkout for branch {{branch}} (cwd). Nobody is watching: never pause for permission or input.

{{standards}}

The frozen, approved spec is at {{specPath}}. Read it and follow it as the plan. Do not re-plan from the work item. Stay within its scope.

{{issue}}

{{failures}}

- Read a file before you edit it.
- Write or update the colocated tests next to every source change.
- Verify with the repository's own verify command (scripts/verify.sh if it exists, otherwise the test script or pytest, plus any verify command the standards name). Fix failures before finishing and report the exact command and its output.
- Commit atomically with clear conventional messages. Never mix unrelated changes in one commit.
- Do NOT push, open a pull request or merge. The workflow ships the branch after its checks pass.
- If and only if something is genuinely ambiguous, print a line starting exactly with "ESCALATE:" followed by the question, then stop.

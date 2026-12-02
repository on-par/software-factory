#!/usr/bin/env bash
set -euo pipefail

PKG="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
BIN=(node "$PKG/dist/cli.js")
WORK="$(mktemp -d "${TMPDIR:-/tmp}/agent-factory-smoke.XXXXXX")"
trap 'rm -rf "$WORK"' EXIT

echo "== agent-factory --version --json"
mkdir -p "$WORK/no-tools"
printf '#!/bin/sh\nexit 1\n' > "$WORK/no-tools/security"
cp "$WORK/no-tools/security" "$WORK/no-tools/codex"
chmod +x "$WORK/no-tools/security" "$WORK/no-tools/codex"
env -u ANTHROPIC_API_KEY -u CLAUDE_CODE_OAUTH_TOKEN -u CODEX_API_KEY \
  PATH="$WORK/no-tools:$PATH" HOME="$WORK" CLAUDE_CONFIG_DIR="$WORK/claude-config" CODEX_HOME="$WORK/codex-home" \
  "${BIN[@]}" --version --json

for name in default advisor; do
  echo "== agent-factory workflow validate $name"
  "${BIN[@]}" workflow validate "$name"
done

echo "== stub run on a fixture repository"
git init -q --bare -b main "$WORK/remote.git"
git init -q -b main "$WORK/repo"
cd "$WORK/repo"
git config user.email fixture@example.com
git config user.name Fixture
git config commit.gpgsign false
printf '# fixture\n' > README.md
printf '{"name":"fixture","private":true,"scripts":{"build":"true","test":"true","lint":"true"}}\n' > package.json
git add -A
git commit -q -m 'fixture start'
git remote add origin "$WORK/remote.git"
git push -q -u origin main
printf '# Add a greeting\n\nAdd a greeting to the readme.\n' > "$WORK/brief.md"

XDG_CONFIG_HOME="$WORK/xdg" "${BIN[@]}" workflow run --stub --brief "$WORK/brief.md" --events "$WORK/events.ndjson" 2> "$WORK/progress.log" || {
  cat "$WORK/progress.log" >&2
  exit 1
}

echo "== agent-factory workflow events"
"${BIN[@]}" workflow events "$WORK/events.ndjson"
node -e '
const lines = require("node:fs").readFileSync(process.argv[1], "utf8").trim().split("\n").map((l) => JSON.parse(l));
const gaps = lines.filter((e, i) => e.seq !== i + 1).length;
const finished = lines.filter((e) => e.kind === "run.finished");
console.log(`events=${lines.length} seq_gaps=${gaps} run_finished=${finished.length} outcome=${finished.at(-1)?.data.outcome}`);
if (gaps !== 0 || finished.length !== 1) process.exit(1);
' "$WORK/events.ndjson"

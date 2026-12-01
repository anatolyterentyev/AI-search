#!/usr/bin/env bash
# Copy the AI Search app into a target folder, build the UI, run offline tests,
# and verify FlyMy.AI connectivity (or dry-run).
#
#   deploy.sh [--slug ai-search] [--name "AI Search"] [--dir apps/<slug>]
#             [--timezone America/New_York] [--dry-run]
set -euo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
APP="$HERE/../app"
SLUG="ai-search"; NAME="AI Search"; DIR=""; TZ_NAME=""; DRY=""; ACCOUNT=""; SECRETS="__keep__"

while [[ $# -gt 0 ]]; do
  case "$1" in
    --account) ACCOUNT="$2"; shift 2 ;;
    --slug) SLUG="$2"; shift 2 ;;
    --name) NAME="$2"; shift 2 ;;
    --dir) DIR="$2"; shift 2 ;;
    --timezone) TZ_NAME="$2"; shift 2 ;;
    --secrets) SECRETS="$2"; shift 2 ;;
    --dry-run) DRY="1"; shift ;;
    *) echo "unknown arg: $1" >&2; exit 2 ;;
  esac
done

[[ "$SLUG" =~ ^[a-z0-9][a-z0-9-]{1,40}$ ]] || { echo "slug must be lowercase letters, digits and dashes" >&2; exit 2; }
[[ -z "$TZ_NAME" || "$TZ_NAME" =~ ^[A-Za-z_]+(/[A-Za-z0-9_+-]+){0,2}$ ]] || { echo "timezone must be an IANA name, like America/Chicago" >&2; exit 2; }
DIR="${DIR:-apps/$SLUG}"

# Never copy (rsync --delete) into a folder that holds anything but an earlier install of this app: it would delete
# that folder's other files. An install has the app's own files (lib/engines.mjs, build-ui.mjs, server.mjs).
if [[ -d "$DIR" && -n "$(ls -A "$DIR" 2>/dev/null)" ]]; then
  if [[ ! -f "$DIR/lib/engines.mjs" || ! -f "$DIR/build-ui.mjs" || ! -f "$DIR/server.mjs" ]]; then
    echo "$DIR is not empty and is not an AI Search install: pick an empty or new folder with --dir" >&2; exit 2
  fi
fi
case "$(cd "$(dirname "$DIR")" 2>/dev/null && pwd)/$(basename "$DIR")" in "$HOME"|"$HOME/"|"/"|"/."|"$HOME/.") echo "refusing --dir $DIR" >&2; exit 2 ;; esac

mkdir -p "$DIR"
rsync -a --delete --exclude node_modules --exclude .data --exclude .env --exclude ".env.*" --exclude .git "$APP/" "$DIR/"

(cd "$DIR" && npm install --silent --no-audit --no-fund >/dev/null && node build-ui.mjs >/dev/null && AIV_DEPLOY_SCRIPT="$HERE/deploy.sh" npm test >/dev/null)

if [[ -n "$DRY" ]]; then
  echo "dry-run ok: $DIR built and offline tests passed"
  exit 0
fi

echo "AI Search (FlyMy.AI) installed in $DIR"
echo "Start server: cd $DIR && npm start"
echo "Verify FlyMy.AI MCP: cd $DIR && node -e 'import(\"./lib/flymyai.mjs\").then(async m => console.log(await m.flymyai.whoami()))'"

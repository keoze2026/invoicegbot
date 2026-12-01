#!/usr/bin/env bash
#
# Deploy invoicegbot on the VPS: install deps, type-check, build, restart the bot
# under pm2, and check that it stays up.
#
# This script does NOT touch git. The auto-deploy poller
# (scripts/invoicegbot-auto-deploy.sh, installed to /usr/local/bin and run by cron)
# runs `git fetch` + `git reset --hard origin/main` before calling it, and rolls back
# to the previous commit if this script fails.
# For a MANUAL deploy, pull first:  git pull && bash deploy.sh
#
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
APP_NAME=invoice_Gbot

# Node installed through nvm isn't on PATH for cron / non-interactive shells.
if [ -s "$HOME/.nvm/nvm.sh" ]; then
  set +u
  # shellcheck disable=SC1091
  . "$HOME/.nvm/nvm.sh"
  set -u
fi

cd "$ROOT"

echo "==> Installing dependencies..."
# `npm ci` (exact lockfile) is safe here: this project has no platform-specific
# packages. If a future dependency makes it fail on Linux with "Missing ... from
# lock file", switch to `npm install` as the CRM's deploy.sh does.
npm ci --include=dev --no-audit --no-fund

echo "==> Type-checking..."
npm run --silent typecheck      # fails before anything is emitted or restarted

echo "==> Building..."
npm run --silent build

echo "==> Restarting $APP_NAME..."
# delete + start (not restart) so edits to ecosystem.config.js always apply.
# pm2 delete waits for the old process to exit, so two bots never poll Telegram at once.
pm2 delete "$APP_NAME" >/dev/null 2>&1 || true
pm2 start ecosystem.config.js >/dev/null
pm2 save >/dev/null

echo "==> Health check:"
# Healthy = running with the same PID for the whole wait. A crash loop changes the PID.
sleep 5
first="$(pm2 pid "$APP_NAME" 2>/dev/null | tail -n 1)"
sleep 15
second="$(pm2 pid "$APP_NAME" 2>/dev/null | tail -n 1)"
if [[ "$first" =~ ^[0-9]+$ && "$first" != 0 && "$first" == "$second" ]]; then
  echo "running, pid $second"
else
  echo "NOT STAYING UP (pid ${first:-none} -> ${second:-none}). Last log lines:"
  pm2 logs "$APP_NAME" --lines 40 --nostream 2>&1 || true
  exit 1
fi
echo "==> Deploy complete."

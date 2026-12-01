#!/usr/bin/env bash
# Auto-deploy invoicegbot when origin/main advances. Runs every minute from root's
# crontab; silent when already up to date. Nothing connects INTO the VPS: it fetches
# from GitHub over outbound HTTPS (Hostinger drops inbound SSH from GitHub's runners).
#
# Installed OUTSIDE the repo so `git reset` can't overwrite it mid-run:
#   install -m 755 /root/invoicegbot/invoicegbot/scripts/invoicegbot-auto-deploy.sh /usr/local/bin/
# Re-run that line after changing this file; edits here don't apply until you do.
#
# If deploy.sh fails, the previous commit is redeployed, and the failed commit is not
# retried every minute: the next push, or `rm "$STATE"`, triggers a new attempt.
set -uo pipefail
export PATH="${PATH:-}:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin"   # cron's PATH is minimal

REPO="${REPO:-/root/invoicegbot/invoicegbot}"   # the git checkout (holds deploy.sh)
BRANCH=main
LOG="${LOG:-/var/log/invoicegbot-auto-deploy.log}"
LOCK="${LOCK:-/run/invoicegbot-auto-deploy.lock}"
STATE="${STATE:-/var/lib/invoicegbot-auto-deploy.last}"   # last commit attempted

exec 9>"$LOCK"                              # serialize: no overlapping deploys
flock -n 9 || exit 0

cd "$REPO" || { echo "[$(date -Is)] ERROR: repo $REPO missing" >> "$LOG"; exit 1; }
export GIT_TERMINAL_PROMPT=0                 # never hang on a password prompt
git fetch --quiet origin "$BRANCH" || { echo "[$(date -Is)] fetch failed (transient)" >> "$LOG"; exit 0; }

LOCAL=$(git rev-parse HEAD)
REMOTE=$(git rev-parse "origin/$BRANCH")
[ "$LOCAL" = "$REMOTE" ] && exit 0                         # nothing new -> stay quiet
[ "$(cat "$STATE" 2>/dev/null)" = "$REMOTE" ] && exit 0    # already tried and rolled back

echo "$REMOTE" > "$STATE"
{
  echo "[$(date -Is)] deploying ${LOCAL:0:7} -> ${REMOTE:0:7}"
  git reset --hard --quiet "origin/$BRANCH"
  if bash deploy.sh; then
    echo "[$(date -Is)] OK, now at $(git rev-parse --short HEAD)"
  else
    rc=$?
    echo "[$(date -Is)] FAILED (deploy.sh exit $rc) - rolling back to ${LOCAL:0:7}"
    git reset --hard --quiet "$LOCAL"
    if bash deploy.sh; then
      echo "[$(date -Is)] ROLLED BACK, running ${LOCAL:0:7}. ${REMOTE:0:7} won't be retried until the next push"
    else
      echo "[$(date -Is)] ROLLBACK FAILED (exit $?) - the bot may be down. Check: pm2 logs invoice_Gbot"
    fi
  fi
} >> "$LOG" 2>&1 </dev/null

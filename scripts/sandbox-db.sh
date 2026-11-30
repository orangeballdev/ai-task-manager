#!/usr/bin/env bash
# Prepares data/sandbox.db for `npm run dev:sandbox` / `npm run worker:sandbox`.
#
# If a Docker Compose deployment of the task manager is running on this machine,
# its database is copied (read-only) so you can try a change against real data
# without touching the deployment. Otherwise a blank database is created.
#
# Either way this checkout's migrations are applied to the file. A copied database is then
# made safe to run locally: queued tasks are marked killed and recurring
# templates unscheduled (so a local worker can't re-run real tasks),
# OpenTelemetry export is turned off (so dev doesn't report into your backend),
# "Require sign-in" is turned off, and Claude/Codex subscription logins are
# cleared, each connection getting its own folder under data/sandbox-logins/
# (sharing a login would sign the deployment out; sign in again from Settings -> AI).
# API keys are kept, so tasks the sandbox runs really use them.
#
# Re-running replaces the file. SANDBOX_CONTAINER=<name> picks the container
# to copy from; SANDBOX_CONTAINER=none forces a blank database
# (`npm run db:sandbox:blank`).
set -euo pipefail
cd "$(dirname "$0")/.."

OUT=data/sandbox.db
IMAGE=ghcr.io/orangeballdev/ai-task-manager

find_container() {
  if [ -n "${SANDBOX_CONTAINER:-}" ]; then
    [ "$SANDBOX_CONTAINER" = none ] || echo "$SANDBOX_CONTAINER"
    return
  fi
  command -v docker >/dev/null 2>&1 || return 0
  docker ps --filter "label=com.docker.compose.service=app" --format '{{.Names}}\t{{.Image}}' 2>/dev/null \
    | awk -v img="$IMAGE" 'index($2, img) == 1 { print $1; exit }'
}

# Login folders for the sandbox's subscription connections (see below).
LOGINS="$PWD/data/sandbox-logins"

mkdir -p data
rm -f "$OUT" "$OUT-wal" "$OUT-shm" "$OUT-journal"
rm -rf "$LOGINS"

CONTAINER="$(find_container)"
if [ -n "$CONTAINER" ]; then
  echo "Copying the database from container $CONTAINER"
  SNAP=/tmp/sandbox-snapshot.db
  # better-sqlite3's backup gives a consistent copy even while the app writes.
  docker exec "$CONTAINER" node -e "
    const db = new (require('better-sqlite3'))('/data/dev.db', { readonly: true });
    db.backup('$SNAP').then(() => console.log('Snapshot taken'));
  "
  docker cp "$CONTAINER:$SNAP" "$OUT"
  docker exec "$CONTAINER" rm -f "$SNAP"
else
  echo "No Docker deployment found; creating a blank database"
fi

DATABASE_URL="file:./$OUT" npx prisma migrate deploy
npx prisma generate

if [ -n "$CONTAINER" ]; then
  OUT="$OUT" LOGINS="$LOGINS" node - <<'EOF'
    const db = new (require('better-sqlite3'))(process.env.OUT);
    const q = db.prepare("UPDATE Task SET status = 'killed' WHERE status IN ('pending', 'running', 'paused')").run().changes;
    const c = db.prepare('UPDATE Task SET cronExpression = NULL WHERE cronExpression IS NOT NULL').run().changes;
    db.prepare("UPDATE Setting SET value = 'false' WHERE key IN ('otel_enabled', 'auth_required')").run();
    console.log(q + ' queued tasks killed, ' + c + ' recurring templates unscheduled, OTel export and sign-in off');

    // Subscription logins (Claude/Codex) can't be shared: their refresh tokens rotate on use,
    // so a sandbox worker refreshing one would sign the deployment out. Drop the copied logins
    // and give each connection its own folder here — the stored configDir is a path inside the
    // container, which doesn't exist (or isn't writable) on this machine.
    const subs = db.prepare("SELECT id, name FROM AIProvider WHERE type IN ('cli', 'codex-cli')").all();
    const update = db.prepare('UPDATE AIProvider SET configDir = ?, credentialsJson = NULL, authFailureNotifiedAt = NULL WHERE id = ?');
    for (const p of subs) {
      const slug = p.name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'provider';
      update.run(require('path').join(process.env.LOGINS, slug + '-' + p.id.slice(-8)), p.id);
    }
    if (subs.length) {
      console.log(subs.length + ' subscription login(s) cleared: sign in again in Settings -> AI (' + subs.map((p) => p.name).join(', ') + ')');
    }
EOF
fi
echo "Ready: npm run dev:sandbox"

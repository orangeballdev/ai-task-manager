#!/bin/sh
set -e

# The image runs as appuser (see the Dockerfile). Volume ownership is normally fixed
# before this runs (docker-compose.yml's `volume-perms` service, the chart's init
# container). If the container was started as root anyway, fix it here and drop to
# appuser; as appuser, skip the steps that need root.
if [ "$(id -u)" = "0" ]; then
  AS_ROOT=1
else
  AS_ROOT=
fi

if [ -n "$AS_ROOT" ]; then
  # Fix ownership of volume-mounted directories that Docker initializes as root
  mkdir -p /home/appuser/.claude /home/appuser/.claude-task-manager /home/appuser/.codex 2>/dev/null || true
  chown -R appuser:appuser /home/appuser/.claude /home/appuser/.claude-task-manager /home/appuser/.codex 2>/dev/null || true
fi

# Restore .claude.json from backup if the container was rebuilt and the file was lost
CLAUDE_JSON="/home/appuser/.claude.json"
BACKUP_DIR="/home/appuser/.claude/backups"
if [ ! -f "$CLAUDE_JSON" ] && [ -d "$BACKUP_DIR" ]; then
  LATEST_BACKUP=$(ls -t "${BACKUP_DIR}"/.claude.json.backup.* 2>/dev/null | head -1)
  if [ -n "$LATEST_BACKUP" ]; then
    cp "$LATEST_BACKUP" "$CLAUDE_JSON" || true
    if [ -n "$AS_ROOT" ]; then chown appuser:appuser "$CLAUDE_JSON" || true; fi
  fi
fi

# Ensure the database directory exists (derived from DATABASE_URL env var)
if [ -n "$DATABASE_URL" ]; then
  DB_PATH="${DATABASE_URL#file:}"
  DB_DIR="$(dirname "$DB_PATH")"
  mkdir -p "$DB_DIR" 2>/dev/null || true
  if [ -n "$AS_ROOT" ]; then chown -R appuser:appuser "$DB_DIR" 2>/dev/null || true; fi
fi

if [ -n "$AS_ROOT" ]; then
  exec gosu appuser "$@"
fi
exec "$@"

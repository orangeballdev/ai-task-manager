#!/bin/sh
# git for the app's own calls in task workspaces. A repository's hooks and config can run programs,
# so git gets the same limits as the agent (see agent-sandbox.py and src/lib/agent-sandbox.ts).
if [ -z "$CTM_GIT_SANDBOX" ]; then exec git "$@"; fi
policy=$CTM_GIT_SANDBOX
unset CTM_GIT_SANDBOX
exec "$CTM_SANDBOX_PYTHON" -I "$(dirname "$0")/agent-sandbox.py" "$policy" git "$@"

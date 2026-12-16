#!/bin/sh
# Docker HEALTHCHECK for the one image every service runs (see the Dockerfile).
#
# Only the web app listens on a port, so only it gets an HTTP probe: when the Next.js
# server (.next/standalone/server.js) is running in this container, /login must answer
# (the same page the Helm chart's readinessProbe uses; a 3xx counts as up). In the
# worker, integrations and migrate containers there's nothing to probe, and Docker
# already restarts them if their process exits, so they report healthy.
#
# The bracket in the pattern keeps grep from matching its own command line.
if grep -qs '[s]tandalone/server\.js' /proc/[0-9]*/cmdline; then
  exec curl -fsS -o /dev/null --max-time 5 "http://127.0.0.1:${PORT:-3000}/login"
fi
exit 0

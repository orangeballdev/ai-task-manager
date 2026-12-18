# ai-task-manager Helm chart

Runs the app, the background worker and (optionally) the Slack/email
integrations as three containers in **one pod**, in its own namespace. They
share one SQLite database, so they share one `ReadWriteOnce` volume. That is
also why there is exactly one replica. Rollouts use `Recreate` by default; set
`updateStrategy` to `RollingUpdate` for upgrades without downtime when the
volume is node-local (k3s local-path) or ReadWriteMany (see `values.yaml`).

Sized for a small cluster: about 830Mi of memory and 160m of CPU requested in
total, and no CPU limits. The worker's 2Gi memory limit is the budget for the
agents and everything they build or test. Keep **Settings → concurrent tasks**
at 1 unless you raise it.

## Install

The image is private on GHCR. Create a pull secret from a token that has only
`read:packages`:

```bash
kubectl create namespace ai-task-manager
kubectl -n ai-task-manager create secret docker-registry ghcr-pull \
  --docker-server=ghcr.io --docker-username=<github user> --docker-password=<token>

# Optional: secrets as env (Slack, AWS SES, analytics key, ...)
kubectl -n ai-task-manager create secret generic ai-task-manager-env \
  --from-literal=SLACK_BOT_TOKEN=... --from-literal=SLACK_APP_TOKEN=...

helm upgrade --install ai-task-manager charts/ai-task-manager \
  -n ai-task-manager \
  --set image.tag=sha-<short sha> \
  --set 'imagePullSecrets[0].name=ghcr-pull' \
  --set existingSecret=ai-task-manager-env
```

Deploy a `sha-<short sha>` tag, built by `.github/workflows/images.yml` on
each merge to main. GHCR keeps only the three newest versions.

Then `kubectl -n ai-task-manager port-forward svc/ai-task-manager 3000:3000`,
or set `ingress.enabled=true` and `ingress.host`. Sign in as the owner with
password `changeme` and change it right away.

## Notes

- **Ingress body size.** File uploads go up in chunks of up to 8 MB, so the
  chart sets `nginx.ingress.kubernetes.io/proxy-body-size: 16m` (ingress-nginx
  allows 1 MB by default). For another controller, raise its request-size limit
  to at least 10 MB; uploads also fall back to smaller chunks when refused.
- **Data** lives on one PVC (`/data` for the DB and attachments, `/workspaces`
  for task workspaces, `~/.claude` for the CLI login). Workspaces grow with
  the repos you clone, so size `persistence.size` for that. The PVC is kept on
  `helm uninstall`.
- **Private repos over SSH:** each account adds its own SSH keys in the app
  (Settings → Account → SSH keys); tasks clone and push with the keys of the
  account that created them. Keys in the container's `~/.ssh` are never used,
  so there's no secret to mount. A Git token (Settings → Git) works for HTTPS.
- **Git environment variables:** by default the app and worker strip
  git-related variables (`GIT_*`, `SSH_ASKPASS`, git's editor/pager variables)
  before running git commands. If your cluster relies on them (for example
  `GIT_CONFIG_*` or `GIT_SSL_CAINFO` for an internal CA), set
  `--set env.AI_TASK_MANAGER_KEEP_GIT_ENV=1` to keep them. It's config only;
  there is no setting in the UI.
- **No Slack or inbound email?** Set `integrations.enabled=false` to save
  about 128Mi.
- The pod gets no service account token, because agents run arbitrary
  commands in it.
- **Workload plugins:** `plugins` (passed on as `AI_TASK_MANAGER_PLUGINS`)
  lists optional plugins, e.g. `--set plugins=video`. For a fresh install it
  sets which plugins start enabled (ignored once Settings → Plugins has been
  saved once). Listing `video` also applies `worker.mediaResources` (bigger
  CPU/memory than `worker.resources`) to the worker. Every container runs the
  same image: a plugin's extra tools (FFmpeg, speech-to-text, motion graphics
  for video) are downloaded from Settings → Plugins into `/data/tools` on the
  PVC, so they survive upgrades. The worker needs outbound HTTPS to fetch them.

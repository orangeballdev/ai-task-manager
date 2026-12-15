{{- define "atm.fullname" -}}
{{- if contains .Chart.Name .Release.Name -}}
{{- .Release.Name | trunc 63 | trimSuffix "-" -}}
{{- else -}}
{{- printf "%s-%s" .Release.Name .Chart.Name | trunc 63 | trimSuffix "-" -}}
{{- end -}}
{{- end -}}

{{- define "atm.labels" -}}
app.kubernetes.io/name: {{ .Chart.Name }}
app.kubernetes.io/instance: {{ .Release.Name }}
app.kubernetes.io/version: {{ .Values.image.tag | quote }}
app.kubernetes.io/managed-by: {{ .Release.Service }}
helm.sh/chart: {{ printf "%s-%s" .Chart.Name .Chart.Version }}
{{- end -}}

{{- define "atm.selectorLabels" -}}
app.kubernetes.io/name: {{ .Chart.Name }}
app.kubernetes.io/instance: {{ .Release.Name }}
{{- end -}}

{{- define "atm.image" -}}
{{ .Values.image.repository }}:{{ required "image.tag is required, e.g. --set image.tag=sha-77e2cbe" .Values.image.tag }}
{{- end -}}

{{/* "true" when `plugins` lists video: the worker then gets `worker.mediaResources`. */}}
{{- define "atm.mediaWorker" -}}
{{- range (splitList "," (lower (.Values.plugins | default ""))) }}{{ if eq (trim .) "video" }}true{{ end }}{{ end -}}
{{- end -}}

{{- define "atm.envSecretName" -}}
{{- if .Values.existingSecret -}}{{ .Values.existingSecret }}{{- else if .Values.secretEnv -}}{{ include "atm.fullname" . }}-env{{- end -}}
{{- end -}}

{{/* Environment shared by every container. */}}
{{- define "atm.env" -}}
- name: DATABASE_URL
  value: file:/data/dev.db
- name: WORKSPACES_PATH
  value: /workspaces
- name: ATTACHMENTS_PATH
  value: /data/attachments
# Deliverables from workload plugins (e.g. rendered video); same PVC/subPath
# as ATTACHMENTS_PATH above, since the app and the worker both need it.
- name: TASK_FILES_PATH
  value: /data/task-files
# Plugin tools downloaded from Settings -> Plugins (FFmpeg, speech-to-text, …), on the
# PVC so they survive upgrades.
- name: TOOLS_PATH
  value: /data/tools
- name: NODE_ENV
  value: production
- name: HOME
  value: /home/appuser
# Tells Settings -> Plugins this is a container install (tools are downloaded
# from the page, not installed with a package manager).
- name: AI_TASK_MANAGER_DEPLOYMENT
  value: helm
{{- if .Values.plugins }}
# Initial enabled state only — see src/plugins/registry.ts.
- name: AI_TASK_MANAGER_PLUGINS
  value: {{ .Values.plugins | quote }}
{{- end }}
{{- if not .Values.integrations.enabled }}
# Tells the UI the Slack bot can't run here (src/lib/deployment.ts).
- name: INTEGRATIONS_SERVICE_ENABLED
  value: "false"
{{- end }}
{{- range $k, $v := .Values.env }}
- name: {{ $k }}
  value: {{ $v | quote }}
{{- end }}
{{- end -}}

{{- define "atm.envFrom" -}}
{{- with include "atm.envSecretName" . -}}
envFrom:
  - secretRef:
      name: {{ . }}
{{- end }}
{{- end -}}

{{/* data -> /data, workspaces -> /workspaces, claude -> ~/.claude */}}
{{- define "atm.mounts" -}}
- name: data
  mountPath: /data
  subPath: data
- name: data
  mountPath: /workspaces
  subPath: workspaces
- name: data
  mountPath: /home/appuser/.claude
  subPath: claude
- name: data
  mountPath: /home/appuser/.claude-task-manager
  subPath: cli-logins
- name: data
  mountPath: /home/appuser/.codex
  subPath: codex
{{- end -}}

{{/*
Replaces the image's entrypoint (kept for its root fallback, which uses gosu) for the long-running
containers: restores ~/.claude.json from the Claude CLI's backups when the
container's filesystem lost it, as the entrypoint does, then execs the args.
*/}}
{{- define "atm.command" -}}
["sh", "-c", "f=/home/appuser/.claude.json; b=/home/appuser/.claude/backups; if [ ! -f \"$f\" ] && [ -d \"$b\" ]; then l=$(ls -t \"$b\"/.claude.json.backup.* 2>/dev/null | head -1); [ -n \"$l\" ] && cp \"$l\" \"$f\"; fi; exec \"$@\"", "sh"]
{{- end -}}

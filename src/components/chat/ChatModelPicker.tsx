"use client";
// Provider / model / effort pickers in the chat composer. "Automatic" provider is the same
// chain the server uses (smart pick → default → any enabled), and "Default" model is the
// connection's own. The effort levels on offer follow the provider type and model
// (chatEffortLevels()); the server fits whatever it gets again, so this is a convenience.
import { useEffect, useState } from "react";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { EFFORT_LABELS, type TaskEffort } from "@/lib/effort";
import { getModelsForProviderType, type ModelOption } from "@/lib/models";

interface ProviderOption {
  id: string;
  name: string;
  type: string;
  isEnabled: boolean;
}

export interface ChatModelOptions {
  /** Enabled connections. */
  providers: ProviderOption[];
  /** The connection that would answer with the current choice (for "Automatic", the server's pick). */
  effective: { id: string; name: string; type: string } | null;
  models: ModelOption[];
  /** The effective connection's own model, if it's pinned to one. */
  defaultModel: string | null;
}

const AUTO = "__auto__";
const DEFAULT = "__default__";

/** Loads the providers, and the effective connection and its models for `providerChoice` ("" = automatic). */
export function useChatModelOptions(providerChoice: string): ChatModelOptions {
  const [providers, setProviders] = useState<ProviderOption[]>([]);
  const [auto, setAuto] = useState<ChatModelOptions["effective"]>(null);
  const [modelInfo, setModelInfo] = useState<{ forId: string; models: ModelOption[]; defaultModel: string | null } | null>(null);

  useEffect(() => {
    fetch("/api/providers")
      .then((r) => r.json())
      .then((data: ProviderOption[]) => setProviders(Array.isArray(data) ? data.filter((p) => p.isEnabled) : []))
      .catch(() => {});
    fetch("/api/providers/default")
      .then((r) => r.json())
      .then((d: { id: string | null; name: string | null; type: string | null }) => setAuto(d.id && d.type ? { id: d.id, name: d.name ?? "", type: d.type } : null))
      .catch(() => {});
  }, []);

  const chosen = providerChoice ? providers.find((p) => p.id === providerChoice) : undefined;
  const effective = chosen ? { id: chosen.id, name: chosen.name, type: chosen.type } : auto;
  const effectiveId = effective?.id ?? null;

  useEffect(() => {
    if (!effectiveId) return;
    let cancelled = false;
    fetch(`/api/providers/${encodeURIComponent(effectiveId)}/models`)
      .then((r) => r.json())
      .then((d: { models?: ModelOption[]; defaultModel?: string | null }) => {
        if (!cancelled) setModelInfo({ forId: effectiveId, models: d.models ?? [], defaultModel: d.defaultModel ?? null });
      })
      .catch(() => {
        if (!cancelled) setModelInfo({ forId: effectiveId, models: [], defaultModel: null });
      });
    return () => {
      cancelled = true;
    };
  }, [effectiveId]);

  const loaded = modelInfo && modelInfo.forId === effectiveId ? modelInfo : null;
  const models = loaded?.models.length ? loaded.models : getModelsForProviderType(effective?.type ?? "api");
  return { providers, effective, models, defaultModel: loaded?.defaultModel ?? null };
}

interface Props {
  options: ChatModelOptions;
  providerChoice: string;
  onProviderChange: (id: string) => void;
  modelChoice: string;
  onModelChange: (model: string) => void;
  /** Already fitted to `levels` (null when there are none). */
  effort: TaskEffort | null;
  levels: TaskEffort[];
  onEffortChange: (effort: TaskEffort) => void;
  disabled?: boolean;
}

const triggerClass =
  "h-7 w-auto max-w-[11rem] gap-1 border-transparent bg-transparent px-2 text-xs text-muted-foreground hover:bg-muted hover:text-foreground dark:bg-transparent dark:hover:bg-muted";

export function ChatModelPicker({ options, providerChoice, onProviderChange, modelChoice, onModelChange, effort, levels, onEffortChange, disabled }: Props) {
  const { providers, effective, models, defaultModel } = options;
  const modelLabel = (id: string) => models.find((m) => m.id === id)?.label ?? id;
  // A saved model the list doesn't have (custom deployment, older conversation) stays selectable.
  const modelItems = modelChoice && !models.some((m) => m.id === modelChoice) ? [{ id: modelChoice, label: modelChoice }, ...models] : models;

  return (
    <div className="flex min-w-0 items-center gap-0.5" data-testid="chat-model-picker">
      {providers.length > 0 && (
        <Select value={providerChoice || AUTO} onValueChange={(v) => onProviderChange(!v || v === AUTO ? "" : String(v))} disabled={disabled}>
          <SelectTrigger size="sm" aria-label="Provider" title="AI provider" className={triggerClass}>
            <SelectValue>
              {providerChoice ? (providers.find((p) => p.id === providerChoice)?.name ?? "Provider") : effective ? `Auto · ${effective.name}` : "Automatic"}
            </SelectValue>
          </SelectTrigger>
          <SelectContent>
            <SelectItem value={AUTO}>Automatic{effective && !providerChoice ? ` (${effective.name})` : ""}</SelectItem>
            {providers.map((p) => (
              <SelectItem key={p.id} value={p.id}>
                {p.name}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
      )}
      <Select value={modelChoice || DEFAULT} onValueChange={(v) => onModelChange(!v || v === DEFAULT ? "" : String(v))} disabled={disabled}>
        <SelectTrigger size="sm" aria-label="Model" title="Model" className={triggerClass}>
          <SelectValue>{modelChoice ? modelLabel(modelChoice) : defaultModel ? `Default · ${modelLabel(defaultModel)}` : "Default model"}</SelectValue>
        </SelectTrigger>
        <SelectContent>
          <SelectItem value={DEFAULT}>Default{defaultModel ? ` (${modelLabel(defaultModel)})` : ""}</SelectItem>
          {modelItems.map((m) => (
            <SelectItem key={m.id} value={m.id}>
              {m.label}
            </SelectItem>
          ))}
        </SelectContent>
      </Select>
      {effort && levels.length > 0 && (
        <Select value={effort} onValueChange={(v) => v && onEffortChange(v as TaskEffort)} disabled={disabled}>
          <SelectTrigger size="sm" aria-label="Effort" title="Thinking effort" className={triggerClass}>
            <SelectValue>{EFFORT_LABELS[effort]}</SelectValue>
          </SelectTrigger>
          <SelectContent>
            {levels.map((l) => (
              <SelectItem key={l} value={l}>
                {EFFORT_LABELS[l]}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
      )}
    </div>
  );
}

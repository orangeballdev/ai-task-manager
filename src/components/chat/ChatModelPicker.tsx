"use client";
// Provider / model / effort pickers in the chat composer. "Automatic" provider is the same
// chain the server uses (smart pick → default → any enabled), and "Default" model is the
// connection's own. The effort levels on offer follow the provider type and model
// (chatEffortLevels()); the server fits whatever it gets again, so this is a convenience.
import { useEffect, useState } from "react";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { EFFORT_LABELS, type TaskEffort } from "@/lib/effort";
import { DEFAULT_ASSISTANT_MODEL, getModelsForProviderType, type ModelOption } from "@/lib/models";
import { chatEffortLevels, DEFAULT_CHAT_EFFORT, fitChatEffort } from "@/lib/assistant-chat";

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

/** The composer's starting choice ("" = automatic provider / the connection's own model). */
export interface ChatModelInitial {
  providerId?: string | null;
  model?: string | null;
  effort?: TaskEffort | null;
}

/**
 * The pickers' state, shared by the chat reply box (ChatApp) and the Home composer (HomeHero):
 * the raw choices, the options loaded for them, the effort levels on offer and the effort
 * fitted to them (what to send). `pickerProps` wires ChatModelPicker to it; changing the
 * provider resets the model, since another connection's models differ.
 */
export function useChatModelChoice(initial: ChatModelInitial = {}) {
  const [providerChoice, setProviderChoice] = useState(initial.providerId ?? "");
  const [modelChoice, setModelChoice] = useState(initial.model ?? "");
  const [effortChoice, setEffortChoice] = useState<TaskEffort>(initial.effort ?? DEFAULT_CHAT_EFFORT);
  const options = useChatModelOptions(providerChoice);
  const levels = chatEffortLevels(
    options.effective?.type,
    modelChoice || options.defaultModel || (options.effective?.type === "api" ? DEFAULT_ASSISTANT_MODEL : null),
  );
  const effort = fitChatEffort(effortChoice, levels);
  const pickerProps: Omit<Props, "disabled"> = {
    options,
    providerChoice,
    onProviderChange: (id) => {
      setProviderChoice(id);
      setModelChoice(""); // another connection's models differ
    },
    modelChoice,
    onModelChange: setModelChoice,
    effort,
    levels,
    onEffortChange: setEffortChoice,
  };
  return { providerChoice, setProviderChoice, modelChoice, setModelChoice, setEffortChoice, effort, levels, options, pickerProps };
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

/** A trigger's label: `prefix` ("Auto · ", "Default · ") is dropped when the row is narrow; `full` is the whole text. */
export interface PickerLabel {
  prefix: string;
  main: string;
  full: string;
}

const label = (main: string, prefix = ""): PickerLabel => ({ prefix, main, full: prefix + main });

/** What the provider and model triggers show for the current choice. */
export function chatPickerLabels(
  options: ChatModelOptions,
  providerChoice: string,
  modelChoice: string,
): { provider: PickerLabel; model: PickerLabel } {
  const { providers, effective, models, defaultModel } = options;
  const modelLabel = (id: string) => models.find((m) => m.id === id)?.label ?? id;
  const provider = providerChoice
    ? label(providers.find((p) => p.id === providerChoice)?.name ?? "Provider")
    : effective
      ? label(effective.name, "Auto · ")
      : label("Automatic");
  const model = modelChoice ? label(modelLabel(modelChoice)) : defaultModel ? label(modelLabel(defaultModel), "Default · ") : label("Default model");
  return { provider, model };
}

// The triggers shrink (down to just the chevron) and the row wraps before anything is
// clipped; the label itself truncates with an ellipsis, so the chevron always shows.
const triggerClass =
  "h-7 w-auto min-w-0 shrink gap-1 border-transparent bg-transparent px-2 text-xs text-muted-foreground hover:bg-muted hover:text-foreground dark:bg-transparent dark:hover:bg-muted";
const valueClass = "min-w-0 flex-1 overflow-hidden";
// Menus grow to fit their longest name (up to the viewport) and wrap anything longer.
const contentClass = "w-max min-w-(--anchor-width) max-w-[min(24rem,calc(100vw-2rem))]";
const itemTextClass = "min-w-0 shrink whitespace-normal [overflow-wrap:anywhere]";

function TriggerLabel({ value }: { value: PickerLabel }) {
  return (
    <span className="block min-w-0 truncate" data-testid="picker-label">
      {value.prefix && <span className="hidden @[22rem]:inline">{value.prefix}</span>}
      {value.main}
    </span>
  );
}

export function ChatModelPicker({ options, providerChoice, onProviderChange, modelChoice, onModelChange, effort, levels, onEffortChange, disabled }: Props) {
  const { providers, effective, models, defaultModel } = options;
  const modelLabel = (id: string) => models.find((m) => m.id === id)?.label ?? id;
  // A saved model the list doesn't have (custom deployment, older conversation) stays selectable.
  const modelItems = modelChoice && !models.some((m) => m.id === modelChoice) ? [{ id: modelChoice, label: modelChoice }, ...models] : models;
  const labels = chatPickerLabels(options, providerChoice, modelChoice);

  return (
    <div className="@container flex w-full min-w-0 flex-wrap items-center gap-0.5" data-testid="chat-model-picker">
      {providers.length > 0 && (
        <Select value={providerChoice || AUTO} onValueChange={(v) => onProviderChange(!v || v === AUTO ? "" : String(v))} disabled={disabled}>
          <SelectTrigger
            size="sm"
            aria-label={`Provider: ${labels.provider.full}`}
            title={`AI provider: ${labels.provider.full}`}
            className={`${triggerClass} max-w-[min(100%,14rem)]`}
          >
            <SelectValue className={valueClass}>
              <TriggerLabel value={labels.provider} />
            </SelectValue>
          </SelectTrigger>
          <SelectContent className={contentClass}>
            <SelectItem value={AUTO} textClassName={itemTextClass}>
              Automatic{effective && !providerChoice ? ` (${effective.name})` : ""}
            </SelectItem>
            {providers.map((p) => (
              <SelectItem key={p.id} value={p.id} textClassName={itemTextClass}>
                {p.name}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
      )}
      <Select value={modelChoice || DEFAULT} onValueChange={(v) => onModelChange(!v || v === DEFAULT ? "" : String(v))} disabled={disabled}>
        <SelectTrigger
          size="sm"
          aria-label={`Model: ${labels.model.full}`}
          title={`Model: ${labels.model.full}`}
          className={`${triggerClass} max-w-[min(100%,16rem)]`}
        >
          <SelectValue className={valueClass}>
            <TriggerLabel value={labels.model} />
          </SelectValue>
        </SelectTrigger>
        <SelectContent className={contentClass}>
          <SelectItem value={DEFAULT} textClassName={itemTextClass}>
            Default{defaultModel ? ` (${modelLabel(defaultModel)})` : ""}
          </SelectItem>
          {modelItems.map((m) => (
            <SelectItem key={m.id} value={m.id} textClassName={itemTextClass}>
              {m.label}
            </SelectItem>
          ))}
        </SelectContent>
      </Select>
      {effort && levels.length > 0 && (
        <Select value={effort} onValueChange={(v) => v && onEffortChange(v as TaskEffort)} disabled={disabled}>
          <SelectTrigger
            size="sm"
            aria-label={`Effort: ${EFFORT_LABELS[effort]}`}
            title={`Thinking effort: ${EFFORT_LABELS[effort]}`}
            className={`${triggerClass} max-w-full`}
          >
            <SelectValue className={valueClass}>
              <TriggerLabel value={label(EFFORT_LABELS[effort])} />
            </SelectValue>
          </SelectTrigger>
          <SelectContent className={contentClass}>
            {levels.map((l) => (
              <SelectItem key={l} value={l} textClassName={itemTextClass}>
                {EFFORT_LABELS[l]}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
      )}
    </div>
  );
}

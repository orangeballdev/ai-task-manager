"use client";

import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { MODEL_TIERS, MODEL_TIER_HINTS, MODEL_TIER_LABELS, type StageModelTier } from "@/lib/model-tiers";
import type { ModelOption } from "@/lib/models";

/**
 * Which of this connection's models a team stage's model tier (fast / balanced / strong) runs
 * on. Teams store only the tier, so the same team works on any provider; this is where it
 * becomes a model id. Prefilled with the suggestion for the provider type (stock connections
 * only); saved with the rest of the provider form.
 */
export function ProviderTierModels({
  value,
  onChange,
  models,
  idPrefix = "prov-tier",
}: {
  value: Record<StageModelTier, string>;
  onChange: (value: Record<StageModelTier, string>) => void;
  /** The provider's known models, offered as suggestions (any id can be typed). */
  models: ModelOption[];
  idPrefix?: string;
}) {
  const listId = `${idPrefix}-models`;
  return (
    <div className="flex flex-col gap-2">
      <Label>Team stage model tiers <span className="text-muted-foreground font-normal">(optional)</span></Label>
      <p className="text-xs text-muted-foreground">
        Team stages can ask for a Fast, Balanced or Strong model instead of naming one, so a team works on any provider.
        This picks the model each tier runs on with this connection. Leave a tier empty and its stages use the
        connection&apos;s default model. A model pinned on a task always wins.
      </p>
      <datalist id={listId}>
        {models.map((m) => <option key={m.id} value={m.id}>{m.label}</option>)}
      </datalist>
      <div className="grid grid-cols-1 sm:grid-cols-3 gap-2">
        {MODEL_TIERS.map((tier) => (
          <div key={tier} className="flex flex-col gap-1">
            <Label htmlFor={`${idPrefix}-${tier}`} className="text-xs font-normal" title={MODEL_TIER_HINTS[tier]}>
              {MODEL_TIER_LABELS[tier]}
            </Label>
            <Input
              id={`${idPrefix}-${tier}`}
              list={listId}
              value={value[tier]}
              onChange={(e) => onChange({ ...value, [tier]: e.target.value })}
              placeholder="Default model"
              className="font-mono text-xs"
            />
          </div>
        ))}
      </div>
    </div>
  );
}

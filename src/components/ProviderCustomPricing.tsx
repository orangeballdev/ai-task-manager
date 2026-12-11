"use client";

import { Plus, Trash2 } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import type { CustomPriceRow } from "@/lib/custom-pricing";
import { findPricing } from "@/lib/token-cost";

const EMPTY_ROW: CustomPriceRow = { model: "", input: "", output: "", cacheRead: "", cacheWrite: "" };

/**
 * Per-model custom prices for a provider (USD per million tokens). They beat the built-in
 * price table wherever this provider's usage is costed; models without a row keep the
 * built-in price. Saved with the rest of the provider form.
 */
export function ProviderCustomPricing({
  rows,
  onChange,
  suggestedModel,
}: {
  rows: CustomPriceRow[];
  onChange: (rows: CustomPriceRow[]) => void;
  /** Prefilled into a new row's model ID when no row has it yet (the provider's default model). */
  suggestedModel?: string;
}) {
  function update(i: number, patch: Partial<CustomPriceRow>) {
    onChange(rows.map((r, j) => (j === i ? { ...r, ...patch } : r)));
  }
  function add() {
    const model = suggestedModel?.trim() && !rows.some((r) => r.model.trim() === suggestedModel.trim()) ? suggestedModel.trim() : "";
    onChange([...rows, { ...EMPTY_ROW, model }]);
  }
  function remove(i: number) {
    onChange(rows.filter((_, j) => j !== i));
  }

  return (
    <div className="flex flex-col gap-2">
      <Label>Custom pricing <span className="text-muted-foreground font-normal">(optional)</span></Label>
      <p className="text-xs text-muted-foreground">
        Set your own price for a model on this provider, in USD per million tokens. It replaces the built-in price in every cost figure for this provider&apos;s usage (tasks, team stages, the API proxy). Models without a custom price keep the built-in one. Cache prices default to the input price.
      </p>
      {rows.length > 0 && (
        <div className="flex flex-col gap-2">
          {rows.map((row, i) => {
            const builtIn = row.model.trim() ? findPricing(row.model) : null;
            return (
              <div key={i} className="flex flex-col gap-1.5 rounded-md border border-border p-2">
                <div className="flex gap-2 items-center">
                  <Input
                    aria-label="Model ID"
                    value={row.model}
                    onChange={(e) => update(i, { model: e.target.value })}
                    placeholder="Model ID, e.g. llama-3.3-70b"
                    className="font-mono"
                  />
                  <Button type="button" variant="ghost" size="sm" onClick={() => remove(i)} aria-label={`Remove custom price for ${row.model || "this model"}`}>
                    <Trash2 className="size-4 text-destructive" />
                  </Button>
                </div>
                <div className="grid grid-cols-2 sm:grid-cols-4 gap-2">
                  {([
                    ["input", "Input"],
                    ["output", "Output"],
                    ["cacheRead", "Cache read"],
                    ["cacheWrite", "Cache write"],
                  ] as const).map(([field, label]) => (
                    <div key={field} className="flex flex-col gap-1">
                      <span className="text-xs text-muted-foreground">{label} $/MTok</span>
                      <Input
                        aria-label={`${label} price per million tokens`}
                        inputMode="decimal"
                        value={row[field]}
                        onChange={(e) => update(i, { [field]: e.target.value } as Partial<CustomPriceRow>)}
                        placeholder={field === "input" || field === "output" ? "required" : "= input"}
                      />
                    </div>
                  ))}
                </div>
                {builtIn && (
                  <p className="text-xs text-muted-foreground">
                    Built-in price: ${builtIn.input} input / ${builtIn.output} output per MTok, replaced by this row.
                  </p>
                )}
              </div>
            );
          })}
        </div>
      )}
      <div>
        <Button type="button" variant="outline" size="sm" onClick={add}>
          <Plus className="size-4" /> Add custom price
        </Button>
      </div>
    </div>
  );
}

"use client";

/**
 * Generic renderer for a workload plugin's `fields` (WorkloadField[], see
 * src/plugins/types.ts), storing values in the task's `workloadOptions`.
 *
 * Each plugin's src/plugins/<id>/form.tsx wraps this with its own heading and
 * copy rather than duplicating field widgets — adding a new field type to a
 * manifest doesn't require touching every plugin's form.
 */
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import type { WorkloadField, WorkloadOptions } from "@/plugins/types";

export interface WorkloadFieldsSectionProps {
  fields: WorkloadField[];
  values: WorkloadOptions;
  onChange: (values: WorkloadOptions) => void;
}

function setValue(values: WorkloadOptions, key: string, value: WorkloadOptions[string]): WorkloadOptions {
  return { ...values, [key]: value };
}

export function WorkloadFieldsSection({ fields, values, onChange }: WorkloadFieldsSectionProps) {
  if (fields.length === 0) return null;
  return (
    <div className="flex flex-col gap-4">
      {fields.map((field) => {
        const id = `workload-field-${field.key}`;
        switch (field.type) {
          case "select": {
            const current = typeof values[field.key] === "string" ? (values[field.key] as string) : (field.default ?? "");
            return (
              <div key={field.key}>
                <Label htmlFor={id}>{field.label}</Label>
                <select
                  id={id}
                  value={current}
                  onChange={(e) => onChange(setValue(values, field.key, e.target.value))}
                  className="mt-1 w-full rounded-md border border-input bg-background px-3 py-2 text-sm"
                >
                  {field.options.map((o) => (
                    <option key={o.value} value={o.value}>{o.label}</option>
                  ))}
                </select>
                {field.help && <p className="text-xs text-muted-foreground mt-1">{field.help}</p>}
              </div>
            );
          }
          case "multiselect": {
            const current = Array.isArray(values[field.key]) ? (values[field.key] as string[]) : (field.default ?? []);
            return (
              <div key={field.key}>
                <Label>
                  {field.label}
                  {field.required && <span className="text-muted-foreground font-normal"> (pick at least one)</span>}
                </Label>
                <div className="mt-1.5 flex flex-wrap gap-2">
                  {field.options.map((o) => {
                    const checked = current.includes(o.value);
                    return (
                      <label
                        key={o.value}
                        className={`flex items-center gap-1.5 cursor-pointer rounded-full border px-3 py-1 text-xs transition-colors ${
                          checked ? "border-primary bg-primary/10 text-foreground" : "border-border text-muted-foreground hover:bg-muted/40"
                        }`}
                      >
                        <input
                          type="checkbox"
                          className="hidden"
                          checked={checked}
                          onChange={(e) => {
                            const next = e.target.checked
                              ? [...current, o.value]
                              : current.filter((v) => v !== o.value);
                            onChange(setValue(values, field.key, next));
                          }}
                        />
                        {o.label}
                      </label>
                    );
                  })}
                </div>
                {field.help && <p className="text-xs text-muted-foreground mt-1">{field.help}</p>}
              </div>
            );
          }
          case "number": {
            const current = typeof values[field.key] === "number" ? (values[field.key] as number) : (field.default ?? field.min);
            return (
              <div key={field.key}>
                <Label htmlFor={id}>{field.label}</Label>
                <Input
                  id={id}
                  type="number"
                  min={field.min}
                  max={field.max}
                  step={1}
                  value={current}
                  onChange={(e) => {
                    const n = Number(e.target.value);
                    onChange(setValue(values, field.key, Number.isFinite(n) ? n : field.min));
                  }}
                  className="mt-1 w-28"
                />
                {field.help && <p className="text-xs text-muted-foreground mt-1">{field.help}</p>}
              </div>
            );
          }
          case "text": {
            const current = typeof values[field.key] === "string" ? (values[field.key] as string) : "";
            return (
              <div key={field.key}>
                <Label htmlFor={id}>{field.label}</Label>
                <Input
                  id={id}
                  value={current}
                  maxLength={field.maxLength}
                  placeholder={field.placeholder}
                  onChange={(e) => onChange(setValue(values, field.key, e.target.value))}
                  className="mt-1"
                />
                {field.help && <p className="text-xs text-muted-foreground mt-1">{field.help}</p>}
              </div>
            );
          }
          case "textarea": {
            const current = typeof values[field.key] === "string" ? (values[field.key] as string) : "";
            return (
              <div key={field.key}>
                <Label htmlFor={id}>{field.label}</Label>
                <Textarea
                  id={id}
                  value={current}
                  maxLength={field.maxLength}
                  placeholder={field.placeholder}
                  onChange={(e) => onChange(setValue(values, field.key, e.target.value))}
                  rows={4}
                  className="mt-1"
                />
                {field.help && <p className="text-xs text-muted-foreground mt-1">{field.help}</p>}
              </div>
            );
          }
          default:
            return null;
        }
      })}
    </div>
  );
}

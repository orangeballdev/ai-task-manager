"use client";
import Link from "next/link";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import type { StorageOutputMode, StorageOutputSpec } from "@/lib/storage";

export interface StorageOutputConnection {
  id: string;
  name: string;
  writable: boolean;
}

interface StorageOutputPickerProps {
  connections: StorageOutputConnection[];
  value: StorageOutputSpec;
  onChange: (v: StorageOutputSpec) => void;
}

// "both" is still accepted by the API but isn't offered here; a task already using it shows as Remote.
const MODES: { value: StorageOutputMode; label: string; description: string }[] = [
  { value: "local", label: "Local", description: "Outputs are saved in the task's Files section, as usual." },
  { value: "remote", label: "Remote", description: "Outputs are uploaded to a bucket; only small sidecar files are also kept locally." },
];

export function StorageOutputPicker({ connections, value, onChange }: StorageOutputPickerProps) {
  const writable = connections.filter((c) => c.writable);

  function setMode(mode: StorageOutputMode) {
    if (mode === "local") {
      onChange({ mode: "local" });
    } else {
      onChange({ mode, connectionId: value.connectionId ?? writable[0]?.id, prefix: value.prefix ?? "" });
    }
  }

  return (
    <div className="flex flex-col gap-3">
      <div className="flex flex-col gap-2">
        {MODES.map((m) => (
          <label key={m.value} className="flex items-start gap-2 text-sm cursor-pointer">
            <input
              type="radio"
              name="storage-output-mode"
              className="mt-0.5"
              checked={value.mode === m.value || (m.value === "remote" && value.mode === "both")}
              onChange={() => setMode(m.value)}
            />
            <span className="flex flex-col">
              <span className="font-medium">{m.label}</span>
              <span className="text-xs text-muted-foreground">{m.description}</span>
            </span>
          </label>
        ))}
      </div>

      {value.mode !== "local" && writable.length === 0 && (
        <p className="ml-1.5 border-l border-border pl-4 text-xs text-destructive">
          No writable storage connections configured.{" "}
          <Link href="/settings/storage" target="_blank" className="underline underline-offset-2 hover:no-underline">
            Add one in Settings → Storage
          </Link>
          .
        </p>
      )}

      {value.mode !== "local" && writable.length > 0 && (
        <div className="flex flex-col gap-3 border-l border-border ml-1.5 pl-4">
          <div className="flex flex-col gap-2">
            <Label>Storage connection</Label>
            <Select
                value={value.connectionId ?? ""}
                onValueChange={(v) => { if (v) onChange({ ...value, connectionId: v }); }}
              >
                <SelectTrigger><SelectValue>{writable.find((c) => c.id === value.connectionId)?.name ?? "Select a connection"}</SelectValue></SelectTrigger>
                <SelectContent>
                  {writable.map((c) => (
                    <SelectItem key={c.id} value={c.id}>{c.name}</SelectItem>
                  ))}
                </SelectContent>
              </Select>
          </div>

          <div className="flex flex-col gap-2">
            <Label htmlFor="storage-output-prefix">Prefix (optional)</Label>
            <Input
              id="storage-output-prefix"
              value={value.prefix ?? ""}
              onChange={(e) => onChange({ ...value, prefix: e.target.value })}
              placeholder="{date}/{slug}-{taskId}"
              className="font-mono text-xs"
            />
            <p className="text-xs text-muted-foreground">
              Supports <code>{"{taskId}"}</code>, <code>{"{date}"}</code>, <code>{"{slug}"}</code> and <code>{"{version}"}</code>.
              Leave blank to use the connection&apos;s default prefix plus <code>{"{date}/{slug}-{taskId}"}</code>. Each version
              of the output goes in its own <code>v1/</code>, <code>v2/</code> folder under it, unless the prefix places{" "}
              <code>{"{version}"}</code> itself.
            </p>
          </div>
        </div>
      )}
    </div>
  );
}

"use client";

// A skill's attached files: the read-only list on its card and the field in the skill dialog.
// Rules and limits are in src/lib/skill-files.ts (also enforced by the API).
import { useEffect, useRef, useState } from "react";
import { FileText, Paperclip, X } from "lucide-react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Label } from "@/components/ui/label";
import { checkSkillFileFits, isImagePath, normalizeSkillFilePath, skillFileUrl, type PublicSkillFile } from "@/lib/skill-files";
import { formatBytes } from "@/lib/storage";

/** A file picked in the dialog, uploaded when the skill is saved. */
export interface PendingSkillFile {
  path: string;
  file: File;
}

function Thumb({ path, src }: { path: string; src: string | null }) {
  if (src && isImagePath(path)) {
    // eslint-disable-next-line @next/next/no-img-element -- served by our own API or a blob: URL
    return <img src={src} alt="" loading="lazy" className="size-8 rounded object-cover bg-muted shrink-0" />;
  }
  return (
    <span className="size-8 rounded bg-muted flex items-center justify-center shrink-0">
      <FileText className="size-4 text-muted-foreground" />
    </span>
  );
}

export function SkillFileList({ skillId, files, onRemove, disabled }: {
  skillId: string;
  files: PublicSkillFile[];
  onRemove?: (file: PublicSkillFile) => void;
  disabled?: boolean;
}) {
  return (
    <ul className="flex flex-col gap-1.5" aria-label="Attached files">
      {files.map((f) => (
        <li key={f.id} className="flex items-center gap-2 text-sm min-w-0">
          <Thumb path={f.path} src={skillFileUrl(skillId, f.id)} />
          <a href={skillFileUrl(skillId, f.id)} target="_blank" rel="noreferrer" className="underline underline-offset-2 break-all min-w-0">{f.path}</a>
          <span className="text-xs text-muted-foreground shrink-0">{formatBytes(f.size)}</span>
          {onRemove && (
            <Button type="button" size="icon-sm" variant="ghost" className="ml-auto shrink-0" disabled={disabled} onClick={() => onRemove(f)} aria-label={`Remove ${f.path}`}>
              <X className="size-3.5" />
            </Button>
          )}
        </li>
      ))}
    </ul>
  );
}

function PendingRow({ item, disabled, onRemove }: { item: PendingSkillFile; disabled: boolean; onRemove: () => void }) {
  const [src, setSrc] = useState<string | null>(null);
  useEffect(() => {
    if (!isImagePath(item.path)) return;
    const url = URL.createObjectURL(item.file);
    // eslint-disable-next-line react-hooks/set-state-in-effect -- the object URL must be made and revoked by the same effect
    setSrc(url);
    return () => URL.revokeObjectURL(url);
  }, [item]);
  return (
    <li className="flex items-center gap-2 text-sm min-w-0">
      <Thumb path={item.path} src={src} />
      <span className="break-all min-w-0">{item.path}</span>
      <span className="text-xs text-muted-foreground shrink-0">{formatBytes(item.file.size)} · added on save</span>
      <Button type="button" size="icon-sm" variant="ghost" className="ml-auto shrink-0" disabled={disabled} onClick={onRemove} aria-label={`Remove ${item.path}`}>
        <X className="size-3.5" />
      </Button>
    </li>
  );
}

export function SkillAttachmentsField({ skillId, files, pending, disabled, onAdd, onRemovePending, onRemoveFile }: {
  /** Null until a new skill is saved. */
  skillId: string | null;
  files: PublicSkillFile[];
  pending: PendingSkillFile[];
  disabled: boolean;
  onAdd: (files: PendingSkillFile[]) => void;
  onRemovePending: (file: PendingSkillFile) => void;
  onRemoveFile: (file: PublicSkillFile) => void;
}) {
  const inputRef = useRef<HTMLInputElement>(null);
  const [dragging, setDragging] = useState(false);

  function pick(list: FileList | null) {
    const added: PendingSkillFile[] = [];
    const current = new Map([...files, ...pending.map((p) => ({ path: p.path, size: p.file.size }))].map((f) => [f.path, f]));
    for (const file of Array.from(list ?? [])) {
      const path = normalizeSkillFilePath(file.name);
      const problem = path.ok ? checkSkillFileFits([...current.values()], path.value, file.size) : path.error;
      if (problem || !path.ok) {
        toast.error(problem);
        continue;
      }
      current.set(path.value, { path: path.value, size: file.size });
      added.push({ path: path.value, file });
    }
    if (added.length) onAdd(added);
  }

  // A picked file with the same name replaces the attached one, so only the new one is listed.
  const kept = files.filter((f) => !pending.some((p) => p.path === f.path));
  return (
    <div
      className={`flex flex-col gap-2 rounded-md border border-dashed p-3 ${dragging ? "border-primary bg-primary/5" : "border-border"}`}
      onDragOver={(e) => { e.preventDefault(); if (!disabled) setDragging(true); }}
      onDragLeave={() => setDragging(false)}
      onDrop={(e) => { e.preventDefault(); setDragging(false); if (!disabled) pick(e.dataTransfer.files); }}
    >
      <div className="flex items-center justify-between gap-2">
        <div>
          <Label htmlFor="skill-files">Attached files</Label>
          <p className="text-xs text-muted-foreground mt-1">
            Pictures, templates, scripts or any other file the agent should have. Drop them here, and mention them by name in the instructions.
          </p>
        </div>
        <Button type="button" size="sm" variant="outline" className="shrink-0" disabled={disabled} onClick={() => inputRef.current?.click()}>
          <Paperclip className="size-3.5 mr-1" />Add files
        </Button>
        <input
          id="skill-files"
          ref={inputRef}
          type="file"
          multiple
          className="hidden"
          onChange={(e) => { pick(e.target.files); e.target.value = ""; }}
        />
      </div>
      {skillId && kept.length > 0 && <SkillFileList skillId={skillId} files={kept} onRemove={onRemoveFile} disabled={disabled} />}
      {pending.length > 0 && (
        <ul className="flex flex-col gap-1.5" aria-label="Files to attach">
          {pending.map((p) => <PendingRow key={p.path} item={p} disabled={disabled} onRemove={() => onRemovePending(p)} />)}
        </ul>
      )}
    </div>
  );
}

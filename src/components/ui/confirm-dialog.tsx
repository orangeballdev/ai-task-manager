"use client";

// A drop-in replacement for window.confirm() that renders a themed modal
// instead of the native browser dialog. Usage mirrors sonner's toast():
//
//   import { confirm } from "@/components/ui/confirm-dialog";
//   if (!(await confirm("Delete this task? This cannot be undone."))) return;
//
// or with more control:
//
//   const ok = await confirm({
//     title: "Delete task",
//     description: "This cannot be undone.",
//     confirmLabel: "Delete",
//     variant: "destructive",
//   });
//
// With a checkbox (e.g. "Also delete its output files"), use confirmWithOption(), which
// resolves to { confirmed, checked }. The option's `hint` may be a promise (a size that's
// still being looked up); it shows once it resolves, and is hidden if it rejects.
//
// <ConfirmDialogHost /> must be mounted once near the root of the app (it
// lives in src/app/layout.tsx next to <Toaster />). It renders whichever
// confirmation is currently pending, backed by a small module-level store
// so any client component can trigger it without needing a React context.

import * as React from "react";
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
  DialogDescription,
  DialogFooter,
} from "@/components/ui/dialog";
import { Button } from "@/components/ui/button";

export interface ConfirmOptions {
  title?: string;
  description: React.ReactNode;
  confirmLabel?: string;
  cancelLabel?: string;
  /** "destructive" renders the confirm button in the destructive color (e.g. for deletes). */
  variant?: "default" | "destructive";
}

export interface ConfirmCheckboxOption {
  label: React.ReactNode;
  /** Extra detail under the label; a promise shows once it resolves (null = nothing to add). */
  hint?: React.ReactNode | Promise<React.ReactNode>;
  defaultChecked?: boolean;
}

interface ConfirmState extends ConfirmOptions {
  open: boolean;
  option?: ConfirmCheckboxOption;
  resolve?: (value: boolean, checked: boolean) => void;
}

type Listener = (state: ConfirmState) => void;

let state: ConfirmState = { open: false, description: "" };
const listeners = new Set<Listener>();

function setState(next: Partial<ConfirmState>) {
  state = { ...state, ...next };
  listeners.forEach((listener) => listener(state));
}

/**
 * Opens the shared confirmation modal and resolves to `true`/`false` based
 * on the user's choice. Only one confirmation can be open at a time.
 */
export function confirm(options: ConfirmOptions | string): Promise<boolean> {
  const opts = typeof options === "string" ? { description: options } : options;
  return new Promise<boolean>((resolve) => {
    setState({ ...opts, option: undefined, open: true, resolve: (value) => resolve(value) });
  });
}

/**
 * confirm() with a checkbox; resolves to whether it was confirmed and whether the box was ticked.
 * With no `option` it's a plain confirm() (`checked` is always false).
 */
export function confirmWithOption(
  options: ConfirmOptions & { option?: ConfirmCheckboxOption },
): Promise<{ confirmed: boolean; checked: boolean }> {
  return new Promise((resolve) => {
    setState({ ...options, option: options.option, open: true, resolve: (confirmed, checked) => resolve({ confirmed, checked: confirmed && checked }) });
  });
}

/** The checkbox row: keeps its own checked state and resolves a promised hint. */
function OptionCheckbox({ option, checked, onChange }: { option: ConfirmCheckboxOption; checked: boolean; onChange: (v: boolean) => void }) {
  const [hint, setHint] = React.useState<React.ReactNode>(option.hint instanceof Promise ? null : option.hint);
  React.useEffect(() => {
    if (!(option.hint instanceof Promise)) return;
    let live = true;
    option.hint.then((h) => { if (live) setHint(h); }, () => { if (live) setHint(null); });
    return () => { live = false; };
  }, [option.hint]);
  return (
    <label className="flex cursor-pointer items-start gap-2.5 rounded-md border border-border px-3 py-2.5 text-sm">
      <input
        type="checkbox"
        className="mt-0.5 h-4 w-4 shrink-0 accent-[var(--destructive)]"
        checked={checked}
        onChange={(e) => onChange(e.target.checked)}
      />
      <span className="min-w-0">
        <span className="font-medium">{option.label}</span>
        {hint ? <span className="mt-0.5 block text-xs text-muted-foreground">{hint}</span> : null}
      </span>
    </label>
  );
}

export function ConfirmDialogHost() {
  const [local, setLocal] = React.useState<ConfirmState>(state);
  const [checked, setChecked] = React.useState(false);
  // Reset the checkbox for each new confirmation (adjusting state while rendering, not in an effect).
  const [shownFor, setShownFor] = React.useState<ConfirmState["resolve"]>(undefined);
  if (local.open && local.resolve !== shownFor) {
    setShownFor(() => local.resolve);
    setChecked(!!local.option?.defaultChecked);
  }

  React.useEffect(() => {
    listeners.add(setLocal);
    return () => {
      listeners.delete(setLocal);
    };
  }, []);

  function settle(value: boolean) {
    local.resolve?.(value, checked);
    setState({ open: false, resolve: undefined });
  }

  return (
    <Dialog
      open={local.open}
      onOpenChange={(open) => {
        if (!open) settle(false);
      }}
    >
      <DialogContent className="max-w-sm" showClose={false}>
        <DialogHeader>
          <DialogTitle>{local.title ?? "Are you sure?"}</DialogTitle>
          <DialogDescription>{local.description}</DialogDescription>
        </DialogHeader>
        {local.option && <OptionCheckbox option={local.option} checked={checked} onChange={setChecked} />}
        <DialogFooter>
          <Button type="button" variant="ghost" onClick={() => settle(false)}>
            {local.cancelLabel ?? "Cancel"}
          </Button>
          <Button
            type="button"
            variant={local.variant === "destructive" ? "destructive" : "default"}
            onClick={() => settle(true)}
            autoFocus
          >
            {local.confirmLabel ?? "Confirm"}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

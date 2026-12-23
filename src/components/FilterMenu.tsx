"use client";
import type { ReactNode, SyntheticEvent } from "react";
import { ChevronDown, X } from "lucide-react";
import { buttonVariants } from "@/components/ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { cn } from "@/lib/utils";

/** One "filter by" menu (repository, label). `null` means no filter. */
export function FilterMenu({ icon, name, title, allLabel, value, onChange, options, variant, className }: {
  icon: ReactNode;
  name: string;
  title: string;
  allLabel: string;
  value: string | null;
  onChange: (value: string | null) => void;
  options: { value: string; content: ReactNode }[];
  /** Button style; by default a ghost button that turns secondary while a filter is set. */
  variant?: "outline";
  className?: string;
}) {
  // The clear button sits inside the menu's trigger, which opens on press as well as on click.
  const stop = (e: SyntheticEvent) => e.stopPropagation();
  return (
    <DropdownMenu>
      <DropdownMenuTrigger
        className={cn(buttonVariants({ variant: variant ?? (value !== null ? "secondary" : "ghost"), size: "sm" }), "max-w-full", className)}
        title={title}
      >
        {icon}
        <span className="min-w-0 truncate">{value ?? name}</span>
        {value !== null ? (
          <span
            className="ml-0.5 text-muted-foreground hover:text-foreground touch:-my-3 touch:-mr-2.5 touch:ml-0 touch:p-3.5"
            onPointerDown={stop}
            onMouseDown={stop}
            onClick={(e) => { stop(e); onChange(null); }}
            aria-label={`Clear ${name.toLowerCase()} filter`}
          >
            <X className="size-3" />
          </span>
        ) : (
          <ChevronDown className="size-3" />
        )}
      </DropdownMenuTrigger>
      <DropdownMenuContent align="start" className="w-auto min-w-[180px] sm:max-w-80">
        <DropdownMenuRadioGroup value={value ?? ""} onValueChange={(v) => onChange((v as string) || null)}>
          <DropdownMenuRadioItem value="" closeOnClick>{allLabel}</DropdownMenuRadioItem>
          <DropdownMenuSeparator />
          {options.map((o) => (
            <DropdownMenuRadioItem key={o.value} value={o.value} closeOnClick>{o.content}</DropdownMenuRadioItem>
          ))}
        </DropdownMenuRadioGroup>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

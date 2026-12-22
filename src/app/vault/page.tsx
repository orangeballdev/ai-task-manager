// The Vault (and, while connectors are on, the account connectors): a top-level page linked
// from the nav bar. It used to live at /settings/connectors, which now redirects here.
import { KeyRound } from "lucide-react";
import { VAULT_PAGE_DESCRIPTION, VAULT_PAGE_TITLE } from "@/lib/shell";
import VaultPageContent from "./VaultPageContent";

export default function VaultPage() {
  return (
    <div className="w-full">
      <div className="mb-6 flex items-center gap-3">
        <KeyRound className="size-6 shrink-0 text-muted-foreground" aria-hidden="true" />
        <div>
          <h1 className="text-2xl font-bold leading-tight">{VAULT_PAGE_TITLE}</h1>
          <p className="mt-0.5 text-sm text-muted-foreground">{VAULT_PAGE_DESCRIPTION}</p>
        </div>
      </div>
      <VaultPageContent />
    </div>
  );
}

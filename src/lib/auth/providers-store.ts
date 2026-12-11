// DB access for sign-in providers (AuthProvider), shared by the admin routes, the public
// /api/auth/config and /api/auth/me. Client secrets never leave this module unmasked.
import { prisma } from "@/lib/db";
import { providerBrand } from "./oauth-providers";

export interface ProviderAdminView {
  id: string;
  type: string;
  name: string;
  clientId: string;
  hasSecret: boolean;
  issuer: string | null;
  scopes: string | null;
  allowSignUp: boolean;
  allowedDomains: string | null;
  emailClaim: string | null;
  nameClaim: string | null;
  requireVerifiedEmail: boolean;
  isEnabled: boolean;
  createdAt: Date;
  identityCount: number;
}

export async function listProvidersForAdmin(): Promise<ProviderAdminView[]> {
  const rows = await prisma.authProvider.findMany({
    orderBy: { createdAt: "asc" },
    include: { _count: { select: { identities: true } } },
  });
  type Row = Omit<ProviderAdminView, "hasSecret" | "identityCount"> & { clientSecret: string; updatedAt: Date; _count: { identities: number } };
  return (rows as Row[]).map((row) => ({
    id: row.id,
    type: row.type,
    name: row.name,
    clientId: row.clientId,
    hasSecret: !!row.clientSecret,
    issuer: row.issuer,
    scopes: row.scopes,
    allowSignUp: row.allowSignUp,
    allowedDomains: row.allowedDomains,
    emailClaim: row.emailClaim,
    nameClaim: row.nameClaim,
    requireVerifiedEmail: row.requireVerifiedEmail,
    isEnabled: row.isEnabled,
    createdAt: row.createdAt,
    identityCount: row._count.identities,
  }));
}

export interface PublicProvider {
  id: string;
  name: string;
  type: string;
  brand: "google" | "github" | null;
  /** Path that starts a sign-in (add ?next=… to land somewhere afterwards). */
  startUrl: string;
  allowSignUp: boolean;
}

/** Enabled providers, as the sign-in and sign-up screens list them. */
export async function listPublicProviders(): Promise<PublicProvider[]> {
  const rows = await prisma.authProvider.findMany({
    where: { isEnabled: true },
    orderBy: { createdAt: "asc" },
    select: { id: true, name: true, type: true, allowSignUp: true },
  });
  return (rows as Array<{ id: string; name: string; type: string; allowSignUp: boolean }>).map((r) => ({
    ...r,
    brand: providerBrand(r.type),
    startUrl: `/api/auth/providers/${encodeURIComponent(r.id)}/start`,
  }));
}

-- Per-model custom prices for an AI provider (see src/lib/custom-pricing.ts).
ALTER TABLE "AIProvider" ADD COLUMN "customPricing" TEXT;

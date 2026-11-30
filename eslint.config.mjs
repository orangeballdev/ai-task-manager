import { defineConfig, globalIgnores } from "eslint/config";
import nextVitals from "eslint-config-next/core-web-vitals";
import nextTs from "eslint-config-next/typescript";

const eslintConfig = defineConfig([
  ...nextVitals,
  ...nextTs,
  // Override default ignores of eslint-config-next.
  globalIgnores([
    // Default ignores of eslint-config-next:
    ".next/**",
    "out/**",
    "build/**",
    "next-env.d.ts",
    // Other build output and generated/runtime files (all gitignored):
    ".next-*/**", // alternate NEXT_DIST_DIRs, e.g. .next-demo from demo:screenshots
    "site/dist/**", // npm run site:build
    "coverage/**",
    "src/generated/**", // Prisma client + build info
    "data/**", // local DB, uploads and downloaded agent tools (TOOLS_PATH)
  ]),
]);

export default eslintConfig;

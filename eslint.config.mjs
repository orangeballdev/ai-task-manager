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
    "dist/**", // npm run build:services (bundled worker + integrations)
    "coverage/**",
    "src/generated/**", // Prisma client + build info
    "data/**", // local DB, uploads and downloaded agent tools (TOOLS_PATH)
  ]),
  // Server-side outbound HTTP goes through httpFetch (src/lib/http-fetch.ts) so it
  // honours HTTP_PROXY / HTTPS_PROXY / NO_PROXY. Browser-only helpers are exempt.
  {
    files: ["src/lib/**/*.ts", "src/worker/**/*.ts", "src/integrations/**/*.ts", "src/app/api/**/*.ts", "src/instrumentation*.ts"],
    ignores: [
      "src/lib/http-fetch.ts",
      "src/lib/fetch-json.ts",
      "src/lib/chunked-upload-client.ts",
      "src/**/__tests__/**",
    ],
    rules: {
      "no-restricted-globals": [
        "error",
        { name: "fetch", message: "Use httpFetch from src/lib/http-fetch.ts so the request honours the proxy settings." },
      ],
    },
  },
]);

export default eslintConfig;

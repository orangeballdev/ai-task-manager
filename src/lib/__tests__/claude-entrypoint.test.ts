import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { CLAUDE_ENTRYPOINT, claudeEntrypointEnv } from "../claude-entrypoint";

test("the entrypoint label is our own, not an sdk-* or Anthropic client label", () => {
  assert.equal(claudeEntrypointEnv().CLAUDE_CODE_ENTRYPOINT, CLAUDE_ENTRYPOINT);
  assert.doesNotMatch(CLAUDE_ENTRYPOINT, /^sdk-/);
  assert.notEqual(CLAUDE_ENTRYPOINT, "cli");
  assert.notEqual(CLAUDE_ENTRYPOINT, "claude-vscode");
});

function sourceFiles(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) return name === "__tests__" || name === "generated" ? [] : sourceFiles(path);
    return /\.tsx?$/.test(name) && !name.endsWith(".test.ts") ? [path] : [];
  });
}

// `claude auth login` spends no usage, so it doesn't need the label.
const EXEMPT = /spawn\("claude", \["auth"/;

test("every spawn of the claude CLI sets the entrypoint label", () => {
  const missing: string[] = [];
  for (const file of sourceFiles(join(__dirname, "..", ".."))) {
    const src = readFileSync(file, "utf8");
    const re = /spawn\(\s*"claude"/g;
    let m: RegExpExecArray | null;
    while ((m = re.exec(src))) {
      const window = src.slice(m.index, m.index + 1200);
      if (EXEMPT.test(window)) continue;
      if (!window.includes("claudeEntrypointEnv()")) {
        missing.push(`${file}:${src.slice(0, m.index).split("\n").length}`);
      }
    }
  }
  assert.deepEqual(missing, []);
});

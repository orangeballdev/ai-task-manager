// Small I/O helpers for component installers (src/plugins/*/install.ts): downloads with
// progress, running a command with a useful error, finding files in an extracted archive.
import { spawnInstaller } from "../lib/agent-sandbox-runtime";
import { agentBaseEnv } from "../lib/agent-env";
import { httpFetch } from "../lib/http-fetch";
import fs from "fs";
import fsp from "fs/promises";
import path from "path";
import { Readable } from "stream";
import { pipeline } from "stream/promises";

export function formatMb(bytes: number): string {
  return `${Math.round(bytes / (1024 * 1024))} MB`;
}

/**
 * Downloads `url` to `dest`, reporting progress through `onProgress` (at most every couple of
 * seconds). Tries each URL in turn, so a mirror can back up the primary.
 */
export async function downloadFile(
  urls: string[],
  dest: string,
  onProgress: (message: string) => void,
  label: string,
): Promise<void> {
  let lastError: unknown = null;
  for (const url of urls) {
    try {
      const res = await httpFetch(url, { redirect: "follow" });
      if (!res.ok || !res.body) throw new Error(`HTTP ${res.status} from ${new URL(url).host}`);
      const total = Number(res.headers.get("content-length")) || 0;
      let received = 0;
      let lastReport = 0;
      const body = Readable.fromWeb(res.body as import("stream/web").ReadableStream<Uint8Array>);
      body.on("data", (chunk: Buffer) => {
        received += chunk.length;
        if (Date.now() - lastReport > 2000) {
          lastReport = Date.now();
          onProgress(`Downloading ${label}… ${formatMb(received)}${total ? ` of ${formatMb(total)}` : ""}`);
        }
      });
      await pipeline(body, fs.createWriteStream(dest));
      return;
    } catch (err) {
      lastError = err;
      await fsp.rm(dest, { force: true });
    }
  }
  throw new Error(`Couldn't download ${label}: ${lastError instanceof Error ? lastError.message : String(lastError)}`);
}

/**
 * Runs a command; resolves with stdout, rejects with the last lines of its output so the
 * failure shown in Settings → Plugins says what actually went wrong. `onLine` sees every line
 * (for progress).
 */
export function runCommand(
  command: string,
  args: string[],
  opts: { cwd?: string; env?: NodeJS.ProcessEnv; timeoutMs?: number; onLine?: (line: string) => void } = {},
): Promise<string> {
  return new Promise((resolve, reject) => {
    let stdout = "";
    const tail: string[] = [];
    const child = spawnInstaller(command, args, { cwd: opts.cwd, env: opts.env ?? agentBaseEnv(), stdio: ["ignore", "pipe", "pipe"] });
    const timer = setTimeout(() => child.kill("SIGKILL"), opts.timeoutMs ?? 60 * 60 * 1000);
    const onData = (isStdout: boolean) => (buf: Buffer) => {
      const text = buf.toString();
      if (isStdout) stdout += text;
      for (const line of text.split(/\r?\n|\r/)) {
        const l = line.trim();
        if (!l) continue;
        tail.push(l);
        if (tail.length > 8) tail.shift();
        opts.onLine?.(l);
      }
    };
    child.stdout.on("data", onData(true));
    child.stderr.on("data", onData(false));
    child.on("error", (err) => {
      clearTimeout(timer);
      reject(new Error((err as NodeJS.ErrnoException).code === "ENOENT" ? `${command} isn't installed on the worker` : err.message));
    });
    child.on("close", (code, signal) => {
      clearTimeout(timer);
      if (code === 0) resolve(stdout);
      else reject(new Error(`${command} ${signal ? `was killed (${signal})` : `exited with code ${code}`}${tail.length ? `: ${tail.slice(-3).join(" | ")}` : ""}`));
    });
  });
}

/** Every file under `dir` whose base name is one of `names`. */
export function findFiles(dir: string, names: string[]): string[] {
  const out: string[] = [];
  const walk = (d: string) => {
    let entries: fs.Dirent[];
    try { entries = fs.readdirSync(d, { withFileTypes: true }); } catch { return; }
    for (const e of entries) {
      const p = path.join(d, e.name);
      if (e.isDirectory()) walk(p);
      else if (e.isFile() && names.includes(e.name)) out.push(p);
    }
  };
  walk(dir);
  return out;
}

/** Total size of a directory tree in bytes (symlinks not followed). */
export function dirSize(dir: string): number {
  let total = 0;
  const walk = (d: string) => {
    let entries: fs.Dirent[];
    try { entries = fs.readdirSync(d, { withFileTypes: true }); } catch { return; }
    for (const e of entries) {
      const p = path.join(d, e.name);
      if (e.isDirectory()) walk(p);
      else if (e.isFile()) { try { total += fs.statSync(p).size; } catch { /* gone */ } }
    }
  };
  walk(dir);
  return total;
}

/** Writes an executable shell script. */
export function writeExecutable(file: string, content: string): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content, { mode: 0o755 });
  fs.chmodSync(file, 0o755);
}

/** (Re)points `link` at `target`. */
export function forceSymlink(target: string, link: string): void {
  fs.mkdirSync(path.dirname(link), { recursive: true });
  fs.rmSync(link, { force: true });
  fs.symlinkSync(target, link);
}

/** Single-quotes a value for /bin/sh. */
export function shQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

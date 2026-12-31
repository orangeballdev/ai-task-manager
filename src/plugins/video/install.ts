// Installers for the video plugin's downloadable components (VIDEO_COMPONENTS in manifest.ts).
// Worker-only: run by src/worker/components.ts as the worker's own user, everything lands in
// the component's folder under the tools dir. Versions are pinned so a download is the same
// toolchain the prompts were written against; bump them deliberately.
import { agentBaseEnv } from "../../lib/agent-env";
import fs from "fs";
import path from "path";
import type { ComponentInstaller, InstalledComponent } from "../runtime-types";
import { DEFAULT_WHISPER_MODEL } from "./manifest";
import { downloadFile, findFiles, forceSymlink, runCommand, shQuote, writeExecutable } from "../../worker/install-helpers";

const FASTER_WHISPER_VERSION = "1.2.1";
const HYPERFRAMES_VERSION = "0.9.107";
const KOKORO_ONNX_VERSION = "0.6.1";
const SOUNDFILE_VERSION = "0.14.0";
/** The Kokoro v1.0 model and voices, the same files (and pins) `hyperframes tts` uses. */
const KOKORO_MODEL = { url: "https://github.com/thewh1teagle/kokoro-onnx/releases/download/model-files-v1.0/kokoro-v1.0.onnx", name: "kokoro-v1.0.onnx", bytes: 325532387 };
const KOKORO_VOICES = { url: "https://github.com/thewh1teagle/kokoro-onnx/releases/download/model-files-v1.0/voices-v1.0.bin", name: "voices-v1.0.bin", bytes: 28214398 };
/**
 * HyperFrames needs Node 22+, newer than the image's Node 20, so when the worker's own Node is
 * older a private runtime is downloaded next to it (used only to run HyperFrames).
 */
const HYPERFRAMES_NODE_VERSION = "22.12.0";
/** Only used to download a Chromium build that matches this platform (Linux amd64/arm64, macOS). */
const PLAYWRIGHT_CORE_VERSION = "1.52.0";

/**
 * Static FFmpeg builds: John Van Sickle's release builds, BtbN's GitHub builds as a fallback.
 * Both are fully static, so they run on any Linux without extra libraries. CTM_FFMPEG_URL
 * overrides (e.g. an internal mirror).
 */
const FFMPEG_URLS: Record<string, string[]> = {
  x64: [
    "https://johnvansickle.com/ffmpeg/releases/ffmpeg-release-amd64-static.tar.xz",
    "https://github.com/BtbN/FFmpeg-Builds/releases/download/latest/ffmpeg-master-latest-linux64-gpl.tar.xz",
  ],
  arm64: [
    "https://johnvansickle.com/ffmpeg/releases/ffmpeg-release-arm64-static.tar.xz",
    "https://github.com/BtbN/FFmpeg-Builds/releases/download/latest/ffmpeg-master-latest-linuxarm64-gpl.tar.xz",
  ],
};

function firstLine(text: string): string {
  return text.split("\n").find((l) => l.trim())?.trim() ?? "";
}

const ffmpeg: ComponentInstaller = {
  unsupportedReason(platform, arch) {
    if (process.env.CTM_FFMPEG_URL) return null;
    if (platform === "darwin") return "Downloads are for Linux workers. On a Mac, install it with `brew install ffmpeg`; the worker picks it up within a few minutes.";
    if (platform !== "linux") return "Downloads are for Linux workers. Install FFmpeg on the worker yourself; it's picked up within a few minutes.";
    if (!FFMPEG_URLS[arch]) return `There's no FFmpeg download for ${arch}. Install FFmpeg on the worker yourself.`;
    return null;
  },
  async install({ dir, step }) {
    const urls = process.env.CTM_FFMPEG_URL ? [process.env.CTM_FFMPEG_URL] : FFMPEG_URLS[process.arch] ?? [];
    const archive = path.join(dir, "ffmpeg.tar.xz");
    const extract = path.join(dir, "extract");
    await downloadFile(urls, archive, step, "FFmpeg");
    step("Unpacking FFmpeg…");
    fs.mkdirSync(extract, { recursive: true });
    try {
      await runCommand("tar", ["-xJf", archive, "-C", extract]);
    } catch (err) {
      throw new Error(`Couldn't unpack FFmpeg (is xz installed on the worker?): ${err instanceof Error ? err.message : String(err)}`);
    }
    const bin = path.join(dir, "bin");
    fs.mkdirSync(bin, { recursive: true });
    for (const name of ["ffmpeg", "ffprobe"]) {
      const found = findFiles(extract, [name])[0];
      if (!found) throw new Error(`The FFmpeg download has no ${name} binary.`);
      fs.renameSync(found, path.join(bin, name));
      fs.chmodSync(path.join(bin, name), 0o755);
    }
    fs.rmSync(extract, { recursive: true, force: true });
    fs.rmSync(archive, { force: true });
    const version = firstLine(await runCommand(path.join(bin, "ffmpeg"), ["-hide_banner", "-version"])).replace(/^ffmpeg version\s+/, "").split(" ")[0];
    return { version };
  },
  environment: (dir) => ({ path: [path.join(dir, "bin")] }),
};

/** Models downloaded by faster-whisper into `<dir>/models` (its Hugging Face cache layout). */
function downloadedWhisperModels(dir: string): string[] {
  try {
    return fs.readdirSync(path.join(dir, "models"))
      .map((n) => /^models--Systran--faster-whisper-(.+)$/.exec(n)?.[1])
      .filter((n): n is string => !!n)
      .sort();
  } catch {
    return [];
  }
}

/** bin/ctm-transcribe: the script the plugin ships, run with the downloaded faster-whisper. */
function writeTranscribeWrapper(dir: string, appDir: string, model: string): void {
  const source = path.join(appDir, "scripts/media/ctm-transcribe");
  const script = path.join(dir, "ctm-transcribe.py");
  if (fs.existsSync(source)) fs.copyFileSync(source, script);
  if (!fs.existsSync(script)) throw new Error(`Can't find ${source} to install ctm-transcribe.`);
  writeExecutable(path.join(dir, "bin", "ctm-transcribe"), [
    "#!/bin/sh",
    "# Written by the task manager (Settings → Plugins → Video → Speech-to-text).",
    `PYTHONPATH=${shQuote(path.join(dir, "python"))}\${PYTHONPATH:+:$PYTHONPATH}`,
    `CTM_WHISPER_MODEL_DIR="\${CTM_WHISPER_MODEL_DIR:-${path.join(dir, "models")}}"`,
    `CTM_WHISPER_MODEL="\${CTM_WHISPER_MODEL:-${model}}"`,
    "export PYTHONPATH CTM_WHISPER_MODEL_DIR CTM_WHISPER_MODEL",
    `exec python3 ${shQuote(script)} "$@"`,
    "",
  ].join("\n"));
}

const whisper: ComponentInstaller = {
  unsupportedReason(platform) {
    return platform === "win32" ? "Speech-to-text downloads need a Linux or macOS worker." : null;
  },
  async install({ dir, option, appDir, previous, step }) {
    const model = option || DEFAULT_WHISPER_MODEL;
    const pyPath = path.join(dir, "python");
    const env = { ...agentBaseEnv(), PYTHONPATH: pyPath, PIP_DISABLE_PIP_VERSION_CHECK: "1" };
    if (!previous || !fs.existsSync(path.join(pyPath, "faster_whisper"))) {
      step("Installing faster-whisper…");
      try {
        await runCommand("python3", [
          "-m", "pip", "install", "--no-input", "--no-cache-dir", "--no-warn-script-location",
          "--target", pyPath, `faster-whisper==${FASTER_WHISPER_VERSION}`,
        ], { env, onLine: (l) => { if (/^(Collecting|Downloading|Installing)/.test(l)) step(l.slice(0, 140)); } });
      } catch (err) {
        throw pipFailure(err);
      }
    }
    step(`Downloading the ${model} model…`);
    await runCommand("python3", [
      "-c",
      "import sys\nfrom faster_whisper import download_model\ndownload_model(sys.argv[1], cache_dir=sys.argv[2])",
      model,
      path.join(dir, "models"),
    ], { env });
    writeTranscribeWrapper(dir, appDir, model);
    const options = [...new Set([...(previous?.options ?? []), ...downloadedWhisperModels(dir), model])].sort();
    return { version: `faster-whisper ${FASTER_WHISPER_VERSION}`, option: model, options };
  },
  environment(dir, installed) {
    return {
      path: [path.join(dir, "bin")],
      pythonPath: [path.join(dir, "python")],
      env: {
        CTM_WHISPER_MODEL_DIR: path.join(dir, "models"),
        CTM_WHISPER_MODEL: installed.option || DEFAULT_WHISPER_MODEL,
      },
    };
  },
  refresh(dir, appDir, installed) {
    writeTranscribeWrapper(dir, appDir, installed.option || DEFAULT_WHISPER_MODEL);
  },
  promptDetail(dir, installed) {
    const models = downloadedWhisperModels(dir);
    const def = installed.option || DEFAULT_WHISPER_MODEL;
    const list = [def, ...models.filter((m) => m !== def)];
    return `Downloaded models: ${list.map((m) => (m === def ? `${m} (default)` : m)).join(", ")}.`;
  },
};

function pipFailure(err: unknown): Error {
  const msg = err instanceof Error ? err.message : String(err);
  return new Error(/No module named pip|isn't installed/.test(msg)
    ? "Python 3 with pip is needed on the worker (e.g. `apt install python3-pip`)."
    : msg);
}

/** Model files live where `hyperframes tts` looks for them under HYPERFRAMES_CACHE_DIR. */
function kokoroPaths(dir: string) {
  const cache = path.join(dir, "hyperframes-cache");
  return {
    cache,
    model: path.join(cache, "tts", "models", KOKORO_MODEL.name),
    voices: path.join(cache, "tts", "voices", KOKORO_VOICES.name),
  };
}

/** bin/ctm-tts: the script the plugin ships, run with the component's own venv. */
function writeTtsWrapper(dir: string, appDir: string): void {
  const source = path.join(appDir, "scripts/media/ctm-tts");
  const script = path.join(dir, "ctm-tts.py");
  if (fs.existsSync(source)) fs.copyFileSync(source, script);
  if (!fs.existsSync(script)) throw new Error(`Can't find ${source} to install ctm-tts.`);
  const { model, voices } = kokoroPaths(dir);
  writeExecutable(path.join(dir, "bin", "ctm-tts"), [
    "#!/bin/sh",
    "# Written by the task manager (Settings → Plugins → Video → Voiceover).",
    `CTM_TTS_MODEL="\${CTM_TTS_MODEL:-${model}}"`,
    `CTM_TTS_VOICES="\${CTM_TTS_VOICES:-${voices}}"`,
    "export CTM_TTS_MODEL CTM_TTS_VOICES",
    `exec ${shQuote(path.join(dir, "venv", "bin", "python"))} ${shQuote(script)} "$@"`,
    "",
  ].join("\n"));
}

// A venv rather than `pip --target` like Whisper: HyperFrames drops PYTHONPATH before it runs
// Python, so `hyperframes tts` only finds kokoro-onnx through HYPERFRAMES_PYTHON. The image's
// Python has no ensurepip, so the venv is made without pip and filled by the system pip.
const tts: ComponentInstaller = {
  unsupportedReason(platform) {
    return platform === "linux" || platform === "darwin" ? null : "Voiceover downloads need a Linux or macOS worker.";
  },
  async install({ dir, appDir, previous, step }) {
    const venv = path.join(dir, "venv");
    const python = path.join(venv, "bin", "python");
    const env = { ...agentBaseEnv(), PIP_DISABLE_PIP_VERSION_CHECK: "1" };
    if (!previous || !fs.existsSync(python)) {
      step("Creating a Python environment…");
      fs.rmSync(venv, { recursive: true, force: true });
      await runCommand("python3", ["-m", "venv", "--without-pip", venv]);
      step("Installing kokoro-onnx…");
      try {
        await runCommand("python3", [
          "-m", "pip", "--python", python, "install", "--no-input", "--no-cache-dir", "--no-warn-script-location",
          `kokoro-onnx==${KOKORO_ONNX_VERSION}`, `soundfile==${SOUNDFILE_VERSION}`,
        ], { env, onLine: (l) => { if (/^(Collecting|Downloading|Installing)/.test(l)) step(l.slice(0, 140)); } });
      } catch (err) {
        throw pipFailure(err);
      }
    }
    const { model, voices } = kokoroPaths(dir);
    for (const [file, label] of [[KOKORO_VOICES, "the Kokoro voices"], [KOKORO_MODEL, "the Kokoro model"]] as const) {
      const dest = file === KOKORO_MODEL ? model : voices;
      if (fs.existsSync(dest) && fs.statSync(dest).size === file.bytes) continue;
      fs.mkdirSync(path.dirname(dest), { recursive: true });
      await downloadFile([file.url], dest, step, label);
      if (fs.statSync(dest).size !== file.bytes) {
        fs.rmSync(dest, { force: true });
        throw new Error(`The download of ${label} is incomplete; try again.`);
      }
    }
    writeTtsWrapper(dir, appDir);
    step("Checking the voice model loads…");
    await runCommand(path.join(dir, "bin", "ctm-tts"), ["--check"]);
    return { version: `kokoro-onnx ${KOKORO_ONNX_VERSION}` };
  },
  environment(dir) {
    const { cache, model, voices } = kokoroPaths(dir);
    return {
      path: [path.join(dir, "bin")],
      env: {
        CTM_TTS_MODEL: model,
        CTM_TTS_VOICES: voices,
        HYPERFRAMES_PYTHON: path.join(dir, "venv", "bin", "python"),
        HYPERFRAMES_CACHE_DIR: cache,
      },
    };
  },
  refresh(dir, appDir) {
    writeTtsWrapper(dir, appDir);
  },
};

/** The Chromium executable Playwright downloaded, wherever this version put it. */
function findChromium(browsersDir: string): string | null {
  const candidates = [
    ...findFiles(browsersDir, ["chrome"]).filter((p) => /chrome-linux/.test(p)),
    ...findFiles(browsersDir, ["Chromium", "Google Chrome for Testing"]).filter((p) => /MacOS/.test(p)),
  ];
  return candidates[0] ?? null;
}

const hyperframes: ComponentInstaller = {
  unsupportedReason(platform) {
    return platform === "linux" || platform === "darwin" ? null : "Motion graphics downloads need a Linux or macOS worker.";
  },
  async install({ dir, step }) {
    const nodeDir = path.join(dir, "node");
    const browsers = path.join(dir, "browsers");
    fs.mkdirSync(nodeDir, { recursive: true });
    // Node for HyperFrames: ours if it's new enough, else a private Node 22 in <dir>/runtime.
    let nodeBinDir = path.dirname(process.execPath);
    if (Number(process.versions.node.split(".")[0]) < 22) {
      const plat = process.platform === "darwin" ? "darwin" : "linux";
      const arch = process.arch === "arm64" ? "arm64" : "x64";
      const name = `node-v${HYPERFRAMES_NODE_VERSION}-${plat}-${arch}`;
      const archive = path.join(dir, "node.tar.xz");
      await downloadFile([`https://nodejs.org/dist/v${HYPERFRAMES_NODE_VERSION}/${name}.tar.xz`], archive, step, "Node.js 22 (HyperFrames needs it)");
      step("Unpacking Node.js 22…");
      await runCommand("tar", ["-xJf", archive, "-C", dir]);
      fs.rmSync(archive, { force: true });
      fs.renameSync(path.join(dir, name), path.join(dir, "runtime"));
      nodeBinDir = path.join(dir, "runtime", "bin");
    }
    const nodeEnv = { ...agentBaseEnv(), PATH: `${nodeBinDir}${path.delimiter}${process.env.PATH ?? ""}` };
    step("Installing the HyperFrames CLI…");
    await runCommand(path.join(nodeBinDir, "npm"), [
      "install", "--prefix", nodeDir, "--no-audit", "--no-fund", "--omit=dev",
      `hyperframes@${HYPERFRAMES_VERSION}`, `playwright-core@${PLAYWRIGHT_CORE_VERSION}`,
    ], { env: { ...nodeEnv, PUPPETEER_SKIP_DOWNLOAD: "1", PUPPETEER_SKIP_CHROMIUM_DOWNLOAD: "1" } });
    step("Downloading headless Chromium…");
    await runCommand(process.execPath, [path.join(nodeDir, "node_modules/playwright-core/cli.js"), "install", "chromium"], {
      env: { ...agentBaseEnv(), PLAYWRIGHT_BROWSERS_PATH: browsers },
      onLine: (l) => { if (/%|Downloading/.test(l)) step(`Chromium: ${l.slice(0, 120)}`); },
    });
    const chrome = findChromium(browsers);
    if (!chrome) throw new Error("Chromium downloaded, but its executable couldn't be found.");
    const bin = path.join(dir, "bin");
    forceSymlink(chrome, path.join(bin, "chromium"));
    // A wrapper rather than a symlink, so `hyperframes` runs on the Node it was installed for
    // (its `#!/usr/bin/env node` picks the first node on PATH).
    fs.rmSync(path.join(bin, "hyperframes"), { force: true });
    writeExecutable(path.join(bin, "hyperframes"), [
      "#!/bin/sh",
      "# Written by the task manager (Settings → Plugins → Video → Motion graphics).",
      `PATH=${shQuote(nodeBinDir)}:$PATH exec ${shQuote(path.join(nodeDir, "node_modules/.bin/hyperframes"))} "$@"`,
      "",
    ].join("\n"));
    let version = `hyperframes ${HYPERFRAMES_VERSION}`;
    try { version = `hyperframes ${firstLine(await runCommand(path.join(bin, "hyperframes"), ["--version"]))}`; } catch { /* keep the pinned one */ }
    return { version };
  },
  environment(dir) {
    const env: Record<string, string> = {};
    try {
      const chrome = fs.realpathSync(path.join(dir, "bin", "chromium"));
      env.CHROME_PATH = chrome;
      env.PUPPETEER_EXECUTABLE_PATH = chrome;
    } catch { /* not there: the probe will say so */ }
    return { path: [path.join(dir, "bin")], env };
  },
};

export const VIDEO_INSTALLERS: Record<string, ComponentInstaller> = { ffmpeg, whisper, tts, hyperframes };

export type { InstalledComponent };

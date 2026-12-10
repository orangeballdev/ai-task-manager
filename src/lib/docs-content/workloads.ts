// Content of the /docs/workloads page, shared with the MCP get_docs tool.
// Keep it in step with src/plugins/registry.ts, src/lib/workloads.ts and src/lib/capabilities.ts.
import { absoluteLinks, mdDoc, mdList, mdTable } from "./markdown";

export const WORKLOADS_DOC = {
  title: "Workload plugins",
  intro:
    "Every task belongs to a **workload** — a plugin that decides what the new-task form shows, what the agent is " +
    "told to do, and how the result comes back. **Coding** (work in Git repos) and **General** (research, writing, " +
    "one-off jobs) are core and always on. **Design** (HTML wireframes, mockups and clickable prototypes) is " +
    "optional but on by default. **Video** (cuts, NLE timelines, subtitles, motion graphics, thumbnails) is " +
    "optional and off by default; its tools (FFmpeg, and optionally speech-to-text, voiceover and motion graphics) are " +
    "downloads you choose in **Settings → Plugins**.",

  pluginsIntro: "Manage plugins in **Settings → Plugins**, which lists each one with its status and readiness:",
  pluginsHead: ["Workload", "Core?", "Default", "Needs"],
  plugins: [
    ["Coding", "Yes", "On", "Nothing extra."],
    ["General", "Yes", "On", "Nothing extra."],
    ["Design", "No", "On", "Nothing extra."],
    ["Video", "No", "Off", "FFmpeg (required). Optional: speech-to-text (faster-whisper + a model), voiceover (Kokoro) and motion graphics (HyperFrames + headless Chromium)."],
  ],
  pluginsOutro:
    "A disabled workload is refused on **new** tasks (create returns an error naming it); tasks already running or " +
    "queued on it are never touched, so turning a plugin off doesn't strand or fail existing work.",

  enablingIntro:
    "There's one worker image for every plugin. A plugin that needs extra tools (Video) lists them in **Settings → " +
    "Plugins** under **Tools**, each with what it's for, its size and a **Download** button, so you only fetch what " +
    "your work needs — someone making animated intros doesn't need speech-to-text. Download the required ones, then " +
    "flip the plugin's switch; the switch stays off until a worker has them.",
  enablingHead: ["Deployment", "Where downloads go"],
  enabling: [
    ["Docker Compose", "`/data/tools` on the `db_data` volume (`TOOLS_PATH`), so they survive `docker compose pull`."],
    ["Helm", "`/data/tools` on the PVC (`TOOLS_PATH`). The worker needs outbound HTTPS to fetch them."],
    ["Bare metal (`npm run worker`)", "`./data/tools` (or `TOOLS_PATH`). Downloads work on Linux workers; speech-to-text needs Python 3 with pip. You can install the tools with your package manager instead — the page lists the commands — and the worker finds them on its PATH."],
  ],
  enablingInstaller:
    "The worker does the downloading, shows progress on the page, and puts what it installed on the PATH of every " +
    "agent it runs. **Remove** deletes a download; a failed one shows the reason and a **Retry** button. Some tools " +
    "have a choice to make first, such as which Whisper model to download (English-only `small.en` by default; " +
    "multilingual and larger models are offered too).",
  enablingNote:
    "Agents are told which tools are installed. When a task needs one that isn't — a plugin download, a Python or " +
    "npm package, or a model file — the agent doesn't install it or work around it: the task pauses as **awaiting " +
    "approval** and its page lists what it asked for and why. **Approve & install** downloads them and the task " +
    "carries on in the same workspace once they're installed; **Continue without** lets it finish without them. " +
    "If a download fails, the task goes straight back to the agent with the error: it checks its request for a " +
    "mistake (such as a mistyped URL or version) and asks again, asks for an alternative, or carries on without — " +
    "after three failed requests in a row it stops asking and finishes as best it can. " +
    "Approved downloads are kept for every later task and listed in **Files → Agent tools**, where you can remove " +
    "them (system packages such as `apt` are never offered). While they download, the task shows **downloading " +
    "tools** and its page shows each item's progress. To skip the question, turn on **Settings → Agent Tools → Approve " +
    "agent tool requests automatically**. To have a plugin on from a fresh install, set `AI_TASK_MANAGER_PLUGINS=video` (installer, " +
    "`.env` or Helm's `plugins` value); its tools still need downloading.",

  referenceFilesIntro:
    "**Files → Agent tools** is the one place for everything agents can use: the plugin downloads, the packages and " +
    "files you approved from agents' requests, and your own **reference files** — files and whole folders you want " +
    "agents to be able to use on any task, not just one: models (say a Whisper `.bin` you already have), LUTs, " +
    "fonts, logos and brand kits, script kits, reference documents. Drag files or folders onto Agent tools, or use " +
    "**Upload** / **Upload folder**; for each item, write what it is and when to use it, and choose whether every " +
    "workload gets it or only some (e.g. only Video).",
  referenceFilesHow: [
    "A folder keeps its structure: upload `bj-kit` and agents get `…/bj-kit/scripts/reels/reel_link_av.py` exactly where it was. You can open the folder in Files and browse it, but its files can't be changed one by one — remove it and upload it again instead. Hidden files (names starting with a dot) are left out.",
    "Each task's agent is given the list of reference files and folders its workload is offered: absolute path, size and your description. It uses one when the description makes it relevant or the task asks for it.",
    "Nothing is copied into the task, so a multi-gigabyte model costs nothing per run. Files are stored read-only next to attachments (`ATTACHMENTS_PATH/agent-tools`), and the folder is in the agent's `CTM_AGENT_TOOLS_DIR` environment variable.",
    "Agents are told not to modify them; one that needs to change a file copies it into its working directory first.",
    "To change an item's name, description or workloads later, right-click it in Agent tools (or open it) and choose **Edit details**. Plugin downloads and approved packages are managed by the workers: you can only remove those.",
    "Agents can add reference files too. Ask a task to keep something for later, such as a voice clone, a trained model or a style guide, and once the run succeeds the agent's file is saved to Agent tools with a description of how to use it. Later tasks are then given it like any other reference file. An agent can update a file an agent saved, but never replaces one you uploaded.",
    "Uploads go up in resumable chunks, like task input files, so large files are fine.",
  ],

  capabilitiesIntro:
    "Each worker process checks for the tools its plugins need when it starts, and again every couple of minutes, " +
    "and reports what it found. **Settings → Plugins** reads that back as a readiness state per plugin:",
  capabilitiesHead: ["State", "Meaning"],
  capabilitiesStates: [
    ["Ready", "At least one live worker has everything the plugin needs."],
    ["Enabled — no worker is running", "The plugin needs nothing extra, but no worker has reported in recently."],
    ["Enabled, but no worker has … yet", "Every live worker is missing at least one required tool — the message names it. Download it under the plugin's Tools."],
  ],
  capabilitiesOutro:
    "A task queued for a workload no live worker can run shows a \"Waiting for a worker\" badge on its card instead " +
    "of sitting silently — it stays queued and runs as soon as a capable worker reports in, it isn't failed.",

  teamsIntro:
    "Design and Video each ship a **starter team** (a multi-stage pipeline — e.g. Researcher → Designer → Critic " +
    "for Design) that's created automatically the first time you turn the plugin on, so there's something sensible " +
    "to pick on the new-task form right away. A team can be tagged to one workload (`/teams`); the new-task team " +
    "picker then only offers teams for the task's workload plus untagged ones.",
  teamsNote:
    "A starter team is only ever created once per plugin — renaming or deleting it afterwards doesn't bring it back, " +
    "and turning the plugin off and on again won't duplicate it.",

  troubleshooting: [
    "**A task is stuck in To Do / pending.** Open it: if the card says \"Waiting for a worker\" or \"Workload disabled\", check Settings → Plugins for that workload's readiness and its Tools.",
    "**A download failed.** The reason is shown under the tool (no internet access from the worker, no `python3 -m pip` on a bare-metal host, …). Fix it and click **Retry**. Downloads of FFmpeg are for Linux workers; on a Mac, `brew install ffmpeg` and the worker picks it up.",
    "**Video task has no deliverables.** Check the task log for the agent's own errors first; `output/manifest.json` has to exist and name every file for the Files section to show them.",
    "**I installed a tool myself but the plugin still isn't ready.** The worker re-checks its tools every couple of minutes (immediately after a download from the page); restart it to check at once. **Settings → Plugins → Workers** shows what each worker found.",
  ],
};

export function workloadsDocsMarkdown(origin: string): string {
  const d = WORKLOADS_DOC;
  return absoluteLinks(
    mdDoc(
      `# ${d.title}`,
      d.intro,
      "## Built-in workloads",
      d.pluginsIntro,
      mdTable(d.pluginsHead, d.plugins),
      d.pluginsOutro,
      "## Turning on an optional plugin",
      d.enablingIntro,
      mdTable(d.enablingHead, d.enabling),
      d.enablingInstaller,
      d.enablingNote,
      "## Reference files for agents",
      d.referenceFilesIntro,
      mdList(d.referenceFilesHow),
      "## Worker capabilities & readiness",
      d.capabilitiesIntro,
      mdTable(d.capabilitiesHead, d.capabilitiesStates),
      d.capabilitiesOutro,
      "## Teams per workload",
      d.teamsIntro,
      d.teamsNote,
      "## Troubleshooting",
      mdList(d.troubleshooting),
    ),
    origin,
  );
}

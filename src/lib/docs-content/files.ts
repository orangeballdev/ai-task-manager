// Content of the /docs/files page, shared with the MCP get_docs tool.
// Keep it in step with src/components/FolderBrowser.tsx, src/lib/file-tree.ts (the virtual
// folders), src/lib/output-versions.ts (output versions), src/lib/task-cleanup.ts (deleting a
// task's outputs) and src/lib/cleanup.ts (file retention).
import { absoluteLinks, mdDoc, mdList, mdTable } from "./markdown";

export const FILES_DOC = {
  title: "Files",
  intro:
    "**Files** is where everything tasks produce ends up, next to anything you upload yourself. Open it from the " +
    "icon rail on the left, or from **View files** on a task or a board card to jump straight to that task's latest output.",

  layoutIntro: "The top level of Files always shows two folders, followed by your own files and folders:",
  layoutHead: ["Folder", "What's in it"],
  layout: [
    ["**Task outputs**", "One folder per task that saved files, with a subfolder for each version (`v1`, `v2`, …): design mockups, video deliverables, reports, anything an agent wrote to `output/`. Coding tasks deliver to Git instead, so they only appear here if they also produce files."],
    ["**Agent tools**", "Everything downloaded for agents: plugin tools such as FFmpeg, speech-to-text or voiceover models, and the Python/npm packages and files you approved when an agent asked for them. Each shows its size and what it's for; **Remove** deletes it from the workers."],
    ["Your own files", "Folders you create and files you upload. Drop files on the page or use **Upload**."],
  ],
  layoutNote:
    "You can't upload, create or move anything into Task outputs or Agent tools — they're filled by tasks and " +
    "workers. Reference files you want agents to use on *every* task belong in the **Library** (Files → Agent tools → Library) instead " +
    "(see [Workload plugins](/docs/workloads)).",

  outputsIntro:
    "Each task that saves files gets one folder in Task outputs, named after the task, with a subfolder per version. " +
    "The first run is saved in `v1`. Requesting changes or running the task again doesn't overwrite it: the next run " +
    "is saved in `v2`, then `v3` and so on, so you can compare versions or go back to an earlier one.",
  outputsPoints: [
    "**View files** on the task page and on board cards opens the **latest** version's folder.",
    "Every version is a **complete set**: files a revision changed are new, and files it didn't touch are carried over. The newest folder is always all you need. Large files that didn't change are stored once, however many versions list them.",
    "File names stay the same from version to version (`teaser.mp4` in `v1`, `v2` and `v3`), so you can swap one version for the next without renaming anything.",
    "Each version folder has its own `manifest.json`: the version number and the list of files in it.",
    "Looking a file up by its path (the MCP `get_download_url` and `read_task_file` tools) gives the latest version. Put the version first, e.g. `v1/report.md`, for an earlier one.",
    "Outputs saved before versions had their own folders stay where they are, as separate **Title (v2)** folders. If that task runs again, its older folders are moved in beside the new version; a folder you renamed is left alone.",
    "The task page also shows the latest version's files in an **Output files** panel under Details: click a file to preview it there (text, Markdown, JSON, CSV, images, video, audio, PDFs and HTML pages), expand the preview for a bigger view, or download it. While the task is still running, the panel lists what the agent has written to `output/` so far and refreshes as it goes.",
    "**Implement this design** (on a design task) hands the latest version to the coding task.",
    "A run that stops early (cancelled, failed, timed out, or paused to resume later) still saves the files it had written so far. When the task runs again, that unfinished version is replaced by the new output instead of adding another one.",
    "A task whose output went to a storage bucket keeps only small sidecar files here (transcripts, subtitles, thumbnails, notes); the large media stays in the bucket. See [Storage connections](/docs/storage).",
    "An output folder stays in Task outputs after its task is deleted, marked **Task deleted**, until you clean it up (below).",
  ],

  managingIntro: "Files works like a desktop file manager:",
  managing: [
    "**Icons or list**: the toggle in the toolbar switches between large icons and a list with date modified, size and kind. In the list, click a column header to sort by it, and click it again to reverse the order. Long names are shortened in the middle, so you can still see how they start and end; hover a name to see all of it.",
    "**Select**: click an item, ⌘/Ctrl-click to add more, Shift-click for a range, or drag a box across empty space. **Esc** clears the selection. On a touch screen, tap opens an item and the checkbox selects it.",
    "**Open**: double-click a file or folder.",
    "**Act on the selection**: the **Actions** menu, or right-click, offers open, download, move, protect, unprotect and delete for everything selected at once. Bulk actions are all-or-nothing: if one item can't be moved or deleted, none are.",
    "**Download a folder**: right-click it (or select it and open **Actions**) and pick **Download as ZIP** to get the folder and everything inside it as one ZIP file. Task outputs and Agent tools themselves can't be zipped, but any folder inside Task outputs can.",
    "**Move**: drag items onto a folder (dragging a selected item moves the whole selection), or use **Move** to pick a destination.",
    "**Search**: the search box looks through every folder, not just the one you're in.",
    "**Create a task with a file or folder**: **Create Task** in a folder, the button on a folder's card, or **Create task with this folder/file** in the right-click menu opens the new-task form with it attached; before the agent starts, it's copied into the agent's workspace (any file type or size, folders with everything inside).",
  ],

  viewingIntro: "Opening a file shows it in the browser where it can:",
  viewing: [
    "**Images** are shown inline.",
    "**Video and audio** play on the page, with seeking. If your browser can't play the format (some `.mov` files, for example), the page says so and offers the download.",
    "**Markdown** is shown rendered, with a toggle to the raw text, and can be edited in place.",
    "**HTML** (such as a design mockup's `index.html`) is shown as a page, in a sandboxed frame.",
    "**CSV** is shown as a table.",
    "Anything else has a **Download** button.",
  ],
  viewingMcp:
    "From an assistant connected over MCP, `list_files` browses Files (the top level, Task outputs, your folders, " +
    "Agent tools and the Library), `search_files` finds a file by name, `get_file_info` shows one item's details " +
    "(including a Library file's description, workloads and who saved it) and `read_file` reads a text file; " +
    "`list_task_files` and `read_task_file` read one task's workspace. `list_agent_tools` and `get_plugin_status` " +
    "show the plugin downloads and packages and whether each workload is ready. `get_download_url` returns a " +
    "one-hour link (plus a ready-to-run `curl` command) for any of these files, including large or binary ones. " +
    "All of them are read-only. See [MCP server](/docs/mcp).",

  cleanupIntro: "Files can grow large, especially with video. There are five ways things get removed:",
  cleanupHead: ["How", "What it removes"],
  cleanup: [
    ["Deleting a task", "Nothing in Files, unless you tick **Also delete its output files** in the delete dialog, which shows how many files and how much space that is. The same checkbox is on the board's **Clear all** for Done and on the task list's bulk delete. Images pasted or attached to the task are always deleted with it, unless another task still uses them."],
    ["**Clean up deleted tasks' outputs**", "A button in Task outputs that deletes every output folder whose task no longer exists."],
    ["**Settings → Data → File Retention**", "The daily cleanup deletes files and folders older than the chosen period (30 days by default; **Disabled** turns it off). This covers everything in Files, including your own uploads. A folder stays while anything inside it is newer or protected, so a task's older versions go before the task's folder does. You get an email listing what will go first, if file-deletion notifications are on."],
    ["**Settings → Data → Disk Space**", "Nothing in Files. It removes the copies of your repositories that finished tasks worked in, one day after the task's last activity by default. The task, its logs and its files stay, and a follow-up clones the repository again. A copy holding work that was never pushed is kept until you delete the task. **Free Space Now** shows how much you'd get back before removing anything."],
    ["Deleting by hand", "Select and delete. Deleting a folder deletes everything inside it, and frees the disk space straight away."],
  ],
  cleanupProtect:
    "**Protect** a file or folder (from **Actions**, right-click or the shield on its card) to keep it out of every " +
    "automatic clean-up: file retention, deleting a task with its outputs, and cleaning up deleted tasks' outputs all " +
    "skip it. Protecting a folder protects everything inside it, and a folder with anything protected inside is " +
    "never removed by those clean-ups. You can still delete a protected item yourself.",
  cleanupTools:
    "Agent tools are shared by every task, so deleting tasks never removes them; remove them from the Agent tools " +
    "folder or **Settings → Plugins**.",

  troubleshooting: [
    "**A task finished but has no folder in Task outputs.** Coding tasks deliver to a branch or pull request, not to Files. For other workloads, check the task log: the agent has to write its results to `output/` (a video task also needs `output/manifest.json`). If the output went to a bucket, only sidecar files are kept here.",
    "**\"Files can't be added to Task outputs or Agent tools.\"** Those folders are filled by tasks and workers. Upload into the top level or one of your own folders.",
    "**Files disappeared after a while.** File retention removed them. Protect anything you want to keep, or change the period in **Settings → Data**.",
    "**A video won't play.** The browser doesn't support its codec. Download it, or ask the task for an MP4 (H.264) render.",
  ],
};

export function filesDocsMarkdown(origin: string): string {
  const d = FILES_DOC;
  return absoluteLinks(
    mdDoc(
      `# ${d.title}`,
      d.intro,
      "## What's in Files",
      d.layoutIntro,
      mdTable(d.layoutHead, d.layout),
      d.layoutNote,
      "## Task outputs and versions",
      d.outputsIntro,
      mdList(d.outputsPoints),
      "## Selecting, moving and searching",
      d.managingIntro,
      mdList(d.managing),
      "## Viewing files",
      d.viewingIntro,
      mdList(d.viewing),
      d.viewingMcp,
      "## Cleaning up",
      d.cleanupIntro,
      mdTable(d.cleanupHead, d.cleanup),
      d.cleanupProtect,
      d.cleanupTools,
      "## Troubleshooting",
      mdList(d.troubleshooting),
    ),
    origin,
  );
}

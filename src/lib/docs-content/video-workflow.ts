// Content of the /docs/video-workflow page, shared with the MCP get_docs tool. Shown (and
// listed for MCP get_docs) only while the Video plugin is enabled — see src/plugins/video/manifest.ts
// `docsTopics` and src/lib/docs-content/index.ts.
import { absoluteLinks, mdCode, mdDoc, mdList, mdTable } from "./markdown";

export const VIDEO_WORKFLOW_DOC = {
  title: "Video workflow",
  intro:
    "The **Video** workload turns raw footage into edited deliverables — or makes a video from scratch when you have none: a rendered cut, an NLE timeline (Premiere " +
    "Pro XML or Final Cut's FCPXML), subtitles and a transcript, motion-graphics overlays, YouTube metadata and " +
    "thumbnails. It's an optional plugin, off by default.",

  enablingIntro:
    "Open **Settings → Plugins → Video** and download the tools you need under **Tools**, then turn the plugin on. " +
    "**FFmpeg** is required. The rest depend on the kind of video you make: **Speech-to-text** (faster-whisper and a " +
    "Whisper model, `small.en` by default) is for subtitles, transcripts and cutting footage by what people say; " +
    "**Voiceover** (Kokoro, 50+ natural AI voices) reads a script aloud for new narration or to replace an " +
    "existing voiceover; **Motion graphics** (the HyperFrames CLI and a headless Chromium) is for animated titles, " +
    "lower thirds and videos made from scratch. Each agent is told which are installed, and if a task needs one that isn't, it says " +
    "which to download instead of failing silently. See [Workload plugins](/docs/workloads) for where downloads are " +
    "kept. Have your own model files (for example a whisper.cpp `ggml-*.bin`)? Add them in **Files → Agent tools → Library** " +
    "and offer them to the Video workload.",

  creatingIntro:
    "A video task has no Git repos: footage (if any) is uploaded from your computer or comes from a storage connection, " +
    "and results go to the task's Files section or a bucket. On the new-task form, pick the **Video** workload, then:",
  creatingSteps: [
    "**Description**: say what you want made (a rendered cut, subtitles or a transcript, thumbnails, YouTube title/description/chapters, titles and graphics, a Premiere Pro or Final Cut timeline) and how to render it (e.g. vertical for Shorts, 4K, ProRes). The agent produces only what you ask for; with no instructions it delivers an MP4 edit matching the source footage (1080p, 30 fps when there's no footage).",
    "**Creative notes** (optional, under the description): pacing, music, tone, what to keep or cut, brand colours for titles.",
    "**Input files** (optional): drop or paste footage on the description, or use **Attach files** (any format or size). With a storage connection, **Attach files** offers **From computer** or **From remote storage** (files or a whole folder from a bucket), and you can combine both. Either way they land in `input/` before the agent starts. Leave it empty to have the agent create the video from scratch — animated titles, explainers, intros and other motion graphics built with HyperFrames (the Motion graphics download) and ffmpeg.",
    "**Output destination**: local (the task's Files section) or remote (a writable storage connection); see [Storage connections](/docs/storage).",
  ],
  creatingNote:
    "Large renders take a while and use real worker CPU; a second worker keeps renders from queuing behind (or " +
    "blocking) coding tasks. Workers sharing the data volume share one copy of the downloaded tools.",

  manifestIntro:
    "Deliverables get descriptive names taken from the task (e.g. `podcast-intro-teaser.mp4`, not `final.mp4`). A revised render keeps the same name: each run's files are saved as a new version folder (`v1`, `v2`, …) under the task in [Files](/docs/files), so nothing earlier is lost. " +
    "The agent finishes by writing `output/manifest.json`, listing every deliverable it produced:",
  manifestExample:
    `{ "deliverables": [\n  { "file": "podcast-intro-teaser.mp4", "type": "edit", "title": "Podcast intro teaser", "sources": ["input/a.mp4"], "durationSeconds": 312.4 },\n  { "file": "podcast-intro-teaser-timeline.xml", "type": "timeline" },\n  { "file": "podcast-intro-teaser.srt", "type": "subtitles" }\n] }`,
  manifestFieldsHead: ["Field", "Meaning"],
  manifestFields: [
    ["`file`", "Path relative to `output/`. Anything in `output/` not listed here doesn't show up as a reviewable deliverable."],
    ["`type`", "One of `edit`, `timeline`, `graphics`, `subtitles`, `transcript`, `youtube`, `thumbnail`, `other`."],
    ["`title` / `notes`", "Optional — shown next to the file in the task's Files section."],
    ["`sources`", "Which input files it was made from."],
    ["`producedBy`", "For team tasks: which stage made it, so \"Request changes\" on that file resumes from the right stage rather than redoing the whole pipeline."],
  ],

  reviewIntro:
    "With a manifest, the task's output review is per-deliverable rather than all-or-nothing: approve each file on " +
    "its own, or request changes with a comment naming what's wrong. The video is scrubbable and playable right in " +
    "the task view, not just downloadable.",
  reviewApprove: "Once every deliverable is approved, the task moves to Done, the same as any other approved task.",
  reviewChanges:
    "Requesting changes on a file re-queues the task with your comment folded into a new run's context. For a team " +
    "task, it resumes at the earliest stage (in roster order) that produced one of the files you asked to change, " +
    "using the manifest's `producedBy` — not necessarily the whole pipeline from scratch. The new version holds every deliverable, including the ones that didn't change.",

  teamIntro:
    "Turning the plugin on seeds a **Video editing** starter team (created once, on first enable): Transcriber → " +
    "Logger (pauses for your approval of the proposed story) → Editor → Audio cleaner → Graphics → Finisher, each " +
    "stage handing proxies, transcripts, an EDL and rendered intermediates forward through `work/` and writing final " +
    "deliverables to `output/`.",
  teamNote:
    "You don't have to use the starter team — a video task can also run as a single agent, which is a better fit " +
    "for a quick, well-specified edit.",
};

export function videoWorkflowDocsMarkdown(origin: string): string {
  const d = VIDEO_WORKFLOW_DOC;
  return absoluteLinks(
    mdDoc(
      `# ${d.title}`,
      d.intro,
      "## Turning it on",
      d.enablingIntro,
      "## Creating a video task",
      d.creatingIntro,
      mdList(d.creatingSteps),
      d.creatingNote,
      "## The deliverables manifest",
      d.manifestIntro,
      mdCode(d.manifestExample, "json"),
      mdTable(d.manifestFieldsHead, d.manifestFields),
      "## Reviewing deliverables",
      d.reviewIntro,
      d.reviewApprove,
      d.reviewChanges,
      "## The starter team",
      d.teamIntro,
      d.teamNote,
    ),
    origin,
  );
}

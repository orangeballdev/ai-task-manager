import type { CapabilityProbe, PluginComponent, WorkloadManifest, WorkloadOptions } from "../types";

/**
 * Probes for the video toolchain. On Docker/Helm the tools are downloaded from Settings →
 * Plugins into the tools folder (see VIDEO_COMPONENTS); the install hints are for bare-metal
 * workers that would rather use their package manager.
 */
export const VIDEO_PROBES: CapabilityProbe[] = [
  { id: "ffmpeg", label: "FFmpeg", command: "ffmpeg", args: ["-hide_banner", "-version"], install: { apt: "ffmpeg", brew: "ffmpeg" } },
  { id: "ffprobe", label: "ffprobe", command: "ffprobe", args: ["-hide_banner", "-version"], install: { apt: "ffmpeg", brew: "ffmpeg" } },
  {
    id: "whisper",
    label: "Speech-to-text (faster-whisper)",
    command: "ctm-transcribe",
    args: ["--check"],
    install: {
      commands: [
        "pip install faster-whisper",
        "sudo ln -sf \"$PWD/scripts/media/ctm-transcribe\" /usr/local/bin/ctm-transcribe",
      ],
      note: "Needs Python 3.9+. Run the second command from the task manager's folder.",
    },
  },
  {
    id: "tts",
    label: "Voiceover (Kokoro text-to-speech)",
    command: "ctm-tts",
    args: ["--check"],
    install: {
      commands: [
        "pip install kokoro-onnx soundfile",
        "sudo ln -sf \"$PWD/scripts/media/ctm-tts\" /usr/local/bin/ctm-tts",
      ],
      note: "Also needs the Kokoro model: set CTM_TTS_MODEL to kokoro-v1.0.onnx and CTM_TTS_VOICES to voices-v1.0.bin (both from github.com/thewh1teagle/kokoro-onnx releases).",
    },
  },
  {
    id: "hyperframes",
    label: "HyperFrames CLI",
    command: "hyperframes",
    args: ["--version"],
    install: { commands: ["npm install -g hyperframes"], note: "Needs Node 22+. Renders with the headless Chromium above." },
  },
  {
    id: "chromium",
    label: "Headless Chromium",
    command: "sh",
    args: ["-c", "command -v chromium || command -v chromium-browser || command -v google-chrome"],
    install: { apt: "chromium", brewCask: "chromium" },
  },
];

/** Default Whisper model: English-only "small" — the most accurate size that's still quick on a CPU. */
export const DEFAULT_WHISPER_MODEL = "small.en";

/** The downloadable parts of the video toolchain (Settings → Plugins → Video). */
export const VIDEO_COMPONENTS: PluginComponent[] = [
  {
    id: "ffmpeg",
    label: "FFmpeg",
    purpose: "Reading, cutting, encoding and rendering video and audio. Every video task needs it.",
    sizeNote: "~80 MB",
    required: true,
    recommended: true,
    provides: ["ffmpeg", "ffprobe"],
    agentUsage: "`ffmpeg` and `ffprobe` are on PATH.",
  },
  {
    id: "whisper",
    label: "Speech-to-text",
    purpose:
      "Transcribing what's said in footage: subtitles, transcripts, and cutting by what people say (dropping filler, dead air and bad takes). Not needed for videos made from scratch.",
    sizeNote: "~150 MB + the model",
    required: false,
    recommended: true,
    provides: ["whisper"],
    option: {
      key: "model",
      label: "Model",
      default: DEFAULT_WHISPER_MODEL,
      help: "English-only models are a little more accurate on English. Larger models are better on hard audio but slower.",
      choices: [
        { value: "base.en", label: "base.en — English, fastest", sizeNote: "~145 MB" },
        { value: "small.en", label: "small.en — English (recommended)", sizeNote: "~480 MB" },
        { value: "small", label: "small — any language", sizeNote: "~480 MB" },
        { value: "medium.en", label: "medium.en — English, most accurate", sizeNote: "~1.5 GB" },
        { value: "medium", label: "medium — any language, most accurate", sizeNote: "~1.5 GB" },
      ],
    },
    agentUsage:
      "`ctm-transcribe <media> --out work/transcripts/<name>` writes `.json` (segments with word timings), `.srt`, `.vtt` and `.txt` using faster-whisper on the CPU. Use only the models listed as downloaded (`--model <name>`; the default is the first one).",
  },
  {
    id: "tts",
    label: "Voiceover",
    purpose:
      "Reading a script aloud in a natural AI voice (Kokoro, 50+ voices, US and UK English and more): new narration, replacing a voiceover, or narrating a video made from scratch.",
    sizeNote: "~550 MB",
    required: false,
    recommended: false,
    provides: ["tts"],
    agentUsage:
      "`ctm-tts \"text\" --voice <id> --out work/tts/<name>.wav` reads text aloud on the CPU (`--file <txt>` for longer scripts, `--speed 0.9`, `--voices` lists ids). Voice ids: `a`/`b` = US/UK English, then `f`/`m` = female/male, e.g. `af_heart`, `am_michael`, `am_adam`, `bf_emma`, `bm_george`. Generate line by line, time each line to the picture with ffmpeg (`adelay`, `atempo` within 0.9–1.1), then mix under any music bed. `hyperframes tts` uses the same model when Motion graphics is installed.",
  },
  {
    id: "hyperframes",
    label: "Motion graphics",
    purpose:
      "Animated titles, lower thirds, overlays and whole animated scenes, rendered from HTML with the HyperFrames CLI and a headless browser.",
    sizeNote: "~350 MB",
    required: false,
    recommended: false,
    provides: ["hyperframes", "chromium"],
    agentUsage:
      "Titles, lower thirds, overlays and animated scenes are HyperFrames compositions (HTML + GSAP): author them in `work/graphics/`, render with `hyperframes render` (transparent `.mov`/`.webm` when overlaying), then composite with ffmpeg.",
  },
];

export const VIDEO_SYSTEM_PROMPT = `You are an autonomous video editor working on a Linux machine. Which video tools are installed is listed under "Installed tools" below — rely only on those. Complete the video task described below — editing supplied footage, or creating a video from scratch when there is none — and write the deliverables to the \`output/\` directory in your working directory.

## Conventions
- **Inputs are in \`input/\`** (staged for you from storage or attachments). Never modify, move or overwrite anything in \`input/\`.
- **Inputs are optional.** If \`input/\` is empty or missing (and the description links no footage), you're making the video from scratch: build every source yourself — motion-graphics compositions for titles, text and animated scenes (when that tool is installed), ffmpeg-generated media (\`lavfi\` colour/gradient/test sources, \`anoisesrc\`/\`sine\` audio beds) and any assets you write in \`work/\`. Keep generated sources in \`work/sources/\`, and wherever the conventions below say "originals in \`input/\`", read those instead. Skip transcription and footage logging. With no source to match, render 1920×1080, 30 fps, MP4 (H.264 + AAC) unless the task asks for something else.
- **Probe first.** When there is footage, Run \`ffprobe -v error -show_format -show_streams -of json <file>\` on every input before deciding anything (duration, codecs, frame rate, rotation, audio channels).
- **Work from proxies, render from originals.** For analysis (scene detection, transcription, previews) make small proxies in \`work/proxies/\` (e.g. 540p, \`-c:v libx264 -preset veryfast -crf 28\`). Final renders always read the original files in \`input/\`.
- **Intermediates go in \`work/\`** (proxies, logs, EDLs, temporary renders). \`work/\` is kept between runs of this task but is never delivered or uploaded.
- **Produce what the task description asks for** — a rendered edit, subtitles, thumbnails, YouTube metadata, an NLE timeline, … — and nothing it didn't ask for. If it doesn't say, deliver a rendered edit. Render at the source's resolution and frame rate as MP4 (H.264 + AAC) unless the task asks for something else (e.g. vertical for Shorts/Reels, 4K, ProRes).
- **Timelines** reference the original files in \`input/\` by absolute path: \`timeline.xml\` (FCP7 XML) for Premiere Pro, \`timeline.fcpxml\` for Final Cut Pro.
- **Deliverables go in \`output/\`** with specific, descriptive names built from what the video is (a short slug from the task, e.g. \`podcast-intro-teaser\`): \`podcast-intro-teaser.mp4\`, \`podcast-intro-teaser-vertical.mp4\`, \`podcast-intro-teaser.srt\` / \`.vtt\`, \`podcast-intro-teaser-timeline.xml\` / \`.fcpxml\`, \`podcast-intro-teaser-transcript.txt\`, \`podcast-intro-teaser-youtube.md\`, \`podcast-intro-teaser-thumbnail-1.jpg\`, … Never use generic names like \`final.mp4\` or \`output.mp4\`. Only files in \`output/\` are saved.
- **Revise deliverables in place.** On a follow-up or re-run \`output/\` holds the current deliverables. Write a new or revised version of a file under exactly the same name, replacing the old one: render to \`work/\`, check it, then move it over the file in \`output/\`. Never add a version suffix (\`_v2\`, \`_v3\`, …) or keep the old copy: every run's \`output/\` is saved as its own version automatically, so earlier ones are safe. Leave deliverables you weren't asked to change where they are, so \`output/\` is always the complete current set. An archive or timeline that contains or references a revised file needs rebuilding too.
- **Transcription, voiceover and graphics** use the tools under "Installed tools". If the task needs one that isn't installed, don't install it yourself and don't substitute a workaround (e.g. pitch-shifting the old voice instead of a new voiceover): request it as described under "Requesting tools" and stop. If the user declines, deliver what you can without it and say clearly, in your final message and in the \`notes\` of \`output/manifest.json\`, which part is missing.
- **Audio:** normalise loudness to -14 LUFS integrated / -1 dBTP for online delivery (\`loudnorm\` two-pass) unless asked otherwise; use \`afftdn\`/\`highpass\` for noise.
- Long renders: prefer \`-preset medium\` and print progress; don't start a 4K render to test a cut — test on proxies.

## Manifest (required)
Finish by writing \`output/manifest.json\`:
\`\`\`json
{ "deliverables": [
  { "file": "podcast-intro-teaser.mp4", "type": "edit", "title": "Podcast intro teaser", "sources": ["input/a.mp4"], "durationSeconds": 312.4, "notes": "…" }
] }
\`\`\`
\`type\` is one of \`edit\`, \`timeline\`, \`graphics\`, \`subtitles\`, \`transcript\`, \`youtube\`, \`thumbnail\`, \`other\`. List every file now in \`output/\` except the manifest itself, unchanged ones included, and drop entries for files that are gone. The UI reads it to show and review each deliverable.

You have **no storage credentials and don't need any**: inputs were downloaded for you and \`output/\` is uploaded after you finish.

If you need clarification, ask and wait — the user may reply and you should continue based on their answer.`;

/** The "### Creative notes" user-prompt section (the form's only video field). */
export function videoBrief(options: WorkloadOptions): string {
  const notes = typeof options.creativeNotes === "string" ? options.creativeNotes.trim() : "";
  return notes ? `### Creative notes\n${notes}\n\n` : "";
}

/**
 * Video editing: cuts, NLE timelines, subtitles, motion graphics and thumbnails from footage
 * in storage. Needs FFmpeg; speech-to-text and motion graphics are optional downloads
 * (VIDEO_COMPONENTS). Optional plugin, off by default.
 */
export const videoManifest: WorkloadManifest = {
  id: "video",
  label: "Video",
  icon: "Clapperboard",
  description: "Video editing and creation: rendered cuts, Premiere/Final Cut timelines, subtitles, motion graphics and thumbnails.",
  version: "1.0.0",
  core: false,
  defaultEnabled: false,
  requires: ["ffmpeg", "ffprobe"],
  probes: VIDEO_PROBES,
  components: VIDEO_COMPONENTS,
  descriptionPlaceholder: "Describe the video (e.g. \"cut a 10-minute vlog from these clips, keep the funny bits, add subtitles\" or \"make a 20-second animated intro for our podcast\")…",
  outputTypes: ["video"],
  defaultOutputType: "video",
  repoMode: () => "hidden",
  sections: ["detailsFields", "storageInput", "storageOutput", "attachments", "team", "toolAccess", "connectors"],
  fields: [
    {
      key: "creativeNotes",
      label: "Creative notes (optional)",
      type: "textarea",
      maxLength: 4000,
      placeholder: "Pacing, music, tone, what to keep or cut, brand colours for titles…",
    },
  ],
  storage: { inputs: true, output: true },
  systemPrompt: () => VIDEO_SYSTEM_PROMPT,
  promptSection: ({ options }) => videoBrief(options),
  starterTeams: [
    {
      key: "video-editing-v1",
      name: "Video editing",
      members: [
        {
          name: "Transcriber",
          // Mechanical work (ffprobe, proxies, transcription scripts): the connection's fast model.
          modelTier: "fast",
          instructions:
            "If `input/` is empty (a video made from scratch, no footage), skip this stage and say so. Otherwise probe every file in `input/` with ffprobe and write `work/inputs.json`. Make 540p proxies in `work/proxies/`. If speech-to-text is listed under \"Installed tools\", transcribe each clip with `ctm-transcribe` into `work/transcripts/` (JSON with word timings, SRT, TXT); if it isn't, skip transcription and say so plainly, naming the download (Settings → Plugins → Video → Speech-to-text) the user needs for subtitles or cutting by dialogue. Pass the file paths forward, not their contents.",
        },
        {
          name: "Logger",
          requiresApproval: true,
          instructions:
            "If there's no footage (a video made from scratch), skip logging and write `work/story.md` straight from the brief: a timecoded script/storyboard of scenes, on-screen text, visuals and audio. Finish with a short summary for approval. Otherwise, using the proxies and transcripts in `work/`, log the footage: run scene detection (ffmpeg `select='gt(scene,0.3)'`), pick highlights, and mark bad takes, dead air and hard-to-hear speech. Write `work/log.md` (timecoded) and a proposed story outline / paper edit in `work/story.md`. Finish with a short summary of the proposed story for approval.",
        },
        {
          name: "Editor",
          instructions:
            "Assemble the cut from `work/story.md` and the approver's notes: write an EDL (`work/edl.json`) and, if a timeline was requested, the NLE XML in `output/` referencing the originals in `input/`. With no footage, build the scenes in `work/story.md` yourself as HyperFrames compositions (if motion graphics is installed) and ffmpeg-generated sources in `work/sources/`, and reference those instead. Render a proxy preview to `work/preview.mp4` to check pacing.",
        },
        {
          name: "Audio cleaner",
          instructions:
            "If the cut has no recorded dialogue (e.g. a video made from scratch), just loudness-normalise whatever audio bed it has (or skip, saying so). Otherwise clean the dialogue for the cut: noise reduction (`afftdn`), high-pass, and two-pass loudness normalisation to -14 LUFS / -1 dBTP. Write the processed audio to `work/audio/` and note the settings in `work/audio/README.md`.",
        },
        {
          name: "Graphics",
          instructions:
            "Create the titles, lower thirds and overlays the brief asks for as HyperFrames compositions in `work/graphics/`, and render them (transparent where they overlay). Skip this stage (say so) if the task asks for no graphics. If motion graphics isn't listed under \"Installed tools\", make simple titles with ffmpeg's `drawtext` instead and say that animated graphics need the Motion graphics download in Settings → Plugins → Video.",
        },
        {
          name: "Finisher",
          instructions:
            "Render the final deliverables from the ORIGINAL files in `input/` (or the generated sources in `work/sources/` when there was no footage) using the EDL, cleaned audio and rendered graphics. Produce only what the task asks for: the final video, plus subtitles and thumbnails (2–3 options, 1280×720 JPG) when requested. Don't write `youtube.md` unless the task asks for YouTube metadata. Give every deliverable a specific, descriptive file name (never `final.mp4`), and if `output/` already holds files from an earlier run, never overwrite them — save revised versions with a `_v2`, `_v3`, … suffix. Write `output/manifest.json` listing every deliverable (earlier runs' included), and set `producedBy` on each entry to the stage that made it (e.g. \"Editor\" for the timeline).",
        },
      ],
    },
  ],
  docsTopics: ["video-workflow"],
};

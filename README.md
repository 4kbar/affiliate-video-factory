# Affiliate Video Factory

Local-first affiliate video automation built with TypeScript, SQLite, FFmpeg, and Remotion. It includes local reference and footage analysis, editing plans, a reusable vertical composition, automated rendering, and queue-based QA. It has no external AI API integration.

## Requirements

- Node.js 24 and npm
- FFmpeg and FFprobe on `PATH` (or set `FFMPEG_PATH` and `FFPROBE_PATH`)

## Setup

```powershell
npm install
Copy-Item .env.example .env
npm run db:init
```

## Commands

- `npm run dev` — open Remotion Studio
- `npm run build` — bundle the Remotion project
- `npm test` — run unit and integration tests
- `npm run render` — render the sample MP4 to `output/affiliate-product-video.mp4`
- `npm run db:init` — initialize the SQLite database and `video_jobs` table
- `npm run analyze:reference` — extract reference metadata, 10-second sample frames, and a mono WAV into `projects/reference/analysis/`
- `npm run setup:footage-analyzer` — install the pinned local Whisper runtime in `.phase3/`
- `npm run analyze:footage` — analyze every supported video in `projects/raw/`
- `npm run plan:edit` — create a Zod-validated editing plan from the reference profile and the default footage analysis
- `npm run render:planned` — render the selected footage from its Phase 4 plan to `projects/done/IMG_3536-final.mp4`
- `npm run render:planned:audio` — refresh the audio mix using the existing silent video render
- `npm run watch` — watch `projects/raw/`, queue stable video files, and process jobs continuously
- `npm run queue:run` — scan `projects/raw/` and process queued jobs once, waiting for scheduled retries
- `npm run queue:status` — print SQLite job stages, attempts, reports, and errors
- `npm run queue:retry-failed` — reset exhausted jobs and process them again
- `npm run ui` — open the local management dashboard at `http://127.0.0.1:4173`
- `npm run typecheck` — check TypeScript types

## Local management dashboard

Run `npm run ui`, then open `http://127.0.0.1:4173` in a browser on this computer. The dashboard is bound to loopback only and does not expose the project to the network. It shows raw files, reference-profile status, queue progress, QA reports, activity logs, and completed videos. You can upload raw videos, start or stop the folder watcher, process the queue, retry failed jobs, extract reference assets, preview output videos, and download them. Uploaded source files are copied into `projects/raw/`; existing raw footage is not edited.

This UI manages the workflows already implemented in the local pipeline. Reference asset extraction does not generate an AI vision profile, and the dashboard does not provide GPU-cluster controls or AI service integrations.

Video props are in `templates/sample-video.json`. `AffiliateProductVideo` accepts title, subtitle, background color, and accent color props.

The Phase 2 reference analysis is saved in `projects/reference/analysis/reference_profile.json`. The companion `reference_assets.json` records extracted media metadata, frame paths, and the audio analysis file.

Phase 3 needs Python 3.12. The first run downloads the configured Whisper model into `.phase3/models/` if it is not already cached. Audio transcription runs locally. Each raw clip gets an analysis report at `projects/footage_analysis/<clip-name>/footage_analysis.json`; sampled frames and extracted audio are kept beside it. Raw source videos are read-only.

Phase 4 writes `projects/editing_plans/<clip-name>/editing_plan.json`. Pass a different clip folder name with `npm run plan:edit -- <clip-name>`. The plan includes source timestamps, scene-to-reference matches, word-timed subtitle cards, reference-style grading notes, and the requested audio gain. Low-confidence captions are marked for manual review but remain included in the rendered video.

Phase 5 reads the validated `IMG_3536` editing plan, renders the source range as vertical H.264 with timed title and captions, and muxes the original audio with +8 dB gain, peak compression, and an -8 dBFS sample ceiling to preserve headroom through AAC encoding. Use `npm run render:planned:audio` to update only the audio mix after adjusting its processing. The silent intermediate and generated props are stored in ignored `output/`; the final MP4 is written to `projects/done/`. The raw source is SHA-256 checked before rendering and never modified.

Phase 6 adds an SQLite-backed, single-worker queue. The watcher scans supported files directly inside `projects/raw/`, waits until file size and modification time remain stable, then fingerprints the source and queues it once. A job reuses matching footage analysis when available; otherwise it runs the local analyzer, creates a plan, renders to a staging path, and runs FFprobe, full video decode, and decoded-audio peak checks before moving a passing MP4 into `projects/done/`. Failed jobs retry with exponential delays up to `QUEUE_MAX_ATTEMPTS`; `npm run queue:retry-failed` manually resets exhausted jobs. Photos (`.jpg`, `.jpeg`, `.png`) dropped into the same `projects/raw/` folder are recognized by extension and file signature and skip analysis, planning, and rendering: the job only applies the confirmed reference profile's color grade (contrast, saturation, brightness, using the same CSS filter math as the video render, without the caption shades), rotates the pixels upright according to EXIF orientation, and writes `<slug>-<job>-graded.jpg|png` at the original resolution to `projects/done/` after an image QA check. HEIC photos are not supported; export them as JPEG first. QA reports are saved under `projects/qa/<project-slug>/`, and Pino writes structured logs to both the console and `logs/affiliate-video-factory.jsonl`. Configure queue timing in `.env.example` values copied to `.env`.

## Data and media safety

Keep original footage read-only. Temporary render assets stay in ignored `output/`, and completed videos are delivered in `projects/done/`. Local databases and generated media are ignored by Git. Store credentials only in `.env`; never commit it.

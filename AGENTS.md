# Affiliate Video Factory

## Project rules
- Keep this project local-first and compatible with Node.js 24 on Windows.
- Never modify original raw footage; treat all source media as read-only.
- Never commit secrets or expose API keys. Use validated environment variables and `.env.example` placeholders only.
- Do not add CapCut dependencies.
- Keep Remotion package versions aligned and pinned in `package.json`.
- Keep reusable logic in `src/` and video compositions in `remotion/src/`.
- Use Windows-compatible npm scripts and paths.
- Phase 1 excludes AI integrations and unnecessary UI.

import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { basename, join, relative, resolve } from 'node:path';
import { logger } from '../utils/logger.js';
import { editingPlanSchema } from './editing-plan-schema.js';
import { renderStyleFromProfile } from '../reference/reference-state.ts';
import type { RenderStyle } from '../../remotion/src/render-style.ts';

type Word = { start: number; end: number; text: string; probability: number };
type TranscriptSegment = { start: number; end: number; text: string; words?: Word[] };
type FootageAnalysis = {
  source: { path: string; sha256: string };
  media: { durationSeconds: number; audio: { codec: string } };
  transcription: { language: string; segments: TranscriptSegment[]; reviewNotes?: Array<{ start: number; end: number; reason: string }> };
  // Null when no speech was recognized.
  trimRecommendation: { startSeconds: number | null; endSeconds: number | null; durationSeconds: number | null; rationale: string };
  visualSamples?: Array<{ timeSeconds: number; path: string }>;
  sceneReview: { scenes?: Array<{ startSeconds: number; endSeconds: number; label: string; visualDescription: string }>; summary?: string; status?: string; note?: string };
  manualReviewNotes?: Array<{ start: number; end: number; reason: string }>;
};
type SourceRange = { startSeconds: number; endSeconds: number; durationSeconds: number; rationale: string };
type ReferenceProfile = {
  source: { path: string; sha256: string };
  visualStyle?: { colorGrade?: { matchGuidance?: string } };
  textStyle?: {
    spokenCaptions?: { fontStyle?: string; fill?: string; outline?: string; placement?: string };
  };
  contentProfile?: { demonstrationBeats?: Array<{ approximateTimeSeconds: number; description: string }> };
  renderStyle?: unknown;
};

function referenceMatch(label: string, reference: ReferenceProfile): { beat: string; reason: string } {
  const normalized = label.toLowerCase();
  const beats = reference.contentProfile?.demonstrationBeats ?? [];
  const pick = (index: number) => beats[Math.min(index, beats.length - 1)]?.description ?? 'Continuous product demonstration';
  if (normalized.includes('introduce')) return { beat: pick(0), reason: 'Use the reference opening product hero framing while keeping the product from the raw footage visible.' };
  if (normalized.includes('lock') || normalized.includes('unlock')) return { beat: pick(2), reason: 'Match the reference close-up feature demonstration and short caption rhythm.' };
  if (normalized.includes('drawing')) return { beat: pick(1), reason: 'Map the practical drawing use case to the reference presenter-led product explanation.' };
  if (normalized.includes('erase')) return { beat: pick(2), reason: 'Emphasize the demonstrated erase control with a close product view and concise spoken captions.' };
  if (normalized.includes('closing')) return { beat: pick(4), reason: 'Keep the presenter-led close from the reference; avoid extending into the obstructed camera movement.' };
  return { beat: pick(1), reason: 'Use the reference presenter-led demonstration pace and preserve the original product context.' };
}

/**
 * Footage without recognized speech has a null trim recommendation; keep the whole clip instead.
 */
function resolveSourceRange(analysis: FootageAnalysis): SourceRange {
  const trim = analysis.trimRecommendation;
  if (trim.startSeconds !== null && trim.endSeconds !== null && trim.durationSeconds !== null) {
    return { startSeconds: trim.startSeconds, endSeconds: trim.endSeconds, durationSeconds: trim.durationSeconds, rationale: trim.rationale };
  }
  const durationSeconds = Number(analysis.media.durationSeconds.toFixed(3));
  if (!(durationSeconds > 0)) throw new Error('Footage duration is missing; re-run footage analysis.');
  return {
    startSeconds: 0,
    endSeconds: durationSeconds,
    durationSeconds,
    rationale: 'No speech was recognized, so the full source clip is used and no captions are generated.',
  };
}

function buildCaptions(analysis: FootageAnalysis, range: SourceRange, style: RenderStyle) {
  const trimStart = range.startSeconds;
  const trimEnd = range.endSeconds;
  const reviewNotes = [...(analysis.transcription.reviewNotes ?? []), ...(analysis.manualReviewNotes ?? [])];
  const captions: Array<{
    sourceStartSeconds: number; sourceEndSeconds: number; timelineStartSeconds: number; timelineEndSeconds: number;
    text: string; wordCount: number; confidence: number; needsManualReview: boolean; reviewReasons: string[];
  }> = [];

  for (const segment of analysis.transcription.segments) {
    const words = (segment.words ?? []).filter((word) => word.end > trimStart && word.start < trimEnd);
    if (words.length === 0) continue;
    for (const word of words) {
      const start = Math.max(trimStart, word.start);
      const end = Math.min(trimEnd, word.end);
      if (end <= start) continue;
      const overlappingNotes = reviewNotes.filter((note) => note.start < end && note.end > start);
      const lowWordConfidence = word.probability < 0.25;
      const wordText = word.text.trim();
      if (!wordText) continue;
      const reviewReasons = [...new Set([
        ...overlappingNotes.map((note) => note.reason),
        ...(lowWordConfidence ? ['One or more words have low model confidence.'] : []),
      ])];
      captions.push({
        sourceStartSeconds: Number(start.toFixed(3)),
        sourceEndSeconds: Number(end.toFixed(3)),
        timelineStartSeconds: Number((start - trimStart).toFixed(3)),
        timelineEndSeconds: Number((end - trimStart).toFixed(3)),
        text: style.caption.uppercase ? wordText.toLocaleUpperCase('id-ID') : wordText,
        wordCount: 1,
        confidence: Number(word.probability.toFixed(3)),
        needsManualReview: reviewReasons.length > 0,
        reviewReasons,
      });
    }
  }
  return captions;
}

function inferProductTitle(analysis: FootageAnalysis): string {
  const transcript = analysis.transcription.segments.map((segment) => segment.text).join(' ').toLocaleLowerCase('id-ID');
  if (/(holder|hodor|hoder|holder hape|holder hp)/.test(transcript) && /(mobil|hape|hp|api)/.test(transcript)) return 'HOLDER HP MOBIL';
  if (/(handphone|hape|\bhp\b)/.test(transcript)
    && /(mobil|dashboard|kaca|ojol)/.test(transcript)
    && /(nano.?gel|suction|landscape|portrait|getar|holder|tempel)/.test(transcript)) return 'HOLDER HP MOBIL';
  if (/(tablet|papan tulis)/.test(transcript) && /(lcd|tulis)/.test(transcript)) return 'TABLET TULIS LCD';
  const categories: Array<[RegExp, string]> = [
    [/\b(power ?bank)\b/i, 'POWER BANK'],
    [/\b(blender)\b/i, 'BLENDER'],
    [/\b(vacuum|penyedot debu)\b/i, 'VACUUM CLEANER'],
    [/\b(earbuds?|earphone|headset)\b/i, 'EARPHONE'],
    [/\b(skincare|serum|sunscreen)\b/i, 'SKINCARE'],
    [/\b(sepatu|sneakers?)\b/i, 'SEPATU'],
    [/\b(tas|backpack)\b/i, 'TAS'],
  ];
  return categories.find(([pattern]) => pattern.test(transcript))?.[1] ?? 'PRODUK';
}

async function createEditingPlan(slug: string) {
  const footagePath = resolve('projects/footage_analysis', slug, 'footage_analysis.json');
  const referencePath = resolve('projects/reference/analysis/reference_profile.json');
  const footage = JSON.parse(await readFile(footagePath, 'utf8')) as FootageAnalysis;
  const reference = JSON.parse(await readFile(referencePath, 'utf8')) as ReferenceProfile;
  const style = renderStyleFromProfile(reference);
  const spoken = reference.textStyle?.spokenCaptions;
  const trim = resolveSourceRange(footage);
  const { startSeconds: start, endSeconds: end, durationSeconds: duration } = trim;
  const productTitle = inferProductTitle(footage);
  const reviewedScenes = footage.sceneReview?.scenes ?? [];
  const sourceScenes = reviewedScenes.length > 0
    ? reviewedScenes
    : [{
      startSeconds: start,
      endSeconds: end,
      label: 'continuous-source-clip',
      visualDescription: 'One continuous source clip retained without inferred scene cuts; use its transcript and timing as the edit guide.',
    }];
  const scenes = sourceScenes
    .map((scene, index) => ({
      ...scene,
      startSeconds: Math.max(start, scene.startSeconds),
      endSeconds: Math.min(end, scene.endSeconds),
      index,
    }))
    .filter((scene) => scene.endSeconds - scene.startSeconds >= 0.5)
    .map((scene, plannedIndex) => {
      const match = referenceMatch(scene.label, reference);
      return {
        id: `scene-${String(plannedIndex + 1).padStart(2, '0')}`,
        sourceStartSeconds: Number(scene.startSeconds.toFixed(3)),
        sourceEndSeconds: Number(scene.endSeconds.toFixed(3)),
        timelineStartSeconds: Number((scene.startSeconds - start).toFixed(3)),
        timelineEndSeconds: Number((scene.endSeconds - start).toFixed(3)),
        footageBeat: scene.label,
        visualDescription: scene.visualDescription,
        referenceBeat: match.beat,
        matchReason: match.reason,
      };
    });

  const transcriptionReviewNotes = footage.transcription.reviewNotes ?? [];
  const manualNotes = footage.manualReviewNotes ?? [];
  const reviewFlags = [
    ...transcriptionReviewNotes.map((note) => ({ source: 'transcription' as const, startSeconds: note.start, endSeconds: note.end, reason: note.reason })),
    ...manualNotes.map((note) => ({ source: 'manual' as const, startSeconds: note.start, endSeconds: note.end, reason: note.reason })),
    ...footage.transcription.segments.flatMap((segment) => (segment.words ?? [])
      .filter((word) => word.probability < 0.25)
      .map((word) => ({
        source: 'word-confidence' as const,
        startSeconds: word.start,
        endSeconds: word.end,
        reason: `Low word-level confidence for “${word.text.trim()}”.`,
      }))),
  ];
  const plan = {
    schemaVersion: 1 as const,
    createdAt: new Date().toISOString(),
    source: {
      footagePath: footage.source.path,
      footageSha256: footage.source.sha256,
      referencePath: reference.source.path,
      referenceSha256: reference.source.sha256,
    },
    render: { width: 1080 as const, height: 1920 as const, fps: 30, aspectRatio: '9:16' as const },
    sourceRange: { startSeconds: start, endSeconds: end, durationSeconds: duration, rationale: trim.rationale },
    timeline: {
      durationSeconds: duration,
      continuousSourceClip: true,
      scenes,
    },
    productTitle,
    subtitles: {
      language: footage.transcription.language,
      referenceStyle: spoken?.fontStyle && spoken.fill && spoken.outline
        ? `${spoken.fontStyle}; ${spoken.fill} text with ${spoken.outline}; no background box`
        : `${style.caption.fontFamily} ${style.caption.fontSizePx}px, ${style.caption.fillColor} fill, ${style.caption.strokeWidthPx}px ${style.caption.strokeColor} stroke`,
      placement: spoken?.placement ?? `top edge at about ${style.caption.topPercent}% of the frame height`,
      entries: buildCaptions(footage, trim, style),
      holdUntilReviewed: false,
    },
    colorGrade: {
      referenceGuidance: reference.visualStyle?.colorGrade?.matchGuidance ?? 'Follow the confirmed render style from the reference profile.',
      adjustments: [
        `Contrast x${style.grade.contrast}, saturation x${style.grade.saturation}, brightness x${style.grade.brightness} from the reference render style.`,
        `Top shade ${style.grade.shadeTop} and bottom shade ${style.grade.shadeBottom}; keep the product and presenter readable.`,
      ],
    },
    audio: {
      sourceTrack: 'original AAC track from the raw video',
      gainDb: 8 as const,
      clippingCheck: 'Measure true peak after gain; preserve the requested +8 dB and flag clipping for review rather than silently reducing gain.',
    },
    transitions: [],
    reviewFlags,
    manualReviewNotes: manualNotes.map((note) => ({ startSeconds: note.start, endSeconds: note.end, reason: note.reason })),
    constraints: [
      'Keep the raw video read-only; render from the recommended source range.',
      'Transfer only visual style and pacing from the reference; never copy the reference product content into this video.',
      'Render all word-timed captions; preserve low-confidence notes for manual review.',
      'Scene boundaries describe demonstration beats within one continuous shot; do not add cuts at those boundaries.',
    ],
    style,
  };

  const validated = editingPlanSchema.parse(plan);
  const outputDirectory = resolve('projects/editing_plans', slug);
  await mkdir(outputDirectory, { recursive: true });
  const outputPath = join(outputDirectory, 'editing_plan.json');
  await writeFile(outputPath, `${JSON.stringify(validated, null, 2)}\n`, 'utf8');
  return { outputPath, plan: validated };
}

const slug = process.argv[2] ?? 'IMG_3536';
const { outputPath, plan } = await createEditingPlan(slug);
logger.info({
  source: plan.source.footagePath,
  output: relative(resolve('.'), outputPath),
  durationSeconds: plan.timeline.durationSeconds,
  plannedScenes: plan.timeline.scenes.length,
  subtitleCards: plan.subtitles.entries.length,
  subtitleCardsForReview: plan.subtitles.entries.filter((entry) => entry.needsManualReview).length,
  gainDb: plan.audio.gainDb,
}, 'Editing plan created and validated');

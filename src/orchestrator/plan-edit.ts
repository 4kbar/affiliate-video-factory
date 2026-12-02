import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { basename, join, relative, resolve } from 'node:path';
import { logger } from '../utils/logger.js';
import { editingPlanSchema } from './editing-plan-schema.js';

type Word = { start: number; end: number; text: string; probability: number };
type TranscriptSegment = { start: number; end: number; text: string; words?: Word[] };
type FootageAnalysis = {
  source: { path: string; sha256: string };
  media: { durationSeconds: number; audio: { codec: string } };
  transcription: { language: string; segments: TranscriptSegment[]; reviewNotes?: Array<{ start: number; end: number; reason: string }> };
  trimRecommendation: { startSeconds: number; endSeconds: number; durationSeconds: number; rationale: string };
  visualSamples?: Array<{ timeSeconds: number; path: string }>;
  sceneReview: { scenes?: Array<{ startSeconds: number; endSeconds: number; label: string; visualDescription: string }>; summary?: string; status?: string; note?: string };
  manualReviewNotes?: Array<{ start: number; end: number; reason: string }>;
};
type ReferenceProfile = {
  source: { path: string; sha256: string };
  visualStyle: { colorGrade: { matchGuidance: string } };
  textStyle: {
    spokenCaptions: { fontStyle: string; fill: string; outline: string; backgroundBox: boolean; placement: string; typicalWordsPerCard: string };
  };
  contentProfile: { demonstrationBeats: Array<{ approximateTimeSeconds: number; description: string }> };
};

function referenceMatch(label: string, reference: ReferenceProfile): { beat: string; reason: string } {
  const normalized = label.toLowerCase();
  const beats = reference.contentProfile.demonstrationBeats;
  const pick = (index: number) => beats[Math.min(index, beats.length - 1)]?.description ?? 'Continuous product demonstration';
  if (normalized.includes('introduce')) return { beat: pick(0), reason: 'Use the reference opening product hero framing while keeping the product from the raw footage visible.' };
  if (normalized.includes('lock') || normalized.includes('unlock')) return { beat: pick(2), reason: 'Match the reference close-up feature demonstration and short caption rhythm.' };
  if (normalized.includes('drawing')) return { beat: pick(1), reason: 'Map the practical drawing use case to the reference presenter-led product explanation.' };
  if (normalized.includes('erase')) return { beat: pick(2), reason: 'Emphasize the demonstrated erase control with a close product view and concise spoken captions.' };
  if (normalized.includes('closing')) return { beat: pick(4), reason: 'Keep the presenter-led close from the reference; avoid extending into the obstructed camera movement.' };
  return { beat: pick(1), reason: 'Use the reference presenter-led demonstration pace and preserve the original product context.' };
}

function buildCaptions(analysis: FootageAnalysis) {
  const trimStart = analysis.trimRecommendation.startSeconds;
  const trimEnd = analysis.trimRecommendation.endSeconds;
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
        text: wordText.toLocaleUpperCase('id-ID'),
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

function chooseCoverTime(analysis: FootageAnalysis, start: number, end: number, productTitle: string): number {
  const samples = (analysis.visualSamples ?? []).filter((sample) => sample.timeSeconds >= start && sample.timeSeconds <= end);
  if (samples.length === 0) return Number(Math.max(0, (end - start) / 2).toFixed(3));
  const signals = productTitle === 'HOLDER HP MOBIL'
    ? /holder|hodor|hoder|hape|handphone|\bhp\b/i
    : productTitle === 'TABLET TULIS LCD'
      ? /tablet|lcd|tulis|stylus/i
      : new RegExp(productTitle.replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/\\s+/g, '|'), 'i');
  const ranked = samples.map((sample) => {
    const relevantSegments = analysis.transcription.segments.filter((segment) => {
      const nearSpeech = sample.timeSeconds >= segment.start - 2.5 && sample.timeSeconds <= segment.end + 2.5;
      return nearSpeech && signals.test(segment.text);
    });
    const speechScore = relevantSegments.length;
    const mentionCenterDistance = relevantSegments.length
      ? Math.min(...relevantSegments.map((segment) => Math.abs(sample.timeSeconds - ((segment.start + segment.end) / 2))))
      : Number.POSITIVE_INFINITY;
    const middleDistance = Math.abs(sample.timeSeconds - (start + end) / 2);
    return { time: sample.timeSeconds - start, score: speechScore, mentionCenterDistance, middleDistance };
  });
  ranked.sort((a, b) => b.score - a.score || a.mentionCenterDistance - b.mentionCenterDistance || a.middleDistance - b.middleDistance);
  return Number(Math.max(0, ranked[0]!.time).toFixed(3));
}

async function createEditingPlan(slug: string) {
  const footagePath = resolve('projects/footage_analysis', slug, 'footage_analysis.json');
  const referencePath = resolve('projects/reference/analysis/reference_profile.json');
  const footage = JSON.parse(await readFile(footagePath, 'utf8')) as FootageAnalysis;
  const reference = JSON.parse(await readFile(referencePath, 'utf8')) as ReferenceProfile;
  const start = footage.trimRecommendation.startSeconds;
  const end = footage.trimRecommendation.endSeconds;
  const duration = footage.trimRecommendation.durationSeconds;
  const productTitle = inferProductTitle(footage);
  const coverTimeSeconds = chooseCoverTime(footage, start, end, productTitle);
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
    sourceRange: { startSeconds: start, endSeconds: end, durationSeconds: duration, rationale: footage.trimRecommendation.rationale },
    timeline: {
      durationSeconds: duration,
      continuousSourceClip: true,
      scenes,
    },
    productTitle,
    coverTimeSeconds,
    subtitles: {
      language: footage.transcription.language,
      referenceStyle: `${reference.textStyle.spokenCaptions.fontStyle}; ${reference.textStyle.spokenCaptions.fill} uppercase text with ${reference.textStyle.spokenCaptions.outline}; no background box`,
      placement: reference.textStyle.spokenCaptions.placement,
      entries: buildCaptions(footage),
      holdUntilReviewed: true,
    },
    colorGrade: {
      referenceGuidance: reference.visualStyle.colorGrade.matchGuidance,
      adjustments: [
        'Raise contrast moderately while keeping detail in the black tablet screen and shirt shadows.',
        'Increase saturation moderately; retain the raw footage warm skin and yellow shirt without forcing the reference green wall into the scene.',
        'Keep highlights warm and add only a subtle vignette if it does not darken the presenter or tablet controls.',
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
      'The reference demonstrates a phone gimbal while the raw clip demonstrates an LCD writing tablet; transfer only visual style and pacing, never reference product content.',
      'Captions overlapping low-confidence transcript phrases must remain blocked until reviewed.',
      'Scene boundaries describe demonstration beats within one continuous shot; do not add cuts at those boundaries.',
    ],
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
  heldSubtitleCards: plan.subtitles.entries.filter((entry) => entry.needsManualReview).length,
  gainDb: plan.audio.gainDb,
}, 'Editing plan created and validated');

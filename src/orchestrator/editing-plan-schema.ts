import { z } from 'zod';
import { renderStyleSchema } from '../../remotion/src/render-style.ts';

const timeRangeSchema = z.object({
  startSeconds: z.number().nonnegative(),
  endSeconds: z.number().positive(),
}).refine((value) => value.endSeconds > value.startSeconds, 'End time must be after start time');

const sceneSchema = z.object({
  id: z.string().min(1),
  sourceStartSeconds: z.number().nonnegative(),
  sourceEndSeconds: z.number().positive(),
  timelineStartSeconds: z.number().nonnegative(),
  timelineEndSeconds: z.number().positive(),
  footageBeat: z.string().min(1),
  visualDescription: z.string().min(1),
  referenceBeat: z.string().min(1),
  matchReason: z.string().min(1),
}).refine((scene) => scene.sourceEndSeconds > scene.sourceStartSeconds && scene.timelineEndSeconds > scene.timelineStartSeconds);

const subtitleSchema = z.object({
  sourceStartSeconds: z.number().nonnegative(),
  sourceEndSeconds: z.number().positive(),
  timelineStartSeconds: z.number().nonnegative(),
  timelineEndSeconds: z.number().positive(),
  text: z.string().min(1),
  wordCount: z.number().int().min(1).max(3),
  confidence: z.number().min(0).max(1),
  needsManualReview: z.boolean(),
  reviewReasons: z.array(z.string()),
}).refine((caption) => caption.sourceEndSeconds > caption.sourceStartSeconds && caption.timelineEndSeconds > caption.timelineStartSeconds);

export const editingPlanSchema = z.object({
  schemaVersion: z.literal(1),
  createdAt: z.string().datetime(),
  source: z.object({
    footagePath: z.string().min(1),
    footageSha256: z.string().length(64),
    referencePath: z.string().min(1),
    referenceSha256: z.string().length(64),
  }),
  render: z.object({ width: z.literal(1080), height: z.literal(1920), fps: z.number().positive(), aspectRatio: z.literal('9:16') }),
  sourceRange: z.object({
    startSeconds: z.number().nonnegative(),
    endSeconds: z.number().positive(),
    durationSeconds: z.number().positive(),
    rationale: z.string().min(1),
  }).refine((range) => Math.abs((range.endSeconds - range.startSeconds) - range.durationSeconds) < 0.01),
  timeline: z.object({
    durationSeconds: z.number().positive(),
    continuousSourceClip: z.boolean(),
    scenes: z.array(sceneSchema).min(1),
  }),
  // Optional for older saved plans. New plans no longer add text over the video opening.
  openingTitle: z.object({
    startSeconds: z.number().nonnegative(),
    endSeconds: z.number().positive(),
    headline: z.string().min(1),
    supportingLine: z.string().min(1),
    placement: z.string().min(1),
    style: z.string().min(1),
  }).optional(),
  productTitle: z.string().min(1).default('PRODUK'),
  subtitles: z.object({
    language: z.string().min(1),
    referenceStyle: z.string().min(1),
    placement: z.string().min(1),
    // Footage without recognized speech produces a plan with no captions.
    entries: z.array(subtitleSchema),
    holdUntilReviewed: z.boolean(),
  }),
  colorGrade: z.object({
    referenceGuidance: z.string().min(1),
    adjustments: z.array(z.string().min(1)).min(1),
  }),
  audio: z.object({
    sourceTrack: z.string().min(1),
    gainDb: z.literal(8),
    clippingCheck: z.string().min(1),
  }),
  transitions: z.array(z.object({ atSeconds: z.number().nonnegative(), type: z.string().min(1), reason: z.string().min(1) })),
  reviewFlags: z.array(z.object({ source: z.enum(['transcription', 'manual', 'word-confidence']), startSeconds: z.number().nonnegative(), endSeconds: z.number().positive(), reason: z.string().min(1) })),
  manualReviewNotes: z.array(z.object({ startSeconds: z.number().nonnegative(), endSeconds: z.number().positive(), reason: z.string().min(1) })),
  constraints: z.array(z.string().min(1)),
  // Salinan gaya render dari profil referensi saat plan dibuat. Plan lama tanpa field ini memakai tampilan default.
  style: renderStyleSchema.optional(),
}).strict();

export type EditingPlan = z.infer<typeof editingPlanSchema>;

import { z } from 'zod';
import { renderStyleSchema } from './render-style.ts';

export const videoPropsSchema = z.object({
  title: z.string().min(1).default('Affiliate Video Factory'),
  subtitle: z.string().min(1).default('Automated Video Production'),
  backgroundColor: z.string().regex(/^#[0-9a-fA-F]{6}$/).default('#111827'),
  accentColor: z.string().regex(/^#[0-9a-fA-F]{6}$/).default('#38bdf8'),
  videoFile: z.string().min(1).optional(),
  durationSeconds: z.number().positive().default(10),
  sourceFps: z.number().positive().default(30),
  sourceDurationSeconds: z.number().positive().default(10),
  sourceStartSeconds: z.number().nonnegative().default(0),
  sourceEndSeconds: z.number().positive().default(10),
  overlayCaption: z.string().min(1).optional(),
  captions: z.array(z.object({
    startSeconds: z.number().nonnegative(),
    endSeconds: z.number().positive(),
    text: z.string().min(1),
  })).default([]),
  style: renderStyleSchema,
  // Judul pembuka hanya tampil bila style.title.enabled bernilai true.
  openingTitleText: z.string().min(1).optional(),
});

export type VideoProps = z.infer<typeof videoPropsSchema>;

import { z } from 'zod';

/** Font yang tersedia di Windows dan bisa dipakai Chrome headless Remotion tanpa font tambahan. */
export const captionFonts = ['Arial Narrow', 'Arial', 'Impact', 'Bahnschrift', 'Segoe UI', 'Verdana', 'Tahoma', 'Trebuchet MS', 'Calibri'] as const;

const hexColor = z.string().regex(/^#[0-9a-fA-F]{6}$/, 'Gunakan warna hex 6 digit, misalnya #ffffff.');

/**
 * Gaya visual yang benar-benar dipakai saat render. Nilai default sama persis dengan tampilan
 * sebelum fitur ini ada, sehingga profil lama tanpa renderStyle menghasilkan video yang sama.
 */
export const renderStyleSchema = z.object({
  caption: z.object({
    fontFamily: z.enum(captionFonts).default('Arial Narrow'),
    fontSizePx: z.number().int().min(24).max(120).default(48),
    fontWeight: z.number().int().min(400).max(900).default(900),
    fillColor: hexColor.default('#ffffff'),
    strokeColor: hexColor.default('#090909'),
    strokeWidthPx: z.number().min(0).max(12).default(2),
    shadow: z.boolean().default(true),
    topPercent: z.number().min(40).max(90).default(71),
    uppercase: z.boolean().default(true),
  }).prefault({}),
  title: z.object({
    enabled: z.boolean().default(false),
    color: hexColor.default('#ffe12b'),
    fontSizePx: z.number().int().min(32).max(160).default(88),
    topPercent: z.number().min(5).max(60).default(14),
    durationSeconds: z.number().min(0.5).max(10).default(3),
  }).prefault({}),
  grade: z.object({
    contrast: z.number().min(0.8).max(1.4).default(1.08),
    saturation: z.number().min(0.6).max(1.6).default(1.1),
    brightness: z.number().min(0.8).max(1.2).default(1),
    shadeTop: z.number().min(0).max(0.7).default(0.28),
    shadeBottom: z.number().min(0).max(0.7).default(0.16),
  }).prefault({}),
}).prefault({});

export type RenderStyle = z.infer<typeof renderStyleSchema>;

export const defaultRenderStyle = (): RenderStyle => renderStyleSchema.parse({});

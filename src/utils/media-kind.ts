import { open } from 'node:fs/promises';
import path from 'node:path';

export type MediaKind = 'video' | 'image';

export const videoExtensions = new Set(['.mov', '.mp4', '.m4v', '.mkv', '.webm', '.avi']);
export const imageExtensions = new Set(['.jpg', '.jpeg', '.png']);
/** Semua yang boleh diunggah ke projects/raw: video dirender penuh, foto hanya di-color grade. */
export const rawExtensions = new Set([...videoExtensions, ...imageExtensions]);

/** Jenis media dari ekstensi file, atau null bila formatnya tidak didukung. */
export function mediaKindFromName(fileName: string): MediaKind | null {
  const extension = path.extname(fileName).toLowerCase();
  if (videoExtensions.has(extension)) return 'video';
  if (imageExtensions.has(extension)) return 'image';
  return null;
}

/** Format foto dari byte awal file; ekstensi saja tidak membuktikan isinya. */
export function imageFormatFromSignature(head: Buffer): 'jpeg' | 'png' | null {
  if (head.length >= 3 && head[0] === 0xff && head[1] === 0xd8 && head[2] === 0xff) return 'jpeg';
  if (head.length >= 8 && head.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return 'png';
  return null;
}

export async function readImageFormat(filePath: string): Promise<'jpeg' | 'png' | null> {
  const handle = await open(filePath, 'r');
  try {
    const head = Buffer.alloc(8);
    const { bytesRead } = await handle.read(head, 0, 8, 0);
    return imageFormatFromSignature(head.subarray(0, bytesRead));
  } finally {
    await handle.close();
  }
}

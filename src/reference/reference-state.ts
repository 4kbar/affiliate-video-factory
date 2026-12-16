import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { copyFile, mkdir, readFile, readdir, rename, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { defaultRenderStyle, renderStyleSchema, type RenderStyle } from '../../remotion/src/render-style.ts';

export const referenceVideoExtensions = new Set(['.mov', '.mp4', '.m4v', '.mkv', '.webm', '.avi']);

export type ReferencePaths = {
  root: string;
  referenceDirectory: string;
  analysisDirectory: string;
  profilePath: string;
  assetsPath: string;
  fingerprintPath: string;
  historyDirectory: string;
};

export const referencePaths = (root: string): ReferencePaths => {
  const referenceDirectory = path.join(root, 'projects', 'reference');
  const analysisDirectory = path.join(referenceDirectory, 'analysis');
  return {
    root,
    referenceDirectory,
    analysisDirectory,
    profilePath: path.join(analysisDirectory, 'reference_profile.json'),
    assetsPath: path.join(analysisDirectory, 'reference_assets.json'),
    fingerprintPath: path.join(analysisDirectory, 'reference_fingerprint.json'),
    historyDirectory: path.join(analysisDirectory, 'history'),
  };
};

export type ColorStats = { meanLuma: number; lumaStdDev: number; meanSaturation: number; frameCount: number };

export type ReferenceAssetsFile = {
  source?: { path?: string; sha256?: string; sizeBytes?: number };
  media?: { durationSeconds?: number };
  extracted?: { sampledFrames?: Array<{ timeSeconds: number; path: string }> };
  colorStats?: ColorStats | null;
};

export type ReferenceProfileFile = Record<string, any> & {
  source?: { path?: string; sha256?: string; durationSeconds?: number | null; sizeBytes?: number | null };
  renderStyle?: unknown;
};

export type ReferenceState =
  | 'missing'          // tidak ada video di projects/reference
  | 'multiple'         // lebih dari satu video; operator harus menyisakan satu
  | 'needs-assets'     // video baru; frame/audio/warna belum diekstrak
  | 'needs-profile'    // aset siap, tapi gaya render belum dikonfirmasi di dashboard
  | 'ready';

export type ReferenceStatus = {
  state: ReferenceState;
  activeFile: string | null;          // path relatif terhadap root, garis miring '/'
  candidates: string[];
  sha256: string | null;
  assetsSha256: string | null;
  profileSha256: string | null;
  profileHasRenderStyle: boolean;
  archivedProfileAvailable: boolean;
};

const toRelative = (root: string, filePath: string) => path.relative(root, filePath).replaceAll('\\', '/');
const sameHash = (a?: string | null, b?: string | null) => Boolean(a && b && a.toLowerCase() === b.toLowerCase());

export async function readJson<T>(filePath: string): Promise<T | null> {
  try {
    return JSON.parse(await readFile(filePath, 'utf8')) as T;
  } catch {
    return null;
  }
}

/** Menulis lewat file sementara agar pembaca lain tidak pernah melihat JSON setengah jadi. */
export async function writeJsonAtomic(filePath: string, data: unknown): Promise<void> {
  await mkdir(path.dirname(filePath), { recursive: true });
  const temporary = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  await writeFile(temporary, `${JSON.stringify(data, null, 2)}\n`, 'utf8');
  await rename(temporary, filePath);
}

export async function sha256File(filePath: string): Promise<string> {
  const digest = createHash('sha256');
  for await (const chunk of createReadStream(filePath)) digest.update(chunk);
  return digest.digest('hex');
}

/** Video referensi aktif = satu-satunya file video langsung di projects/reference (nama bebas). */
export async function findReferenceCandidates(paths: ReferencePaths): Promise<string[]> {
  const entries = await readdir(paths.referenceDirectory, { withFileTypes: true }).catch(() => []);
  return entries
    .filter((entry) => entry.isFile() && referenceVideoExtensions.has(path.extname(entry.name).toLowerCase()))
    .map((entry) => path.join(paths.referenceDirectory, entry.name))
    .sort();
}

type Fingerprint = { path: string; sizeBytes: number; mtimeMs: number; sha256: string };

/** Hash video referensi, di-cache berdasarkan ukuran dan mtime agar file besar tidak di-hash setiap polling. */
export async function referenceHash(paths: ReferencePaths, absolutePath: string): Promise<string> {
  const info = await stat(absolutePath);
  const relativePath = toRelative(paths.root, absolutePath);
  const cached = await readJson<Fingerprint>(paths.fingerprintPath);
  if (cached && cached.path === relativePath && cached.sizeBytes === info.size && cached.mtimeMs === info.mtimeMs) return cached.sha256;
  const sha256 = await sha256File(absolutePath);
  const after = await stat(absolutePath);
  if (after.size === info.size && after.mtimeMs === info.mtimeMs) {
    await writeJsonAtomic(paths.fingerprintPath, { path: relativePath, sizeBytes: info.size, mtimeMs: info.mtimeMs, sha256 } satisfies Fingerprint);
  }
  return sha256;
}

const archivedProfilePath = (paths: ReferencePaths, sha256: string) => path.join(paths.historyDirectory, sha256.toLowerCase(), 'reference_profile.json');

export async function getReferenceStatus(paths: ReferencePaths): Promise<ReferenceStatus> {
  const candidates = await findReferenceCandidates(paths);
  const profile = await readJson<ReferenceProfileFile>(paths.profilePath);
  const assets = await readJson<ReferenceAssetsFile>(paths.assetsPath);
  const base = {
    candidates: candidates.map((candidate) => toRelative(paths.root, candidate)),
    assetsSha256: assets?.source?.sha256 ?? null,
    profileSha256: profile?.source?.sha256 ?? null,
    profileHasRenderStyle: Boolean(profile?.renderStyle),
  };
  if (candidates.length !== 1) {
    return { ...base, state: candidates.length === 0 ? 'missing' : 'multiple', activeFile: null, sha256: null, archivedProfileAvailable: false };
  }
  const activePath = candidates[0]!;
  const sha256 = await referenceHash(paths, activePath);
  const archivedProfileAvailable = Boolean(await readJson(archivedProfilePath(paths, sha256)));
  let state: ReferenceState = 'ready';
  if (!sameHash(assets?.source?.sha256, sha256)) state = 'needs-assets';
  else if (!sameHash(profile?.source?.sha256, sha256)) state = 'needs-profile';
  return { ...base, state, activeFile: toRelative(paths.root, activePath), sha256, archivedProfileAvailable };
}

/** Simpan profil saat ini ke history/<sha>/ sebelum ditimpa, supaya referensi lama bisa dipakai lagi tanpa konfirmasi ulang. */
export async function archiveCurrentProfile(paths: ReferencePaths): Promise<void> {
  const profile = await readJson<ReferenceProfileFile>(paths.profilePath);
  const sha256 = profile?.source?.sha256;
  if (!sha256) return;
  const destination = archivedProfilePath(paths, sha256);
  await mkdir(path.dirname(destination), { recursive: true });
  await copyFile(paths.profilePath, destination);
}

/** Pulihkan profil dari history bila referensi aktif pernah dikonfirmasi sebelumnya. Mengembalikan true bila dipulihkan. */
export async function restoreArchivedProfile(paths: ReferencePaths, sha256: string, activeFile: string): Promise<boolean> {
  const archived = await readJson<ReferenceProfileFile>(archivedProfilePath(paths, sha256));
  if (!archived) return false;
  await archiveCurrentProfile(paths);
  await writeJsonAtomic(paths.profilePath, { ...archived, source: { ...archived.source, path: activeFile } });
  return true;
}

const clamp = (value: number, min: number, max: number) => Math.min(max, Math.max(min, value));
const round2 = (value: number) => Math.round(value * 100) / 100;

/**
 * Saran color grade dari statistik frame referensi. Heuristik sederhana: referensi yang lebih kontras,
 * lebih jenuh, atau lebih terang menghasilkan penyesuaian yang sedikit lebih kuat. Operator tetap bisa mengubahnya.
 */
export function suggestGrade(stats: ColorStats | null | undefined): RenderStyle['grade'] | null {
  if (!stats || stats.frameCount === 0) return null;
  const base = defaultRenderStyle().grade;
  return {
    contrast: round2(clamp(1 + (stats.lumaStdDev - 0.2) * 1.2, 0.9, 1.3)),
    saturation: round2(clamp(1 + (stats.meanSaturation - 0.3) * 1.5, 0.8, 1.5)),
    brightness: round2(clamp(1 + (stats.meanLuma - 0.45) * 0.5, 0.9, 1.1)),
    shadeTop: base.shadeTop,
    shadeBottom: base.shadeBottom,
  };
}

/** Gaya render efektif dari sebuah profil; profil lama tanpa renderStyle memakai default (tampilan lama). */
export function renderStyleFromProfile(profile: ReferenceProfileFile | null | undefined): RenderStyle {
  const parsed = renderStyleSchema.safeParse(profile?.renderStyle ?? {});
  return parsed.success ? parsed.data : defaultRenderStyle();
}

const describeCaption = (caption: RenderStyle['caption']) => ({
  case: caption.uppercase ? 'uppercase' : 'as spoken',
  fontStyle: `${caption.fontFamily}, weight ${caption.fontWeight}, ${caption.fontSizePx}px`,
  fill: caption.fillColor,
  outline: caption.strokeWidthPx > 0 ? `${caption.strokeWidthPx}px ${caption.strokeColor} stroke${caption.shadow ? ' with a dark drop shadow' : ''}` : (caption.shadow ? 'dark drop shadow only' : 'none'),
  backgroundBox: false,
  alignment: 'center',
  placement: `top edge at about ${caption.topPercent}% of the frame height`,
  typicalWordsPerCard: '1',
});

const describeGrade = (grade: RenderStyle['grade']) =>
  `Contrast x${grade.contrast}, saturation x${grade.saturation}, brightness x${grade.brightness}; top shade ${grade.shadeTop}, bottom shade ${grade.shadeBottom}.`;

/**
 * Profil baru dari konfirmasi operator. Bila referensinya sama dengan profil yang ada, catatan gaya lama
 * (hasil review sebelumnya) dipertahankan dan hanya renderStyle yang diperbarui.
 */
export function buildConfirmedProfile(options: {
  activeFile: string;
  sha256: string;
  assets: ReferenceAssetsFile | null;
  previous: ReferenceProfileFile | null;
  renderStyle: RenderStyle;
  confirmedAt: string;
}): ReferenceProfileFile {
  const { activeFile, sha256, assets, previous, renderStyle, confirmedAt } = options;
  const sameReference = sameHash(previous?.source?.sha256, sha256);
  const measured = assets?.colorStats ?? null;
  const generated = {
    schemaVersion: 2,
    source: {
      path: activeFile,
      sha256,
      durationSeconds: assets?.media?.durationSeconds ?? null,
      sizeBytes: assets?.source?.sizeBytes ?? null,
    },
    analysis: {
      method: 'Semi-automatic: color statistics measured locally from sampled frames; caption, title, and grade confirmed by the operator in the dashboard.',
      frames: assets?.extracted?.sampledFrames ?? [],
      colorStats: measured,
      confirmedAt,
    },
    contentProfile: { demonstrationBeats: [] as Array<{ approximateTimeSeconds: number; description: string }> },
    visualStyle: {
      colorGrade: {
        description: measured
          ? `Measured mean luma ${measured.meanLuma.toFixed(2)}, luma spread ${measured.lumaStdDev.toFixed(2)}, mean saturation ${measured.meanSaturation.toFixed(2)}.`
          : 'No color statistics were measured.',
        matchGuidance: describeGrade(renderStyle.grade),
      },
    },
    textStyle: {
      spokenCaptions: describeCaption(renderStyle.caption),
      openingTitle: renderStyle.title.enabled
        ? { case: 'uppercase', headlineColor: renderStyle.title.color, headlineStyle: `Impact, ${renderStyle.title.fontSizePx}px` }
        : { headlineStyle: 'disabled' },
    },
    renderStyle,
  };
  if (!sameReference || !previous) return generated;
  return {
    ...previous,
    schemaVersion: 2,
    source: { ...previous.source, path: activeFile, sha256 },
    analysis: { ...previous.analysis, colorStats: measured ?? previous.analysis?.colorStats ?? null, confirmedAt },
    visualStyle: {
      ...previous.visualStyle,
      colorGrade: { ...previous.visualStyle?.colorGrade, matchGuidance: describeGrade(renderStyle.grade) },
    },
    textStyle: {
      ...previous.textStyle,
      spokenCaptions: { ...previous.textStyle?.spokenCaptions, ...describeCaption(renderStyle.caption) },
    },
    renderStyle,
  };
}

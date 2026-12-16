import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  archiveCurrentProfile, buildConfirmedProfile, getReferenceStatus, referencePaths, renderStyleFromProfile,
  restoreArchivedProfile, sha256File, suggestGrade,
} from '../src/reference/reference-state.ts';
import { defaultRenderStyle, renderStyleSchema } from '../remotion/src/render-style.ts';
import { editingPlanSchema } from '../src/orchestrator/editing-plan-schema.ts';

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function workspace() {
  const root = mkdtempSync(join(tmpdir(), 'avf-reference-'));
  roots.push(root);
  const paths = referencePaths(root);
  mkdirSync(paths.analysisDirectory, { recursive: true });
  return paths;
}

const writeJson = (filePath: string, data: unknown) => writeFileSync(filePath, JSON.stringify(data));

describe('render style', () => {
  it('defaults reproduce the look rendered before reference styles existed', () => {
    expect(defaultRenderStyle()).toEqual({
      caption: { fontFamily: 'Arial Narrow', fontSizePx: 48, fontWeight: 900, fillColor: '#ffffff', strokeColor: '#090909', strokeWidthPx: 2, shadow: true, topPercent: 71, uppercase: true },
      title: { enabled: false, color: '#ffe12b', fontSizePx: 88, topPercent: 14, durationSeconds: 3 },
      grade: { contrast: 1.08, saturation: 1.1, brightness: 1, shadeTop: 0.28, shadeBottom: 0.16 },
    });
  });

  it('rejects values outside the safe range', () => {
    expect(renderStyleSchema.safeParse({ grade: { contrast: 3 } }).success).toBe(false);
    expect(renderStyleSchema.safeParse({ caption: { fillColor: 'white' } }).success).toBe(false);
  });

  it('falls back to defaults for a profile without renderStyle', () => {
    expect(renderStyleFromProfile({ source: { sha256: 'a' } })).toEqual(defaultRenderStyle());
    expect(renderStyleFromProfile({ renderStyle: { caption: { fontSizePx: 60 } } }).caption.fontSizePx).toBe(60);
  });

  it('accepts a style in editing plans and keeps it optional for older plans', () => {
    expect(editingPlanSchema.shape.style.safeParse(undefined).success).toBe(true);
    expect(editingPlanSchema.shape.style.parse({})?.caption.topPercent).toBe(71);
  });
});

describe('reference status', () => {
  it('reports missing and multiple reference videos', async () => {
    const paths = workspace();
    expect((await getReferenceStatus(paths)).state).toBe('missing');
    writeFileSync(join(paths.referenceDirectory, 'a.mp4'), 'a');
    writeFileSync(join(paths.referenceDirectory, 'b.MOV'), 'b');
    const status = await getReferenceStatus(paths);
    expect(status.state).toBe('multiple');
    expect(status.candidates).toHaveLength(2);
  });

  it('moves from needs-assets to needs-profile to ready as files catch up', async () => {
    const paths = workspace();
    const video = join(paths.referenceDirectory, 'new-reference.mp4');
    writeFileSync(video, 'new reference bytes');
    const sha256 = await sha256File(video);

    writeJson(paths.profilePath, { source: { path: 'projects/reference/old.mp4', sha256: 'OLD' } });
    let status = await getReferenceStatus(paths);
    expect(status).toMatchObject({ state: 'needs-assets', activeFile: 'projects/reference/new-reference.mp4', sha256 });

    writeJson(paths.assetsPath, { source: { sha256 } });
    expect((await getReferenceStatus(paths)).state).toBe('needs-profile');

    // Hash profil lama bisa huruf besar; perbandingan tidak peka huruf.
    writeJson(paths.profilePath, { source: { sha256: sha256.toUpperCase() } });
    status = await getReferenceStatus(paths);
    expect(status.state).toBe('ready');
  });

  it('caches the hash by size and mtime', async () => {
    const paths = workspace();
    const video = join(paths.referenceDirectory, 'ref.mp4');
    writeFileSync(video, 'abc');
    const first = await getReferenceStatus(paths);
    const fingerprint = JSON.parse(readFileSync(paths.fingerprintPath, 'utf8'));
    expect(fingerprint).toMatchObject({ path: 'projects/reference/ref.mp4', sha256: first.sha256 });
  });
});

describe('profile history', () => {
  it('restores a previously confirmed profile when an old reference returns', async () => {
    const paths = workspace();
    const style = renderStyleSchema.parse({ caption: { fillColor: '#ff0000' } });
    writeJson(paths.profilePath, { source: { path: 'projects/reference/a.mp4', sha256: 'aaa' }, renderStyle: style });
    await archiveCurrentProfile(paths);
    writeJson(paths.profilePath, { source: { path: 'projects/reference/b.mp4', sha256: 'bbb' } });

    expect(await restoreArchivedProfile(paths, 'AAA', 'projects/reference/a-renamed.mp4')).toBe(true);
    const restored = JSON.parse(readFileSync(paths.profilePath, 'utf8'));
    expect(restored.source).toMatchObject({ sha256: 'aaa', path: 'projects/reference/a-renamed.mp4' });
    expect(restored.renderStyle.caption.fillColor).toBe('#ff0000');
    // Profil yang tergantikan ikut diarsipkan.
    expect(await restoreArchivedProfile(paths, 'bbb', 'projects/reference/b.mp4')).toBe(true);
    expect(await restoreArchivedProfile(paths, 'ccc', 'projects/reference/c.mp4')).toBe(false);
  });
});

describe('confirmed profile', () => {
  const assets = { source: { sha256: 'new', sizeBytes: 10 }, media: { durationSeconds: 12 }, extracted: { sampledFrames: [{ timeSeconds: 0, path: 'f.jpg' }] }, colorStats: { meanLuma: 0.4, lumaStdDev: 0.25, meanSaturation: 0.35, frameCount: 1 } };

  it('builds a fresh profile for a new reference', () => {
    const renderStyle = defaultRenderStyle();
    const profile = buildConfirmedProfile({ activeFile: 'projects/reference/new.mp4', sha256: 'new', assets, previous: { source: { sha256: 'old' }, contentProfile: { subject: 'old product' } }, renderStyle, confirmedAt: '2026-12-16T00:00:00.000Z' });
    expect(profile.source).toMatchObject({ path: 'projects/reference/new.mp4', sha256: 'new', durationSeconds: 12 });
    expect(profile.renderStyle).toEqual(renderStyle);
    expect(profile.contentProfile).toEqual({ demonstrationBeats: [] });
    expect(profile.textStyle.spokenCaptions.fill).toBe('#ffffff');
  });

  it('keeps earlier review notes when re-confirming the same reference', () => {
    const renderStyle = renderStyleSchema.parse({ caption: { fontSizePx: 56 } });
    const previous = { source: { path: 'projects/reference/ref.mp4', sha256: 'NEW' }, contentProfile: { subject: 'gimbal demo' }, visualStyle: { background: 'green wall' } };
    const profile = buildConfirmedProfile({ activeFile: 'projects/reference/ref.mp4', sha256: 'new', assets, previous, renderStyle, confirmedAt: '2026-12-16T00:00:00.000Z' });
    expect(profile.contentProfile).toEqual({ subject: 'gimbal demo' });
    expect(profile.visualStyle.background).toBe('green wall');
    expect(renderStyleFromProfile(profile).caption.fontSizePx).toBe(56);
  });

  it('suggests a stronger grade for a punchier reference, within safe bounds', () => {
    const flat = suggestGrade({ meanLuma: 0.45, lumaStdDev: 0.2, meanSaturation: 0.3, frameCount: 3 })!;
    const punchy = suggestGrade({ meanLuma: 0.45, lumaStdDev: 0.35, meanSaturation: 0.6, frameCount: 3 })!;
    expect(flat).toMatchObject({ contrast: 1, saturation: 1, brightness: 1 });
    expect(punchy.contrast).toBeGreaterThan(flat.contrast);
    expect(punchy.saturation).toBeLessThanOrEqual(1.5);
    expect(suggestGrade(null)).toBeNull();
  });
});

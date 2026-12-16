import React from 'react';
import { AbsoluteFill, OffthreadVideo, Sequence, interpolate, staticFile, useCurrentFrame, useVideoConfig } from 'remotion';
import type { VideoProps } from './video-props.ts';
import { renderStyleSchema, type RenderStyle } from './render-style.ts';

export const AffiliateProductVideo: React.FC<VideoProps> = (props) => {
  const frame = useCurrentFrame();
  const { fps } = useVideoConfig();
  const pulse = 1 + Math.sin((frame / fps) * Math.PI * 2) * 0.018;
  const trimBefore = Math.round(props.sourceStartSeconds * props.sourceFps);
  const trimAfter = Math.round(props.sourceEndSeconds * props.sourceFps);
  // Props dari CLI belum tentu melewati default schema; parse ulang agar gaya selalu lengkap.
  const style = renderStyleSchema.parse(props.style ?? {});
  const { grade } = style;

  return (
    <AbsoluteFill style={{ backgroundColor: props.backgroundColor, color: '#f8fafc', fontFamily: 'Arial, sans-serif' }}>
      {props.videoFile ? (
        <>
          <OffthreadVideo
            src={staticFile(props.videoFile)}
            trimBefore={trimBefore}
            trimAfter={trimAfter}
            muted
            style={{ width: '100%', height: '100%', objectFit: 'cover', filter: gradeFilter(grade) }}
          />
          <AbsoluteFill style={{ pointerEvents: 'none', background: `linear-gradient(180deg, rgba(8,7,5,${grade.shadeTop}) 0%, transparent 18%, transparent 61%, rgba(5,4,3,${grade.shadeBottom}) 100%)` }} />

          {props.captions.map((caption, index) => (
            <Sequence key={`${caption.startSeconds}-${index}`} from={Math.max(0, Math.round(caption.startSeconds * fps))} durationInFrames={Math.max(1, Math.round((caption.endSeconds - caption.startSeconds) * fps))}>
              <Caption text={caption.text} style={style.caption} />
            </Sequence>
          ))}
          {props.overlayCaption ? <Caption text={props.overlayCaption} style={style.caption} /> : null}
          {style.title.enabled && props.openingTitleText ? (
            <Sequence durationInFrames={Math.max(1, Math.round(style.title.durationSeconds * fps))}>
              <OpeningTitle text={props.openingTitleText} style={style.title} />
            </Sequence>
          ) : null}
        </>
      ) : (
        <div style={{ width: '100%', height: '100%', display: 'flex', textAlign: 'center', padding: 80, boxSizing: 'border-box', flexDirection: 'column', justifyContent: 'center', alignItems: 'center', transform: `scale(${pulse})` }}>
          <div style={{ width: 112, height: 8, backgroundColor: props.accentColor, margin: '0 auto 48px', borderRadius: 8 }} />
          <h1 style={{ fontSize: 88, lineHeight: 1.12, margin: 0, fontWeight: 800 }}>{props.title}</h1>
          <p style={{ color: '#cbd5e1', fontSize: 40, marginTop: 32 }}>{props.subtitle}</p>
        </div>
      )}
    </AbsoluteFill>
  );
};

/** Dengan brightness = 1 hasilnya sama dengan nilai lama 'contrast(1.08) saturate(1.1)'. */
const gradeFilter = (grade: RenderStyle['grade']) =>
  `contrast(${grade.contrast}) saturate(${grade.saturation})${grade.brightness === 1 ? '' : ` brightness(${grade.brightness})`}`;

const OpeningTitle: React.FC<{ text: string; style: RenderStyle['title'] }> = ({ text, style }) => {
  const frame = useCurrentFrame();
  const opacity = interpolate(frame, [0, 6], [0, 1], { extrapolateLeft: 'clamp', extrapolateRight: 'clamp' });
  return (
    <div style={{ position: 'absolute', left: 60, right: 60, top: `${style.topPercent}%`, textAlign: 'center', opacity, fontFamily: 'Impact, Arial Narrow, Arial, sans-serif', fontSize: style.fontSizePx, lineHeight: 1.02, color: style.color, WebkitTextStroke: '3px #090909', paintOrder: 'stroke fill', textShadow: '0 4px 10px rgba(0,0,0,0.9)' }}>
      {text}
    </div>
  );
};

const Caption: React.FC<{ text: string; style: RenderStyle['caption'] }> = ({ text, style }) => {
  const frame = useCurrentFrame();
  const opacity = interpolate(frame, [0, 3], [0, 1], { extrapolateLeft: 'clamp', extrapolateRight: 'clamp' });
  const y = interpolate(frame, [0, 4], [10, 0], { extrapolateLeft: 'clamp', extrapolateRight: 'clamp' });
  return (
    <div style={{ position: 'absolute', left: 72, right: 72, top: `${style.topPercent}%`, textAlign: 'center', opacity, translate: `0 ${y}px`, fontFamily: `${style.fontFamily}, Arial Narrow, Arial, sans-serif`, fontSize: style.fontSizePx, lineHeight: 1.04, fontWeight: style.fontWeight, color: style.fillColor, letterSpacing: 0.3, WebkitTextStroke: `${style.strokeWidthPx}px ${style.strokeColor}`, paintOrder: 'stroke fill', textShadow: style.shadow ? '0 3px 7px rgba(0,0,0,0.95)' : 'none' }}>
      {text}
    </div>
  );
};

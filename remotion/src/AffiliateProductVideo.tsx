import React from 'react';
import { AbsoluteFill, OffthreadVideo, Sequence, interpolate, staticFile, useCurrentFrame, useVideoConfig } from 'remotion';
import type { VideoProps } from './video-props.ts';

export const AffiliateProductVideo: React.FC<VideoProps> = (props) => {
  const frame = useCurrentFrame();
  const { fps } = useVideoConfig();
  const pulse = 1 + Math.sin((frame / fps) * Math.PI * 2) * 0.018;
  const trimBefore = Math.round(props.sourceStartSeconds * props.sourceFps);
  const trimAfter = Math.round(props.sourceEndSeconds * props.sourceFps);

  return (
    <AbsoluteFill style={{ backgroundColor: props.backgroundColor, color: '#f8fafc', fontFamily: 'Arial, sans-serif' }}>
      {props.videoFile ? (
        <>
          <OffthreadVideo
            src={staticFile(props.videoFile)}
            trimBefore={trimBefore}
            trimAfter={trimAfter}
            muted
            style={{ width: '100%', height: '100%', objectFit: 'cover', filter: 'contrast(1.08) saturate(1.1)' }}
          />
          <AbsoluteFill style={{ pointerEvents: 'none', background: 'linear-gradient(180deg, rgba(8,7,5,0.28) 0%, transparent 18%, transparent 61%, rgba(5,4,3,0.16) 100%)' }} />

          {props.captions.map((caption, index) => (
            <Sequence key={`${caption.startSeconds}-${index}`} from={Math.max(0, Math.round(caption.startSeconds * fps))} durationInFrames={Math.max(1, Math.round((caption.endSeconds - caption.startSeconds) * fps))}>
              <Caption text={caption.text} />
            </Sequence>
          ))}
          {props.overlayCaption ? <Caption text={props.overlayCaption} /> : null}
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

const Caption: React.FC<{ text: string }> = ({ text }) => {
  const frame = useCurrentFrame();
  const opacity = interpolate(frame, [0, 3], [0, 1], { extrapolateLeft: 'clamp', extrapolateRight: 'clamp' });
  const y = interpolate(frame, [0, 4], [10, 0], { extrapolateLeft: 'clamp', extrapolateRight: 'clamp' });
  return (
    <div style={{ position: 'absolute', left: 72, right: 72, top: '71%', textAlign: 'center', opacity, translate: `0 ${y}px`, fontFamily: 'Arial Narrow, Arial, sans-serif', fontSize: 48, lineHeight: 1.04, fontWeight: 900, color: '#fff', letterSpacing: 0.3, WebkitTextStroke: '2px #090909', paintOrder: 'stroke fill', textShadow: '0 3px 7px rgba(0,0,0,0.95)' }}>
      {text}
    </div>
  );
};

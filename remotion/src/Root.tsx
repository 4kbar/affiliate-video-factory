import React from 'react';
import { Composition } from 'remotion';
import { AffiliateProductVideo } from './AffiliateProductVideo.tsx';
import { videoPropsSchema } from './video-props.ts';

export const RemotionRoot: React.FC = () => (
  <>
    <Composition
      id="AffiliateProductVideo"
      component={AffiliateProductVideo}
      durationInFrames={300}
      fps={30}
      width={1080}
      height={1920}
      schema={videoPropsSchema}
      defaultProps={videoPropsSchema.parse({})}
      calculateMetadata={({ props }) => ({
        durationInFrames: Math.ceil(props.durationSeconds * 30),
        fps: 30,
        width: 1080,
        height: 1920,
      })}
    />
  </>
);

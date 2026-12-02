import React from 'react';
import { Composition, Still } from 'remotion';
import { AffiliateProductVideo } from './AffiliateProductVideo.tsx';
import { videoPropsSchema } from './video-props.ts';
import { AffiliateProductCover, coverPropsSchema } from './AffiliateProductCover.tsx';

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
    <Still
      id="AffiliateProductCover"
      component={AffiliateProductCover}
      width={1080}
      height={1920}
      schema={coverPropsSchema}
      defaultProps={coverPropsSchema.parse({})}
    />
  </>
);

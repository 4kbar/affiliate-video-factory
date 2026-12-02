import React from 'react';
import { AbsoluteFill, Img, staticFile } from 'remotion';
import { z } from 'zod';

export const coverPropsSchema = z.object({
  frameFile: z.string().min(1).default('cover-frame.jpg'),
  productTitle: z.string().min(1).default('PRODUK'),
});

export type CoverProps = z.infer<typeof coverPropsSchema>;

export const AffiliateProductCover: React.FC<CoverProps> = ({ frameFile, productTitle }) => (
  <AbsoluteFill style={{ backgroundColor: '#080b10', fontFamily: 'Arial, sans-serif' }}>
    <Img src={staticFile(frameFile)} style={{ width: '100%', height: '100%', objectFit: 'cover' }} />
    <AbsoluteFill style={{ background: 'linear-gradient(180deg, rgba(0,0,0,0.68) 0%, rgba(0,0,0,0.08) 30%, transparent 56%, rgba(0,0,0,0.2) 100%)' }} />
    <div style={{ position: 'absolute', top: 92, left: 54, right: 54, textAlign: 'center' }}>
      <div style={{ display: 'inline-block', maxWidth: '100%', padding: '18px 24px', border: '1px solid rgba(255,255,255,0.22)', borderRadius: 18, backgroundColor: 'rgba(9,13,20,0.72)', boxShadow: '0 8px 28px rgba(0,0,0,0.32)' }}>
        <div style={{ color: '#ffe12b', fontSize: 64, lineHeight: 1.05, fontWeight: 900, letterSpacing: -1.2, overflowWrap: 'anywhere', textShadow: '0 3px 10px rgba(0,0,0,0.72)' }}>{productTitle.toLocaleUpperCase('id-ID')}</div>
      </div>
    </div>
  </AbsoluteFill>
);

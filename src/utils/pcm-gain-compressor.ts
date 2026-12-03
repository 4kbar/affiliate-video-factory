export type PcmGainResult = {
  readonly peakDbfs: number;
  readonly rmsDbfs: number;
  readonly wav: Buffer;
};

export const measurePcm16Wav = (wav: Buffer): PcmGainResult => {
  if (wav.toString('ascii', 0, 4) !== 'RIFF' || wav.toString('ascii', 8, 12) !== 'WAVE') {
    throw new Error('Expected a RIFF/WAVE audio file.');
  }
  let offset = 12;
  let dataOffset = -1;
  let dataLength = 0;
  while (offset + 8 <= wav.length) {
    const id = wav.toString('ascii', offset, offset + 4);
    const size = wav.readUInt32LE(offset + 4);
    if (id === 'data') {
      dataOffset = offset + 8;
      dataLength = size;
      break;
    }
    offset += 8 + size + (size % 2);
  }
  if (dataOffset < 0 || dataLength <= 0 || dataOffset + dataLength > wav.length) {
    throw new Error('Could not locate valid PCM sample data in the WAV file.');
  }
  const count = Math.floor(dataLength / 2);
  let peak = 0;
  let squaredSum = 0;
  for (let index = 0; index < count; index += 1) {
    const sample = wav.readInt16LE(dataOffset + index * 2) / 32768;
    peak = Math.max(peak, Math.abs(sample));
    squaredSum += sample * sample;
  }
  return {
    peakDbfs: 20 * Math.log10(Math.max(peak, Number.EPSILON)),
    rmsDbfs: 20 * Math.log10(Math.max(Math.sqrt(squaredSum / count), Number.EPSILON)),
    wav,
  };
};

/** Applies requested gain, compresses only over-threshold peaks, and writes back into a PCM16 WAV buffer. */
export const applyPcm16WavGainWithPeakCompression = (
  wav: Buffer,
  options: { readonly gainDb: number; readonly sampleRate: number; readonly channels: number },
): PcmGainResult => {
  if (wav.toString('ascii', 0, 4) !== 'RIFF' || wav.toString('ascii', 8, 12) !== 'WAVE') {
    throw new Error('Expected a RIFF/WAVE audio file.');
  }

  let offset = 12;
  let dataOffset = -1;
  let dataLength = 0;
  while (offset + 8 <= wav.length) {
    const id = wav.toString('ascii', offset, offset + 4);
    const size = wav.readUInt32LE(offset + 4);
    if (id === 'fmt ') {
      const format = wav.readUInt16LE(offset + 8);
      const channels = wav.readUInt16LE(offset + 10);
      const sampleRate = wav.readUInt32LE(offset + 12);
      const bitsPerSample = wav.readUInt16LE(offset + 22);
      if (format !== 1 || channels !== options.channels || sampleRate !== options.sampleRate || bitsPerSample !== 16) {
        throw new Error(`Unsupported PCM format (format=${format}, channels=${channels}, rate=${sampleRate}, bits=${bitsPerSample}).`);
      }
    }
    if (id === 'data') {
      dataOffset = offset + 8;
      dataLength = size;
      break;
    }
    offset += 8 + size + (size % 2);
  }

  if (dataOffset < 0 || dataLength <= 0 || dataOffset + dataLength > wav.length) {
    throw new Error('Could not locate valid PCM sample data in the WAV file.');
  }

  const output = Buffer.from(wav);
  const sampleCount = Math.floor(dataLength / 2);
  const frameCount = Math.floor(sampleCount / options.channels);
  const inputGain = 10 ** (options.gainDb / 20);
  // Keep extra headroom for inter-sample peaks introduced by AAC encoding.
  const threshold = 10 ** (-8 / 20);
  const ceiling = 10 ** (-8 / 20);
  const ratio = 12;
  const attackCoefficient = Math.exp(-1 / (options.sampleRate * 0.001));
  const releaseCoefficient = Math.exp(-1 / (options.sampleRate * 0.08));
  let envelope = 0;
  let peak = 0;
  let squaredSum = 0;

  for (let frame = 0; frame < frameCount; frame += 1) {
    const firstSampleOffset = dataOffset + frame * options.channels * 2;
    let framePeak = 0;
    for (let channel = 0; channel < options.channels; channel += 1) {
      framePeak = Math.max(framePeak, Math.abs(wav.readInt16LE(firstSampleOffset + channel * 2) / 32768) * inputGain);
    }

    const coefficient = framePeak > envelope ? attackCoefficient : releaseCoefficient;
    envelope = coefficient * envelope + (1 - coefficient) * framePeak;
    const compressedEnvelope = envelope > threshold
      ? threshold * ((envelope / threshold) ** (1 / ratio))
      : envelope;
    const compressionGain = envelope > 0 ? compressedEnvelope / envelope : 1;

    for (let channel = 0; channel < options.channels; channel += 1) {
      const sampleOffset = firstSampleOffset + channel * 2;
      const input = wav.readInt16LE(sampleOffset) / 32768;
      const processed = Math.max(-ceiling, Math.min(ceiling, input * inputGain * compressionGain));
      output.writeInt16LE(Math.round(processed * 32767), sampleOffset);
      peak = Math.max(peak, Math.abs(processed));
      squaredSum += processed * processed;
    }
  }

  return {
    peakDbfs: 20 * Math.log10(Math.max(peak, Number.EPSILON)),
    rmsDbfs: 20 * Math.log10(Math.max(Math.sqrt(squaredSum / (frameCount * options.channels)), Number.EPSILON)),
    wav: output,
  };
};

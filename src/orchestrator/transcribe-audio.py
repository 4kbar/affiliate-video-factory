import json
import os
import sys
from faster_whisper import WhisperModel

audio_path, model_directory, model_name = sys.argv[1:4]
model_source = sys.argv[4] if len(sys.argv) > 4 and sys.argv[4] else model_name
os.makedirs(model_directory, exist_ok=True)
model = WhisperModel(
    model_source,
    device="cpu",
    compute_type="int8",
    cpu_threads=max(2, (os.cpu_count() or 4) - 1),
    download_root=model_directory,
)
segments, info = model.transcribe(
    audio_path,
    language=None,
    beam_size=5,
    vad_filter=True,
    vad_parameters={"min_silence_duration_ms": 350, "speech_pad_ms": 250},
    word_timestamps=True,
    condition_on_previous_text=False,
)
result = {
    "language": info.language,
    "languageProbability": info.language_probability,
    "segments": [],
}
for segment in segments:
    result["segments"].append({
        "start": segment.start,
        "end": segment.end,
        "text": segment.text.strip(),
        "averageLogProbability": segment.avg_logprob,
        "noSpeechProbability": segment.no_speech_prob,
        "words": [
            {"start": word.start, "end": word.end, "text": word.word.strip(), "probability": word.probability}
            for word in (segment.words or [])
        ],
    })
print(json.dumps(result, ensure_ascii=False))

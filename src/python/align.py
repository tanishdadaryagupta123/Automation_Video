"""faster-whisper word-timestamp worker.

Reads one JSON job from stdin, transcribes each narration line, and writes word
timings back on stdout. One process handles every line so the model loads once.

Each line is transcribed from its *own* clip rather than from the concatenated
track. Short clips keep Whisper from drifting, the known line text is passed as
`initial_prompt` to bias recognition toward the script, and the resulting times
are offset by where the line sits in the full narration.

Audio is decoded here with soundfile and handed to faster-whisper as a numpy
array, deliberately bypassing its built-in PyAV decode path: faster-whisper 1.2.x
calls `av.open(..., metadata_errors=...)`, which PyAV 19 removed. Passing samples
directly sidesteps that version coupling entirely.

Callers must supply 16 kHz mono wavs (ffmpeg does the resampling upstream, where
the resampler is better than anything available here without scipy).

Input:
  {
    "model": "base.en",
    "lines": [{"id": "L01", "file": "/path/L01.16k.wav", "start": 0.0, "text": "..."}]
  }

Output:
  {"ok": true, "lines": [{"id": "L01", "words": [{"text": "You", "start": 0.0, "end": 0.18}]}]}
  {"ok": false, "error": "..."}
"""

from __future__ import annotations

import json
import sys

WHISPER_SAMPLE_RATE = 16000


def use_utf8_io() -> None:
    """Force UTF-8 on stdin/stdout.

    On Windows Python defaults these to the locale encoding (cp1252), which
    corrupts non-Latin script into unpaired surrogates. Script text is passed in
    as an ASR prompt and transcribed words come back out, so both directions
    need it.
    """
    for stream in (sys.stdin, sys.stdout):
        reconfigure = getattr(stream, "reconfigure", None)
        if reconfigure is not None:
            reconfigure(encoding="utf-8", errors="strict")


def fail(message: str) -> None:
    json.dump({"ok": False, "error": message}, sys.stdout, ensure_ascii=False)
    sys.stdout.flush()
    raise SystemExit(1)


def load_mono_16k(path: str):
    """Read a wav as float32 mono, asserting the expected sample rate."""
    import numpy as np
    import soundfile as sf

    samples, sample_rate = sf.read(path, dtype="float32", always_2d=False)

    if samples.ndim > 1:
        samples = samples.mean(axis=1)

    if sample_rate != WHISPER_SAMPLE_RATE:
        raise ValueError(
            f"{path} is {sample_rate} Hz; expected {WHISPER_SAMPLE_RATE} Hz "
            "(the caller should resample with ffmpeg first)"
        )

    return np.ascontiguousarray(samples, dtype="float32")


def main() -> None:
    use_utf8_io()

    try:
        job = json.load(sys.stdin)
    except Exception as exc:
        fail(f"could not parse job json: {exc}")

    lines = job.get("lines") or []
    if not lines:
        fail("job contains no lines")

    try:
        from faster_whisper import WhisperModel
    except Exception as exc:
        fail(f"faster-whisper not installed ({exc}); run: npm run setup")

    model_name = job.get("model") or "base.en"
    language = job.get("language") or "en"

    # The ".en" models are English-only and silently mis-transcribe anything
    # else, so refuse the combination rather than emit nonsense timings.
    if model_name.endswith(".en") and language != "en":
        fail(
            f"model {model_name} is English-only but language is '{language}'; "
            "use a multilingual model such as 'base'"
        )

    try:
        # int8 on CPU is several times faster than float32, with no meaningful
        # accuracy loss for word timings on clean synthetic speech.
        model = WhisperModel(model_name, device="cpu", compute_type="int8")
    except Exception as exc:
        fail(f"could not load whisper model {model_name}: {exc}")

    out_lines = []

    for line in lines:
        offset = float(line.get("start") or 0.0)
        prompt = (line.get("text") or "").strip() or None

        try:
            audio = load_mono_16k(line["file"])
        except Exception as exc:
            fail(f"could not read audio for {line.get('id')}: {exc}")

        try:
            segments, _info = model.transcribe(
                audio,
                language=language,
                word_timestamps=True,
                initial_prompt=prompt,
                beam_size=1,
                vad_filter=False,
                condition_on_previous_text=False,
            )
        except Exception as exc:
            fail(f"transcription failed for {line.get('id')}: {exc}")

        words = []
        for segment in segments:
            for word in segment.words or []:
                text = (word.word or "").strip()
                if not text:
                    continue
                words.append(
                    {
                        "text": text,
                        "start": float(word.start) + offset,
                        "end": float(word.end) + offset,
                    }
                )

        out_lines.append({"id": line.get("id"), "words": words})

    json.dump({"ok": True, "lines": out_lines}, sys.stdout, ensure_ascii=False)
    sys.stdout.flush()


if __name__ == "__main__":
    main()

"""Kokoro-82M (ONNX) text-to-speech worker.

Reads one JSON job from stdin and writes one JSON result to stdout, so the whole
script is synthesised by a single process. That matters: the model is ~310 MB and
loading it per line would dominate runtime on a CPU-only machine.

Input:
  {
    "model": "/path/kokoro-v1.0.onnx",
    "voices": "/path/voices-v1.0.bin",
    "voice": "am_michael",
    "speed": 1.0,
    "lang": "en-us",
    "lines": [{"id": "L01", "text": "...", "out": "/path/L01.wav"}]
  }

Output:
  {"ok": true, "sampleRate": 24000, "lines": [{"id": "L01", "seconds": 3.21, "out": "..."}]}
  {"ok": false, "error": "..."}
"""

from __future__ import annotations

import json
import sys


def use_utf8_io() -> None:
    """Force UTF-8 on stdin/stdout.

    On Windows Python defaults these to the locale encoding (cp1252), which
    turns non-Latin script into unpaired surrogates and fails synthesis with
    "surrogates not allowed". Narration is frequently not English, so this is
    required rather than defensive.
    """
    for stream in (sys.stdin, sys.stdout):
        reconfigure = getattr(stream, "reconfigure", None)
        if reconfigure is not None:
            reconfigure(encoding="utf-8", errors="strict")


def fail(message: str) -> None:
    json.dump({"ok": False, "error": message}, sys.stdout, ensure_ascii=False)
    sys.stdout.flush()
    raise SystemExit(1)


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
        import soundfile as sf
        from kokoro_onnx import Kokoro
    except Exception as exc:
        fail(f"missing python deps ({exc}); run: npm run setup")

    try:
        kokoro = Kokoro(job["model"], job["voices"])
    except Exception as exc:
        fail(f"could not load kokoro model: {exc}")

    voice = job.get("voice") or "am_michael"
    speed = float(job.get("speed") or 1.0)
    lang = job.get("lang") or "en-us"

    results = []
    sample_rate = 24000

    for line in lines:
        text = (line.get("text") or "").strip()
        out = line["out"]

        if not text:
            fail(f"line {line.get('id')} has no text")

        try:
            samples, sample_rate = kokoro.create(text, voice=voice, speed=speed, lang=lang)
        except Exception as exc:
            fail(f"synthesis failed for {line.get('id')}: {exc}")

        try:
            sf.write(out, samples, sample_rate, subtype="PCM_16")
        except Exception as exc:
            fail(f"could not write {out}: {exc}")

        results.append(
            {
                "id": line.get("id"),
                "seconds": len(samples) / float(sample_rate),
                "out": out,
            }
        )

    json.dump(
        {"ok": True, "sampleRate": sample_rate, "lines": results},
        sys.stdout,
        ensure_ascii=False,
    )
    sys.stdout.flush()


if __name__ == "__main__":
    main()

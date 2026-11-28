"""Local text-to-image worker (OpenVINO GenAI, CPU).

Generates every requested frame in one process, because loading the model is
the slow part to repeat and a video needs ten or more frames.

Input:
  {
    "model": "/path/lcm-dreamshaper-ov",
    "device": "CPU",
    "width": 512, "height": 896,
    "steps": 6, "guidance": 1.5,
    "images": [{"prompt": "...", "seed": 123, "out": "/path/abc.png"}]
  }

Output:
  {"ok": true, "images": [{"out": "...", "seconds": 112.4, "cached": false}]}
  {"ok": false, "error": "..."}

Progress goes to stderr so stdout stays a single JSON document.
"""

from __future__ import annotations

import json
import os
import sys
import time


def use_utf8_io() -> None:
    for stream in (sys.stdin, sys.stdout, sys.stderr):
        reconfigure = getattr(stream, "reconfigure", None)
        if reconfigure is not None:
            reconfigure(encoding="utf-8", errors="strict")


def fail(message: str) -> None:
    json.dump({"ok": False, "error": message}, sys.stdout, ensure_ascii=False)
    sys.stdout.flush()
    raise SystemExit(1)


def main() -> None:
    use_utf8_io()
    job = json.loads(sys.stdin.read())
    images = job.get("images") or []

    todo = [img for img in images if not os.path.exists(img["out"])]
    results = [
        {"out": img["out"], "seconds": 0.0, "cached": True}
        for img in images
        if os.path.exists(img["out"])
    ]

    if todo:
        try:
            import numpy as np
            import openvino_genai as ov_genai
            from PIL import Image
        except ImportError as err:
            fail(f"openvino-genai is not installed in the venv ({err}). Run: npm run setup")

        t0 = time.time()
        pipe = ov_genai.Text2ImagePipeline(job["model"], job.get("device", "CPU"))
        print(f"model loaded in {time.time() - t0:.1f}s", file=sys.stderr, flush=True)

        for n, img in enumerate(todo, 1):
            t1 = time.time()
            result = pipe.generate(
                img["prompt"],
                width=int(job.get("width", 512)),
                height=int(job.get("height", 896)),
                num_inference_steps=int(job.get("steps", 6)),
                guidance_scale=float(job.get("guidance", 1.5)),
                generator=ov_genai.CppStdGenerator(int(img["seed"])),
            )
            data = np.array(result.data)[0]
            os.makedirs(os.path.dirname(img["out"]), exist_ok=True)
            # Write then rename, so an interrupted run never leaves a half file
            # that a later run would mistake for a finished frame.
            tmp = img["out"] + ".part.png"
            Image.fromarray(data).save(tmp)
            os.replace(tmp, img["out"])
            seconds = time.time() - t1
            print(f"frame {n}/{len(todo)} in {seconds:.0f}s", file=sys.stderr, flush=True)
            results.append({"out": img["out"], "seconds": seconds, "cached": False})

    json.dump({"ok": True, "images": results}, sys.stdout, ensure_ascii=False)
    sys.stdout.flush()


if __name__ == "__main__":
    try:
        main()
    except SystemExit:
        raise
    except Exception as err:  # noqa: BLE001 - reported to the caller as JSON
        fail(f"{type(err).__name__}: {err}")

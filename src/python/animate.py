"""Image-to-video worker: brings each scene's picture to life (NVIDIA GPU).

Open models only:
  wan  Wan 2.2 TI2V 5B (Apache-2.0)  -- default, better motion and detail
  ltx  LTX-Video (Lightricks)         -- much faster, lower quality

All clips are generated in one process because loading the model takes
minutes. Each finished clip is written immediately, so an interrupted batch
keeps what it finished.

Input:
  {"probe": true}
  or
  {
    "model": "wan",
    "steps": 30,
    "width": 480, "height": 832,
    "jobs": [{"image": "/abs/scene.jpg", "prompt": "...", "negative": "...",
              "seconds": 4.2, "seed": 7, "out": "/abs/clip.mp4"}]
  }

Output:
  probe: {"ok": true, "cuda": true, "gpu": "NVIDIA GeForce RTX 4070 Ti SUPER", "vramGb": 16.0}
  run:   {"ok": true, "clips": [{"out": "...", "seconds": 312.5}], "failed": [{"out": "...", "error": "..."}]}
"""

from __future__ import annotations

import json
import math
import os
import sys
import time


def use_utf8_io() -> None:
    for stream in (sys.stdin, sys.stdout, sys.stderr):
        reconfigure = getattr(stream, "reconfigure", None)
        if reconfigure is not None:
            reconfigure(encoding="utf-8", errors="strict")


def reply(payload: dict) -> None:
    json.dump(payload, sys.stdout, ensure_ascii=False)
    sys.stdout.flush()


def fail(message: str) -> None:
    reply({"ok": False, "error": message})
    raise SystemExit(1)


def log(message: str) -> None:
    print(message, file=sys.stderr, flush=True)


def probe() -> None:
    try:
        import torch
    except ImportError:
        reply({"ok": True, "cuda": False, "gpu": None, "vramGb": 0, "reason": "torch not installed"})
        return
    if not torch.cuda.is_available():
        reply({"ok": True, "cuda": False, "gpu": None, "vramGb": 0, "reason": "no CUDA device"})
        return
    props = torch.cuda.get_device_properties(0)
    try:
        import diffusers  # noqa: F401
        has_diffusers = True
    except ImportError:
        has_diffusers = False
    reply({
        "ok": True,
        "cuda": has_diffusers,
        "gpu": props.name,
        "vramGb": round(props.total_memory / 1024**3, 1),
        "reason": None if has_diffusers else "diffusers not installed",
    })


# Frame rules differ per model: Wan wants 4k+1 frames, LTX 8k+1.
MODELS = {
    "wan": {"repo": "Wan-AI/Wan2.2-TI2V-5B-Diffusers", "fps": 24, "step": 4, "max_frames": 121, "guidance": 5.0},
    "ltx": {"repo": "Lightricks/LTX-Video", "fps": 24, "step": 8, "max_frames": 161, "guidance": 3.0},
}


def frame_count(seconds: float, spec: dict) -> int:
    want = max(1, math.ceil(seconds * spec["fps"]))
    k = math.ceil((want - 1) / spec["step"])
    return min(spec["max_frames"], k * spec["step"] + 1)


def load_pipeline(name: str):
    import torch

    spec = MODELS[name]
    t0 = time.time()
    if name == "wan":
        from diffusers import AutoencoderKLWan, WanImageToVideoPipeline

        # The VAE stays in float32: in bfloat16 it bands and flickers.
        vae = AutoencoderKLWan.from_pretrained(spec["repo"], subfolder="vae", torch_dtype=torch.float32)
        pipe = WanImageToVideoPipeline.from_pretrained(spec["repo"], vae=vae, torch_dtype=torch.bfloat16)
    else:
        from diffusers import LTXImageToVideoPipeline

        pipe = LTXImageToVideoPipeline.from_pretrained(spec["repo"], torch_dtype=torch.bfloat16)

    # Weights stream to the GPU per module: 16 GB cards cannot hold the text
    # encoder and the video model at once.
    pipe.enable_model_cpu_offload()
    if hasattr(pipe, "vae") and hasattr(pipe.vae, "enable_tiling"):
        pipe.vae.enable_tiling()
    log(f"{name} loaded in {time.time() - t0:.0f}s")
    return pipe


def cover(image, width: int, height: int):
    """Scale to cover the frame, then centre-crop, so nothing is squashed."""
    from PIL import Image

    scale = max(width / image.width, height / image.height)
    resized = image.resize((math.ceil(image.width * scale), math.ceil(image.height * scale)), Image.LANCZOS)
    left = (resized.width - width) // 2
    top = (resized.height - height) // 2
    return resized.crop((left, top, left + width, top + height))


def run(job: dict) -> None:
    import torch
    from diffusers.utils import export_to_video
    from PIL import Image

    if not torch.cuda.is_available():
        fail("no NVIDIA GPU (CUDA) available")

    name = job.get("model", "wan")
    if name not in MODELS:
        fail(f"unknown model {name!r}; use one of {sorted(MODELS)}")
    spec = MODELS[name]
    width, height = int(job.get("width", 480)), int(job.get("height", 832))
    steps = int(job.get("steps", 30))

    todo = [j for j in job["jobs"] if not os.path.exists(j["out"])]
    clips, failed = [], []
    if not todo:
        reply({"ok": True, "clips": [], "failed": []})
        return

    pipe = load_pipeline(name)

    for n, j in enumerate(todo, 1):
        t1 = time.time()
        try:
            image = cover(Image.open(j["image"]).convert("RGB"), width, height)
            frames = frame_count(float(j["seconds"]), spec)
            result = pipe(
                image=image,
                prompt=j["prompt"],
                negative_prompt=j.get("negative") or None,
                width=width,
                height=height,
                num_frames=frames,
                num_inference_steps=steps,
                guidance_scale=spec["guidance"],
                generator=torch.Generator(device="cpu").manual_seed(int(j.get("seed", 0))),
            ).frames[0]
            os.makedirs(os.path.dirname(j["out"]), exist_ok=True)
            tmp = j["out"] + ".part.mp4"
            export_to_video(result, tmp, fps=spec["fps"])
            os.replace(tmp, j["out"])
            secs = time.time() - t1
            log(f"clip {n}/{len(todo)}: {frames} frames in {secs:.0f}s")
            clips.append({"out": j["out"], "seconds": secs})
        except Exception as err:  # noqa: BLE001 - one bad clip must not lose the batch
            log(f"clip {n}/{len(todo)} failed: {type(err).__name__}: {err}")
            failed.append({"out": j["out"], "error": f"{type(err).__name__}: {err}"[:300]})
        finally:
            torch.cuda.empty_cache()

    reply({"ok": True, "clips": clips, "failed": failed})


def main() -> None:
    use_utf8_io()
    job = json.loads(sys.stdin.read())
    if job.get("probe"):
        probe()
    else:
        run(job)


if __name__ == "__main__":
    try:
        main()
    except SystemExit:
        raise
    except Exception as err:  # noqa: BLE001
        fail(f"{type(err).__name__}: {err}")

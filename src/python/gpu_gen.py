"""Text-to-image worker on an NVIDIA GPU: paints one frame per script chunk.

Model: FLUX.1-schnell (Apache-2.0), 4 sampling steps. Its 12B transformer is
loaded in 4-bit (bitsandbytes NF4) so it fits a 16 GB card alongside model CPU
offload; quality at NF4 is close to bf16 for this model.

All frames are painted in one process, because loading the model is the slow
part. Each frame is written as soon as it is done, so an interrupted batch
keeps what it finished.

Input:
  {"model": "black-forest-labs/FLUX.1-schnell", "width": 768, "height": 1344,
   "steps": 4, "images": [{"prompt": "...", "seed": 7, "out": "/abs/x.png"}]}

Output:
  {"ok": true, "images": [{"out": "...", "seconds": 14.2}], "failed": [{"out": "...", "error": "..."}]}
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


def reply(payload: dict) -> None:
    json.dump(payload, sys.stdout, ensure_ascii=False)
    sys.stdout.flush()


def fail(message: str) -> None:
    reply({"ok": False, "error": message})
    raise SystemExit(1)


def log(message: str) -> None:
    print(message, file=sys.stderr, flush=True)


def load_pipeline(repo: str):
    import torch
    from diffusers import FluxPipeline
    from diffusers.quantizers import PipelineQuantizationConfig

    t0 = time.time()
    quant = PipelineQuantizationConfig(
        quant_backend="bitsandbytes_4bit",
        quant_kwargs={
            "load_in_4bit": True,
            "bnb_4bit_quant_type": "nf4",
            "bnb_4bit_compute_dtype": torch.bfloat16,
        },
        components_to_quantize=["transformer", "text_encoder_2"],
    )
    pipe = FluxPipeline.from_pretrained(repo, quantization_config=quant, torch_dtype=torch.bfloat16)
    pipe.enable_model_cpu_offload()
    log(f"image model loaded in {time.time() - t0:.0f}s")
    return pipe


def run(job: dict) -> None:
    import torch

    if not torch.cuda.is_available():
        fail("no NVIDIA GPU (CUDA) available")

    width, height = int(job.get("width", 768)), int(job.get("height", 1344))
    steps = int(job.get("steps", 4))
    todo = [i for i in job["images"] if not os.path.exists(i["out"])]
    done, failed = [], []
    if not todo:
        reply({"ok": True, "images": [], "failed": []})
        return

    pipe = load_pipeline(job.get("model", "black-forest-labs/FLUX.1-schnell"))

    for n, item in enumerate(todo, 1):
        t1 = time.time()
        try:
            image = pipe(
                prompt=item["prompt"],
                width=width,
                height=height,
                num_inference_steps=steps,
                # schnell is guidance-distilled: it ignores CFG and wants 0.
                guidance_scale=0.0,
                max_sequence_length=256,
                generator=torch.Generator(device="cpu").manual_seed(int(item.get("seed", 0))),
            ).images[0]
            os.makedirs(os.path.dirname(item["out"]), exist_ok=True)
            tmp = item["out"] + ".part.png"
            image.save(tmp)
            os.replace(tmp, item["out"])
            secs = time.time() - t1
            log(f"frame {n}/{len(todo)} in {secs:.0f}s")
            done.append({"out": item["out"], "seconds": secs})
        except Exception as err:  # noqa: BLE001 - one bad frame must not lose the batch
            log(f"frame {n}/{len(todo)} failed: {type(err).__name__}: {err}")
            failed.append({"out": item["out"], "error": f"{type(err).__name__}: {err}"[:300]})
        finally:
            torch.cuda.empty_cache()

    reply({"ok": True, "images": done, "failed": failed})


def main() -> None:
    use_utf8_io()
    run(json.loads(sys.stdin.read()))


if __name__ == "__main__":
    try:
        main()
    except SystemExit:
        raise
    except Exception as err:  # noqa: BLE001
        fail(f"{type(err).__name__}: {err}")

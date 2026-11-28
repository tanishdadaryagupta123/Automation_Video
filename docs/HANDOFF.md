# Handoff: moving to the RTX PC

Read this first when opening the project on a new machine (or in a new Claude
Code session). It records where the work stands and what to do next.

## Where things stand (2026-11-28)

- The engine makes Hindi/English devotional and fact videos end to end:
  script → fact check → Kokoro voice → word timing → scenes → pictures →
  captions → motion clips → render → quality check.
- **Dashboard**: `npm run review` → http://localhost:4321. Start videos, watch
  each pipeline step live, redo any step, see every frame with its source and
  whether it fits the line, approve/reject.
- **Pictures**: the curated painting library (102 Wikimedia Commons images,
  each with a one-line description). The script is written *around* these
  paintings: every line picks a painting and is worded to match it. This took
  the Gita Jayanti video from 2/9 to 8/11 scenes matching.
- AI-generated still images (`--media hybrid` / `local`) failed the vision
  check on every scene tried; they are opt-in only, and every generated frame
  is screened (nudity, text, wrong subject) before use.

## New on the RTX PC: AI animation per scene (UNTESTED until first run)

`src/video/animate.ts` + `src/python/animate.py`. On a machine with an NVIDIA
GPU, every scene's painting is turned into a short moving clip by an open
image-to-video model (Wan 2.2 TI2V 5B, Apache-2.0; LTX-Video as a faster
option), fitted exactly to the scene's voice timing. Without a GPU, or for any
scene that fails, the scene keeps the Ken Burns camera move.

This could not be run on the development laptop (no GPU). Expect to debug the
first run. Controls (environment variables):

| Variable | Values | Default |
|---|---|---|
| `MOTION` | `auto` (animate if GPU), `ai` (require GPU), `kenburns` (never) | `auto` |
| `ANIMATE_MODEL` | `wan`, `ltx` | `wan` |
| `ANIMATE_STEPS` | sampling steps; fewer is faster | 30 (wan), 40 (ltx) |

The first animated run downloads the model (~20 GB) from Hugging Face. Wan
needs roughly 32 GB of system RAM with CPU offload on a 16 GB card. If it is
too slow, try `ANIMATE_MODEL=ltx`.

## Setting up the new machine

```bash
git clone https://github.com/tanishdadaryagupta123/Automation_Video.git
cd Automation_Video
npm install
npm run setup                    # ffmpeg, Python venv, voice, GPU packages if NVIDIA
node scripts/fetch-library.mjs   # the 102 paintings (~800 MB), exactly as catalogued
npm test                         # should pass
npm run review                   # dashboard
```

Needs: Node 24+, `uv` (https://docs.astral.sh/uv/), Claude Code CLI logged in
(the script writer and vision checks use it).

**Do not** run `scripts/curate-devotional.mjs` just to get the images: it
searches Wikimedia again and may produce a different set. Use
`fetch-library.mjs`.

First test of animation, re-using an existing script and voice:

```bash
npm run make -- --topic "Gita Jayanti" --mode story --language hi --seconds 45 \
  --fact "Gita Jayanti is observed on Mokshada Ekadashi of Margashirsha." \
  --fact "Tradition holds that Krishna spoke the Bhagavad Gita to Arjuna at Kurukshetra."
```

(Runs from the old laptop are not in git; make a new video from the dashboard.)

## Next tasks

1. **Run the animation step on the GPU** and fix whatever breaks; check the
   clips look gentle (no melting faces). Tune steps/model for speed.
2. **Agent-Reach** (https://github.com/Panniantong/Agent-Reach): install was
   blocked by the office network (pypi.org unreachable). On the new machine:
   `uv tool install https://github.com/Panniantong/Agent-Reach/releases/latest/download/agent-reach.zip`
   then `agent-reach setup`. Plan: use the no-login channels (YouTube
   transcripts, web) as low-weight research context and a "trending topics"
   list in the dashboard. Social posts must never be the only support for a
   fact. Logins (Reddit/X) are the user's own to set up, on a throwaway account.
3. Remake the Khatu Shyam video with the picture-led script.
4. Deferred by the user: social media publishing/scheduling.

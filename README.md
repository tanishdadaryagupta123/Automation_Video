# automationvideo

Turns a verified fact into a finished 1080×1920 short video: researched, narrated,
captioned, scored for quality, and queued for your approval.

Free and open source (MIT). Every model in the default stack is open and runs on
your own machine: there are no API keys to buy and nothing is billed per video.
It runs on a CPU; with an NVIDIA GPU it also paints a picture for every chunk of
the script and animates it.

```
npm install
npm run setup
npm run make -- --topic "Octopuses have three hearts" --providers mock
npm run review
```

The `--providers mock` run is fully offline and produces a real MP4 in about a
minute. Drop the flag for a real one.

---

## What it does

```
topic → research → script → fact-check → voice → align
      → scenes → visuals → captions → clips → render → QC → review
```

Each stage writes a numbered JSON artifact into `runs/<run-id>/`, so a run is
inspectable and resumable. Re-running reuses every stage whose inputs have not
changed, which is what makes iterating on the video cheap:

```bash
# Re-cut the captions and re-mux. Scene clips and narration are reused.
npm run make -- --run <run-id> --force captions

# Re-render everything from the visuals onward.
npm run make -- --run <run-id> --from visuals
```

## The stack

| Stage | Tool | Licence |
|---|---|---|
| Script, fact-check, picture checks | Ollama with qwen3.5:9b (free, default), or the Claude Code CLI when installed | Apache-2.0 weights / needs a Claude plan |
| Research | Wikipedia + Wikidata | keyless |
| Images (`--media pd`) | Wikimedia Commons, Openverse, NASA | keyless, CC0/PD |
| Images (`--media ai`) | Pollinations | keyless, CC0 output |
| Images (`--media gpu`) | FLUX.1-schnell, 4-bit, NVIDIA GPU | Apache-2.0 |
| Scene animation (NVIDIA GPU) | Wan 2.2 TI2V 5B, or LTX-Video | Apache-2.0 / LTX open weights |
| Voice | Kokoro-82M ONNX, CPU | Apache-2.0 (code *and* weights) |
| Word timings | faster-whisper | MIT |
| Motion, assembly | ffmpeg (libass, libx264) | LGPL/GPL |
| State | `node:sqlite` + JSON artifacts | — |

`npm run setup` vendors everything into `vendor/` and `.venv/` inside the project.
It needs no admin rights and installs nothing globally. `npm run setup:verify`
reports what is present without changing anything.

## Free by default

The Claude Code CLI is used when it is installed, because it writes the best
scripts. Without it, the script writer, fact-checker and picture checks run on
[Ollama](https://ollama.com) with one open model, `qwen3.5:9b` (6.6 GB, text and
vision). `npm run setup` pulls it when Ollama is installed. Force either with
`--llm ollama` or `--llm claude-cli`.

## One picture per chunk (NVIDIA GPU)

`--media gpu`, or "AI scene per chunk (GPU)" in the dashboard:

1. The narration is cut into 2-4.5 s chunks at word boundaries.
2. For each chunk the model writes a picture description from exactly the words
   spoken in it. It first fixes one look per character (Krishna: blue skin,
   peacock-feather crown, yellow dhoti) and repeats it in every description, so
   the same figure looks the same throughout.
3. FLUX.1-schnell paints it on the GPU, two takes per chunk; the vision check
   rejects nudity, text, distorted faces and the wrong subject.
4. Wan 2.2 animates each picture from the same description, fitted exactly to
   the chunk's voice timing, and the clips are joined with voice, captions and
   music.

FLUX.1-schnell is free, but Hugging Face asks you to accept its terms once:
sign in at huggingface.co, click Agree on the model page, then run
`.venv/Scripts/hf auth login` (Windows) or `.venv/bin/hf auth login`.

## Two decisions worth knowing

**Voice is synthesised before the scenes are cut.** The obvious order is
scenes → visuals → voice. Inverting it is the single biggest quality lever:
narration is rendered first, word timings are measured from that audio with
whisper, and scene boundaries are then derived from real speech. Visuals change
on narration beats instead of on estimated durations, and captions land exactly
on the spoken word.

**Scene clips render individually and are cached.** One large `filter_complex`
would be faster to write but makes a fault in scene 5 look like a fault in the
whole video, and forces a full re-render for any change. Per-scene clips are
cached, inspectable, and individually re-renderable.

## Content modes

`--mode` decides only where the script comes from. Voice, scene cutting,
visuals, captions, QC and assembly are shared by all four.

| Mode | Script source |
|---|---|
| `explainer` (default) | Research, verify the claims, then write a factual story |
| `story` | Devotional retelling, attributed to scripture rather than asserted |
| `recite` | Verses **you supply**, quoted verbatim, split into episodes |
| `recite-explain` | Each verse, then its plain-language meaning |

### Recitation series

```bash
npm run make -- --topic "Hanuman Chalisa" --mode recite-explain \
  --text data/texts/hanuman-chalisa.txt --text-name "Hanuman Chalisa (Tulsidas)" \
  --episode 1 --verses-per-episode 4 \
  --language hi --media ai --imageStyle devotional --seconds 35
```

The text file is one verse per line; lines starting with `#` are comments.
`--episode` walks the series, and the episode's position ("verses 5-8 of 40") is
given to the script writer so the title can say "Day 2".

**Sacred and canonical text is presented, never generated.** In the recite modes
the model is asked only for artwork, on-screen phrases and meanings; the verses
themselves are copied through untouched, marked `quoted` in the script, excluded
from fact-checking as assertions, and shown with a blue rule on the review page
so you can see exactly what was not written by a model.

### Religious content and accuracy

Devotional material is handled by **attribution, not assertion**. The script
writer is told to say "the Ramayana tells", "the Chalisa describes", and the
fact-checker is told to check the attribution rather than the theology: whether
the text really says this, not whether it happened. A claim of faith is not
marked unsupported for being one. What does fail is presenting such an account
as documented secular history, or attributing it to a text that does not contain
it. Where a line gives the meaning of a quoted verse, it is checked as a
translation — faithful, or has something been added or dropped.

## Languages

`--language en` (default) or `--language hi`. The setting picks the narration
voice, the speech model, the caption font and the caption width budget together,
so a Hindi run cannot end up with an English voice or a font that renders
Devanagari as empty boxes.

**Visual briefs are always written in English**, whatever the narration
language, because both the archive search and the image generator work best in
English. Narration, on-screen text, title, caption and hashtags are in the
target language.

Adding a language is a data change: add an entry to `languages` in
`src/config.ts` with its Kokoro tag, voice, whisper model and a font that covers
the script.

## Visuals

**Devotional videos use painted art.** Any `--mode` other than `explainer`
defaults to `--media library --imageStyle devotional`, so the curated painted
set is used without having to remember two flags. Pass either explicitly to
override.

That decision is deliberate. Free image generation cannot render deities
acceptably — it produced a Hanuman with no monkey face — and generic archive
search is worse, having returned a Sikh guru for "Ram" and a 17th-century
European etching for "folded hands". Curated public-domain painting is the only
one of the three that is reliably correct, respectful and high resolution.

Three providers behind one interface, chosen with `--media`:

- **`library`** — a curated local set of vetted public-domain devotional
  artwork (see below). Instant, no rate limit, no watermark, and it cannot show
  the wrong deity.

- **`pd` (default)** — real photographs from Wikimedia Commons, Openverse and
  NASA. Instant, free, and more credible for science and nature. Candidates are
  ranked on *relevance first* (word overlap with the brief, plus the provider's
  own ranking), with resolution and aspect only breaking ties — ranking on
  picture quality alone fills an octopus video with crisp photographs of fossils.
- **`ai`** — generated with Pollinations, keyless and free. Necessary for
  mythology, devotion and ancient history, where no photograph of the subject
  exists.

`--imageStyle` picks the look: `cinematic` (photoreal, period-anchored) or
`devotional` (painted art). With the `library` provider, `devotional` also makes
it prefer paintings over photographs and sculpture, so one video does not cut
between a miniature and a modern temple snapshot.

### The curated library

```bash
node scripts/curate-devotional.mjs            # show what the queries find
node scripts/curate-devotional.mjs --download # fetch them (~500 MB, idempotent)
```

The curation *is* the hand-written `SUBJECTS` table in that script: deliberate
Commons queries, each declaring the art form it returns, with `require` and
`exclude` word lists. That table is the whole point — generated keyword search
is what matched "Lord Ram" to "Lord Ward Gallery" and "PAINTING OF LORD BUDDHA".

Images are mapped to scenes by the epithets devotional verse actually uses
(*Pavanputra* → Hanuman, *Raghubar* → Rama), and a general Indian-miniature set
acts as a painted last resort so no scene ever falls back to a photograph.

Artwork is then matched to **what the narration is saying at that moment**, not
merely to the same character, in one batched model call per video. Picking by
subject alone put "Hanuman carrying a mountain" under a line asking for strength
and wisdom: right deity, wrong moment.

Motion comes from ffmpeg: a Ken Burns move per scene, with the camera gesture
alternating so no two consecutive scenes share one. Each scene also carries a
short emphasis line held at the top of the frame.

**Visual briefs must describe a photographable subject.** The script prompt
enforces this — "giant Pacific octopus over dark reef, underwater documentary
photograph" works; "the feeling of being misunderstood" returns nothing and
generates mush.

Every image's source, creator and licence is recorded in `runs/<id>/credits.json`,
and QC fails the run if any asset carries a non-commercial or no-derivatives
licence.

### Cost of the free image tier

Pollinations' keyless tier allows **one image per 45 seconds per IP**, so an
eight-scene video spends about six minutes in the visuals stage. It also caps
output at roughly 576×1023 and stamps a corner watermark even with
`nologo=true`. The provider handles all three: it serialises and paces requests,
retries 402/503 with backoff, crops the watermark strip, and upscales with
lanczos plus a light unsharp. Generated images are cached by prompt seed, so a
re-run costs nothing.

## Accuracy

The content rule is enforced mechanically, not by prompt alone:

- Each factual line must cite sources; a line citing nothing is `unsupported`.
- A claim supported only by tier-4 material is downgraded from `verified` to
  `uncertain` whatever the model concluded.
- Wikipedia is tier 3: useful for orientation, never sufficient proof on its own.
- Any `unsupported` claim fails QC, so the run cannot reach `READY_TO_PUBLISH`.

`--strict` aborts the run at the fact-check stage instead of rendering a video
you will have to reject.

## Quality control

QC measures the finished file rather than trusting the pipeline: resolution,
frame rate, codecs and duration via ffprobe; black frames via `blackdetect`;
loudness and true peak via `ebur128` against a −14 LUFS target; dropped narration
via `silencedetect`; caption bounds, ordering and on-screen width; image coverage,
licensing and repetition; and the fact-check verdicts. It also asks the model
whether the opening image actually illustrates the opening line.

The result is `READY_TO_PUBLISH` or `NEEDS_REVISION` with reasons.

## Review page

`npm run review` serves <http://localhost:4321>: the video, the QC report, the
script with every claim's verdict and sources, the scene strip with per-image
licences, and Approve / Reject. The manifest stays the source of truth for state;
SQLite keeps the approval history.

## CLI

```
--topic <text>        Subject of the video. Required.
--fact "<text>"       A fact to build on. Repeatable.
--category <text>     science, history, psychology, …
--seconds <n>         Target duration, 15-90. Default 45.
--language <code>     en | hi. Default en.
--voice <id>          Kokoro voice. en: am_michael, af_bella, bm_george.
                      hi: hm_omega, hm_psi, hf_alpha, hf_beta.
--media <name>        pd (archives) | ai (generated) | mock
--providers mock      Run offline and free with stub providers.
--llm / --tts / --align <name>
--run <id>            Resume an existing run.
--from / --force / --until <stage>
--strict              Abort if any factual claim is unsupported.
```

A Hindi mythology video with generated imagery:

```bash
npm run make -- --topic "Aryabhata placed Lanka on the equator" \
  --language hi --media ai --category history --seconds 40 \
  --fact "In the Aryabhatiya (499 CE), Aryabhata used 'Lanka' as a reference point on the equator directly south of Ujjain."
```

`npm run runs` lists recent runs and their approval state.

## Testing

```bash
npm test          # unit tests
npm run typecheck
```

The tests concentrate on what breaks silently: xfade duration compensation
(every crossfade shortens the result, so clips are extended to compensate),
caption chunking and ASS output, Ken Burns expressions, ASR-to-script timing
transfer, and every QC predicate.

## Not built yet

Deliberately out of scope for v1, which is a video engine rather than a
publishing platform: YouTube and Instagram connectors, the scheduling engine,
the analytics feedback loop, automatic topic discovery, and the multi-channel
dashboard. The provider interfaces and stage runner leave room for each.

The research stage is currently Wikipedia plus the facts you supply with
`--fact`. The full discovery engine (Google News, Crossref, Europe PMC,
government portals, tiered multi-source verification) slots in behind the same
`SearchProvider` interface.

## Troubleshooting

**`ffmpeg not found`** — run `npm run setup`. It downloads a static build into
`vendor/ffmpeg`; nothing is installed system-wide.

**`spawn claude ENOENT`** — the provider resolves the real `claude` binary
itself, since the npm shim on Windows is a `.cmd` that Node cannot spawn. Set
`CLAUDE_CLI_PATH` if yours lives somewhere unusual.

**No music** — `data/music` is empty by default and videos render narration-only,
which is normal for this format. Drop CC0 `.mp3`/`.wav` files there to add a bed;
it is ducked under the narration automatically and credited.

**A scene finds no image** — the visual brief is too abstract or too specific.
The search already falls back to progressively broader keywords; rewrite the
brief around a concrete, photographable subject.

## Licence and credits

The code is released under the [MIT licence](LICENSE).

Models and media are not stored in this repository; `npm run setup` and
`scripts/fetch-library.mjs` download them, and each keeps its own licence:

- **Models:** Kokoro-82M (Apache-2.0), faster-whisper (MIT), FLUX.1-schnell
  (Apache-2.0), Wan 2.2 (Apache-2.0), qwen3.5 (Apache-2.0), ffmpeg (GPL build).
- **Painting library:** 102 Wikimedia Commons images, listed with creator and
  licence in `data/devotional/catalogue.json`. 63 are public domain or CC0; the
  rest are CC BY or CC BY-SA, which require a credit wherever you publish a
  video that uses them. Each run lists what it used in `runs/<id>/credits.json`.
- **Music:** see `data/music/CREDITS.md` (CC BY 3.0, credit required).
- **Texts:** the Hanuman Chalisa (Tulsidas, 16th century) is public domain.

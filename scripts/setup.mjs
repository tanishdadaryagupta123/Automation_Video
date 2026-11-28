#!/usr/bin/env node
/**
 * One-shot bootstrap for the free/open-source toolchain. No admin rights needed:
 * everything lands under vendor/ and .venv/ inside the project.
 *
 *   node scripts/setup.mjs              # run every step that is not already done
 *   node scripts/setup.mjs --verify     # report status only, change nothing
 *   node scripts/setup.mjs --only ffmpeg,models
 *   node scripts/setup.mjs --force      # redo steps even if they look complete
 */
import { createWriteStream } from "node:fs";
import { mkdir, rm, rename, readdir, stat, writeFile } from "node:fs/promises";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { spawn } from "node:child_process";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const WIN = process.platform === "win32";
const EXE = WIN ? ".exe" : "";

const P = {
  vendor: join(ROOT, "vendor"),
  ffmpegDir: join(ROOT, "vendor", "ffmpeg"),
  ffmpegBin: join(ROOT, "vendor", "ffmpeg", "bin", `ffmpeg${EXE}`),
  ffprobeBin: join(ROOT, "vendor", "ffmpeg", "bin", `ffprobe${EXE}`),
  models: join(ROOT, "vendor", "models"),
  kokoroModel: join(ROOT, "vendor", "models", "kokoro-v1.0.onnx"),
  kokoroVoices: join(ROOT, "vendor", "models", "voices-v1.0.bin"),
  venv: join(ROOT, ".venv"),
  venvPython: join(ROOT, ".venv", WIN ? "Scripts" : "bin", `python${EXE}`),
  tmp: join(ROOT, "vendor", ".tmp"),
  data: join(ROOT, "data"),
  music: join(ROOT, "data", "music"),
  db: join(ROOT, "data", "app.db"),
};

const URLS = {
  // Mirrors are tried in order. BtbN is GitHub-hosted and the GPL build carries
  // libass and libx264; gyan.dev is the fallback but can be slow to connect.
  ffmpeg: [
    "https://github.com/BtbN/FFmpeg-Builds/releases/download/latest/ffmpeg-master-latest-win64-gpl.zip",
    "https://www.gyan.dev/ffmpeg/builds/ffmpeg-release-essentials.zip",
  ],
  kokoroModel: [
    "https://github.com/thewh1teagle/kokoro-onnx/releases/download/model-files-v1.0/kokoro-v1.0.onnx",
  ],
  kokoroVoices: [
    "https://github.com/thewh1teagle/kokoro-onnx/releases/download/model-files-v1.0/voices-v1.0.bin",
  ],
};

/** Filters the assembly stage depends on; a build without these cannot render. */
const REQUIRED_FILTERS = ["zoompan", "xfade", "ass", "sidechaincompress", "loudnorm", "ebur128"];

// ----------------------------------------------------------------- helpers

const c = (n, s) => (process.stdout.isTTY ? `\u001b[${n}m${s}\u001b[0m` : s);
const ok = (s) => console.log(`${c(32, "  ok")}   ${s}`);
const warn = (s) => console.log(`${c(33, " warn")}   ${s}`);
const bad = (s) => console.log(`${c(31, " fail")}   ${s}`);
const step = (s) => console.log(`\n${c(36, "==>")} ${c(1, s)}`);
const mb = (n) => `${(n / 1024 / 1024).toFixed(1)} MB`;

async function hasFile(p, minBytes = 1) {
  try {
    return (await stat(p)).size >= minBytes;
  } catch {
    return false;
  }
}

function sh(cmd, args, opts = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, {
      cwd: opts.cwd ?? ROOT,
      stdio: opts.quiet ? ["ignore", "pipe", "pipe"] : "inherit",
      shell: false,
      windowsHide: true,
      env: { ...process.env, ...opts.env },
    });
    let out = "";
    if (opts.quiet) {
      child.stdout?.on("data", (d) => (out += d));
      child.stderr?.on("data", (d) => (out += d));
    }
    child.on("error", reject);
    child.on("close", (code) =>
      code === 0 || opts.allowFail
        ? resolve({ code, out })
        : reject(new Error(`${cmd} exited ${code}\n${out.slice(-2000)}`)),
    );
  });
}

/**
 * Try each mirror in turn, preferring curl.
 *
 * curl is the primary downloader because Node's fetch (undici) uses a 10s connect
 * timeout and races IPv6, which times out on some of these hosts even when the
 * file is perfectly reachable. curl also resumes a partial transfer, which matters
 * for the 200-300 MB artifacts here.
 */
async function downloadAny(urls, dest, label) {
  const errors = [];
  for (const url of urls) {
    for (const method of [downloadViaCurl, downloadViaFetch]) {
      try {
        await method(url, dest, label);
        return;
      } catch (err) {
        errors.push(`${method.name} ${new URL(url).host}: ${err.message}`);
      }
    }
  }
  throw new Error(`all download attempts failed:\n  ${errors.join("\n  ")}`);
}

async function downloadViaCurl(url, dest, label) {
  await mkdir(dirname(dest), { recursive: true });
  const tmp = `${dest}.part`;
  // -C - resumes, -L follows redirects, --retry rides out transient failures.
  await sh(
    "curl.exe",
    [
      "-L",
      "--fail",
      "--retry", "3",
      "--retry-delay", "2",
      "--connect-timeout", "30",
      "-C", "-",
      "-o", tmp,
      url,
    ],
    { quiet: !process.stdout.isTTY },
  );
  const { size } = await stat(tmp);
  if (size < 1_000_000) throw new Error(`downloaded only ${size} bytes`);
  await rename(tmp, dest);
  ok(`${label} (${mb(size)}) via curl`);
}

async function downloadViaFetch(url, dest, label) {
  await mkdir(dirname(dest), { recursive: true });
  const res = await fetch(url, { redirect: "follow" });
  if (!res.ok || !res.body) throw new Error(`GET -> ${res.status}`);

  const total = Number(res.headers.get("content-length") ?? 0);
  let seen = 0;
  let lastPaint = 0;

  const body = Readable.fromWeb(res.body);
  body.on("data", (chunk) => {
    seen += chunk.length;
    const now = Date.now();
    if (process.stdout.isTTY && now - lastPaint > 250) {
      lastPaint = now;
      const pct = total ? `${((seen / total) * 100).toFixed(0)}%` : "";
      process.stdout.write(
        `\r         ${label} ${mb(seen)}${total ? ` / ${mb(total)}` : ""} ${pct}   `,
      );
    }
  });

  const tmp = `${dest}.part`;
  await pipeline(body, createWriteStream(tmp));
  await rename(tmp, dest);
  if (process.stdout.isTTY) process.stdout.write("\r\u001b[K");
  ok(`${label} (${mb(seen)}) via fetch`);
}

/**
 * Extract a zip.
 *
 * Uses the absolute path to Windows' bundled bsdtar rather than bare "tar":
 * when this runs from Git Bash, PATH resolves "tar" to GNU tar, which reads
 * "D:\..." as a remote host:path and fails with "Cannot connect to D".
 * PowerShell's Expand-Archive is the fallback.
 */
async function extractZip(zip, dest) {
  const bsdtar = join(process.env.SystemRoot ?? "C:\\Windows", "System32", "tar.exe");
  if (await hasFile(bsdtar)) {
    try {
      await sh(bsdtar, ["-xf", zip, "-C", dest], { quiet: true });
      return;
    } catch (err) {
      warn(`bsdtar failed (${err.message.split("\n")[0]}), trying Expand-Archive`);
    }
  }
  await sh(
    "powershell.exe",
    [
      "-NoProfile",
      "-NonInteractive",
      "-Command",
      `Expand-Archive -LiteralPath '${zip}' -DestinationPath '${dest}' -Force`,
    ],
    { quiet: true },
  );
}

/** Recursively find the extracted folder that contains a bin/ffmpeg binary. */
async function findExtractedBin(dir) {
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const candidate = join(dir, entry.name, "bin");
    if (await hasFile(join(candidate, `ffmpeg${EXE}`))) return join(dir, entry.name);
    const nested = await findExtractedBin(join(dir, entry.name)).catch(() => null);
    if (nested) return nested;
  }
  return null;
}

// ----------------------------------------------------------------- steps

async function stepFfmpeg({ verify, force }) {
  step("ffmpeg (static build with libass + libx264)");

  if (!force && (await hasFile(P.ffmpegBin, 1_000_000))) {
    ok(`already vendored at vendor/ffmpeg/bin/ffmpeg${EXE}`);
  } else if (verify) {
    bad("ffmpeg not vendored - run `npm run setup`");
    return false;
  } else {
    if (!WIN) {
      warn("automatic download is Windows-only; install ffmpeg via your package manager");
      return false;
    }
    await mkdir(P.tmp, { recursive: true });
    const zip = join(P.tmp, "ffmpeg.zip");
    // Reuse a complete archive from an earlier attempt rather than pulling 200 MB again.
    if (await hasFile(zip, 50_000_000)) {
      ok("reusing already-downloaded archive");
    } else {
      await downloadAny(URLS.ffmpeg, zip, "ffmpeg");
    }

    await extractZip(zip, P.tmp);
    const extracted = await findExtractedBin(P.tmp);
    if (!extracted) throw new Error("could not locate a bin/ folder inside the archive");

    await rm(P.ffmpegDir, { recursive: true, force: true });
    await mkdir(dirname(P.ffmpegDir), { recursive: true });
    await rename(extracted, P.ffmpegDir);
    await rm(P.tmp, { recursive: true, force: true });
    ok("extracted to vendor/ffmpeg");
  }

  // A build lacking these filters would otherwise fail deep inside assembly.
  const { out } = await sh(P.ffmpegBin, ["-hide_banner", "-filters"], {
    quiet: true,
    allowFail: true,
  });
  const names = new Set(out.split("\n").map((l) => l.trim().split(/\s+/)[1]).filter(Boolean));
  const missing = REQUIRED_FILTERS.filter((f) => !names.has(f));
  if (missing.length) {
    bad(`build is missing required filters: ${missing.join(", ")}`);
    return false;
  }
  ok(`filters present: ${REQUIRED_FILTERS.join(", ")}`);

  const { out: ver } = await sh(P.ffmpegBin, ["-version"], { quiet: true, allowFail: true });
  ok(ver.split("\n")[0]?.slice(0, 80) ?? "version unknown");
  return true;
}

async function stepVenv({ verify, force }) {
  step("python venv (3.12 - broadest wheel coverage for onnxruntime/ctranslate2)");

  if (!force && (await hasFile(P.venvPython))) {
    ok(".venv already present");
    return true;
  }
  if (verify) {
    bad(".venv missing - run `npm run setup`");
    return false;
  }
  // 3.12 rather than the system 3.14: onnxruntime and ctranslate2 wheels lag new releases.
  await sh("uv", ["venv", "--python", "3.12", P.venv]);
  ok("created .venv on python 3.12");
  return true;
}

async function stepPythonDeps({ verify, force }) {
  step("python packages (kokoro-onnx, faster-whisper, soundfile, openvino-genai)");

  if (!(await hasFile(P.venvPython))) {
    bad("no .venv - run the venv step first");
    return false;
  }

  const importCheck = ["-c", "import kokoro_onnx, faster_whisper, soundfile, openvino_genai, PIL, huggingface_hub; print('deps-ok')"];

  const probe = await sh(P.venvPython, importCheck, { quiet: true, allowFail: true });
  if (!force && probe.out.includes("deps-ok")) {
    ok("kokoro-onnx, faster-whisper, soundfile, openvino-genai importable");
    return true;
  }
  if (verify) {
    bad("python packages missing - run `npm run setup`");
    return false;
  }

  await sh("uv", [
    "pip",
    "install",
    "--python",
    P.venvPython,
    "kokoro-onnx",
    "soundfile",
    "faster-whisper",
    "numpy",
    // Local scene painting (CPU). Apache-2.0.
    "openvino-genai",
    "pillow",
    "huggingface_hub",
  ]);

  const after = await sh(P.venvPython, importCheck, { quiet: true, allowFail: true });
  if (!after.out.includes("deps-ok")) {
    bad(`install finished but imports fail:\n${after.out.slice(-800)}`);
    return false;
  }
  ok("installed and importable");
  return true;
}

async function stepModels({ verify, force }) {
  step("models (Kokoro-82M ONNX + voice pack, Apache-2.0)");

  const want = [
    { path: P.kokoroModel, urls: URLS.kokoroModel, label: "kokoro-v1.0.onnx", min: 300_000_000 },
    { path: P.kokoroVoices, urls: URLS.kokoroVoices, label: "voices-v1.0.bin", min: 20_000_000 },
  ];

  let all = true;
  for (const m of want) {
    if (!force && (await hasFile(m.path, m.min))) {
      ok(`${m.label} present`);
      continue;
    }
    if (verify) {
      bad(`${m.label} missing - run \`npm run setup\``);
      all = false;
      continue;
    }
    await downloadAny(m.urls, m.path, m.label);
  }

  // faster-whisper fetches its own weights from HuggingFace on first use; warming
  // it here keeps the first real run from stalling on a surprise download.
  if (!verify && (await hasFile(P.venvPython))) {
    const code =
      "from faster_whisper import WhisperModel; " +
      "WhisperModel('base.en', device='cpu', compute_type='int8'); " +
      "print('whisper-ok')";
    const res = await sh(P.venvPython, ["-c", code], { quiet: true, allowFail: true });
    if (res.out.includes("whisper-ok")) ok("faster-whisper base.en cached");
    else warn("faster-whisper model not pre-cached; it downloads on first run");
  }

  // Local image model for painting scenes (~2.2 GB, MIT). Optional: without it
  // the hybrid media provider uses the painting library for every scene.
  const genDir = join(P.models, "lcm-dreamshaper-ov");
  if (!force && (await hasFile(join(genDir, "model_index.json")))) {
    ok("LCM Dreamshaper v7 (OpenVINO int8) present");
  } else if (verify) {
    warn("local image model missing - scenes will use the painting library only");
  } else if (await hasFile(P.venvPython)) {
    const code =
      "import sys; from huggingface_hub import snapshot_download; " +
      "snapshot_download('OpenVINO/LCM_Dreamshaper_v7-int8-ov', local_dir=sys.argv[1]); print('gen-ok')";
    const res = await sh(P.venvPython, ["-c", code, genDir], { allowFail: true });
    if (res.out?.includes("gen-ok") || (await hasFile(join(genDir, "model_index.json")))) {
      ok("LCM Dreamshaper v7 downloaded");
    } else warn("could not download the local image model; scenes will use the painting library");
  }
  return all;
}

/**
 * AI animation needs an NVIDIA GPU. Only on such a machine are CUDA torch and
 * diffusers installed (~3 GB); the video models themselves (~20 GB) download
 * from Hugging Face on the first animated run.
 */
async function stepAnimation({ verify, force }) {
  step("AI scene animation (NVIDIA GPU only)");

  const smi = await sh("nvidia-smi", ["--query-gpu=name,memory.total", "--format=csv,noheader"], {
    quiet: true,
    allowFail: true,
  }).catch(() => ({ out: "" }));
  const gpu = (smi.out ?? "").trim().split("\n")[0];
  if (!gpu || /not found|not recognized|failed/i.test(gpu)) {
    ok("no NVIDIA GPU - scenes use camera moves (this is fine)");
    return true;
  }
  ok(`GPU: ${gpu}`);

  const check = ["-c", "import torch, diffusers, bitsandbytes; assert torch.cuda.is_available(); print('anim-ok')"];
  const probe = await sh(P.venvPython, check, { quiet: true, allowFail: true });
  if (!force && probe.out?.includes("anim-ok")) {
    ok("torch (CUDA) and diffusers ready");
    return true;
  }
  if (verify) {
    warn("GPU present but animation packages missing - run `npm run setup`");
    return true;
  }

  await sh("uv", ["pip", "install", "--python", P.venvPython, "torch", "torchvision",
    "--index-url", "https://download.pytorch.org/whl/cu124"]);
  await sh("uv", ["pip", "install", "--python", P.venvPython,
    "diffusers>=0.35", "transformers", "accelerate", "sentencepiece", "ftfy", "imageio", "imageio-ffmpeg",
    "bitsandbytes", "protobuf"]);

  const after = await sh(P.venvPython, check, { quiet: true, allowFail: true });
  if (after.out?.includes("anim-ok")) ok("installed; models download on the first animated run (~20 GB)");
  else warn("animation packages installed but CUDA check failed; scenes will use camera moves");
  return true;
}

/**
 * The free script writer and picture checker. Used whenever the Claude CLI is
 * not installed, so the whole pipeline runs without any paid account.
 */
async function stepOllama({ verify }) {
  step("free AI writer + picture checker (Ollama, open models)");

  const model = process.env.OLLAMA_MODEL || "qwen3.5:9b";
  const version = await sh("ollama", ["--version"], { quiet: true, allowFail: true }).catch(() => null);
  if (!version || version.code !== 0) {
    warn("ollama not installed - get it free from https://ollama.com (or use the Claude CLI if you have a plan)");
    return true;
  }

  const list = await sh("ollama", ["list"], { quiet: true, allowFail: true });
  if (list.out?.split("\n").some((l) => l.startsWith(model))) {
    ok(`${model} ready`);
    return true;
  }
  if (verify) {
    warn(`${model} not pulled - run \`npm run setup\` or \`ollama pull ${model}\``);
    return true;
  }

  await sh("ollama", ["pull", model]);
  ok(`${model} pulled`);
  return true;
}

async function stepMusic({ verify }) {
  step("music bed (optional)");

  const files = await readdir(P.music).catch(() => []);
  const tracks = files.filter((f) => /\.(mp3|wav|m4a|ogg|flac)$/i.test(f));
  if (tracks.length) {
    ok(`${tracks.length} track(s) in data/music`);
    return true;
  }

  if (verify) {
    warn("no music in data/music - videos render narration-only");
    return true;
  }

  await mkdir(P.music, { recursive: true });
  const readme = [
    "# Music beds",
    "",
    "Drop CC0 / public-domain tracks here as .mp3 or .wav. The pipeline picks one",
    "per video, ducks it under the narration, and records its licence in the run",
    "credits.json.",
    "",
    "Known free sources:",
    "",
    "- Openverse audio, CC0 filter: https://openverse.org/search/audio",
    "- Pixabay Music, Pixabay licence: https://pixabay.com/music/",
    "- Free Music Archive, check each track licence: https://freemusicarchive.org/",
    "",
    "Music is optional. With this folder empty videos render narration-only, which",
    "is a normal style for faceless fact content.",
    "",
  ].join("\n");
  await writeFile(join(P.music, "README.md"), readme, "utf8");
  warn("data/music is empty - see data/music/README.md (videos still render)");
  return true;
}

async function stepDb({ verify }) {
  step("database (node:sqlite - no native build required)");
  if (verify) {
    if (await hasFile(P.db)) ok("data/app.db present");
    else warn("data/app.db not created yet (made on first run)");
    return true;
  }
  await mkdir(P.data, { recursive: true });
  // The schema is applied lazily by src/db/index.ts, so there is nothing to do
  // here beyond making sure the folder exists.
  ok("will be created on first run");
  return true;
}

// ----------------------------------------------------------------- main

const STEPS = {
  ffmpeg: stepFfmpeg,
  venv: stepVenv,
  deps: stepPythonDeps,
  models: stepModels,
  animation: stepAnimation,
  ollama: stepOllama,
  music: stepMusic,
  db: stepDb,
};

function parseOnly(argv) {
  const i = argv.findIndex((a) => a === "--only" || a.startsWith("--only="));
  if (i === -1) return null;
  const raw = argv[i].includes("=") ? argv[i].split("=")[1] : (argv[i + 1] ?? "");
  const list = raw.split(",").map((s) => s.trim()).filter(Boolean);
  return list.length ? list : null;
}

async function main() {
  const argv = process.argv.slice(2);
  const verify = argv.includes("--verify");
  const force = argv.includes("--force");
  const only = parseOnly(argv);

  const unknown = (only ?? []).filter((n) => !(n in STEPS));
  if (unknown.length) {
    console.error(`Unknown step(s): ${unknown.join(", ")}`);
    console.error(`Available: ${Object.keys(STEPS).join(", ")}`);
    process.exit(2);
  }

  const selected = Object.entries(STEPS).filter(([name]) => !only || only.includes(name));

  console.log(c(1, verify ? "Verifying toolchain" : "Setting up toolchain"));
  console.log(c(90, `project: ${ROOT}`));

  const results = {};
  for (const [name, fn] of selected) {
    try {
      results[name] = await fn({ verify, force });
    } catch (err) {
      bad(`${name}: ${err.message}`);
      results[name] = false;
    }
  }

  const failed = Object.entries(results)
    .filter(([, v]) => v === false)
    .map(([k]) => k);

  console.log("");
  if (failed.length) {
    console.log(c(31, `Incomplete: ${failed.join(", ")}`));
    console.log("Offline runs still work: npm run make -- --topic \"...\" --providers mock");
    process.exit(1);
  }
  console.log(c(32, verify ? "Toolchain OK." : "Setup complete."));
  if (!verify) {
    console.log("Try: npm run make -- --topic \"Octopuses have three hearts\" --providers mock");
  }
}

main().catch((err) => {
  bad(err.stack ?? String(err));
  process.exit(1);
});

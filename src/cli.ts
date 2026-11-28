import { join, basename } from "node:path";
import { readFile } from "node:fs/promises";
import {
  allMock,
  providerConfig,
  paths,
  type ContentMode,
  type ProviderConfig,
} from "./config.js";
import { buildProviders } from "./providers/index.js";
import { claudeCliAvailable } from "./providers/llm/claude-cli.js";
import { buildStages, STAGE_NAMES } from "./pipeline/stages/index.js";
import { listRuns, runPipeline } from "./pipeline/runner.js";
import { resolveFfmpeg } from "./video/ffmpeg.js";
import { logger, ms } from "./util/log.js";
import type { AssembleResult, QcResult, TopicInput } from "./types.js";

const log = logger("cli");

interface Args {
  command: string;
  flags: Map<string, string[]>;
}

function parseArgs(argv: string[]): Args {
  const command = argv[0] && !argv[0].startsWith("-") ? argv[0] : "make";
  const rest = command === argv[0] ? argv.slice(1) : argv;

  const flags = new Map<string, string[]>();
  let current: string | null = null;

  for (const token of rest) {
    if (token.startsWith("--")) {
      current = token.slice(2);
      if (!flags.has(current)) flags.set(current, []);
      // Support --flag=value as well as --flag value.
      const eq = current.indexOf("=");
      if (eq !== -1) {
        const name = current.slice(0, eq);
        const value = current.slice(eq + 1);
        flags.delete(current);
        if (!flags.has(name)) flags.set(name, []);
        flags.get(name)!.push(value);
        current = null;
      }
      continue;
    }
    if (current) flags.get(current)!.push(token);
  }

  return { command, flags };
}

const one = (args: Args, name: string): string | undefined => args.flags.get(name)?.[0];
const many = (args: Args, name: string): string[] => args.flags.get(name) ?? [];
const has = (args: Args, name: string): boolean => args.flags.has(name);

const USAGE = `automationvideo - verified facts to short vertical video

Usage:
  npm run make -- --topic "<topic>" [options]
  npm run runs
  npm run review

Options:
  --topic <text>        Subject of the video. Required.
  --mode <name>         explainer | story | recite | recite-explain. Default: explainer.
                          explainer       research, verify, then a factual story
                          story           devotional retelling, attributed to scripture
                          recite          verses you supply, quoted verbatim
                          recite-explain  each verse, then its meaning
  --fact "<text>"       A fact to build on. Repeatable. Stands in for the
                        research engine until it is built.
  --category <text>     e.g. science, history, psychology. Default: general.
  --seconds <n>         Target duration, 15-90. Default: 45.
  --tone <text>         Narrative tone hint for the script writer.

  Recitation series (--mode recite / recite-explain):
  --text <file>         The canonical text. One verse per line; # lines are comments.
                        Verses are quoted verbatim and never rewritten by the model.
  --text-name <text>    How to credit the text. Defaults to the filename.
  --episode <n>         Which episode of the series. Default: 1.
  --verses-per-episode <n>
                        Verses per episode. Default: 4.

  --language <code>     en | hi. Sets the narration language, voice, caption font
                        and speech model. Visual briefs stay in English. Default: en.
  --voice <id>          Kokoro voice. English: am_michael, af_bella, bm_george.
                        Hindi: hm_omega, hm_psi, hf_alpha, hf_beta.
                        Defaults to the language's own voice.

  --providers mock      Run entirely offline and free with stub providers.
  --llm <name>          claude-cli | ollama | mock. Default: claude-cli when
                        installed, otherwise ollama (free, local).
  --tts <name>          kokoro | mock
  --align <name>        whisper | estimate
  --media <name>        library (curated paintings, script written around
                        them; default for devotional modes) | hybrid (also
                        tries AI-made scenes) | local (all painted locally)
                        | gpu (every chunk painted to order on an NVIDIA GPU)
                        | pd (open archives) | ai (web generator) | mock
  --imageStyle <name>   cinematic | devotional. Default: cinematic.

  --run <id>            Resume an existing run directory.
  --from <stage>        Re-run this stage and everything after it.
  --force <stage>       Re-run just this stage. Repeatable.
  --until <stage>       Stop after this stage.
  --strict              Abort if any factual claim is unsupported.

Stages: ${STAGE_NAMES.join(" -> ")}`;

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));

  switch (args.command) {
    case "make":
      return commandMake(args);
    case "runs":
      return commandRuns();
    case "help":
    case "--help":
      console.log(USAGE);
      return;
    default:
      console.error(`Unknown command "${args.command}".\n\n${USAGE}`);
      process.exitCode = 2;
  }
}

async function commandMake(args: Args): Promise<void> {
  const topic = one(args, "topic");
  if (!topic) {
    console.error(`--topic is required.\n\n${USAGE}`);
    process.exitCode = 2;
    return;
  }

  const overrides: Partial<ProviderConfig> = {};
  if (one(args, "providers") === "mock") Object.assign(overrides, allMock());

  // Devotional modes default to the curated painting library, with the script
  // written around those paintings. Generated frames (--media hybrid) failed
  // the vision check on every scene tried, so they are opt-in only. Those videos are
  // always painted art, and requiring two extra flags every time invites one
  // of them to be forgotten and the whole video to come out photographic.
  const modeArg = one(args, "mode") ?? "explainer";
  if (modeArg !== "explainer" && one(args, "providers") !== "mock") {
    if (!one(args, "media")) overrides.media = "library";
    if (!one(args, "imageStyle")) overrides.imageStyle = "devotional";
  }

  for (const key of ["llm", "tts", "align", "media", "voice", "language", "imageStyle"] as const) {
    const value = one(args, key);
    if (value) (overrides as Record<string, string>)[key] = value;
  }

  // Free by default: the Claude CLI is used when it is installed (it needs a
  // Claude plan), and the open models in Ollama otherwise.
  if (!overrides.llm && !process.env.LLM_PROVIDER) {
    overrides.llm = (await claudeCliAvailable()) ? "claude-cli" : "ollama";
  }

  const providers = providerConfig(overrides);

  // Fail fast on a missing toolchain rather than part-way through a long run.
  await resolveFfmpeg();

  const mode = (one(args, "mode") ?? "explainer") as ContentMode;

  // Read the canonical text up front so a bad path fails before any model call.
  const textPath = one(args, "text");
  let sourceText = "";
  if (textPath) {
    try {
      sourceText = await readFile(textPath, "utf8");
    } catch (err) {
      console.error(`could not read --text ${textPath}: ${describe(err)}`);
      process.exitCode = 2;
      return;
    }
  }

  const input: TopicInput = {
    topic,
    facts: many(args, "fact"),
    category: one(args, "category") ?? "general",
    targetSeconds: Number(one(args, "seconds") ?? 45),
    tone: one(args, "tone") ?? "curious, emotional, documentary",
    mode,
    sourceText,
    sourceTextName: one(args, "text-name") ?? (textPath ? basename(textPath) : ""),
    episode: Number(one(args, "episode") ?? 1),
    versesPerEpisode: Number(one(args, "verses-per-episode") ?? 4),
  };

  for (const [flag, value] of [
    ["--seconds", input.targetSeconds],
    ["--episode", input.episode],
    ["--verses-per-episode", input.versesPerEpisode],
  ] as const) {
    if (!Number.isFinite(value)) {
      console.error(`${flag} must be a number`);
      process.exitCode = 2;
      return;
    }
  }

  const stages = buildStages(buildProviders(providers), {
    input,
    strict: has(args, "strict"),
  });

  log.info(
    `providers: llm=${providers.llm} tts=${providers.tts} ` +
      `align=${providers.align} media=${providers.media} ` +
      `lang=${providers.language} voice=${providers.voice} ` +
      `mode=${input.mode} style=${providers.imageStyle}`,
  );

  const started = Date.now();

  const result = await runPipeline(stages, {
    runId: one(args, "run"),
    topic,
    providers,
    from: one(args, "from"),
    force: many(args, "force"),
    until: one(args, "until"),
  });

  const render = result.bag["render"] as AssembleResult | undefined;
  const qc = result.bag["qc"] as QcResult | undefined;

  console.log("");
  console.log(`run        ${result.runId}`);
  console.log(`directory  ${result.runDir}`);

  if (render) {
    console.log(
      `video      ${join(result.runDir, render.file)} ` +
        `(${render.width}x${render.height}, ${render.durationSeconds.toFixed(1)}s)`,
    );
  }

  if (qc) {
    console.log(`qc         ${qc.status}`);
    for (const f of qc.failures) console.log(`  FAIL     ${f}`);
    for (const w of qc.warnings) console.log(`  warn     ${w}`);
  }

  console.log(`elapsed    ${ms(Date.now() - started)}`);
  console.log("");
  console.log("Review it with: npm run review");

  if (qc?.status === "NEEDS_REVISION") process.exitCode = 1;
}

async function commandRuns(): Promise<void> {
  const runs = await listRuns(30);

  if (!runs.length) {
    console.log(`No runs yet in ${paths.runs}`);
    return;
  }

  console.log(`${"RUN".padEnd(42)} ${"APPROVAL".padEnd(9)} ${"STAGES".padEnd(7)} TOPIC`);
  for (const r of runs) {
    const done = Object.values(r.stages).filter((s) => s.status === "done").length;
    const failed = Object.values(r.stages).some((s) => s.status === "failed");
    const stageCol = `${done}/${STAGE_NAMES.length}${failed ? "!" : ""}`;
    console.log(
      `${r.runId.padEnd(42)} ${r.approval.padEnd(9)} ${stageCol.padEnd(7)} ${r.topic.slice(0, 50)}`,
    );
  }
}

function describe(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

main().catch((err: unknown) => {
  const message = err instanceof Error ? err.message : String(err);
  log.error(message);
  if (process.env.LOG_LEVEL === "debug" && err instanceof Error) console.error(err.stack);
  process.exitCode = 1;
});

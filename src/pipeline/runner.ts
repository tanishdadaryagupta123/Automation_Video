import { join } from "node:path";
import { lockOwner, tryLock } from "../util/lock.js";
import { readdir } from "node:fs/promises";
import { paths, type ProviderConfig } from "../config.js";
import { ensureDir, exists, readJson, writeJson } from "../util/fs.js";
import { stableHash } from "../util/hash.js";
import { logger, ms, type Logger } from "../util/log.js";

const log = logger("pipeline");

/** Accumulated outputs, keyed by stage name. */
export type Bag = Record<string, unknown>;

export interface StageContext {
  runId: string;
  runDir: string;
  providers: ProviderConfig;
  log: Logger;
  /** Resolve a path inside this run's directory. */
  path(...parts: string[]): string;
  /** Record a value on the manifest for the review page. */
  note(key: string, value: unknown): void;
}

export interface StageDef<Out = unknown> {
  name: string;
  /** Artifact filename inside the run directory. */
  file: string;
  /** Stages whose output feeds this stage's cache key. */
  deps: readonly string[];
  /** Provider settings that change this stage's output. */
  configKeys: readonly (keyof ProviderConfig)[];
  /** Bump when the stage's logic changes, to invalidate cached output. */
  version: number;
  run(ctx: StageContext, bag: Bag): Promise<Out>;
}

export interface StageRecord {
  key: string;
  status: "done" | "failed";
  file: string;
  ms: number;
  finishedAt: string;
  error?: string;
}

export interface Manifest {
  runId: string;
  createdAt: string;
  updatedAt: string;
  topic: string;
  providers: ProviderConfig;
  stages: Record<string, StageRecord>;
  notes: Record<string, unknown>;
  /** Set by the review page. */
  approval: "pending" | "approved" | "rejected";
}

export interface RunOptions {
  runId?: string;
  topic: string;
  providers: ProviderConfig;
  /** Re-run this stage and everything after it. */
  from?: string;
  /** Re-run exactly these stages regardless of cache state. */
  force?: string[];
  /** Stop after this stage. */
  until?: string;
}

export function makeRunId(topic: string): string {
  const slug = topic
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-|-$/g, "")
    .slice(0, 40);
  const now = new Date();
  const stamp = [
    now.getFullYear(),
    String(now.getMonth() + 1).padStart(2, "0"),
    String(now.getDate()).padStart(2, "0"),
    "-",
    String(now.getHours()).padStart(2, "0"),
    String(now.getMinutes()).padStart(2, "0"),
    String(now.getSeconds()).padStart(2, "0"),
  ].join("");
  return `${stamp}-${slug || "untitled"}`;
}

/**
 * Write the manifest without clobbering fields the pipeline does not own.
 *
 * `approval` belongs to the review page, which can act while a long render is
 * still going. The pipeline holds its manifest in memory for the whole run, so
 * writing it back verbatim silently discards an approval made in the meantime.
 */
async function persistManifest(file: string, manifest: Manifest): Promise<void> {
  if (await exists(file)) {
    try {
      const onDisk = await readJson<Manifest>(file);
      if (onDisk.approval) manifest.approval = onDisk.approval;
    } catch {
      // A partial or corrupt manifest is simply replaced by this write.
    }
  }
  await writeJson(file, manifest);
}

function pick<T extends object, K extends keyof T>(obj: T, keys: readonly K[]): Pick<T, K> {
  const out = {} as Pick<T, K>;
  for (const k of keys) out[k] = obj[k];
  return out;
}

export interface RunResult {
  runId: string;
  runDir: string;
  manifest: Manifest;
  bag: Bag;
}

/**
 * Execute the stage list in order. A stage is skipped when its recorded cache
 * key still matches, which is what makes re-rendering assembly cheap without
 * re-synthesising voice or re-downloading media.
 */
export async function runPipeline(
  stages: readonly StageDef[],
  opts: RunOptions,
): Promise<RunResult> {
  const runId = opts.runId ?? makeRunId(opts.topic);
  const runDir = join(paths.runs, runId);
  await ensureDir(runDir);

  // One process per run: two makes of the same run (a dashboard redo while the
  // CLI is still going) overwrite each other's files and fight for the GPU.
  const lockFile = join(runDir, ".lock");
  const release = await tryLock(lockFile);
  if (!release) {
    throw new Error(
      `run ${runId} is already being made by process ${await lockOwner(lockFile)}; ` +
        "wait for it to finish or stop it first",
    );
  }
  try {
    return await runLocked(stages, opts, runId, runDir);
  } finally {
    await release();
  }
}

async function runLocked(
  stages: readonly StageDef[],
  opts: RunOptions,
  runId: string,
  runDir: string,
): Promise<RunResult> {
  const manifestFile = join(runDir, "manifest.json");
  const manifest: Manifest = (await exists(manifestFile))
    ? await readJson<Manifest>(manifestFile)
    : {
        runId,
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
        topic: opts.topic,
        providers: opts.providers,
        stages: {},
        notes: {},
        approval: "pending",
      };

  manifest.topic = opts.topic;
  manifest.providers = opts.providers;

  const names = stages.map((s) => s.name);
  const forced = new Set(opts.force ?? []);

  for (const f of forced) {
    if (!names.includes(f)) throw new Error(`--force: unknown stage "${f}". Known: ${names.join(", ")}`);
  }
  if (opts.from && !names.includes(opts.from)) {
    throw new Error(`--from: unknown stage "${opts.from}". Known: ${names.join(", ")}`);
  }
  if (opts.until && !names.includes(opts.until)) {
    throw new Error(`--until: unknown stage "${opts.until}". Known: ${names.join(", ")}`);
  }

  // Everything from --from onward is re-run, since later stages consume its output.
  const fromIndex = opts.from ? names.indexOf(opts.from) : -1;
  const untilIndex = opts.until ? names.indexOf(opts.until) : stages.length - 1;

  const bag: Bag = {};

  for (let i = 0; i < stages.length; i++) {
    const stage = stages[i]!;
    if (i > untilIndex) break;

    const ctx: StageContext = {
      runId,
      runDir,
      providers: opts.providers,
      log: logger(stage.name),
      path: (...parts) => join(runDir, ...parts),
      note: (key, value) => {
        manifest.notes[key] = value;
      },
    };

    const key = stableHash({
      v: stage.version,
      deps: pick(bag, stage.deps as readonly string[]),
      config: pick(opts.providers, stage.configKeys),
      topic: opts.topic,
    });

    const prior = manifest.stages[stage.name];
    const outFile = join(runDir, stage.file);
    const mustRun =
      forced.has(stage.name) ||
      (fromIndex >= 0 && i >= fromIndex) ||
      !prior ||
      prior.status !== "done" ||
      prior.key !== key ||
      !(await exists(outFile));

    if (!mustRun) {
      bag[stage.name] = await readJson(outFile);
      log.info(`${stage.name.padEnd(10)} ${dimReason("cached")}`);
      continue;
    }

    const started = Date.now();
    log.info(`${stage.name.padEnd(10)} running...`);

    try {
      const output = await stage.run(ctx, bag);
      const elapsed = Date.now() - started;
      await writeJson(outFile, output);
      bag[stage.name] = output;
      manifest.stages[stage.name] = {
        key,
        status: "done",
        file: stage.file,
        ms: elapsed,
        finishedAt: new Date().toISOString(),
      };
      manifest.updatedAt = new Date().toISOString();
      await persistManifest(manifestFile, manifest);
      log.info(`${stage.name.padEnd(10)} done in ${ms(elapsed)}`);
    } catch (err) {
      const elapsed = Date.now() - started;
      const message = err instanceof Error ? err.message : String(err);
      manifest.stages[stage.name] = {
        key,
        status: "failed",
        file: stage.file,
        ms: elapsed,
        finishedAt: new Date().toISOString(),
        error: message,
      };
      manifest.updatedAt = new Date().toISOString();
      await persistManifest(manifestFile, manifest);
      throw new Error(`stage "${stage.name}" failed after ${ms(elapsed)}: ${message}`, { cause: err });
    }
  }

  manifest.updatedAt = new Date().toISOString();
  await persistManifest(manifestFile, manifest);
  return { runId, runDir, manifest, bag };
}

const dimReason = (s: string) => (process.stdout.isTTY ? `\u001b[90m${s}\u001b[0m` : s);

/** Most recent run directories, newest first. */
export async function listRuns(limit = 25): Promise<Manifest[]> {
  const entries = await readdir(paths.runs, { withFileTypes: true }).catch(() => []);
  const dirs = entries.filter((e) => e.isDirectory()).map((e) => e.name).sort().reverse();

  const out: Manifest[] = [];
  for (const dir of dirs.slice(0, limit)) {
    const file = join(paths.runs, dir, "manifest.json");
    if (await exists(file)) {
      out.push(await readJson<Manifest>(file));
    }
  }
  return out;
}

export async function loadRun(runId: string): Promise<{ manifest: Manifest; bag: Bag }> {
  const runDir = join(paths.runs, runId);
  const manifest = await readJson<Manifest>(join(runDir, "manifest.json"));
  const bag: Bag = {};
  for (const [name, rec] of Object.entries(manifest.stages)) {
    const file = join(runDir, rec.file);
    if (rec.status === "done" && (await exists(file))) {
      bag[name] = await readJson(file);
    }
  }
  return { manifest, bag };
}

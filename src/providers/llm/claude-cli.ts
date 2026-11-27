import { join, delimiter } from "node:path";
import { run } from "../../util/exec.js";
import { exists } from "../../util/fs.js";
import { logger } from "../../util/log.js";
import { extractJson, type JsonRequest, type LlmProvider, type TextRequest, type VisionRequest } from "./types.js";

const log = logger("llm:claude");

const WIN = process.platform === "win32";
const EXE = WIN ? ".exe" : "";

/** Where npm puts the real binary, relative to the directory holding the shim. */
const PACKAGE_BIN = join("node_modules", "@anthropic-ai", "claude-code", "bin", `claude${EXE}`);

let cachedBinary: string | null = null;

/**
 * Find the actual Claude binary.
 *
 * On Windows `claude` on PATH is a .cmd shim, and Node refuses to spawn .cmd
 * without a shell (it was an argument-injection vector), so spawning it fails
 * with ENOENT. The shim just calls a real claude.exe inside the package, so we
 * locate that and run it directly rather than re-enabling a shell.
 */
export async function resolveClaudeBinary(): Promise<string> {
  if (cachedBinary) return cachedBinary;

  const override = process.env.CLAUDE_CLI_PATH;
  if (override && (await exists(override))) {
    cachedBinary = override;
    return cachedBinary;
  }

  const candidates: string[] = [];
  const home = process.env.USERPROFILE ?? process.env.HOME;

  if (process.env.APPDATA) candidates.push(join(process.env.APPDATA, "npm", PACKAGE_BIN));
  if (home) {
    candidates.push(join(home, ".claude", "local", `claude${EXE}`));
    candidates.push(join(home, ".npm-global", PACKAGE_BIN));
  }

  for (const dir of (process.env.PATH ?? "").split(delimiter).filter(Boolean)) {
    candidates.push(join(dir, PACKAGE_BIN));
    if (WIN) candidates.push(join(dir, `claude${EXE}`));
  }

  for (const candidate of candidates) {
    if (await exists(candidate)) {
      log.debug(`using ${candidate}`);
      cachedBinary = candidate;
      return cachedBinary;
    }
  }

  // On POSIX the PATH entry is a real script with a shebang, so the bare name
  // is spawnable and this is a working fallback rather than a guess.
  cachedBinary = "claude";
  return cachedBinary;
}

/**
 * Tools are switched off for generation calls: this provider is being used as a
 * text model, and letting it touch the filesystem mid-pipeline would make runs
 * non-reproducible.
 */
const BLOCKED_TOOLS = [
  "Bash",
  "Read",
  "Write",
  "Edit",
  "NotebookEdit",
  "WebSearch",
  "WebFetch",
  "Glob",
  "Grep",
  "Task",
  "TodoWrite",
];

interface CliResponse {
  result?: string;
  is_error?: boolean;
  subtype?: string;
  total_cost_usd?: number;
}

export interface ClaudeCliOptions {
  /** Model alias, e.g. "sonnet" or "opus". */
  model?: string;
  timeoutMs?: number;
}

/**
 * Uses the Claude Code CLI in print mode as a text model.
 *
 * Every call carries the CLI's own system prompt (~12k cached tokens), so cost
 * and latency are dominated by call *count*, not prompt size. The pipeline is
 * therefore built around a few large batched calls rather than many small ones.
 */
export function claudeCliLlm(opts: ClaudeCliOptions = {}): LlmProvider {
  const model = opts.model ?? "sonnet";
  const timeoutMs = opts.timeoutMs ?? 240_000;

  async function invoke(prompt: string, system: string | undefined, extraArgs: string[] = []): Promise<string> {
    const args = ["-p", "--output-format", "json", "--model", model];
    if (system) args.push("--append-system-prompt", system);
    if (extraArgs.length) args.push(...extraArgs);
    else args.push("--disallowed-tools", ...BLOCKED_TOOLS);

    const bin = await resolveClaudeBinary();

    // The prompt goes on stdin: narration prompts can exceed the Windows
    // command-line length limit.
    const { stdout, stderr, code } = await run(bin, args, {
      input: prompt,
      timeoutMs,
      check: false,
    });

    if (!stdout.trim()) {
      throw new Error(`claude cli produced no output (exit ${code}): ${stderr.trim().slice(0, 400)}`);
    }

    let parsed: CliResponse;
    try {
      parsed = JSON.parse(stdout.trim()) as CliResponse;
    } catch {
      throw new Error(`claude cli returned non-JSON: ${stdout.trim().slice(0, 400)}`);
    }

    if (parsed.is_error || parsed.subtype !== "success" || typeof parsed.result !== "string") {
      throw new Error(`claude cli error (${parsed.subtype}): ${String(parsed.result).slice(0, 400)}`);
    }

    if (parsed.total_cost_usd) {
      log.debug(`call cost basis $${parsed.total_cost_usd.toFixed(4)}`);
    }

    return parsed.result;
  }

  return {
    name: "claude-cli",

    async json<T>(req: JsonRequest<T>): Promise<T> {
      const maxAttempts = req.maxAttempts ?? 3;
      let lastError = "";

      for (let attempt = 1; attempt <= maxAttempts; attempt++) {
        const prompt =
          attempt === 1
            ? req.prompt
            : `${req.prompt}\n\nYour previous reply could not be used: ${lastError}\n` +
              "Reply with ONLY the corrected JSON. No prose, no code fence.";

        const system = [
          req.system,
          "Reply with a single valid JSON value and nothing else. No prose, no markdown fence.",
        ]
          .filter(Boolean)
          .join("\n\n");

        try {
          const raw = await invoke(prompt, system);
          const candidate = extractJson(raw);
          const parsed = req.schema.safeParse(candidate);
          if (parsed.success) return parsed.data;
          lastError = parsed.error.issues
            .slice(0, 8)
            .map((i) => `${i.path.join(".") || "(root)"}: ${i.message}`)
            .join("; ");
        } catch (err) {
          lastError = err instanceof Error ? err.message : String(err);
        }

        log.warn(`${req.label ?? "json"} attempt ${attempt}/${maxAttempts} unusable: ${lastError}`);
      }

      throw new Error(`claude cli could not produce valid "${req.label}" JSON: ${lastError}`);
    },

    async text(req: TextRequest): Promise<string> {
      return invoke(req.prompt, req.system);
    },

    async vision(req: VisionRequest): Promise<string> {
      // Vision needs the Read tool so the CLI can open the image itself.
      const prompt = `Look at the image at this path: ${req.imagePath}\n\n${req.prompt}`;
      return invoke(prompt, req.system, ["--allowed-tools", "Read"]);
    },
  };
}

export async function claudeCliAvailable(): Promise<boolean> {
  const bin = await resolveClaudeBinary();
  const { code } = await run(bin, ["--version"], { check: false, timeoutMs: 20_000 }).catch(() => ({
    code: -1,
  }));
  return code === 0;
}

import { join } from "node:path";
import { paths } from "../config.js";
import { exists } from "./fs.js";
import { run } from "./exec.js";

const exe = process.platform === "win32" ? ".exe" : "";

/** Path to the project venv interpreter, or null when setup has not been run. */
export async function venvPython(): Promise<string | null> {
  const bin = join(paths.venv, process.platform === "win32" ? "Scripts" : "bin", `python${exe}`);
  return (await exists(bin)) ? bin : null;
}

export async function requireVenvPython(): Promise<string> {
  const bin = await venvPython();
  if (!bin) {
    throw new Error(
      "python venv not found. Run `npm run setup`, or use --providers mock for an offline run.",
    );
  }
  return bin;
}

interface WorkerFailure {
  ok: false;
  error: string;
}

type WorkerResponse<T> = ({ ok: true } & T) | WorkerFailure;

/**
 * Run one of the scripts in src/python, passing the job as JSON on stdin and
 * parsing JSON from stdout.
 *
 * stdin/stdout rather than argv because narration text can exceed Windows'
 * command-line length limit and would need shell escaping besides.
 */
export async function runPythonWorker<T>(
  script: string,
  job: unknown,
  opts: { timeoutMs?: number } = {},
): Promise<T> {
  const python = await requireVenvPython();
  const scriptPath = join(paths.python, script);

  if (!(await exists(scriptPath))) {
    throw new Error(`python worker not found: ${scriptPath}`);
  }

  const { stdout, stderr } = await run(python, ["-I", scriptPath], {
    input: JSON.stringify(job),
    timeoutMs: opts.timeoutMs ?? 0,
    check: false,
    cwd: paths.root,
    // The workers also set this themselves; belt and braces, because the
    // Windows default (cp1252) silently corrupts non-Latin narration.
    env: { PYTHONIOENCODING: "utf-8" },
  });

  let parsed: WorkerResponse<T>;
  try {
    parsed = JSON.parse(stdout.trim()) as WorkerResponse<T>;
  } catch {
    const detail = (stderr || stdout).trim().split("\n").slice(-12).join("\n");
    throw new Error(`${script} produced no usable JSON:\n${detail}`);
  }

  if (!parsed.ok) throw new Error(`${script}: ${parsed.error}`);
  return parsed as T;
}

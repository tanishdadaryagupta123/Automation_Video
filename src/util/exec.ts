import { spawn } from "node:child_process";

export interface RunResult {
  code: number;
  stdout: string;
  stderr: string;
}

export interface RunOptions {
  cwd?: string;
  env?: Record<string, string | undefined>;
  /** Fail the promise when the exit code is non-zero. Default true. */
  check?: boolean;
  timeoutMs?: number;
  /** Text piped to the child's stdin. */
  input?: string;
  /** Called with each chunk of stderr, for progress reporting. */
  onStderr?: (chunk: string) => void;
}

/**
 * Spawn a binary without a shell. Arguments are passed as an array so paths
 * containing spaces (this project lives under "OneDrive - Sparrow ...") are
 * never re-parsed by a shell.
 */
export function run(cmd: string, args: string[], opts: RunOptions = {}): Promise<RunResult> {
  const { check = true, timeoutMs = 0 } = opts;
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, {
      cwd: opts.cwd,
      env: { ...process.env, ...opts.env },
      windowsHide: true,
      shell: false,
    });

    let stdout = "";
    let stderr = "";
    let timer: NodeJS.Timeout | undefined;
    let timedOut = false;

    if (timeoutMs > 0) {
      timer = setTimeout(() => {
        timedOut = true;
        child.kill();
      }, timeoutMs);
    }

    child.stdout?.on("data", (d) => (stdout += d.toString()));
    child.stderr?.on("data", (d) => {
      const s = d.toString();
      stderr += s;
      opts.onStderr?.(s);
    });

    if (opts.input !== undefined) {
      child.stdin?.end(opts.input);
    }

    child.on("error", (err) => {
      if (timer) clearTimeout(timer);
      reject(new Error(`failed to spawn ${cmd}: ${err.message}`));
    });

    child.on("close", (code) => {
      if (timer) clearTimeout(timer);
      const result: RunResult = { code: code ?? -1, stdout, stderr };
      if (timedOut) {
        reject(new Error(`${cmd} timed out after ${timeoutMs}ms`));
      } else if (check && result.code !== 0) {
        const detail = stderr.trim().split("\n").slice(-20).join("\n");
        reject(new Error(`${cmd} exited ${result.code}\n${detail}`));
      } else {
        resolve(result);
      }
    });
  });
}

/** True when the binary can be launched at all. */
export async function canRun(cmd: string, args: string[] = ["-version"]): Promise<boolean> {
  try {
    await run(cmd, args, { check: false, timeoutMs: 15_000 });
    return true;
  } catch {
    return false;
  }
}

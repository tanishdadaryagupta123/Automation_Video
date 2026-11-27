const LEVELS = { debug: 10, info: 20, warn: 30, error: 40 } as const;
export type Level = keyof typeof LEVELS;

const threshold = LEVELS[(process.env.LOG_LEVEL as Level) ?? "info"] ?? LEVELS.info;

const paint = (c: number, s: string) =>
  process.stdout.isTTY ? `\u001b[${c}m${s}\u001b[0m` : s;

const dim = (s: string) => paint(90, s);
const tag = (level: Level) =>
  ({ debug: dim("debug"), info: paint(36, "info "), warn: paint(33, "warn "), error: paint(31, "error") })[level];

function emit(level: Level, scope: string, msg: string, extra?: unknown) {
  if (LEVELS[level] < threshold) return;
  const line = `${tag(level)} ${dim(scope.padEnd(10))} ${msg}`;
  const stream = level === "error" || level === "warn" ? console.error : console.log;
  if (extra === undefined) stream(line);
  else stream(line, extra);
}

export interface Logger {
  debug(msg: string, extra?: unknown): void;
  info(msg: string, extra?: unknown): void;
  warn(msg: string, extra?: unknown): void;
  error(msg: string, extra?: unknown): void;
  child(scope: string): Logger;
}

export function logger(scope: string): Logger {
  return {
    debug: (m, e) => emit("debug", scope, m, e),
    info: (m, e) => emit("info", scope, m, e),
    warn: (m, e) => emit("warn", scope, m, e),
    error: (m, e) => emit("error", scope, m, e),
    child: (sub) => logger(`${scope}:${sub}`),
  };
}

/** Human-friendly duration, e.g. 1234 -> "1.2s". */
export const ms = (n: number) => (n < 1000 ? `${Math.round(n)}ms` : `${(n / 1000).toFixed(1)}s`);

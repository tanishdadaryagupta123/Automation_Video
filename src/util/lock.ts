import { open, readFile, rm, stat } from "node:fs/promises";
import { dirname } from "node:path";
import { ensureDir } from "./fs.js";

/**
 * A lock shared across processes: a file created exclusively, holding the
 * owner's PID. A lock whose owner is no longer running is stale and taken over,
 * so a crashed or killed job never blocks the next one.
 */
export async function tryLock(file: string): Promise<(() => Promise<void>) | null> {
  await ensureDir(dirname(file));
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const handle = await open(file, "wx");
      await handle.writeFile(String(process.pid));
      await handle.close();
      return async () => {
        // Only remove it if it is still ours.
        const owner = Number((await readFile(file, "utf8").catch(() => "")).trim());
        if (owner === process.pid) await rm(file, { force: true });
      };
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
      const owner = Number((await readFile(file, "utf8").catch(() => "")).trim());
      if (owner && isAlive(owner)) return null;
      // No PID yet: another process created the file and has not written to
      // it. That is a live holder, unless the file has been empty for a while.
      if (!owner) {
        const age = Date.now() - (await stat(file).then((s) => s.mtimeMs).catch(() => 0));
        if (age < 10_000) return null;
      }
      await rm(file, { force: true }); // stale: its owner has exited
    }
  }
  return null;
}

/** The PID holding a lock, if that process is still running. */
export async function lockOwner(file: string): Promise<number | null> {
  const owner = Number((await readFile(file, "utf8").catch(() => "")).trim());
  return owner && isAlive(owner) ? owner : null;
}

/**
 * Wait until the lock is free, then run `fn` holding it.
 *
 * Used for the GPU: two models loaded at once overflow a 16 GB card, Windows
 * then spills into system RAM, and both jobs slow to a crawl. Queueing them
 * is far faster than running them side by side.
 */
export async function withLock<T>(
  file: string,
  fn: () => Promise<T>,
  onWait?: (ownerPid: number) => void,
): Promise<T> {
  let release = await tryLock(file);
  let announced = false;
  while (!release) {
    const owner = await lockOwner(file);
    if (owner && !announced) {
      onWait?.(owner);
      announced = true;
    }
    await new Promise((r) => setTimeout(r, 5000));
    release = await tryLock(file);
  }
  try {
    return await fn();
  } finally {
    await release();
  }
}

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    // EPERM means it exists but belongs to someone else.
    return (err as NodeJS.ErrnoException).code === "EPERM";
  }
}

import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { lockOwner, tryLock, withLock } from "../src/util/lock.js";

async function tempLock(): Promise<string> {
  return join(await mkdtemp(join(tmpdir(), "lock-")), "x.lock");
}

describe("lock", () => {
  it("refuses a second holder while the first is alive", async () => {
    const file = await tempLock();
    const release = await tryLock(file);
    expect(release).not.toBeNull();
    expect(await tryLock(file)).toBeNull();
    expect(await lockOwner(file)).toBe(process.pid);
    await release!();
    expect(await lockOwner(file)).toBeNull();
  });

  it("takes over a lock left by a process that has exited", async () => {
    const file = await tempLock();
    await writeFile(file, "999999"); // no such process
    const release = await tryLock(file);
    expect(release).not.toBeNull();
    await release!();
  });

  it("runs queued work one at a time", async () => {
    const file = await tempLock();
    const order: string[] = [];
    const job = (name: string) =>
      withLock(file, async () => {
        order.push(`${name}-start`);
        await new Promise((r) => setTimeout(r, 50));
        order.push(`${name}-end`);
      });
    await Promise.all([job("a"), job("b")]);
    // Whichever got the lock first, the other started only after it ended.
    expect(order[1]).toBe(order[0]!.replace("-start", "-end"));
  }, 20_000);
});

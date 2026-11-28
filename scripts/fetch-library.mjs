#!/usr/bin/env node
/**
 * Downloads exactly the pictures listed in data/devotional/catalogue.json.
 *
 * Use this on a new machine. Unlike curate-devotional.mjs it does not search
 * Wikimedia again, so the catalogue -- including the descriptions the script
 * writer depends on -- stays exactly as committed.
 *
 *   node scripts/fetch-library.mjs
 */
import { createWriteStream } from "node:fs";
import { mkdir, readFile, rename, stat } from "node:fs/promises";
import { dirname, join } from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { fileURLToPath } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const CATALOGUE = join(ROOT, "data", "devotional", "catalogue.json");
const CONTACT = process.env.MEDIA_CONTACT?.trim() || "https://example.invalid/automationvideo";
const UA = `automationvideo-library/1.0 (${CONTACT})`;

const { entries } = JSON.parse(await readFile(CATALOGUE, "utf8"));
let fetched = 0, cached = 0, failed = 0;

for (const [i, e] of entries.entries()) {
  if (!e.file) continue;
  const dest = join(ROOT, e.file);
  const have = await stat(dest).catch(() => null);
  if (have && have.size > 20_000) { cached++; continue; }

  await mkdir(dirname(dest), { recursive: true });
  try {
    const res = await fetch(e.url, { headers: { "user-agent": UA }, redirect: "follow", signal: AbortSignal.timeout(120_000) });
    if (!res.ok || !res.body) throw new Error(`HTTP ${res.status}`);
    await pipeline(Readable.fromWeb(res.body), createWriteStream(`${dest}.part`));
    await rename(`${dest}.part`, dest);
    fetched++;
    console.log(`[${i + 1}/${entries.length}] ${e.id} ok`);
  } catch (err) {
    failed++;
    console.log(`[${i + 1}/${entries.length}] ${e.id} FAILED: ${err.message}`);
  }
  // Wikimedia throttles bursts.
  await new Promise((r) => setTimeout(r, 900));
}

console.log(`\n${fetched} downloaded, ${cached} already present, ${failed} failed`);
if (failed) console.log("Re-run to retry the failures.");
process.exitCode = failed ? 1 : 0;

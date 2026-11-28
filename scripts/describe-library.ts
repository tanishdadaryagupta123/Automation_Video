/**
 * Writes a one-line description of what each library image actually shows.
 *
 * Commons titles are often just a name ("Khatushyam.jpg", "Sita in exile.jpg"),
 * which is not enough for the script writer to build a line around a picture.
 * Descriptions are stored in the catalogue, so this runs once per new image.
 *
 *   npx tsx scripts/describe-library.ts            # describe what is missing
 *   npx tsx scripts/describe-library.ts --force    # redo all
 */
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { paths } from "../src/config.js";
import { claudeCliLlm } from "../src/providers/llm/claude-cli.js";

const CATALOGUE = join(paths.data, "devotional", "catalogue.json");
const CONCURRENCY = 3;

interface Entry {
  id: string;
  subject: string;
  title: string;
  file?: string;
  description?: string;
  hasText?: boolean;
}

const force = process.argv.includes("--force");
const catalogue = JSON.parse(await readFile(CATALOGUE, "utf8")) as { entries: Entry[] };
const llm = claudeCliLlm();
if (!llm.vision) throw new Error("the LLM provider has no vision support");

const todo = catalogue.entries.filter((e) => e.file && (force || !e.description));
console.log(`describing ${todo.length} of ${catalogue.entries.length} images`);

let done = 0;
let saving = Promise.resolve();
const save = () => {
  saving = saving.then(() => writeFile(CATALOGUE, JSON.stringify(catalogue, null, 2) + "\n", "utf8"));
  return saving;
};

async function describeOne(e: Entry): Promise<void> {
  const answer = await llm.vision!({
    imagePath: join(paths.root, e.file!),
    label: `describe-${e.id}`,
    prompt: [
      `This image is catalogued as: "${e.title}" (subject: ${e.subject}).`,
      "Describe what is actually visible, for a video editor choosing a picture for a narrated line.",
      "Name the figures (deities, people) you can identify, what they are doing, and the setting.",
      "",
      "Reply with exactly two lines:",
      "DESCRIPTION: <one sentence, at most 30 words>",
      "TEXT: YES if large readable writing, captions or a printed title occupy a noticeable part of the image, else NO",
    ].join("\n"),
  });

  const description = /DESCRIPTION:\s*(.+)/i.exec(answer)?.[1]?.trim();
  if (!description) throw new Error(`unparseable answer: ${answer.slice(0, 120)}`);
  e.description = description.slice(0, 240);
  e.hasText = /TEXT:\s*YES/i.test(answer);
}

let next = 0;
await Promise.all(
  Array.from({ length: CONCURRENCY }, async () => {
    while (next < todo.length) {
      const e = todo[next++]!;
      try {
        await describeOne(e);
        await save();
        console.log(`[${++done}/${todo.length}] ${e.id}: ${e.description}${e.hasText ? " (has text)" : ""}`);
      } catch (err) {
        console.log(`[skip] ${e.id}: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
  }),
);
await saving;
console.log("done");

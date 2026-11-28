#!/usr/bin/env node
/**
 * Build a curated library of public-domain devotional artwork.
 *
 * Generated keyword search cannot do this job: searching a general archive for
 * "Lord Ram" returns Ram Singh and Lord Ward Gallery, and "folded hands"
 * returns a 17th-century European etching. So subjects are searched by
 * deliberate, hand-written queries instead, every result is filtered on licence
 * and resolution, and the catalogue records exactly which file was chosen.
 *
 *   node scripts/curate-devotional.mjs            # gather candidates, write catalogue
 *   node scripts/curate-devotional.mjs --download # also fetch the images
 *
 * Nothing here is automatic-by-keyword: the SUBJECTS table below is the
 * curation, and it is meant to be edited by a human who knows the material.
 */
import { mkdir, readFile, writeFile, stat } from "node:fs/promises";
import { createHash } from "node:crypto";
import { createWriteStream } from "node:fs";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const OUT_DIR = join(ROOT, "data", "devotional");
const CATALOGUE = join(OUT_DIR, "catalogue.json");

const CONTACT = process.env.MEDIA_CONTACT?.trim() || "https://example.invalid/automationvideo";
const UA = `automationvideo/0.1 (${CONTACT})`;

/** Minimum long edge. The frame is 1920 tall, so anything smaller gets soft. */
const MIN_LONG_EDGE = 1100;

/**
 * Curated subjects. `queries` are deliberate Commons searches, `require` are
 * words that must appear in the title for a result to count, and `exclude`
 * removes the near-misses that keyword matching otherwise drags in.
 */
/**
 * Deities share their names with real people, especially Indian royalty, so a
 * title naming the deity is not enough on its own. These knock out the
 * portraits that otherwise sail through: "Visakham Thirunal Rama Varma of
 * Travancore" is a maharaja, not Rama.
 */
/**
 * The ten Sikh Gurus, and Sikh religious vocabulary.
 *
 * Pahari and Rajput painting schools produced a great deal of Sikh religious
 * art, so a search for "Pahari miniature" returns Guru Nanak and Guru Arjan
 * alongside Hindu subjects. Putting a Sikh Guru on screen during the Hanuman
 * Chalisa misrepresents both traditions, and it is not something a viewer
 * should have to catch.
 */
const OTHER_TRADITIONS = [
  "nanak", "angad", "amar das", "ram das", "arjan", "hargobind", "har rai",
  "har krishan", "tegh bahadur", "gobind singh", "gobind rai",
  "sikh", "granth", "khalsa", "amritsar", "golden temple", "namdhari", "singh ji",
  // Other traditions whose iconography is distinct and must not be substituted.
  "jain", "tirthankara", "mahavira", "buddha", "bodhisattva", "jesus", "christ",
  "mecca", "quran", "mughal emperor",
];

/** Secular court scenes: painted in the same schools, but not devotional. */
const SECULAR_SCENES = [
  "durbar", "darbar", "courtier", "maharana", "nawab", "nobleman", "hunt",
  "hunting", "polo", "harem", "zenana", "wedding procession of a prince",
  "entertained by", "receiving", "in audience",
];

/**
 * Specific files known to be unusable, listed by name because no word filter
 * can catch them.
 *
 * Each entry here was inspected by eye with the catalogue correctly mapped.
 * (An earlier version of this list wrongly condemned two good paintings: the
 * download cache was keyed by list position at the time, so the files being
 * looked at were not the ones the titles described.)
 */
const BLOCKED_TITLES = [
  // A photograph of a framed print on a wall: frame, glass glare, and the
  // print's own Devanagari heading, which collides with burned-in captions.
  "krishna and arjuna on chariot painting",
  // The same Vishvarupa painting photographed in its frame; the cropped file
  // of it is kept instead.
  " vishnu vishvarupa.jpg ",
];

/**
 * Nudity and erotic themes. Vastraharan (Krishna taking the bathing gopis'
 * clothes) is a classic subject and a legitimate one in its own telling, but
 * it shows unclothed figures, and it was placed under Krishna's teaching on
 * karma in a Gita Jayanti video. Nothing in a general-purpose devotional
 * library should be able to do that.
 */
const UNSUITABLE_THEMES = [
  "vastraharan", "vastra haran", "vastraharana", "stealing gopi", "bathing",
  "nude", "erotic", "lovers", "painting the breast", "kama sutra", "toilette",
];

const GLOBAL_EXCLUDE = [
  "thirunal", "travancore", "maharaja", "maharani", "mysore", "bayi", "rani ",
  "h.h.", "sir ", "highness", "portrait of", "photograph of h", "varma of",
  "stamp", "coin", "banknote", "logo", "poster for", "film", "movie", "cinema",
  "map", "diagram", "chart", "graph", "signature", "book cover",
  ...OTHER_TRADITIONS,
  ...SECULAR_SCENES,
  ...UNSUITABLE_THEMES,
];

/**
 * Each query declares the art form it returns.
 *
 * Inferring the form from the title does not work: "Rama, Sita and Lakshmana
 * leaving the palace of Ayodhya" is an 18th-century miniature and says so
 * nowhere in its name. The query that found it is reliable, because the query
 * is the curation.
 */
const SUBJECTS = [
  {
    id: "hanuman",
    label: "Hanuman",
    queries: [
      { q: "Raja Ravi Varma Hanuman", form: "painting" },
      { q: "Hanuman painting lithograph", form: "painting" },
      { q: "Hanuman Ramayana manuscript painting", form: "painting" },
      { q: "Hanuman carrying mountain painting", form: "painting" },
      { q: "Hanuman Ramayana folio miniature", form: "painting" },
      { q: "Hanuman idol temple sculpture", form: "sculpture" },
      { q: "Anjaneya statue", form: "sculpture" },
    ],
    require: ["hanuman", "anjaneya"],
    // "Hanuman Dhoka" and "Hanumandhoka" are a Kathmandu palace, not the deity.
    exclude: [
      "singh", "costume", "getup", "macaque", "festival", "bar", "chalisa book",
      "dhoka", "mahankal", "municipility", "municipality",
    ],
  },
  {
    id: "rama",
    label: "Rama",
    queries: [
      { q: "Raja Ravi Varma Rama", form: "painting" },
      { q: "Rama Sita Lakshmana painting", form: "painting" },
      { q: "Ramapanchayan lithograph", form: "painting" },
      { q: "Ramayana miniature painting Rama", form: "painting" },
      { q: "Rama Ramayana folio watercolour", form: "painting" },
    ],
    require: ["rama", "ram "],
    // "Rama Varma" is the Travancore royal family name, not the deity.
    exclude: [
      "ram singh", "ramakrishna", "ramadan", "ramesh", "rampur", "battering",
      "rama varma", "ramanujam", "ramaswamy",
    ],
  },
  {
    id: "sita",
    label: "Sita",
    queries: [
      { q: "Raja Ravi Varma Sita", form: "painting" },
      { q: "Sita painting Ramayana", form: "painting" },
      { q: "Sita Ramayana miniature folio", form: "painting" },
    ],
    require: ["sita"],
    exclude: ["sitar", "situation"],
  },
  {
    id: "shiva",
    label: "Shiva",
    queries: [
      { q: "Raja Ravi Varma Shiva", form: "painting" },
      { q: "Shiva painting lithograph", form: "painting" },
      { q: "Shiva Parvati miniature painting", form: "painting" },
      { q: "Nataraja bronze", form: "sculpture" },
    ],
    require: ["shiva", "siva", "nataraja"],
    exclude: ["shivaji"],
  },
  {
    id: "ganesha",
    label: "Ganesha",
    queries: [
      { q: "Raja Ravi Varma Ganesha", form: "painting" },
      { q: "Ganesha painting lithograph", form: "painting" },
      { q: "Ganesha miniature painting folio", form: "painting" },
      { q: "Ganesha bronze sculpture", form: "sculpture" },
    ],
    require: ["ganesh", "ganapati"],
    exclude: [],
  },
  {
    id: "krishna",
    label: "Krishna",
    queries: [
      { q: "Raja Ravi Varma Krishna", form: "painting" },
      { q: "Krishna painting lithograph", form: "painting" },
      { q: "Krishna Pahari miniature painting", form: "painting" },
    ],
    require: ["krishna"],
    exclude: ["krishnan", "krishnagar"],
  },
  {
    id: "devi",
    label: "Devi / Durga / Lakshmi",
    queries: [
      { q: "Raja Ravi Varma Lakshmi", form: "painting" },
      { q: "Raja Ravi Varma Saraswati", form: "painting" },
      { q: "Durga painting lithograph", form: "painting" },
    ],
    require: ["lakshmi", "saraswati", "durga", "devi"],
    exclude: [],
  },
  {
    id: "guru",
    label: "Guru / sage",
    queries: [
      { q: "Indian sage rishi painting miniature", form: "painting" },
      { q: "guru disciple Indian miniature painting", form: "painting" },
      { q: "Tulsidas Valmiki painting", form: "painting" },
      { q: "ascetic hermit India painting folio", form: "painting" },
    ],
    // Deliberately does NOT accept a bare "guru": in Indian painting that word
    // overwhelmingly returns Sikh Gurus. Only Hindu sage vocabulary qualifies.
    require: ["sage", "rishi", "muni", "ascetic", "hermit", "sadhu", "tulsidas", "valmiki"],
    exclude: ["guru nanak", "guru arjan", "guru angad", "guru gobind"],
  },
  {
    /**
     * Khatu Shyam Ji (Barbarika). Photographs only, deliberately: he is a
     * comparatively modern devotional focus, so there is no public-domain
     * painted tradition of him, and modern poster art of him is in copyright.
     * The narrative is carried by the mahabharata subject instead.
     */
    id: "khatushyam",
    label: "Khatu Shyam Ji (temple and shrine)",
    queries: [
      { q: "Khatu Shyam temple Rajasthan", form: "photograph" },
      { q: "Khatushyamji mandir Sikar", form: "photograph" },
      { q: "Shyam Kund Khatu", form: "photograph" },
      { q: "Barbarika", form: "photograph" },
    ],
    require: ["khatu", "khatushyam", "shyam", "barbarika", "reengus"],
    exclude: ["shyamala", "shyamali", "shyam nagar", "shyam benegal"],
    // No painted tradition exists for him, so the usual painting-heavy quota
    // would starve this subject down to two images.
    quota: { photograph: 10, painting: 10, sculpture: 4 },
  },
  {
    /**
     * The Bhagavad Gita specifically: the dialogue on the chariot and the
     * universal form. Kept separate from the wider Mahabharata set so a line
     * about Krishna's teaching is offered the teaching, not a battle.
     */
    id: "gita",
    label: "Bhagavad Gita (dialogue and Vishvarupa), painted",
    queries: [
      { q: "Krishna Arjuna Kurukshetra", form: "painting" },
      { q: "Dialogue between Krishna and Arjuna", form: "painting" },
      { q: "Krishna Arjuna Gita", form: "painting" },
      { q: "Vishvarupa", form: "painting" },
      { q: "Vishnu Vishvarupa painting", form: "painting" },
      { q: "Bhagavad Gita manuscript folio", form: "painting" },
    ],
    require: [
      "gita", "vishvarupa", "visvarupa", "krishna and arjuna", "krishna arjuna",
      "arjuna and his charioteer",
    ],
    exclude: [
      "statue", "carving", "relief", "angkor", "bhaktapur", "kashmir", "rishikesh",
      "mandir", "mg17876", "bishnupur", "lord krishna and arjuna", "press", "cover",
      "on chariot painting",
      // Inspected by eye and rejected: stone sculptures filed under painting
      // queries, an Indonesian batik, and a manuscript page that is mostly
      // Devanagari text and would collide with the burned-in captions.
      "lacma", "mathura", "batik", "illustrated-sanskrit", "sanskrit-chapter",
      "manuscript copy", "verses", "devanagari", "chapter",
    ],
    quota: { painting: 12 },
  },
  {
    id: "mahabharata",
    label: "Mahabharata narrative, painted",
    queries: [
      { q: "Mahabharata painting manuscript folio", form: "painting" },
      { q: "Kurukshetra battle painting", form: "painting" },
      { q: "Krishna Arjuna chariot painting", form: "painting" },
      { q: "Pandava Mahabharata miniature painting", form: "painting" },
      { q: "Bhima Ghatotkacha painting", form: "painting" },
      { q: "Bhagavad Gita Krishna Arjuna painting", form: "painting" },
      { q: "Vishvarupa painting Krishna universal form", form: "painting" },
      { q: "Gitopadesha Krishna Arjuna", form: "painting" },
    ],
    require: [
      "mahabharata", "kurukshetra", "arjuna", "pandava", "kaurava", "bhima",
      "ghatotkacha", "chariot", "battle", "gita", "vishvarupa", "visvarupa",
      "gitopadesha",
    ],
    exclude: ["modern", "poster", "comic", "film", "press", "book", "cover", "page"],
    quota: { painting: 14 },
  },
  {
    id: "temple",
    label: "Temple and palace, painted",
    queries: [
      { q: "Indian miniature painting temple shrine", form: "painting" },
      { q: "Kangra painting palace courtyard", form: "painting" },
      { q: "Mewar painting palace architecture", form: "painting" },
      { q: "Hindu temple gopuram photograph", form: "photograph" },
    ],
    require: ["temple", "gopuram", "mandir", "shrine", "palace", "courtyard"],
    exclude: ["ruins excavation", "model", "map"],
  },
  {
    id: "lamp",
    label: "Lamps, offerings and worship, painted",
    queries: [
      { q: "Indian miniature painting puja worship offering", form: "painting" },
      { q: "Indian painting aarti lamp devotion", form: "painting" },
      { q: "diya oil lamp India", form: "photograph" },
    ],
    require: ["lamp", "diya", "deepam", "aarti", "puja", "worship", "offering", "devotion"],
    exclude: [],
  },
  {
    id: "landscape",
    label: "Sacred landscape, painted",
    queries: [
      { q: "Pahari painting landscape hills river", form: "painting" },
      { q: "Indian miniature painting river forest landscape", form: "painting" },
      { q: "Ragamala painting landscape", form: "painting" },
      { q: "Himalaya sunrise mountains", form: "photograph" },
    ],
    require: [
      "landscape", "river", "forest", "hills", "mountain", "ragamala", "pahari",
      "himalaya", "ganges", "ganga", "ghat",
    ],
    exclude: ["map", "diagram", "satellite"],
  },
];

/*
 * There is deliberately no general "Indian miniature" subject.
 *
 * It was tried as a universal painted fallback and had to be removed: those
 * schools also produced secular raja portraits and erotic Radha-Krishna
 * painting, and one of those landed under a verse asking Hanuman for strength
 * and wisdom. Filtering that corpus is whack-a-mole. An unmatched scene now
 * falls back to the video's own dominant deity instead, which is curated.
 */

const ok = (s) => console.log(`  ok   ${s}`);
const warn = (s) => console.log(` warn   ${s}`);

async function api(params) {
  const url = `https://commons.wikimedia.org/w/api.php?${new URLSearchParams(params)}`;
  const res = await fetch(url, {
    headers: { "user-agent": UA, accept: "application/json" },
    signal: AbortSignal.timeout(30_000),
  });
  if (!res.ok) throw new Error(`commons ${res.status}`);
  return res.json();
}

function stripHtml(v) {
  return String(v ?? "")
    .replace(/<[^>]*>/g, "")
    .replace(/&amp;/g, "&")
    .replace(/\s+/g, " ")
    .trim();
}

/** Public domain, or a CC licence with no NC/ND restriction. */
function licenceOk(name) {
  const l = name.toLowerCase();
  if (l.includes("nc") || l.includes("nd") || l.includes("fair")) return false;
  return /public domain|pd|cc0|cc by|by-sa/.test(l);
}

async function searchSubject(subject) {
  const found = new Map();

  for (const { q: query, form } of subject.queries) {
    let json;
    try {
      json = await api({
        action: "query",
        format: "json",
        generator: "search",
        gsrsearch: query,
        gsrnamespace: "6",
        gsrlimit: "20",
        prop: "imageinfo",
        iiprop: "url|size|extmetadata",
      });
    } catch (err) {
      warn(`${subject.id}: "${query}" failed (${err.message})`);
      continue;
    }

    for (const page of Object.values(json.query?.pages ?? {})) {
      const info = page.imageinfo?.[0];
      if (!info?.url || !info.width || !info.height) continue;

      const title = String(page.title ?? "").replace(/^File:/, "");
      const lower = ` ${title.toLowerCase()} `;
      const url = info.url.split("?")[0];

      if (!/\.(jpe?g|png)$/i.test(url)) continue;
      if (Math.max(info.width, info.height) < MIN_LONG_EDGE) continue;

      // The curation: the title must name the subject, and must not contain a
      // known near-miss. This is what keeps Ram Singh out of a Rama search.
      if (subject.require.length && !subject.require.some((r) => lower.includes(r))) continue;
      if (subject.exclude.some((x) => lower.includes(x))) continue;
      if (GLOBAL_EXCLUDE.some((x) => lower.includes(x))) continue;
      if (BLOCKED_TITLES.some((x) => lower.includes(x))) continue;

      const meta = info.extmetadata ?? {};
      const licence = stripHtml(meta.LicenseShortName?.value ?? meta.License?.value ?? "unknown");
      if (!licenceOk(licence)) continue;

      found.set(url, {
        // From the URL, so an id names one picture forever. A running counter
        // was reused across queries and gave up to four paintings one id.
        id: `${subject.id}:${createHash("sha1").update(url).digest("hex").slice(0, 8)}`,
        subject: subject.id,
        title,
        url,
        pageUrl: info.descriptionurl ?? url,
        creator: stripHtml(meta.Artist?.value ?? "unknown"),
        licence,
        width: info.width,
        height: info.height,
        query,
        // Declared by the query, not guessed from the title.
        artform: form,
      });
    }
  }

  // Keep a quota per art form rather than one global top-N, or a subject whose
  // sculptures happen to be higher resolution ends up with no paintings at all
  // and cannot be used for a painted-style video.
  const ranked = [...found.values()].sort((a, b) => score(b) - score(a));
  // Weighted toward paintings: the devotional look is painted art, and a
  // photograph cut between miniatures is what makes a reel read as a slideshow.
  // A subject with no painted tradition overrides this; see khatushyam.
  const quota = { painting: 10, sculpture: 2, photograph: 2, ...(subject.quota ?? {}) };
  const kept = [];

  for (const entry of ranked) {
    const left = quota[entry.artform] ?? 0;
    if (left <= 0) continue;
    quota[entry.artform] = left - 1;
    kept.push(entry);
  }

  return kept;
}

function score(c) {
  const portrait = c.height >= c.width ? 1 : 0.55;
  const res = Math.min(1, (c.width * c.height) / (1600 * 2400));
  return portrait * 0.6 + res * 0.4;
}

async function download(entry, dest) {
  const res = await fetch(entry.url, {
    headers: { "user-agent": UA },
    redirect: "follow",
    signal: AbortSignal.timeout(90_000),
  });
  if (!res.ok || !res.body) throw new Error(`HTTP ${res.status}`);
  const tmp = `${dest}.part`;
  await pipeline(Readable.fromWeb(res.body), createWriteStream(tmp));
  const { size } = await stat(tmp);
  if (size < 20_000) throw new Error(`only ${size} bytes`);
  const { rename } = await import("node:fs/promises");
  await rename(tmp, dest);
  return size;
}

async function main() {
  const wantDownload = process.argv.includes("--download");
  await mkdir(OUT_DIR, { recursive: true });

  if (!process.env.MEDIA_CONTACT) {
    warn("MEDIA_CONTACT not set; Wikimedia answers 429 without a contact in the User-Agent");
  }

  const catalogue = [];

  for (const subject of SUBJECTS) {
    console.log(`\n==> ${subject.label}`);
    const candidates = await searchSubject(subject);

    if (!candidates.length) {
      warn(`${subject.id}: nothing passed the filters`);
      continue;
    }

    for (const c of candidates) {
      console.log(
        `  ${String(c.width)}x${String(c.height)}`.padEnd(14) +
          `${c.licence.slice(0, 16).padEnd(18)}${c.title.slice(0, 54)}`,
      );
    }

    if (wantDownload) {
      const dir = join(OUT_DIR, subject.id);
      await mkdir(dir, { recursive: true });
      for (const [i, c] of candidates.entries()) {
        const ext = c.url.toLowerCase().endsWith(".png") ? ".png" : ".jpg";
        // Named by a hash of the source URL, never by list position. Position
        // changes whenever the queries do, and a position-named cache then
        // hands back whatever artwork used to sit at that index: the catalogue
        // goes on describing one picture while the file on disk is another.
        const name = `${subject.id}-${createHash("sha1").update(c.url).digest("hex").slice(0, 12)}${ext}`;
        const file = join(dir, name);
        const rel = `data/devotional/${subject.id}/${name}`;

        // Idempotent: re-running to refresh the catalogue must not re-fetch
        // half a gigabyte of images that are already on disk.
        const existing = await stat(file).catch(() => null);
        if (existing && existing.size > 20_000) {
          c.file = rel;
          ok(`${c.title.slice(0, 44)} (cached)`);
          continue;
        }

        try {
          const size = await download(c, file);
          c.file = rel;
          ok(`${c.title.slice(0, 44)} (${(size / 1024 / 1024).toFixed(1)} MB)`);
        } catch (err) {
          warn(`${c.title.slice(0, 44)}: ${err.message}`);
        }
        // Space requests out; these archives throttle bursts.
        await new Promise((r) => setTimeout(r, 900));
      }
    }

    catalogue.push(...candidates);
  }

  // Keep descriptions written by describe-library.ts for pictures that are
  // still in the catalogue; re-describing 100 images takes a long time.
  const previous = JSON.parse(await readFile(CATALOGUE, "utf8").catch(() => '{"entries":[]}'));
  const known = new Map(previous.entries.map((e) => [e.id, e]));
  for (const c of catalogue) {
    const old = known.get(c.id);
    if (old?.description) Object.assign(c, { description: old.description, hasText: old.hasText });
  }

  await writeFile(CATALOGUE, JSON.stringify({ generatedAt: new Date().toISOString(), entries: catalogue }, null, 2) + "\n", "utf8");
  console.log(`\nCatalogue: ${catalogue.length} entries -> ${CATALOGUE}`);
  if (!wantDownload) console.log("Re-run with --download to fetch the images.");
}

main().catch((err) => {
  console.error(err.stack ?? String(err));
  process.exit(1);
});

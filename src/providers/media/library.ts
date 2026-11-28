import { copyFile, readFile } from "node:fs/promises";
import { dirname, join, extname } from "node:path";
import { paths } from "../../config.js";
import { ensureDir, exists } from "../../util/fs.js";
import { logger } from "../../util/log.js";
import type { MediaCandidate } from "../../types.js";
import { scoreCandidate, type MediaProvider, type MediaSearchRequest } from "./types.js";

const log = logger("media:library");

const CATALOGUE_FILE = join(paths.data, "devotional", "catalogue.json");

interface CatalogueEntry {
  id: string;
  subject: string;
  title: string;
  url: string;
  pageUrl: string;
  creator: string;
  licence: string;
  width: number;
  height: number;
  /** Declared by the curation query that found this entry. */
  artform?: ArtForm;
  /** Repo-relative path, present once the image has been downloaded. */
  file?: string;
  /** What the image actually shows, written by scripts/describe-library.ts. */
  description?: string;
  /** Large readable writing in the picture; avoided where possible. */
  hasText?: boolean;
}

interface Catalogue {
  generatedAt: string;
  entries: CatalogueEntry[];
}

/**
 * Words that point at a catalogue subject.
 *
 * Deliberately a hand-written table rather than a search. Devotional subjects
 * are a small, known cast, and the alternative -- matching a generated brief
 * against open-web titles -- returned a Sikh guru for "Ram" and a European
 * etching for "folded hands".
 */
const SUBJECT_ALIASES: Record<string, string[]> = {
  hanuman: ["hanuman", "anjaneya", "bajrang", "bajrangbali", "maruti", "pavanputra", "pavan"],
  rama: ["rama", "ram", "raghubar", "raghuvar", "raghuvir", "raghupati", "raghav", "ayodhya"],
  sita: ["sita", "janaki", "vaidehi"],
  shiva: ["shiva", "shiv", "mahadev", "nataraja", "shankar", "kailash"],
  ganesha: ["ganesha", "ganesh", "ganapati", "vinayaka", "gajanana"],
  // Listed before krishna and mahabharata on purpose: ties between subjects
  // resolve in this order, and a brief about the Gita should reach Gita art
  // before a childhood-lila painting or a battle scene.
  gita: [
    "gita", "bhagavad", "vishvarupa", "cosmic", "universal", "sermon", "teaching",
    "counsel", "charioteer", "kurukshetra", "arjuna", "manuscript",
  ],
  krishna: ["krishna", "govinda", "gopal", "madhav", "vasudeva", "radha"],
  khatushyam: ["khatu", "khatushyam", "barbarika", "shyam", "sheesh", "khatushyamji"],
  mahabharata: [
    "mahabharata", "kurukshetra", "arjuna", "pandava", "kaurava", "bhima",
    "ghatotkacha", "chariot", "battlefield", "battle", "warrior", "bow", "arrow",
    "gita", "vishvarupa", "charioteer",
  ],
  devi: ["lakshmi", "saraswati", "durga", "devi", "parvati", "kali", "goddess"],
  guru: [
    "guru", "sage", "rishi", "muni", "ascetic", "hermit", "teacher", "saint",
    "tulsidas", "valmiki", "disciple", "devotee",
  ],
  temple: ["temple", "mandir", "sanctum", "gopuram", "shrine", "ashram", "courtyard", "pillar"],
  lamp: ["lamp", "diya", "deepam", "aarti", "incense", "offering", "marigold", "flame", "garland"],
  landscape: [
    "mountain", "himalaya", "river", "ganga", "ganges", "ghat", "forest", "sky",
    "dawn", "sunrise", "sunset", "twilight", "cloud", "ocean", "landscape",
  ],
};

/**
 * Used when a brief names nothing recognisable and no hint was supplied.
 *
 * Deliberately settings, never a generic art pool: a broad "Indian miniature"
 * fallback also contains secular court portraits and erotic painting, and one
 * of those under a devotional verse is far worse than a plain temple.
 */
const FALLBACK_SUBJECTS = ["temple", "landscape", "lamp"];

/**
 * Backdrop subjects. Everything else names something the shot is *about*, and
 * a named subject is worth breaking visual style for; a backdrop is not.
 */
const SETTING_SUBJECTS = ["temple", "lamp", "landscape"];

/**
 * How a work was made. Mixing these inside one video is what makes it read as
 * a slideshow: a modern temple photograph next to an 18th-century miniature
 * have nothing in common visually, however apt each is on its own.
 */
export type ArtForm = "painting" | "sculpture" | "photograph";

const PAINTING_HINTS = [
  "painting", "lithograph", "oleograph", "print", "miniature", "ravi varma",
  "watercolour", "watercolor", "manuscript", "folio", "illustration", "drawing",
  "pahari", "kalamkari", "madhubani", "patachitra", "chitrakathi", "mural", "fresco",
];

const SCULPTURE_HINTS = ["statue", "bronze", "murti", "idol", "carving", "relief", "sculpture"];

/**
 * Last-resort classification from the title.
 *
 * The catalogue records the form declared by the query that found each entry,
 * which is what should normally be used: titles are unreliable, and
 * "Rama, Sita and Lakshmana leaving the palace of Ayodhya" is an 18th-century
 * miniature that says so nowhere in its name.
 */
export function classifyArtForm(title: string): ArtForm {
  const t = title.toLowerCase();
  if (PAINTING_HINTS.some((h) => t.includes(h))) return "painting";
  if (SCULPTURE_HINTS.some((h) => t.includes(h))) return "sculpture";
  return "photograph";
}

function artFormOf(entry: CatalogueEntry): ArtForm {
  return entry.artform ?? classifyArtForm(entry.title);
}

let cached: Catalogue | null = null;

async function loadCatalogue(): Promise<Catalogue> {
  if (cached) return cached;

  if (!(await exists(CATALOGUE_FILE))) {
    throw new Error(
      `no devotional catalogue at ${CATALOGUE_FILE}\n` +
        "Build it with: node scripts/curate-devotional.mjs --download",
    );
  }

  cached = JSON.parse(await readFile(CATALOGUE_FILE, "utf8")) as Catalogue;
  return cached;
}

/**
 * Serves scene imagery from a curated, pre-vetted local library.
 *
 * Everything here was chosen deliberately and is already on disk, so there is
 * no search to go wrong, no rate limit, no watermark, and no chance of showing
 * the wrong deity. Resolution is far higher than the free generator manages.
 */
export interface LibraryOptions {
  /**
   * Preferred visual family. Entries outside it are kept as a last resort, so
   * a thin subject still gets a picture rather than none.
   */
  preferArtForm?: ArtForm;
}

export function libraryMedia(opts: LibraryOptions = {}): MediaProvider {
  const preferred = opts.preferArtForm;

  return {
    name: "library",

    async search(req: MediaSearchRequest): Promise<MediaCandidate[]> {
      const catalogue = await loadCatalogue();
      const available = catalogue.entries.filter((e) => e.file);

      if (!available.length) {
        throw new Error(
          "the devotional catalogue has no downloaded images.\n" +
            "Run: node scripts/curate-devotional.mjs --download",
        );
      }

      const subjects = matchSubjects(req.brief);

      // Prefer what the brief names; then the video's own dominant subject;
      // then settings. Never anything outside the video's cast.
      const usable = [
        ...new Set([
          ...subjects,
          ...(req.fallbackHint ? [req.fallbackHint] : []),
          ...FALLBACK_SUBJECTS,
        ]),
      ];

      // Rank by how specifically the subject was named: a brief mentioning
      // Hanuman should exhaust Hanuman artwork before falling back to a temple.
      const onStyle = (e: CatalogueEntry) => !preferred || artFormOf(e) === preferred;
      const entriesFor = (subject: string) => available.filter((e) => e.subject === subject);
      const styleFirst = (list: CatalogueEntry[]) => [
        ...list.filter(onStyle),
        ...list.filter((e) => !onStyle(e)),
      ];

      // A named subject outranks style; a setting does not.
      //
      // Showing the actual subject is the point of the shot, so a photograph of
      // Khatu Shyam beats a painting of something else in a video about him.
      // But a setting named in passing is only backdrop, and letting a stock
      // landscape photograph outrank a painting there is what breaks the look.
      const named = usable.filter((s) => !SETTING_SUBJECTS.includes(s));
      const settings = usable.filter((s) => SETTING_SUBJECTS.includes(s));

      const primary = named.flatMap((s) => styleFirst(entriesFor(s)));
      const rest = styleFirst(settings.flatMap(entriesFor));

      // Rotate within the on-style set so scenes sharing a brief differ.
      const offset = primary.length ? (req.variant ?? 0) % primary.length : 0;
      const rotated = [...primary.slice(offset), ...primary.slice(0, offset)];

      const picked = [...rotated, ...rest];
      if (!picked.length) picked.push(...available);

      // The script writer's own choice goes first, ahead of anything matched.
      const pinned = req.pinnedId ? available.find((e) => e.id === req.pinnedId) : undefined;
      if (pinned) {
        const at = picked.findIndex((e) => e.id === pinned.id);
        if (at !== -1) picked.splice(at, 1);
        picked.unshift(pinned);
      }

      log.debug(
        `"${req.brief.slice(0, 40)}" -> ${usable.join("/")} ` +
          `(${primary.length} primary, ${rest.length} fallback)`,
      );

      return picked.slice(0, Math.max(req.limit, 8)).map((entry) => {
        const base = {
          id: entry.id,
          // A local path; download() copies it rather than fetching anything.
          url: join(paths.root, entry.file!).split("\\").join("/"),
          pageUrl: entry.pageUrl,
          title: entry.title,
          creator: entry.creator,
          license: entry.licence,
          licenseUrl: entry.pageUrl,
          source: `library/${entry.subject}`,
          width: entry.width,
          height: entry.height,
        };
        // Curated, so relevance is a given; only picture quality separates them.
        return {
          ...base,
          score: Math.max(0.6, scoreCandidate(base)),
          ...(entry.id === pinned?.id ? { pinned: true } : {}),
        };
      });
    },

    async download(candidate: MediaCandidate, dest: string): Promise<void> {
      await ensureDir(dirname(dest));
      if (!(await exists(candidate.url))) {
        throw new Error(`catalogue image missing from disk: ${candidate.url}`);
      }
      await copyFile(candidate.url, dest);
    },
  };
}

export interface PictureChoice {
  id: string;
  subject: string;
  form: ArtForm;
  description: string;
}

/**
 * Every usable library picture, described, for the script writer to build
 * lines around. Pictures with large writing on them are left out: captions
 * sit on top of the frame and two layers of text are unreadable.
 */
export async function pictureMenu(opts: LibraryOptions = {}): Promise<PictureChoice[]> {
  const catalogue = await loadCatalogue().catch(() => null);
  if (!catalogue) return [];
  return catalogue.entries
    .filter((e) => e.file && !e.hasText)
    .filter((e) => !opts.preferArtForm || artFormOf(e) === opts.preferArtForm || e.subject === "khatushyam")
    .map((e) => ({
      id: e.id,
      subject: e.subject,
      form: artFormOf(e),
      description: e.description ?? e.title.replace(/\.(jpe?g|png|webp|tiff?)$/i, ""),
    }));
}

/** Subjects named in a brief, most specific first. */
export function matchSubjects(brief: string): string[] {
  const text = brief.toLowerCase().replace(/[^a-z0-9\s]/g, " ");
  const hits: Array<{ subject: string; at: number }> = [];

  for (const [subject, aliases] of Object.entries(SUBJECT_ALIASES)) {
    let earliest = Infinity;
    for (const alias of aliases) {
      // Whole words only, with an optional plural. Substring matching would
      // find "sita" in "sitar" and "ram" in "Ramadan"; requiring an exact word
      // would miss "lamps" and "ghats", which briefs use constantly.
      const at = text.search(new RegExp(`\\b${escapeRegex(alias)}s?\\b`));
      if (at !== -1) earliest = Math.min(earliest, at);
    }
    if (earliest !== Infinity) hits.push({ subject, at: earliest });
  }

  // Deities before settings: a brief naming both Hanuman and a temple wants
  // Hanuman, with the temple as the fallback.
  // Figures before settings: a brief naming both a guru and a temple wants the
  // guru, with the temple as the fallback.
  const rank = (s: string) => (["temple", "lamp", "landscape"].includes(s) ? 1 : 0);

  return hits
    .sort((a, b) => rank(a.subject) - rank(b.subject) || a.at - b.at)
    .map((h) => h.subject);
}

function escapeRegex(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** Extension of a catalogue entry, for naming the copy in the run directory. */
export function entryExtension(url: string): string {
  const ext = extname(url).toLowerCase();
  return /^\.(jpe?g|png|webp)$/.test(ext) ? ext : ".jpg";
}

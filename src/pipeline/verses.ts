/**
 * Splitting a canonical text into verses and episodes.
 *
 * Kept deliberately simple and line-based: one line of the source file is one
 * verse. Scripture is punctuated inconsistently across editions, and guessing
 * at danda placement would silently regroup someone's text. Letting the file's
 * own line breaks decide means what you see in the file is what appears on
 * screen.
 */

export interface Episode {
  /** Verses in this episode, in order. */
  verses: string[];
  /** 1-based index of the first verse. */
  from: number;
  /** 1-based index of the last verse. */
  to: number;
  /** Total verses in the whole text. */
  total: number;
  /** How many episodes the text divides into at this size. */
  episodes: number;
  episode: number;
}

/**
 * One verse per non-empty line. Lines starting with `#` are comments, so a
 * source file can carry a title and attribution without them being recited.
 */
export function parseVerses(text: string): string[] {
  return text
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0 && !line.startsWith("#"));
}

export function selectEpisode(verses: string[], episode: number, perEpisode: number): Episode {
  if (verses.length === 0) throw new Error("the source text contains no verses");
  if (perEpisode < 1) throw new Error("versesPerEpisode must be at least 1");

  const episodes = Math.ceil(verses.length / perEpisode);

  if (episode < 1 || episode > episodes) {
    throw new Error(
      `episode ${episode} is out of range: this text divides into ${episodes} episode(s) ` +
        `of ${perEpisode} verse(s) (${verses.length} verses total)`,
    );
  }

  const startIndex = (episode - 1) * perEpisode;
  const slice = verses.slice(startIndex, startIndex + perEpisode);

  return {
    verses: slice,
    from: startIndex + 1,
    to: startIndex + slice.length,
    total: verses.length,
    episodes,
    episode,
  };
}

/** True for the modes whose narration is quoted verbatim from a source text. */
export function isReciteMode(mode: string): boolean {
  return mode === "recite" || mode === "recite-explain";
}

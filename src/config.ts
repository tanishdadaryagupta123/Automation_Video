import { fileURLToPath } from "node:url";
import { dirname, join, resolve } from "node:path";

const here = dirname(fileURLToPath(import.meta.url));
export const ROOT = resolve(here, "..");

export const paths = {
  root: ROOT,
  vendor: join(ROOT, "vendor"),
  ffmpegDir: join(ROOT, "vendor", "ffmpeg"),
  models: join(ROOT, "vendor", "models"),
  venv: join(ROOT, ".venv"),
  data: join(ROOT, "data"),
  db: join(ROOT, "data", "app.db"),
  cache: join(ROOT, "data", "cache"),
  music: join(ROOT, "data", "music"),
  runs: join(ROOT, "runs"),
  python: join(ROOT, "src", "python"),
} as const;

/**
 * Output format. Fixed for v1: 9:16 vertical short-form.
 * 30 fps and an even pixel count are both required by libx264 + yuv420p.
 */
export const video = {
  width: 1080,
  height: 1920,
  fps: 30,
  /** CRF 20 is visually clean for photographic content at this resolution. */
  crf: 20,
  preset: "medium",
  /** Keyframe every 2s, which platforms prefer for short-form. */
  gop: 60,
  audioBitrate: "192k",
  audioRate: 48_000,
} as const;

export const audio = {
  /** Integrated loudness target. -14 LUFS is the de facto short-form standard. */
  targetLufs: -14,
  truePeakDb: -1.5,
  /** Music sits well under narration; ducking lowers it further while speaking. */
  musicGainDb: -22,
  duckRatio: 8,
} as const;

export const timing = {
  /** Silence inserted between narration lines. Gives the edit room to breathe. */
  lineGapSeconds: 0.22,
  /** Pause after a question or a trailing "...": lets the hook hang. */
  beatGapSeconds: 0.6,
  /** Pause before the final line, so the payoff or call to action lands. */
  finalGapSeconds: 0.5,
  /** Music-only hold after the last word, instead of an abrupt cut. */
  tailSeconds: 1.2,
  /** Default crossfade length between scenes. */
  transitionSeconds: 0.4,
  /** A scene shorter than this is merged into its neighbour. */
  minSceneSeconds: 1.8,
  /** A scene longer than this is split so the visuals keep moving. */
  maxSceneSeconds: 7.0,
  /**
   * Below this nothing is a usable reel, whatever the mode. The per-run target
   * governs everything above it; see checkDuration.
   */
  absoluteMinSeconds: 10,
  /** Script-length warning threshold, and the platform ceiling. */
  maxTotalSeconds: 75,
} as const;

/**
 * Per-language settings. Everything that differs between an English and a Hindi
 * video lives here, so adding a language is a data change rather than a code
 * change.
 */
export interface LanguageProfile {
  code: string;
  /** Human name used in the script prompt. */
  name: string;
  /** Kokoro's `lang` argument. */
  kokoroLang: string;
  defaultVoice: string;
  /** faster-whisper model: the ".en" models are English-only. */
  whisperModel: string;
  /** ISO code passed to whisper for transcription. */
  whisperLanguage: string;
  /** Must contain glyphs for the script; Arial has no Devanagari. */
  fontName: string;
  /** Kokoro speaking rate for this language; 1.0 is the model's own pace. */
  ttsSpeed?: number;
  fontSize: number;
  maxWordsPerChunk: number;
  maxCharsPerChunk: number;
  /** Average glyph advance as a fraction of font size, for width estimates. */
  charWidthEm: number;
  /**
   * Extra letter spacing for the headline style, in pixels.
   *
   * Must be 0 for scripts with combining marks: tracking separates a Devanagari
   * consonant from its matras, and libass then renders the orphaned marks on
   * dotted placeholder circles.
   */
  headlineSpacing: number;
}

export const languages: Record<string, LanguageProfile> = {
  en: {
    code: "en",
    name: "English",
    kokoroLang: "en-us",
    defaultVoice: "am_michael",
    whisperModel: "base.en",
    whisperLanguage: "en",
    fontName: "Arial",
    fontSize: 72,
    maxWordsPerChunk: 4,
    maxCharsPerChunk: 26,
    charWidthEm: 0.56,
    headlineSpacing: 2,
  },
  hi: {
    code: "hi",
    name: "Hindi, written in Devanagari script",
    kokoroLang: "hi",
    // hm_omega / hm_psi are male, hf_alpha / hf_beta female.
    defaultVoice: "hm_omega",
    // Not base.en: the English-only models cannot transcribe Hindi at all.
    whisperModel: "base",
    whisperLanguage: "hi",
    // Nirmala UI ships with Windows and covers Devanagari; Arial does not.
    fontName: "Nirmala UI",
    // Kokoro's Hindi at 1.0 measured 2.5 words/s: slow and even for Reels,
    // where Hindi storytelling runs nearer 2.8-3.2.
    ttsSpeed: 1.08,
    fontSize: 72,
    maxWordsPerChunk: 4,
    // Devanagari packs more meaning per character and stacks matras, so fewer
    // characters fill the same width.
    maxCharsPerChunk: 22,
    charWidthEm: 0.62,
    // Zero: tracking breaks Devanagari shaping.
    headlineSpacing: 0,
  },
};

export function languageProfile(code: string): LanguageProfile {
  const profile = languages[code];
  if (!profile) {
    throw new Error(
      `unknown language "${code}". Known: ${Object.keys(languages).join(", ")}`,
    );
  }
  return profile;
}

/**
 * The opening preview: a fast flash of images from across the video, shown
 * under the hook line so a viewer sees what is coming before deciding to
 * scroll on. It occupies the opening scene's own slot, so it costs no extra
 * duration and moves no downstream timing.
 */
export const montage = {
  /**
   * Off: a review found the flash of six paintings made the first two seconds
   * unreadable (its first frame was a busy, low-contrast miniature) and
   * spoiled pictures shown later anyway. The hook line now opens on one bold
   * picture of its own dramatic moment instead.
   */
  enabled: false,
  /** How many images to flash. More than this and none of them registers. */
  shots: 6,
  /** Skip it when the opening scene is too short for the flashes to read. */
  minSceneSeconds: 1.5,
} as const;

export const captions = {
  outlineWidth: 6,
  /**
   * Distance from the bottom edge. Reels overlays the username, caption and
   * audio line up to about 500 px from the bottom on a 1920 px frame.
   */
  marginBottom: 520,
  /** Distance from the top edge for the per-scene emphasis line. */
  headlineMarginTop: 300,
  /** Keeps captions clear of the like / comment / share column on the right. */
  marginSide: 130,
  primaryColour: "&H00FFFFFF",
  highlightColour: "&H0000E5FF",
  outlineColour: "&H00000000",
} as const;

/**
 * What kind of video this is. The mode decides only where the script comes
 * from; voice, scene cutting, visuals, captions and assembly are shared.
 */
export type ContentMode = "explainer" | "story" | "recite" | "recite-explain";

export const CONTENT_MODES: ContentMode[] = ["explainer", "story", "recite", "recite-explain"];

/**
 * Image styling presets. The generator defaults to a Western, modern,
 * photographic look, so the style has to be stated explicitly or devotional
 * subjects come back as stock photography.
 */
export interface ImageStyle {
  name: string;
  suffix: string;
}

export const imageStyles: Record<string, ImageStyle> = {
  cinematic: {
    name: "cinematic",
    suffix:
      "cinematic film still, dramatic volumetric lighting, rich atmosphere, " +
      "sharp focus throughout, highly detailed, photorealistic, vertical composition, " +
      "historically accurate period detail, no anachronisms, no modern objects",
  },
  devotional: {
    name: "devotional",
    suffix:
      "traditional Indian devotional poster art, classical Hindu calendar art style, " +
      "rich saturated colours, gold ornamentation, soft divine glow and halo, " +
      "intricate temple detail, lotus and marigold motifs, serene reverent expression, " +
      "painted illustration, vertical composition, no modern objects",
  },
};

export function imageStyle(name: string): ImageStyle {
  const style = imageStyles[name];
  if (!style) {
    throw new Error(`unknown image style "${name}". Known: ${Object.keys(imageStyles).join(", ")}`);
  }
  return style;
}

export type LlmProviderName = "claude-cli" | "ollama" | "mock";
export type TtsProviderName = "kokoro" | "edge" | "piper" | "mock";
export type AlignProviderName = "whisper" | "estimate";
export type MediaProviderName = "pd" | "ai" | "library" | "local" | "hybrid" | "gpu" | "mock";

export interface ProviderConfig {
  llm: LlmProviderName;
  tts: TtsProviderName;
  align: AlignProviderName;
  media: MediaProviderName;
  /** Language code; selects the voice, whisper model and caption font. */
  language: string;
  /** Image styling preset: cinematic | devotional. */
  imageStyle: string;
  /** Overrides the language profile's default voice when set. */
  voice: string;
  ollamaHost: string;
  ollamaModel: string;
  /** Ollama vision model for picture checks; empty disables them. */
  ollamaVisionModel: string;
  whisperModel: string;
}

const env = process.env;

export function providerConfig(overrides: Partial<ProviderConfig> = {}): ProviderConfig {
  const language = overrides.language ?? env.LANGUAGE ?? "en";
  const profile = languageProfile(language);

  const base: ProviderConfig = {
    llm: (env.LLM_PROVIDER as LlmProviderName) ?? "claude-cli",
    tts: (env.TTS_PROVIDER as TtsProviderName) ?? "kokoro",
    align: (env.ALIGN_PROVIDER as AlignProviderName) ?? "whisper",
    media: (env.MEDIA_PROVIDER as MediaProviderName) ?? "pd",
    language,
    imageStyle: env.IMAGE_STYLE || "cinematic",
    // The language's own voice and model are the defaults; an explicit flag or
    // env var still wins, so a Hindi run cannot silently use an English voice.
    // `||` not `??`: an empty env var should fall back to the language default
    // rather than selecting a nameless voice.
    voice: env.TTS_VOICE || profile.defaultVoice,
    ollamaHost: env.OLLAMA_HOST ?? "http://127.0.0.1:11434",
    // One open model for writing and for the picture checks, so a free setup
    // downloads a single 6.6 GB model.
    ollamaModel: env.OLLAMA_MODEL || "qwen3.5:9b",
    ollamaVisionModel: env.OLLAMA_VISION_MODEL ?? "qwen3.5:9b",
    whisperModel: env.WHISPER_MODEL || profile.whisperModel,
  };
  return { ...base, ...stripUndefined(overrides) };
}

/** `--providers mock` switches every provider at once, for offline runs. */
export function allMock(): Partial<ProviderConfig> {
  return { llm: "mock", tts: "mock", align: "estimate", media: "mock" };
}

function stripUndefined<T extends object>(o: T): Partial<T> {
  return Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined)) as Partial<T>;
}

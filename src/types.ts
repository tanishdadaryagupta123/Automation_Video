/**
 * The data model that flows between pipeline stages. Each stage reads the
 * previous stage's output and writes its own; everything here is JSON, so a run
 * can be inspected, diffed and resumed from disk.
 */

import type { ContentMode } from "./config.js";

export type { ContentMode };

// ---------------------------------------------------------------- topic

export interface TopicInput {
  topic: string;
  /** Facts supplied by the user. In v1 these stand in for the research engine. */
  facts: string[];
  category: string;
  targetSeconds: number;
  /** Narrative tone hint passed to the script writer. */
  tone: string;
  /** Which kind of video this is; decides where the script comes from. */
  mode: ContentMode;
  /**
   * Verbatim text for the recite modes, e.g. the Hanuman Chalisa.
   *
   * Sacred and canonical text is presented, never generated: in recite modes
   * the model is asked only for imagery and explanation, and these lines are
   * copied through unchanged.
   */
  sourceText: string;
  /** Human-readable provenance of `sourceText`, recorded in the credits. */
  sourceTextName: string;
  /** 1-based episode number for a series. */
  episode: number;
  /** How many verses one episode covers. */
  versesPerEpisode: number;
}

// ---------------------------------------------------------------- research

export type SourceType =
  | "government"
  | "university"
  | "science"
  | "database"
  | "news"
  | "reference"
  | "user-supplied"
  | "other";

/** Tier 1 is most authoritative; tier 4 (blogs, forums) can never alone support a fact. */
export type SourceTier = 1 | 2 | 3 | 4;

export interface Source {
  id: string;
  url: string;
  domain: string;
  title: string;
  sourceType: SourceType;
  tier: SourceTier;
  reliability: number;
  excerpt: string;
  retrievedAt: string;
}

export interface ResearchResult {
  topic: string;
  summary: string;
  sources: Source[];
  candidateClaims: string[];
}

// ---------------------------------------------------------------- script

/** Beats of the emotional story structure from the product spec. */
export type LineRole =
  | "hook"
  | "curiosity"
  | "context"
  | "discovery"
  | "emotion"
  | "surprise"
  | "payoff"
  | "ending";

export interface NarrationLine {
  /** Stable id, e.g. "L01". Used to tie voice clips, timings and scenes together. */
  id: string;
  role: LineRole;
  /** The spoken words. */
  text: string;
  /**
   * True when `text` is quoted verbatim from a canonical source rather than
   * written by the model. Quotations are never fact-checked as assertions, and
   * the review page marks them so a reader can see what was not generated.
   */
  quoted?: boolean;
  /** Short overlay text, usually 1-3 words. */
  onScreenText: string;
  /** Description of what the viewer should see; drives the media search. */
  visualBrief: string;
  /**
   * Library picture the script writer built this line around. When present
   * the visuals stage shows exactly this picture rather than searching.
   */
  pictureId?: string;
  /** Ids of sources backing this line. Required when `factual` is true. */
  sourceIds: string[];
  /** True when the line asserts something checkable, as opposed to framing. */
  factual: boolean;
}

export interface ScriptResult {
  title: string;
  lines: NarrationLine[];
  caption: string;
  hashtags: string[];
  cta: string;
  estimatedSeconds: number;
}

// ---------------------------------------------------------------- fact check

export type ClaimStatus = "verified" | "uncertain" | "unsupported";

export interface ClaimVerdict {
  lineId: string;
  claim: string;
  status: ClaimStatus;
  confidence: number;
  supportingSourceIds: string[];
  reasoning: string;
}

export interface FactCheckResult {
  verdicts: ClaimVerdict[];
  passed: boolean;
  /** Human-readable reasons the script must not be published as-is. */
  blocking: string[];
}

// ---------------------------------------------------------------- voice

export interface VoiceClip {
  lineId: string;
  /** Path relative to the run directory. */
  file: string;
  seconds: number;
}

export interface VoiceResult {
  provider: string;
  voice: string;
  clips: VoiceClip[];
  /** Concatenated narration track, relative to the run directory. */
  file: string;
  totalSeconds: number;
  /** Silence inserted between lines, in seconds. */
  gapSeconds: number;
  /**
   * Silence after each line but the last (length = lines - 1). Longer after a
   * question or before the payoff, so the story has beats. Older runs lack it
   * and use gapSeconds throughout.
   */
  gaps?: number[];
  /** Silence after the last line, so the ending lands instead of cutting off. */
  tailSeconds?: number;
}

// ---------------------------------------------------------------- alignment

export interface Word {
  text: string;
  start: number;
  end: number;
  lineId: string;
}

export interface LineTiming {
  lineId: string;
  start: number;
  end: number;
}

export interface AlignResult {
  provider: string;
  words: Word[];
  lineTimings: LineTiming[];
  totalSeconds: number;
}

// ---------------------------------------------------------------- scenes

export type CameraMove =
  | "zoom-in"
  | "zoom-out"
  | "pan-left"
  | "pan-right"
  | "pan-up"
  | "pan-down"
  | "static";

/** Names match ffmpeg xfade transitions, except "cut" which means no xfade. */
export type Transition = "cut" | "fade" | "slideleft" | "slideright" | "wipeup" | "smoothleft" | "dissolve";

export interface Scene {
  index: number;
  lineIds: string[];
  /** Seconds on the narration timeline. */
  start: number;
  end: number;
  duration: number;
  visualBrief: string;
  onScreenText: string;
  camera: CameraMove;
  /** Transition *into* this scene. Scene 0 is always "cut". */
  transition: Transition;
  transitionSeconds: number;
}

export interface SceneResult {
  scenes: Scene[];
  totalSeconds: number;
}

// ---------------------------------------------------------------- visuals

export interface MediaCandidate {
  id: string;
  /** Direct URL of the full-size file. */
  url: string;
  pageUrl: string;
  title: string;
  creator: string;
  license: string;
  licenseUrl: string;
  /** Which provider returned it, e.g. "wikimedia". */
  source: string;
  width: number;
  height: number;
  score: number;
  /**
   * Generated from this scene's own brief rather than found by search. Such a
   * candidate is the intended picture by construction, so the visuals stage
   * uses it directly instead of asking the model to choose.
   */
  madeToOrder?: boolean;
  /** Chosen by the script writer for this line; used without re-choosing. */
  pinned?: boolean;
}

export interface SceneAsset {
  sceneIndex: number;
  /** Path relative to the run directory. */
  file: string;
  candidate: MediaCandidate;
  /**
   * The description the picture was painted from, when it was made to order
   * for this chunk. The animation step reuses it, so the motion matches.
   */
  brief?: string;
}

export interface VisualsResult {
  provider: string;
  assets: SceneAsset[];
  /** Candidates considered but not chosen, kept for the review page. */
  rejected: Record<number, MediaCandidate[]>;
}

// ---------------------------------------------------------------- captions

export interface CaptionChunk {
  index: number;
  start: number;
  end: number;
  words: Word[];
  text: string;
}

export interface CaptionResult {
  /** Path to the generated .ass file, relative to the run directory. */
  file: string;
  chunks: CaptionChunk[];
  /** Emphasis lines held at the top of the frame, one per scene that has one. */
  headlines: Array<{ start: number; end: number; text: string }>;
  /**
   * Hash of the rendered subtitle file.
   *
   * The render stage keys its cache on this stage's output, so without a
   * fingerprint of the actual .ass contents a change to the font, styling or
   * headlines leaves the key identical and the video is never re-rendered.
   */
  fingerprint: string;
}

// ---------------------------------------------------------------- assembly

export interface AssembleResult {
  /** Final video, relative to the run directory. */
  file: string;
  sceneClips: string[];
  durationSeconds: number;
  width: number;
  height: number;
  fps: number;
  musicTrack: string | null;
  /**
   * Hash of everything that determines the picture and sound: clip recipes,
   * the subtitle file and the music bed. Width, duration and file name are the
   * same before and after an edit, so without this QC kept a stale verdict for
   * a video that had changed underneath it.
   */
  fingerprint: string;
}

// ---------------------------------------------------------------- qc

export type QcStatus = "pass" | "warn" | "fail";

export interface QcCheck {
  id: string;
  label: string;
  status: QcStatus;
  detail: string;
}

export interface QcResult {
  checks: QcCheck[];
  status: "READY_TO_PUBLISH" | "NEEDS_REVISION";
  failures: string[];
  warnings: string[];
}

// ---------------------------------------------------------------- credits

export interface CreditEntry {
  sceneIndex: number;
  title: string;
  creator: string;
  license: string;
  source: string;
  pageUrl: string;
}

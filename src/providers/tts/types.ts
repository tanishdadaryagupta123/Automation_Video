export interface SynthesizeRequest {
  text: string;
  /** Provider-specific voice id, e.g. Kokoro's "am_michael". */
  voice: string;
  /** Absolute path of the .wav to write. */
  outFile: string;
  /** 1.0 is natural pace. */
  speed?: number;
  /** Provider-specific language tag, e.g. Kokoro's "en-us" or "hi". */
  lang?: string;
}

export interface SynthesizeResult {
  seconds: number;
  outFile: string;
}

export interface BatchItem {
  id: string;
  text: string;
  outFile: string;
}

export interface BatchResult {
  id: string;
  seconds: number;
  outFile: string;
}

export interface BatchOptions {
  voice: string;
  speed?: number;
  /** Provider-specific language tag, e.g. Kokoro's "en-us" or "hi". */
  lang?: string;
}

export interface TtsProvider {
  readonly name: string;
  /** Render one line to a mono wav. Must create `outFile`. */
  synthesize(req: SynthesizeRequest): Promise<SynthesizeResult>;
  /**
   * Render many lines in one go. Providers backed by a large model should
   * implement this so the model loads once; the voice stage prefers it and falls
   * back to looping `synthesize` when it is absent.
   */
  synthesizeBatch?(items: BatchItem[], opts: BatchOptions): Promise<BatchResult[]>;
  /** Voice ids this provider accepts, for the review page and CLI help. */
  voices?(): Promise<string[]>;
}

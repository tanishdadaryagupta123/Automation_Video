import type { ProviderConfig } from "../config.js";

import type { LlmProvider } from "./llm/types.js";
import { claudeCliLlm } from "./llm/claude-cli.js";
import { ollamaLlm } from "./llm/ollama.js";
import { mockLlm } from "./llm/mock.js";

import type { TtsProvider } from "./tts/types.js";
import { kokoroTts } from "./tts/kokoro.js";
import { mockTts } from "./tts/mock.js";

import type { AlignProvider } from "./align/types.js";
import { whisperAlign } from "./align/whisper.js";
import { estimateAlign } from "./align/estimate.js";

import type { MediaProvider } from "./media/types.js";
import { pdMedia } from "./media/pd.js";
import { aiMedia } from "./media/ai.js";
import { libraryMedia } from "./media/library.js";
import { localGenMedia } from "./media/local.js";
import { gpuGenMedia } from "./media/gpu.js";
import { hybridMedia } from "./media/hybrid.js";
import { mockMedia } from "./media/mock.js";

import type { SearchProvider } from "./search/types.js";
import { mockSearch, wikipediaSearch } from "./search/wikipedia.js";

export interface Providers {
  llm: LlmProvider;
  tts: TtsProvider;
  align: AlignProvider;
  media: MediaProvider;
  search: SearchProvider;
}

/**
 * Build the provider set for a run. Every stage talks only to these interfaces,
 * so swapping a backend never reaches into stage logic.
 */
export function buildProviders(cfg: ProviderConfig): Providers {
  return {
    llm: buildLlm(cfg),
    tts: buildTts(cfg),
    align: buildAlign(cfg),
    media: buildMedia(cfg),
    // Research shares the LLM's mock switch: there is no separate flag for it.
    search: cfg.llm === "mock" ? mockSearch() : wikipediaSearch(),
  };
}

function buildLlm(cfg: ProviderConfig): LlmProvider {
  switch (cfg.llm) {
    case "claude-cli":
      return claudeCliLlm();
    case "ollama":
      return ollamaLlm({ host: cfg.ollamaHost, model: cfg.ollamaModel, visionModel: cfg.ollamaVisionModel });
    case "mock":
      return mockLlm();
    default:
      throw new Error(`unknown llm provider: ${cfg.llm}`);
  }
}

function buildTts(cfg: ProviderConfig): TtsProvider {
  switch (cfg.tts) {
    case "kokoro":
      return kokoroTts();
    case "mock":
      return mockTts();
    case "edge":
    case "piper":
      throw new Error(
        `tts provider "${cfg.tts}" is not implemented yet. Use kokoro (default) or mock.`,
      );
    default:
      throw new Error(`unknown tts provider: ${cfg.tts}`);
  }
}

function buildAlign(cfg: ProviderConfig): AlignProvider {
  switch (cfg.align) {
    case "whisper":
      return whisperAlign();
    case "estimate":
      return estimateAlign();
    default:
      throw new Error(`unknown align provider: ${cfg.align}`);
  }
}

function buildMedia(cfg: ProviderConfig): MediaProvider {
  switch (cfg.media) {
    case "pd":
      return pdMedia();
    case "ai":
      return aiMedia({ style: cfg.imageStyle });
    case "library":
      // The devotional look is painted art; photographs of temples and statues
      // break the spell when cut between miniatures.
      return libraryMedia(
        cfg.imageStyle === "devotional" ? { preferArtForm: "painting" } : {},
      );
    case "gpu":
      // Every script chunk painted to order on the NVIDIA GPU (FLUX.1-schnell).
      return gpuGenMedia({ style: cfg.imageStyle });
    case "local":
      return localGenMedia({ style: cfg.imageStyle });
    case "hybrid":
      // Deities from real paintings, every other moment painted locally from
      // the script. See hybrid.ts for why the split is drawn there.
      // The web generator (Flux) follows a scene description far better than
      // the small model this laptop can run, so it is the default painter;
      // GENERATOR=local keeps everything offline.
      return process.env.GENERATOR === "local"
        ? hybridMedia(
            libraryMedia(cfg.imageStyle === "devotional" ? { preferArtForm: "painting" } : {}),
            localGenMedia({ style: cfg.imageStyle }),
            { needsLocalModel: true },
          )
        : hybridMedia(
            libraryMedia(cfg.imageStyle === "devotional" ? { preferArtForm: "painting" } : {}),
            aiMedia({ style: cfg.imageStyle }),
          );
    case "mock":
      return mockMedia();
    default:
      throw new Error(`unknown media provider: ${cfg.media}`);
  }
}

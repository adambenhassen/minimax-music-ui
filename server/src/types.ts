export type { GenerateRequest, Template, Track, TrackStatus } from '../../shared/api-types.js';

/** Output formats — the official /v1/audio/speech route documents wav only. */
export const FORMATS = ['wav'];

/** OpenAI-compatible chat endpoint used for prompt enhancement; `url` includes `/v1`. */
export interface LlmConfig {
  url: string;
  apiKey: string | null;
  model: string;
}

export interface EnhanceRequest {
  prompt: string;
  lyrics: string;
  instrumental: boolean;
}

export interface LyricsRequest {
  prompt: string;
  /** seconds; sizes the lyrics */
  duration: number;
}

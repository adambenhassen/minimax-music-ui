import { FORMATS, type EnhanceRequest, type GenerateRequest, type LyricsRequest } from './types.js';

export class ValidationError extends Error {
  status = 400;
}

const clamp = (n: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, n));

function optInt(v: unknown, name: string): number | null {
  if (v === undefined || v === null || v === '') return null;
  const n = typeof v === 'string' ? Number(v) : v;
  if (typeof n !== 'number' || !Number.isSafeInteger(n)) {
    throw new ValidationError(`${name} must be an integer between ${Number.MIN_SAFE_INTEGER} and ${Number.MAX_SAFE_INTEGER}`);
  }
  return n;
}

export function normalizeGenerate(body: unknown): GenerateRequest {
  if (!body || typeof body !== 'object') throw new ValidationError('body must be an object');
  const b = body as Record<string, unknown>;

  const prompt = typeof b.prompt === 'string' ? b.prompt.trim() : '';
  if (!prompt) throw new ValidationError('prompt is required');

  const lyricsRaw = typeof b.lyrics === 'string' ? b.lyrics.trim() : '';
  const lyrics = lyricsRaw || '[Instrumental]';

  const durationRaw = b.duration === undefined ? 60 : Number(b.duration);
  if (!Number.isFinite(durationRaw)) throw new ValidationError('duration must be a number');
  const duration = clamp(Math.round(durationRaw), 5, 360);

  const seed = optInt(b.seed, 'seed');

  const format = typeof b.format === 'string' && b.format ? b.format : 'wav';
  if (!FORMATS.includes(format)) throw new ValidationError(`format must be one of ${FORMATS.join(', ')}`);

  const takesRaw = b.takes === undefined ? 1 : Number(b.takes);
  if (!Number.isFinite(takesRaw)) throw new ValidationError('takes must be a number');
  const takes = clamp(Math.round(takesRaw), 1, 4);
  // each take after the first gets seed + index, so the last one must stay a safe integer too
  if (seed !== null && !Number.isSafeInteger(seed + (takes - 1))) {
    throw new ValidationError(`seed must be at most ${Number.MAX_SAFE_INTEGER - (takes - 1)} when takes is ${takes}`);
  }

  const title = typeof b.title === 'string' ? b.title.trim().slice(0, 120) : '';

  const stream = b.stream === true;

  return { title, prompt, lyrics, duration, seed, format, takes, stream };
}

export function normalizeEnhance(body: unknown): EnhanceRequest {
  if (!body || typeof body !== 'object') throw new ValidationError('body must be an object');
  const b = body as Record<string, unknown>;
  const prompt = typeof b.prompt === 'string' ? b.prompt.trim() : '';
  if (!prompt) throw new ValidationError('prompt is required');
  const lyrics = typeof b.lyrics === 'string' ? b.lyrics.trim() : '';
  return { prompt, lyrics, instrumental: b.instrumental === true };
}

export function normalizeLyrics(body: unknown): LyricsRequest {
  if (!body || typeof body !== 'object') throw new ValidationError('body must be an object');
  const b = body as Record<string, unknown>;
  const prompt = typeof b.prompt === 'string' ? b.prompt.trim() : '';
  if (!prompt) throw new ValidationError('prompt is required');
  const durationRaw = b.duration === undefined ? 60 : Number(b.duration);
  if (!Number.isFinite(durationRaw)) throw new ValidationError('duration must be a number');
  return { prompt, duration: clamp(Math.round(durationRaw), 5, 360) };
}

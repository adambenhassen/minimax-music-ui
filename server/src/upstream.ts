import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { pipeline } from 'node:stream/promises';
import { Readable } from 'node:stream';
import { Agent, fetch as undiciFetch, type Response as UndiciResponse } from 'undici';
import type { Library } from './library.js';
import type { Track } from './types.js';
import { parseSse } from './sse.js';
import { patchWavSizes, wavHeader, WAV_HEADER_BYTES } from './wav.js';

/** MiniMax-Music3 renders ~2.5–3× slower than realtime; drives the estimated progress bar. */
export const REALTIME_FACTOR = 3;
const FRAMES_PER_SECOND = 25;
const MAX_FRAMES = 9000;

const EXT: Record<string, string> = { wav: 'wav' };
const HEALTH_PROBE_TIMEOUT_MS = 5_000;
const HEALTH_CACHE_TTL_MS = 3_000;
/** Model id in the official model card's example; used when /v1/models doesn't tell us otherwise. */
export const DEFAULT_MODEL = 'MiniMaxAI/MiniMax-Music3';
export const extFor = (format: string) => EXT[format] ?? format;

export class UpstreamError extends Error {
  constructor(message: string, readonly status: number | null = null) {
    super(message);
  }
}

async function withProbeTimeout<T>(path: string, probe: (signal: AbortSignal) => Promise<T>): Promise<T> {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), HEALTH_PROBE_TIMEOUT_MS);
  try {
    return await probe(controller.signal);
  } catch (err) {
    if (controller.signal.aborted) {
      throw new UpstreamError(`upstream probe timed out after ${HEALTH_PROBE_TIMEOUT_MS / 1000}s waiting for ${path}`);
    }
    throw err;
  } finally {
    clearTimeout(timeout);
  }
}

/** Resolves when `work` settles or `signal` aborts, whichever comes first. Never rejects on abort. */
function untilAborted(work: Promise<void>, signal?: AbortSignal): Promise<void> {
  if (!signal) return work;
  return new Promise<void>((resolve) => {
    const done = () => {
      signal.removeEventListener('abort', done);
      resolve();
    };
    signal.addEventListener('abort', done);
    work.then(done, done);
  });
}

export interface SpeechBody {
  prompt: string;
  lyrics: string;
  duration: number;
  seed: number | null;
  format: string;
}

export interface UpstreamHealth {
  ready: boolean;
  /** ids from GET /v1/models; empty when the server doesn't expose that route */
  models: string[];
  /** optional extras advertised by GET /health (e.g. "stream"); empty for stock servers */
  capabilities: string[];
}

type HealthCacheEntry =
  | { expiresAt: number; result: UpstreamHealth }
  | { expiresAt: number; error: UpstreamError };

export type StreamEvent =
  | { type: 'progress'; stage: 'semantic' | 'denoise'; done: number; total: number }
  | { type: 'audio'; secondsRendered: number };

/**
 * Client for the MiniMax-Music3 server contract (same shape as `sgl-omni serve`):
 *   GET  /v1/models        → {data:[{id:"minimax_ttm"}]}
 *   POST /v1/audio/speech  → audio bytes (blocking for the whole render)
 */
export class UpstreamClient {
  private modelId: string | null = null;
  private capabilities: string[] = [];
  private probed = false;
  private healthGeneration = 0;
  private healthPromise: Promise<UpstreamHealth> | null = null;
  private healthCache: HealthCacheEntry | null = null;

  /**
   * `compat`: pretend the server is stock sgl-omni — skip GET /health, so no loading state and no extras.
   * `timeoutMs`: limit on waiting for /v1/audio/speech headers and between body chunks; 0 = none. The route
   * sends nothing until the whole song is rendered, so undici's 300 s defaults would cut long renders off.
   */
  constructor(private baseUrl: string, private apiKey: string | null = null, private compat = false, private readonly timeoutMs = 0) {}

  private _speechAgent: Agent | null = null;
  /** Lazy: callers that only ever probe health() (e.g. the settings "test connection" route) shouldn't pay for a connection pool they never use. */
  private get speechAgent(): Agent {
    return (this._speechAgent ??= new Agent({ headersTimeout: this.timeoutMs, bodyTimeout: this.timeoutMs }));
  }

  configure(baseUrl: string, apiKey: string | null, compat = false): void {
    this.healthGeneration++;
    this.healthPromise = null;
    this.healthCache = null;
    this.baseUrl = baseUrl.replace(/\/+$/, '');
    this.apiKey = apiKey;
    this.compat = compat;
    this.modelId = null;
    this.capabilities = [];
    this.probed = false;
  }

  /**
   * Probe once (model id + capabilities) unless a health() call already did since configure().
   * Returns early once `signal` aborts; the shared probe keeps running to its own timeout.
   */
  async ensureProbed(signal?: AbortSignal): Promise<void> {
    if (this.probed || signal?.aborted) return;
    await untilAborted(this.health().then(() => undefined, () => undefined), signal);
  }

  /** true iff the last health probe advertised the optional `stream` extension (SSE progress + PCM windows). */
  get canStream(): boolean {
    return this.capabilities.includes('stream');
  }

  /** Model id sent in requests: whatever /v1/models advertised, else the official default. */
  get model(): string {
    return this.modelId ?? DEFAULT_MODEL;
  }

  get url(): string {
    return this.baseUrl;
  }

  private headers(extra: Record<string, string> = {}, apiKey: string | null = this.apiKey): Record<string, string> {
    const h: Record<string, string> = { ...extra };
    if (apiKey) h.Authorization = `Bearer ${apiKey}`;
    return h;
  }

  /**
   * Reachability probe via GET /v1/models. Any HTTP answer means the server is up — a 404 just
   * means this build doesn't expose the models list (the official card only documents
   * /v1/audio/speech). Only a failed connection counts as unreachable.
   * `ready` comes from an optional GET /health: a 503 means the model is still loading; anything
   * else (404 on stock sgl-omni, timeouts) counts as ready. Its JSON may list `capabilities`.
   */
  health(): Promise<UpstreamHealth> {
    const now = Date.now();
    if (this.healthCache && this.healthCache.expiresAt > now) {
      if ('error' in this.healthCache) return Promise.reject(this.healthCache.error);
      return Promise.resolve(this.copyHealth(this.healthCache.result));
    }
    if (this.healthPromise) return this.healthPromise.then((health) => this.copyHealth(health));

    const generation = this.healthGeneration;
    const baseUrl = this.baseUrl;
    const apiKey = this.apiKey;
    const compat = this.compat;
    const probe = this.probeHealthNow(baseUrl, apiKey, compat, generation).catch((err: unknown) => {
      if (err instanceof UpstreamError) throw err;
      throw new UpstreamError(`upstream unreachable: ${(err as Error).message}`);
    });
    this.healthPromise = probe;
    void probe.then((result) => {
      if (generation !== this.healthGeneration || this.healthPromise !== probe) return;
      this.healthCache = { expiresAt: Date.now() + HEALTH_CACHE_TTL_MS, result: this.copyHealth(result) };
      this.healthPromise = null;
    }, (err: UpstreamError) => {
      if (generation !== this.healthGeneration || this.healthPromise !== probe) return;
      this.healthCache = { expiresAt: Date.now() + HEALTH_CACHE_TTL_MS, error: err };
      this.healthPromise = null;
    });
    return probe.then((health) => this.copyHealth(health));
  }

  private copyHealth(health: UpstreamHealth): UpstreamHealth {
    return { ready: health.ready, models: [...health.models], capabilities: [...health.capabilities] };
  }

  private async probeHealthNow(baseUrl: string, apiKey: string | null, compat: boolean, generation: number): Promise<UpstreamHealth> {
    const models = await withProbeTimeout('/v1/models', async (signal) => {
      let res: Response;
      try {
        res = await fetch(`${baseUrl}/v1/models`, { headers: this.headers({}, apiKey), signal });
      } catch (err) {
        if (signal.aborted) throw err;
        throw new UpstreamError(`upstream unreachable: ${(err as Error).message}`);
      }
      if (res.status === 401 || res.status === 403) throw new UpstreamError(`upstream ${res.status} on /v1/models — check the API key`, res.status);
      if (!res.ok) return [];
      let json: { data?: { id?: string }[] };
      try {
        json = await res.json() as { data?: { id?: string }[] };
      } catch (err) {
        if (signal.aborted) throw err;
        json = {};
      }
      return (json.data ?? []).map((m) => m.id ?? '').filter(Boolean);
    });
    const h = compat ? { ready: true, capabilities: [] } : await this.probeHealth(baseUrl, apiKey);
    if (generation === this.healthGeneration) {
      if (models.length) this.modelId = models[0];
      this.capabilities = h.capabilities;
      this.probed = true;
    }
    return { ready: h.ready, models, capabilities: h.capabilities };
  }

  /** GET /health is optional: 503 = model still loading; its JSON may list `capabilities`. */
  private async probeHealth(baseUrl: string, apiKey: string | null): Promise<{ ready: boolean; capabilities: string[] }> {
    try {
      return await withProbeTimeout('/health', async (signal) => {
        const res = await fetch(`${baseUrl}/health`, { headers: this.headers({}, apiKey), signal });
        if (res.status === 503) return { ready: false, capabilities: [] };
        let json: { capabilities?: unknown };
        try {
          json = await res.json() as { capabilities?: unknown };
        } catch (err) {
          if (signal.aborted) throw err;
          json = {};
        }
        const caps = Array.isArray(json.capabilities) ? json.capabilities.filter((c): c is string => typeof c === 'string') : [];
        return { ready: true, capabilities: caps };
      });
    } catch {
      return { ready: true, capabilities: [] };
    }
  }

  /** undici's headers/body timeout (only when `timeoutMs` is set): the server is reachable, just slower than the limit. */
  private timedOut(err: unknown): UpstreamError | null {
    const e = err as { code?: string; cause?: { code?: string } };
    const code = e.cause?.code ?? e.code;
    if (code !== 'UND_ERR_HEADERS_TIMEOUT' && code !== 'UND_ERR_BODY_TIMEOUT') return null;
    return new UpstreamError(`upstream timed out after ${this.timeoutMs / 1000}s waiting for the render`);
  }

  private async post(body: SpeechBody, stream: boolean, signal?: AbortSignal, extra: Record<string, unknown> = {}): Promise<UndiciResponse> {
    await this.ensureProbed(signal);
    const payload = {
      model: this.model,
      input: body.lyrics,
      instructions: body.prompt,
      response_format: body.format,
      max_new_tokens: Math.min(MAX_FRAMES, Math.max(1, Math.round(body.duration * FRAMES_PER_SECOND))),
      stream,
      ...(body.seed !== null ? { seed: body.seed } : {}),
      ...extra,
    };
    let res: UndiciResponse;
    try {
      res = await undiciFetch(`${this.baseUrl}/v1/audio/speech`, {
        method: 'POST',
        headers: this.headers({ 'Content-Type': 'application/json' }),
        body: JSON.stringify(payload),
        signal,
        dispatcher: this.speechAgent,
      });
    } catch (err) {
      if ((err as Error).name === 'AbortError') throw err;
      throw this.timedOut(err) ?? new UpstreamError(`upstream unreachable: ${(err as Error).message}`);
    }
    if (!res.ok) {
      const text = await res.text().catch(() => '');
      throw new UpstreamError(`upstream ${res.status} on /v1/audio/speech: ${text.slice(0, 300)}`, res.status);
    }
    return res;
  }

  private static seedOf(res: UndiciResponse): number | null {
    const h = res.headers.get('x-seed');
    return h !== null && h !== '' && Number.isFinite(Number(h)) ? Number(h) : null;
  }

  /** POST /v1/audio/speech, streaming the audio into `dest`. Returns the seed the server reports (X-Seed), if any. */
  async speechToFile(body: SpeechBody, dest: string, signal?: AbortSignal): Promise<{ seed: number | null }> {
    const res = await this.post(body, false, signal);
    if (!res.body) throw new UpstreamError('empty audio body');
    await fsp.mkdir(path.dirname(dest), { recursive: true });
    try {
      await pipeline(Readable.fromWeb(res.body), fs.createWriteStream(dest), { signal });
    } catch (err) {
      throw this.timedOut(err) ?? err;
    }
    return { seed: UpstreamClient.seedOf(res) };
  }

  /**
   * stream:true variant (only when `canStream`): SSE with progress + PCM windows, assembled into a WAV at `dest`.
   * `audio: false` asks for progress only (`stream_audio: false`); the clip then arrives in one event at the end.
   */
  async speechStream(body: SpeechBody, dest: string, onEvent: (e: StreamEvent) => void, signal?: AbortSignal, opts: { audio?: boolean } = {}): Promise<{ seed: number | null }> {
    const res = await this.post(body, true, signal, opts.audio === false ? { stream_audio: false } : {});
    if (!(res.headers.get('content-type') ?? '').includes('text/event-stream') || !res.body) {
      throw new UpstreamError(`upstream did not stream (content-type ${res.headers.get('content-type') ?? 'none'})`, res.status);
    }
    await fsp.mkdir(path.dirname(dest), { recursive: true });
    const fd = await fsp.open(dest, 'w');
    let header: Buffer | null = null;
    let dataBytes = 0, samples = 0, sampleRate = 44100, channels = 2, finished = false;
    let seed = UpstreamClient.seedOf(res);
    try {
      for await (const ev of parseSse(res.body as ReadableStream<Uint8Array>)) {
        const d = JSON.parse(ev.data) as Record<string, unknown>;
        if (ev.event === 'progress') {
          onEvent({ type: 'progress', stage: d.stage === 'denoise' ? 'denoise' : 'semantic', done: Number(d.done) || 0, total: Number(d.total) || 0 });
        } else if (ev.event === 'audio') {
          if (typeof d.sampleRate === 'number') sampleRate = d.sampleRate;
          if (typeof d.channels === 'number') channels = d.channels;
          const pcm = Buffer.from(String(d.pcm ?? ''), 'base64');
          if (!header) { header = wavHeader(sampleRate, channels, 0); await fd.write(header, 0, WAV_HEADER_BYTES, 0); }
          await fd.write(pcm, 0, pcm.length, WAV_HEADER_BYTES + dataBytes);
          dataBytes += pcm.length;
          samples += pcm.length / (2 * channels);
          onEvent({ type: 'audio', secondsRendered: samples / sampleRate });
        } else if (ev.event === 'done') {
          if (typeof d.seed === 'number') seed = d.seed;
          finished = true;
        } else if (ev.event === 'error') {
          throw new UpstreamError(`upstream render failed: ${String(d.message ?? 'unknown error')}`);
        }
      }
      if (!finished) throw new UpstreamError('upstream stream ended before done');
      if (!header) throw new UpstreamError('upstream stream carried no audio');
      await fd.write(patchWavSizes(header, WAV_HEADER_BYTES + dataBytes), 0, WAV_HEADER_BYTES, 0);
    } catch (err) {
      throw this.timedOut(err) ?? err;
    } finally {
      await fd.close();
    }
    return { seed };
  }
}

/**
 * One-at-a-time render queue. The upstream call blocks for the whole render and reports no
 * progress, so we keep our own queue (for "queued" state + cancel) and estimate progress
 * from elapsed time — unless the upstream advertises `stream`, in which case progress and
 * audio windows arrive live and the track's file grows on disk while it renders.
 */
export class RenderQueue {
  private queue: string[] = [];
  private current: { id: string; ac: AbortController; finished: Promise<void> } | null = null;
  private closed = false;

  constructor(
    private readonly library: Library,
    private readonly client: UpstreamClient,
    private readonly tracksDir: string,
    private readonly log: (msg: string) => void = (m) => console.log(`[render] ${m}`),
    private readonly tickMs = 1000,
  ) {}

  get busy(): boolean { return this.current !== null; }
  get queued(): number { return this.queue.length; }

  enqueue(id: string): void {
    if (this.closed) return; // stopped: the track stays queued in the library for the next boot
    this.queue.push(id);
    void this.pump();
  }

  /** Shutdown, first step: start no more renders and drop the in-memory queue. A render already running
   *  is left alone; its track stays queued in the library if it has not reached the upstream yet. */
  pause(): void {
    this.closed = true;
    this.queue = [];
  }

  /** Shutdown: start no more renders, drop the in-memory queue, abort the running render, and resolve
   *  once its final state is written, so no render write can follow a later library flush. */
  async stop(): Promise<void> {
    this.pause();
    const running = this.current;
    if (!running) return;
    running.ac.abort();
    await running.finished;
  }

  /** Remove from queue or abort the running render. Returns true if it was ours. */
  cancel(id: string): boolean {
    const i = this.queue.indexOf(id);
    if (i !== -1) { this.queue.splice(i, 1); return true; }
    if (this.current?.id === id) { this.current.ac.abort(); return true; }
    return false;
  }

  /** On boot: a render that was in flight can't be reattached (the upstream call is gone), so it fails;
   *  tracks that were still queued are re-enqueued in their original order. */
  async recover(): Promise<{ failed: number; resumed: number }> {
    const all = this.library.all();
    const running = all.filter((t) => t.status === 'running');
    let failed = 0;
    for (const t of running) {
      if (this.closed) break; // a stop during startup ends the writes here; the rest stay running for the next boot
      await this.library.update(t.id, { status: 'error', stage: 'error', error: 'interrupted by UI server restart', finishedAt: new Date().toISOString() });
      failed++;
    }
    const queued = all.filter((t) => t.status === 'queued').sort((a, b) => a.createdAt.localeCompare(b.createdAt));
    for (const t of queued) this.enqueue(t.id);
    return { failed, resumed: queued.length };
  }

  private async pump(): Promise<void> {
    if (this.current || this.closed) return;
    const id = this.queue.shift();
    if (!id) return;
    const track = this.library.get(id);
    if (!track) return void this.pump();

    const ac = new AbortController();
    let finish!: () => void;
    const finished = new Promise<void>((resolve) => { finish = resolve; });
    this.current = { id, ac, finished };
    const startedAt = Date.now();
    const est = Math.max(5, track.duration * REALTIME_FACTOR);
    await this.client.ensureProbed(ac.signal);
    if (this.closed) {
      // Shutdown interrupted the probe before this render started: the track stays queued for the next boot.
      this.current = null;
      finish();
      return;
    }
    const streaming = this.client.canStream;           // real progress whenever the upstream offers it
    const audioWindows = streaming && track.stream;     // early playback is opt-in per track
    await this.library.update(id, { status: 'running', stage: streaming ? 'semantic' : 'rendering', progress: 0, eta: est, elapsed: 0, renderedSeconds: audioWindows ? 0 : null });
    if (this.closed) {
      // Shutdown arrived while the running write was pending: the upstream was never called, so the track goes back to queued for the next boot.
      await this.library.update(id, { status: 'queued', stage: 'queued', progress: 0, eta: null, elapsed: 0, renderedSeconds: null });
      this.current = null;
      finish();
      return;
    }

    const rel = `${id}.${extFor(track.format)}`;
    const dest = path.join(this.tracksDir, rel);
    const elapsedS = () => (Date.now() - startedAt) / 1000;

    // real progress state (streaming only)
    let frac = 0, stage: 'semantic' | 'denoise' = 'semantic', rendered = 0, fileKnown = false, lastWrite = 0;
    const onEvent = (e: StreamEvent) => {
      if (e.type === 'progress') {
        const part = e.total > 0 ? Math.min(1, e.done / e.total) : 0;
        const stageChanged = e.stage !== stage;
        stage = e.stage;
        frac = stage === 'semantic' ? 0.35 * part : 0.35 + 0.65 * part;
        if (!stageChanged && Date.now() - lastWrite < 250) return; // throttle store writes; stage changes and audio always write
      } else {
        rendered = e.secondsRendered;
      }
      lastWrite = Date.now();
      const elapsed = elapsedS();
      const eta = frac > 0.02 ? Math.max(0, elapsed / frac - elapsed) : Math.max(0, est - elapsed);
      const patch: Partial<Track> = { stage, progress: Math.min(0.99, frac), eta, elapsed, renderedSeconds: rendered };
      if (!audioWindows) patch.renderedSeconds = null; // whole clip arrives at the end; nothing to play early
      else if (rendered > 0 && !fileKnown) { fileKnown = true; patch.file = rel; }
      void this.library.update(id, patch);
    };

    const timer = setInterval(() => {
      const elapsed = elapsedS();
      if (streaming) void this.library.update(id, { elapsed });
      else void this.library.update(id, { elapsed, progress: Math.min(0.95, elapsed / est), eta: Math.max(0, est - elapsed) });
    }, this.tickMs);

    try {
      const body = { prompt: track.prompt, lyrics: track.lyrics, duration: track.duration, seed: track.seed, format: track.format };
      const { seed } = streaming
        ? await this.client.speechStream(body, dest, onEvent, ac.signal, { audio: audioWindows })
        : await this.client.speechToFile(body, dest, ac.signal);
      clearInterval(timer);
      await this.library.update(id, {
        status: 'done', stage: 'done', progress: 1, eta: 0,
        elapsed: elapsedS(),
        seed: seed ?? track.seed,
        file: rel,
        renderedSeconds: audioWindows ? rendered : null,
        finishedAt: new Date().toISOString(),
      });
    } catch (err) {
      clearInterval(timer);
      await fsp.rm(dest, { force: true }).catch(() => {});
      const aborted = (err as Error).name === 'AbortError' || ac.signal.aborted;
      if (this.library.get(id)) {
        await this.library.update(id, {
          status: 'error', stage: 'error',
          error: aborted ? 'cancelled' : (err as Error).message,
          elapsed: elapsedS(),
          file: null, renderedSeconds: null,
          finishedAt: new Date().toISOString(),
        });
      }
      if (!aborted) this.log(`render ${id} failed: ${(err as Error).message}`);
    } finally {
      this.current = null;
      finish();
      void this.pump();
    }
  }
}

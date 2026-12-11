import { describe, it, expect, afterEach, vi } from 'vitest';
import http, { type AddressInfo, type Server, type ServerResponse } from 'node:http';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { JsonStore, Library } from '../src/library.js';
import { installShutdown, pendingStores, shutdown, type Flushable } from '../src/shutdown.js';
import { RenderQueue, UpstreamClient } from '../src/upstream.js';
import { SettingsStore } from '../src/settings.js';
import { SkillFiles } from '../src/enhance.js';
import { createApp, drainDeletes } from '../src/app.js';
import type { Template, Track } from '../src/types.js';

const mk = (id: string): Track => ({
  id, groupId: 'g', takeIndex: 0, title: id, prompt: 'p', lyrics: '[Instrumental]',
  duration: 60, seed: null, format: 'wav', status: 'queued', progress: 0, stage: 'queued',
  eta: null, error: null, file: null, createdAt: new Date().toISOString(), finishedAt: null,
});

async function listen(server: Server): Promise<number> {
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return (server.address() as AddressInfo).port;
}

const tmpDir = () => fs.mkdtemp(path.join(os.tmpdir(), 'shutdown-'));
const store = (flush: () => Promise<void>): Flushable => ({ close: () => {}, flush });
const fakeStore = () => ({ close: vi.fn(), flush: vi.fn(async () => {}) });

describe('shutdown', () => {
  it('resolves only after the HTTP server has closed and the in-flight request has finished', async () => {
    let requestSeen!: () => void;
    const seen = new Promise<void>((resolve) => { requestSeen = resolve; });
    let responseEnded = false;
    const server = http.createServer((_req, res) => {
      requestSeen();
      setTimeout(() => { responseEnded = true; res.end('ok'); }, 100);
    });
    let serverClosed = false;
    server.on('close', () => { serverClosed = true; });
    const port = await listen(server);

    const reply = fetch(`http://127.0.0.1:${port}/`).then((r) => r.text());
    await seen;
    await shutdown(server, []);

    expect(responseEnded).toBe(true);
    expect(serverClosed).toBe(true);
    expect(server.listening).toBe(false);
    expect(await reply).toBe('ok');
  });

  it('waits for library writes that were pending when shutdown began', async () => {
    const dir = await tmpDir();
    const file = path.join(dir, 'library.json');
    const lib = new Library(file);
    await lib.load();
    const server = http.createServer();
    await listen(server);

    void lib.add(mk('pending'));
    await shutdown(server, [lib]);

    const onDisk = JSON.parse(await fs.readFile(file, 'utf8'));
    expect(onDisk.map((t: Track) => t.id)).toEqual(['pending']);
  });

  it('rejects after every flush has settled when one fails', async () => {
    const server = http.createServer();
    await listen(server);
    let slowDone = false;
    const slow = async () => {
      await new Promise((resolve) => setTimeout(resolve, 50));
      slowDone = true;
    };

    await expect(shutdown(server, [store(() => Promise.reject(new Error('disk full'))), store(slow)]))
      .rejects.toThrow('failed to flush pending writes');
    expect(slowDone).toBe(true);
  });

  it('cuts a response that never ends after the grace period, then flushes', async () => {
    let requestSeen!: () => void;
    const seen = new Promise<void>((resolve) => { requestSeen = resolve; });
    const server = http.createServer((_req, res) => {
      res.writeHead(200, { 'Content-Type': 'audio/wav' });
      res.write('partial');
      requestSeen();
    });
    const port = await listen(server);

    const reply = fetch(`http://127.0.0.1:${port}/`).then((r) => r.text()).catch(() => 'cut');
    await seen;
    let flushed = false;
    await shutdown(server, [store(async () => { flushed = true; })], { graceMs: 50 });

    expect(flushed).toBe(true);
    expect(server.listening).toBe(false);
    expect(await reply).toBe('cut');
  });

  it('runs quiesce, then closes every store, then flushes', async () => {
    const order: string[] = [];
    const server = http.createServer();
    await listen(server);
    await shutdown(server, [
      { close: () => order.push('close:a'), flush: async () => { order.push('flush:a'); } },
      { close: () => order.push('close:b'), flush: async () => { order.push('flush:b'); } },
    ], { quiesce: async () => { order.push('quiesce'); } });
    expect(order).toEqual(['quiesce', 'close:a', 'close:b', 'flush:a', 'flush:b']);
  });

  it('flushes and resolves when the server never started listening', async () => {
    const flush = vi.fn(async () => {});
    await shutdown(http.createServer(), [{ close: vi.fn(), flush }]);
    expect(flush).toHaveBeenCalledTimes(1);
  });
});

describe('closed stores', () => {
  it('refuse writes and leave memory unchanged, so memory never runs ahead of disk', async () => {
    const lib = new Library(path.join(await tmpDir(), 'library.json'));
    await lib.load();
    await lib.add(mk('a'));
    lib.close();

    await expect(lib.add(mk('b'))).rejects.toThrow('shutting down');
    await expect(lib.update('a', { status: 'error' })).rejects.toThrow('shutting down');
    await expect(lib.remove('a')).rejects.toThrow('shutting down');
    expect(lib.all().map((t) => t.id)).toEqual(['a']);
    expect(lib.get('a')?.status).toBe('queued');
  });

  it('settings refuse updates once closed', async () => {
    const settings = new SettingsStore(path.join(await tmpDir(), 'settings.json'), { musicApi: null, apiKey: null });
    await settings.load();
    settings.close();
    await expect(settings.update({ compat: true })).rejects.toThrow('shutting down');
    expect(settings.effective().compat).toBe(false);
  });
});

describe('installShutdown', () => {
  const stops: Array<() => void> = [];
  afterEach(() => {
    for (const stop of stops.splice(0)) stop();
    vi.restoreAllMocks();
  });

  it('exits 0 once every store has been flushed', async () => {
    const server = http.createServer();
    await listen(server);
    const stores = [fakeStore(), fakeStore(), fakeStore()];
    const exit = vi.fn();
    stops.push(installShutdown(server, stores, exit).dispose);

    process.emit('SIGTERM');
    await vi.waitFor(() => expect(exit).toHaveBeenCalledWith(0));
    for (const s of stores) {
      expect(s.close).toHaveBeenCalledTimes(1);
      expect(s.flush).toHaveBeenCalledTimes(1);
    }
  });

  it('exits 1 when a flush fails, after every other flush has run', async () => {
    const server = http.createServer();
    await listen(server);
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const failing = { close: vi.fn(), flush: vi.fn(() => Promise.reject(new Error('disk full'))) };
    const other = fakeStore();
    const exit = vi.fn();
    stops.push(installShutdown(server, [failing, other], exit).dispose);

    process.emit('SIGINT');
    await vi.waitFor(() => expect(exit).toHaveBeenCalledWith(1));
    expect(failing.flush).toHaveBeenCalledTimes(1);
    expect(other.flush).toHaveBeenCalledTimes(1);
    expect(exit).toHaveBeenCalledTimes(1);
  });

  it('exits 1 at once when a second signal arrives while shutdown waits', async () => {
    const server = http.createServer();
    await listen(server);
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const exit = vi.fn();
    stops.push(installShutdown(server, [store(() => new Promise<void>(() => {}))], exit).dispose);

    process.emit('SIGTERM');
    expect(exit).not.toHaveBeenCalled();
    process.emit('SIGTERM');
    expect(exit).toHaveBeenCalledTimes(1);
    expect(exit).toHaveBeenCalledWith(1);
  });

  it('reports stopping once a signal has arrived', async () => {
    const server = http.createServer();
    await listen(server);
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const sd = installShutdown(server, [store(async () => {})], () => {});
    try {
      expect(sd.stopping()).toBe(false);
      process.emit('SIGTERM');
      expect(sd.stopping()).toBe(true);
    } finally {
      sd.dispose();
      vi.restoreAllMocks();
    }
  });
});

describe('pendingStores', () => {
  const stops: Array<() => void> = [];
  afterEach(() => {
    for (const stop of stops.splice(0)) stop();
    vi.restoreAllMocks();
  });

  const stores = () => ({ library: fakeStore(), templates: fakeStore(), settings: fakeStore() });

  it('closes and flushes library, templates and settings on shutdown and exits 0', async () => {
    const server = http.createServer();
    await listen(server);
    const s = stores();
    const exit = vi.fn();
    stops.push(installShutdown(server, pendingStores(s), exit).dispose);

    process.emit('SIGTERM');
    await vi.waitFor(() => expect(exit).toHaveBeenCalledWith(0));
    for (const st of [s.library, s.templates, s.settings]) {
      expect(st.close).toHaveBeenCalledTimes(1);
      expect(st.flush).toHaveBeenCalledTimes(1);
    }
  });

  it('exits 1 when templates fails to flush, and still flushes the other stores', async () => {
    const server = http.createServer();
    await listen(server);
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const s = stores();
    s.templates.flush.mockRejectedValueOnce(new Error('disk full'));
    const exit = vi.fn();
    stops.push(installShutdown(server, pendingStores(s), exit).dispose);

    process.emit('SIGTERM');
    await vi.waitFor(() => expect(exit).toHaveBeenCalledWith(1));
    expect(s.library.flush).toHaveBeenCalledTimes(1);
    expect(s.templates.flush).toHaveBeenCalledTimes(1);
    expect(s.settings.flush).toHaveBeenCalledTimes(1);
    expect(exit).toHaveBeenCalledTimes(1);
  });
});

describe('shutdown with a render queue', () => {
  const tmpFile = async (name: string) => path.join(await tmpDir(), name);
  const fakeClient = (speechToFile: (signal: AbortSignal) => Promise<{ seed: number | null }>) => ({
    ensureProbed: async () => {},
    canStream: false,
    speechToFile: (_body: unknown, _dest: string, signal: AbortSignal) => speechToFile(signal),
  }) as unknown as UpstreamClient;

  it('writes a render that finishes during shutdown before any store flushes', async () => {
    const file = await tmpFile('library.json');
    const lib = new Library(file);
    await lib.load();
    await lib.add(mk('r1'));
    // resolves on its own schedule and ignores the abort, like a render that completes as shutdown begins
    let finishRender!: (v: { seed: number | null }) => void;
    const queue = new RenderQueue(lib, fakeClient(() => new Promise((resolve) => { finishRender = resolve; })), path.dirname(file), () => {}, 1e9);
    queue.enqueue('r1');
    await vi.waitFor(() => expect(lib.get('r1')?.status).toBe('running'));
    setTimeout(() => finishRender({ seed: 7 }), 30);

    const server = http.createServer();
    await listen(server);
    let statusAtSettingsFlush: string | undefined;
    await shutdown(server, pendingStores({
      library: lib,
      templates: fakeStore(),
      settings: { close: () => {}, flush: async () => { statusAtSettingsFlush = lib.get('r1')?.status; } },
    }), { quiesce: () => queue.stop() });

    expect(statusAtSettingsFlush).toBe('done');
    const onDisk = JSON.parse(await fs.readFile(file, 'utf8'));
    expect(onDisk[0]).toMatchObject({ id: 'r1', status: 'done', seed: 7 });
  });

  it('aborts the running render as cancelled and leaves queued tracks queued for the next boot', async () => {
    const file = await tmpFile('library.json');
    const lib = new Library(file);
    await lib.load();
    await lib.add(mk('r1'));
    await lib.add(mk('r2'));
    const queue = new RenderQueue(lib, fakeClient((signal) => new Promise((_resolve, reject) => {
      signal.addEventListener('abort', () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' })));
    })), path.dirname(file), () => {}, 1e9);
    queue.enqueue('r1');
    queue.enqueue('r2');
    await vi.waitFor(() => expect(lib.get('r1')?.status).toBe('running'));

    const server = http.createServer();
    await listen(server);
    await shutdown(server, pendingStores({ library: lib, templates: fakeStore(), settings: fakeStore() }), { quiesce: () => queue.stop() });

    const onDisk = JSON.parse(await fs.readFile(file, 'utf8'));
    expect(onDisk.find((t: Track) => t.id === 'r1')).toMatchObject({ status: 'error', error: 'cancelled' });
    expect(onDisk.find((t: Track) => t.id === 'r2')).toMatchObject({ status: 'queued' });
  });

  it('leaves a track queued when shutdown interrupts a stalled health probe, and a restart resumes it', async () => {
    const file = await tmpFile('library.json');
    const lib = new Library(file);
    await lib.load();
    await lib.add(mk('r1'));
    // an upstream whose /v1/models never answers, so the render's probe hangs until its 5 s timeout
    let probeSeen!: () => void;
    const probing = new Promise<void>((resolve) => { probeSeen = resolve; });
    const upstream = http.createServer(() => probeSeen());
    const upstreamPort = await listen(upstream);
    const queue = new RenderQueue(lib, new UpstreamClient(`http://127.0.0.1:${upstreamPort}`, null), path.dirname(file), () => {}, 1e9);
    try {
      queue.enqueue('r1');
      await probing;

      const server = http.createServer();
      await listen(server);
      const started = Date.now();
      await shutdown(server, pendingStores({ library: lib, templates: fakeStore(), settings: fakeStore() }), { quiesce: () => queue.stop() });

      expect(Date.now() - started).toBeLessThan(1000);
      const onDisk = JSON.parse(await fs.readFile(file, 'utf8'));
      expect(onDisk[0]).toMatchObject({ id: 'r1', status: 'queued' });

      // the next boot re-queues the track and renders it
      const restarted = new Library(file);
      await restarted.load();
      const queue2 = new RenderQueue(restarted, fakeClient(async () => ({ seed: 3 })), path.dirname(file), () => {}, 1e9);
      expect(await queue2.recover()).toEqual({ failed: 0, resumed: 1 });
      await vi.waitFor(() => expect(restarted.get('r1')?.status).toBe('done'));
    } finally {
      upstream.closeAllConnections();
      upstream.close();
    }
  });

  it('restores a track to queued when SIGTERM lands while its running write is pending, and a restart resumes it', async () => {
    const file = await tmpFile('library.json');
    const lib = new Library(file);
    await lib.load();
    await lib.add(mk('r1'));
    // hold the `running` write open until shutdown has stopped the queue
    const realUpdate = lib.update.bind(lib);
    let runningWriteSeen!: () => void;
    const runningSeen = new Promise<void>((resolve) => { runningWriteSeen = resolve; });
    let releaseWrite!: () => void;
    const held = new Promise<void>((resolve) => { releaseWrite = resolve; });
    vi.spyOn(lib, 'update').mockImplementation(async (id, patch) => {
      if (patch.status === 'running') {
        runningWriteSeen();
        await held;
      }
      return realUpdate(id, patch);
    });
    // like fetch, the upstream call rejects at once when its signal is already aborted
    let upstreamCalls = 0;
    const queue = new RenderQueue(lib, fakeClient(async (signal) => {
      upstreamCalls++;
      if (signal.aborted) throw Object.assign(new Error('aborted'), { name: 'AbortError' });
      return { seed: 3 };
    }), path.dirname(file), () => {}, 1e9);

    const server = http.createServer();
    await listen(server);
    const exit = vi.fn();
    const sd = installShutdown(server, pendingStores({ library: lib, templates: fakeStore(), settings: fakeStore() }), exit, {
      quiesce: async () => {
        // the render is aborted while its running write is still pending; only then does the write land
        const stopped = queue.stop();
        releaseWrite();
        await stopped;
      },
    });
    try {
      queue.enqueue('r1');
      await runningSeen;
      process.emit('SIGTERM');
      await vi.waitFor(() => expect(exit).toHaveBeenCalledWith(0));
      expect(upstreamCalls).toBe(0);

      const onDisk = JSON.parse(await fs.readFile(file, 'utf8'));
      expect(onDisk[0]).toMatchObject({ id: 'r1', status: 'queued' });

      // the next boot re-queues the track and renders it
      const restarted = new Library(file);
      await restarted.load();
      const queue2 = new RenderQueue(restarted, fakeClient(async () => ({ seed: 3 })), path.dirname(file), () => {}, 1e9);
      expect(await queue2.recover()).toEqual({ failed: 0, resumed: 1 });
      await vi.waitFor(() => expect(restarted.get('r1')?.status).toBe('done'));
    } finally {
      sd.dispose();
      vi.restoreAllMocks();
    }
  });

  it('starts no render queued when SIGTERM arrived, even if the running render finishes during the HTTP drain', async () => {
    const file = await tmpFile('library.json');
    const lib = new Library(file);
    await lib.load();
    await lib.add(mk('r1'));
    await lib.add(mk('r2'));
    // each upstream call is held until the test settles it, and rejects on abort like fetch does
    const settle: Array<(v: { seed: number | null }) => void> = [];
    const queue = new RenderQueue(lib, fakeClient((signal) => new Promise((resolve, reject) => {
      settle.push(resolve);
      signal.addEventListener('abort', () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' })));
    })), path.dirname(file), () => {}, 1e9);
    queue.enqueue('r1');
    queue.enqueue('r2');
    await vi.waitFor(() => expect(settle).toHaveLength(1));

    // an open response keeps the server draining, the window in which r1 finishes
    let openResponse!: ServerResponse;
    let requestSeen!: () => void;
    const seen = new Promise<void>((resolve) => { requestSeen = resolve; });
    const server = http.createServer((_req, res) => {
      res.writeHead(200, { 'Content-Type': 'audio/wav' });
      res.write('partial');
      openResponse = res;
      requestSeen();
    });
    const port = await listen(server);
    const reply = fetch(`http://127.0.0.1:${port}/`).then((r) => r.text()).catch(() => 'cut');
    await seen;

    const exit = vi.fn();
    const sd = installShutdown(server, pendingStores({ library: lib, templates: fakeStore(), settings: fakeStore() }), exit, {
      begin: () => queue.pause(),
      quiesce: () => queue.stop(),
    });
    try {
      process.emit('SIGTERM');
      settle[0]({ seed: 7 });
      await vi.waitFor(() => expect(lib.get('r1')?.status).toBe('done'));
      openResponse.end();
      // the connection is idle once the response ends; close it so the test does not wait on keep-alive
      server.closeIdleConnections();
      await vi.waitFor(() => expect(exit).toHaveBeenCalledWith(0));

      expect(settle).toHaveLength(1);
      const onDisk = JSON.parse(await fs.readFile(file, 'utf8'));
      expect(onDisk.find((t: Track) => t.id === 'r1')).toMatchObject({ status: 'done', seed: 7 });
      expect(onDisk.find((t: Track) => t.id === 'r2')).toMatchObject({ status: 'queued' });
      expect(await reply).toBe('partial');
    } finally {
      sd.dispose();
      vi.restoreAllMocks();
    }
  });

  it('stops startup recovery from writing once a stop has begun', async () => {
    const file = await tmpFile('library.json');
    const lib = new Library(file);
    await lib.load();
    for (const id of ['a', 'b', 'c']) await lib.add({ ...mk(id), status: 'running' });
    const queue = new RenderQueue(lib, fakeClient(() => new Promise(() => {})), path.dirname(file), () => {}, 1e9);
    const original = lib.update.bind(lib);
    let writes = 0;
    vi.spyOn(lib, 'update').mockImplementation(async (id, patch) => {
      writes++;
      if (writes === 1) void queue.stop();
      return original(id, patch);
    });

    await queue.recover();
    expect(writes).toBe(1);
  });
});

describe('shutdown with an in-flight multi-take request', () => {
  afterEach(() => vi.restoreAllMocks());

  it('refuses the takes that follow a cut request, so none is saved after the flush', async () => {
    const dir = await tmpDir();
    const file = path.join(dir, 'library.json');
    const lib = new Library(file);
    await lib.load();
    const templates = new JsonStore<Template>(path.join(dir, 'templates.json'));
    await templates.load();
    const settings = new SettingsStore(path.join(dir, 'settings.json'), { musicApi: null, apiKey: null });
    await settings.load();
    // a render that never finishes on its own, but honours the abort
    const queue = new RenderQueue(lib, {
      ensureProbed: async () => {},
      canStream: false,
      speechToFile: (_b: unknown, _d: string, signal: AbortSignal) => new Promise((_resolve, reject) => {
        signal.addEventListener('abort', () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' })));
      }),
    } as unknown as UpstreamClient, path.join(dir, 'tracks'), () => {}, 1e9);
    const app = createApp({
      library: lib, templates, settings, queue,
      upstream: new UpstreamClient('http://127.0.0.1:1', null),
      tracksDir: path.join(dir, 'tracks'),
      skill: new SkillFiles(path.join(dir, 'skill-cache'), 'http://127.0.0.1:1'),
      log: () => {},
    });
    const server = http.createServer(app);
    const port = await listen(server);

    // the first take's write stalls, so the request is still in flight when shutdown begins
    const realWriteFile = fs.writeFile;
    let stalled = false;
    let writeStarted!: () => void;
    const started = new Promise<void>((resolve) => { writeStarted = resolve; });
    vi.spyOn(fs, 'writeFile').mockImplementation((async (...args: Parameters<typeof realWriteFile>) => {
      if (!stalled) {
        stalled = true;
        writeStarted();
        await new Promise((resolve) => setTimeout(resolve, 150));
      }
      return realWriteFile(...args);
    }) as typeof realWriteFile);

    const request = fetch(`http://127.0.0.1:${port}/api/generate`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Requested-With': 'XMLHttpRequest' },
      body: JSON.stringify({ prompt: 'x', takes: 3 }),
    }).then((r) => r.status).catch(() => 'cut');
    await started;

    await shutdown(server, pendingStores({ library: lib, templates, settings }), { graceMs: 50, quiesce: () => queue.stop() });

    expect(await request).toBe('cut');
    expect(lib.all()).toHaveLength(1);
    const onDisk = JSON.parse(await fs.readFile(file, 'utf8'));
    expect(onDisk).toHaveLength(1);
    expect(onDisk[0]).toMatchObject({ takeIndex: 0, status: 'queued' });
  });
});

describe('shutdown with a delete in progress', () => {
  afterEach(() => vi.restoreAllMocks());

  it('removes the track before the library closes when the grace period cuts a DELETE mid-unlink', async () => {
    const dir = await tmpDir();
    const file = path.join(dir, 'library.json');
    const tracksDir = path.join(dir, 'tracks');
    await fs.mkdir(tracksDir, { recursive: true });
    await fs.writeFile(path.join(tracksDir, 'a.wav'), 'audio');
    const lib = new Library(file);
    await lib.load();
    await lib.add({ ...mk('a'), status: 'done', file: 'a.wav' });
    const templates = new JsonStore<Template>(path.join(dir, 'templates.json'));
    await templates.load();
    const settings = new SettingsStore(path.join(dir, 'settings.json'), { musicApi: null, apiKey: null });
    await settings.load();
    const pendingDeletes = new Set<Promise<void>>();
    const app = createApp({
      library: lib, templates, settings,
      queue: new RenderQueue(lib, new UpstreamClient('http://127.0.0.1:1', null), tracksDir, () => {}, 1e9),
      upstream: new UpstreamClient('http://127.0.0.1:1', null),
      tracksDir,
      skill: new SkillFiles(path.join(dir, 'skill-cache'), 'http://127.0.0.1:1'),
      log: () => {},
      pendingDeletes,
    });
    const server = http.createServer(app);
    const port = await listen(server);

    // the unlink stalls well past the grace period, so the connection is cut while it is still pending
    const realRm = fs.rm;
    let unlinkStarted!: () => void;
    const started = new Promise<void>((resolve) => { unlinkStarted = resolve; });
    vi.spyOn(fs, 'rm').mockImplementation((async (...args: Parameters<typeof realRm>) => {
      unlinkStarted();
      await new Promise((resolve) => setTimeout(resolve, 200));
      return realRm(...args);
    }) as typeof realRm);

    void fetch(`http://127.0.0.1:${port}/api/tracks/a`, {
      method: 'DELETE',
      headers: { 'X-Requested-With': 'XMLHttpRequest' },
    }).catch(() => 'cut');
    await started;

    await shutdown(server, pendingStores({ library: lib, templates, settings }), {
      graceMs: 50,
      quiesce: () => drainDeletes(pendingDeletes),
    });

    expect(lib.all()).toEqual([]);
    const onDisk = JSON.parse(await fs.readFile(file, 'utf8'));
    expect(onDisk).toEqual([]);
    await expect(fs.access(path.join(tracksDir, 'a.wav'))).rejects.toThrow();
  });
});

import { describe, it, expect, afterEach, vi } from 'vitest';
import http, { type AddressInfo, type Server } from 'node:http';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Library } from '../src/library.js';
import { installShutdown, shutdown, storeFlushes } from '../src/shutdown.js';
import type { Track } from '../src/types.js';

const mk = (id: string): Track => ({
  id, groupId: 'g', takeIndex: 0, title: id, prompt: 'p', lyrics: '[Instrumental]',
  duration: 60, seed: null, format: 'wav', status: 'queued', progress: 0, stage: 'queued',
  eta: null, error: null, file: null, createdAt: new Date().toISOString(), finishedAt: null,
});

async function listen(server: Server): Promise<number> {
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return (server.address() as AddressInfo).port;
}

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
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'shutdown-'));
    const file = path.join(dir, 'library.json');
    const lib = new Library(file);
    await lib.load();
    const server = http.createServer();
    await listen(server);

    void lib.add(mk('pending'));
    await shutdown(server, [() => lib.flush()]);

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

    await expect(shutdown(server, [() => Promise.reject(new Error('disk full')), slow]))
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
    await shutdown(server, [async () => { flushed = true; }], 50);

    expect(flushed).toBe(true);
    expect(server.listening).toBe(false);
    expect(await reply).toBe('cut');
  });
});

describe('installShutdown', () => {
  const stops: Array<() => void> = [];
  afterEach(() => {
    for (const stop of stops.splice(0)) stop();
    vi.restoreAllMocks();
  });

  it('exits 0 once every flush has run', async () => {
    const server = http.createServer();
    await listen(server);
    const flushes = [vi.fn(async () => {}), vi.fn(async () => {}), vi.fn(async () => {})];
    const exit = vi.fn();
    stops.push(installShutdown(server, flushes, exit));

    process.emit('SIGTERM');
    await vi.waitFor(() => expect(exit).toHaveBeenCalledWith(0));
    for (const flush of flushes) expect(flush).toHaveBeenCalledTimes(1);
  });

  it('exits 1 when a flush fails, after every other flush has run', async () => {
    const server = http.createServer();
    await listen(server);
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const failing = vi.fn(() => Promise.reject(new Error('disk full')));
    const other = vi.fn(async () => {});
    const exit = vi.fn();
    stops.push(installShutdown(server, [failing, other], exit));

    process.emit('SIGINT');
    await vi.waitFor(() => expect(exit).toHaveBeenCalledWith(1));
    expect(failing).toHaveBeenCalledTimes(1);
    expect(other).toHaveBeenCalledTimes(1);
    expect(exit).toHaveBeenCalledTimes(1);
  });

  it('exits 1 at once when a second signal arrives while shutdown waits', async () => {
    const server = http.createServer();
    await listen(server);
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const exit = vi.fn();
    stops.push(installShutdown(server, [() => new Promise<void>(() => {})], exit));

    process.emit('SIGTERM');
    expect(exit).not.toHaveBeenCalled();
    process.emit('SIGTERM');
    expect(exit).toHaveBeenCalledTimes(1);
    expect(exit).toHaveBeenCalledWith(1);
  });
});

describe('storeFlushes', () => {
  const stops: Array<() => void> = [];
  afterEach(() => {
    for (const stop of stops.splice(0)) stop();
    vi.restoreAllMocks();
  });

  const stores = () => ({
    library: { flush: vi.fn(async () => {}) },
    templates: { flush: vi.fn(async () => {}) },
    settings: { flush: vi.fn(async () => {}) },
  });

  it('flushes library, templates and settings on shutdown and exits 0', async () => {
    const server = http.createServer();
    await listen(server);
    const s = stores();
    const exit = vi.fn();
    stops.push(installShutdown(server, storeFlushes(s), exit));

    process.emit('SIGTERM');
    await vi.waitFor(() => expect(exit).toHaveBeenCalledWith(0));
    expect(s.library.flush).toHaveBeenCalledTimes(1);
    expect(s.templates.flush).toHaveBeenCalledTimes(1);
    expect(s.settings.flush).toHaveBeenCalledTimes(1);
  });

  it('exits 1 when templates fails to flush, and still flushes the other stores', async () => {
    const server = http.createServer();
    await listen(server);
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const s = stores();
    s.templates.flush.mockRejectedValueOnce(new Error('disk full'));
    const exit = vi.fn();
    stops.push(installShutdown(server, storeFlushes(s), exit));

    process.emit('SIGTERM');
    await vi.waitFor(() => expect(exit).toHaveBeenCalledWith(1));
    expect(s.library.flush).toHaveBeenCalledTimes(1);
    expect(s.templates.flush).toHaveBeenCalledTimes(1);
    expect(s.settings.flush).toHaveBeenCalledTimes(1);
    expect(exit).toHaveBeenCalledTimes(1);
  });
});

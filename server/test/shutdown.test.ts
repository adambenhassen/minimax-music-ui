import { describe, it, expect } from 'vitest';
import http, { type AddressInfo, type Server } from 'node:http';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Library } from '../src/library.js';
import { shutdown } from '../src/shutdown.js';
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
});

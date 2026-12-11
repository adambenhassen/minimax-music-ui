import { describe, it, expect, afterEach, vi } from 'vitest';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Library } from '../src/library.js';
import { SettingsStore } from '../src/settings.js';
import type { Track } from '../src/types.js';

const mk = (id: string): Track => ({
  id, groupId: 'g', takeIndex: 0, title: id, prompt: 'p', lyrics: '[Instrumental]',
  duration: 60, seed: null, format: 'wav', status: 'queued', progress: 0, stage: 'queued',
  eta: null, error: null, file: null, createdAt: new Date().toISOString(), finishedAt: null,
});

afterEach(() => vi.restoreAllMocks());

describe('flush reports write failures', () => {
  it('Library: rejects after a failed write, and clears once a later write succeeds', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'flush-lib-'));
    const file = path.join(dir, 'library.json');
    const lib = new Library(file);
    await lib.load();
    vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.spyOn(fs, 'writeFile').mockRejectedValueOnce(new Error('disk full'));

    await lib.add(mk('a'));
    await expect(lib.flush()).rejects.toThrow('disk full');

    await lib.add(mk('b'));
    await expect(lib.flush()).resolves.toBeUndefined();
    const onDisk = JSON.parse(await fs.readFile(file, 'utf8'));
    expect(onDisk.map((t: Track) => t.id)).toEqual(['b', 'a']);
  });

  it('SettingsStore: rejects after a failed write, and clears once a later write succeeds', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'flush-settings-'));
    const file = path.join(dir, 'settings.json');
    const settings = new SettingsStore(file, { musicApi: null, apiKey: null });
    await settings.load();
    vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.spyOn(fs, 'writeFile').mockRejectedValueOnce(new Error('disk full'));

    await settings.update({ musicApi: 'http://127.0.0.1:7862' });
    await expect(settings.flush()).rejects.toThrow('disk full');

    await settings.update({ compat: true });
    await expect(settings.flush()).resolves.toBeUndefined();
  });
});

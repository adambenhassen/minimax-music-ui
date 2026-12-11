import { describe, it, expect } from 'vitest';
import { normalizeEnhance, normalizeGenerate, normalizeLyrics, ValidationError } from '../src/validate.js';

describe('normalizeGenerate', () => {
  it('rejects empty prompt', () => {
    expect(() => normalizeGenerate({ prompt: '  ' })).toThrow(ValidationError);
  });
  it('defaults lyrics to [Instrumental]', () => {
    expect(normalizeGenerate({ prompt: 'x' }).lyrics).toBe('[Instrumental]');
    expect(normalizeGenerate({ prompt: 'x', lyrics: '' }).lyrics).toBe('[Instrumental]');
    expect(normalizeGenerate({ prompt: 'x', lyrics: '[Verse]\nhi' }).lyrics).toBe('[Verse]\nhi');
  });
  it('clamps duration and takes', () => {
    expect(normalizeGenerate({ prompt: 'x', duration: 400 }).duration).toBe(360);
    expect(normalizeGenerate({ prompt: 'x', duration: 1 }).duration).toBe(5);
    expect(normalizeGenerate({ prompt: 'x' }).duration).toBe(60);
    expect(normalizeGenerate({ prompt: 'x', takes: 0 }).takes).toBe(1);
    expect(normalizeGenerate({ prompt: 'x', takes: 9 }).takes).toBe(4);
    expect(normalizeGenerate({ prompt: 'x' }).stream).toBe(false);
    expect(normalizeGenerate({ prompt: 'x', stream: 'yes' }).stream).toBe(false);
    expect(normalizeGenerate({ prompt: 'x', stream: true }).stream).toBe(true);
  });
  it('validates seed', () => {
    expect(() => normalizeGenerate({ prompt: 'x', seed: 1.5 })).toThrow(/seed/);
    expect(normalizeGenerate({ prompt: 'x', seed: '' }).seed).toBeNull();
    expect(normalizeGenerate({ prompt: 'x', seed: '42' }).seed).toBe(42);
    expect(() => normalizeGenerate({ prompt: 'x', seed: 1e21 })).toThrow('seed must be an integer between -9007199254740991 and 9007199254740991');
    expect(() => normalizeGenerate({ prompt: 'x', seed: Number.MAX_SAFE_INTEGER + 1 })).toThrow(/seed/);
    expect(normalizeGenerate({ prompt: 'x', seed: Number.MAX_SAFE_INTEGER, takes: 1 }).seed).toBe(Number.MAX_SAFE_INTEGER);
    // takes after the first get seed + index, so the last take must stay safe too
    expect(() => normalizeGenerate({ prompt: 'x', seed: Number.MAX_SAFE_INTEGER, takes: 2 })).toThrow(`seed must be at most ${Number.MAX_SAFE_INTEGER - 1} when takes is 2`);
  });
  it('only wav is accepted (official route)', () => {
    expect(() => normalizeGenerate({ prompt: 'x', format: 'flac' })).toThrow(/format/);
    expect(() => normalizeGenerate({ prompt: 'x', format: 'mp3' })).toThrow(/format/);
    expect(normalizeGenerate({ prompt: 'x', format: 'wav' }).format).toBe('wav');
    expect(normalizeGenerate({ prompt: 'x' }).format).toBe('wav');
  });
});

describe('normalizeEnhance', () => {
  it('requires a prompt, trims, defaults lyrics and instrumental', () => {
    expect(() => normalizeEnhance({ prompt: '  ' })).toThrow(/prompt is required/);
    expect(() => normalizeEnhance(null)).toThrow(/object/);
    expect(normalizeEnhance({ prompt: ' a ', lyrics: ' [Verse] ', instrumental: true })).toEqual({ prompt: 'a', lyrics: '[Verse]', instrumental: true });
    expect(normalizeEnhance({ prompt: 'a', instrumental: 'yes' })).toEqual({ prompt: 'a', lyrics: '', instrumental: false });
  });
});

describe('normalizeLyrics', () => {
  it('requires a prompt; clamps and defaults the duration', () => {
    expect(() => normalizeLyrics({ prompt: ' ' })).toThrow(/prompt is required/);
    expect(() => normalizeLyrics({ prompt: 'a', duration: 'x' })).toThrow(/duration must be a number/);
    expect(normalizeLyrics({ prompt: ' a ' })).toEqual({ prompt: 'a', duration: 60 });
    expect(normalizeLyrics({ prompt: 'a', duration: 999 })).toEqual({ prompt: 'a', duration: 360 });
    expect(normalizeLyrics({ prompt: 'a', duration: 1 })).toEqual({ prompt: 'a', duration: 5 });
  });
});

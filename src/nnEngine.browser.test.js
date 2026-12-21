// @vitest-environment jsdom
//
// In a browser page that is not cross-origin isolated threads cannot work: the
// default is 1 thread, and an explicit larger count falls back to 1 with one warning.
import { describe, it, expect, vi, afterEach } from 'vitest';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createEngine, defaultThreadCount, resolveThreadCount, threadsSupported } from './nnEngine.js';

// Built from a path: under jsdom the global URL is jsdom's, which node:fs and
// node:url do not accept.
const WEIGHTS_PATH = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../scanic-ml/dist/doccornernet_lean.bin');

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('nnEngine thread count in a page without cross-origin isolation', () => {
  it('defaults to 1 thread and warns once when more are requested', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    expect(globalThis.crossOriginIsolated).not.toBe(true);
    expect(threadsSupported()).toBe(false);
    expect(defaultThreadCount()).toBe(1);
    expect(resolveThreadCount(undefined)).toBe(1);
    expect(warn).not.toHaveBeenCalled();

    expect(resolveThreadCount(4)).toBe(1);
    expect(resolveThreadCount(2)).toBe(1);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls[0][0]).toMatch(/^scanic: ML inference runs on 1 thread instead of 4/);
  });
});

describe('nnEngine when worker threads cannot start', () => {
  it.skipIf(!existsSync(WEIGHTS_PATH))('falls back to the single thread build', async () => {
    // Isolated page with a Worker constructor, but no way to make the Blob URL
    // (jsdom has no URL.createObjectURL), as when a CSP blocks blob workers.
    vi.stubGlobal('crossOriginIsolated', true);
    vi.stubGlobal('Worker', class {});
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    expect(threadsSupported()).toBe(true);

    const engine = await createEngine(readFileSync(WEIGHTS_PATH), { numThreads: 4 });
    expect(engine.threads).toBe(1);
    expect(engine.build).toBe('relaxed');
    expect(warn.mock.calls.some(([message]) => /could not start ML worker threads/.test(message))).toBe(true);

    const out = engine.runRgba(new Uint8ClampedArray(224 * 224 * 4).fill(128));
    expect(out).toHaveLength(9);
    expect(Array.from(out).every(Number.isFinite)).toBe(true);
  }, 30000);
});

// @vitest-environment node
//
// The WebAssembly inference engine on its own: build selection and the
// single thread fallback build for engines without relaxed SIMD.
import { describe, it, expect, beforeAll, afterEach } from 'vitest';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
  createEngine,
  resolveThreadCount,
  threadsSupported,
  __setBuildOverrideForTesting
} from './nnEngine.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const weightsPath = path.resolve(__dirname, '..', 'scanic-ml', 'dist', 'doccornernet_lean.bin');

let weights = null;

beforeAll(() => {
  if (fs.existsSync(weightsPath)) weights = new Uint8Array(fs.readFileSync(weightsPath));
});

afterEach(() => {
  __setBuildOverrideForTesting(null);
});

// Deterministic, roughly image like inputs: normalized float tensors and RGBA bytes.
function makeInput(seed) {
  const input = new Float32Array(224 * 224 * 3);
  for (let i = 0; i < input.length; i++) input[i] = Math.sin(i * 0.013 + seed) * 1.8 + Math.cos(i * 0.0007 * seed);
  return input;
}

function makeRgba(seed) {
  const rgba = new Uint8ClampedArray(224 * 224 * 4);
  for (let y = 0; y < 224; y++) {
    for (let x = 0; x < 224; x++) {
      const o = (y * 224 + x) * 4;
      const inside = x > 40 + seed * 3 && x < 190 && y > 30 && y < 200 - seed * 5;
      rgba[o] = inside ? 230 : (x * 7 + seed * 11) & 255;
      rgba[o + 1] = inside ? 225 : (y * 5) & 255;
      rgba[o + 2] = inside ? 215 : ((x + y) * 3) & 255;
      rgba[o + 3] = 255;
    }
  }
  return rgba;
}

describe('nnEngine', () => {
  it('picks the relaxed SIMD build for one thread and the threaded build for more', async () => {
    if (!weights) return;
    expect(threadsSupported()).toBe(true);
    expect(resolveThreadCount(undefined)).toBeGreaterThanOrEqual(2);
    expect(resolveThreadCount(1)).toBe(1);
    expect(resolveThreadCount(64)).toBe(8);

    const single = await createEngine(weights, { numThreads: 1 });
    expect(single.build).toBe('relaxed');
    expect(single.threads).toBe(1);

    const threaded = await createEngine(weights, { numThreads: 4 });
    expect(threaded.build).toBe('mt');
    expect(threaded.threads).toBe(4);
    const a = single.runInput(makeInput(1));
    const b = threaded.runInput(makeInput(1));
    expect(Array.from(b)).toEqual(Array.from(a));
    threaded.close();
  }, 30000);

  it('gives results within 1e-4 of the relaxed build on the simd only build', async () => {
    if (!weights) return;
    const relaxed = await createEngine(weights, { numThreads: 1 });

    __setBuildOverrideForTesting('simd');
    // With the override, threads are off and every request runs the forced build.
    expect(threadsSupported()).toBe(false);
    expect(resolveThreadCount(4)).toBe(1);
    const simd = await createEngine(weights, { numThreads: 1 });
    expect(simd.build).toBe('simd');

    for (let seed = 1; seed <= 3; seed++) {
      const fromInput = [relaxed.runInput(makeInput(seed)), simd.runInput(makeInput(seed))];
      const fromRgba = [relaxed.runRgba(makeRgba(seed)), simd.runRgba(makeRgba(seed))];
      for (const [r, s] of [fromInput, fromRgba]) {
        expect(r).toHaveLength(9);
        // Corners (0..1) directly; the score as a probability, since the logit
        // of a confident output can be large.
        for (let i = 0; i < 8; i++) expect(Math.abs(s[i] - r[i])).toBeLessThan(1e-4);
        const sigmoid = (x) => 1 / (1 + Math.exp(-x));
        expect(Math.abs(sigmoid(s[8]) - sigmoid(r[8]))).toBeLessThan(1e-4);
      }
    }
  }, 30000);

  it('accepts the weights as a promise and gives the same results as with the bytes', async () => {
    if (!weights) return;
    // The weights arrive only after the engine is ready, so it runs once on its
    // zeroed buffers first. That run must leave no trace in the real results.
    const later = () => new Promise((resolve) => setTimeout(() => resolve(weights.slice().buffer), 200));
    for (const numThreads of [1, 4]) {
      const direct = await createEngine(weights, { numThreads });
      const delayed = await createEngine(later(), { numThreads });
      expect(delayed.build).toBe(direct.build);
      expect(Array.from(delayed.runRgba(makeRgba(2)))).toEqual(Array.from(direct.runRgba(makeRgba(2))));
      expect(Array.from(delayed.runInput(makeInput(2)))).toEqual(Array.from(direct.runInput(makeInput(2))));
      direct.close();
      delayed.close();
    }
  }, 30000);

  it('rejects with the error of a failed weights promise', async () => {
    const failed = () => new Promise((resolve, reject) => setTimeout(() => reject(new Error('scanic: fetch failed')), 50));
    for (const numThreads of [1, 4]) {
      await expect(createEngine(failed(), { numThreads })).rejects.toThrow('scanic: fetch failed');
    }
    await expect(createEngine(Promise.resolve(new Uint8Array(12)), { numThreads: 4 }))
      .rejects.toThrow(/scanic: the ML weights have 12 bytes/);
  }, 30000);

  it('rejects input buffers of the wrong length', async () => {
    if (!weights) return;
    const engine = await createEngine(weights, { numThreads: 1 });
    expect(() => engine.runInput(new Float32Array(10))).toThrow(/scanic: expected 150528 input floats/);
    expect(() => engine.runRgba(new Uint8ClampedArray(10))).toThrow(/scanic: expected 200704 RGBA bytes/);
  }, 30000);

  it('starts Node worker threads cleanly under --input-type=module and exits without hanging', () => {
    if (!weights) return;
    const engineUrl = pathToFileURL(path.resolve(__dirname, 'nnEngine.js')).href;
    const script = `
      import fs from 'node:fs';
      import { createEngine } from ${JSON.stringify(engineUrl)};
      const warnings = [];
      console.warn = (...a) => warnings.push(a.join(' '));
      const eng = await createEngine(fs.readFileSync(${JSON.stringify(weightsPath)}), { numThreads: 4 });
      const out = eng.runRgba(new Uint8ClampedArray(224 * 224 * 4).fill(128));
      console.log(JSON.stringify({ threads: eng.threads, len: out.length, warnings }));
    `;
    const stdout = execFileSync(process.execPath, ['--input-type=module', '-e', script], {
      encoding: 'utf8',
      timeout: 15000
    });
    const result = JSON.parse(stdout.trim());
    expect(result.threads).toBe(4);
    expect(result.len).toBe(9);
    expect(result.warnings).toEqual([]);
  }, 20000);
});

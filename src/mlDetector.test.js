// @vitest-environment node
//
// Integration tests for the optional ML detector on scanic's WebAssembly
// inference engine, with the weights read from the local scanic-ml/dist build
// (never the CDN). Skips automatically when the weights are not present, so it
// never breaks a classical-only checkout.
import { describe, it, expect, beforeAll } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, '..');
const weightsPath = path.join(rootDir, 'scanic-ml', 'dist', 'doccornernet_lean.bin');

const CORNERS = ['topLeft', 'topRight', 'bottomRight', 'bottomLeft'];

let available = false;
let detectDocumentMl;
let initializeMl;
let modelBytes;
let rgbaImage;

beforeAll(async () => {
  if (!fs.existsSync(weightsPath)) return;
  modelBytes = new Uint8Array(fs.readFileSync(weightsPath));
  ({ detectDocumentMl, initializeMl } = await import('./mlDetector.js'));

  // A real photo through the canvas path, as scanDocument feeds it.
  const { createCanvas, loadImage, ImageData } = await import('@napi-rs/canvas');
  if (typeof globalThis.ImageData === 'undefined') globalThis.ImageData = ImageData;
  if (typeof globalThis.document === 'undefined') {
    globalThis.document = { createElement: () => createCanvas(1, 1) };
  }
  rgbaImage = await loadImage(path.join(rootDir, 'testImages', 'test.png'));
  available = true;
});

function expectValidResult(res, image) {
  expect(typeof res.success).toBe('boolean');
  for (const k of CORNERS) {
    expect(Number.isFinite(res.corners[k].x)).toBe(true);
    expect(Number.isFinite(res.corners[k].y)).toBe(true);
    // coords are scaled back into the original image dimensions
    expect(res.corners[k].x).toBeGreaterThanOrEqual(-image.width);
    expect(res.corners[k].x).toBeLessThanOrEqual(image.width * 2);
  }
  expect(res.score).toBeGreaterThanOrEqual(0);
  expect(res.score).toBeLessThanOrEqual(1);
  expect(res.confidence).toBe(res.score);
  expect(res.timings.map((t) => t.step)).toEqual(['ML Session Load', 'ML Preprocess', 'ML Inference']);
}

describe('mlDetector', () => {
  it('returns 4 corners and a score for a normalized input tensor (single thread)', async () => {
    if (!available) {
      console.warn('[mlDetector.test] skipped: scanic-ml/dist/doccornernet_lean.bin unavailable');
      return;
    }
    const inputData = new Float32Array(224 * 224 * 3).fill(0.1);
    const image = { width: 640, height: 480, data: new Uint8ClampedArray(1) };
    const res = await detectDocumentMl(image, { inputData, modelBytes, numThreads: 1 });
    expectValidResult(res, image);
  }, 30000);

  it('finds the document in a real photo', async () => {
    if (!available) return;
    const res = await detectDocumentMl(rgbaImage, { modelBytes, numThreads: 1 });
    expectValidResult(res, rgbaImage);
    expect(res.success).toBe(true);
    expect(res.score).toBeGreaterThan(0.9);
  }, 30000);

  it('gives identical corners and score on 1 and 4 threads', async () => {
    if (!available) return;
    const single = await detectDocumentMl(rgbaImage, { modelBytes, numThreads: 1 });
    const threaded = await detectDocumentMl(rgbaImage, { modelBytes, numThreads: 4 });
    expect(threaded.corners).toEqual(single.corners);
    expect(threaded.score).toBe(single.score);

    const inputData = new Float32Array(224 * 224 * 3);
    for (let i = 0; i < inputData.length; i++) inputData[i] = Math.sin(i * 0.37) * 1.5;
    const image = { width: 1000, height: 800, data: new Uint8ClampedArray(1) };
    const a = await detectDocumentMl(image, { inputData, modelBytes, numThreads: 1 });
    const b = await detectDocumentMl(image, { inputData, modelBytes, threaded: true });
    expect(b.corners).toEqual(a.corners);
    expect(b.score).toBe(a.score);
  }, 30000);

  it('accepts the weights as an ArrayBuffer', async () => {
    if (!available) return;
    const buffer = modelBytes.buffer.slice(modelBytes.byteOffset, modelBytes.byteOffset + modelBytes.byteLength);
    const res = await detectDocumentMl(rgbaImage, {
      modelBytes: buffer,
      // A distinct URL so this does not reuse the engine cached by the tests above.
      modelUrl: 'memory://array-buffer.bin',
      numThreads: 1
    });
    expect(res.success).toBe(true);
  }, 30000);

  it('rejects weights of the wrong size with a clear error', async () => {
    if (!available) return;
    await expect(initializeMl({
      modelBytes: modelBytes.subarray(0, modelBytes.length - 4),
      modelUrl: 'memory://truncated.bin',
      numThreads: 1
    })).rejects.toThrow(/scanic: the ML weights have 1736224 bytes, expected 1736228/);

    // The old ONNX Runtime model must not be mistaken for weights either.
    await expect(initializeMl({
      modelBytes: new Uint8Array(1925824),
      modelUrl: 'memory://old-model.ort',
      numThreads: 4
    })).rejects.toThrow(/scanic: the ML weights have 1925824 bytes/);
  }, 30000);
});

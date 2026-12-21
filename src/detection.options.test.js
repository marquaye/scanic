// @vitest-environment node
//
// Classical detection through scanDocument: how unset thresholds are read, and
// the shape of the contour it returns.
import { describe, it, expect, beforeAll } from 'vitest';
import { createCanvas, loadImage } from '@napi-rs/canvas';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { scanDocument } from './index.js';

const imagesDir = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'testImages');
const imageNames = fs.readdirSync(imagesDir).filter((name) => /\.(png|jpe?g)$/i.test(name)).sort();

// scanDocument draws the input on a canvas to downscale it.
globalThis.document ??= { createElement: () => createCanvas(1, 1) };

describe('classical detection options', () => {
  const images = new Map();

  beforeAll(async () => {
    for (const name of imageNames) images.set(name, await loadImage(path.join(imagesDir, name)));
  });

  const detect = (name, options = {}) => scanDocument(images.get(name), { mode: 'detect', ...options });

  it('treats null thresholds like unset ones', async () => {
    expect(imageNames.length).toBeGreaterThan(5);
    let detected = 0;
    for (const name of imageNames) {
      const unset = await detect(name);
      const nulls = await detect(name, { lowThreshold: null, highThreshold: null });
      expect(nulls.success, name).toBe(unset.success);
      expect(nulls.corners, name).toEqual(unset.corners);
      expect(nulls.confidence, name).toBe(unset.confidence);
      if (unset.success) detected++;
    }
    expect(detected).toBeGreaterThan(5);
  });

  it('treats one null threshold like one unset threshold', async () => {
    for (const name of imageNames.slice(0, 4)) {
      expect((await detect(name, { lowThreshold: null, highThreshold: 150 })).corners, name)
        .toEqual((await detect(name, { highThreshold: 150 })).corners);
      expect((await detect(name, { lowThreshold: 30, highThreshold: null })).corners, name)
        .toEqual((await detect(name, { lowThreshold: 30 })).corners);
    }
  });

  it('returns the contour as plain data with its own points', async () => {
    let checked = 0;
    for (const name of imageNames) {
      const result = await detect(name);
      if (!result.success) continue;
      const { contour } = result;
      expect(Object.keys(contour).sort(), name).toEqual(['area', 'boundingBox', 'id', 'isOuter', 'points']);
      // No getters and no typed array views into the tracer's buffer.
      for (const key of Object.keys(contour)) {
        expect(Object.getOwnPropertyDescriptor(contour, key).get, `${name} ${key}`).toBeUndefined();
        expect(ArrayBuffer.isView(contour[key]), `${name} ${key}`).toBe(false);
      }
      expect(Array.isArray(contour.points)).toBe(true);
      expect(contour.points.length).toBeGreaterThanOrEqual(4);
      for (const p of contour.points) expect(Object.keys(p)).toEqual(['x', 'y']);
      // It survives a structured clone or JSON round trip unchanged.
      expect(structuredClone(contour)).toEqual(contour);
      expect(JSON.parse(JSON.stringify(contour))).toEqual(contour);
      checked++;
    }
    expect(checked).toBeGreaterThan(5);
  });
});

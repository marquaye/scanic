#!/usr/bin/env node
/**
 * Extraction speed: median time of extractDocument (perspective warp only, with
 * the hand checked corners from testImages/ground-truth.json) for outputs from
 * 0.2 to 9.5 megapixels.
 *
 * Usage: node scripts/bench-extract.mjs
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createCanvas, loadImage, ImageData } from '@napi-rs/canvas';
import { extractDocument } from '../src/index.js';

const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const imagesDir = path.join(rootDir, 'testImages');
const IMAGES = ['test.png', 'test10.jpg', 'test5.JPG', 'test8.JPG', 'test3.jpg'];
const WARMUP = 2;
const RUNS = 10;

if (typeof globalThis.ImageData === 'undefined') globalThis.ImageData = ImageData;
if (typeof globalThis.document === 'undefined') {
  globalThis.document = {
    createElement(tagName) {
      if (tagName !== 'canvas') throw new Error(`Unsupported element: ${tagName}`);
      return createCanvas(1, 1);
    }
  };
}

const groundTruth = JSON.parse(fs.readFileSync(path.join(imagesDir, 'ground-truth.json'), 'utf8')).images;

console.log('| Image | Output | Megapixels | Median |');
console.log('| :--- | :--- | ---: | ---: |');
for (const image of IMAGES) {
  const source = await loadImage(path.join(imagesDir, image));
  const times = [];
  let output = null;
  for (let i = 0; i < WARMUP + RUNS; i++) {
    const t0 = performance.now();
    const result = await extractDocument(source, groundTruth[image].corners, { output: 'imagedata' });
    const ms = performance.now() - t0;
    if (!result.success) throw new Error(`${image}: ${result.message}`);
    output = result.output;
    if (i >= WARMUP) times.push(ms);
  }
  times.sort((a, b) => a - b);
  const mp = (output.width * output.height) / 1e6;
  console.log(`| ${image} | ${output.width}x${output.height} | ${mp.toFixed(1)} | ${times[times.length >> 1].toFixed(1)} ms |`);
}

// Exit without waiting for the warp workers' idle timeout.
process.exit(0);

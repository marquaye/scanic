#!/usr/bin/env node
/**
 * Accuracy of both detectors against the hand checked corners in
 * testImages/ground-truth.json. Prints a summary per detector and a Markdown
 * table with one row per image.
 *
 *   IoU          overlap of the detected and the true quad, 1 is a perfect match
 *   corner error mean distance of the 4 corners, in percent of the image diagonal
 *
 * Usage: node scripts/bench-accuracy.mjs
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createCanvas, loadImage, ImageData } from '@napi-rs/canvas';
import { scanDocument } from '../src/index.js';
import { computeIoU, cornerErrors } from './lib/polygonMetrics.mjs';

const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const imagesDir = path.join(rootDir, 'testImages');

if (typeof globalThis.ImageData === 'undefined') globalThis.ImageData = ImageData;
if (typeof globalThis.document === 'undefined') {
  globalThis.document = {
    createElement(tagName) {
      if (tagName !== 'canvas') throw new Error(`Unsupported element: ${tagName}`);
      return createCanvas(1, 1);
    }
  };
}

// Source builds print a timing table on every scan; published bundles strip it.
console.table = () => {};

const groundTruth = JSON.parse(fs.readFileSync(path.join(imagesDir, 'ground-truth.json'), 'utf8')).images;
const ml = {
  modelBytes: new Uint8Array(fs.readFileSync(path.join(rootDir, 'scanic-ml', 'dist', 'doccornernet_lean.bin'))),
  numThreads: 1
};
const detectors = ['classical', 'ml'];

const median = (values) => {
  const s = [...values].sort((a, b) => a - b);
  const n = s.length;
  return n % 2 ? s[n >> 1] : (s[n / 2 - 1] + s[n / 2]) / 2;
};
const mean = (values) => values.reduce((a, b) => a + b, 0) / values.length;

const rows = [];
for (const image of Object.keys(groundTruth).sort((a, b) => a.localeCompare(b))) {
  const truth = groundTruth[image];
  const diagonal = Math.hypot(truth.width, truth.height);
  const source = await loadImage(path.join(imagesDir, image));
  const row = { image, size: `${truth.width}x${truth.height}` };
  for (const detector of detectors) {
    const result = await scanDocument(source, {
      mode: 'detect',
      maxProcessingDimension: 800,
      detector,
      ml: detector === 'ml' ? ml : undefined
    });
    if (!result.success || !result.corners) {
      row[detector] = { found: false, iou: 0, errorPct: null };
      continue;
    }
    row[detector] = {
      found: true,
      iou: computeIoU(result.corners, truth.corners),
      errorPct: (100 * cornerErrors(result.corners, truth.corners).mean) / diagonal
    };
  }
  rows.push(row);
}

for (const detector of detectors) {
  const ious = rows.map((r) => r[detector].iou);
  const errors = rows.filter((r) => r[detector].errorPct != null).map((r) => r[detector].errorPct);
  console.log(
    `${detector.padEnd(9)} found ${rows.filter((r) => r[detector].found).length}/${rows.length}` +
    `  mean IoU ${mean(ious).toFixed(3)}  median IoU ${median(ious).toFixed(3)}` +
    `  IoU >= 0.9: ${ious.filter((v) => v >= 0.9).length}` +
    `  median corner error ${median(errors).toFixed(2)}%  mean ${mean(errors).toFixed(2)}%`
  );
}

const cell = (v, digits) => (v == null ? 'none' : v.toFixed(digits));
console.log('\n| Image | Size | Classical IoU | Classical error | ML IoU | ML error |');
console.log('| :--- | :--- | ---: | ---: | ---: | ---: |');
for (const r of rows) {
  console.log(
    `| ${r.image} | ${r.size} | ${cell(r.classical.iou, 2)} | ${cell(r.classical.errorPct, 2)}% ` +
    `| ${cell(r.ml.iou, 2)} | ${cell(r.ml.errorPct, 2)}% |`
  );
}

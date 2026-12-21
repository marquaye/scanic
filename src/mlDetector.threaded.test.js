// @vitest-environment node
//
// The ML detector on worker threads (Node worker_threads, 4 threads). Skips
// automatically when the local scanic-ml weights are not present.
import { describe, it, expect, beforeAll } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, '..');
const weightsPath = path.join(rootDir, 'scanic-ml', 'dist', 'doccornernet_lean.bin');

let available = false;
let detectDocumentMl;
let modelBytes;

beforeAll(async () => {
  if (!fs.existsSync(weightsPath)) return;
  modelBytes = new Uint8Array(fs.readFileSync(weightsPath));
  ({ detectDocumentMl } = await import('./mlDetector.js'));
  available = true;
});

describe('mlDetector (multi-thread)', () => {
  it('runs inference with threaded:true (4 threads)', async () => {
    if (!available) {
      console.warn('[mlDetector.threaded.test] skipped: scanic-ml/dist/doccornernet_lean.bin unavailable');
      return;
    }

    const inputData = new Float32Array(224 * 224 * 3).fill(0.1);
    const image = { width: 640, height: 480, data: new Uint8ClampedArray(1) };

    // Back to back runs: the second one finds the workers already running.
    for (let run = 0; run < 3; run++) {
      const res = await detectDocumentMl(image, { inputData, modelBytes, threaded: true });
      expect(typeof res.success).toBe('boolean');
      for (const k of ['topLeft', 'topRight', 'bottomRight', 'bottomLeft']) {
        expect(Number.isFinite(res.corners[k].x)).toBe(true);
        expect(Number.isFinite(res.corners[k].y)).toBe(true);
      }
      expect(res.score).toBeGreaterThanOrEqual(0);
      expect(res.score).toBeLessThanOrEqual(1);
    }
  }, 30000);

  it('does not keep the Node process alive after a threaded scan', async () => {
    if (!available) return;

    // A fresh process that runs one 4 thread scan and then just returns. The
    // workers wait for work forever, so it only exits if they are unref()'d.
    const script = `
      import fs from 'node:fs';
      const { detectDocumentMl } = await import(${JSON.stringify(pathToFileURL(path.join(__dirname, 'mlDetector.js')).href)});
      const modelBytes = new Uint8Array(fs.readFileSync(${JSON.stringify(weightsPath)}));
      const inputData = new Float32Array(224 * 224 * 3).fill(0.1);
      const res = await detectDocumentMl({ width: 640, height: 480, data: new Uint8ClampedArray(1) }, { inputData, modelBytes, numThreads: 4 });
      console.log(JSON.stringify({ score: res.score }));
    `;

    const started = Date.now();
    const stdout = await new Promise((resolve, reject) => {
      execFile(process.execPath, ['--input-type=module', '-e', script], { timeout: 20000 }, (error, out, err) => {
        if (error) reject(new Error(`child failed or hung (${error.killed ? 'killed after timeout' : error.message}): ${err}`));
        else resolve(out);
      });
    });
    const elapsedMs = Date.now() - started;

    expect(JSON.parse(stdout.trim()).score).toBeGreaterThanOrEqual(0);
    // Generous: a hang would hit the 20 s kill above, a healthy run takes well under a second.
    expect(elapsedMs).toBeLessThan(10000);
  }, 30000);
});

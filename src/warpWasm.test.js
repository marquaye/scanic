import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { execFileSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { loadWarpModule, warpWasm } from './warpWasm.js';

const warpModuleUrl = pathToFileURL(path.resolve(path.dirname(fileURLToPath(import.meta.url)), 'warpWasm.js')).href;

// Float reference: the same sampling as warpRow in index.js.
function warpReference(src, srcWidth, b, inv, outW, outH) {
  const dst = new Uint8ClampedArray(outW * outH * 4);
  for (let oy = 0; oy < outH; oy++) {
    for (let ox = 0; ox < outW; ox++) {
      const invW = 1 / (inv[2][0] * ox + inv[2][1] * oy + inv[2][2]);
      const sx = (inv[0][0] * ox + inv[0][1] * oy + inv[0][2]) * invW;
      const sy = (inv[1][0] * ox + inv[1][1] * oy + inv[1][2]) * invW;
      const csx = sx < b.minX ? b.minX : sx > b.maxX ? b.maxX : sx;
      const csy = sy < b.minY ? b.minY : sy > b.maxY ? b.maxY : sy;
      const x0 = csx | 0, y0 = csy | 0;
      const x1 = x0 < b.maxX ? x0 + 1 : x0, y1 = y0 < b.maxY ? y0 + 1 : y0;
      const fx = csx - x0, fy = csy - y0;
      const at = (x, y, c) => src[((y - b.minY) * srcWidth + x - b.minX) * 4 + c];
      const di = (oy * outW + ox) * 4;
      for (let c = 0; c < 3; c++) {
        dst[di + c] = at(x0, y0, c) * (1 - fx) * (1 - fy) + at(x1, y0, c) * fx * (1 - fy) +
          at(x0, y1, c) * (1 - fx) * fy + at(x1, y1, c) * fx * fy + 0.5 | 0;
      }
      dst[di + 3] = 255;
    }
  }
  return dst;
}

function random(seed) {
  let s = seed;
  return () => (s = (s * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff;
}

// A random 3x3 matrix near a scaled identity, with perspective terms.
function randomInverse(rnd, folded) {
  const p = folded ? 0.05 : 0.002;
  return [
    [0.5 + rnd(), (rnd() - 0.5) * 0.6, (rnd() - 0.5) * 20],
    [(rnd() - 0.5) * 0.6, 0.5 + rnd(), (rnd() - 0.5) * 20],
    [(rnd() - 0.5) * p, (rnd() - 0.5) * p, folded ? (rnd() - 0.5) * 0.4 : 1]
  ];
}

function maxDiff(a, b) {
  let max = 0;
  for (let i = 0; i < a.length; i++) max = Math.max(max, Math.abs(a[i] - b[i]));
  return max;
}

describe('WASM perspective warp', () => {
  const width = 97, height = 61;
  const src = new Uint8ClampedArray(width * height * 4);
  for (let i = 0; i < src.length; i++) src[i] = (i * 2654435761 >>> 13) & 255;

  it('stays within 1 per channel of the float warp', async () => {
    const module = await loadWarpModule();
    expect(module).not.toBeNull();
    const rnd = random(7);
    for (let t = 0; t < 300; t++) {
      const folded = t % 3 === 0;
      const inv = randomInverse(rnd, folded);
      const outW = 1 + Math.floor(rnd() * 70), outH = 1 + Math.floor(rnd() * 50);
      // A sub-region as bounds, like the bounding box the library reads.
      const b = { minX: 3, minY: 2, maxX: width - 5, maxY: height - 4 };
      const regionWidth = b.maxX - b.minX + 1;
      const region = new Uint8ClampedArray(regionWidth * (b.maxY - b.minY + 1) * 4);
      for (let y = b.minY; y <= b.maxY; y++) {
        region.set(src.subarray((y * width + b.minX) * 4, (y * width + b.maxX + 1) * 4), (y - b.minY) * regionWidth * 4);
      }
      const dst = warpWasm(module, region, regionWidth, b, inv, outW, outH, folded);
      expect(dst.length).toBe(outW * outH * 4);
      expect(maxDiff(dst, warpReference(region, regionWidth, b, inv, outW, outH))).toBeLessThanOrEqual(1);
    }
  });

  it('handles a zero denominator like the float warp', async () => {
    const module = await loadWarpModule();
    // The denominator is 0 everywhere: positions are infinite (clamped to the
    // bounds) or NaN in the first row and column (opaque black).
    const inv = [[1, 0, 0], [0, 1, 0], [0, 0, 0]];
    const b = { minX: 0, minY: 0, maxX: width - 1, maxY: height - 1 };
    for (const folds of [false, true]) {
      const dst = warpWasm(module, src, width, b, inv, 5, 3, folds);
      expect(maxDiff(dst, warpReference(src, width, b, inv, 5, 3))).toBe(0);
    }
  });

  it('warps in parallel with Node worker_threads under --input-type=module and exits cleanly', () => {
    const script = `
      import { loadWarpModule, warpWasm, warpWasmParallel } from ${JSON.stringify(warpModuleUrl)};
      const mod = await loadWarpModule();
      const w = 120, h = 90;
      const src = new Uint8ClampedArray(w * h * 4);
      for (let i = 0; i < src.length; i++) src[i] = (i * 2654435761 >>> 13) & 255;
      const b = { minX: 0, minY: 0, maxX: w - 1, maxY: h - 1 };
      const inv = [[0.96, 0.05, 4], [-0.04, 1.02, 3], [0.0002, -0.0001, 1]];
      const expected = warpWasm(mod, src, w, b, inv, 103, 77, false).slice();
      const dst = new Uint8ClampedArray(103 * 77 * 4);
      const ok = await warpWasmParallel(mod, { pixels: src, width: w }, b, inv, 103, 77, (row0, rows, band) => {
        dst.set(band, row0 * 103 * 4);
      });
      let maxDiff = 0;
      for (let i = 0; i < expected.length; i++) maxDiff = Math.max(maxDiff, Math.abs(dst[i] - expected[i]));
      console.log(JSON.stringify({ ok, maxDiff }));
    `;
    const stdout = execFileSync(process.execPath, ['--input-type=module', '-e', script], {
      encoding: 'utf8',
      timeout: 15000
    });
    expect(JSON.parse(stdout.trim())).toEqual({ ok: true, maxDiff: 0 });
  }, 20000);
});

let restoreUrl = () => {};

// Runs the worker source in this thread: enough to test the pool protocol,
// the band split and the source crops without real workers. Messages go
// through microtasks, so fake timers only drive the pool's own timers.
//
// startup: 'ok', 'fail' (error event) or 'hang' (no reply).
// job(n, data): what the worker does with the nth job (counted from 0 over all
// workers): 'ok', 'null' (no output), 'error' (error event, no reply) or
// 'throw' (postMessage throws, like a DataCloneError).
function installFakeWorkers({ startup = 'ok', job = () => 'ok' } = {}) {
  const blobs = new Map();
  const workers = [];
  let jobs = 0;
  vi.stubGlobal('navigator', { hardwareConcurrency: 4 });
  vi.stubGlobal('Blob', class {
    constructor(parts) {
      this.source = parts.join('');
    }
  });
  // Only the static methods: replacing URL itself breaks module loading.
  const { createObjectURL, revokeObjectURL } = URL;
  URL.createObjectURL = (blob) => {
    const url = `blob:fake/${blobs.size}`;
    blobs.set(url, blob.source);
    return url;
  };
  URL.revokeObjectURL = () => {};
  restoreUrl = () => Object.assign(URL, { createObjectURL, revokeObjectURL });
  vi.stubGlobal('Worker', class {
    constructor(url) {
      workers.push(this);
      this.terminated = false;
      const post = (data) => queueMicrotask(() => {
        if (!this.terminated) this.onmessage?.({ data });
      });
      // `let onmessage` keeps the worker's global assignment local.
      this.handle = new Function('postMessage', `let onmessage; ${blobs.get(url)}; return onmessage;`)(post);
    }
    postMessage(data) {
      const action = data.module ? startup : job(jobs++, data);
      if (action === 'throw') throw new DOMException('cannot clone', 'DataCloneError');
      queueMicrotask(() => {
        if (this.terminated || action === 'hang') return;
        if (action === 'fail' || action === 'error') this.onerror?.(new Error('failed'));
        else if (action === 'null') this.onmessage?.({ data: { id: data.id, out: null } });
        else this.handle({ data });
      });
    }
    terminate() {
      this.terminated = true;
    }
  });
  return {
    created: () => workers.length,
    live: () => workers.filter((w) => !w.terminated).length
  };
}

// Lets queued messages and promise callbacks run.
const settle = () => new Promise((resolve) => setImmediate(resolve));

describe('WASM perspective warp on the worker pool', () => {
  const width = 97, height = 61;
  const src = new Uint8ClampedArray(width * height * 4);
  for (let i = 0; i < src.length; i++) src[i] = (i * 2654435761 >>> 13) & 255;
  const whole = { minX: 0, minY: 0, maxX: width - 1, maxY: height - 1 };
  const identity = [[1, 0, 0], [0, 1, 0], [0, 0, 1]];

  // The RGBA pixels of `b` as a buffer of its own, like the region the
  // library reads.
  function region(b) {
    const regionWidth = b.maxX - b.minX + 1;
    const out = new Uint8ClampedArray(regionWidth * (b.maxY - b.minY + 1) * 4);
    for (let y = b.minY; y <= b.maxY; y++) {
      out.set(src.subarray((y * width + b.minX) * 4, (y * width + b.maxX + 1) * 4), (y - b.minY) * regionWidth * 4);
    }
    return { pixels: out, width: regionWidth };
  }

  // Warps on the pool into one buffer; returns it with the result.
  async function parallel(mod, module, source, b, inv, outW, outH) {
    const dst = new Uint8ClampedArray(outW * outH * 4);
    let covered = 0;
    const done = await mod.warpWasmParallel(module, source, b, inv, outW, outH, (row0, rows, band) => {
      expect(band.length).toBe(outW * rows * 4);
      dst.set(band, row0 * outW * 4);
      covered += rows;
    });
    return { done, dst, covered };
  }

  beforeEach(() => {
    vi.resetModules();
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  });

  afterEach(() => {
    vi.clearAllTimers();
    vi.useRealTimers();
    restoreUrl();
    vi.unstubAllGlobals();
    vi.resetModules();
  });

  it('gives the same pixels as the warp on the calling thread', async () => {
    const fake = installFakeWorkers();
    const mod = await import('./warpWasm.js');
    const module = await mod.loadWarpModule();
    const rnd = random(11);
    for (let t = 0; t < 40; t++) {
      const inv = randomInverse(rnd, false);
      const outW = 1 + Math.floor(rnd() * 70), outH = 1 + Math.floor(rnd() * 50);
      // Every other warp reads a sub-region, like the bounding box the library reads.
      const b = t % 2 ? { minX: 3, minY: 2, maxX: width - 5, maxY: height - 4 } : whole;
      const source = region(b);
      const expected = mod.warpWasm(module, source.pixels, source.width, b, inv, outW, outH, false).slice();
      const { done, dst, covered } = await parallel(mod, module, source, b, inv, outW, outH);
      expect(done).toBe(true);
      expect(covered).toBe(outH);
      expect(maxDiff(dst, expected)).toBe(0);
    }
    // One pool for all warps.
    expect(fake.created()).toBe(4);
  });

  it('gives the same pixels when the end of a row maps far outside a band', async () => {
    installFakeWorkers();
    const mod = await import('./warpWasm.js');
    const module = await mod.loadWarpModule();
    // A wide source. Output rows are 5 pixels wide, so the kernel's last step
    // of 4 also computes 3 positions past the row; they map far above the
    // pixels the band reads.
    const w = 3000, h = 400;
    const wide = new Uint8ClampedArray(w * h * 4);
    for (let i = 0; i < wide.length; i++) wide[i] = (i * 2654435761 >>> 13) & 255;
    const b = { minX: 0, minY: 0, maxX: w - 1, maxY: h - 1 };
    const inv = [[700, 0, 100], [-70, 0.5, 300], [0, 0, 1]];
    const expected = mod.warpWasm(module, wide, w, b, inv, 5, 160, false).slice();
    const { done, dst } = await parallel(mod, module, { pixels: wide, width: w }, b, inv, 5, 160);
    expect(done).toBe(true);
    expect(maxDiff(dst, expected)).toBe(0);
  });

  it('runs two warps at the same time', async () => {
    const fake = installFakeWorkers();
    const mod = await import('./warpWasm.js');
    const module = await mod.loadWarpModule();
    const rnd = random(5);
    const warps = [0, 1].map(() => ({ inv: randomInverse(rnd, false), outW: 40 + Math.floor(rnd() * 30), outH: 20 + Math.floor(rnd() * 30) }));
    const results = await Promise.all(warps.map(({ inv, outW, outH }) => parallel(mod, module, { pixels: src, width }, whole, inv, outW, outH)));
    warps.forEach(({ inv, outW, outH }, i) => {
      expect(results[i].done).toBe(true);
      expect(maxDiff(results[i].dst, mod.warpWasm(module, src, width, whole, inv, outW, outH, false))).toBe(0);
    });
    expect(fake.created()).toBe(4);
  });

  it('reports false without workers, and when they fail to start', async () => {
    const plain = await import('./warpWasm.js');
    vi.stubGlobal('Worker', undefined);
    expect(await plain.warpWasmParallel(await plain.loadWarpModule(), { pixels: src, width }, whole, identity, 20, 20, () => {})).toBe(false);

    vi.resetModules();
    installFakeWorkers({ startup: 'fail' });
    const failing = await import('./warpWasm.js');
    const module = await failing.loadWarpModule();
    expect(await failing.warpWasmParallel(module, { pixels: src, width }, whole, identity, 20, 20, () => {})).toBe(false);
    // The pool stays off afterwards instead of starting again for every warp.
    expect(await failing.warpWasmParallel(module, { pixels: src, width }, whole, identity, 20, 20, () => {})).toBe(false);
  });

  it('tries again after a startup timeout, and gives up after a few', async () => {
    const fake = installFakeWorkers({ startup: 'hang' });
    const mod = await import('./warpWasm.js');
    const module = await mod.loadWarpModule();
    for (let i = 1; i <= 4; i++) {
      const run = mod.warpWasmParallel(module, { pixels: src, width }, whole, identity, 20, 20, () => {});
      await vi.advanceTimersByTimeAsync(3000);
      expect(await run).toBe(false);
      // A new pool for each of the first three warps, none after that.
      expect(fake.created()).toBe(4 * Math.min(i, 3));
      expect(fake.live()).toBe(0);
    }
  });

  it('falls back when a band fails and keeps the pool', async () => {
    const fake = installFakeWorkers({ job: (n) => (n === 2 ? 'null' : 'ok') });
    const mod = await import('./warpWasm.js');
    const module = await mod.loadWarpModule();
    const failed = await parallel(mod, module, { pixels: src, width }, whole, identity, 30, 40);
    expect(failed.done).toBe(false);
    const next = await parallel(mod, module, { pixels: src, width }, whole, identity, 30, 40);
    expect(next.done).toBe(true);
    expect(fake.created()).toBe(4);
  });

  it('falls back when posting a band or reading the source throws', async () => {
    const fake = installFakeWorkers({ job: (n) => (n === 3 ? 'throw' : 'ok') });
    const mod = await import('./warpWasm.js');
    const module = await mod.loadWarpModule();
    const bands = [];
    const done = await mod.warpWasmParallel(module, { pixels: src, width }, whole, identity, 30, 40, (row0) => bands.push(row0));
    expect(done).toBe(false);
    const unreadable = { image: {}, read: () => { throw new Error('tainted'); } };
    expect(await mod.warpWasmParallel(module, unreadable, whole, identity, 30, 40, () => {})).toBe(false);
    // Bands that arrive after the failure are dropped.
    await settle();
    expect(bands.length).toBeLessThan(8);
    // No job is left waiting: the idle timer stops the pool.
    await vi.advanceTimersByTimeAsync(10000);
    expect(fake.created()).toBe(4);
    expect(fake.live()).toBe(0);
  });

  it('resolves waiting bands when a worker fails during a warp', async () => {
    const fake = installFakeWorkers({ job: (n) => (n === 1 ? 'error' : 'ok') });
    const mod = await import('./warpWasm.js');
    const module = await mod.loadWarpModule();
    const failed = await parallel(mod, module, { pixels: src, width }, whole, identity, 30, 40);
    expect(failed.done).toBe(false);
    expect(fake.live()).toBe(0);
    // The next warp starts a new pool.
    const next = await parallel(mod, module, { pixels: src, width }, whole, identity, 30, 40);
    expect(next.done).toBe(true);
    expect(fake.created()).toBe(8);
  });

  it('stops the pool after 10 s without work', async () => {
    const fake = installFakeWorkers();
    const mod = await import('./warpWasm.js');
    const module = await mod.loadWarpModule();
    expect((await parallel(mod, module, { pixels: src, width }, whole, identity, 30, 40)).done).toBe(true);
    await vi.advanceTimersByTimeAsync(9000);
    // Work before the timeout starts the countdown again.
    expect((await parallel(mod, module, { pixels: src, width }, whole, identity, 30, 40)).done).toBe(true);
    await vi.advanceTimersByTimeAsync(9000);
    expect(fake.live()).toBe(4);
    await vi.advanceTimersByTimeAsync(1000);
    expect(fake.live()).toBe(0);
    // The next warp starts a new pool.
    expect((await parallel(mod, module, { pixels: src, width }, whole, identity, 30, 40)).done).toBe(true);
    expect(fake.created()).toBe(8);
  });
});

/**
 * @vitest-environment jsdom
 */
import { describe, it, expect, vi } from 'vitest';
import { scanDocument, extractDocument, Scanner, createCornerEditor } from './index.js';
import { createCanvas, loadImage } from '@napi-rs/canvas';
import path from 'path';
import { fileURLToPath } from 'url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

// Shim ImageData if it's not defined (JSDOM doesn't have it by default)
if (typeof ImageData === 'undefined') {
  global.ImageData = class ImageData {
    constructor(data, width, height) {
      this.data = data;
      this.width = width;
      this.height = height;
    }
  };
}

if (typeof globalThis.document === 'undefined') {
  globalThis.document = {
    body: {
      appendChild() {},
      removeChild() {}
    },
    createElement(tagName) {
      if (tagName === 'canvas') {
        const c = createCanvas(1, 1);
        c.style = {};
        c.addEventListener = () => {};
        c.removeEventListener = () => {};
        c.setPointerCapture = () => {};
        c.getBoundingClientRect = () => ({ width: 640, height: 480, left: 0, top: 0 });
        return c;
      }

      return {
        style: {},
        appendChild() {},
        removeChild() {},
        remove() {},
        addEventListener() {},
        removeEventListener() {},
        getBoundingClientRect() {
          return { width: 640, height: 480, left: 0, top: 0 };
        }
      };
    }
  };
}

if (typeof globalThis.getComputedStyle === 'undefined') {
  globalThis.getComputedStyle = () => ({ position: 'static' });
}

if (typeof globalThis.ResizeObserver === 'undefined') {
  globalThis.ResizeObserver = class {
    observe() {}
    disconnect() {}
  };
}

describe('Scanner API', () => {
  it('should expose scanDocument function', () => {
    expect(scanDocument).toBeDefined();
  });

  it('should expose Scanner class', () => {
    const scanner = new Scanner();
    expect(scanner.scan).toBeDefined();
    expect(scanner.initialize).toBeDefined();
  });

  it('should expose createCornerEditor function', () => {
    expect(createCornerEditor).toBeDefined();
  });

  it('should handle missing image gracefully', async () => {
    try {
      await scanDocument(null);
    } catch (e) {
      expect(e.message).toBe('No image provided');
    }
  });
});

describe('Corner Editor API', () => {
  it('should create and confirm manual corner updates', async () => {
    const host = document.createElement('div');
    host.style.width = '640px';
    host.style.height = '480px';
    document.body.appendChild(host);

    const imgPath = path.join(__dirname, '..', 'testImages', 'test-sized.png');
    const img = await loadImage(imgPath);

    let confirmed = null;
    const editor = createCornerEditor({
      container: host,
      image: img,
      nudges: { enabled: true, steps: [1] },
      onConfirm(corners) {
        confirmed = corners;
      }
    });

    const before = editor.getCorners();
    const nudged = editor.nudge('topLeft', 1, 0, 1);
    expect(nudged).toBe(true);

    const after = editor.confirm();
    expect(after.topLeft.x).toBeGreaterThan(before.topLeft.x);
    expect(confirmed).toBeTruthy();

    editor.destroy();
    host.remove();
  });

  it('should reject invalid corner sets', async () => {
    const host = document.createElement('div');
    host.style.width = '640px';
    host.style.height = '480px';
    document.body.appendChild(host);

    const imgPath = path.join(__dirname, '..', 'testImages', 'test-sized.png');
    const img = await loadImage(imgPath);
    const editor = createCornerEditor({ container: host, image: img });

    const invalid = {
      topLeft: { x: 100, y: 100 },
      topRight: { x: 100, y: 100 },
      bottomRight: { x: 110, y: 110 },
      bottomLeft: { x: 120, y: 120 }
    };

    expect(editor.setCorners(invalid)).toBe(false);
    editor.destroy();
    host.remove();
  });
});

describe('Regression Tests', () => {
  const imagesDir = path.join(__dirname, '..', 'testImages');

  const testCases = [
    { 
      name: 'test.png', 
      expected: {
        topLeft: { x: 310.2, y: 78.1 },
        topRight: { x: 649, y: 95.7 },
        bottomRight: { x: 652.3, y: 594 },
        bottomLeft: { x: 151.8, y: 531.3 }
      }
    },
    { 
      name: 'test2.png', 
      expected: {
        topLeft: { x: 198, y: 178 },
        topRight: { x: 974, y: 188 },
        bottomRight: { x: 1150, y: 1360 },
        bottomLeft: { x: 50, y: 1382 }
      }
    }
  ];

  testCases.forEach(({ name, expected }) => {
    it(`should match baseline for ${name}`, async () => {
      const imgPath = path.join(imagesDir, name);
      const img = await loadImage(imgPath);
      const result = await scanDocument(img, { maxProcessingDimension: 800 });
      
      expect(result.success).toBe(true);
      
      // Allow coordinate drift across runtimes (Node, canvas backend, SIMD path).
      const tolerancePx = 25;
      
      Object.keys(expected).forEach(corner => {
        expect(Math.abs(result.corners[corner].x - expected[corner].x)).toBeLessThanOrEqual(tolerancePx);
        expect(Math.abs(result.corners[corner].y - expected[corner].y)).toBeLessThanOrEqual(tolerancePx);
      });
    });
  });

  it('should support extract mode with ImageData input', async () => {
    const imgPath = path.join(imagesDir, 'test-sized.png');
    const img = await loadImage(imgPath);
    const canvas = createCanvas(img.width, img.height);
    const ctx = canvas.getContext('2d');
    ctx.drawImage(img, 0, 0);

    const imageData = ctx.getImageData(0, 0, canvas.width, canvas.height);
    const result = await scanDocument(imageData, {
      mode: 'extract',
      output: 'canvas',
      maxProcessingDimension: 800
    });

    expect(result.success).toBe(true);
    expect(result.output).toBeTruthy();
    expect(result.output.width).toBeGreaterThan(0);
    expect(result.output.height).toBeGreaterThan(0);
  });

  it('reports no document for an image too small to hold one', async () => {
    const tiny = createCanvas(4, 4);
    const result = await scanDocument(tiny, { mode: 'detect' });
    expect(result.success).toBe(false);
    expect(result.message).toMatch(/too small/);
  });

  // Canvas sources only read the quad's bounding box; ImageData is sampled in
  // place over the whole image. Both must give the same pixels, including for
  // corners outside the image and a nearly degenerate quad, whose mapping folds
  // and samples far outside the quad.
  it('extracts the same pixels from a canvas and from ImageData', async () => {
    const img = await loadImage(path.join(imagesDir, 'test-sized.png'));
    const canvas = createCanvas(img.width, img.height);
    const ctx = canvas.getContext('2d');
    ctx.drawImage(img, 0, 0);
    const imageData = ctx.getImageData(0, 0, img.width, img.height);

    const w = img.width;
    const h = img.height;
    const quads = [
      { topLeft: { x: w * 0.2, y: h * 0.15 }, topRight: { x: w * 0.8, y: h * 0.1 }, bottomRight: { x: w * 0.85, y: h * 0.9 }, bottomLeft: { x: w * 0.15, y: h * 0.85 } },
      { topLeft: { x: -20, y: -10 }, topRight: { x: w + 15, y: 5 }, bottomRight: { x: w - 5, y: h + 30 }, bottomLeft: { x: 10, y: h - 10 } },
      { topLeft: { x: w * 0.5, y: 0 }, topRight: { x: w * 0.5, y: 4 }, bottomRight: { x: w * 0.7, y: h * 0.6 }, bottomLeft: { x: w * 0.1, y: h * 0.9 } }
    ];

    for (const corners of quads) {
      const fromCanvas = await extractDocument(canvas, corners, { output: 'imagedata' });
      const fromImageData = await extractDocument(imageData, corners, { output: 'imagedata' });
      expect(fromCanvas.success).toBe(true);
      expect(fromCanvas.output.width).toBe(fromImageData.output.width);
      expect(fromCanvas.output.height).toBe(fromImageData.output.height);
      expect(Buffer.from(fromCanvas.output.data).equals(Buffer.from(fromImageData.output.data))).toBe(true);
    }
  });

  it('gives the same pixels for the canvas and imagedata outputs', async () => {
    const img = await loadImage(path.join(imagesDir, 'test-sized.png'));
    const canvas = createCanvas(img.width, img.height);
    canvas.getContext('2d').drawImage(img, 0, 0);
    const w = img.width;
    const h = img.height;
    const corners = { topLeft: { x: w * 0.2, y: h * 0.15 }, topRight: { x: w * 0.8, y: h * 0.1 }, bottomRight: { x: w * 0.85, y: h * 0.9 }, bottomLeft: { x: w * 0.15, y: h * 0.85 } };

    const asCanvas = await extractDocument(canvas, corners, { output: 'canvas' });
    const asImageData = await extractDocument(canvas, corners, { output: 'imagedata' });
    const out = asCanvas.output;
    expect(out.width).toBe(asImageData.output.width);
    expect(out.height).toBe(asImageData.output.height);
    const drawn = out.getContext('2d').getImageData(0, 0, out.width, out.height);
    expect(Buffer.from(drawn.data).equals(Buffer.from(asImageData.output.data))).toBe(true);
  });

  it('extracts with the JS warp when WebAssembly is missing', async () => {
    const img = await loadImage(path.join(imagesDir, 'test-sized.png'));
    const canvas = createCanvas(img.width, img.height);
    canvas.getContext('2d').drawImage(img, 0, 0);
    const w = img.width;
    const h = img.height;
    const corners = { topLeft: { x: w * 0.2, y: h * 0.15 }, topRight: { x: w * 0.8, y: h * 0.1 }, bottomRight: { x: w * 0.85, y: h * 0.9 }, bottomLeft: { x: w * 0.15, y: h * 0.85 } };
    const withWasm = await extractDocument(canvas, corners, { output: 'imagedata' });

    // iOS Lockdown Mode and node --jitless have no WebAssembly at all.
    vi.resetModules();
    vi.stubGlobal('WebAssembly', undefined);
    try {
      const { loadWarpModule } = await import('./warpWasm.js');
      expect(await loadWarpModule()).toBeNull();
      const fresh = await import('./index.js');
      const withoutWasm = await fresh.extractDocument(canvas, corners, { output: 'imagedata' });
      expect(withoutWasm.success).toBe(true);
      expect(withoutWasm.output.width).toBe(withWasm.output.width);
      expect(withoutWasm.output.height).toBe(withWasm.output.height);
      // The WASM warp rounds its blend weights, so a channel can differ by 1.
      const a = withWasm.output.data;
      const b = withoutWasm.output.data;
      let max = 0;
      for (let i = 0; i < a.length; i++) max = Math.max(max, Math.abs(a[i] - b[i]));
      expect(max).toBeLessThanOrEqual(1);
    } finally {
      vi.unstubAllGlobals();
      vi.resetModules();
    }
  });
});


describe('Detection confidence', () => {
  const imagesDir = path.join(__dirname, '..', 'testImages');

  // A scene with no document: random strokes on a flat background, drawn from
  // a fixed seed so the result is stable. Like a camera pointed at a room, it
  // still has edges that can form a quad.
  function noDocumentScene() {
    let seed = 12345;
    const rand = () => {
      seed = (seed * 1664525 + 1013904223) >>> 0;
      return seed / 2 ** 32;
    };
    const canvas = createCanvas(640, 480);
    const ctx = canvas.getContext('2d');
    ctx.fillStyle = '#887766';
    ctx.fillRect(0, 0, 640, 480);
    ctx.lineWidth = 4;
    for (let i = 0; i < 25; i++) {
      ctx.strokeStyle = `hsl(${i * 37}, 40%, ${20 + i * 2}%)`;
      ctx.beginPath();
      ctx.moveTo(rand() * 640, rand() * 480);
      ctx.lineTo(rand() * 640, rand() * 480);
      ctx.stroke();
    }
    return canvas;
  }

  it('returns the best guess by default and marks it as not valid', async () => {
    const result = await scanDocument(noDocumentScene(), { mode: 'detect', maxProcessingDimension: 640 });
    expect(result.success).toBe(true);
    expect(result.isValid).toBe(false);
    expect(result.confidence).toBeLessThan(0.34);
  });

  it('reports no document when confidence is below minDetectionConfidence', async () => {
    const result = await scanDocument(noDocumentScene(), {
      mode: 'detect',
      maxProcessingDimension: 640,
      minDetectionConfidence: 0.5
    });
    expect(result.success).toBe(false);
    expect(result.corners).toBeNull();
    expect(result.confidence).toBeGreaterThan(0);
    expect(result.confidence).toBeLessThan(0.5);
    expect(result.message).toMatch(/minDetectionConfidence/);
  });

  it('still detects a real document with minDetectionConfidence set', async () => {
    const img = await loadImage(path.join(imagesDir, 'test.png'));
    const result = await scanDocument(img, {
      mode: 'detect',
      maxProcessingDimension: 800,
      minDetectionConfidence: 0.5
    });
    expect(result.success).toBe(true);
    expect(result.isValid).toBe(true);
    expect(result.confidence).toBeGreaterThanOrEqual(0.5);
  });

  it('applies minDetectionConfidence set on the Scanner', async () => {
    const scanner = new Scanner({ minDetectionConfidence: 0.5, maxProcessingDimension: 640 });
    const result = await scanner.scan(noDocumentScene());
    expect(result.success).toBe(false);
  });
});

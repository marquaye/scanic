// @vitest-environment node
//
// The weights fetch must fail loudly. Without these guards a 404 (or any CDN
// error page) would be handed to the engine as weights, and a hanging CDN
// would hang scan() forever.
//
// Own file because mlDetector.js caches engines per process; vitest isolates
// each test file (pool: 'forks').
import { describe, it, expect, beforeAll, afterEach, vi } from 'vitest';
import { existsSync, readFileSync } from 'node:fs';

const WEIGHTS_PATH = new URL('../scanic-ml/dist/doccornernet_lean.bin', import.meta.url);

let initializeMl;

beforeAll(async () => {
  ({ initializeMl } = await import('./mlDetector.js'));
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('mlDetector model fetch', () => {
  it('rejects with the HTTP status when the model URL is not ok', async () => {
    vi.stubGlobal('fetch', async () => new Response('<html>not found</html>', {
      status: 404,
      statusText: 'Not Found'
    }));

    await expect(initializeMl({ modelUrl: 'https://example.invalid/model.bin' }))
      .rejects.toThrow(/HTTP 404/);
  }, 30000);

  it('aborts the fetch once modelFetchTimeoutMs elapses', async () => {
    vi.stubGlobal('fetch', (url, init) => new Promise((resolve, reject) => {
      init?.signal?.addEventListener('abort', () => {
        reject(new DOMException('The operation was aborted.', 'AbortError'));
      });
    }));

    await expect(initializeMl({
      modelUrl: 'https://example.invalid/slow.bin',
      modelFetchTimeoutMs: 50
    })).rejects.toThrow(/timed out after 50ms/);
  }, 30000);

  it('surfaces a network failure with the model URL', async () => {
    vi.stubGlobal('fetch', async () => {
      throw new TypeError('fetch failed');
    });

    await expect(initializeMl({ modelUrl: 'https://example.invalid/gone.bin' }))
      .rejects.toThrow(/failed to fetch the ML model from https:\/\/example\.invalid\/gone\.bin/);
  }, 30000);

  it.skipIf(!existsSync(WEIGHTS_PATH))('retries after a transient failure', async () => {
    const weights = readFileSync(WEIGHTS_PATH);
    let calls = 0;
    vi.stubGlobal('fetch', async () => {
      calls += 1;
      return calls === 1
        ? new Response('busy', { status: 503, statusText: 'Service Unavailable' })
        : new Response(weights);
    });
    const options = { modelUrl: 'https://example.invalid/flaky.bin', numThreads: 1 };

    await expect(initializeMl(options)).rejects.toThrow(/HTTP 503/);
    await expect(initializeMl(options)).resolves.toBeUndefined();
    expect(calls).toBe(2);
  }, 30000);

  it('does not download weights of the wrong size again', async () => {
    let calls = 0;
    vi.stubGlobal('fetch', async () => {
      calls += 1;
      return new Response(new Uint8Array(1000));
    });
    const options = { modelUrl: 'https://example.invalid/old-model.ort', numThreads: 1 };

    await expect(initializeMl(options)).rejects.toThrow(/have 1000 bytes, expected 1736228/);
    await expect(initializeMl(options)).rejects.toThrow(/have 1000 bytes/);
    expect(calls).toBe(1);
  }, 30000);
});

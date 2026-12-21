import { describe, expect, it } from 'vitest';
import { existsSync, readFileSync, mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { tmpdir } from 'node:os';
import path from 'node:path';
import webpack from 'webpack';

const distEntry = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'dist', 'scanic.js');

// Only runs where dist exists (always true on the release path: prepublishOnly builds).
describe.skipIf(!existsSync(distEntry))('dist/scanic.js', () => {
  it('keeps the webpackIgnore comment on the lazy ML-chunk import', () => {
    const code = readFileSync(distEntry, 'utf8');
    // If the toolchain ever strips this comment, webpack consumers break — fail the release.
    expect(code).toMatch(
      /import\(\s*\/\* webpackIgnore: true \*\/\s*"\.\/scanic-mlDetector\.js"\s*\)/
    );
  });

  it('lists every chunk the bundles load in the package files', () => {
    const distDir = path.dirname(distEntry);
    const pkg = JSON.parse(readFileSync(path.resolve(distDir, '..', 'package.json'), 'utf8'));
    const patterns = pkg.files.map((entry) => new RegExp(`^${entry.replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '[^/]*')}$`));
    const isPacked = (file) => patterns.some((pattern) => pattern.test(`dist/${file}`));

    // Follow the relative dynamic imports from both entry bundles.
    const pending = ['scanic.js', 'scanic.umd.cjs'];
    const seen = new Set();
    while (pending.length) {
      const file = pending.pop();
      if (seen.has(file)) continue;
      seen.add(file);
      const code = readFileSync(path.join(distDir, file), 'utf8');
      for (const [, specifier] of code.matchAll(/import\(\s*(?:\/\*[^*]*\*\/\s*)*"\.\/([^"]+)"\s*\)/g)) {
        pending.push(specifier);
      }
    }
    expect(seen.size).toBeGreaterThan(3);
    for (const file of seen) {
      expect(existsSync(path.join(distDir, file)), `dist/${file} is imported but missing`).toBe(true);
      expect(isPacked(file), `dist/${file} is loaded at run time but not in package.json "files"`).toBe(true);
    }
  });

  // Regression test for a webpack failure reported by CRA/Next.js users doing
  // classical only detection (issue: "Can't resolve 'ort.wasm.min.mjs'", from the
  // time the ML chunk used ONNX Runtime). Without the webpackIgnore comment
  // checked above, webpack follows the lazy `import('./mlDetector.js')` at compile
  // time whether or not that code path ever runs, pulls the ML chunk and its
  // engine builds into the app, and can raise a "Critical dependency: the request
  // of a dependency is an expression" warning, which CRA's `CI=true` build treats
  // as fatal. The comment check above is a fast proxy; only an actual webpack
  // build proves consumers are not broken.
  it('bundles a classical-only consumer through webpack without a resolution error', async () => {
    const tmpDir = mkdtempSync(path.join(tmpdir(), 'scanic-webpack-'));
    const entryFile = path.join(tmpDir, 'entry.js');
    const outDir = path.join(tmpDir, 'out');
    // Posix-style path so the generated import specifier is valid on Windows too.
    const distEntrySpecifier = distEntry.replace(/\\/g, '/');

    writeFileSync(
      entryFile,
      `import { scanDocument, Scanner } from ${JSON.stringify(distEntrySpecifier)};\n` +
      `export { scanDocument, Scanner };\n`
    );

    try {
      const stats = await new Promise((resolve, reject) => {
        webpack(
          {
            mode: 'production',
            target: 'web',
            entry: entryFile,
            output: { path: outDir, filename: 'bundle.js' },
          },
          (err, stats) => (err ? reject(err) : resolve(stats))
        );
      });

      const info = stats.toJson({ errors: true, warnings: true, errorDetails: false });
      const problems = [...(info.errors ?? []), ...(info.warnings ?? [])]
        .map((e) => e.message)
        .join('\n');

      expect(stats.hasErrors(), `webpack build failed:\n${problems}`).toBe(false);
      expect(
        problems,
        `webpack emitted the exact warning/error this regression test guards against:\n${problems}`
      ).not.toMatch(/Can't resolve|ort\.wasm\.min\.mjs|Critical dependency/i);
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  }, 30_000);
});

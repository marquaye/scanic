# Release Process Documentation

This document describes the simplified automated release process for Scanic.

## Prerequisites

1. **Trusted publishing on npmjs.com** (one time, no token): in the settings of the
   `scanic` package, add a trusted publisher of type GitHub Actions with owner
   `marquaye`, repository `scanic` and workflow `release.yml`. Do the same for
   `scanic-ml` with workflow `publish-scanic-ml.yml`. The workflows then publish
   through GitHub's OIDC token, so there is no `NPM_TOKEN` secret that can expire.
2. **Docker**: Ensure Docker is installed locally for WASM builds.

## Release Process

### Simple Release (Recommended)

```bash
# Create a patch release (0.1.1 → 0.1.2)
npm run release

# Create a minor release (0.1.1 → 0.2.0)
npm run release minor

# Create a major release (0.1.1 → 1.0.0)
npm run release major
```

The release script will:
1. ✅ Check you're on main branch
2. ✅ Verify working directory is clean
3. ✅ Build WASM module using Docker
4. ✅ Build the project
5. ✅ Bump version in package.json
6. ✅ Commit and tag the release
7. ✅ Push to GitHub (triggers automated workflow)

### What Happens Automatically

When you push a version tag (e.g., `v1.0.0`), GitHub Actions will:
- Build the project with WASM module
- Create a GitHub release
- Publish to NPM
- Update the demo site

## Manual Process

If you prefer manual control:

```bash
# 1. Build WASM module
npm run build:wasm

# 2. Build project
npm run build

# 3. Version bump
npm version patch  # or minor/major

# 4. Push tag
git push origin main --tags
```

## Package Contents

The NPM package includes:
- `dist/scanic.js`, `dist/scanic.umd.cjs` - the ESM and UMD builds, with the
  WebAssembly modules inlined
- `dist/scanic-mlDetector.js` - the lazy ML chunk, used by both builds
- `dist/scanic-wasm_nn_*_base64.js` - the three inference engine builds; a page
  loads only the one it needs
- `src/scanic.d.ts`, `README.md`, `LICENSE`, `package.json`

The `scanic-ml` package contains only the model weights
(`dist/doccornernet_lean.bin`), `MODEL_CARD.md` and `README.md`. Its version is
pinned in `src/mlDetector.js` (`ML_ASSETS_VERSION`), so publish a new
`scanic-ml` before a scanic release that needs new weights.

## Troubleshooting

- **Docker issues**: Ensure Docker is running and the compose file is accessible
- **NPM publish fails with 404 or "not authorized"**: check that the trusted publisher on npmjs.com names exactly `marquaye` / `scanic` / `release.yml` (case-sensitive), and that the publish step runs npm 11.5.1 or newer
- **WASM build fails**: Verify Docker compose setup in `dev/docker-compose.yml`

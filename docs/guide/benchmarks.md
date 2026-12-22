# Benchmarks

How fast and how accurate Scanic is, and how much it adds to your page. The
numbers compare the two detectors of Scanic 2.0 with each other and with
Scanic 1.8. Every number on this page comes from a script in the repository, so
you can rerun it on your own machine (see [Reproduce](#reproduce)).

## At a glance

| | Scanic 1.8 | Scanic 2.0 |
| :--- | ---: | ---: |
| Detection, classical | 55 ms | **9 ms** (6x faster) |
| Detection, ML, 4 threads | 9 ms | **3.3 ms** (2.7x faster) |
| Extraction of a 9.5 megapixel document | about 850 ms | **about 60 ms** (14x faster) |
| Accuracy, classical (mean IoU) | 0.81 | 0.81 |
| Accuracy, ML (mean IoU) | 0.97 | 0.97 |
| Core bundle, gzipped | 42 KB | 61 KB |
| Extra download for ML on first use, gzipped | 2.28 MB | **1.66 MB** |

Accuracy did not change between the versions: the ML corners match 1.8 to
within 0.003 px, and the classical detector gives the same results apart from
tiny differences. The core bundle grew
because it now ships the SIMD WebAssembly for the faster detection and warp.

## Test setup

- Intel Core Ultra 7 155H laptop, Windows 11, Node.js 24, Chromium.
- 17 test images in [`testImages/`](https://github.com/marquaye/scanic/tree/main/testImages):
  phone photos and scans from 150x150 to 16 megapixels, including receipts,
  documents on cluttered desks and low contrast backgrounds.
- Default options, `maxProcessingDimension: 800`.

Absolute times depend on the machine and on what else it is doing. Compare the
rows of a table with each other rather than with your own numbers, or rerun the
scripts.

## Accuracy

Each detection is compared with hand checked corners
([`testImages/ground-truth.json`](https://github.com/marquaye/scanic/blob/main/testImages/ground-truth.json)).

- **IoU** is the overlap of the detected and the true document outline: 1 is a
  perfect match, 0 means no overlap.
- **Corner error** is the mean distance between detected and true corners, in
  percent of the image diagonal. On a 12 megapixel photo, 0.15% is about 7
  pixels.

| | Classical | ML |
| :--- | ---: | ---: |
| Mean IoU | 0.81 | **0.97** |
| Median IoU | 0.96 | **0.99** |
| Images with IoU of 0.9 or more | 11 of 17 | **16 of 17** |
| Clear misses (IoU below 0.5) | 2 of 17 | **0 of 17** |
| Median corner error | 0.59% | **0.15%** |

The classical detector is close to the ML detector on clean photos of a page on
a contrasting background. It misses when the page has little contrast with the
background or when other edges are stronger, such as the receipt in
`1023-receipt.jpg`. It still returns its best guess in those cases; check
[`isValid` and `confidence`](/api/reference#confidence) to tell them apart.

The ground truth corners were first suggested by the ML detector and then
corrected by hand, which may favour the ML detector slightly on this set. As an
independent check, the model scores a median corner error of 2.3 px at its
224x224 input size (about 0.7% of the diagonal) and an IoU of 0.89 on the 200
images of the `dcd_test` test set (see the
[model card](https://github.com/marquaye/scanic/blob/main/scanic-ml/MODEL_CARD.md)).

<details>
<summary>Results per image</summary>

| Image | Size | Classical IoU | Classical error | ML IoU | ML error |
| :--- | :--- | ---: | ---: | ---: | ---: |
| 0123.jpg | 640x640 | 0.01 | 36.57% | 0.99 | 0.28% |
| 0149_p-50-.jpg | 640x640 | 0.59 | 13.50% | 0.98 | 0.39% |
| 1023-receipt.jpg | 750x1000 | 0.04 | 37.69% | 0.99 | 0.11% |
| 25_2.jpg | 640x640 | 0.96 | 0.58% | 0.99 | 0.19% |
| IMG_0445 2.jpg | 3024x4032 | 0.69 | 4.42% | 0.68 | 6.30% |
| test-sized.png | 150x150 | 0.88 | 1.97% | 1.00 | 0.02% |
| test.png | 880x660 | 0.96 | 0.57% | 0.99 | 0.11% |
| test10.jpg | 768x1024 | 0.97 | 0.59% | 0.99 | 0.15% |
| test2-sized.png | 150x150 | 0.95 | 1.13% | 1.00 | 0.02% |
| test2.png | 1200x1600 | 0.99 | 0.24% | 1.00 | 0.04% |
| test3.jpg | 2988x5312 | 0.98 | 0.38% | 0.98 | 0.41% |
| test4.JPG | 3264x2448 | 0.96 | 0.95% | 0.98 | 0.47% |
| test5.JPG | 3264x2448 | 0.98 | 0.34% | 0.99 | 0.15% |
| test6.JPG | 2448x3264 | 0.99 | 0.26% | 0.99 | 0.11% |
| test7.JPG | 2448x3264 | 0.84 | 4.42% | 0.90 | 2.18% |
| test8.JPG | 1944x2592 | 0.98 | 0.44% | 0.99 | 0.36% |
| test9.jpg | 2448x3264 | 0.96 | 0.59% | 0.99 | 0.07% |

</details>

## Detection speed

The full `scanDocument(image, { mode: 'detect' })` call, averaged over the 17
test images, in Node.js:

| Detector | Scanic 1.8 | Scanic 2.0 | Faster by |
| :--- | ---: | ---: | ---: |
| Classical | 55 ms | 9 ms | 6x |
| ML, 1 thread | 16 ms | 6.5 ms | 2.5x |
| ML, 4 threads | 9 ms | 3.3 ms | 2.7x |

The time includes reading and downscaling the image. Of the 3.3 ms of the ML
detector on 4 threads, the network itself takes about 1.9 ms.

In Chromium, after a warm-up call:

| ML detector | Scanic 1.8 (ONNX Runtime) | Scanic 2.0 |
| :--- | ---: | ---: |
| Network only, 4 threads | about 6 ms | 1.4 to 1.7 ms |
| Network only, 1 thread | not measured | about 4.1 ms |
| Cold start: fetch weights, compile, first result | 90 to 106 ms | 32 to 39 ms |

Threads need a cross origin isolated page and WebAssembly relaxed SIMD. Without
them the ML detector runs on 1 thread with the same results. See
[ML Detection](/guide/ml-detection) for the setup.

## Extraction speed

`extractDocument` with known corners, which is the perspective warp alone,
in Node.js. Both versions ran alternately on the same machine:

| Output size | Scanic 1.8 | Scanic 2.0 | Faster by |
| :--- | ---: | ---: | ---: |
| 0.2 megapixels (495x490) | 13 ms | 6 ms | 2x |
| 0.5 megapixels (608x762) | 24 ms | 6 ms | 4x |
| 2.1 megapixels (2275x921) | 161 ms | 18 ms | 9x |
| 4.7 megapixels (1915x2448) | about 250 ms | 32 ms | 8x |
| 9.5 megapixels (2921x3258) | about 850 ms | 60 ms | 14x |

These runs were made with the laptop on its balanced power plan, so the
absolute times are higher than they would be under the conditions of the
detection table. The ratio between the versions is what to compare.

Large outputs are warped in bands on up to 4 worker threads. In Chromium the
workers make extraction about 1.75x faster than the same warp on one thread.
The workers need no cross origin isolation, but a Content Security Policy has
to allow `worker-src blob:`.

## Download size

What a page loads, as built by `npm run build`:

| File | Size | Gzipped | Brotli |
| :--- | ---: | ---: | ---: |
| `scanic.js` (everything for the classical detector and extraction) | 153 KB | 61 KB | 52 KB |
| ML code, loaded on the first `detector: 'ml'` call | 9 KB | 4 KB | 3 KB |
| One ML engine build, picked for the browser | 68 to 91 KB | 25 to 34 KB | 22 to 28 KB |
| Model weights `doccornernet_lean.bin`, from the CDN | 1.74 MB | 1.62 MB | 1.60 MB |

Pages that only use the classical detector load `scanic.js` and nothing else.
The ML detector adds 29 to 37 KB of gzipped code and the 1.74 MB weights file
on first use. The browser caches the weights like any other file.

For comparison, the ML detector of Scanic 1.8 downloaded 3.67 MB on first use
(2.28 MB gzipped): a custom ONNX Runtime build of 1.68 MB, its JavaScript, and
the model in ORT format.

## Reproduce

Clone the repository, run `npm install`, then:

```bash
npm run bench:detectors   # detection speed: classical, ML 1 thread, ML 4 threads
npm run bench:accuracy    # accuracy of both detectors, per image
npm run bench:extract     # extraction speed by output size
npm run build             # prints the size of every file in dist/
```

The ML weights are checked in at `scanic-ml/dist/doccornernet_lean.bin`, so the
scripts run offline. To measure your own images in your own app, read the
`timings` array of any result:

```js
const result = await scanDocument(image, { mode: 'extract' })
console.table(result.timings)
```

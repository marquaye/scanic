export interface Point {
  x: number;
  y: number;
}

export interface CornerPoints {
  topLeft: Point;
  topRight: Point;
  bottomRight: Point;
  bottomLeft: Point;
}

export interface CornerEditorMagnifierOptions {
  enabled?: boolean;
  size?: number;
  zoom?: number;
  margin?: number;
  borderColor?: string;
  borderWidth?: number;
  crosshairColor?: string;
  crosshairSize?: number;
}

export interface CornerEditorNudgesOptions {
  /** Show the on-screen nudge pad. Default false. */
  enabled?: boolean;
  /** Step sizes (px) to render as nudge buttons. Default [1, 10]. */
  steps?: number[];
}

export interface CornerEditorToolbarOptions {
  /** Show the floating toolbar. Default true. */
  enabled?: boolean;
  /** Include the Reset button. Default true. */
  reset?: boolean;
  /** Include the Cancel button. Default true. */
  cancel?: boolean;
  /** Include the Apply button. Default true. */
  apply?: boolean;
  /** Override the button labels. */
  labels?: { reset?: string; cancel?: string; apply?: string };
}

/**
 * Programmatic theme overrides. Each maps to a CSS custom property on the host
 * (e.g. `accent` → `--scanic-accent`). You can also set these variables directly
 * in your own CSS, or override the `.scanic-*` classes entirely.
 */
export interface CornerEditorTheme {
  /** Primary colour for edges, rings and active handles. */
  accent?: string;
  /** Fill colour outside the document quad. */
  mask?: string;
  /** Quad outline colour. Defaults to `accent`. */
  edgeColor?: string;
  /** Quad outline width (unitless number). */
  edgeWidth?: number | string;
  /** Handle diameter. Number is treated as px. */
  handleSize?: number | string;
  /** Pointer/touch hit-target size. Number is treated as px. */
  handleHit?: number | string;
  /** Handle fill colour (idle). */
  handleColor?: string;
  /** Handle ring colour (idle). */
  handleRingColor?: string;
  /** Background of the toolbar / nudge pad. */
  surface?: string;
  /** Foreground (text) colour of the toolbar / nudge pad. */
  surfaceColor?: string;
  /** Corner radius of the toolbar / nudge pad. */
  radius?: string;
}

export interface CornerEditorClassNames {
  root?: string;
  handle?: string;
  toolbar?: string;
  nudges?: string;
}

export interface CornerEditorOptions {
  /** Host element the editor is mounted into. */
  container: HTMLElement;
  /** Source image to adjust corners against. */
  image: HTMLImageElement | HTMLCanvasElement | ImageData;
  /** Initial corner positions (image-space pixels). Defaults to an inset quad. */
  corners?: CornerPoints;
  magnifier?: CornerEditorMagnifierOptions;
  nudges?: CornerEditorNudgesOptions;
  /** Floating Reset/Cancel/Apply toolbar. Shown by default. */
  toolbar?: CornerEditorToolbarOptions;
  /** Programmatic theme overrides (CSS variables). */
  theme?: CornerEditorTheme;
  /** Extra class names applied to editor parts. */
  classNames?: CornerEditorClassNames;
  /** Inject the default stylesheet once per document. Default true. */
  injectStyles?: boolean;
  /** Pointer/touch target size (px) around each handle. Default 44. */
  handleHitArea?: number;
  /**
   * Enable keyboard control (default true): focus a handle, then arrow keys
   * nudge it (Shift = coarse step), Enter confirms, Escape cancels.
   */
  keyboard?: boolean;
  /** Fired on every corner change (drag, nudge, keyboard). */
  onChange?: (corners: CornerPoints) => void;
  /** Fired by confirm()/Enter/Apply with the final corners. */
  onConfirm?: (corners: CornerPoints) => void;
  /** Fired by cancel()/Escape/Cancel. */
  onCancel?: () => void;
}

export interface CornerEditor {
  getCorners(): CornerPoints;
  setCorners(corners: CornerPoints): boolean;
  reset(): void;
  nudge(cornerKey: keyof CornerPoints, dx: number, dy: number, step?: number): boolean;
  /** Re-read CSS variables into the canvas layer after a runtime theme change. */
  refreshTheme(theme?: CornerEditorTheme): void;
  confirm(): CornerPoints;
  cancel(): void;
  destroy(): void;
}

/**
 * Options for the optional ML detector (`detector: 'ml'`). The ML code, with
 * scanic's own WebAssembly inference engine inlined, is a lazy chunk of the
 * ESM build (the UMD build loads the same chunk on first use). Only the model
 * weights are fetched, from the companion `scanic-ml` package on a CDN by
 * default.
 */
export interface MlDetectorOptions {
  /** Base URL for the weights file `doccornernet_lean.bin`. Default: scanic-ml@0.3.0 on jsDelivr. */
  assetBaseUrl?: string;
  /** Explicit weights URL (overrides `assetBaseUrl`). */
  modelUrl?: string;
  /**
   * @deprecated Ignored. The inference engine is inlined in scanic, so there is
   * no wasm to locate.
   */
  wasmPaths?: string;
  /** Pre-fetched `doccornernet_lean.bin` bytes (skips the network fetch). */
  modelBytes?: Uint8Array | ArrayBuffer;
  /** Abort the weights fetch after this many milliseconds. Default 30000; 0 disables the timeout. */
  modelFetchTimeoutMs?: number;
  /**
   * Forces `numThreads: 4`. Rarely needed: the default already uses threads
   * wherever they can take effect. Default false.
   */
  threaded?: boolean;
  /**
   * Inference thread count. Defaults to `min(cores, 4)`, at least 2, on a
   * cross-origin isolated page (COOP/COEP) or in Node, and to 1 where threads
   * cannot work (no SharedArrayBuffer, no Web Workers or no WebAssembly relaxed
   * SIMD). A value above 1 there runs on 1 thread.
   */
  numThreads?: number;
  /** Minimum P(document) to report success. Default 0.5. */
  minScore?: number;
}

export interface DetectionOptions {
  mode?: 'detect' | 'extract';
  output?: 'canvas' | 'imagedata' | 'dataurl';
  /**
   * Detection backend. `'classical'` (default) is the pure-JS/WASM Canny
   * pipeline. `'ml'` uses the optional DocCornerNet SimCC model on scanic's
   * WebAssembly inference engine, more robust on cluttered/low-contrast photos.
   */
  detector?: 'classical' | 'ml';
  /** Options forwarded to the ML detector when `detector: 'ml'`. */
  ml?: MlDetectorOptions;
  debug?: boolean;
  maxProcessingDimension?: number;
  lowThreshold?: number;
  highThreshold?: number;
  applyDilation?: boolean;
  dilationKernelSize?: number;
  /** @deprecated Ignored. Dilation always runs exactly one pass; this was never implemented. */
  dilationIterations?: number;
  useWasmHysteresis?: boolean;
  /**
   * Run the whole Canny pipeline inside WASM instead of marshalling each stage
   * back to JS. Bit-identical output, ~6% faster end to end. Defaults to true
   * unless `debug` is set, since only the step-by-step path exposes the
   * per-stage buffers. Falls back to JS automatically without WASM.
   */
  useWasmFullCanny?: boolean;
  minArea?: number;
  epsilon?: number;
  /**
   * Report `success: false` when the best candidate's `confidence` is below
   * this value (0 to 1). Unset by default, so the best guess is always
   * returned. For live camera frames, 0.5 is a good starting point. Applies to
   * both detectors; for `detector: 'ml'` the confidence is the same value as
   * `score`.
   */
  minDetectionConfidence?: number;
  maxCandidateContours?: number;
  enableDetectionCascade?: boolean;
  minCascadeTriggerConfidence?: number;
  minDocumentCoverageRatio?: number;
  minDocumentSideRatio?: number;
  minDocumentFillRatio?: number;
  minContourFitRatio?: number;
  maxContourFitRatio?: number;
  minRightAngleScore?: number;
  minOppositeSideConsistency?: number;
  maxDocumentAspectRatio?: number;
}

export interface Timing {
  step: string;
  ms: string;
}

/** A contour traced in the edge map by the classical detector. */
export interface DetectedContour {
  /** Border number from the tracer. */
  id: number;
  /** Polygon vertices after collinear points were dropped. */
  points: Point[];
  /** Whether it is an outer border (false for a hole border). */
  isOuter: boolean;
  /** Area enclosed by `points`, in square pixels. */
  area: number;
  boundingBox: { minX: number; minY: number; maxX: number; maxY: number };
}

export interface ScannerResult {
  success: boolean;
  message: string;
  /**
   * How document-like the returned quad is, from 0 to 1. With the classical
   * detector a quad that failed the geometry checks (`isValid: false`) is
   * scaled down to a third of its score, so it stays below about 0.33. A quad
   * that passes typically scores between 0.55 and 1. With `detector: 'ml'` this equals
   * `score`. Without `minDetectionConfidence`, `success: true` only means a
   * quad was found, so check this value before trusting it on camera frames.
   */
  confidence?: number | null;
  /**
   * Classical detector: whether the returned quad passed the geometry checks
   * (convex, large enough, roughly rectangular). `false` means it is a best
   * guess, not a confirmed document. `null` for the ML detector.
   */
  isValid?: boolean | null;
  /** P(document present) from the ML detector (`detector: 'ml'`); null otherwise. */
  score?: number | null;
  /**
   * In a Web Worker (no DOM), `output: 'canvas'` returns an OffscreenCanvas.
   * It is not part of this union so existing type narrowing keeps working.
   */
  output: HTMLCanvasElement | ImageData | string | null;
  corners: CornerPoints | null;
  /**
   * Classical detector: the traced contour the corners were found on, in the
   * coordinates of the downscaled processing image (see
   * `maxProcessingDimension`), not of the input image. `null` for the ML
   * detector and when nothing was detected.
   */
  contour: DetectedContour | null;
  debug: any | null;
  timings: Timing[];
}

/**
 * Structural stand-ins for OffscreenCanvas and VideoFrame. The real types are
 * assignable to them, and unlike the real ones they compile with TypeScript
 * versions whose DOM lib predates OffscreenCanvas (before 4.9) or VideoFrame
 * (5.0 and older).
 */
export interface OffscreenCanvasLike {
  readonly width: number;
  readonly height: number;
  convertToBlob(options?: object): Promise<Blob>;
}

export interface VideoFrameLike {
  readonly displayWidth: number;
  readonly displayHeight: number;
  close(): void;
}

/**
 * Anything scanic can read pixels from. Pass a `<video>` (after
 * `loadedmetadata`) or a canvas directly instead of calling getImageData()
 * first: that saves a full-resolution copy per frame.
 */
export type ScanicImageSource =
  | HTMLImageElement
  | HTMLCanvasElement
  | HTMLVideoElement
  | OffscreenCanvasLike
  | ImageBitmap
  | VideoFrameLike
  | ImageData;

/**
 * Main entry point for document scanning.
 */
export function scanDocument(
  image: ScanicImageSource,
  options?: DetectionOptions
): Promise<ScannerResult>;

/**
 * Extract document with manual corner points.
 */
export function extractDocument(
  image: ScanicImageSource,
  corners: CornerPoints,
  options?: Pick<DetectionOptions, 'output'>
): Promise<ScannerResult>;

/**
 * Unified Scanner class for better state management.
 */
export class Scanner {
  constructor(options?: DetectionOptions);
  initialize(): Promise<void>;
  scan(
    image: ScanicImageSource,
    options?: DetectionOptions
  ): Promise<ScannerResult>;
  extract(
    image: ScanicImageSource,
    corners: CornerPoints,
    options?: DetectionOptions
  ): Promise<ScannerResult>;
}

/**
 * Create a manual corner adjustment editor.
 */
export function createCornerEditor(options: CornerEditorOptions): CornerEditor;

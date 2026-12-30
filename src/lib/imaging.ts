/**
 * Image analysis and preprocessing for offline OCR.
 *
 * Everything here is plain typed-array maths on ImageData so it works in a
 * Chrome offscreen document (no network, no external libraries, no DOM layout
 * dependencies). The goal is to squeeze more accuracy out of Tesseract for the
 * cases where raw screenshots fail: low resolution, blur, low contrast,
 * dark-mode captures and photos of handwriting.
 */

import type { PreprocessOptions, QualityMetrics } from './types';

export interface DecodedImage {
  imageData: ImageData;
  width: number;
  height: number;
}

/**
 * Line band height (px) the engine is asked to work at. Tesseract's LSTM model
 * is trained around x-heights of roughly 20px and up; below that accuracy falls
 * off quickly, so small crops are upscaled toward this band.
 */
const TARGET_TEXT_HEIGHT = 40;
/** Hard cap on the pixel budget so a huge selection cannot lock up the CPU. */
const MAX_PIXELS = 16_000_000;
/** Longest side used for analysis; measuring a downscaled copy is cheap and accurate enough. */
const ANALYSIS_MAX_SIDE = 600;

/** OffscreenCanvas is available in offscreen documents; fall back to <canvas>. */
function makeCanvas(width: number, height: number): { canvas: any; ctx: CanvasRenderingContext2D } {
  if (typeof OffscreenCanvas !== 'undefined') {
    const canvas = new OffscreenCanvas(width, height);
    const ctx = canvas.getContext('2d', { willReadFrequently: true }) as unknown as CanvasRenderingContext2D;
    if (!ctx) throw new Error('Unable to create 2D context');
    return { canvas, ctx };
  }
  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext('2d', { willReadFrequently: true });
  if (!ctx) throw new Error('Unable to create 2D context');
  return { canvas, ctx };
}

async function loadBitmap(dataUrl: string): Promise<ImageBitmap> {
  const res = await fetch(dataUrl);
  const blob = await res.blob();
  return await createImageBitmap(blob);
}

/** Decode a data URL into raw pixels. */
export async function decodeImage(dataUrl: string): Promise<DecodedImage> {
  const bitmap = await loadBitmap(dataUrl);
  const { width, height } = bitmap;
  try {
    if (!width || !height) throw new Error('Captured image has zero size');
    const { ctx } = makeCanvas(width, height);
    ctx.drawImage(bitmap as unknown as CanvasImageSource, 0, 0);
    const imageData = ctx.getImageData(0, 0, width, height);
    return { imageData, width, height };
  } finally {
    bitmap.close();
  }
}

/**
 * Tesseract.js 5.1.1 cannot read ImageData in the browser (it converts the
 * object to an empty buffer), but it does accept an OffscreenCanvas.
 */
export function imageDataToCanvas(image: ImageData): OffscreenCanvas | HTMLCanvasElement {
  const { canvas, ctx } = makeCanvas(image.width, image.height);
  ctx.putImageData(image, 0, 0);
  return canvas;
}

export function cloneImageData(src: ImageData, width = src.width, height = src.height): ImageData {
  if (width === src.width && height === src.height) {
    return new ImageData(new Uint8ClampedArray(src.data), width, height);
  }
  const out = makeCanvas(width, height);
  const tmp = makeCanvas(src.width, src.height);
  tmp.ctx.putImageData(src, 0, 0);
  out.ctx.imageSmoothingEnabled = true;
  out.ctx.imageSmoothingQuality = 'high';
  out.ctx.drawImage(tmp.canvas as CanvasImageSource, 0, 0, src.width, src.height, 0, 0, width, height);
  return out.ctx.getImageData(0, 0, width, height);
}

/** Rec. 601 luma, written back into all three channels (Tesseract wants 3 bytes/px). */
function grayscaleInPlace(data: Uint8ClampedArray): void {
  for (let i = 0; i < data.length; i += 4) {
    const v = (data[i] * 299 + data[i + 1] * 587 + data[i + 2] * 114) / 1000;
    data[i] = v;
    data[i + 1] = v;
    data[i + 2] = v;
  }
}

/** Luminance plane (one byte per pixel) for the analysis passes. */
function lumaPlane(image: ImageData): Uint8Array {
  const out = new Uint8Array(image.width * image.height);
  const d = image.data;
  for (let i = 0, p = 0; i < d.length; i += 4, p += 1) {
    out[p] = (d[i] * 299 + d[i + 1] * 587 + d[i + 2] * 114) / 1000;
  }
  return out;
}

function histogram(plane: Uint8Array): Uint32Array {
  const hist = new Uint32Array(256);
  for (let i = 0; i < plane.length; i += 1) hist[plane[i]] += 1;
  return hist;
}

function percentile(hist: Uint32Array, total: number, fraction: number): number {
  const target = total * fraction;
  let acc = 0;
  for (let v = 0; v < 256; v += 1) {
    acc += hist[v];
    if (acc >= target) return v;
  }
  return 255;
}

/**
 * Background brightness: the median luma of a thin band around the edge of the
 * crop. Selections are drawn around text, so the border is almost always
 * background. Unlike the overall histogram, this is not fooled by large text.
 */
export function estimateBackgroundLuma(plane: Uint8Array, width: number, height: number): number {
  const band = Math.max(2, Math.round(Math.min(width, height) * 0.02));
  const hist = new Uint32Array(256);
  let total = 0;
  for (let y = 0; y < height; y += 1) {
    const edgeRow = y < band || y >= height - band;
    for (let x = 0; x < width; x += 1) {
      if (edgeRow || x < band || x >= width - band) {
        hist[plane[y * width + x]] += 1;
        total += 1;
      }
    }
  }
  if (!total) return 255;
  return percentile(hist, total, 0.5);
}

/**
 * Integral image based box blur.
 * Used for adaptive thresholding and as the blur half of an unsharp mask.
 */
function boxBlur(src: Uint8Array, width: number, height: number, radius: number): Uint8Array {
  const r = Math.max(1, Math.floor(radius));
  const w1 = width + 1;
  const integral = new Float64Array(w1 * (height + 1));

  for (let y = 1; y <= height; y += 1) {
    let rowSum = 0;
    const rowOff = y * w1;
    const srcOff = (y - 1) * width;
    const prevOff = (y - 1) * w1;
    for (let x = 1; x <= width; x += 1) {
      rowSum += src[srcOff + x - 1];
      integral[rowOff + x] = integral[prevOff + x] + rowSum;
    }
  }

  const out = new Uint8Array(width * height);
  for (let y = 0; y < height; y += 1) {
    const y0 = Math.max(0, y - r);
    const y1 = Math.min(height - 1, y + r);
    for (let x = 0; x < width; x += 1) {
      const x0 = Math.max(0, x - r);
      const x1 = Math.min(width - 1, x + r);
      const area = (x1 - x0 + 1) * (y1 - y0 + 1);
      const sum =
        integral[(y1 + 1) * w1 + (x1 + 1)] -
        integral[y0 * w1 + (x1 + 1)] -
        integral[(y1 + 1) * w1 + x0] +
        integral[y0 * w1 + x0];
      out[y * width + x] = sum / area;
    }
  }
  return out;
}

/** 3x3 Laplacian convolution, used for the blur metric. */
function laplacian(src: Uint8Array, width: number, height: number): Int16Array {
  const out = new Int16Array(width * height);
  for (let y = 0; y < height; y += 1) {
    const ym = y > 0 ? y - 1 : y;
    const yp = y < height - 1 ? y + 1 : y;
    for (let x = 0; x < width; x += 1) {
      const xm = x > 0 ? x - 1 : x;
      const xp = x < width - 1 ? x + 1 : x;
      const c = src[y * width + x];
      out[y * width + x] =
        4 * c - src[ym * width + x] - src[yp * width + x] - src[y * width + xm] - src[y * width + xp];
    }
  }
  return out;
}

function varianceOf(values: Int16Array): number {
  if (!values.length) return 0;
  let sum = 0;
  for (let i = 0; i < values.length; i += 1) sum += values[i];
  const mean = sum / values.length;
  let acc = 0;
  for (let i = 0; i < values.length; i += 1) {
    const d = values[i] - mean;
    acc += d * d;
  }
  return acc / values.length;
}

/** Percentile contrast stretch: maps p1..p99 onto the full range. */
function contrastStretch(image: ImageData, plane: Uint8Array): void {
  const hist = histogram(plane);
  const total = plane.length;
  const lo = percentile(hist, total, 0.01);
  const hi = percentile(hist, total, 0.99);
  if (hi - lo < 12 || hi - lo > 250) return; // already full-range or unusable

  const scale = 255 / (hi - lo);
  const lut = new Uint8ClampedArray(256);
  for (let v = 0; v < 256; v += 1) lut[v] = (v - lo) * scale;
  const d = image.data;
  for (let i = 0; i < d.length; i += 4) {
    const v = lut[d[i]];
    d[i] = v;
    d[i + 1] = v;
    d[i + 2] = v;
  }
  for (let p = 0; p < plane.length; p += 1) plane[p] = lut[plane[p]];
}

/** Unsharp mask: out = orig + amount * (orig - blur). */
function unsharpMask(image: ImageData, amount = 0.35, radius = 1): void {
  const { width, height, data } = image;
  const plane = lumaPlane(image);
  const blurred = boxBlur(plane, width, height, radius);
  for (let p = 0, i = 0; p < plane.length; p += 1, i += 4) {
    const v = plane[p] + amount * (plane[p] - blurred[p]);
    const c = v < 0 ? 0 : v > 255 ? 255 : v;
    data[i] = c;
    data[i + 1] = c;
    data[i + 2] = c;
  }
}

/**
 * Bradley-style adaptive threshold.
 * Local mean from a box blur of ~1/8 of the width; pixels meaningfully darker
 * than their neighbourhood become black. This is what rescues photos of paper,
 * pencil notes and shadows that a global threshold would eat.
 */
function adaptiveThreshold(image: ImageData, sensitivity = 0.15, radius: number): void {
  const { width, height, data } = image;
  const plane = lumaPlane(image);
  const mean = boxBlur(plane, width, height, radius);
  for (let p = 0, i = 0; p < plane.length; p += 1, i += 4) {
    // Guard against dividing by a near-zero local mean (solid black regions).
    const m = Math.max(8, mean[p]);
    const v = plane[p] * (1 + sensitivity) < m ? 0 : 255;
    data[i] = v;
    data[i + 1] = v;
    data[i + 2] = v;
  }
}

/**
 * Otsu's method: the threshold that maximises between-class variance of the
 * histogram. Works on the whole crop, so it suits soft, blurred strokes where a
 * local-mean threshold breaks letters into fragments.
 */
function otsuThreshold(plane: Uint8Array): number {
  const hist = histogram(plane);
  const total = plane.length;
  let sumAll = 0;
  for (let v = 0; v < 256; v += 1) sumAll += v * hist[v];
  let wB = 0;
  let sumB = 0;
  let best = -1;
  let thr = 128;
  for (let t = 0; t < 256; t += 1) {
    wB += hist[t];
    if (!wB) continue;
    const wF = total - wB;
    if (!wF) break;
    sumB += t * hist[t];
    const mB = sumB / wB;
    const mF = (sumAll - sumB) / wF;
    const between = wB * wF * (mB - mF) * (mB - mF);
    if (between > best) {
      best = between;
      thr = t;
    }
  }
  return thr;
}

/** Global threshold at the Otsu level; dark ink (text sits dark after inversion) goes black. */
function globalThresholdInPlace(image: ImageData, plane: Uint8Array): void {
  const t = otsuThreshold(plane);
  const d = image.data;
  for (let p = 0, i = 0; p < plane.length; p += 1, i += 4) {
    const v = plane[p] <= t ? 0 : 255;
    d[i] = v;
    d[i + 1] = v;
    d[i + 2] = v;
  }
}

/** Invert light-on-dark captures so the engine sees dark text on white. */
function invertInPlace(image: ImageData): void {
  const d = image.data;
  for (let i = 0; i < d.length; i += 4) {
    d[i] = 255 - d[i];
    d[i + 1] = 255 - d[i + 1];
    d[i + 2] = 255 - d[i + 2];
  }
}

/**
 * Height of a typical text line in the plane, in pixels of that plane.
 *
 * A row is "ink" when it contains enough foreground pixels. Consecutive ink rows
 * form a line band; the median band height is the text line height. This is a
 * real measurement of the crop, unlike a fixed fraction of its height, so a tall
 * crop with one short line reads as small text and gets upscaled.
 */
function medianLineBand(
  plane: Uint8Array,
  width: number,
  height: number,
  background: number,
  darkBackground: boolean,
  contrastGap: number,
): number {
  const threshold = darkBackground ? background + contrastGap : background - contrastGap;
  const minInkPerRow = Math.max(1, Math.round(width * 0.004));
  const bands: number[] = [];
  let run = 0;
  for (let y = 0; y < height; y += 1) {
    let ink = 0;
    const off = y * width;
    for (let x = 0; x < width; x += 1) {
      const v = plane[off + x];
      if (darkBackground ? v > threshold : v < threshold) ink += 1;
    }
    if (ink >= minInkPerRow) {
      run += 1;
    } else if (run > 0) {
      if (run >= 3) bands.push(run);
      run = 0;
    }
  }
  if (run >= 3) bands.push(run);
  if (!bands.length) return 0;
  bands.sort((a, b) => a - b);
  const mid = Math.floor(bands.length / 2);
  return bands.length % 2 ? bands[mid] : (bands[mid - 1] + bands[mid]) / 2;
}

export interface AnalysisResult extends QualityMetrics {
  /** Median stroke width estimate, used to choose the adaptive threshold radius. */
  estimatedStrokeWidth: number;
  /** Background brightness estimate (0-255) from the crop edge. */
  background: number;
}

/**
 * Measure a crop before recognition.
 *
 * Cost is kept low by analysing a downscaled copy (longest side ~600px). Text
 * height is measured on that copy and scaled back to the real crop size.
 */
export function analyseImage(image: ImageData): AnalysisResult {
  const width = image.width;
  const height = image.height;
  const warnings: string[] = [];

  const maxSide = Math.max(width, height);
  const sampleScale = maxSide > ANALYSIS_MAX_SIDE ? ANALYSIS_MAX_SIDE / maxSide : 1;
  const sampleW = Math.max(1, Math.round(width * sampleScale));
  const sampleH = Math.max(1, Math.round(height * sampleScale));
  const sample = sampleScale === 1 ? image : cloneImageData(image, sampleW, sampleH);

  const plane = lumaPlane(sample);
  const hist = histogram(plane);
  const total = plane.length;

  const p05 = percentile(hist, total, 0.05);
  const p50 = percentile(hist, total, 0.5);
  const p95 = percentile(hist, total, 0.95);
  const contrastRange = p95 - p05;

  const sharpnessScore = varianceOf(laplacian(plane, sampleW, sampleH));

  // Polarity comes from the background, not the histogram: a dark-mode UI with
  // little bright text has a high p95 but a dark background, and the old
  // histogram rule missed it.
  const background = estimateBackgroundLuma(plane, sampleW, sampleH);
  const inverted = background < 118;

  // Ink is anything clearly away from the background, on the text side.
  const spread = inverted ? p95 - background : background - p05;
  const contrastGap = Math.max(40, spread * 0.5);
  const sampleBand = medianLineBand(plane, sampleW, sampleH, background, inverted, contrastGap);
  const measuredHeight = sampleScale > 0 ? sampleBand / sampleScale : 0;
  let ink = 0;
  const threshold = inverted ? background + contrastGap : background - contrastGap;
  for (let p = 0; p < plane.length; p += 1) {
    if (inverted ? plane[p] > threshold : plane[p] < threshold) ink += 1;
  }
  const inkRatio = ink / Math.max(1, plane.length);

  const estimatedTextHeight = Math.round(measuredHeight);
  if (estimatedTextHeight === 0) warnings.push('No clear text lines found in the selection');
  const estimatedStrokeWidth = Math.max(1, Math.round(estimatedTextHeight / 8));

  let score = 100;
  if (sharpnessScore < 40) {
    score -= 35;
    warnings.push('Captured area looks blurry');
  } else if (sharpnessScore < 90) {
    score -= 12;
  }
  if (estimatedTextHeight > 0 && estimatedTextHeight < 16) {
    score -= 25;
    warnings.push('Very small text - upscaling applied');
  } else if (estimatedTextHeight > 0 && estimatedTextHeight < 26) {
    score -= 8;
    warnings.push('Small text - upscaling helps');
  }
  if (contrastRange < 90) {
    score -= 15;
    warnings.push('Low contrast - contrast stretch applied');
  }
  if (inkRatio > 0.65 || inkRatio < 0.005) {
    score -= 20;
    warnings.push('Unusual amount of ink in the selection');
  }
  if (inverted) warnings.push('Light text on dark background detected');

  return {
    width,
    height,
    sharpnessScore,
    estimatedTextHeight,
    contrastRange,
    inkRatio,
    inverted,
    captureQuality: Math.max(0, Math.min(100, Math.round(score))),
    warnings,
    estimatedStrokeWidth,
    background,
  };
}

export interface PreparedVariant {
  name: string;
  imageData: ImageData;
}

/** What the engine will do to a crop, used for the pre-capture hint in the overlay. */
export interface EnhancementPlan {
  /** Integer upscale factor that will be applied (1 = none). */
  upscale: number;
  invert: boolean;
  grayscale: boolean;
  contrast: boolean;
  sharpen: boolean;
  binarize: boolean;
  blurry: boolean;
}

/**
 * Predict the main enhancement route `prepareImage` will take for a crop,
 * without actually running it. Mirrors the auto-upscale and pixel-budget rules.
 */
export function planEnhancement(
  analysis: AnalysisResult,
  options: PreprocessOptions,
  width?: number,
  height?: number,
): EnhancementPlan {
  const w = Math.max(1, width ?? analysis.width);
  const h = Math.max(1, height ?? analysis.height);
  let scale = options.auto ? autoScaleFor(analysis, options.upscale) : Math.max(1, options.upscale);
  while (scale > 1 && w * scale * h * scale > MAX_PIXELS) scale -= 1;
  scale = Math.max(1, Math.min(4, scale));
  return {
    upscale: scale,
    invert: Boolean(options.auto && options.invertIfNeeded && analysis.inverted),
    grayscale: Boolean(options.grayscale),
    contrast: Boolean(options.contrastStretch),
    sharpen: Boolean(options.sharpen || (options.auto && analysis.sharpnessScore < 90)),
    binarize: Boolean(options.binarize || options.globalThreshold),
    blurry: analysis.sharpnessScore < 40,
  };
}

/**
 * Integer upscale factor for a crop, from its measured text height.
 * Blur gets one extra step, because interpolation adds pixels that the sharpen
 * pass can then recover edges from.
 */
function autoScaleFor(analysis: AnalysisResult, requested: number): number {
  if (requested > 1) return requested;
  const h = analysis.estimatedTextHeight;
  let scale = h > 0 && h < TARGET_TEXT_HEIGHT ? Math.min(3, Math.round(TARGET_TEXT_HEIGHT / h)) : 1;
  if (analysis.sharpnessScore < 60) scale += 1;
  return Math.max(1, Math.min(4, scale));
}

/**
 * Apply a preprocessing recipe to a decoded crop.
 *
 * Order matters: upscale (with smoothing) -> invert -> grayscale -> contrast ->
 * sharpen -> binarize. Sharpening after upscaling recovers the edges that
 * interpolation softened, which is where the accuracy gain for small text comes from.
 */
export function prepareImage(
  source: ImageData,
  options: PreprocessOptions,
  analysis?: AnalysisResult,
): PreparedVariant {
  const steps: string[] = [];

  let scale = options.auto && analysis ? autoScaleFor(analysis, options.upscale) : Math.max(1, options.upscale);
  while (scale > 1 && source.width * scale * source.height * scale > MAX_PIXELS) scale -= 1;

  const work = scale > 1
    ? cloneImageData(source, source.width * scale, source.height * scale)
    : cloneImageData(source);
  if (scale > 1) steps.push(`${scale}x-upscale`);

  let plane = lumaPlane(work);

  if (options.auto && options.invertIfNeeded) {
    const inverted = analysis
      ? analysis.inverted
      : estimateBackgroundLuma(plane, work.width, work.height) < 118;
    if (inverted) {
      invertInPlace(work);
      plane = lumaPlane(work);
      steps.push('inverted');
    }
  }

  if (options.grayscale) {
    grayscaleInPlace(work.data);
    steps.push('grayscale');
  }

  if (options.contrastStretch) {
    contrastStretch(work, plane);
    steps.push('contrast');
  }

  if (options.sharpen) {
    const amount = options.sharpenAmount ?? (options.binarize ? 0.3 : 0.45);
    unsharpMask(work, amount, Math.max(1, Math.round(scale / 2)));
    steps.push(options.sharpenAmount ? 'deblur' : 'sharpen');
  }

  if (options.globalThreshold) {
    globalThresholdInPlace(work, lumaPlane(work));
    steps.push('otsu');
  } else if (options.binarize) {
    const radius = Math.max(6, Math.round((work.width + work.height) / 2 / 8));
    adaptiveThreshold(work, 0.15, radius);
    steps.push('binarize');
  }

  return { name: steps.length ? steps.join('+') : 'raw', imageData: work };
}

/** Build the ordered list of recipes worth trying for a given capture. */
export function buildVariants(
  source: ImageData,
  options: PreprocessOptions,
  analysis: AnalysisResult,
): PreparedVariant[] {
  const variants: PreparedVariant[] = [];
  const push = (name: string, opts: PreprocessOptions) => {
    try {
      const v = prepareImage(source, opts, analysis);
      variants.push({ name: `${name} [${v.name}]`, imageData: v.imageData });
    } catch {
      /* a failed recipe must never abort the whole recognition */
    }
  };

  const base: PreprocessOptions = { ...options };

  // 0. Heavy blur: strong unsharp, then a global threshold. Tried first because
  // the adaptive variants break soft strokes apart on such captures.
  if (options.auto && analysis.sharpnessScore < 40) {
    push('deblur', {
      ...base,
      auto: true,
      sharpen: true,
      sharpenAmount: 1.2,
      binarize: false,
      globalThreshold: true,
      contrastStretch: true,
    });
  }

  // 1. The auto pipeline: upscale + contrast (+ sharpen when blurry).
  push('auto', {
    ...base,
    sharpen: options.sharpen || (options.auto && analysis.sharpnessScore < 90),
    binarize: false,
  });

  // 2. Adaptive binarisation - strongest for photos of paper and handwriting.
  push('binary', { ...base, sharpen: false, binarize: true, contrastStretch: false });

  // 3. Plain grayscale + contrast - keeps anti-aliased UI text intact.
  push('plain', { ...base, auto: false, upscale: 1, sharpen: false, binarize: false, contrastStretch: true });

  return variants;
}

/**
 * PNG data URL of a bitmap, downscaled for the result window preview.
 * Returns '' when encoding is unavailable, so callers can simply omit it.
 */
export async function imageDataToPng(image: ImageData, maxWidth = 520): Promise<string> {
  const scale = image.width > maxWidth ? maxWidth / image.width : 1;
  const w = Math.max(1, Math.round(image.width * scale));
  const h = Math.max(1, Math.round(image.height * scale));
  const source = makeCanvas(image.width, image.height);
  source.ctx.putImageData(image, 0, 0);
  const out = makeCanvas(w, h);
  out.ctx.imageSmoothingEnabled = true;
  out.ctx.imageSmoothingQuality = 'high';
  out.ctx.drawImage(source.canvas as CanvasImageSource, 0, 0, image.width, image.height, 0, 0, w, h);
  const blob = await canvasToBlob(out.canvas, 'image/png');
  return blob ? await blobToDataUrl(blob) : '';
}

async function canvasToBlob(canvas: any, type: string): Promise<Blob | null> {
  if (typeof canvas.convertToBlob === 'function') {
    return await canvas.convertToBlob({ type });
  }
  return await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, type));
}

async function blobToDataUrl(blob: Blob): Promise<string> {
  return await new Promise<string>((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result));
    reader.onerror = () => reject(new Error('Failed to encode preview'));
    reader.readAsDataURL(blob);
  });
}

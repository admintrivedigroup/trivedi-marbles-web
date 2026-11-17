/**
 * Combines a straightened slab photo with an AI reflection-removed version of it,
 * so that ONLY the reflection pixels come from the AI and every other pixel keeps
 * the original stone and vein colour. Then applies a gentle "studio" brightness
 * lift on lightness alone — the colour channels are never scaled, so hue and
 * vein colour stay true.
 *
 * Why not just use the AI image: generative edit models re-render the whole
 * picture and drift colour/brightness (a dark slab came back noticeably lighter in
 * testing). Customers buy on colour, so the AI is only trusted where the photo
 * itself has no real information — under a glare.
 *
 * Works on plain RGBA buffers (browser ImageData or test fixtures). Lightness is
 * kept on a 0–255 scale so thresholds match the prototype tuned on real stock.
 */

export type RGBAImage = { data: Uint8ClampedArray; width: number; height: number };

// ── Tunables (validated on 5 varied warehouse photos, 2026-11-17) ────────────
/** Local brightness bump (L, 0–255) the original must have over the AI version to count as glare. */
const GLARE_DIFF_START = 7;
const GLARE_DIFF_RANGE = 12;
/** Pixel must also be brighter than its own surroundings — rules out tone drift on dark areas. */
const GLARE_MIN_LOCAL_BUMP = 4;
/** Studio lighting: how far uneven light may be corrected, and max overall exposure lift. */
const FLATTEN_MIN_GAIN = 0.85;
const FLATTEN_MAX_GAIN = 1.2;
const MAX_EXPOSURE_LIFT = 1.18;
const TARGET_HIGHLIGHT_L = 232;
/** Below this share of non-glare pixels nearby, the glare-free local tone estimate is unreliable. */
const MIN_KEEP_FOR_LOCAL_TONE = 0.2;

export function removeReflections(
  original: RGBAImage,
  ai: RGBAImage,
): { image: RGBAImage; reflectionCoverage: number } {
  const { width: w, height: h } = original;
  if (ai.width !== w || ai.height !== h) throw new Error("AI image must be resized to the original first.");
  const n = w * h;

  const [oL, oA, oB] = toLab(original);
  const [aL, aA, aB] = toLab(ai);

  const big = Math.max(w, h) / 25;

  // 1. Glare = a local bright bump that exists in the photo but the AI removed.
  const oLs = gaussianBlur(oL, w, h, 2);
  const aLs = gaussianBlur(aL, w, h, 2);
  const oLow = gaussianBlur(oLs, w, h, big);
  const aLowS = gaussianBlur(aLs, w, h, big);
  let mask: Float32Array = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    const oHP = oLs[i] - oLow[i];
    const d = oHP - (aLs[i] - aLowS[i]);
    mask[i] = oHP > GLARE_MIN_LOCAL_BUMP ? clamp01((d - GLARE_DIFF_START) / GLARE_DIFF_RANGE) : 0;
  }
  mask = dilate(erode(mask, w, h, 1), w, h, 1); // drop single-pixel noise
  mask = dilate(mask, w, h, 4); // cover glare halo
  mask = gaussianBlur(mask, w, h, 4); // feather the seam

  // 2. Fill reflections with AI texture re-anchored to the photo's own local tone/colour,
  //    so a patch never looks lighter/darker or a different shade than its surroundings.
  const aLowL = gaussianBlur(aL, w, h, big);
  const aLowA = gaussianBlur(aA, w, h, big);
  const aLowB = gaussianBlur(aB, w, h, big);
  const oLowA = gaussianBlur(oA, w, h, big);
  const oLowB = gaussianBlur(oB, w, h, big);
  // Under a glare the photo's own local lightness is inflated by the glare itself,
  // so estimate it from the surrounding non-glare pixels only.
  const keep = new Float32Array(n);
  const keptL = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    keep[i] = 1 - clamp01(mask[i]);
    keptL[i] = oL[i] * keep[i];
  }
  const keepBlur = gaussianBlur(keep, w, h, big);
  const keptLBlur = gaussianBlur(keptL, w, h, big);

  const L = new Float32Array(n);
  const A = new Float32Array(n);
  const B = new Float32Array(n);
  let covered = 0;
  for (let i = 0; i < n; i++) {
    const m = clamp01(mask[i]);
    if (m > 0.5) covered++;
    // Where almost everything nearby is glare, keptL/keep is a tiny/tiny ratio and blows up
    // (this produced noisy and flat-grey bands) — fade to the photo's plain local tone there.
    const t = clamp01(keepBlur[i] / MIN_KEEP_FOR_LOCAL_TONE);
    const localL = t * (keptLBlur[i] / Math.max(keepBlur[i], 1e-3)) + (1 - t) * oLow[i];
    const fillL = aL[i] - aLowL[i] + localL;
    const fillA = aA[i] - aLowA[i] + oLowA[i];
    const fillB = aB[i] - aLowB[i] + oLowB[i];
    L[i] = oL[i] * (1 - m) + fillL * m;
    A[i] = oA[i] * (1 - m) + fillA * m;
    B[i] = oB[i] * (1 - m) + fillB * m;
  }

  // 3. Studio lighting — lightness only.
  const illum = gaussianBlur(L, w, h, Math.max(w, h) / 5);
  const med = percentile(L, 0.5);
  for (let i = 0; i < n; i++) {
    const gain = Math.min(FLATTEN_MAX_GAIN, Math.max(FLATTEN_MIN_GAIN, med / Math.max(illum[i], 1)));
    L[i] *= gain;
  }
  const lift = Math.min(MAX_EXPOSURE_LIFT, TARGET_HIGHLIGHT_L / Math.max(percentile(L, 0.98), 1));
  for (let i = 0; i < n; i++) L[i] = Math.min(255, Math.max(0, L[i] * lift));

  return { image: fromLab(L, A, B, w, h), reflectionCoverage: covered / n };
}

// ── Colour space (sRGB D65 ⇄ CIELAB, L scaled to 0–255) ────────────────────

const Xn = 0.95047;
const Zn = 1.08883;

function srgbToLinear(c: number) {
  c /= 255;
  return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
}
function linearToSrgb(c: number) {
  const v = c <= 0.0031308 ? 12.92 * c : 1.055 * c ** (1 / 2.4) - 0.055;
  return Math.round(Math.min(1, Math.max(0, v)) * 255);
}
function f(t: number) {
  return t > 216 / 24389 ? Math.cbrt(t) : (24389 / 27 * t + 16) / 116;
}
function fInv(t: number) {
  const t3 = t * t * t;
  return t3 > 216 / 24389 ? t3 : (116 * t - 16) / (24389 / 27);
}

function toLab(img: RGBAImage): [Float32Array, Float32Array, Float32Array] {
  const n = img.width * img.height;
  const L = new Float32Array(n);
  const A = new Float32Array(n);
  const B = new Float32Array(n);
  const lut = new Float32Array(256);
  for (let i = 0; i < 256; i++) lut[i] = srgbToLinear(i);
  for (let i = 0; i < n; i++) {
    const r = lut[img.data[i * 4]];
    const g = lut[img.data[i * 4 + 1]];
    const b = lut[img.data[i * 4 + 2]];
    const fx = f((0.4124564 * r + 0.3575761 * g + 0.1804375 * b) / Xn);
    const fy = f(0.2126729 * r + 0.7151522 * g + 0.072175 * b);
    const fz = f((0.0193339 * r + 0.119192 * g + 0.9503041 * b) / Zn);
    L[i] = (116 * fy - 16) * 2.55;
    A[i] = 500 * (fx - fy);
    B[i] = 200 * (fy - fz);
  }
  return [L, A, B];
}

function fromLab(L: Float32Array, A: Float32Array, B: Float32Array, w: number, h: number): RGBAImage {
  const n = w * h;
  const data = new Uint8ClampedArray(n * 4);
  for (let i = 0; i < n; i++) {
    const fy = (L[i] / 2.55 + 16) / 116;
    const fx = fy + A[i] / 500;
    const fz = fy - B[i] / 200;
    const x = fInv(fx) * Xn;
    const y = fInv(fy);
    const z = fInv(fz) * Zn;
    data[i * 4] = linearToSrgb(3.2404542 * x - 1.5371385 * y - 0.4985314 * z);
    data[i * 4 + 1] = linearToSrgb(-0.969266 * x + 1.8760108 * y + 0.041556 * z);
    data[i * 4 + 2] = linearToSrgb(0.0556434 * x - 0.2040259 * y + 1.0572252 * z);
    data[i * 4 + 3] = 255;
  }
  return { data, width: w, height: h };
}

// ── Filters ─────────────────────────────────────────────────────────────────

function clamp01(v: number) {
  return v < 0 ? 0 : v > 1 ? 1 : v;
}

/** Gaussian approximated by three box blurs — O(n) regardless of sigma. */
export function gaussianBlur(src: Float32Array, w: number, h: number, sigma: number): Float32Array {
  if (sigma < 0.5) return src.slice();
  const boxes = boxSizesForGauss(sigma, 3);
  const a = src.slice();
  const b = new Float32Array(src.length);
  for (const size of boxes) {
    const r = (size - 1) / 2;
    boxBlurH(a, b, w, h, r);
    boxBlurV(b, a, w, h, r);
  }
  return a;
}

function boxSizesForGauss(sigma: number, n: number): number[] {
  const wIdeal = Math.sqrt((12 * sigma * sigma) / n + 1);
  let wl = Math.floor(wIdeal);
  if (wl % 2 === 0) wl--;
  const wu = wl + 2;
  const mIdeal = (12 * sigma * sigma - n * wl * wl - 4 * n * wl - 3 * n) / (-4 * wl - 4);
  const m = Math.round(mIdeal);
  return Array.from({ length: n }, (_, i) => (i < m ? wl : wu));
}

function boxBlurH(src: Float32Array, dst: Float32Array, w: number, h: number, r: number) {
  const inv = 1 / (2 * r + 1);
  for (let y = 0; y < h; y++) {
    const row = y * w;
    let acc = 0;
    for (let k = -r; k <= r; k++) acc += src[row + Math.min(w - 1, Math.max(0, k))];
    for (let x = 0; x < w; x++) {
      dst[row + x] = acc * inv;
      const add = src[row + Math.min(w - 1, x + r + 1)];
      const sub = src[row + Math.max(0, x - r)];
      acc += add - sub;
    }
  }
}

function boxBlurV(src: Float32Array, dst: Float32Array, w: number, h: number, r: number) {
  const inv = 1 / (2 * r + 1);
  for (let x = 0; x < w; x++) {
    let acc = 0;
    for (let k = -r; k <= r; k++) acc += src[Math.min(h - 1, Math.max(0, k)) * w + x];
    for (let y = 0; y < h; y++) {
      dst[y * w + x] = acc * inv;
      const add = src[Math.min(h - 1, y + r + 1) * w + x];
      const sub = src[Math.max(0, y - r) * w + x];
      acc += add - sub;
    }
  }
}

function morph(src: Float32Array, w: number, h: number, r: number, pick: (a: number, b: number) => number) {
  const tmp = new Float32Array(src.length);
  const out = new Float32Array(src.length);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      let v = src[y * w + x];
      for (let k = Math.max(0, x - r); k <= Math.min(w - 1, x + r); k++) v = pick(v, src[y * w + k]);
      tmp[y * w + x] = v;
    }
  }
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      let v = tmp[y * w + x];
      for (let k = Math.max(0, y - r); k <= Math.min(h - 1, y + r); k++) v = pick(v, tmp[k * w + x]);
      out[y * w + x] = v;
    }
  }
  return out;
}

function dilate(src: Float32Array, w: number, h: number, r: number) {
  return morph(src, w, h, r, Math.max);
}
function erode(src: Float32Array, w: number, h: number, r: number) {
  return morph(src, w, h, r, Math.min);
}

/** Percentile of 0–255 values via a fine histogram (no full sort of millions of pixels). */
function percentile(values: Float32Array, p: number): number {
  const BINS = 2048;
  const hist = new Uint32Array(BINS);
  for (let i = 0; i < values.length; i++) {
    const v = Math.min(255, Math.max(0, values[i]));
    hist[Math.min(BINS - 1, Math.floor((v / 256) * BINS))]++;
  }
  const target = p * values.length;
  let acc = 0;
  for (let i = 0; i < BINS; i++) {
    acc += hist[i];
    if (acc >= target) return ((i + 0.5) / BINS) * 256;
  }
  return 255;
}

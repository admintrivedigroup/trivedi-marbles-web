"use client";

import {
  getSlabReflectionRemoval,
  startSlabReflectionRemoval,
  warmSlabStudioModel,
} from "@/app/inventory/_actions/slab-studio";

import { warpQuad, type Quad } from "./homography";
import { removeReflections, type RGBAImage } from "./reflection-blend";

/** Longest side of the saved slab photo. */
const OUTPUT_MAX_DIM = 2048;
/** The model works at ~1 MP anyway and is billed per megapixel — don't send more. */
const AI_INPUT_MAX_PIXELS = 1_000_000;
const POLL_INTERVAL_MS = 2_000;
/** Generous: a cold model start on Replicate can take a few minutes. */
const AI_TIMEOUT_MS = 4 * 60_000;
const JPEG_QUALITY = 0.92;
/**
 * Real reflections cover a few % of a slab. If the mask claims far more, the AI output
 * doesn't line up with the photo (different detail/framing) and its pixels can't be
 * trusted — fall back to studio lighting only rather than paint AI texture over the stone.
 */
const MAX_TRUSTED_REFLECTION_COVERAGE = 0.2;
/** The model stays warm a few minutes after any request, so don't re-warm more often than this. */
const WARM_THROTTLE_MS = 5 * 60_000;

let lastWarmAt = 0;

/** Boots the AI model in the background (throttled per tab) so the real request doesn't hit a cold start. */
export function warmUpSlabStudio(): void {
  if (Date.now() - lastWarmAt < WARM_THROTTLE_MS) return;
  lastWarmAt = Date.now();
  try {
    const { canvas, ctx } = canvasOf(64, 64);
    ctx.fillStyle = "#d8d4cc";
    ctx.fillRect(0, 0, 64, 64);
    void warmSlabStudioModel(canvas.toDataURL("image/jpeg", 0.6)).catch(() => {});
  } catch {
    // ignore — best effort
  }
}

function canvasOf(w: number, h: number) {
  const c = document.createElement("canvas");
  c.width = w;
  c.height = h;
  const ctx = c.getContext("2d", { willReadFrequently: true });
  if (!ctx) throw new Error("Canvas not supported in this browser.");
  return { canvas: c, ctx };
}

function toImageData(img: RGBAImage): ImageData {
  return new ImageData(new Uint8ClampedArray(img.data), img.width, img.height);
}

export function rgbaToCanvas(img: RGBAImage): HTMLCanvasElement {
  const { canvas, ctx } = canvasOf(img.width, img.height);
  ctx.putImageData(toImageData(img), 0, 0);
  return canvas;
}

/** Perspective-corrects the slab inside `quad` (natural-pixel coords of `img`). */
export function straightenSlab(img: HTMLImageElement, quad: Quad): RGBAImage {
  // Read the photo at a resolution that still gives ≥ OUTPUT_MAX_DIM on the slab, not the full 12 MP.
  const scale = Math.min(1, (OUTPUT_MAX_DIM * 1.5) / Math.max(img.naturalWidth, img.naturalHeight));
  const w = Math.round(img.naturalWidth * scale);
  const h = Math.round(img.naturalHeight * scale);
  const { ctx } = canvasOf(w, h);
  ctx.drawImage(img, 0, 0, w, h);
  const src = ctx.getImageData(0, 0, w, h);
  const scaled = quad.map((p) => ({ x: p.x * scale, y: p.y * scale })) as Quad;
  return warpQuad({ data: src.data, width: w, height: h }, scaled, OUTPUT_MAX_DIM);
}

export function rgbaToJpegFile(img: RGBAImage, fileName: string): Promise<File> {
  return new Promise((resolve, reject) => {
    rgbaToCanvas(img).toBlob(
      (blob) => (blob ? resolve(new File([blob], fileName, { type: "image/jpeg" })) : reject(new Error("Encode failed"))),
      "image/jpeg",
      JPEG_QUALITY,
    );
  });
}

function loadImage(src: string): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.onload = () => resolve(img);
    img.onerror = () => reject(new Error("Could not read the AI image."));
    img.src = src;
  });
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export type StudioProgress = "uploading" | "waiting" | "blending";

/**
 * Sends the straightened slab to the AI for reflection removal, then keeps only the
 * reflection pixels from the AI result and applies colour-safe studio brightness.
 */
export async function enhanceSlab(
  straight: RGBAImage,
  onProgress: (p: StudioProgress) => void,
  signal?: AbortSignal,
): Promise<{ image: RGBAImage; reflectionCoverage: number; reflectionsSkipped: boolean }> {
  onProgress("uploading");
  const s = Math.min(1, Math.sqrt(AI_INPUT_MAX_PIXELS / (straight.width * straight.height)));
  const { canvas: small, ctx: sctx } = canvasOf(Math.round(straight.width * s), Math.round(straight.height * s));
  sctx.imageSmoothingQuality = "high";
  sctx.drawImage(rgbaToCanvas(straight), 0, 0, small.width, small.height);
  const dataUrl = small.toDataURL("image/jpeg", 0.9);

  const started = await startSlabReflectionRemoval(dataUrl);
  if (started.error !== null) throw new Error(started.error);

  onProgress("waiting");
  const t0 = Date.now();
  let aiDataUrl: string | null = null;
  while (!aiDataUrl) {
    if (signal?.aborted) throw new Error("Cancelled");
    if (Date.now() - t0 > AI_TIMEOUT_MS) throw new Error("Trivedi Studio AI is taking too long. Please retry.");
    await sleep(POLL_INTERVAL_MS);
    const res = await getSlabReflectionRemoval(started.predictionId);
    if (res.status === "failed") throw new Error(res.error);
    if (res.status === "succeeded") aiDataUrl = res.imageDataUrl;
  }

  onProgress("blending");
  await sleep(30); // let the UI paint before the CPU-heavy blend
  const aiImg = await loadImage(aiDataUrl);
  const { ctx } = canvasOf(straight.width, straight.height);
  ctx.imageSmoothingQuality = "high";
  ctx.drawImage(aiImg, 0, 0, straight.width, straight.height);
  const ai = ctx.getImageData(0, 0, straight.width, straight.height);
  const result = removeReflections(straight, { data: ai.data, width: ai.width, height: ai.height });
  if (result.reflectionCoverage > MAX_TRUSTED_REFLECTION_COVERAGE) {
    // Feeding the photo as its own "AI" version yields an empty mask: lighting only.
    const lightingOnly = removeReflections(straight, straight);
    return { image: lightingOnly.image, reflectionCoverage: 0, reflectionsSkipped: true };
  }
  return { ...result, reflectionsSkipped: false };
}

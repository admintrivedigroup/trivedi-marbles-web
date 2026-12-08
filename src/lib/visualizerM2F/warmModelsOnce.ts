"use client";

import { warmVisualizerModels } from "./actions/warmVisualizerModels";

const WARM_KEY         = "visualizerM2F:lastWarm";
const WARM_INTERVAL_MS = 4 * 60 * 1000; // models stay booted for a few minutes after a run

// Boots the AI models (Replicate cold-start) in the background. Call this the moment the
// visualizer opens — from the room/slab picker — so the 1–4 min container boot overlaps with
// the user browsing, instead of starting only after they pick a slab (when the real request is
// already waiting on it). Throttled per browser tab via sessionStorage so navigating
// picker → render, or reopening the page, doesn't re-fire it within the warm window.
export function warmModelsOnce(): void {
  try {
    const last = Number(sessionStorage.getItem(WARM_KEY) ?? 0);
    if (Date.now() - last < WARM_INTERVAL_MS) return;
    sessionStorage.setItem(WARM_KEY, String(Date.now()));
  } catch {
    // Storage unavailable — warm anyway; an extra tiny prediction is harmless.
  }
  const canvas = document.createElement("canvas");
  canvas.width = canvas.height = 256;
  const ctx = canvas.getContext("2d");
  if (!ctx) return;
  ctx.fillStyle = "#808080";
  ctx.fillRect(0, 0, 256, 256);
  canvas.toBlob((blob) => {
    if (blob) void warmVisualizerModels(new File([blob], "warm.jpg", { type: "image/jpeg" })).catch(() => {});
  }, "image/jpeg", 0.6);
}

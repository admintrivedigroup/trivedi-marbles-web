"use server";

import { requirePermission } from "@/app/inventory/_lib/action-auth";

// Staff see this feature as "Trivedi Studio AI": user-facing errors never name the
// underlying provider or env vars — those details go to the server log only.

// FLUX.2 klein-4b: cheapest model that removed slab reflections cleanly in testing
// (~$0.001 per input + output megapixel ≈ $0.002 per slab). Its colour drift doesn't
// matter: the client only keeps its pixels where a reflection was (reflection-blend.ts).
const MODEL_PREDICTIONS_URL =
  "https://api.replicate.com/v1/models/black-forest-labs/flux-2-klein-4b/predictions";

const REFLECTION_PROMPT =
  "Remove all light reflections, glare and bright light streaks from this polished marble slab surface. " +
  "Keep the stone's veining, pattern, colours and every detail exactly the same. Even, soft studio lighting. " +
  "Do not add or change anything else.";

// Data URL of a JPEG; the client sends ≤ ~1 MP so this is far under the limit.
const MAX_INPUT_CHARS = 6_000_000;
const PREDICTION_ID = /^[a-z0-9]{10,64}$/;

export type StartSlabStudioResult = { predictionId: string; error: null } | { predictionId: null; error: string };

export type SlabStudioStatus =
  | { status: "processing" }
  | { status: "succeeded"; imageDataUrl: string }
  | { status: "failed"; error: string };

function token() {
  return process.env.REPLICATE_API_TOKEN?.trim() ?? "";
}

/** Starts reflection removal and returns immediately — the model can cold-start for a minute or more. */
export async function startSlabReflectionRemoval(imageDataUrl: string): Promise<StartSlabStudioResult> {
  const auth = await requirePermission("edit_stock");
  if (!auth.ok) return { predictionId: null, error: auth.error };

  if (!token()) {
    console.error("[slab-studio] REPLICATE_API_TOKEN is not set");
    return { predictionId: null, error: "Trivedi Studio AI is not set up yet. Please contact the admin." };
  }
  if (!imageDataUrl.startsWith("data:image/") || imageDataUrl.length > MAX_INPUT_CHARS) {
    return { predictionId: null, error: "This photo couldn't be read. Please crop again." };
  }

  try {
    const res = await fetch(MODEL_PREDICTIONS_URL, {
      method: "POST",
      headers: { Authorization: `Bearer ${token()}`, "Content-Type": "application/json" },
      body: JSON.stringify({
        input: {
          images: [imageDataUrl],
          prompt: REFLECTION_PROMPT,
          aspect_ratio: "match_input_image",
          output_format: "jpg",
          output_quality: 95,
          // Must be explicit: "1" (and the default) actually returns ~0.25 MP on this model,
          // which is too blurry to compare against the photo and caused grey/noisy bands.
          output_megapixels: "2",
          // No fixed seed: a Retry should give the model a genuinely different attempt.
        },
      }),
    });
    if (!res.ok) {
      const body = await res.text().catch(() => "");
      console.error("[slab-studio] create failed", res.status, body.slice(0, 300));
      return { predictionId: null, error: "Trivedi Studio AI is busy right now. Please retry." };
    }
    const json = (await res.json()) as { id?: string };
    if (!json.id) return { predictionId: null, error: "Trivedi Studio AI couldn't start. Please retry." };
    return { predictionId: json.id, error: null };
  } catch (err) {
    console.error("[slab-studio] create threw", err);
    return { predictionId: null, error: "Couldn't reach Trivedi Studio AI. Check your internet and retry." };
  }
}

/**
 * Replicate scales the model to zero when idle, and the next real request then waits
 * for a cold boot (observed up to ~5 min vs <1 s of actual work). Fired when the crop
 * dialog opens so the boot happens while staff are placing corners. Tiny input and
 * the smallest output size keep it at ~$0.00025. Fire-and-forget: never awaited for a result.
 */
export async function warmSlabStudioModel(tinyImageDataUrl: string): Promise<void> {
  const auth = await requirePermission("edit_stock");
  if (!auth.ok || !token()) return;
  if (!tinyImageDataUrl.startsWith("data:image/") || tinyImageDataUrl.length > 20_000) return;
  try {
    await fetch(MODEL_PREDICTIONS_URL, {
      method: "POST",
      headers: { Authorization: `Bearer ${token()}`, "Content-Type": "application/json" },
      body: JSON.stringify({
        input: {
          images: [tinyImageDataUrl],
          prompt: "warm-up",
          aspect_ratio: "1:1",
          output_megapixels: "0.25",
          output_format: "jpg",
        },
      }),
    });
  } catch {
    // Warm-up is best-effort; the real request still works, just slower.
  }
}

export async function getSlabReflectionRemoval(predictionId: string): Promise<SlabStudioStatus> {
  const auth = await requirePermission("edit_stock");
  if (!auth.ok) return { status: "failed", error: auth.error };
  if (!PREDICTION_ID.test(predictionId)) return { status: "failed", error: "Invalid job id." };

  try {
    const res = await fetch(`https://api.replicate.com/v1/predictions/${predictionId}`, {
      headers: { Authorization: `Bearer ${token()}` },
      cache: "no-store",
    });
    if (!res.ok) return { status: "processing" }; // transient; client keeps polling until its own timeout

    const pred = (await res.json()) as { status: string; output?: unknown; error?: string | null };
    if (pred.status === "failed" || pred.status === "canceled") {
      console.error("[slab-studio] prediction failed", predictionId, pred.error);
      return { status: "failed", error: "Trivedi Studio AI couldn't finish this photo. Please retry." };
    }
    if (pred.status !== "succeeded") return { status: "processing" };

    const outputUrl = Array.isArray(pred.output) ? pred.output[0] : pred.output;
    // The URL comes from Replicate's own API response (not from the client), and the host
    // varies by model — klein-4b serves from Cloudflare R2, not replicate.delivery — so
    // only require https rather than pinning a hostname.
    if (typeof outputUrl !== "string" || !outputUrl.startsWith("https://")) {
      console.error("[slab-studio] unexpected output", JSON.stringify(pred.output).slice(0, 200));
      return { status: "failed", error: "Trivedi Studio AI couldn't finish this photo. Please retry." };
    }
    // Proxy the bytes so the browser can read pixels without a cross-origin canvas taint.
    const img = await fetch(outputUrl);
    if (!img.ok) {
      console.error("[slab-studio] output download failed", img.status);
      return { status: "failed", error: "Trivedi Studio AI couldn't finish this photo. Please retry." };
    }
    const b64 = Buffer.from(await img.arrayBuffer()).toString("base64");
    return { status: "succeeded", imageDataUrl: `data:image/jpeg;base64,${b64}` };
  } catch (err) {
    console.error("[slab-studio] poll threw", err);
    return { status: "processing" };
  }
}

import { getCloudinaryConfig } from "./config";

export type CloudinaryUploadResult = {
  publicId: string;
  secureUrl: string;
};

const DEFAULT_FOLDER = "marble-inventory";
/**
 * Photos whose lighting is already set before upload are marked by name, so every slab
 * photo can live in one folder: "studio" = AI removed reflections, "lit" = lighting only.
 * Delivery skips e_improve for both so they aren't processed twice.
 */
export type ProcessedKind = "studio" | "lit";

export async function uploadToCloudinary(
  file: File,
  options: { processed?: ProcessedKind } = {},
): Promise<CloudinaryUploadResult> {
  const { cloudName, uploadPreset } = getCloudinaryConfig();

  const body = new FormData();
  body.append("file", file);
  body.append("upload_preset", uploadPreset);
  body.append("folder", DEFAULT_FOLDER);
  if (options.processed) {
    // Not crypto.randomUUID(): it doesn't exist on plain-http origins (LAN dev).
    const id = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 12)}`;
    body.append("public_id", `${options.processed}-${id}`);
  }

  const endpoint = `https://api.cloudinary.com/v1_1/${cloudName}/image/upload`;
  let res = await fetch(endpoint, { method: "POST", body });

  if (res.status === 400 && options.processed) {
    // The preset may refuse a custom name; fall back to the legacy subfolder, which
    // delivery also recognises as already processed.
    body.delete("public_id");
    body.set("folder", `${DEFAULT_FOLDER}/studio`);
    res = await fetch(endpoint, { method: "POST", body });
  }

  if (!res.ok) {
    const json = (await res.json().catch(() => ({}))) as Record<string, unknown>;
    const msg = (json.error as { message?: string } | undefined)?.message;
    throw new Error(msg ?? `Upload failed (HTTP ${res.status})`);
  }

  const json = (await res.json()) as { secure_url: string; public_id: string };
  return { secureUrl: json.secure_url, publicId: json.public_id };
}

const UPLOAD_SEGMENT = /\/image\/upload\//;

/**
 * Photo enhancement applied at delivery time, so it covers every image already
 * in Cloudinary as well as new uploads — the stored originals are never touched.
 *
 * - "improve": e_improve — auto brightness/contrast/white-balance. Synchronous,
 *   colour-faithful and billed as a normal transformation.
 * - "none": no enhancement (photos already processed before upload).
 *
 * Deliberately NOT used (account is on Cloudinary's Free plan, 25 credits/month):
 * - e_gen_restore / e_enhance cost 100 transformations (0.1 credit) per image;
 *   the existing catalogue alone would blow the monthly limit.
 * - e_enhance also shifts stone colours warm/orange, misrepresenting the slab.
 */
export type ImageEnhancement = "none" | "improve";

const ENHANCEMENT_TRANSFORMS: Record<ImageEnhancement, string> = {
  none: "",
  improve: "e_improve/",
};

function isAlreadyProcessed(url: string) {
  // The "studio/" subfolder is where AI photos were stored before 2026-11-30.
  return /\/marble-inventory\/(studio\/|studio-|lit-)/.test(url);
}

export function withCloudinaryTransforms(
  url: string,
  enhance: ImageEnhancement = "improve",
): string {
  if (isAlreadyProcessed(url)) enhance = "none";
  return url.replace(
    UPLOAD_SEGMENT,
    `/image/upload/${ENHANCEMENT_TRANSFORMS[enhance]}f_webp,q_auto/`,
  );
}

// Use for thumbnails — caps at 300px so we don't serve a 2 MB image for a 56px square.
export function withCloudinaryThumbnail(url: string): string {
  return url.replace(UPLOAD_SEGMENT, "/image/upload/w_300,h_300,c_limit,f_webp,q_auto/");
}

// Slab photo thumbnails: same 300px cap plus the synchronous lighting fix.
export function withSlabThumbnail(url: string): string {
  const improve = isAlreadyProcessed(url) ? "" : "e_improve/";
  return url.replace(UPLOAD_SEGMENT, `/image/upload/${improve}w_300,h_300,c_limit,f_webp,q_auto/`);
}

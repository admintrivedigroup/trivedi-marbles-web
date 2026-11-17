import { getCloudinaryConfig } from "./config";

export type CloudinaryUploadResult = {
  publicId: string;
  secureUrl: string;
};

const DEFAULT_FOLDER = "marble-inventory";
/**
 * AI studio-processed slab photos (reflections removed, lighting already set).
 * Delivery skips e_improve for anything in here so they aren't processed twice.
 */
export const STUDIO_FOLDER = "marble-inventory/studio";

export async function uploadToCloudinary(
  file: File,
  options: { folder?: string } = {},
): Promise<CloudinaryUploadResult> {
  const { cloudName, uploadPreset } = getCloudinaryConfig();

  const body = new FormData();
  body.append("file", file);
  body.append("upload_preset", uploadPreset);
  body.append("folder", options.folder ?? DEFAULT_FOLDER);

  const res = await fetch(
    `https://api.cloudinary.com/v1_1/${cloudName}/image/upload`,
    { method: "POST", body },
  );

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
 * - "none": untouched photo (used for the Original toggle).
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

function isStudioPhoto(url: string) {
  return url.includes(`/${STUDIO_FOLDER}/`);
}

export function withCloudinaryTransforms(
  url: string,
  enhance: ImageEnhancement = "improve",
): string {
  if (isStudioPhoto(url)) enhance = "none";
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
  const improve = isStudioPhoto(url) ? "" : "e_improve/";
  return url.replace(UPLOAD_SEGMENT, `/image/upload/${improve}w_300,h_300,c_limit,f_webp,q_auto/`);
}

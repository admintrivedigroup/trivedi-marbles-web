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
  return /(?:^|\/)marble-inventory\/(studio\/|studio-|lit-)/.test(url);
}

/**
 * Size tiers, picked by how big the image is on screen:
 * - thumb: tiles, rows and small cards (≤ ~150 CSS px, 2× for retina)
 * - card:  main photo on a detail page or a large grid card
 * - full:  fullscreen / lightbox
 */
export type CldTier = "thumb" | "card" | "full";

const TIER_TRANSFORMS: Record<CldTier, string> = {
  thumb: "w_300,h_300,c_limit",
  card: "w_800,c_limit",
  full: "w_1600,c_limit",
};

export type CldOptions = {
  tier?: CldTier;
  /** Default "improve"; photos already processed before upload always get "none". */
  enhance?: ImageEnhancement;
  /** "auto" serves AVIF/WebP per browser. Use "jpg" for react-pdf, which can't decode either. */
  format?: "auto" | "jpg";
};

// Path segments right after /upload/ that are transformations, e.g. "e_improve" or
// "w_300,h_300,c_limit,f_webp,q_auto". Restricted to known parameter keys so a
// folder name like "marble-inventory" is never mistaken for one.
const TRANSFORM_SEGMENT =
  /^(?:(?:a|ar|b|bo|c|co|dpr|e|f|fl|g|h|l|o|q|r|t|u|w|x|y|z)_[^,/]+)(?:,(?:a|ar|b|bo|c|co|dpr|e|f|fl|g|h|l|o|q|r|t|u|w|x|y|z)_[^,/]+)*$/;

const CLOUDINARY_HOST = "res.cloudinary.com";

/**
 * Delivery URL for a Cloudinary image at a given size tier, with automatic format
 * and quality. Takes a full delivery URL or a bare public ID. Idempotent: any
 * transformations already in the URL are replaced, never stacked. Anything that is
 * not a Cloudinary image (blob:, data:, other hosts) is returned unchanged.
 */
export function cldUrl(src: string, options: CldOptions = {}): string {
  const { tier = "card", format = "auto" } = options;
  if (!src) return src;

  let prefix: string;
  let rest: string;
  if (/^[a-z][a-z0-9+.-]*:/i.test(src)) {
    if (!src.includes(CLOUDINARY_HOST)) return src;
    const match = UPLOAD_SEGMENT.exec(src);
    if (!match) return src;
    prefix = src.slice(0, match.index);
    rest = src.slice(match.index + match[0].length);
  } else {
    // Bare public ID. NEXT_PUBLIC_ is the only name inlined in client bundles.
    const cloudName = (
      process.env.NEXT_PUBLIC_CLOUDINARY_CLOUD_NAME || process.env.VITE_CLOUDINARY_CLOUD_NAME
    )?.trim();
    if (!cloudName) return src;
    prefix = `https://${CLOUDINARY_HOST}/${cloudName}`;
    rest = src.replace(/^\/+/, "");
  }

  const segments = rest.split("/");
  while (segments.length > 1 && TRANSFORM_SEGMENT.test(segments[0])) segments.shift();

  const enhance = isAlreadyProcessed(src) ? "none" : (options.enhance ?? "improve");
  const transforms = `${ENHANCEMENT_TRANSFORMS[enhance]}${TIER_TRANSFORMS[tier]},f_${format},q_auto`;
  return `${prefix}/image/upload/${transforms}/${segments.join("/")}`;
}

// Use for thumbnails that need no lighting fix (avatars, visualizer pickers).
export function withCloudinaryThumbnail(url: string): string {
  return cldUrl(url, { tier: "thumb", enhance: "none" });
}

// Slab photo thumbnails: 300px cap plus the synchronous lighting fix.
export function withSlabThumbnail(url: string): string {
  return cldUrl(url, { tier: "thumb" });
}

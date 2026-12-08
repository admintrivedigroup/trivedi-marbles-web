import type { ImgHTMLAttributes } from "react";

import { cldUrl, type CldTier } from "@/lib/cloudinary/upload";

type EnhancedSlabImgProps = Omit<ImgHTMLAttributes<HTMLImageElement>, "src"> & {
  url: string;
  tier?: CldTier;
};

/** Slab photo with Cloudinary's auto lighting fix (e_improve). */
export function EnhancedSlabImg({ url, alt, tier = "card", ...rest }: EnhancedSlabImgProps) {
  // eslint-disable-next-line @next/next/no-img-element
  return <img src={cldUrl(url, { tier })} alt={alt} {...rest} />;
}

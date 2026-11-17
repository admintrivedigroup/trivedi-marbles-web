import type { ImgHTMLAttributes } from "react";

import { withCloudinaryTransforms } from "@/lib/cloudinary/upload";

type EnhancedSlabImgProps = Omit<ImgHTMLAttributes<HTMLImageElement>, "src"> & {
  url: string;
  enhanced?: boolean;
};

/** Slab photo with Cloudinary's auto lighting fix (e_improve), or the untouched original. */
export function EnhancedSlabImg({ url, enhanced = true, alt, ...rest }: EnhancedSlabImgProps) {
  // eslint-disable-next-line @next/next/no-img-element
  return <img src={withCloudinaryTransforms(url, enhanced ? "improve" : "none")} alt={alt} {...rest} />;
}

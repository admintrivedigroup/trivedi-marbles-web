import type { ImgHTMLAttributes } from "react";

import { withCloudinaryTransforms } from "@/lib/cloudinary/upload";

type EnhancedSlabImgProps = Omit<ImgHTMLAttributes<HTMLImageElement>, "src"> & {
  url: string;
};

/** Slab photo with Cloudinary's auto lighting fix (e_improve). */
export function EnhancedSlabImg({ url, alt, ...rest }: EnhancedSlabImgProps) {
  // eslint-disable-next-line @next/next/no-img-element
  return <img src={withCloudinaryTransforms(url)} alt={alt} {...rest} />;
}

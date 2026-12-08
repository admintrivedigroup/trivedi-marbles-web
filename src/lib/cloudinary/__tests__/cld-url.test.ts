import { describe, expect, it } from "vitest";

import { cldUrl, withCloudinaryThumbnail, withSlabThumbnail } from "../upload";

const BASE = "https://res.cloudinary.com/demo/image/upload";
const RAW = `${BASE}/v1795842534/marble-inventory/abc123.jpg`;
const STUDIO = `${BASE}/v1795842534/marble-inventory/studio/xxxx.jpg`;

describe("cldUrl", () => {
  it("adds tier, f_auto and q_auto plus the lighting fix to a raw URL", () => {
    expect(cldUrl(RAW, { tier: "thumb" })).toBe(
      `${BASE}/e_improve/w_300,h_300,c_limit,f_auto,q_auto/v1795842534/marble-inventory/abc123.jpg`,
    );
  });

  it("skips e_improve for already-processed photos", () => {
    expect(cldUrl(STUDIO, { tier: "card" })).toBe(
      `${BASE}/w_800,c_limit,f_auto,q_auto/v1795842534/marble-inventory/studio/xxxx.jpg`,
    );
    expect(cldUrl(`${BASE}/v1/marble-inventory/lit-abc.jpg`)).not.toContain("e_improve");
  });

  it("is idempotent and replaces existing transforms", () => {
    const once = cldUrl(RAW, { tier: "full" });
    expect(cldUrl(once, { tier: "full" })).toBe(once);
    const legacy = `${BASE}/e_improve/w_300,h_300,c_limit,f_webp,q_auto/v1795842534/marble-inventory/abc123.jpg`;
    expect(cldUrl(legacy, { tier: "card" })).toBe(
      `${BASE}/e_improve/w_800,c_limit,f_auto,q_auto/v1795842534/marble-inventory/abc123.jpg`,
    );
  });

  it("keeps URLs without a version segment intact", () => {
    expect(cldUrl(`${BASE}/marble-inventory/abc.jpg`, { tier: "thumb", enhance: "none" })).toBe(
      `${BASE}/w_300,h_300,c_limit,f_auto,q_auto/marble-inventory/abc.jpg`,
    );
  });

  it("supports jpg output for PDFs", () => {
    expect(cldUrl(STUDIO, { tier: "thumb", format: "jpg" })).toContain("f_jpg,q_auto/");
  });

  it("leaves non-Cloudinary sources unchanged", () => {
    for (const src of ["blob:http://localhost/123", "data:image/png;base64,AA", "https://images.unsplash.com/x.jpg", ""]) {
      expect(cldUrl(src)).toBe(src);
    }
  });

  it("builds a URL from a bare public ID", () => {
    process.env.NEXT_PUBLIC_CLOUDINARY_CLOUD_NAME = "demo";
    expect(cldUrl("marble-inventory/studio-abc", { tier: "thumb" })).toBe(
      `${BASE}/w_300,h_300,c_limit,f_auto,q_auto/marble-inventory/studio-abc`,
    );
  });

  it("keeps the legacy wrappers' behaviour", () => {
    expect(withCloudinaryThumbnail(RAW)).not.toContain("e_improve");
    expect(withSlabThumbnail(RAW)).toContain("e_improve/w_300,h_300,c_limit,f_auto,q_auto/");
  });
});

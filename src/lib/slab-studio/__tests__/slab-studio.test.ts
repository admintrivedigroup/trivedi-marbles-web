import { describe, expect, it } from "vitest";

import { applyHomography, computeHomography, warpQuad, type Quad } from "../homography";
import { removeReflections, type RGBAImage } from "../reflection-blend";

describe("homography", () => {
  it("maps each source corner onto its target corner", () => {
    const from: Quad = [
      { x: 30, y: 20 },
      { x: 410, y: 45 },
      { x: 395, y: 300 },
      { x: 15, y: 280 },
    ];
    const to: Quad = [
      { x: 0, y: 0 },
      { x: 399, y: 0 },
      { x: 399, y: 249 },
      { x: 0, y: 249 },
    ];
    const H = computeHomography(from, to);
    from.forEach((p, i) => {
      const q = applyHomography(H, p);
      expect(q.x).toBeCloseTo(to[i].x, 6);
      expect(q.y).toBeCloseTo(to[i].y, 6);
    });
  });

  it("rejects a degenerate (collinear) quad", () => {
    const line: Quad = [
      { x: 0, y: 0 },
      { x: 1, y: 1 },
      { x: 2, y: 2 },
      { x: 3, y: 3 },
    ];
    expect(() => computeHomography(line, line)).toThrow();
  });

  it("straightens a tilted slab so its inside fills the output", () => {
    // 200×150 grey background with a red quadrilateral "slab".
    const w = 200;
    const h = 150;
    const quad: Quad = [
      { x: 40, y: 20 },
      { x: 170, y: 30 },
      { x: 160, y: 130 },
      { x: 30, y: 120 },
    ];
    const data = new Uint8ClampedArray(w * h * 4);
    const inside = (x: number, y: number) => {
      // point-in-convex-polygon via cross products
      let sign = 0;
      for (let i = 0; i < 4; i++) {
        const a = quad[i];
        const b = quad[(i + 1) % 4];
        const c = (b.x - a.x) * (y - a.y) - (b.y - a.y) * (x - a.x);
        if (c !== 0) {
          if (sign === 0) sign = Math.sign(c);
          else if (Math.sign(c) !== sign) return false;
        }
      }
      return true;
    };
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        const i = (y * w + x) * 4;
        const red = inside(x, y);
        data[i] = red ? 220 : 90;
        data[i + 1] = red ? 30 : 90;
        data[i + 2] = red ? 30 : 90;
        data[i + 3] = 255;
      }
    }
    const out = warpQuad({ data, width: w, height: h }, quad, 400);
    let red = 0;
    for (let i = 0; i < out.width * out.height; i++) if (out.data[i * 4] > 150 && out.data[i * 4 + 1] < 80) red++;
    expect(red / (out.width * out.height)).toBeGreaterThan(0.97);
  });
});

// ── reflection blend ────────────────────────────────────────────────────────

const W = 240;
const H = 160;

/** Brown/green "marble" with veins, so there is real texture and colour. */
function marble(): RGBAImage {
  const data = new Uint8ClampedArray(W * H * 4);
  for (let y = 0; y < H; y++) {
    for (let x = 0; x < W; x++) {
      const vein = Math.sin(x * 0.11 + y * 0.07) * Math.sin(y * 0.05) > 0.55;
      const i = (y * W + x) * 4;
      data[i] = vein ? 90 : 170;
      data[i + 1] = vein ? 60 : 150;
      data[i + 2] = vein ? 45 : 120;
      data[i + 3] = 255;
    }
  }
  return { data, width: W, height: H };
}

const inGlare = (x: number, y: number) => x >= 100 && x < 112 && y >= 20 && y < 140;

function withGlare(img: RGBAImage): RGBAImage {
  const data = new Uint8ClampedArray(img.data);
  for (let y = 0; y < H; y++) {
    for (let x = 0; x < W; x++) {
      if (!inGlare(x, y)) continue;
      const i = (y * W + x) * 4;
      for (let c = 0; c < 3; c++) data[i + c] = 248; // white light streak
    }
  }
  return { data, width: W, height: H };
}

/** Simulates a generative model: glare gone, but whole image drifted cooler and brighter. */
function driftedAi(clean: RGBAImage): RGBAImage {
  const data = new Uint8ClampedArray(clean.data);
  for (let i = 0; i < W * H; i++) {
    data[i * 4] = clean.data[i * 4] * 1.05 + 4;
    data[i * 4 + 1] = clean.data[i * 4 + 1] * 1.1 + 10;
    data[i * 4 + 2] = clean.data[i * 4 + 2] * 1.25 + 20;
  }
  return { data, width: W, height: H };
}

/** Hue angle (degrees) of an RGB pixel — the "which colour" that must not change. */
function hue(img: RGBAImage, x: number, y: number) {
  const i = (y * W + x) * 4;
  const r = img.data[i] / 255;
  const g = img.data[i + 1] / 255;
  const b = img.data[i + 2] / 255;
  const max = Math.max(r, g, b);
  const min = Math.min(r, g, b);
  const d = max - min;
  if (d === 0) return 0;
  let hh = max === r ? ((g - b) / d) % 6 : max === g ? (b - r) / d + 2 : (r - g) / d + 4;
  hh *= 60;
  return hh < 0 ? hh + 360 : hh;
}

describe("removeReflections", () => {
  const clean = marble();
  const photo = withGlare(clean);
  const { image, reflectionCoverage } = removeReflections(photo, driftedAi(clean));

  it("removes the glare streak", () => {
    let sum = 0;
    let n = 0;
    for (let y = 30; y < 130; y++) {
      for (let x = 102; x < 110; x++) {
        sum += image.data[(y * W + x) * 4 + 1];
        n++;
      }
    }
    // Glare was 248; marble there is ≤150 (+ a modest studio lift).
    expect(sum / n).toBeLessThan(200);
  });

  it("only touches a small area around the glare", () => {
    expect(reflectionCoverage).toBeGreaterThan(0.02);
    expect(reflectionCoverage).toBeLessThan(0.15);
  });

  it("keeps stone and vein hue unchanged outside the glare, despite the AI's colour drift", () => {
    let worst = 0;
    for (let y = 5; y < H - 5; y += 3) {
      for (let x = 5; x < W - 5; x += 3) {
        if (x > 85 && x < 127) continue; // glare + feathered halo
        const dh = Math.abs(hue(image, x, y) - hue(clean, x, y));
        worst = Math.max(worst, Math.min(dh, 360 - dh));
      }
    }
    expect(worst).toBeLessThan(4);
  });
});

/** Simulates the model returning a low-res image that was upscaled (blurry, no fine detail). */
function blurryLowRes(clean: RGBAImage, factor: number): RGBAImage {
  const data = new Uint8ClampedArray(clean.data.length);
  for (let y = 0; y < H; y++) {
    for (let x = 0; x < W; x++) {
      const bx = Math.floor(x / factor) * factor;
      const by = Math.floor(y / factor) * factor;
      for (let c = 0; c < 3; c++) {
        let sum = 0;
        let n = 0;
        for (let yy = by; yy < Math.min(H, by + factor); yy++) {
          for (let xx = bx; xx < Math.min(W, bx + factor); xx++) {
            sum += clean.data[(yy * W + xx) * 4 + c];
            n++;
          }
        }
        data[(y * W + x) * 4 + c] = sum / n;
      }
      data[(y * W + x) * 4 + 3] = 255;
    }
  }
  return { data, width: W, height: H };
}

/** Marble plus per-pixel grain, like real stone photos — the detail a blurry AI image lacks. */
function grainyMarble(): RGBAImage {
  const img = marble();
  let seed = 12345;
  const rand = () => ((seed = (seed * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff);
  for (let i = 0; i < W * H; i++) {
    const g = (rand() - 0.5) * 70;
    for (let c = 0; c < 3; c++) img.data[i * 4 + c] = img.data[i * 4 + c] + g;
  }
  return img;
}

describe("removeReflections with a blurry low-res AI image (regression: grey/noisy bands)", () => {
  const clean = grainyMarble();
  const lightingOnly = removeReflections(clean, clean).image;
  // Note: synthetic data doesn't reproduce the full real-photo failure (that needed the
  // model's tone drift too — verified on the real photo, 2026-11-17); this guards the
  // general "no bands" property.
  const { image } = removeReflections(clean, blurryLowRes(clean, 6));

  it("never produces darkened or flat-grey bands across rows", () => {
    for (let y = 0; y < H; y += 4) {
      let a = 0;
      let b = 0;
      for (let x = 0; x < W; x++) {
        const i = (y * W + x) * 4 + 1;
        a += image.data[i];
        b += lightingOnly.data[i];
      }
      expect(Math.abs(a - b) / W).toBeLessThan(12);
    }
  });
});

export type Point = { x: number; y: number };

/** Slab corners in order: top-left, top-right, bottom-right, bottom-left. */
export type Quad = [Point, Point, Point, Point];

/**
 * Solves the 3×3 homography H (h33 = 1) that maps each `from[i]` onto `to[i]`.
 * Returned row-major as 9 numbers.
 */
export function computeHomography(from: Quad, to: Quad): number[] {
  // 8 unknowns, 2 equations per correspondence.
  const A: number[][] = [];
  const b: number[] = [];
  for (let i = 0; i < 4; i++) {
    const { x, y } = from[i];
    const { x: u, y: v } = to[i];
    A.push([x, y, 1, 0, 0, 0, -u * x, -u * y]);
    b.push(u);
    A.push([0, 0, 0, x, y, 1, -v * x, -v * y]);
    b.push(v);
  }
  const h = solveLinear(A, b);
  return [...h, 1];
}

/** Gaussian elimination with partial pivoting. Throws on a degenerate (collinear) quad. */
function solveLinear(A: number[][], b: number[]): number[] {
  const n = b.length;
  const M = A.map((row, i) => [...row, b[i]]);
  for (let col = 0; col < n; col++) {
    let pivot = col;
    for (let r = col + 1; r < n; r++) {
      if (Math.abs(M[r][col]) > Math.abs(M[pivot][col])) pivot = r;
    }
    if (Math.abs(M[pivot][col]) < 1e-10) throw new Error("Corners are too close together or in a line.");
    [M[col], M[pivot]] = [M[pivot], M[col]];
    for (let r = 0; r < n; r++) {
      if (r === col) continue;
      const f = M[r][col] / M[col][col];
      for (let c = col; c <= n; c++) M[r][c] -= f * M[col][c];
    }
  }
  return M.map((row, i) => row[n] / row[i]);
}

export function applyHomography(H: number[], p: Point): Point {
  const w = H[6] * p.x + H[7] * p.y + H[8];
  return { x: (H[0] * p.x + H[1] * p.y + H[2]) / w, y: (H[3] * p.x + H[4] * p.y + H[5]) / w };
}

function dist(a: Point, b: Point) {
  return Math.hypot(a.x - b.x, a.y - b.y);
}

/** Output size for a straightened slab: the longer of each pair of opposite edges, capped at `maxDim`. */
export function straightenedSize(quad: Quad, maxDim: number): { width: number; height: number } {
  const [tl, tr, br, bl] = quad;
  let width = Math.max(dist(tl, tr), dist(bl, br));
  let height = Math.max(dist(tl, bl), dist(tr, br));
  const scale = Math.min(1, maxDim / Math.max(width, height));
  width = Math.max(1, Math.round(width * scale));
  height = Math.max(1, Math.round(height * scale));
  return { width, height };
}

/**
 * Perspective-corrects the region inside `quad` (pixel coords of `source`) into a
 * flat rectangle. Pure function over RGBA buffers so it runs in the browser and in tests.
 */
export function warpQuad(
  source: { data: Uint8ClampedArray; width: number; height: number },
  quad: Quad,
  maxDim = 2048,
): { data: Uint8ClampedArray; width: number; height: number } {
  const { width: W, height: H } = straightenedSize(quad, maxDim);
  const rect: Quad = [
    { x: 0, y: 0 },
    { x: W - 1, y: 0 },
    { x: W - 1, y: H - 1 },
    { x: 0, y: H - 1 },
  ];
  // Inverse mapping: for each output pixel find where it comes from in the photo.
  const Hinv = computeHomography(rect, quad);
  const out = new Uint8ClampedArray(W * H * 4);
  const { data: src, width: sw, height: sh } = source;

  for (let y = 0; y < H; y++) {
    for (let x = 0; x < W; x++) {
      const w = Hinv[6] * x + Hinv[7] * y + Hinv[8];
      let sx = (Hinv[0] * x + Hinv[1] * y + Hinv[2]) / w;
      let sy = (Hinv[3] * x + Hinv[4] * y + Hinv[5]) / w;
      sx = Math.min(sw - 1, Math.max(0, sx));
      sy = Math.min(sh - 1, Math.max(0, sy));
      const x0 = Math.floor(sx);
      const y0 = Math.floor(sy);
      const x1 = Math.min(sw - 1, x0 + 1);
      const y1 = Math.min(sh - 1, y0 + 1);
      const fx = sx - x0;
      const fy = sy - y0;
      const i00 = (y0 * sw + x0) * 4;
      const i10 = (y0 * sw + x1) * 4;
      const i01 = (y1 * sw + x0) * 4;
      const i11 = (y1 * sw + x1) * 4;
      const o = (y * W + x) * 4;
      for (let c = 0; c < 3; c++) {
        const top = src[i00 + c] * (1 - fx) + src[i10 + c] * fx;
        const bot = src[i01 + c] * (1 - fx) + src[i11 + c] * fx;
        out[o + c] = top * (1 - fy) + bot * fy;
      }
      out[o + 3] = 255;
    }
  }
  return { data: out, width: W, height: H };
}

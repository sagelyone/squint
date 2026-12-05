// @ts-check

/** @typedef {import('./image.js').Img} Img */

/** Blurs are computed on a coarser grid that leaves them at least this many pixels wide there. */
const COARSE = 3;
/** Images up to this many pixels, which include every export, are blurred exactly. */
const EXACT = 256 * 256;

/**
 * Widths of `n` successive box blurs that approximate a Gaussian of the given sigma.
 * @param {number} sigma
 * @param {number} [n]
 */
export function boxWidths(sigma, n = 3) {
  const ideal = Math.sqrt((12 * sigma * sigma) / n + 1);
  let lo = Math.floor(ideal);
  if (lo % 2 === 0) lo--;
  const hi = lo + 2;
  const m = Math.round((12 * sigma * sigma - n * lo * lo - 4 * n * lo - 3 * n) / (-4 * lo - 4));
  return Array.from({ length: n }, (_, i) => (i < m ? lo : hi));
}

/**
 * Box blur of radius r along each row of `src` into `dst`, clamping at the edges.
 * @param {Float32Array} src
 * @param {Float32Array} dst
 * @param {number} w
 * @param {number} h
 * @param {number} r
 */
function blurRows(src, dst, w, h, r) {
  const norm = 1 / (2 * r + 1);
  for (let base = 0; base < w * h; base += w) {
    const last = base + w - 1;
    let acc = 0;
    for (let i = -r; i <= r; i++) acc += src[base + Math.min(w - 1, Math.max(0, i))];
    for (let i = 0; i < w; i++) {
      dst[base + i] = acc * norm;
      acc += src[Math.min(last, base + i + r + 1)] - src[Math.max(base, base + i - r)];
    }
  }
}

/**
 * Box blur of radius r down each column of `src` into `dst`, clamping at the edges. It runs along
 * the rows, keeping a sum per column, so memory is read in order.
 * @param {Float32Array} src
 * @param {Float32Array} dst
 * @param {number} w
 * @param {number} h
 * @param {number} r
 * @param {Float64Array} acc scratch space, w long
 */
function blurColumns(src, dst, w, h, r, acc) {
  const norm = 1 / (2 * r + 1);
  acc.fill(0);
  for (let i = -r; i <= r; i++) {
    const row = Math.min(h - 1, Math.max(0, i)) * w;
    for (let x = 0; x < w; x++) acc[x] += src[row + x];
  }
  for (let y = 0; y < h; y++) {
    const out = y * w, add = Math.min(h - 1, y + r + 1) * w, sub = Math.max(0, y - r) * w;
    for (let x = 0; x < w; x++) {
      dst[out + x] = acc[x] * norm;
      acc[x] += src[add + x] - src[sub + x];
    }
  }
}

/**
 * Box blurs of the given radii, one after another, in place.
 * @param {Float32Array} plane
 * @param {number} w
 * @param {number} h
 * @param {number[]} radii
 */
function blur(plane, w, h, radii) {
  const tmp = new Float32Array(plane.length), acc = new Float64Array(w);
  for (const r of radii) {
    blurRows(plane, tmp, w, h, r);
    blurColumns(tmp, plane, w, h, r, acc);
  }
  return plane;
}

/**
 * Bilinear interpolation of a cw × ch plane, each of whose pixels covers f × f pixels of a w × h
 * one, back up to w × h.
 * @param {Float32Array} plane
 * @param {number} cw
 * @param {number} ch
 * @param {number} w
 * @param {number} h
 * @param {number} f
 */
function upsample(plane, cw, ch, w, h, f) {
  const out = new Float32Array(w * h);
  // Each column's two coarse neighbours and its weight between them; rows are worked out alike.
  const x0 = new Int32Array(w), x1 = new Int32Array(w), fx = new Float32Array(w);
  /** @param {number} i @param {number} len */
  const coarse = (i, len) => Math.min(len - 1, Math.max(0, (i + 0.5) / f - 0.5));
  for (let x = 0; x < w; x++) {
    const u = coarse(x, cw);
    x0[x] = Math.floor(u);
    x1[x] = Math.min(cw - 1, x0[x] + 1);
    fx[x] = u - x0[x];
  }
  for (let y = 0; y < h; y++) {
    const v = coarse(y, ch), y0 = Math.floor(v), fy = v - y0;
    const top = y0 * cw, bottom = Math.min(ch - 1, y0 + 1) * cw;
    for (let x = 0; x < w; x++) {
      const t = plane[top + x0[x]] + (plane[top + x1[x]] - plane[top + x0[x]]) * fx[x];
      const b = plane[bottom + x0[x]] + (plane[bottom + x1[x]] - plane[bottom + x0[x]]) * fx[x];
      out[y * w + x] = t + (b - t) * fy;
    }
  }
  return out;
}

/**
 * Box blur of radius r, in place, clamping at the edges.
 * @param {Float32Array} plane
 * @param {number} w
 * @param {number} h
 * @param {number} r
 */
export const boxBlur = (plane, w, h, r) => blur(plane, w, h, [r]);

/**
 * Unsharp mask on sRGB values: out = c + amount × (c − blurred c). The blur is weighted by
 * alpha, so transparent pixels don't bleed their colour into the subject. Alpha is unchanged.
 * @param {Img} img
 * @param {number} radius Gaussian sigma in pixels
 * @param {number} amount
 * @returns {Img}
 */
export function unsharp(img, radius, amount) {
  if (amount <= 0) return img;
  const { width: w, height: h, data } = img;
  const n = w * h;
  // On a large image, a wide blur is smooth enough to compute on a grid f times coarser and
  // interpolate back. The coarse pixels' box and the interpolation blur too, by about f / 2
  // together, so the blur there is that much narrower.
  const f = n > EXACT ? Math.max(1, Math.floor(radius / COARSE)) : 1;
  const cw = Math.ceil(w / f), ch = Math.ceil(h / f);
  let planes = [0, 1, 2, 3].map(() => new Float32Array(cw * ch));
  const [r, g, b, alpha] = planes, count = new Float32Array(cw * ch);
  const column = Int32Array.from({ length: w }, (_, x) => Math.floor(x / f));
  for (let y = 0; y < h; y++) {
    const row = Math.floor(y / f) * cw;
    for (let x = 0; x < w; x++) {
      const p = (y * w + x) * 4, j = row + column[x], a = data[p + 3] / 255;
      r[j] += data[p] * a;
      g[j] += data[p + 1] * a;
      b[j] += data[p + 2] * a;
      alpha[j] += a;
      count[j]++;
    }
  }
  const sigma = f > 1 ? Math.sqrt((radius / f) ** 2 - 0.25) : radius;
  const radii = boxWidths(sigma).map((width) => (width - 1) / 2).filter((r) => r >= 1);
  for (const plane of planes) {
    if (f > 1) for (let j = 0; j < plane.length; j++) plane[j] /= count[j];
    blur(plane, cw, ch, radii);
  }
  if (f > 1) planes = planes.map((plane) => upsample(plane, cw, ch, w, h, f));

  const out = data.slice();
  for (let i = 0; i < n; i++) {
    const a = planes[3][i];
    if (data[i * 4 + 3] === 0 || a <= 0) continue;
    for (let c = 0; c < 3; c++) {
      const v = data[i * 4 + c];
      out[i * 4 + c] = v + amount * (v - planes[c][i] / a);
    }
  }
  return { width: w, height: h, data: out };
}

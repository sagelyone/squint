// @ts-check

/** @typedef {import('./image.js').Img} Img */

/** 8-bit sRGB to linear light, 0–1. */
export const toLinear = new Float32Array(256);
for (let i = 0; i < 256; i++) {
  const c = i / 255;
  toLinear[i] = c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
}

/**
 * Linear light, 0–1, to unrounded 8-bit sRGB.
 * @param {number} v
 */
export function toSrgb(v) {
  if (v <= 0) return 0;
  if (v >= 1) return 255;
  return 255 * (v <= 0.0031308 ? 12.92 * v : 1.055 * v ** (1 / 2.4) - 0.055);
}

/**
 * OKLab coordinates of an 8-bit sRGB colour, written into `out`.
 * @param {number} r
 * @param {number} g
 * @param {number} b
 * @param {number[]} [out]
 */
export function oklab(r, g, b, out = [0, 0, 0]) {
  const lr = toLinear[r], lg = toLinear[g], lb = toLinear[b];
  const l = Math.cbrt(0.4122214708 * lr + 0.5363325363 * lg + 0.0514459929 * lb);
  const m = Math.cbrt(0.2119034982 * lr + 0.6806995451 * lg + 0.1073969566 * lb);
  const s = Math.cbrt(0.0883024619 * lr + 0.2817188376 * lg + 0.6299787005 * lb);
  out[0] = 0.2104542553 * l + 0.793617785 * m - 0.0040720468 * s;
  out[1] = 1.9779984951 * l - 2.428592205 * m + 0.4505937099 * s;
  out[2] = 0.0259040371 * l + 0.7827717662 * m - 0.808675766 * s;
  return out;
}

/**
 * OKLab ΔE×100 from `ref` of every pixel, or of those at `indices`, rounded and capped at 255.
 * Alpha is ignored.
 * @param {Img} img
 * @param {[number, number, number]} ref sRGB
 * @param {ArrayLike<number>} [indices]
 */
export function deltaMap(img, ref, indices) {
  const [L0, a0, b0] = oklab(...ref);
  const n = indices ? indices.length : img.width * img.height, d = img.data, out = new Uint8Array(n), lab = [0, 0, 0];
  for (let k = 0; k < n; k++) {
    const p = (indices ? indices[k] : k) * 4;
    oklab(d[p], d[p + 1], d[p + 2], lab);
    const dL = lab[0] - L0, da = lab[1] - a0, db = lab[2] - b0;
    out[k] = Math.min(255, Math.round(100 * Math.sqrt(dL * dL + da * da + db * db)));
  }
  return out;
}

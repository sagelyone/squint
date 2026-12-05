// @ts-check
import { oklab, toSrgb } from './color.js';

/** @typedef {import('./image.js').Img} Img */
/** Levels on OKLab lightness, with black and white on a 0–255 scale. @typedef {{ black: number, white: number, gamma: number }} Levels */

const STEPS = 1024;

/**
 * Lightness curve sampled at STEPS + 1 points: L' = ((L − black) / (white − black)) ^ (1 / gamma),
 * clamped.
 * @param {Levels} levels
 */
export function toneCurve({ black, white, gamma }) {
  const curve = new Float32Array(STEPS + 1);
  for (let i = 0; i <= STEPS; i++) {
    const x = Math.min(1, Math.max(0, ((i / STEPS) * 255 - black) / (white - black)));
    curve[i] = x ** (1 / gamma);
  }
  return curve;
}

/**
 * Linear RGB of an OKLab colour.
 * @param {number} L
 * @param {number} a
 * @param {number} b
 * @param {number[]} out
 */
function linearRgb(L, a, b, out) {
  const l = (L + 0.3963377774 * a + 0.2158037573 * b) ** 3;
  const m = (L - 0.1055613458 * a - 0.0638541728 * b) ** 3;
  const s = (L - 0.0894841775 * a - 1.291485548 * b) ** 3;
  out[0] = 4.0767416621 * l - 3.3077115913 * m + 0.2309699292 * s;
  out[1] = -1.2684380046 * l + 2.6097574011 * m - 0.3413193965 * s;
  out[2] = -0.0041960863 * l - 0.7034186147 * m + 1.707614701 * s;
  return out;
}

/** @param {number[]} c */
const inGamut = (c) => c[0] >= -1e-4 && c[0] <= 1.0001 && c[1] >= -1e-4 && c[1] <= 1.0001 && c[2] >= -1e-4 && c[2] <= 1.0001;

/**
 * Applies a lightness curve, keeping hue and chroma. Curving R, G and B alike instead would
 * wash colours out when lifting shadows. Colours pushed out of gamut lose chroma, not hue.
 * @param {Img} img
 * @param {Float32Array} curve from toneCurve
 * @returns {Img}
 */
export function applyTone(img, curve) {
  const src = img.data, data = src.slice();
  const lab = [0, 0, 0], rgb = [0, 0, 0];
  /** @type {Map<number, number>} */
  const cache = new Map();
  for (let p = 0; p < data.length; p += 4) {
    if (src[p + 3] === 0) continue;
    const key = (src[p] << 16) | (src[p + 1] << 8) | src[p + 2];
    let packed = cache.get(key);
    if (packed === undefined) {
      oklab(src[p], src[p + 1], src[p + 2], lab);
      const t = Math.min(1, Math.max(0, lab[0])) * STEPS, i = Math.floor(t);
      const L = i >= STEPS ? curve[STEPS] : curve[i] + (curve[i + 1] - curve[i]) * (t - i);
      let k = 1;
      if (!inGamut(linearRgb(L, lab[1], lab[2], rgb))) {
        let lo = 0, hi = 1;
        for (let n = 0; n < 8; n++) {
          k = (lo + hi) / 2;
          if (inGamut(linearRgb(L, lab[1] * k, lab[2] * k, rgb))) lo = k;
          else hi = k;
        }
        k = lo;
        linearRgb(L, lab[1] * k, lab[2] * k, rgb);
      }
      packed = (Math.round(toSrgb(rgb[0])) << 16) | (Math.round(toSrgb(rgb[1])) << 8) | Math.round(toSrgb(rgb[2]));
      // Bounded, so photos with a colour per pixel don't grow it without limit.
      if (cache.size > 65536) cache.clear();
      cache.set(key, packed);
    }
    data[p] = packed >> 16;
    data[p + 1] = (packed >> 8) & 255;
    data[p + 2] = packed & 255;
  }
  return { width: img.width, height: img.height, data };
}


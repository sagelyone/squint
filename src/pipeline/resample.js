// @ts-check
import { toLinear, toSrgb } from './color.js';
import { createImage } from './image.js';

/** @typedef {import('./image.js').Img} Img */

/**
 * Box-filter coverage of input pixels for each output pixel along one axis.
 * @param {number} inN
 * @param {number} outN
 */
function axisWeights(inN, outN) {
  const scale = inN / outN;
  const start = new Uint32Array(outN + 1);
  /** @type {number[]} */ const index = [];
  /** @type {number[]} */ const weight = [];
  for (let o = 0; o < outN; o++) {
    const s = o * scale, e = (o + 1) * scale;
    for (let i = Math.floor(s); i < Math.min(inN, Math.ceil(e)); i++) {
      const w = (Math.min(e, i + 1) - Math.max(s, i)) / scale;
      if (w > 0) {
        index.push(i);
        weight.push(w);
      }
    }
    start[o + 1] = index.length;
  }
  return { start, index: Uint32Array.from(index), weight: Float32Array.from(weight) };
}

/**
 * Area-average resampling in linear light on premultiplied alpha.
 * @param {Img} img
 * @param {number} outW
 * @param {number} [outH]
 */
export function resampleArea(img, outW, outH = outW) {
  const { width: w, height: h, data } = img;
  const xs = axisWeights(w, outW), ys = axisWeights(h, outH);

  const tmp = new Float32Array(outW * h * 4);
  for (let y = 0; y < h; y++) {
    for (let ox = 0; ox < outW; ox++) {
      let r = 0, g = 0, b = 0, a = 0;
      for (let k = xs.start[ox]; k < xs.start[ox + 1]; k++) {
        const p = (y * w + xs.index[k]) * 4;
        const wa = (xs.weight[k] * data[p + 3]) / 255;
        r += toLinear[data[p]] * wa;
        g += toLinear[data[p + 1]] * wa;
        b += toLinear[data[p + 2]] * wa;
        a += wa;
      }
      const t = (y * outW + ox) * 4;
      tmp[t] = r;
      tmp[t + 1] = g;
      tmp[t + 2] = b;
      tmp[t + 3] = a;
    }
  }

  const out = createImage(outW, outH);
  for (let oy = 0; oy < outH; oy++) {
    for (let ox = 0; ox < outW; ox++) {
      let r = 0, g = 0, b = 0, a = 0;
      for (let k = ys.start[oy]; k < ys.start[oy + 1]; k++) {
        const t = (ys.index[k] * outW + ox) * 4, wt = ys.weight[k];
        r += tmp[t] * wt;
        g += tmp[t + 1] * wt;
        b += tmp[t + 2] * wt;
        a += tmp[t + 3] * wt;
      }
      if (a <= 0) continue;
      const p = (oy * outW + ox) * 4;
      out.data[p] = toSrgb(r / a);
      out.data[p + 1] = toSrgb(g / a);
      out.data[p + 2] = toSrgb(b / a);
      out.data[p + 3] = a * 255;
    }
  }
  return out;
}

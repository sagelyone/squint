// @ts-check
import { oklab, toLinear, toSrgb } from './color.js';

/** @typedef {import('./image.js').Img} Img */
/** Per-channel gains in linear RGB. @typedef {[number, number, number]} Gains */
/**
 * A colour cast measured on the near-neutral pixels of an image: the gains that neutralise it; the
 * share of opaque pixels that are near-neutral; how consistently they lean one way, from 1 when
 * all lean the same way to about 0 when they scatter around neutral; and how far the cast leans,
 * as OKLab chroma relative to lightness.
 * @typedef {{ gains: Gains, share: number, lean: number, chroma: number }} Cast
 */

const SAMPLES = 65536;
/**
 * Near-neutral pixels have OKLab chroma up to this share of their lightness. Chroma is taken
 * relative to lightness because a cast tints a white about twice as strongly as a dark grey.
 */
const NEUTRAL = 0.12;
/** The cast is averaged over the near-neutral pixels within this relative chroma of its centre. */
const CORE = 0.03;
/** The cast's cluster holds at least this share of the opaque pixels. */
const CLUSTER = 0.01;
/** Darker pixels are too noisy to judge a cast by; an 8-bit channel this high may have clipped. */
const DARK = 0.45, CLIPPED = 250;

/**
 * The cast of the light on `img`, judged also by `scene`, if given: the whole photo it was taken
 * from, lit by the same light and often holding more greys and whites than the subject does. Each
 * is sampled at up to SAMPLES pixels, so a large scene doesn't drown out the subject.
 * @param {Img} img
 * @param {Img | null} [scene]
 * @returns {Cast}
 */
export function measureCast(img, scene = null) {
  const lab = [0, 0, 0];
  // The near-neutral pixels, as their image's data and offset in it, and their OKLab a and b
  // relative to lightness.
  const ds = /** @type {Uint8ClampedArray[]} */ ([]), at = /** @type {number[]} */ ([]);
  const as = /** @type {number[]} */ ([]), bs = /** @type {number[]} */ ([]);
  let opaque = 0, sa = 0, sb = 0, len = 0;
  for (const { width, height, data: d } of scene ? [img, scene] : [img]) {
    const n = width * height, step = Math.max(1, Math.round(n / SAMPLES));
    for (let i = 0; i < n; i += step) {
      const p = i * 4;
      if (d[p + 3] < 255) continue;
      opaque++;
      if (Math.max(d[p], d[p + 1], d[p + 2]) >= CLIPPED) continue;
      oklab(d[p], d[p + 1], d[p + 2], lab);
      if (lab[0] < DARK) continue;
      const a = lab[1] / lab[0], b = lab[2] / lab[0], c = Math.hypot(a, b);
      if (c > NEUTRAL) continue;
      ds.push(d);
      at.push(p);
      as.push(a);
      bs.push(b);
      sa += a;
      sb += b;
      len += c;
    }
  }
  const none = { gains: /** @type {Gains} */ ([1, 1, 1]), share: 0, lean: 0, chroma: 0 };
  // The cast is the cluster nearest neutral that holds CLUSTER of the opaque pixels, rather than
  // the largest: in a face, the whites of the eyes are neutral and the larger cluster is skin.
  // It starts as the smallest disc around neutral holding that many pixels, then moves to the
  // mean of the pixels around it until it settles on the cluster's centre.
  const need = Math.max(1, Math.ceil(CLUSTER * opaque));
  if (at.length < need) return none;
  const radius = as.map((a, k) => Math.hypot(a, bs[k])).sort((x, y) => x - y)[need - 1];
  let ca = 0, cb = 0, inside = 0;
  for (let k = 0; k < at.length; k++) {
    if (Math.hypot(as[k], bs[k]) > radius) continue;
    ca += as[k];
    cb += bs[k];
    inside++;
  }
  ca /= inside;
  cb /= inside;
  const w = [0, 0, 0];
  for (let iter = 0; iter < 3; iter++) {
    let ma = 0, mb = 0, count = 0;
    w.fill(0);
    for (let k = 0; k < at.length; k++) {
      if (Math.hypot(as[k] - ca, bs[k] - cb) > CORE) continue;
      const d = ds[k], p = at[k], r = toLinear[d[p]], g = toLinear[d[p + 1]], b = toLinear[d[p + 2]];
      const y = 0.2126 * r + 0.7152 * g + 0.0722 * b;
      w[0] += r / y;
      w[1] += g / y;
      w[2] += b / y;
      ma += as[k];
      mb += bs[k];
      count++;
    }
    if (!count) return none;
    ca = ma / count;
    cb = mb / count;
  }
  // Gains that bring the cast's colour to the grey of the same luminance.
  const y = 0.2126 * w[0] + 0.7152 * w[1] + 0.0722 * w[2];
  return {
    gains: [y / w[0], y / w[1], y / w[2]],
    share: at.length / opaque,
    lean: Math.hypot(sa, sb) / len,
    chroma: Math.hypot(ca, cb),
  };
}

/**
 * Von Kries white balance: scales linear R, G and B by gains moved `amount` of the way from 1.
 * Gains that keep the luminance of the cast's colour keep it at every amount, since luminance is
 * linear in them.
 * @param {Img} img
 * @param {Gains} gains
 * @param {number} amount 0 to 1
 * @returns {Img}
 */
export function balance(img, gains, amount) {
  if (amount <= 0) return img;
  const luts = gains.map((g) => {
    const k = 1 + amount * (g - 1);
    return Uint8ClampedArray.from(toLinear, (v) => toSrgb(v * k));
  });
  const src = img.data, data = src.slice();
  for (let p = 0; p < data.length; p += 4) {
    data[p] = luts[0][src[p]];
    data[p + 1] = luts[1][src[p + 1]];
    data[p + 2] = luts[2][src[p + 2]];
  }
  return { width: img.width, height: img.height, data };
}

// @ts-check
import { deltaMap } from './color.js';
import { borderIndices, medianColor } from './image.js';
import { blendAlpha, enclosed, fillHoles, labelParts, localColour, removeSpecks, unmix } from './knockout.js';
import { boxBlur } from './unsharp.js';

/** @typedef {import('./image.js').Img} Img */
/** @typedef {import('./crop.js').Crop} Crop */
/**
 * A segmentation model's output for a region of a source image, in source pixels: logits on a
 * width × height grid spread over the region.
 * @typedef {{ width: number, height: number, logits: Float32Array, region: import('./crop.js').Box }} Mask
 */

/** Guided filter regularisation, for colours scaled to 0–1: lower follows the image more closely. */
const EPS = 1e-3;
/** Alpha this close to 0 or 1 is snapped to it. */
const SNAP = 0.02;
const COLOUR_RADIUS = 6;
/**
 * A subject covering less than this share of what it encloses is an outline, as the model finds
 * in a drawing whose fill is the background colour, and what it encloses is kept with it.
 */
const OUTLINE_SHARE = 0.5;
/**
 * Background, as the model has it, apart from the main background and further than this OKLab
 * ΔE×100 from its colour on average is subject the model missed, as a shirt between the lapels of a
 * drawn jacket is; the background seen through a gap in the subject is the main background's colour.
 */
const APART_DE = 12;
/** Pixels the model gives at least this alpha hold back that fill, as faint stretches of outline do. */
const OUTLINE_ALPHA = 0.2;

/**
 * Continues alpha for a w × w image of `crop` into its pixels past the edges of the width × height
 * source, as padding continues the colours there: each takes the alpha of the nearest pixel inside
 * the source, so a subject running off the edge carries on into the padding, and background stays
 * transparent.
 * @param {Float32Array} alpha changed in place
 * @param {Crop} crop
 * @param {number} w
 * @param {number} width
 * @param {number} height
 */
export function extendAlpha(alpha, crop, w, width, height) {
  const k = crop.size / w;
  /** The first and last pixels along an axis whose centres lie inside the source. @param {number} start @param {number} length */
  const span = (start, length) => {
    const inside = (/** @type {number} */ i) => start + (i + 0.5) * k >= 0 && start + (i + 0.5) * k < length;
    let lo = 0, hi = w - 1;
    while (lo < w && !inside(lo)) lo++;
    while (hi >= 0 && !inside(hi)) hi--;
    return [lo, hi];
  };
  const [x0, x1] = span(crop.x, width), [y0, y1] = span(crop.y, height);
  if (x0 > x1 || y0 > y1) return;
  for (let y = 0; y < w; y++) {
    const sy = Math.min(y1, Math.max(y0, y));
    for (let x = 0; x < w; x++) {
      if (y === sy && x >= x0 && x <= x1) continue;
      alpha[y * w + x] = alpha[sy * w + Math.min(x1, Math.max(x0, x))];
    }
  }
}

/**
 * Alpha for an image of `size` × `size` pixels showing `crop` of the source, sampled bilinearly
 * from the mask's logits; parts of the crop outside the mask's region take its nearest edge.
 * `shift` moves the cut: positive removes more.
 * @param {Mask} mask
 * @param {Crop} crop
 * @param {number} size
 * @param {number} shift in logits
 */
export function sampleMask(mask, crop, size, shift) {
  const { width: mw, height: mh, logits, region: r } = mask;
  const alpha = new Float32Array(size * size);
  const k = crop.size / size;
  const sx = mw / (r.x1 - r.x0), sy = mh / (r.y1 - r.y0);
  for (let y = 0; y < size; y++) {
    const v = Math.min(mh - 1, Math.max(0, (crop.y + (y + 0.5) * k - r.y0) * sy - 0.5));
    const y0 = Math.floor(v), y1 = Math.min(mh - 1, y0 + 1), fy = v - y0;
    for (let x = 0; x < size; x++) {
      const u = Math.min(mw - 1, Math.max(0, (crop.x + (x + 0.5) * k - r.x0) * sx - 0.5));
      const x0 = Math.floor(u), x1 = Math.min(mw - 1, x0 + 1), fx = u - x0;
      const top = logits[y0 * mw + x0] * (1 - fx) + logits[y0 * mw + x1] * fx;
      const bottom = logits[y1 * mw + x0] * (1 - fx) + logits[y1 * mw + x1] * fx;
      alpha[y * size + x] = 1 / (1 + Math.exp(shift - (top * (1 - fy) + bottom * fy)));
    }
  }
  return alpha;
}

/**
 * Guided filter (He et al.) with a colour guide: within each window, the output is modelled as a
 * linear function of the image's colour, so a coarse mask takes on the image's own edges.
 * @param {Img} img guide
 * @param {Float32Array} p input
 * @param {number} r window radius
 */
function guidedFilter(img, p, r) {
  const { width: w, height: h, data } = img;
  const n = w * h;
  const blur = (/** @type {Float32Array} */ a) => boxBlur(a, w, h, r);
  const I = [0, 1, 2].map((c) => {
    const plane = new Float32Array(n);
    for (let i = 0; i < n; i++) plane[i] = data[i * 4 + c] / 255;
    return plane;
  });
  const mean = I.map((plane) => blur(plane.slice()));
  const meanP = blur(p.slice());
  /** @param {Float32Array} a @param {Float32Array} b */
  const meanOf = (a, b) => {
    const out = new Float32Array(n);
    for (let i = 0; i < n; i++) out[i] = a[i] * b[i];
    return blur(out);
  };
  const ip = I.map((plane) => meanOf(plane, p));
  const [rr, rg, rb, gg, gb, bb] = [[0, 0], [0, 1], [0, 2], [1, 1], [1, 2], [2, 2]].map(([a, b]) =>
    meanOf(I[a], I[b]),
  );

  const A = [0, 1, 2].map(() => new Float32Array(n));
  const B = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    const m0 = mean[0][i], m1 = mean[1][i], m2 = mean[2][i], mp = meanP[i];
    // Covariance of the colours in the window, regularised, and its covariance with p.
    const s00 = rr[i] - m0 * m0 + EPS, s01 = rg[i] - m0 * m1, s02 = rb[i] - m0 * m2;
    const s11 = gg[i] - m1 * m1 + EPS, s12 = gb[i] - m1 * m2, s22 = bb[i] - m2 * m2 + EPS;
    const c0 = ip[0][i] - m0 * mp, c1 = ip[1][i] - m1 * mp, c2 = ip[2][i] - m2 * mp;
    const i00 = s11 * s22 - s12 * s12, i01 = s02 * s12 - s01 * s22, i02 = s01 * s12 - s02 * s11;
    const i11 = s00 * s22 - s02 * s02, i12 = s01 * s02 - s00 * s12, i22 = s00 * s11 - s01 * s01;
    const det = s00 * i00 + s01 * i01 + s02 * i02;
    const a0 = (i00 * c0 + i01 * c1 + i02 * c2) / det;
    const a1 = (i01 * c0 + i11 * c1 + i12 * c2) / det;
    const a2 = (i02 * c0 + i12 * c1 + i22 * c2) / det;
    A[0][i] = a0;
    A[1][i] = a1;
    A[2][i] = a2;
    B[i] = mp - a0 * m0 - a1 * m1 - a2 * m2;
  }
  for (const plane of [...A, B]) blur(plane);
  const q = new Float32Array(n);
  for (let i = 0; i < n; i++) q[i] = A[0][i] * I[0][i] + A[1][i] * I[1][i] + A[2][i] * I[2][i] + B[i];
  return q;
}

/**
 * Keeps the parts of the background, as alpha has it, that are apart from the main background, the
 * part touching most of the frame, and not its colour, with the soft edge within r of them.
 * @param {Img} img
 * @param {Float32Array} a alpha; changed in place
 * @param {number} r
 */
function keepApart(img, a, r) {
  const { width: w, height: h } = img;
  const n = w * h;
  const { label, sizes } = labelParts(Uint8Array.from(a, (v) => (v < 0.5 ? 1 : 0)), w, h, false);
  if (sizes.length < 2) return;
  const contact = new Uint32Array(sizes.length);
  for (const i of borderIndices(w, h)) if (label[i] >= 0) contact[label[i]]++;
  const main = contact.indexOf(Math.max(...contact));
  const inMain = [];
  for (let i = 0; i < n; i++) if (label[i] === main) inMain.push(i);
  const de = deltaMap(img, medianColor(img, inMain));
  const sum = new Float64Array(sizes.length);
  for (let i = 0; i < n; i++) if (label[i] >= 0) sum[label[i]] += de[i];
  const apart = sizes.map((size, id) => id !== main && sum[id] / size > APART_DE && contact[id] < contact[main] / 2);
  if (!apart.includes(true)) return;
  const soft = new Uint8Array(n);
  for (let i = 0; i < n; i++) {
    if (label[i] < 0 || !apart[label[i]]) continue;
    a[i] = 1;
    const x = i % w, y = (i - x) / w;
    for (let dy = -r; dy <= r; dy++) {
      for (let dx = -r; dx <= r; dx++) {
        const nx = x + dx, ny = y + dy;
        if (nx >= 0 && nx < w && ny >= 0 && ny < h) soft[ny * w + nx] = 1;
      }
    }
  }
  for (let i = 0; i < n; i++) if (soft[i] && a[i] > 0) a[i] = 1;
}

/**
 * Applies a mask from a segmentation model, refining its edge: where the image's
 * colours there read as a blend of the confident subject and background colours nearby, alpha is
 * taken from the blend, as in knockout, and elsewhere from a guided filter over `radius` pixels,
 * about the size of one mask cell in the image, so the edge follows the subject's real outline.
 * Edge colours then have the local background unmixed from them, specks are cleared, and small
 * holes in the subject, with any soft edge around them, are filled with the source, as is all
 * that a subject found only as an outline encloses.
 * @param {Img} img
 * @param {Float32Array} alpha from sampleMask, for img's size
 * @param {number} radius
 * @returns {Img}
 */
export function matte(img, alpha, radius) {
  const { width: w, height: h } = img;
  const n = w * h, src = img.data, data = src.slice();

  const r = Math.max(1, Math.round(radius));
  const guided = guidedFilter(img, alpha, r);
  const gone = new Float32Array(n), solid = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    gone[i] = alpha[i] <= SNAP ? 1 : 0;
    solid[i] = alpha[i] >= 1 - SNAP ? 1 : 0;
  }
  const reach = Math.max(COLOUR_RADIUS, 2 * r + 2);
  const bg = localColour(src, gone, w, h, reach);
  const fg = localColour(src, solid, w, h, reach);
  const a = new Float32Array(n);
  const B = [0, 0, 0], F = [0, 0, 0];
  /** Whether pixel i is between confident subject and background, setting B and F to their colours near it. @param {number} i */
  const blended = (i) => {
    if (gone[i] || solid[i] || !bg.sum[i] || !fg.sum[i]) return false;
    for (let c = 0; c < 3; c++) {
      B[c] = bg.planes[c][i] / bg.sum[i];
      F[c] = fg.planes[c][i] / fg.sum[i];
    }
    return true;
  };
  for (let i = 0; i < n; i++) {
    if (gone[i] || solid[i]) {
      a[i] = solid[i];
      continue;
    }
    const v = blended(i) ? blendAlpha(src, i * 4, B, F) ?? guided[i] : guided[i];
    a[i] = v < SNAP ? 0 : v > 1 - SNAP ? 1 : v;
  }

  keepApart(img, a, r);
  const keep = Uint8Array.from(a, (v) => (v > 0.5 ? 1 : 0));
  removeSpecks(keep, w, h);
  for (let i = 0; i < n; i++) if (!keep[i] && a[i] > 0.5) a[i] = 0;
  const outline = Uint8Array.from(a, (v) => (v >= OUTLINE_ALPHA ? 1 : 0));
  let subject = 0, x0 = w, x1 = -1, y0 = h, y1 = -1;
  for (let i = 0; i < n; i++) {
    if (!outline[i]) continue;
    subject++;
    const x = i % w, y = (i - x) / w;
    x0 = Math.min(x0, x), x1 = Math.max(x1, x), y0 = Math.min(y0, y), y1 = Math.max(y1, y);
  }
  // What a subject encloses lies, but for any it runs off the frame around, within its bounds, so a
  // subject filling enough of them is solid.
  if (subject && subject < OUTLINE_SHARE * (x1 - x0 + 1) * (y1 - y0 + 1)) {
    const inside = enclosed(outline, w, h);
    let area = 0;
    for (let i = 0; i < n; i++) area += inside[i];
    if (subject < OUTLINE_SHARE * area) for (let i = 0; i < n; i++) if (inside[i]) a[i] = 1;
  }
  const opaque = Uint8Array.from(a, (v) => (v === 1 ? 1 : 0));
  fillHoles(opaque, w, h);
  for (let i = 0; i < n; i++) {
    if (opaque[i]) a[i] = 1;
    if (blended(i)) unmix(src, data, i * 4, a[i], B, F);
    else data[i * 4 + 3] = src[i * 4 + 3] * a[i];
  }
  return { width: w, height: h, data };
}

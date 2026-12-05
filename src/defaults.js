// @ts-check
import { measureCast } from './pipeline/balance.js';
import { deltaMap, oklab } from './pipeline/color.js';
import { centredSquare, squareAround } from './pipeline/crop.js';
import { borderIndices, medianColor } from './pipeline/image.js';
import { autoTolerance, floodLevels, keptMask, labelParts } from './pipeline/knockout.js';
import { resampleArea } from './pipeline/resample.js';

/** @typedef {import('./pipeline/image.js').Img} Img */
/** @typedef {import('./pipeline/crop.js').Crop} Crop */
/** @typedef {import('./pipeline/crop.js').Box} Box */
/** @typedef {import('./pipeline/tone.js').Levels} Levels */

/**
 * @typedef {{
 *   knockout: {
 *     on: boolean,
 *     method: Method,
 *     tolerance: number,
 *     cutoff: number,
 *     edits: import('./pipeline/touchup.js').Edit[],
 *   },
 *   color: { on: boolean, amount: number },
 *   tone: { on: boolean } & Levels,
 *   local: { on: boolean, amount: number },
 *   sharpen: { on: boolean, amount: number },
 * }} Fixes
 */

/**
 * Simple removes a flat background by flood fill; Advanced uses a segmentation model.
 * @typedef {'simple' | 'advanced'} Method
 */

/**
 * @typedef {{
 *   transparent: boolean,
 *   border: [number, number, number],
 *   borderUniform: boolean, // flat or smoothly graded, and drawn, so Simple removal suits it
 * }} Analysis
 */

const SUBJECT_DE = 8;
const SUBJECT_DE_MAX = 30;
/** Parts of the subject smaller than this share of the largest part are ignored. */
const MIN_PART = 0.02;
const UNIFORM_DE = 12;
/** Share of the border within UNIFORM_DE of its median colour for the background to count as flat. */
const FLAT_BORDER = 0.6;
/**
 * Share of neighbouring border pixels that must repeat the same colour for the background to
 * count as drawn rather than photographed: even a plain photo backdrop has sensor noise and soft
 * shading, while flat colour and smooth gradients in artwork repeat exactly.
 */
const DRAWN_BORDER = 0.5;
export const KNOCKOUT_TOLERANCE = 12;
/** Advanced removal's cutoff slider starts in the middle, where the model's own boundary is. */
export const CUTOFF = 25;
const MARGIN = 0.04;
const ANALYSIS_EDGE = 512;
const TONE_SAMPLES = 65536;
/** Sharpness is measured at about the size emoji are exported at. */
const SHARPNESS_SIZE = 128;
/** Sharpness at or above which Sharpen stays off, and at or below which it is strongest. */
const SHARP = 0.9, BLURRY = 0.6;
const SHARPEN_MAX = 0.8;
/**
 * Correct colors turns itself on when at least NEUTRAL_SHARE of the subject is near-neutral, they
 * lean one way at least as consistently as LEAN, and their cast is at least CAST in OKLab chroma
 * relative to lightness: about the tint of light with 20% more red and 30% less blue than white.
 */
const NEUTRAL_SHARE = 0.05, LEAN = 0.8, CAST = 0.05;
/**
 * Structure is STRUCTURE for a photo crop TYPICAL_CROP source pixels across, six times the size
 * emoji are exported at, and changes by STRUCTURE_STEP each time the crop doubles or halves, within
 * STRUCTURE_MIN and STRUCTURE_MAX; drawn art gets DRAWN_STRUCTURE of that. Shrinking averages away
 * the shading that separates shapes, so the further a crop is shrunk, the more it needs bringing
 * back; drawn art has its shapes outlined already.
 */
const STRUCTURE = 0.3, TYPICAL_CROP = 768, STRUCTURE_STEP = 0.1, STRUCTURE_MIN = 0.1, STRUCTURE_MAX = 0.5;
const DRAWN_STRUCTURE = 0.5;

/**
 * More than 1% of pixels with alpha < 0.5.
 * @param {Img} img
 */
export function hasTransparency(img) {
  const n = img.width * img.height;
  let count = 0;
  for (let i = 0; i < n; i++) if (img.data[i * 4 + 3] < 128) count++;
  return count > n * 0.01;
}

/** Each source scaled to at most ANALYSIS_EDGE, as analyze and subjectBox both look at it. */
const smaller = /** @type {WeakMap<Img, Img>} */ (new WeakMap());

/** @param {Img} img */
function analysed(img) {
  const k = Math.min(1, ANALYSIS_EDGE / Math.max(img.width, img.height));
  if (k === 1) return img;
  let small = smaller.get(img);
  if (!small) smaller.set(img, (small = resampleArea(img, Math.round(img.width * k), Math.round(img.height * k))));
  return small;
}

/**
 * Share of pairs of neighbouring pixels along the border of the image, scaled to at most
 * ANALYSIS_EDGE, whose colours are the same to within OKLab ΔE 0.001.
 * @param {Img} img
 */
function repeatShare(img) {
  const { width: w, height: h, data } = analysed(img);
  const a = [0, 0, 0], b = [0, 0, 0];
  let pairs = 0, same = 0;
  /** @param {number} i @param {number} j */
  const pair = (i, j) => {
    oklab(data[i * 4], data[i * 4 + 1], data[i * 4 + 2], a);
    oklab(data[j * 4], data[j * 4 + 1], data[j * 4 + 2], b);
    pairs++;
    if (Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2]) <= 0.001) same++;
  };
  for (let x = 0; x < w - 1; x++) {
    pair(x, x + 1);
    pair((h - 1) * w + x, (h - 1) * w + x + 1);
  }
  for (let y = 0; y < h - 1; y++) {
    pair(y * w, (y + 1) * w);
    pair(y * w + w - 1, (y + 1) * w + w - 1);
  }
  return pairs ? same / pairs : 1;
}

/**
 * @param {Img} img decoded source
 * @returns {Analysis}
 */
export function analyze(img) {
  const indices = borderIndices(img.width, img.height);
  const border = medianColor(img, indices);
  let near = 0;
  for (const d of deltaMap(img, border, indices)) if (d <= UNIFORM_DE) near++;
  return {
    transparent: hasTransparency(img),
    border,
    borderUniform: near >= indices.length * FLAT_BORDER && repeatShare(img) >= DRAWN_BORDER,
  };
}

/**
 * Bounding box of the subject: opaque pixels in a transparent source, otherwise pixels a flood
 * fill from the border doesn't reach, at a tolerance raised as far as a graded background needs.
 * Specks much smaller than the largest connected part are noise and don't count.
 * @param {Img} img
 * @param {Analysis} analysis
 * @returns {Box | null}
 */
export function subjectBox(img, analysis) {
  const small = analysed(img);
  const { width: w, height: h, data } = small;
  const mask = new Uint8Array(w * h);
  if (analysis.transparent) {
    for (let i = 0; i < w * h; i++) mask[i] = data[i * 4 + 3] > 25.5 ? 1 : 0;
  } else {
    const flood = floodLevels(small);
    mask.set(keptMask(flood, w, h, autoTolerance(flood.levels, SUBJECT_DE, SUBJECT_DE_MAX)));
  }
  return partsBox(mask, w, h, img.width / w, img.height / h);
}

/**
 * Bounding box, scaled by sx and sy, of the 4-connected parts of a mask, leaving out specks much
 * smaller than the largest part.
 * @param {Uint8Array} mask 1 for subject pixels
 * @param {number} w
 * @param {number} h
 * @param {number} sx
 * @param {number} sy
 * @returns {Box | null}
 */
function partsBox(mask, w, h, sx, sy) {
  const { label, sizes } = labelParts(mask, w, h, false);
  if (!sizes.length) return null;
  const min = MIN_PART * sizes.reduce((m, s) => Math.max(m, s), 0);
  let x0 = w, y0 = h, x1 = 0, y1 = 0;
  for (let i = 0; i < w * h; i++) {
    if (label[i] < 0 || sizes[label[i]] < min) continue;
    const x = i % w, y = (i - x) / w;
    x0 = Math.min(x0, x);
    x1 = Math.max(x1, x + 1);
    y0 = Math.min(y0, y);
    y1 = Math.max(y1, y + 1);
  }
  return { x0: Math.floor(x0 * sx), x1: Math.ceil(x1 * sx), y0: Math.floor(y0 * sy), y1: Math.ceil(y1 * sy) };
}

/**
 * The crop that frames the subject a segmentation model found in its mask's region, or null if
 * it found none.
 * @param {import('./pipeline/matte.js').Mask} m
 * @param {number} width source width
 * @param {number} height source height
 * @returns {Crop | null}
 */
export function maskCrop(m, width, height) {
  const mask = Uint8Array.from(m.logits, (l) => (l > 0 ? 1 : 0));
  const { x0, y0, x1, y1 } = m.region;
  const box = partsBox(mask, m.width, m.height, (x1 - x0) / m.width, (y1 - y0) / m.height);
  return box && squareAround(offset(box, x0, y0), width, height, MARGIN);
}

/**
 * The crop that frames what background removal left of `crop`, or null if it left nothing.
 * @param {Img} cut the cropped source after background removal
 * @param {Crop} crop the crop cut shows
 * @param {number} width source width
 * @param {number} height source height
 * @returns {Crop | null}
 */
export function cutCrop(cut, crop, width, height) {
  const { width: w, height: h, data } = cut;
  const mask = new Uint8Array(w * h);
  for (let i = 0; i < w * h; i++) mask[i] = data[i * 4 + 3] > 25.5 ? 1 : 0;
  const k = crop.size / w;
  const box = partsBox(mask, w, h, k, k);
  return box && squareAround(offset(box, crop.x, crop.y), width, height, MARGIN);
}

/**
 * @param {Box} box
 * @param {number} dx
 * @param {number} dy
 * @returns {Box}
 */
const offset = (box, dx, dy) => ({ x0: box.x0 + dx, y0: box.y0 + dy, x1: box.x1 + dx, y1: box.y1 + dy });

/**
 * @param {Img} img
 * @param {Analysis} analysis
 * @returns {Crop}
 */
export function autoFitCrop(img, analysis) {
  const box = subjectBox(img, analysis);
  return box
    ? squareAround(box, img.width, img.height, MARGIN)
    : centredSquare(img.width, img.height);
}

/**
 * Levels that stretch a narrow lightness range and pull a very dark or very light subject
 * towards the middle, measured in OKLab lightness on pixels with alpha > 0.5. Drawn art's range
 * was chosen rather than lost to the light, so it isn't stretched: that would push its lightest
 * colours, however saturated, to white.
 * @param {Img} img cropped source, after background removal
 * @param {boolean} [drawn]
 * @returns {{ on: boolean } & Levels}
 */
export function toneDefaults(img, drawn = false) {
  const n = img.width * img.height, d = img.data;
  const step = Math.max(1, Math.round(n / TONE_SAMPLES));
  const hist = new Uint32Array(256);
  const lab = [0, 0, 0];
  let count = 0;
  for (let i = 0; i < n; i += step) {
    const p = i * 4;
    if (d[p + 3] <= 127) continue;
    oklab(d[p], d[p + 1], d[p + 2], lab);
    hist[Math.round(Math.min(1, Math.max(0, lab[0])) * 255)]++;
    count++;
  }
  const neutral = { on: false, black: 0, white: 255, gamma: 1 };
  if (!count) return neutral;

  /** @param {number} q */
  const quantile = (q) => {
    let acc = 0;
    for (let v = 0; v < 256; v++) {
      acc += hist[v];
      if (acc >= q * count) return v;
    }
    return 255;
  };
  let black = 0, white = 255, gamma = 1;
  const p1 = quantile(0.01), p99 = quantile(0.99);
  // A near-flat subject has no range worth stretching; stretching it would posterise it.
  const spread = (p99 - p1) / 255;
  if (!drawn && spread < 0.6 && spread >= 0.15) {
    black = Math.min(p1, 254);
    white = Math.max(p99, black + 1);
  }
  const median = quantile(0.5);
  if (median < 0.35 * 255 || median > 0.8 * 255) {
    const x = Math.min(0.999, Math.max(0.001, (median - black) / (white - black)));
    gamma = Math.min(2.2, Math.max(0.6, Math.round((20 * Math.log(x)) / Math.log(0.5)) / 20));
  }
  return { on: black !== 0 || white !== 255 || gamma !== 1, black, white, gamma };
}

/**
 * Squared lightness gradients summed over the image drawn at size × size on mid grey.
 * @param {Img} img square
 * @param {number} size
 */
function gradientEnergy(img, size) {
  const { data } = resampleArea(img, size);
  const L = new Float32Array(size * size);
  for (let i = 0; i < size * size; i++) {
    const p = i * 4, a = data[p + 3] / 255;
    L[i] = ((0.2126 * data[p] + 0.7152 * data[p + 1] + 0.0722 * data[p + 2]) / 255) * a + 0.5 * (1 - a);
  }
  let e = 0;
  for (let y = 0; y < size - 1; y++) {
    for (let x = 0; x < size - 1; x++) {
      const i = y * size + x;
      e += (L[i + 1] - L[i]) ** 2 + (L[i + size] - L[i]) ** 2;
    }
  }
  return e;
}

/**
 * How sharp a square image is at emoji size: about 1 when its edges are a pixel wide there, and
 * falling towards 0.5 as they blur. A crisp edge keeps its whole contrast within one pixel at any
 * size, so halving the size halves its summed squared gradient; an edge blurred over several
 * pixels spreads its contrast across them, and the sum stays the same.
 * @param {Img} img
 */
export function sharpness(img) {
  const half = gradientEnergy(img, SHARPNESS_SIZE / 2);
  return half ? gradientEnergy(img, SHARPNESS_SIZE) / half / 2 : 1;
}

/**
 * Sharpen for a soft image, more the blurrier it is.
 * @param {Img} img square crop
 */
export function sharpenDefaults(img) {
  const k = Math.min(1, Math.max(0, (SHARP - sharpness(img)) / (SHARP - BLURRY)));
  const amount = Math.round(k * SHARPEN_MAX * 20) / 20;
  return { on: amount >= 0.1, amount: amount >= 0.1 ? amount : 0 };
}

/**
 * What Correct colors judges the light by besides the subject: the whole source, scaled down, unless
 * it is drawn or transparent, whose colours were chosen rather than lit. Null for those, which are
 * taken as drawn.
 * @param {Img} img decoded source
 * @param {Analysis} analysis
 */
export const sceneOf = (img, analysis) => (analysis.borderUniform || analysis.transparent ? null : analysed(img));

/**
 * Correct colors for a tint the light left on the greys and whites of a subject and the photo
 * around it. It stays off unless enough of them lean the same way: judging by the average of all
 * colours instead, as gray world does, would neutralise artwork that is coloured on purpose.
 * @param {Img} img cropped source, after background removal
 * @param {Img | null} [scene] from sceneOf
 */
export function colorDefaults(img, scene = null) {
  const { share, lean, chroma } = measureCast(img, scene);
  return { on: share >= NEUTRAL_SHARE && lean >= LEAN && chroma >= CAST };
}

/**
 * Structure for a crop, more the further it is shrunk to emoji size.
 * @param {number} size the crop's size in source pixels
 * @param {boolean} drawn
 */
export function localDefaults(size, drawn) {
  const k = STRUCTURE + STRUCTURE_STEP * Math.log2(size / TYPICAL_CROP);
  const amount = Math.min(STRUCTURE_MAX, Math.max(STRUCTURE_MIN, k)) * (drawn ? DRAWN_STRUCTURE : 1);
  return { amount: Math.round(amount * 20) / 20 };
}

/**
 * The values of Correct colors, Brightness, Structure and Sharpness that suit a crop. Sharpness is
 * judged on the crop itself, since a cut-out's clean silhouette would hide a soft subject.
 * @param {Img} crop the cropped source
 * @param {Img} cut crop after background removal, if that is on
 * @param {{ size: number, scene: Img | null }} source the crop's size in source pixels, and the
 *   scene from sceneOf, null for a drawn source
 */
export function autoFixes(crop, cut, { size, scene }) {
  return {
    color: colorDefaults(cut, scene),
    tone: toneDefaults(cut, !scene),
    local: localDefaults(size, !scene),
    sharpen: sharpenDefaults(crop),
  };
}

/**
 * Starting values for the fixes on a new image. A flat background is removed by flood fill; any
 * other is removed with the segmentation model.
 * @param {Analysis} analysis
 * @param {{ crop: Img, cut?: Img, tolerance?: number, size: number, scene: Img | null }} sample the
 *   cropped source; after background removal, if that is on; the Simple tolerance used; and, as
 *   autoFixes takes them, the crop's size in source pixels and the scene
 * @returns {Fixes}
 */
export function fixDefaults(analysis, { crop, cut = crop, tolerance = KNOCKOUT_TOLERANCE, ...source }) {
  const simple = analysis.borderUniform;
  const { color, local, ...auto } = autoFixes(crop, cut, source);
  return {
    knockout: {
      on: !analysis.transparent,
      method: simple ? 'simple' : 'advanced',
      tolerance,
      cutoff: CUTOFF,
      edits: [],
    },
    color: { ...color, amount: 1 },
    local: { on: true, ...local },
    ...auto,
  };
}

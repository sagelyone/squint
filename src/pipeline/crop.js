// @ts-check
import { createImage } from './image.js';

/** @typedef {import('./image.js').Img} Img */
/** Square region in source pixels. @typedef {{ x: number, y: number, size: number }} Crop */
/** Half-open bounding box. @typedef {{ x0: number, y0: number, x1: number, y1: number }} Box */

export const MIN_CROP = 16;
/**
 * Padding continues each edge with the median of the pixels within this share of its length along
 * it, and this share of the image, but at least PAD_MIN_DEPTH pixels, in from it.
 */
const PAD_WINDOW = 0.05, PAD_DEPTH = 0.01, PAD_MIN_DEPTH = 3;

/**
 * @param {number} v
 * @param {number} lo
 * @param {number} hi
 */
const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));

/**
 * Rounds a crop to whole pixels and keeps it in bounds, shifting it rather than shrinking it. It
 * can be as large as the image's long side: along an axis at least as long as the crop it stays
 * inside the image, and along a shorter one it covers the whole axis, with padding either side.
 * @param {Crop} crop
 * @param {number} width
 * @param {number} height
 * @returns {Crop}
 */
export function clampCrop({ x, y, size }, width, height) {
  const s = Math.round(clamp(size, Math.min(MIN_CROP, width, height), Math.max(width, height)));
  /** @param {number} centre @param {number} length */
  const place = (centre, length) => clamp(Math.round(centre - s / 2), Math.min(0, length - s), Math.max(0, length - s));
  return { x: place(x + size / 2, width), y: place(y + size / 2, height), size: s };
}

/**
 * @param {number} width
 * @param {number} height
 * @returns {Crop}
 */
export function centredSquare(width, height) {
  const size = Math.min(width, height);
  return { x: Math.floor((width - size) / 2), y: Math.floor((height - size) / 2), size };
}

/**
 * A square around the box's centre, with `margin` × its side added on each side. A box longer
 * than the image's short side gets a square that extends past the image there.
 * @param {Box} box
 * @param {number} width
 * @param {number} height
 * @param {number} margin
 */
export function squareAround(box, width, height, margin) {
  const size = Math.max(box.x1 - box.x0, box.y1 - box.y0) * (1 + 2 * margin);
  const cx = (box.x0 + box.x1) / 2, cy = (box.y0 + box.y1) / 2;
  return clampCrop({ x: cx - size / 2, y: cy - size / 2, size }, width, height);
}

/**
 * Resizes a crop around its centre.
 * @param {Crop} crop
 * @param {number} factor
 * @param {number} width
 * @param {number} height
 */
export function scaleCrop(crop, factor, width, height) {
  const size = crop.size * factor;
  const c = crop.size / 2;
  return clampCrop({ x: crop.x + c - size / 2, y: crop.y + c - size / 2, size }, width, height);
}

/**
 * The colours that continue each edge of an image outwards, as 32-bit pixels in the platform's
 * byte order: for each pixel along an edge, the per-channel median of the pixels within PAD_WINDOW
 * of the edge's length along it and PAD_DEPTH in from it. Backgrounds and gradients carry on, but a
 * thin line ending at the edge, or running along it as a scan's dark last row does, is outvoted
 * instead of smearing into a streak or a block. Each corner takes the median of both edges' pixels
 * within the window of it.
 * @param {Img} img
 */
function edgeColours(img) {
  const { width: w, height: h, data } = img;
  const hist = new Uint32Array(1024), px = new Uint8ClampedArray(4), word = new Uint32Array(px.buffer);
  let n = 0;
  /** @param {number} len */
  const depth = (len) => Math.min(len, Math.max(PAD_MIN_DEPTH, Math.round(PAD_DEPTH * len)));
  /**
   * An edge: its length, how deep in from it pixels count, the window's radius along it, and the
   * index of the pixel at position i along it and k in from it.
   * @typedef {{ len: number, deep: number, r: number, at: (i: number, k: number) => number }} Edge
   */
  const rw = Math.round(PAD_WINDOW * w), rh = Math.round(PAD_WINDOW * h);
  /** @type {Edge} */
  const left = { len: h, deep: depth(w), r: rh, at: (i, k) => i * w + k };
  /** @type {Edge} */
  const right = { len: h, deep: depth(w), r: rh, at: (i, k) => i * w + w - 1 - k };
  /** @type {Edge} */
  const top = { len: w, deep: depth(h), r: rw, at: (i, k) => k * w + i };
  /** @type {Edge} */
  const bottom = { len: w, deep: depth(h), r: rw, at: (i, k) => (h - 1 - k) * w + i };
  /**
   * Counts the pixels in from position i along an edge, or with sign −1 takes them back out.
   * @param {Edge} e @param {number} i @param {number} sign
   */
  const line = (e, i, sign) => {
    for (let k = 0; k < e.deep; k++) {
      const p = e.at(i, k) * 4;
      for (let c = 0; c < 4; c++) hist[c * 256 + data[p + c]] += sign;
    }
    n += sign * e.deep;
  };
  const median = () => {
    for (let c = 0; c < 4; c++) {
      let v = 0, acc = hist[c * 256];
      while (acc < n / 2) acc += hist[c * 256 + ++v];
      px[c] = v;
    }
    return word[0];
  };
  const reset = () => {
    hist.fill(0);
    n = 0;
  };
  /** @param {Edge} e */
  const medians = (e) => {
    const out = new Uint32Array(e.len);
    for (let i = 0; i < Math.min(e.len, e.r); i++) line(e, i, 1);
    for (let i = 0; i < e.len; i++) {
      if (i + e.r < e.len) line(e, i + e.r, 1);
      if (i > e.r) line(e, i - e.r - 1, -1);
      out[i] = median();
    }
    reset();
    return out;
  };
  /** @param {Edge} a @param {boolean} aEnd @param {Edge} b @param {boolean} bEnd */
  const corner = (a, aEnd, b, bEnd) => {
    for (const [e, end] of /** @type {const} */ ([[a, aEnd], [b, bEnd]])) {
      for (let j = 0; j <= Math.min(e.r, e.len - 1); j++) line(e, end ? e.len - 1 - j : j, 1);
    }
    const m = median();
    reset();
    return m;
  };
  return {
    left: medians(left),
    right: medians(right),
    top: medians(top),
    bottom: medians(bottom),
    corners: Uint32Array.of(
      corner(left, false, top, false),
      corner(right, false, top, true),
      corner(left, true, bottom, false),
      corner(right, true, bottom, true),
    ),
  };
}

/** Edge colours of each source, worked out the first time a region past its edges is needed. */
const edgeCache = /** @type {WeakMap<Img, ReturnType<typeof edgeColours>>} */ (new WeakMap());

/** @param {Img} img */
function edgesOf(img) {
  let edges = edgeCache.get(img);
  if (!edges) edgeCache.set(img, (edges = edgeColours(img)));
  return edges;
}

/**
 * The pixels of a region that may extend past the image, with the image's edges extended outwards
 * to fill the rest.
 * @param {Img} img
 * @param {Box} box
 */
export function extendImage(img, { x0, y0, x1, y1 }) {
  const { width: w, height: h, data } = img;
  const ow = x1 - x0, oh = y1 - y0;
  const out = createImage(ow, oh);
  // The source columns the region covers.
  const a = clamp(x0, 0, w), b = clamp(x1, 0, w);
  const edges = x0 < 0 || y0 < 0 || x1 > w || y1 > h ? edgesOf(img) : null;
  const px = new Uint32Array(out.data.buffer);
  for (let row = 0; row < oh; row++) {
    const y = y0 + row, o = row * ow;
    if (y >= 0 && y < h) {
      out.data.set(data.subarray((y * w + a) * 4, (y * w + b) * 4), (o + a - x0) * 4);
      if (!edges) continue;
      px.fill(edges.left[y], o, o + a - x0);
      px.fill(edges.right[y], o + b - x0, o + ow);
    } else if (edges) {
      const above = y < 0, ends = above ? edges.top : edges.bottom;
      for (let x = a; x < b; x++) px[o + x - x0] = ends[x];
      px.fill(edges.corners[above ? 0 : 2], o, o + a - x0);
      px.fill(edges.corners[above ? 1 : 3], o + b - x0, o + ow);
    }
  }
  return out;
}

/**
 * The pixels of a crop, padded where it extends past the image as extendImage does.
 * @param {Img} img
 * @param {Crop} crop
 */
export const cropImage = (img, { x, y, size }) => extendImage(img, { x0: x, y0: y, x1: x + size, y1: y + size });

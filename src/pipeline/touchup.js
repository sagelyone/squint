// @ts-check
import { oklab } from './color.js';
import { defringe, labelParts } from './knockout.js';

/** @typedef {import('./image.js').Img} Img */
/** @typedef {import('./crop.js').Crop} Crop */
/**
 * A click with the Area tool, in source pixels, and whether it removes; `remove` is filled in from
 * the clicked pixel the first time the click is applied.
 * @typedef {{ x: number, y: number, remove?: boolean }} Click
 */
/**
 * A drag or click with the Brush: a round brush of `radius` along `points`, in source pixels. It
 * removes if it started on a removed pixel and restores the source if it started on a kept one;
 * unless already set, `remove` is filled in from its first point the first time it is applied.
 * @typedef {{ points: { x: number, y: number }[], radius: number, remove?: boolean }} Stroke
 */
/**
 * A drag with the Area tool: a click at each of `points` in turn, in source pixels. The first sets
 * `remove` as a click does; each later one toggles its area only if that area isn't already
 * removed, when removing, or kept, when restoring, and the drag hasn't changed it.
 * @typedef {{ area: true, points: { x: number, y: number }[], remove?: boolean }} AreaDrag
 */
/** @typedef {Click | Stroke | AreaDrag} Edit */

/** Pixels within this OKLab ΔE of the clicked colour belong to the clicked area. */
const AREA_DE = 0.1;

/**
 * Removed specks smaller than this many pixels of a 128-pixel emoji, beside an area brought back,
 * come back with it.
 */
const SPECK_AREA = 16;
/** OKLab of each pixel of a source, worked out as fills reach it, NaN until then. @type {WeakMap<Img, Float32Array>} */
const labs = new WeakMap();

/**
 * Applies Touch up edits to the result of background removal, in order. Each click toggles the
 * area around it: the connected pixels of a similar colour that are kept, if the clicked pixel is
 * kept, are removed; if it was removed, those removed are brought back. The edges of what clicks
 * removed then have its colour unmixed from them. An Area drag clicks along its path, and each
 * stroke removes or restores what its brush covers. An edit whose `remove` is already set keeps that action, whatever the pixel is now.
 * @param {Img} img the cropped source
 * @param {Img} cut img after background removal
 * @param {Edit[]} edits
 * @param {Crop} crop the crop img shows
 * @returns {Img}
 */
export function touchUp(img, cut, edits, crop) {
  const { width: w, height: h } = img;
  const src = img.data, data = cut.data.slice();
  const k = w / crop.size;
  const n = w * h;
  const lab = labs.get(img) ?? new Float32Array(n * 3).fill(NaN), scratch = [0, 0, 0];
  labs.set(img, lab);
  /** The index in `lab` of pixel i's colour. @param {number} i */
  const labAt = (i) => {
    if (Number.isNaN(lab[i * 3])) lab.set(oklab(src[i * 4], src[i * 4 + 1], src[i * 4 + 2], scratch), i * 3);
    return i * 3;
  };
  /** Which click's fill last reached each pixel. */
  const seen = new Uint32Array(n);
  let fills = 0;
  /** Pixels removed by clicks, and pixels brought back by later edits. */
  const cleared = new Uint8Array(n), restored = new Uint8Array(n);
  /** For each pixel, 1 + the index of the last edit whose clicks changed it. */
  const changed = new Uint32Array(n);
  /** @type {Float32Array | null} */
  let cover = null;
  for (const [e, edit] of edits.entries()) {
    if ('radius' in edit) {
      paint(src, data, w, h, edit, crop, k, (cover ??= new Float32Array(w * h)), restored);
      continue;
    }
    let first = true, brought = false;
    for (const at of 'area' in edit ? edit.points : [edit]) {
      const x = Math.floor((at.x - crop.x) * k), y = Math.floor((at.y - crop.y) * k);
      if (x < 0 || x >= w || y < 0 || y >= h) continue;
      const start = y * w + x;
      const kept = data[start * 4 + 3] >= 128;
      const remove = (edit.remove ??= kept);
      // The first click acts whatever the pixel is now, as a lone click does.
      if (!first && (kept !== remove || changed[start] === e + 1)) continue;
      first = false;
      brought ||= !remove;
      const fill = ++fills, s = labAt(start), L = lab[s], A = lab[s + 1], B = lab[s + 2];
      seen[start] = fill;
      const stack = [start];
      while (stack.length) {
        const i = /** @type {number} */ (stack.pop());
        const p = i * 4;
        changed[i] = e + 1;
        cleared[i] = remove ? 1 : 0;
        restored[i] = remove ? 0 : 1;
        if (remove) data[p + 3] = 0;
        else for (let c = 0; c < 4; c++) data[p + c] = src[p + c];
        const ix = i % w;
        for (const j of [ix > 0 ? i - 1 : -1, ix < w - 1 ? i + 1 : -1, i - w, i + w]) {
          if (j < 0 || j >= n || seen[j] === fill || data[j * 4 + 3] >= 128 !== remove) continue;
          seen[j] = fill;
          const q = labAt(j);
          if ((lab[q] - L) ** 2 + (lab[q + 1] - A) ** 2 + (lab[q + 2] - B) ** 2 <= AREA_DE ** 2) stack.push(j);
        }
      }
    }
    if (brought) bringAround(src, data, w, h, e + 1, changed, cleared, restored);
  }
  const gone = new Uint8Array(n), keep = new Uint8Array(n);
  let any = false;
  for (let i = 0; i < n; i++) {
    gone[i] = cleared[i] && data[i * 4 + 3] === 0 ? 1 : 0;
    keep[i] = data[i * 4 + 3] > 0 && !restored[i] ? 1 : 0;
    any ||= gone[i] === 1;
  }
  if (any) defringe(src, data, keep, gone, w, h);
  return { width: w, height: h, data };
}

/**
 * Brings back, with an area an edit brought back, what its colour alone didn't reach: removed
 * specks of other colours beside it, and the soft rim the cut left between it and the subject.
 * Nothing a click removed comes back.
 * @param {Uint8ClampedArray} src the cropped source
 * @param {Uint8ClampedArray} data
 * @param {number} w
 * @param {number} h
 * @param {number} mark the value in `changed` of the pixels the edit changed
 * @param {Uint32Array} changed
 * @param {Uint8Array} cleared
 * @param {Uint8Array} restored
 */
function bringAround(src, data, w, h, mark, changed, cleared, restored) {
  const n = w * h;
  const area = Uint8Array.from(changed, (c, i) => (c === mark && restored[i] ? 1 : 0));
  /** The 4-neighbours of pixel i in the image. @param {number} i */
  const around = (i) => {
    const x = i % w;
    return [x > 0 ? i - 1 : -1, x < w - 1 ? i + 1 : -1, i - w, i + w].filter((j) => j >= 0 && j < n);
  };
  const bring = (/** @type {number} */ i) => {
    for (let c = 0; c < 4; c++) data[i * 4 + c] = src[i * 4 + c];
    changed[i] = mark;
    restored[i] = 1;
  };
  const gone = Uint8Array.from({ length: n }, (_, i) => (data[i * 4 + 3] < 128 && !cleared[i] ? 1 : 0));
  const { label, sizes } = labelParts(gone, w, h, false);
  const beside = new Uint8Array(sizes.length);
  for (let i = 0; i < n; i++) if (label[i] >= 0 && around(i).some((j) => area[j])) beside[label[i]] = 1;
  const limit = (SPECK_AREA * n) / 128 ** 2;
  for (let i = 0; i < n; i++) {
    if (label[i] >= 0 && beside[label[i]] && sizes[label[i]] < limit) {
      bring(i);
      area[i] = 1;
    }
  }
  // A model's soft edge is about two pixels wide.
  for (let pass = 0; pass < 2; pass++) {
    const rim = [];
    for (let i = 0; i < n; i++) {
      const a = data[i * 4 + 3];
      if (a > 0 && a < 255 && !area[i] && !cleared[i] && around(i).some((j) => area[j])) rim.push(i);
    }
    for (const i of rim) {
      bring(i);
      area[i] = 1;
    }
  }
}

/**
 * Paints a stroke into `data`, the w × h cut: removing scales alpha down by the brush's coverage,
 * and restoring draws the source over the cut with it, as canvas's destination-out and source-over
 * do. Coverage falls from 1 to 0 across the pixel at the brush's edge, so the edge is smooth.
 * @param {Uint8ClampedArray} src the cropped source
 * @param {Uint8ClampedArray} data
 * @param {number} w
 * @param {number} h
 * @param {Stroke} stroke
 * @param {Crop} crop
 * @param {number} k pixels of the cut per source pixel
 * @param {Float32Array} cover scratch space for the coverage, w × h
 * @param {Uint8Array} restored set to 1 where the stroke restores
 */
function paint(src, data, w, h, stroke, crop, k, cover, restored) {
  const pts = stroke.points.map((p) => ({ x: (p.x - crop.x) * k, y: (p.y - crop.y) * k }));
  const r = stroke.radius * k;
  if (stroke.remove === undefined) {
    const x = Math.floor(pts[0].x), y = Math.floor(pts[0].y);
    if (x < 0 || x >= w || y < 0 || y >= h) return;
    stroke.remove = data[(y * w + x) * 4 + 3] < 128;
  }
  const xs = pts.map((p) => p.x), ys = pts.map((p) => p.y);
  const x0 = Math.max(0, Math.floor(Math.min(...xs) - r - 1)), x1 = Math.min(w - 1, Math.ceil(Math.max(...xs) + r + 1));
  const y0 = Math.max(0, Math.floor(Math.min(...ys) - r - 1)), y1 = Math.min(h - 1, Math.ceil(Math.max(...ys) + r + 1));
  if (x0 > x1 || y0 > y1) return;
  for (let y = y0; y <= y1; y++) cover.fill(0, y * w + x0, y * w + x1 + 1);
  // Each segment covers only the box around it, so a long stroke costs little more than its area.
  for (let i = 0; i < Math.max(1, pts.length - 1); i++) {
    const a = pts[i], b = pts[i + 1] ?? a;
    const dx = b.x - a.x, dy = b.y - a.y, len2 = dx * dx + dy * dy;
    const sy1 = Math.min(y1, Math.ceil(Math.max(a.y, b.y) + r + 1));
    const sx1 = Math.min(x1, Math.ceil(Math.max(a.x, b.x) + r + 1));
    for (let y = Math.max(y0, Math.floor(Math.min(a.y, b.y) - r - 1)); y <= sy1; y++) {
      for (let x = Math.max(x0, Math.floor(Math.min(a.x, b.x) - r - 1)); x <= sx1; x++) {
        const cx = x + 0.5 - a.x, cy = y + 0.5 - a.y;
        const t = len2 ? Math.min(1, Math.max(0, (cx * dx + cy * dy) / len2)) : 0;
        const c = Math.min(1, r + 0.5 - Math.hypot(cx - t * dx, cy - t * dy));
        if (c > cover[y * w + x]) cover[y * w + x] = c;
      }
    }
  }
  for (let y = y0; y <= y1; y++) {
    for (let x = x0; x <= x1; x++) {
      const c = cover[y * w + x];
      if (c <= 0) continue;
      const p = (y * w + x) * 4;
      if (stroke.remove) {
        data[p + 3] *= 1 - c;
        continue;
      }
      restored[y * w + x] = 1;
      const kept = data[p + 3] * (1 - c), added = src[p + 3] * c, alpha = kept + added;
      if (alpha === 0) continue;
      for (let ch = 0; ch < 3; ch++) data[p + ch] = (data[p + ch] * kept + src[p + ch] * added) / alpha;
      data[p + 3] = alpha;
    }
  }
}

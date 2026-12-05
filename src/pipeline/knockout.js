// @ts-check
import { deltaMap } from './color.js';
import { borderIndices, medianColor } from './image.js';
import { boxBlur } from './unsharp.js';

/** @typedef {import('./image.js').Img} Img */
/** @typedef {import('./crop.js').Box} Box */
/**
 * @typedef {{
 *   levels: Uint8Array,
 *   dist: Uint8Array,
 * }} Flood
 */

/** Pixels this close to the removed background may be partly transparent. */
const EDGE_WIDTH = 2;
/** Radius over which the local background and subject colours are averaged. */
const COLOUR_RADIUS = 6;
/**
 * Edge pixels further than this share of the subject–background distance from the line between
 * them are not a blend of the two.
 */
const OFF_LINE = 0.25;
/** Subject and background colours closer than this (sRGB units) can't be told apart. */
const MIN_CONTRAST = 24;
/**
 * Going inward from removed pixels, an edge pixel may come this much closer to the background
 * colour (sRGB units) than the one before it; any closer and it lies past a stroke, inside.
 */
const EDGE_SLACK = 24;
/** Opaque specks smaller than this share of the image, and of the largest part, are removed. */
const SPECK_AREA = 0.001;
const SPECK_SHARE = 0.05;
/** A reached region filling this share of the middle third of the frame may be the subject. */
const MIDDLE_SHARE = 0.25;
/**
 * A region of at least this share of the image, touching less than this share of the border the
 * main background touches, is the subject's interior.
 */
const INTERIOR_AREA = 0.08;
const INTERIOR_CONTACT = 0.5;
/**
 * The radius of the gaps the fill can't pass through, in pixels of a 128-pixel emoji: at least
 * GAP_MIN, so gaps that wouldn't show in the emoji are always bridged, and as wide as a typical
 * stroke up to GAP_MAX, so thick lines, which come with larger gaps, are bridged at their scale
 * without filling much narrow background.
 */
const GAP_MIN = 0.75;
const GAP_MAX = 1.5;
/** Wider gap radii findGap tries, as shares of the image size. */
const GAP_STEPS = [0.003, 0.006, 0.01, 0.015, 0.02, 0.025];
/** Sealing gaps must keep at least this much more of the image to count. */
const SEALED_SHARE = 0.1;
/**
 * Holes smaller than this many pixels of a 128-pixel emoji, enclosed by the subject, are filled.
 */
const HOLE_AREA = 16;

/**
 * Prepares background removal. `levels` is, for each pixel, the lowest possible maximum of the
 * OKLab ΔE×100 from the median border colour along any 4-connected path from the border, so a
 * flood fill from the border at tolerance t reaches exactly the pixels whose level is ≤ t, and
 * moving the tolerance slider needs no new fill. Noise that the fill can't reach is removed later
 * as specks.
 * @param {Img} img
 * @returns {Flood}
 */
export function floodLevels(img) {
  const { width: w, height: h } = img;
  const border = borderIndices(w, h);
  const dist = deltaMap(img, medianColor(img, border));
  const levels = new Uint8Array(w * h);
  const done = new Uint8Array(w * h);
  /** @type {number[][]} */
  const buckets = Array.from({ length: 256 }, () => []);
  for (const i of border) buckets[dist[i]].push(i);

  for (let l = 0; l < 256; l++) {
    const queue = buckets[l];
    while (queue.length) {
      const i = /** @type {number} */ (queue.pop());
      if (done[i]) continue;
      done[i] = 1;
      levels[i] = l;
      const x = i % w;
      if (x > 0 && !done[i - 1]) buckets[Math.max(l, dist[i - 1])].push(i - 1);
      if (x < w - 1 && !done[i + 1]) buckets[Math.max(l, dist[i + 1])].push(i + 1);
      if (i >= w && !done[i - w]) buckets[Math.max(l, dist[i - w])].push(i - w);
      if (i < w * (h - 1) && !done[i + w]) buckets[Math.max(l, dist[i + w])].push(i + w);
    }
  }
  return { levels, dist };
}

/**
 * The tolerance that removes the whole background: `base`, raised while each further level still
 * adds a sizeable share of the image, as a graded background does, up to `max`.
 * @param {Uint8Array} levels
 * @param {number} base
 * @param {number} max
 */
export function autoTolerance(levels, base, max) {
  const hist = new Uint32Array(256);
  for (const l of levels) hist[l]++;
  let t = base;
  while (t < max && hist[t + 1] > levels.length * 0.002) t++;
  return t;
}

/**
 * Labels the connected parts of a mask.
 * @param {Uint8Array} mask nonzero pixels are labelled
 * @param {number} w
 * @param {number} h
 * @param {boolean} diagonal whether diagonal neighbours connect
 * @returns {{ label: Int32Array, sizes: number[] }} label is -1 outside the mask
 */
export function labelParts(mask, w, h, diagonal) {
  const n = w * h;
  const label = new Int32Array(n).fill(-1);
  /** @type {number[]} */
  const sizes = [];
  // Each pixel is pushed at most once.
  const stack = new Int32Array(n);
  for (let start = 0; start < n; start++) {
    if (!mask[start] || label[start] >= 0) continue;
    const id = sizes.length;
    let size = 0, top = 0;
    label[start] = id;
    stack[top++] = start;
    /** @param {number} j */
    const visit = (j) => {
      if (mask[j] && label[j] < 0) {
        label[j] = id;
        stack[top++] = j;
      }
    };
    while (top) {
      const i = stack[--top];
      size++;
      const x = i % w, left = x > 0, right = x < w - 1, up = i >= w, down = i < n - w;
      if (left) visit(i - 1);
      if (right) visit(i + 1);
      if (up) visit(i - w);
      if (down) visit(i + w);
      if (!diagonal) continue;
      if (up && left) visit(i - w - 1);
      if (up && right) visit(i - w + 1);
      if (down && left) visit(i + w - 1);
      if (down && right) visit(i + w + 1);
    }
    sizes.push(size);
  }
  return { label, sizes };
}

/**
 * Chamfer distance, in half pixels, from each pixel to the nearest pixel that isn't open or to the
 * frame, so that a gap between the end of a line and the frame counts as a gap too.
 * @param {Uint8Array} open
 * @param {number} w
 * @param {number} h
 */
function closedDistance(open, w, h) {
  // On a grid with a closed border a pixel wide, so every neighbour is in it.
  const pw = w + 2, d = new Uint16Array(pw * (h + 2));
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) if (open[y * w + x]) d[(y + 1) * pw + x + 1] = 65535;
  }
  for (let y = 1; y <= h; y++) {
    for (let i = y * pw + 1; i <= y * pw + w; i++) {
      if (d[i]) d[i] = Math.min(d[i], d[i - 1] + 2, d[i - pw - 1] + 3, d[i - pw] + 2, d[i - pw + 1] + 3);
    }
  }
  const out = new Uint16Array(w * h);
  for (let y = h; y >= 1; y--) {
    for (let i = y * pw + w; i >= y * pw + 1; i--) {
      if (d[i]) d[i] = Math.min(d[i], d[i + 1] + 2, d[i + pw + 1] + 3, d[i + pw] + 2, d[i + pw - 1] + 3);
      out[(y - 1) * w + i - y * pw - 1] = d[i];
    }
  }
  return out;
}

/**
 * Extends labelled parts into the unlabelled open pixels within `limit` half pixels, each pixel
 * joining the nearest part. Paths never cross closed pixels, not even diagonally between two.
 * @param {Int32Array} label changed in place
 * @param {Uint8Array} open
 * @param {number} w
 * @param {number} h
 * @param {number} limit
 */
function regrow(label, open, w, h, limit) {
  const reach = new Uint16Array(w * h).fill(65535);
  /** @type {number[][]} */
  const buckets = Array.from({ length: limit + 1 }, () => []);
  /** @param {number} i @param {number} d */
  const visit = (i, d) => {
    const x = i % w, y = (i - x) / w;
    for (let dy = -1; dy <= 1; dy++) {
      const ny = y + dy;
      if (ny < 0 || ny >= h) continue;
      for (let dx = -1; dx <= 1; dx++) {
        const nx = x + dx, j = ny * w + nx;
        if (nx < 0 || nx >= w || (!dx && !dy) || !open[j] || reach[j] === 0) continue;
        if (dx && dy && !open[i + dx] && !open[i + dy * w]) continue;
        const nd = d + (dx && dy ? 3 : 2);
        if (nd <= limit && nd < reach[j]) {
          reach[j] = nd;
          label[j] = label[i];
          buckets[nd].push(j);
        }
      }
    }
  };
  for (let i = 0; i < w * h; i++) if (label[i] >= 0) reach[i] = 0;
  // Grow from the parts' edges only, not from pixels this loop has grown them to. A pixel only
  // diagonal to a part is beside one of the part's edge pixels.
  for (let i = 0; i < w * h; i++) {
    if (reach[i] !== 0) continue;
    const x = i % w;
    const edge = (x > 0 && reach[i - 1]) || (x < w - 1 && reach[i + 1]) || (i >= w && reach[i - w]) || (i < w * (h - 1) && reach[i + w]);
    if (edge) visit(i, 0);
  }
  for (let d = 2; d <= limit; d++) for (const i of buckets[d]) if (reach[i] === d) visit(i, d);
}

/**
 * What fill works out for a flood at a tolerance whatever the gap: the open pixels, their distance
 * from closed ones, and what the fill without bridging keeps. Kept for the last tolerance asked of
 * each flood, since findGap tries several gaps at one.
 * @type {WeakMap<Flood, { tolerance: number, open: Uint8Array, distance?: Uint16Array, unbridged?: Uint8Array }>}
 */
const tolerances = new WeakMap();

/**
 * @param {Flood} flood
 * @param {number} tolerance
 */
function atTolerance(flood, tolerance) {
  let at = tolerances.get(flood);
  if (at?.tolerance !== tolerance) {
    const { dist } = flood, open = new Uint8Array(dist.length);
    for (let i = 0; i < dist.length; i++) open[i] = dist[i] <= tolerance ? 1 : 0;
    tolerances.set(flood, (at = { tolerance, open }));
  }
  return at;
}

/**
 * A flood fill from the border at `tolerance` that can't pass through gaps in an outline up to
 * 2 × gap − 1 pixels wide: it spreads only where it stays more than `gap` pixels from anything
 * that isn't background, then grows back up to the subject without crossing it, as a
 * morphological closing of the subject does. Background narrower than that is kept where it
 * bridges into a region kept, and otherwise, as in a notch, removed. Whatever the fill without bridging
 * keeps is kept too, since bridging can also cut a subject's interior into parts too small to be
 * told from background by the rules below.
 *
 * Usually the fill removes every pixel it reaches, but when a subject runs off the frame, as a
 * character cut off at the chest does, the fill also enters the subject's own interior where it
 * meets the edge, if that is close to the background colour. Such a region is kept: one apart from
 * the main background (the region touching most of the border) that either fills the middle of the
 * frame, or is large while touching much less of the border.
 * @param {Flood} flood
 * @param {number} w
 * @param {number} h
 * @param {number} tolerance
 * @param {number} gap in pixels, rounded to half pixels
 * @returns {{ keep: Uint8Array, kept: number, floodsMiddle: boolean }}
 */
function fill(flood, w, h, tolerance, gap) {
  const n = w * h, at = atTolerance(flood, tolerance), { open } = at;
  const limit = Math.round(2 * gap);
  let core = open;
  if (limit > 0) {
    const d = (at.distance ??= closedDistance(open, w, h));
    core = new Uint8Array(n);
    for (let i = 0; i < n; i++) core[i] = d[i] > limit ? 1 : 0;
  }
  const { label, sizes } = labelParts(core, w, h, false);
  if (limit > 0) regrow(label, open, w, h, limit);

  const contact = new Uint32Array(sizes.length);
  for (const i of borderIndices(w, h)) if (label[i] >= 0) contact[label[i]]++;
  const area = new Uint32Array(sizes.length);
  for (let i = 0; i < n; i++) if (label[i] >= 0) area[label[i]]++;
  const middle = new Uint32Array(sizes.length);
  const x0 = Math.floor(w / 3), x1 = Math.ceil((2 * w) / 3);
  const y0 = Math.floor(h / 3), y1 = Math.ceil((2 * h) / 3);
  for (let y = y0; y < y1; y++) {
    for (let x = x0; x < x1; x++) if (label[y * w + x] >= 0) middle[label[y * w + x]]++;
  }
  let main = -1, centre = -1;
  for (let id = 0; id < sizes.length; id++) {
    if (!contact[id]) continue;
    if (main < 0 || contact[id] > contact[main]) main = id;
    if (centre < 0 || middle[id] > middle[centre]) centre = id;
  }
  const middleArea = (x1 - x0) * (y1 - y0);
  const inside = contact.map(
    (c, id) =>
      !c ||
      (id !== main &&
        ((id === centre && middle[id] >= MIDDLE_SHARE * middleArea) ||
          (area[id] >= INTERIOR_AREA * n && c < INTERIOR_CONTACT * contact[main])))
        ? 1
        : 0,
  );
  // Background too narrow for the fill to reach is kept where it bridges a gap into the subject's
  // interior, or another region kept, but not where it is a dead end off the background, as the
  // tip of a notch between two spikes is.
  const narrow = new Uint8Array(n);
  for (let i = 0; i < n; i++) narrow[i] = open[i] && label[i] < 0 ? 1 : 0;
  const parts = labelParts(narrow, w, h, false);
  const bridges = new Uint8Array(parts.sizes.length), dead = new Uint8Array(parts.sizes.length);
  for (let i = 0; i < n; i++) {
    const p = parts.label[i];
    if (p < 0) continue;
    const x = i % w;
    for (const j of [x > 0 ? i - 1 : -1, x < w - 1 ? i + 1 : -1, i - w, i + w]) {
      if (j < 0 || j >= n || label[j] < 0) continue;
      if (inside[label[j]]) bridges[p] = 1;
      else dead[p] = 1;
    }
  }
  const keep = limit > 0 ? (at.unbridged ??= fill(flood, w, h, tolerance, 0).keep).slice() : new Uint8Array(n);
  let kept = 0;
  for (let i = 0; i < n; i++) {
    const p = parts.label[i];
    if (label[i] < 0 ? p < 0 || bridges[p] || !dead[p] : inside[label[i]]) keep[i] = 1;
    kept += keep[i];
  }
  return { keep, kept, floodsMiddle: main >= 0 && middle[main] >= MIDDLE_SHARE * middleArea };
}

/**
 * Pixels that background removal keeps, as 1s.
 * @param {Flood} flood
 * @param {number} w
 * @param {number} h
 * @param {number} tolerance
 * @param {number} [gap] see gapRadius
 */
export const keptMask = (flood, w, h, tolerance, gap = 0) => fill(flood, w, h, tolerance, gap).keep;

/**
 * The typical width of the strokes of ink, pixels further than `tolerance` from the background
 * colour: the median of each ink pixel's shorter run across, horizontally or vertically, weighted
 * by 1 / that run so each cross-section of a stroke counts once and large solid areas count little.
 * @param {Uint8Array} dist
 * @param {number} w
 * @param {number} h
 * @param {number} tolerance
 */
function strokeWidth(dist, w, h, tolerance) {
  const n = w * h;
  const across = new Uint16Array(n);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; ) {
      const start = y * w + x;
      while (x < w && dist[y * w + x] > tolerance) x++;
      across.fill(y * w + x - start, start, y * w + x);
      while (x < w && dist[y * w + x] <= tolerance) x++;
    }
  }
  const hist = new Float64Array(256);
  let total = 0;
  for (let x = 0; x < w; x++) {
    for (let y = 0; y < h; ) {
      const start = y;
      while (y < h && dist[y * w + x] > tolerance) y++;
      for (let k = start; k < y; k++) {
        const t = Math.min(255, y - start, across[k * w + x]);
        hist[t] += 1 / t;
        total += 1 / t;
      }
      while (y < h && dist[y * w + x] <= tolerance) y++;
    }
  }
  let acc = 0;
  for (let t = 1; t < 256; t++) {
    acc += hist[t];
    if (acc >= total / 2) return t;
  }
  return 0;
}

/**
 * The gap radius `fill` bridges in a w × h crop: about the typical stroke width, between GAP_MIN
 * and GAP_MAX pixels of a 128-pixel emoji.
 * @param {Flood} flood
 * @param {number} w
 * @param {number} h
 * @param {number} tolerance
 */
function gapRadius({ dist }, w, h, tolerance) {
  const scale = Math.max(w, h) / 128;
  return Math.min(GAP_MAX * scale, Math.max(GAP_MIN * scale, strokeWidth(dist, w, h, tolerance)));
}

/**
 * A wider gap radius than gapRadius, for a hand-drawn outline with large breaks in it, so the fill
 * doesn't leak into a subject that is the background colour inside. It is 0 unless the background
 * otherwise floods the middle of the frame and some wider radius seals off a sizeable region there.
 * @param {Flood} flood
 * @param {number} w
 * @param {number} h
 * @param {number} tolerance
 */
export function findGap(flood, w, h, tolerance) {
  let last = gapRadius(flood, w, h, tolerance);
  const first = fill(flood, w, h, tolerance, last);
  if (!first.floodsMiddle) return 0;
  for (const share of GAP_STEPS) {
    const gap = Math.round(2 * share * Math.max(w, h)) / 2;
    if (gap <= last) continue;
    last = gap;
    const r = fill(flood, w, h, tolerance, gap);
    if (!r.floodsMiddle && r.kept - first.kept >= SEALED_SHARE * w * h) return gap;
  }
  return 0;
}

/**
 * What a subject encloses, itself included: the pixels a fill from the border can't reach past
 * `keep`, bridging gaps in it as background removal does.
 * @param {Uint8Array} keep 1 for the subject's pixels
 * @param {number} w
 * @param {number} h
 */
export function enclosed(keep, w, h) {
  const dist = keep.map((v) => (v ? 255 : 0));
  const flood = { levels: dist, dist };
  return keptMask(flood, w, h, 0, Math.max(gapRadius(flood, w, h, 0), findGap(flood, w, h, 0)));
}

/**
 * Fills holes in the subject: 8-connected parts of the pixels `keep` leaves out that don't touch
 * the frame and are smaller than HOLE_AREA pixels of a 128-pixel emoji.
 * @param {Uint8Array} keep 1 for kept pixels; changed in place
 * @param {number} w
 * @param {number} h
 */
export function fillHoles(keep, w, h) {
  const n = w * h, gone = new Uint8Array(n);
  for (let i = 0; i < n; i++) gone[i] = 1 - keep[i];
  const { label, sizes } = labelParts(gone, w, h, true);
  const small = sizes.map((s) => s < (HOLE_AREA * Math.max(w, h) ** 2) / 128 ** 2);
  for (const i of borderIndices(w, h)) if (label[i] >= 0) small[label[i]] = false;
  for (let i = 0; i < n; i++) if (label[i] >= 0 && small[label[i]]) keep[i] = 1;
}

/**
 * Clears small opaque specks: 8-connected parts of `keep` below both size limits.
 * @param {Uint8Array} keep 1 for kept pixels; changed in place
 * @param {number} w
 * @param {number} h
 */
export function removeSpecks(keep, w, h) {
  const { label, sizes } = labelParts(keep, w, h, true);
  const largest = sizes.reduce((m, s) => Math.max(m, s), 0);
  const limit = Math.min(w * h * SPECK_AREA, largest * SPECK_SHARE);
  for (let i = 0; i < w * h; i++) if (keep[i] && sizes[label[i]] < limit) keep[i] = 0;
}

/**
 * For every pixel, the summed colour and weight of the weighted pixels within r. Their ratio is
 * the local average colour (normalised convolution); a zero weight means none are near.
 * @param {Uint8ClampedArray} data
 * @param {Float32Array} weight
 * @param {number} w
 * @param {number} h
 * @param {number} r
 */
export function localColour(data, weight, w, h, r) {
  const n = w * h;
  const planes = [0, 1, 2].map((c) => {
    const plane = new Float32Array(n);
    for (let i = 0; i < n; i++) plane[i] = data[i * 4 + c] * weight[i];
    return boxBlur(plane, w, h, r);
  });
  return { planes, sum: boxBlur(weight.slice(), w, h, r) };
}

/**
 * The box around the 1s of a w × h mask of 0s and 1s, widened by `margin` and kept inside the
 * mask, or null if that is the whole mask or there are none.
 * @param {Uint8Array} mask
 * @param {number} w
 * @param {number} h
 * @param {number} margin
 * @returns {Box | null}
 */
function around(mask, w, h, margin) {
  let x0 = w, y0 = -1, x1 = -1, y1 = -1;
  for (let i = mask.indexOf(1); i >= 0; ) {
    const y = Math.floor(i / w), end = (y + 1) * w;
    if (y0 < 0) y0 = y;
    y1 = y;
    x0 = Math.min(x0, i - y * w);
    x1 = Math.max(x1, mask.lastIndexOf(1, end - 1) - y * w);
    i = mask.indexOf(1, end);
  }
  if (y0 < 0) return null;
  const box = {
    x0: Math.max(0, x0 - margin), y0: Math.max(0, y0 - margin),
    x1: Math.min(w, x1 + 1 + margin), y1: Math.min(h, y1 + 1 + margin),
  };
  return box.x1 - box.x0 === w && box.y1 - box.y0 === h ? null : box;
}

/**
 * A copy of the part of an image of width w inside `box`, with `stride` values per pixel.
 * @template {Uint8Array | Uint8ClampedArray} T
 * @param {T} arr
 * @param {number} w
 * @param {Box} box
 * @param {number} stride
 * @returns {T}
 */
function within(arr, w, box, stride) {
  const bw = box.x1 - box.x0;
  const out = /** @type {T} */ (new /** @type {any} */ (arr.constructor)(bw * (box.y1 - box.y0) * stride));
  for (let y = box.y0; y < box.y1; y++) {
    out.set(arr.subarray((y * w + box.x0) * stride, (y * w + box.x1) * stride), (y - box.y0) * bw * stride);
  }
  return out;
}

/**
 * Copies `part`, from within(arr, w, box, stride), back into its place in arr.
 * @param {Uint8Array | Uint8ClampedArray} part
 * @param {Uint8Array | Uint8ClampedArray} arr
 * @param {number} w
 * @param {Box} box
 * @param {number} stride
 */
function putWithin(part, arr, w, box, stride) {
  const bw = box.x1 - box.x0;
  for (let y = box.y0; y < box.y1; y++) {
    arr.set(part.subarray((y - box.y0) * bw * stride, (y - box.y0 + 1) * bw * stride), (y * w + box.x0) * stride);
  }
}

/**
 * Unmixes the background from the edge left by removing `gone`. Edge pixels are those kept pixels
 * reached from `gone` within EDGE_WIDTH steps that each go no closer to the local background
 * colour B, so the subject's own pale areas behind a stroke are left alone. Each is treated as a
 * blend I = αF + (1 − α)B: α is where I falls on the line from B to F, and the colour becomes F
 * unmixed from B, so anti-aliasing stays smooth and no fringe of background shows on the other
 * chat theme. F is the kept colour furthest from B nearby, the ink of a stroke however thin, or
 * failing that the average solid subject colour around. Edge pixels off both lines, such as an
 * outline of another colour, stay opaque. Alpha in `data` only ever drops.
 * @param {Uint8ClampedArray} src the source pixels
 * @param {Uint8ClampedArray} data the result, changed in place
 * @param {Uint8Array} keep 1 for kept pixels
 * @param {Uint8Array} gone 1 for the removed pixels whose colour to unmix
 * @param {number} w
 * @param {number} h
 */
export function defringe(src, data, keep, gone, w, h) {
  // Only pixels within EDGE_WIDTH of gone change, and they look no further than COLOUR_RADIUS
  // beyond that; the box blurs' sums are exact, so a box around gone gives the same result.
  const box = around(gone, w, h, EDGE_WIDTH + COLOUR_RADIUS);
  if (!box) {
    unfringe(src, data, keep, gone, w, h);
    return;
  }
  const part = within(data, w, box, 4);
  unfringe(within(src, w, box, 4), part, within(keep, w, box, 1), within(gone, w, box, 1), box.x1 - box.x0, box.y1 - box.y0);
  putWithin(part, data, w, box, 4);
}

/**
 * defringe on a w × h image, or a box of a larger one.
 * @param {Uint8ClampedArray} src
 * @param {Uint8ClampedArray} data
 * @param {Uint8Array} keep
 * @param {Uint8Array} gone
 * @param {number} w
 * @param {number} h
 */
function unfringe(src, data, keep, gone, w, h) {
  const n = w * h;
  const goneW = Float32Array.from(gone);
  const near = boxBlur(goneW.slice(), w, h, EDGE_WIDTH);
  const solid = new Float32Array(n);
  for (let i = 0; i < n; i++) solid[i] = keep[i] && near[i] === 0 ? 1 : 0;
  const bg = localColour(src, goneW, w, h, COLOUR_RADIUS);
  const fg = localColour(src, solid, w, h, COLOUR_RADIUS);

  const far = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    if (!keep[i] || near[i] === 0 || bg.sum[i] === 0) continue;
    let d = 0;
    for (let c = 0; c < 3; c++) d += (src[i * 4 + c] - bg.planes[c][i] / bg.sum[i]) ** 2;
    far[i] = Math.sqrt(d);
  }
  // Steps from `gone`, 0 for pixels not on the edge.
  const edge = new Uint8Array(n);
  /** @type {number[]} */
  const candidates = [];
  for (let i = 0; i < n; i++) if (keep[i] && near[i] > 0 && bg.sum[i] > 0) candidates.push(i);
  for (let step = 1; step <= EDGE_WIDTH; step++) {
    for (const j of candidates) {
      if (edge[j]) continue;
      const x = j % w, y = (j - x) / w;
      search: for (let ny = Math.max(0, y - 1); ny <= Math.min(h - 1, y + 1); ny++) {
        for (let nx = Math.max(0, x - 1); nx <= Math.min(w - 1, x + 1); nx++) {
          const i = ny * w + nx;
          if (step === 1 ? gone[i] : edge[i] === step - 1 && far[j] + EDGE_SLACK >= far[i]) {
            edge[j] = step;
            break search;
          }
        }
      }
    }
  }

  const B = [0, 0, 0], F = [0, 0, 0], ink = [0, 0, 0];
  for (const i of candidates) {
    if (!edge[i]) continue;
    const p = i * 4, x = i % w, y = (i - x) / w;
    for (let c = 0; c < 3; c++) B[c] = bg.planes[c][i] / bg.sum[i];
    let best = -1;
    for (let ny = Math.max(0, y - EDGE_WIDTH); ny <= Math.min(h - 1, y + EDGE_WIDTH); ny++) {
      for (let nx = Math.max(0, x - EDGE_WIDTH); nx <= Math.min(w - 1, x + EDGE_WIDTH); nx++) {
        const j = ny * w + nx;
        if (!keep[j]) continue;
        let d = 0;
        for (let c = 0; c < 3; c++) d += (src[j * 4 + c] - B[c]) ** 2;
        if (d > best) {
          best = d;
          for (let c = 0; c < 3; c++) ink[c] = src[j * 4 + c];
        }
      }
    }
    let a = blendAlpha(src, p, B, ink), from = ink;
    if (a === null && fg.sum[i] > 0) {
      for (let c = 0; c < 3; c++) F[c] = fg.planes[c][i] / fg.sum[i];
      a = blendAlpha(src, p, B, F);
      from = F;
    }
    if (a === null) continue;
    const alpha = data[p + 3];
    unmix(src, data, p, a, B, from);
    data[p + 3] = Math.min(alpha, data[p + 3]);
  }
}

/**
 * Makes the background reached by the flood fill transparent, bridging gaps in outlines of up to
 * gapRadius, or `gap` if wider, and unmixes it from the subject's edge.
 *
 * Specks of noise left in the background are cleared.
 * @param {Img} img
 * @param {Flood} flood from floodLevels(img)
 * @param {number} tolerance ΔE×100
 * @param {number} [gap] gap radius from findGap
 * @returns {Img}
 */
export function knockout(img, flood, tolerance, gap = 0) {
  const { width: w, height: h } = img;
  const n = w * h, src = img.data, data = src.slice();
  const keep = keptMask(flood, w, h, tolerance, Math.max(gap, gapRadius(flood, w, h, tolerance)));
  removeSpecks(keep, w, h);
  const gone = new Uint8Array(n);
  for (let i = 0; i < n; i++) {
    gone[i] = 1 - keep[i];
    if (gone[i]) data[i * 4 + 3] = 0;
  }
  defringe(src, data, keep, gone, w, h);
  return { width: w, height: h, data };
}

/**
 * Where the colour of pixel p lies on the line from background colour B (0) to subject colour F
 * (1), or null if it can't be read as a blend of the two: they are too alike, or the pixel is far
 * off the line, as an outline of another colour is.
 * @param {Uint8ClampedArray} src
 * @param {number} p
 * @param {ArrayLike<number>} B
 * @param {ArrayLike<number>} F
 */
export function blendAlpha(src, p, B, F) {
  let dd = 0, t = 0;
  for (let c = 0; c < 3; c++) {
    const d = F[c] - B[c];
    dd += d * d;
    t += (src[p + c] - B[c]) * d;
  }
  if (dd < MIN_CONTRAST * MIN_CONTRAST) return null;
  t /= dd;
  let off = 0;
  for (let c = 0; c < 3; c++) off += (src[p + c] - B[c] - t * (F[c] - B[c])) ** 2;
  return off > OFF_LINE * OFF_LINE * dd ? null : Math.min(1, Math.max(0, t));
}

/**
 * Sets the alpha of pixel p to a, and its colour to the subject colour in I = aF + (1 − a)B,
 * given the local background colour B and solid subject colour F.
 * @param {Uint8ClampedArray} src
 * @param {Uint8ClampedArray} data
 * @param {number} p
 * @param {number} a
 * @param {ArrayLike<number>} B
 * @param {ArrayLike<number>} F
 */
export function unmix(src, data, p, a, B, F) {
  data[p + 3] = src[p + 3] * a;
  if (a === 0 || a === 1) return;
  // Unmixing amplifies noise as a falls, so fainter pixels lean on the subject colour instead.
  const trust = Math.min(1, Math.max(0, (a - 0.2) / 0.4));
  for (let c = 0; c < 3; c++) {
    const unmixed = (src[p + c] - (1 - a) * B[c]) / a;
    data[p + c] = trust * unmixed + (1 - trust) * F[c];
  }
}

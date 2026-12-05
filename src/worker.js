// @ts-check
import {
  analyze,
  autoFitCrop,
  autoFixes,
  CUTOFF,
  cutCrop,
  fixDefaults,
  KNOCKOUT_TOLERANCE,
  maskCrop,
  sceneOf,
} from './defaults.js';
import { balance, measureCast } from './pipeline/balance.js';
import { clampCrop, cropImage } from './pipeline/crop.js';
import { autoTolerance, findGap, floodLevels, knockout } from './pipeline/knockout.js';
import { extendAlpha, matte, sampleMask } from './pipeline/matte.js';
import { touchUp } from './pipeline/touchup.js';
import { resampleArea } from './pipeline/resample.js';
import { applyTone, toneCurve } from './pipeline/tone.js';
import { unsharp } from './pipeline/unsharp.js';

/** @typedef {import('./pipeline/image.js').Img} Img */
/** @typedef {import('./pipeline/crop.js').Crop} Crop */
/** @typedef {import('./pipeline/crop.js').Box} Box */
/** @typedef {import('./state.js').RenderSettings} RenderSettings */
/** @typedef {import('./pipeline/knockout.js').Flood} Flood */
/** @typedef {import('./pipeline/matte.js').Mask} Mask */
/** @typedef {import('./pipeline/touchup.js').Edit} Edit */
/** A mask, and whether the model found nothing in it. @typedef {Mask & { empty: boolean }} Pass */
/**
 * The cropped source, its flood fill once background removal has needed it, and the last result
 * of background removal.
 * @typedef {{
 *   key: string,
 *   img: Img,
 *   flood: Flood | null,
 *   cut: { key: string, img: Img, touched: { key: string, img: Img } | null } | null,
 * }} Base
 */

/** Background removal runs at no more than this crop size. */
const KNOCKOUT_CAP = 1024;
/** Automatic tolerance never goes past this. */
const AUTO_TOLERANCE_MAX = 30;
const AVIF_DELAY = 150;
/** The segmentation model's input size. */
const SEGMENT_SIZE = 512;
/** Advanced removal's cutoff slider moves the model's boundary by up to this many logits. */
const SHIFT_RANGE = 4;
/**
 * A crop smaller than this share of the source's shorter side gets a segmentation pass of its
 * own: in the whole-source pass, a small subject among clutter is too few pixels to be found.
 */
const CROP_PASS_SHARE = 0.6;
/** A crop's own pass also covers this share of the crop's size on each side. */
const CROP_PASS_MARGIN = 0.1;
/** Crop passes kept for the current source. */
const CROP_PASSES_KEPT = 8;

/** @type {Img | null} */
let source = null;
/** The source scaled down for judging the light by, as sceneOf gives it. @type {Img | null} */
let scene = null;
/** Counts sources, so results for one image are never mistaken for another's. */
let generation = 0;
/** @type {Base | null} */
let base = null;
/** The wider outline gap Simple removal bridges, from findGap, in source pixels, once found. */
let gap = /** @type {number | null} */ (null);
/** The segmentation model's mask for the whole source, once it has been run. */
let whole = /** @type {Pass | null} */ (null);
/** Masks of regions around crops, newest first. */
let crops = /** @type {Pass[]} */ ([]);
/**
 * The mask asked of the segmentation worker and not yet returned or failed: the source it is for,
 * the region it covers, and whether that is a crop's.
 * @type {{ id: number, region: Box, crop: boolean } | null}
 */
let asked = null;
let maskFailed = false;
/** @type {Worker | null} */
let segmenter = null;
/** Touch up edits as first applied, with whether each removed or restored. @type {Edit[]} */
let actions = [];
/** What the crop box view last showed. */
let view = '';
/** The current output, as last sent to the page. */
let output = /** @type {{ key: string, seq: number, after: Img } | null} */ (null);
/** What the automatic values last sent to the page were measured on. */
let measured = '';
/** The region Auto-fit should next fit within, once the render in progress is done. */
let fitWanted = /** @type {Crop | null} */ (null);

/**
 * The gains that correct the colour cast of each cut, judged with the scene, measured once they
 * are needed.
 * @type {WeakMap<Img, import('./pipeline/balance.js').Gains>}
 */
const casts = new WeakMap();

/** @param {any} msg @param {Transferable[]} [transfer] */
const post = (msg, transfer = []) => self.postMessage(msg, { transfer });

/** @param {Crop} crop @returns {Base} */
function baseOf(crop) {
  let img = cropImage(/** @type {Img} */ (source), crop);
  if (crop.size > KNOCKOUT_CAP) img = resampleArea(img, KNOCKOUT_CAP);
  return { key: JSON.stringify([generation, crop]), img, flood: null, cut: null };
}

/**
 * @param {Crop} crop
 */
function cropped(crop) {
  if (base?.key !== JSON.stringify([generation, crop])) base = baseOf(crop);
  return base;
}

/**
 * The wider outline gap to bridge in an image showing `crop` at the given width.
 * @param {Flood} flood
 * @param {number} width
 * @param {Crop} crop
 * @param {number} tolerance
 */
function gapFor(flood, width, crop, tolerance) {
  gap ??= (findGap(flood, width, width, tolerance) * crop.size) / width;
  return Math.round((gap * width) / crop.size);
}

/**
 * The region a pass of the crop's own covers: the crop and a margin, kept inside the source.
 * @param {Crop} crop
 * @returns {Box}
 */
function passRegion(crop) {
  const src = /** @type {Img} */ (source);
  const m = crop.size * CROP_PASS_MARGIN;
  const { x, y, size } = clampCrop({ x: crop.x - m, y: crop.y - m, size: crop.size + 2 * m }, src.width, src.height);
  return { x0: x, y0: y, x1: x + size, y1: y + size };
}

/**
 * Whether a crop pass of `region` serves `crop`: it covers the crop, at no less than half the
 * detail a pass of the crop's own would have.
 * @param {Box} region
 * @param {Crop} crop
 */
const serves = (region, crop) =>
  crop.x >= region.x0 && crop.y >= region.y0 && crop.x + crop.size <= region.x1 && crop.y + crop.size <= region.y1 &&
  region.x1 - region.x0 <= 2 * (1 + 2 * CROP_PASS_MARGIN) * crop.size;

/**
 * Whether `crop` needs a pass of its own: the whole-source pass found nothing, or the crop is a
 * small part of the source.
 * @param {Crop} crop
 */
function needsCropPass(crop) {
  const src = /** @type {Img} */ (source);
  return !!whole && (whole.empty || crop.size < CROP_PASS_SHARE * Math.min(src.width, src.height));
}

/**
 * The mask to cut `crop` with: a crop pass serving it, else the whole-source pass, as long as the
 * model found something there. While a new crop pass runs, the last crop pass that found
 * something around the crop's centre stands in for it. Null until there is a mask to show.
 * @param {Crop} crop
 * @returns {Pass | null}
 */
function maskFor(crop) {
  const own = crops.find((m) => serves(m.region, crop));
  if (own && !own.empty) return own;
  if (whole && !whole.empty) return whole;
  const cx = crop.x + crop.size / 2, cy = crop.y + crop.size / 2;
  const near = (/** @type {Pass} */ { region: r }) => cx >= r.x0 && cx < r.x1 && cy >= r.y0 && cy < r.y1;
  return own ?? crops.find((m) => !m.empty && near(m)) ?? null;
}

/**
 * Where an edit applies, whatever its action.
 * @param {Edit} e
 */
const where = (e) => ('radius' in e ? JSON.stringify([e.points, e.radius]) : 'area' in e ? JSON.stringify(e.points) : `${e.x},${e.y}`);

/**
 * Simple removal at the tolerance that suits the crop, which stands in for Advanced removal until
 * its mask is there.
 * @param {Base} b
 */
function roughRemoval(b) {
  b.flood ??= floodLevels(b.img);
  const amount = autoTolerance(b.flood.levels, KNOCKOUT_TOLERANCE, AUTO_TOLERANCE_MAX);
  return { method: /** @type {const} */ ('simple'), amount };
}

/**
 * The cropped source after background removal and Touch up.
 * @param {Base} b
 * @param {RenderSettings} s
 */
function cutOf(b, s) {
  const ko = s.knockout;
  if (!ko) return b.img;
  const m = ko.method === 'advanced' ? maskFor(s.crop) : null;
  const { edits, ...chosen } = ko;
  const removal = ko.method === 'advanced' && !m ? roughRemoval(b) : chosen;
  const key = JSON.stringify([removal, m?.region]);
  if (b.cut?.key !== key) b.cut = { key, img: remove(b, s, removal, m), touched: null };
  if (!edits.length) return b.cut.img;
  const touchedKey = JSON.stringify(edits);
  if (b.cut.touched?.key !== touchedKey) {
    // An edit keeps the action it had when made, even if the cut beneath it changes later.
    actions = edits.map((e, i) => (actions[i] && where(actions[i]) === where(e) ? actions[i] : { ...e }));
    b.cut.touched = { key: touchedKey, img: touchUp(b.img, b.cut.img, actions, s.crop) };
  }
  return b.cut.touched.img;
}

/**
 * @param {Base} b
 * @param {RenderSettings} s
 * @param {{ method: import('./defaults.js').Method, amount: number }} removal
 * @param {Mask | null} m the mask for Advanced removal
 */
function remove(b, s, { method, amount }, m) {
  const w = b.img.width;
  if (method === 'simple') {
    b.flood ??= floodLevels(b.img);
    return knockout(b.img, b.flood, amount, gapFor(b.flood, w, s.crop, amount));
  }
  const mask = /** @type {Mask} */ (m);
  const shift = ((amount - CUTOFF) / CUTOFF) * SHIFT_RANGE;
  const alpha = sampleMask(mask, s.crop, w, shift);
  const src = /** @type {Img} */ (source);
  extendAlpha(alpha, s.crop, w, src.width, src.height);
  // About one mask cell, in pixels of the cropped image.
  const cell = (w * (mask.region.x1 - mask.region.x0)) / (s.crop.size * mask.width);
  return matte(b.img, alpha, cell);
}

/** @param {RenderSettings} s */
function render(s) {
  const cut = cutOf(cropped(s.crop), s);
  const after = finish(resampleArea(cut, s.size), s, s.size, cut);
  return { after, cut };
}

/** Asks for the mask the newest render needs, once a mask for an earlier source is done with. */
function askAgain() {
  if (latest?.settings.knockout?.method === 'advanced') wantMask(latest.settings);
}

/** @param {number} id the generation the mask was asked for */
function failed(id) {
  asked = null;
  if (id !== generation) return askAgain();
  maskFailed = true;
  post({ type: 'model', state: 'failed' });
}

/**
 * Asks for the next mask Advanced removal needs: the whole source's first, then, once the crop
 * has settled, the crop's own if it needs one and no earlier crop pass serves it.
 * @param {RenderSettings} s
 */
function wantMask(s) {
  if (asked) {
    // The model is still busy with an earlier image; this one's turn comes after.
    if (asked.id !== generation) post({ type: 'model', state: 'loading' });
    return;
  }
  if (maskFailed) return;
  if (!whole) requestMask(null);
  else if (s.settled && needsCropPass(s.crop) && !crops.some((m) => serves(m.region, s.crop))) {
    requestMask(passRegion(s.crop));
  }
}

/**
 * Keeps a mask the segmentation worker returned, and tells the page what it found.
 * @param {Mask} m
 * @param {boolean} isCrop whether it is a crop's pass
 */
function onMask(m, isCrop) {
  const src = /** @type {Img} */ (source);
  const fit = maskCrop(m, src.width, src.height);
  const pass = { ...m, empty: !fit };
  if (isCrop) crops = [pass, ...crops].slice(0, CROP_PASSES_KEPT);
  else whole = pass;
  if (!isCrop && fit) post({ type: 'autofit', crop: fit });
  // Finding nothing in the whole source is only final once the crop's own pass agrees.
  if (fit || !whole?.empty) post({ type: 'model', state: 'done' });
  else if (isCrop) post({ type: 'model', state: 'empty' });
}

/**
 * Asks the segmentation worker, started on first use, for the mask of a region of the source.
 * @param {Box | null} region a crop's, or null for the whole source
 */
function requestMask(region) {
  if (!segmenter) {
    segmenter = new Worker(new URL('./segment-worker.js', import.meta.url), { type: 'module' });
    segmenter.onmessage = ({ data: msg }) => {
      switch (msg.type) {
        case 'progress':
          post({ type: 'model', state: 'download', percent: msg.percent, bytes: msg.bytes });
          break;
        case 'running':
          post({ type: 'model', state: 'running' });
          break;
        case 'mask': {
          const { region, crop } = /** @type {NonNullable<typeof asked>} */ (asked);
          asked = null;
          if (msg.id !== generation) {
            askAgain();
            break;
          }
          onMask({ width: msg.width, height: msg.height, logits: msg.logits, region }, crop);
          if (latest) {
            pending = latest;
            if (!rendering) pump();
          }
          break;
        }
        case 'error':
          failed(msg.id);
          break;
      }
    };
    // A worker that can't start, or is killed for using too much memory, never replies.
    segmenter.onerror = (e) => {
      e.preventDefault();
      segmenter?.terminate();
      segmenter = null;
      failed(generation);
    };
  }
  const src = /** @type {Img} */ (source);
  const r = region ?? { x0: 0, y0: 0, x1: src.width, y1: src.height };
  asked = { id: generation, region: r, crop: !!region };
  const img = region ? cropImage(src, { x: r.x0, y: r.y0, size: r.x1 - r.x0 }) : src;
  const { data, width, height } = resampleArea(img, SEGMENT_SIZE, SEGMENT_SIZE);
  segmenter.postMessage({ id: generation, width, height, data }, [data.buffer]);
  post({ type: 'model', state: 'loading' });
}

/**
 * Sends the page the automatic values of the fixes measured on the settled crop, whenever what
 * they are measured on changes. Advanced removal's are measured once its mask is there.
 * @param {RenderSettings} s
 */
function measure(s) {
  const ko = s.knockout;
  const m = ko?.method === 'advanced' ? maskFor(s.crop) : null;
  if (ko?.method === 'advanced' && !m) return;
  const key = JSON.stringify([generation, s.crop, ko, m?.region]);
  if (key === measured) return;
  measured = key;
  const b = cropped(s.crop);
  const cut = cutOf(b, s);
  const tolerance =
    ko?.method === 'simple' && b.flood ? autoTolerance(b.flood.levels, KNOCKOUT_TOLERANCE, AUTO_TOLERANCE_MAX) : undefined;
  post({ type: 'auto', crop: s.crop, tolerance, ...autoFixes(b.img, cut, { size: s.crop.size, scene }) });
}

/**
 * Sends the page the crop that frames what background removal leaves of `region`, if it leaves
 * anything.
 * @param {Crop} region
 * @param {RenderSettings} s
 */
function fitWithin(region, s) {
  if (!s.knockout || (s.knockout.method === 'advanced' && !maskFor(region))) return;
  const r = { ...s, crop: region };
  const b = base?.key === JSON.stringify([generation, region]) ? base : baseOf(region);
  const src = /** @type {Img} */ (source);
  const crop = cutCrop(cutOf(b, r), region, src.width, src.height);
  if (crop) post({ type: 'fit', region, crop });
}

/**
 * Correct colors, Brightness, Structure and Sharpness, with radii relative to the output size, so
 * a larger view of the crop looks like the output enlarged.
 * @param {Img} img
 * @param {RenderSettings} s
 * @param {number} size the size img is drawn at
 * @param {Img} cut the cut img is drawn from, whose colour cast is corrected
 */
function finish(img, s, size, cut) {
  if (s.color) {
    let gains = casts.get(cut);
    if (!gains) casts.set(cut, (gains = measureCast(cut, scene).gains));
    img = balance(img, gains, s.color);
  }
  if (s.tone) img = applyTone(img, toneCurve(s.tone));
  if (s.local) img = unsharp(img, 0.18 * size, s.local);
  if (s.sharpen) img = unsharp(img, (0.8 * size) / s.size, s.sharpen);
  return img;
}

/**
 * The crop with the fixes applied, at the size the crop box shows it.
 * @param {Img} cut cropped source after background removal
 * @param {RenderSettings} s
 */
function renderView(cut, s) {
  const size = Math.min(cut.width, s.view);
  return finish(size < cut.width ? resampleArea(cut, size) : cut, s, size, cut);
}

/** @param {Img} img */
function encodePng({ width, height, data }) {
  const canvas = new OffscreenCanvas(width, height);
  // A GPU canvas, the default, encodes blank on some setups.
  const ctx = /** @type {OffscreenCanvasRenderingContext2D} */ (canvas.getContext('2d', { willReadFrequently: true }));
  ctx.putImageData(new ImageData(data, width, height), 0, 0);
  return canvas.convertToBlob({ type: 'image/png' });
}

/**
 * The pixels of a decoded image, as the canvas hands them over.
 * @param {ImageBitmap} bitmap
 */
function readBitmap(bitmap) {
  const { width, height } = bitmap;
  const ctx = /** @type {OffscreenCanvasRenderingContext2D} */ (
    new OffscreenCanvas(width, height).getContext('2d', { willReadFrequently: true })
  );
  ctx.drawImage(bitmap, 0, 0);
  bitmap.close();
  return ctx.getImageData(0, 0, width, height).data;
}

/** @param {ImageBitmap} bitmap */
async function onSource(bitmap) {
  const { width, height } = bitmap;
  const data = readBitmap(bitmap);
  source = { width, height, data };
  generation++;
  base = output = latest = fitWanted = null;
  gap = whole = null;
  crops = [];
  maskFailed = false;
  actions = [];
  view = '';

  const analysis = analyze(source);
  scene = sceneOf(source, analysis);
  const crop = autoFitCrop(source, analysis);
  const b = cropped(crop);
  let tolerance = KNOCKOUT_TOLERANCE, sample = b.img;
  if (!analysis.transparent && analysis.borderUniform) {
    b.flood = floodLevels(b.img);
    tolerance = autoTolerance(b.flood.levels, KNOCKOUT_TOLERANCE, AUTO_TOLERANCE_MAX);
    const g = gapFor(b.flood, b.img.width, crop, tolerance);
    sample = knockout(b.img, b.flood, tolerance, g);
  }
  post({
    type: 'defaults',
    crop,
    transparent: analysis.transparent,
    fixes: fixDefaults(analysis, { crop: b.img, cut: sample, tolerance, size: crop.size, scene }),
  });
}

// Renders are coalesced: while one is in progress, only the newest request waits.
/** @type {{ seq: number, settings: RenderSettings } | null} */
let pending = null;
/**
 * The newest render request, to repeat when the segmentation model's mask arrives.
 * @type {{ seq: number, settings: RenderSettings } | null}
 */
let latest = null;
let rendering = false;

async function pump() {
  rendering = true;
  while (pending) {
    try {
      await renderNext();
    } catch (e) {
      post({ type: 'error', message: String(e) });
    }
  }
  rendering = false;
}

/** Renders the pending request. Results for an image replaced meanwhile are dropped. */
async function renderNext() {
  const gen = generation;
  const { seq, settings } = /** @type {NonNullable<typeof pending>} */ (pending);
  pending = null;
  const { crop, size, knockout, color, tone, local, sharpen } = settings;
  if (knockout?.method === 'advanced') wantMask(settings);
  const m = knockout?.method === 'advanced' ? maskFor(crop) : null;
  const rough = knockout?.method === 'advanced' && !m;
  const key = JSON.stringify([generation, crop, size, knockout, m?.region, color, tone, local, sharpen]);
  let cut = null;
  if (output?.key !== key) {
    const r = render(settings);
    cut = r.cut;
    const afterPng = await encodePng(r.after);
    if (gen !== generation) return;
    output = { key, seq, after: r.after };
    post({ type: 'png', seq, after: afterPng });
  } else {
    post({ type: 'unchanged', seq });
  }
  if (settings.avif) scheduleAvif(seq, settings);

  // The larger crop box view waits until no newer render is queued, so dragging a slider
  // keeps the true-size previews current.
  await new Promise((resolve) => setTimeout(resolve));
  if (pending || gen !== generation) return;
  const viewKey = JSON.stringify([key, settings.view]);
  if (settings.view && view !== viewKey) {
    const from = cut ?? cutOf(cropped(crop), settings);
    const v = renderView(from, settings);
    view = viewKey;
    // Raw pixels rather than an ImageBitmap, which Firefox sometimes hands over as BGRA, swapping
    // red and blue. The view may be the cached cut itself, which must not be transferred away.
    const data = v === from ? v.data.slice() : v.data;
    post({ type: 'view', seq, crop, rough, width: v.width, height: v.height, data }, [data.buffer]);
  }
  if (settings.settled) measure(settings);
  if (fitWanted) {
    const region = fitWanted;
    fitWanted = null;
    fitWithin(region, settings);
  }
}

/** @type {MessagePort | null} */
let avifPort = null;
/** The encode in progress; pumpAvif runs one at a time. @type {{ resolve: (b: Blob) => void, reject: () => void } | null} */
let encoding = null;

/**
 * @param {Img} img
 * @param {number} quality
 * @returns {Promise<Blob>}
 */
function encodeAvif(img, quality) {
  return new Promise((resolve, reject) => {
    encoding = { resolve, reject };
    const data = img.data.slice();
    /** @type {MessagePort} */ (avifPort).postMessage({ width: img.width, height: img.height, data, quality }, [data.buffer]);
  });
}

/** @type {ReturnType<typeof setTimeout> | undefined} */
let avifTimer;
/** @type {{ seq: number, settings: RenderSettings } | null} */
let avifWanted = null;
let avifBusy = false;
/** @type {{ key: string, after: Blob } | null} */
let avifDone = null;

/**
 * @param {number} seq
 * @param {RenderSettings} settings
 */
function scheduleAvif(seq, settings) {
  clearTimeout(avifTimer);
  avifTimer = setTimeout(() => {
    avifWanted = { seq, settings };
    if (!avifBusy) pumpAvif();
  }, AVIF_DELAY);
}

// Only one encode runs at a time, and results for anything but the newest render are dropped.
async function pumpAvif() {
  avifBusy = true;
  while (avifWanted && output) {
    const { seq, settings } = avifWanted;
    avifWanted = null;
    const { key: pixels, seq: pixelSeq, after } = output;
    const key = JSON.stringify([pixels, settings.quality]);
    try {
      if (avifDone?.key !== key) {
        avifDone = { key, after: await encodeAvif(after, settings.quality) };
      }
      if (seq === latest?.seq) post({ type: 'avif', seq, pixelSeq, blob: avifDone.after });
    } catch {
      post({ type: 'avif-error' });
    }
  }
  avifBusy = false;
}

self.onmessage = ({ data: msg }) => {
  switch (msg.type) {
    case 'port':
      avifPort = msg.port;
      /** @type {MessagePort} */ (avifPort).onmessage = ({ data }) => {
        if (data.bytes) encoding?.resolve(new Blob([data.bytes], { type: 'image/avif' }));
        else encoding?.reject();
        encoding = null;
      };
      break;
    case 'source':
      onSource(msg.bitmap).catch((e) => post({ type: 'error', message: e.message }));
      break;
    case 'retry':
      maskFailed = false;
      break;
    case 'edits':
      // The page's Touch up edits with the action each took when first applied, to keep it.
      post({
        type: 'edits',
        edits: msg.edits.map((/** @type {Edit} */ e, /** @type {number} */ i) =>
          actions[i] && where(actions[i]) === where(e) ? actions[i] : e,
        ),
      });
      break;
    case 'render':
      pending = latest = { seq: msg.seq, settings: msg.settings };
      if (msg.fit) fitWanted = msg.fit;
      if (!rendering) pump();
      break;
  }
};

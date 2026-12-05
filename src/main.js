// @ts-check
import { createCropUI } from './crop-ui.js';
import { gpuAdapter } from './gpu.js';
import { createPreview } from './preview.js';
import { applyAuto, formatFor, kb, loadPrefs, loadWork, renderSettings, savePrefs, saveWork } from './state.js';
import { convertName, nameFromFile, sanitizeName, TARGETS } from './targets.js';

/** @typedef {import('./state.js').Settings} Settings */
/** @typedef {import('./state.js').Work} Work */
/** @typedef {import('./pipeline/touchup.js').Edit} Edit */
/** @typedef {import('./defaults.js').Fixes} Fixes */
/** @typedef {import('./defaults.js').Method} Method */
/** @typedef {import('./pipeline/crop.js').Crop} Crop */
/** @typedef {import('./targets.js').Format} Format */
/** @typedef {import('./targets.js').TargetId} TargetId */
/** @typedef {{ seq: number, after: Blob, url: string }} PngOutput */
/** @typedef {{ seq: number, pixelSeq: number, after: Blob, url: string }} AvifOutput */

const MAX_EDGE = 2048;
const SVG_EDGE = 1024;
const SHARPEN_ON = 0.3;
const SHARPEN_ON_JPEG = 0.15;
const READ_ERROR = 'Couldn’t read that file. Try PNG, JPEG or WebP.';
const GAMMA_MIN = 0.3, GAMMA_MAX = 3;
/** The segmentation model and its runtime, uncompressed, which take 75 or 88 MB depending on the runtime. */
const MODEL_SIZE = 'about 80 MB';
const MODEL_FAILED = 'Couldn’t load the photo model, so the Drawing cut is used. Choose Photo to try again.';
const NO_SUBJECT = 'No clear subject found, so the background is kept.';
const ROUGH = 'Rough cut until it’s ready.';
const MODEL_CRASHED = 'The photo model crashed the page last time, so the Drawing cut is used. Choose Photo to try again.';
const SAVE_DATA = `Data Saver is on, so the photo model (${MODEL_SIZE}) isn’t downloaded until you tick Remove background.`;
/** The network connection, where the browser reports it. */
const connection = /** @type {{ connection?: { effectiveType?: string, saveData?: boolean } }} */ (navigator).connection;
const saveData = connection?.saveData === true;
/**
 * The service worker makes the page cross-origin isolated, so the segmentation model can run on
 * several threads, but only from the next load. Squint reloads once a tab to get there: on the
 * first visit while nothing is open, or, keeping the work, when Advanced removal is first needed.
 * ISOLATING, in session storage, marks that reload as tried; UNISOLATED, in local storage, marks a
 * browser where the reload didn't isolate the page.
 */
const ISOLATING = 'squint.isolating', UNISOLATED = 'squint.unisolated';

/** @param {string} id */
const $ = (id) => /** @type {HTMLElement} */ (document.getElementById(id));
/** Runs `fn` on browser storage, which may be unavailable. @template T @param {() => T} fn */
const stored = (fn) => {
  try {
    return fn();
  } catch {
    return null;
  }
};
const idle = window.requestIdleCallback ?? ((/** @type {() => void} */ cb) => setTimeout(cb, 200));
/** @param {string} id */
const input = (id) => /** @type {HTMLInputElement} */ (document.getElementById(id));

const stage = $('stage');
const note = $('note');
const fileInput = input('file');
const autoFit = input('autofit');
const nameInput = input('name');
const targetSelect = /** @type {HTMLSelectElement} */ ($('target'));
const formatRows = /** @type {HTMLTableSectionElement} */ ($('formats'));
const summary = $('summary');
const qualityRow = $('quality-row');
const qualityField = /** @type {HTMLInputElement} */ (qualityRow.querySelector('input.v'));
const quality = input('quality');
const download = /** @type {HTMLButtonElement} */ ($('download'));
const copy = /** @type {HTMLButtonElement} */ ($('copy'));
const outImg = /** @type {HTMLImageElement} */ ($('out'));
const announce = $('announce');

// ---------------------------------------------------------------------------------------------
// State

const prefs = loadPrefs();
/** @type {Settings | null} */
let settings = null;
/** Automatic defaults for the current image, for Auto-fit and Reset. @type {{ crop: Crop, fixes: Fixes } | null} */
let defaults = null;
let transparent = false;
let jpeg = false;
let seq = 0;
/** The newest render the worker has finished, whether or not its pixels changed. */
let rendered = 0;
/** @type {PngOutput | null} */
let png = null;
/** @type {AvifOutput | null} */
let avif = null;
let avifPending = false;
let avifFailed = false;
/** @type {'loading' | 'ready' | 'failed'} */
let encoder = 'loading';
let warmed = false;
/**
 * The segmentation model's progress on the current image.
 * @type {'idle' | 'loading' | 'download' | 'running' | 'done' | 'empty' | 'failed'}
 */
let model = 'idle';
let modelPercent = 0;
/** The size of its download, uncompressed, once known. */
let modelBytes = 0;
let touching = false;
/** The file the current image was opened from. @type {File | null} */
let sourceFile = null;
/** Settings saved before a reload, waiting for their image's defaults. @type {Settings | null} */
let restoring = null;
/**
 * Whether the photo model can run here. Every browser on iPhone and iPad is Safari underneath, whose
 * tabs run out of memory starting it, crashing the page; iPads ask for desktop pages as Macs.
 */
const photoWorks = !/iPad|iPhone|iPod/.test(navigator.userAgent) && !(/Macintosh/.test(navigator.userAgent) && navigator.maxTouchPoints > 1);
/** In local storage while the photo model loads or runs, so it is still there after it crashes the page. */
const MODEL_RUNNING = 'squint.model-running';
/** Whether the photo model crashed the page last time, so the first image, likely the same one restored, doesn't use it. */
let modelCrashed = !!stored(() => localStorage.getItem(MODEL_RUNNING));
stored(() => localStorage.removeItem(MODEL_RUNNING));
/** Waiting for the worker's replies with Touch up edits as first applied, in order. @type {((edits: Edit[]) => void)[]} */
const editsWanted = [];
if (!photoWorks) {
  const photo = /** @type {HTMLElement} */ (document.querySelector('input[name=method][value=advanced]')?.parentElement);
  photo.title = 'Photo removal needs more memory than iPhone and iPad give a page';
}
/** The work the image last opened replaced, while it can still be brought back. @type {Work | null} */
let replaced = null;
/** Whether the page is reloading, after which nothing more is rendered. */
let reloading = false;
/** The automatic values of the fixes last measured on a crop. @type {import('./state.js').AutoValues | null} */
let measured = null;

/** @param {Crop} a @param {Crop} b */
const sameCrop = (a, b) => a.x === b.x && a.y === b.y && a.size === b.size;

// ---------------------------------------------------------------------------------------------
// Workers

const worker = new Worker(new URL('./worker.js', import.meta.url), { type: 'module' });
const avifWorker = new Worker(new URL('./avif-worker.js', import.meta.url), { type: 'module' });
{
  const { port1, port2 } = new MessageChannel();
  avifWorker.postMessage({ type: 'port', port: port1 }, [port1]);
  worker.postMessage({ type: 'port', port: port2 }, [port2]);
}

avifWorker.onmessage = (/** @type {MessageEvent} */ { data }) => {
  encoder = data.type === 'ready' ? 'ready' : 'failed';
  updateExport();
};

worker.onerror = (/** @type {ErrorEvent} */ e) => showNote(`Something went wrong: ${e.message}`, 8000);
worker.onmessage = (/** @type {MessageEvent} */ { data: msg }) => {
  switch (msg.type) {
    case 'defaults':
      restored();
      defaults = { crop: msg.crop, fixes: msg.fixes };
      transparent = msg.transparent;
      model = 'idle';
      measured = null;
      for (const ko of [msg.fixes.knockout, restoring?.knockout]) {
        if (ko?.method !== 'advanced' || (photoWorks && !modelCrashed)) continue;
        ko.method = 'simple';
        if (modelCrashed) showNote(MODEL_CRASHED, 10000);
      }
      modelCrashed = false;
      if (restoring) {
        useSettings(restoring);
        restoring = null;
      } else {
        const ko = msg.fixes.knockout;
        const held = saveData && ko.on && ko.method === 'advanced';
        if (held) ko.on = false;
        resetSettings();
        if (held) showNote(SAVE_DATA, 10000);
      }
      warmEncoder();
      break;
    case 'edits':
      editsWanted.shift()?.(msg.edits);
      break;
    case 'model':
      model = msg.state;
      stored(() =>
        ['loading', 'download', 'running'].includes(model)
          ? localStorage.setItem(MODEL_RUNNING, '1')
          : localStorage.removeItem(MODEL_RUNNING),
      );
      modelPercent = msg.percent ?? modelPercent;
      modelBytes = msg.bytes ?? modelBytes;
      syncFixes();
      // Rather than leave a blank emoji, fall back to what can still be done.
      // Reset keeps the fallback too; choosing Advanced again retries the model.
      if ((model === 'failed' || model === 'empty') && settings?.knockout.method === 'advanced') {
        for (const ko of [settings.knockout, defaults?.fixes.knockout]) {
          if (!ko) continue;
          if (model === 'failed') ko.method = 'simple';
          else ko.on = false;
        }
        syncFixes();
        render();
        showNote(model === 'failed' ? MODEL_FAILED : NO_SUBJECT, 8000);
      }
      if (model === 'done' && settings?.autoFit && settings.region) render(true);
      updateExport();
      break;
    case 'error':
      showNote(`Something went wrong: ${msg.message}`, 8000);
      break;
    case 'autofit':
      if (!defaults) return;
      defaults.crop = msg.crop;
      // Auto-fit after a crop by hand fits within that crop instead.
      if (!settings?.autoFit || settings.region) return;
      settings.crop = { ...msg.crop };
      cropUI.setCrop(settings.crop);
      render();
      break;
    case 'auto':
      measured = msg;
      if (!settings || !sameCrop(msg.crop, settings.crop) || !applyAuto(settings, msg)) return;
      syncFixes();
      render();
      break;
    case 'fit':
      if (!settings?.autoFit || !settings.region || !sameCrop(msg.region, settings.region)) return;
      if (sameCrop(msg.crop, settings.crop)) return;
      settings.crop = { ...msg.crop };
      cropUI.setCrop(settings.crop);
      render();
      break;
    case 'png':
      // A render is repeated, with the same number, when the segmentation model's mask arrives;
      // the AVIF of its earlier pixels no longer matches.
      if (msg.seq < (png?.seq ?? 0) || msg.seq <= opened) return;
      if (msg.seq === png?.seq) {
        revoke(avif?.url);
        avif = null;
      }
      rendered = Math.max(rendered, msg.seq);
      revoke(png?.url);
      png = { seq: msg.seq, after: msg.after, url: URL.createObjectURL(msg.after) };
      updateOutputs();
      break;
    case 'unchanged':
      rendered = Math.max(rendered, msg.seq);
      updateExport();
      if (msg.seq >= liveSeq) liveDone();
      break;
    case 'avif':
      if (msg.seq !== seq) return;
      revoke(avif?.url);
      avif = { seq: msg.seq, pixelSeq: msg.pixelSeq, after: msg.blob, url: URL.createObjectURL(msg.blob) };
      avifPending = false;
      avifFailed = false;
      updateOutputs();
      break;
    case 'view':
      // A view from before the last Touch up edit would hide the stroke drawn for it meanwhile.
      if (settings && msg.seq >= edited) cropUI.setView(new ImageData(msg.data, msg.width, msg.height), msg.crop, msg.rough);
      if (msg.seq >= liveSeq) liveDone();
      break;
    case 'avif-error':
      avifPending = false;
      avifFailed = true;
      updateExport();
      break;
  }
};

/** @param {string | undefined} url */
function revoke(url) {
  if (url) URL.revokeObjectURL(url);
}

function warmEncoder() {
  if (warmed || !settings || !TARGETS[prefs.target].formats.includes('avif')) return;
  warmed = true;
  idle(() => avifWorker.postMessage({ type: 'warm' }));
}

/**
 * @param {boolean} [refit] whether Auto-fit, after a crop by hand, should fit within that crop
 *   again: when it is ticked, or background removal is changed or finishes
 */
function render(refit = false) {
  if (!settings || reloading) return;
  autosave();
  if (needsModel() && model === 'idle' && canIsolate() && navigator.serviceWorker?.controller) {
    isolate();
    return;
  }
  const s = renderSettings(settings, prefs, transparent, cropUI.viewSize(), cropUI.settled());
  const fit = refit && settings.autoFit && s.knockout ? settings.region : null;
  seq++;
  avifPending = s.avif;
  worker.postMessage({ type: 'render', seq, settings: s, fit });
  updateExport();
}

/** Asks for the crop box view at its new size. The output is unchanged, so Download stays ready. */
function resizeView() {
  if (!settings || reloading) return;
  const s = renderSettings(settings, prefs, transparent, cropUI.viewSize(), cropUI.settled());
  seq++;
  worker.postMessage({ type: 'render', seq, settings: s, fit: null });
}

// ---------------------------------------------------------------------------------------------
// Opening images

/** @param {File} file */
async function rasterizeSvg(file) {
  const url = URL.createObjectURL(file);
  try {
    const img = new Image();
    img.src = url;
    await img.decode();
    const w = img.naturalWidth || SVG_EDGE, h = img.naturalHeight || SVG_EDGE;
    const k = SVG_EDGE / Math.max(w, h);
    const canvas = new OffscreenCanvas(Math.max(1, Math.round(w * k)), Math.max(1, Math.round(h * k)));
    // Drawn on the CPU, as the worker reads the bitmap back, which some setups' GPU canvases can't.
    /** @type {OffscreenCanvasRenderingContext2D} */ (canvas.getContext('2d', { willReadFrequently: true })).drawImage(
      img, 0, 0, canvas.width, canvas.height,
    );
    return canvas.transferToImageBitmap();
  } finally {
    URL.revokeObjectURL(url);
  }
}

/** @param {File} file */
async function decode(file) {
  let bitmap;
  if (file.type === 'image/svg+xml' || /\.svg$/i.test(file.name)) {
    bitmap = await rasterizeSvg(file);
  } else {
    try {
      bitmap = await createImageBitmap(file, { imageOrientation: 'from-image' });
    } catch (e) {
      // Browsers that predate 'from-image' reject the option itself; they apply EXIF anyway.
      if (!(e instanceof TypeError)) throw e;
      bitmap = await createImageBitmap(file);
    }
  }
  const long = Math.max(bitmap.width, bitmap.height);
  if (long > MAX_EDGE) {
    const k = MAX_EDGE / long;
    const small = await createImageBitmap(bitmap, {
      resizeWidth: Math.max(1, Math.round(bitmap.width * k)),
      resizeHeight: Math.max(1, Math.round(bitmap.height * k)),
      resizeQuality: 'high',
    });
    bitmap.close();
    bitmap = small;
  }
  return bitmap;
}

/** @type {ReturnType<typeof setTimeout> | undefined} */
let noteTimer;
let noteText = '';
const undoImage = Object.assign(document.createElement('button'), { type: 'button', className: 'link', textContent: 'Undo new image' });
/**
 * @param {string} text
 * @param {number} [ms] clear after this long
 */
function showNote(text, ms) {
  clearTimeout(noteTimer);
  noteText = text;
  // Bringing back a replaced image is offered beside whatever else the note says.
  note.replaceChildren(...(text ? [text, ' '] : []), ...(replaced ? [undoImage] : []));
  if (ms) noteTimer = setTimeout(() => showNote(''), ms);
}

/** How long Undo new image is offered for. */
const UNDO_MS = 15000;
/** @type {ReturnType<typeof setTimeout> | undefined} */
let undoTimer;
/** @param {Work | null} work the work an image just opened replaced, or null to stop offering it */
function offerUndo(work) {
  clearTimeout(undoTimer);
  replaced = work;
  if (work) undoTimer = setTimeout(() => offerUndo(null), UNDO_MS);
  showNote(noteText);
}

function undoReplace() {
  if (replaced) open(replaced.file, replaced);
}
undoImage.addEventListener('click', undoReplace);

/** Increments with each file opened, so a slow decode never replaces a newer file. */
let opening = 0;
/** The render count when the current image was opened; results from before it are dropped. */
let opened = 0;
/** Whether the file picker has been opened. */
let picked = false;

/**
 * @param {File} file
 * @param {Work} [work] the work to restore, if the file is opened again
 */
async function open(file, work) {
  const id = ++opening;
  let bitmap, previous;
  try {
    bitmap = await decode(file);
    if (!bitmap.width || !bitmap.height) throw new Error('Empty image');
    previous = await currentWork();
  } catch {
    if (id === opening) showNote(READ_ERROR, 5000);
    return;
  }
  if (id !== opening) {
    bitmap.close();
    return;
  }
  setTouch(false);
  cropUI.setSource(bitmap);
  sourceFile = file;
  restoring = work?.settings ?? null;
  jpeg = file.type === 'image/jpeg';
  nameInput.value = work?.name ?? nameFromFile(file.name || 'emoji', prefs.target);
  sizeName();
  settings = null;
  syncFixes();
  offerUndo(previous);
  showNote(file.type === 'image/gif' ? 'GIF: using the first frame.' : '');
  opened = seq;
  revoke(png?.url);
  revoke(avif?.url);
  png = avif = null;
  outImg.removeAttribute('src');
  preview.clear();
  updateExport();
  worker.postMessage({ type: 'source', bitmap }, [bitmap]);
}

fileInput.addEventListener('change', () => {
  const file = fileInput.files?.[0];
  fileInput.value = '';
  if (file) open(file);
});
const pick = () => {
  picked = true;
  fileInput.click();
};
// The empty stage's Open image button needs no handler: its click reaches the stage, which picks.
$('replace').addEventListener('click', pick);
document.addEventListener('keydown', (e) => {
  if (!(e.ctrlKey || e.metaKey) || e.altKey || e.shiftKey) return;
  const key = e.key.toLowerCase();
  if (key === 'o') pick();
  // Touch up undoes its own edits, and text fields their typing; elsewhere undo brings back an image
  // just replaced.
  else if (key === 'z' && replaced && !touching && !(e.target instanceof HTMLInputElement && e.target.type === 'text')) undoReplace();
  else return;
  e.preventDefault();
});

document.addEventListener('paste', (e) => {
  const file = [...(e.clipboardData?.files ?? [])].find((f) => f.type.startsWith('image/'));
  if (!file) return;
  e.preventDefault();
  open(file);
});

document.addEventListener('dragover', (e) => {
  if (!e.dataTransfer?.types.includes('Files')) return;
  e.preventDefault();
  stage.classList.add('drag');
});
document.addEventListener('dragleave', (e) => {
  if (!e.relatedTarget) stage.classList.remove('drag');
});
document.addEventListener('drop', (e) => {
  e.preventDefault();
  stage.classList.remove('drag');
  const file = e.dataTransfer?.files[0];
  if (file) open(file);
});

// ---------------------------------------------------------------------------------------------
// Crop

const cropUI = createCropUI({
  stage,
  onPick: pick,
  onResize: resizeView,
  onSettle: render,
  onTouch(p) {
    edit({ x: Math.round(p.x), y: Math.round(p.y) });
  },
  onArea: areaDrag,
  onStroke: edit,
  onChange(crop) {
    if (!settings) return;
    settings.crop = settings.region = crop;
    settings.autoFit = autoFit.checked = false;
    render();
  },
});

autoFit.addEventListener('change', () => {
  if (!settings || !defaults) return;
  settings.autoFit = autoFit.checked;
  if (!autoFit.checked) return;
  if (settings.region) {
    render(true);
    return;
  }
  settings.crop = { ...defaults.crop };
  cropUI.setCrop(settings.crop);
  render();
});

// ---------------------------------------------------------------------------------------------
// Fixes

const fix = {
  knockout: {
    on: input('knockout-on'),
    range: input('knockout'),
    methods: /** @type {HTMLInputElement[]} */ ([...document.querySelectorAll('input[name=method]')]),
  },
  color: { on: input('color-on'), range: input('color') },
  tone: { on: input('tone-on'), black: input('tone-black'), white: input('tone-white'), mid: input('tone-mid') },
  local: { on: input('local-on'), range: input('local') },
  sharpen: { on: input('sharpen-on'), range: input('sharpen') },
};

/** @param {HTMLElement} el */
const rowOf = (el) => /** @type {HTMLElement} */ (el.closest('.fix'));
/** The value field in an input's row. @param {HTMLElement} el */
const valOf = (el) => /** @type {HTMLInputElement} */ (rowOf(el).querySelector('.val'));
/** The value field being typed in, which keeps its text until it is committed. @type {HTMLInputElement | null} */
let editing = null;
/** @param {HTMLElement} el @param {string} text @param {boolean} disabled */
const setVal = (el, text, disabled) => {
  const field = valOf(el);
  field.disabled = disabled;
  if (field !== editing) field.value = text;
};

/** Lightness from 0 to 255 as a whole percentage. */
const percent = (/** @type {number} */ v) => Math.round((v / 255) * 100);

/** Midtone handle position between black (0) and white (1) for a gamma, as in Levels. */
const midOf = (/** @type {number} */ gamma) => 0.5 ** gamma;
const gammaOf = (/** @type {number} */ mid) =>
  Math.min(GAMMA_MAX, Math.max(GAMMA_MIN, Math.round((20 * Math.log(mid)) / Math.log(0.5)) / 20));

/**
 * The midtone input spans only the stretch of track between the black and white handles, so
 * its thumb always sits between them.
 * @param {number} black
 * @param {number} white
 */
function placeMid(black, white) {
  const { mid } = fix.tone;
  const lo = Number(mid.min) / 1000, hi = Number(mid.max) / 1000;
  const from = black + (white - black) * lo, to = black + (white - black) * hi;
  mid.style.left = `calc((100% - var(--thumb)) * ${from / 255})`;
  mid.style.width = `calc((100% - var(--thumb)) * ${(to - from) / 255} + var(--thumb))`;
}

/** Writes the settings to the Fixes controls. */
function syncFixes() {
  const s = settings;
  const none = !s;

  const ko = fix.knockout;
  const method = s?.knockout.method ?? 'simple';
  const simple = method === 'simple';
  ko.on.checked = !!s?.knockout.on && !transparent;
  ko.on.disabled = none || transparent;
  for (const el of ko.methods) {
    el.checked = el.value === method;
    el.disabled = none || transparent || (el.value === 'advanced' && !photoWorks);
  }
  // The slider shows the tolerance and cutoff doubled, so it runs from 0 to 100 like the others.
  const koValue = Math.round(2 * (s ? (simple ? s.knockout.tolerance : s.knockout.cutoff) : 12));
  ko.range.value = String(koValue);
  ko.range.disabled = !ko.on.checked;
  ko.range.setAttribute('aria-label', `Remove background ${simple ? 'tolerance' : 'cutoff'}`);
  setVal(ko.range, s && transparent ? '—' : String(koValue), ko.range.disabled);
  modelNote(!!s && !transparent && !simple, ko.on.checked);
  if (touching && !ko.on.checked) setTouch(false);
  else if (touching && !modelNoteShown) showNote(touchNote());
  touchButton.disabled = !ko.on.checked;
  touchButton.title = ko.on.checked ? TOUCH_TITLE : 'Touch up needs Remove background';
  syncUndo();

  const t = fix.tone;
  const tone = s?.tone ?? { on: false, black: 0, white: 255, gamma: 1 };
  t.on.checked = tone.on;
  t.on.disabled = none;
  t.black.value = String(tone.black);
  t.white.value = String(tone.white);
  t.mid.value = String(Math.round(midOf(tone.gamma) * 1000));
  const mid = percent(tone.black + (tone.white - tone.black) * midOf(tone.gamma));
  t.black.setAttribute('aria-valuetext', String(percent(tone.black)));
  t.white.setAttribute('aria-valuetext', String(percent(tone.white)));
  t.mid.setAttribute('aria-valuetext', String(mid));
  for (const el of [t.black, t.white, t.mid]) el.disabled = !tone.on;
  placeMid(tone.black, tone.white);
  setVal(t.mid, `${percent(tone.black)}·${mid}·${percent(tone.white)}`, !tone.on);

  for (const key of /** @type {const} */ (['color', 'local', 'sharpen'])) {
    const f = fix[key];
    f.on.checked = !!s?.[key].on;
    f.on.disabled = none;
    // The field shows the amount itself, which the slider rounds to its step.
    const amount = String(Math.round((s?.[key].amount ?? 0) * 100));
    f.range.value = amount;
    f.range.disabled = !f.on.checked;
    setVal(f.range, amount, f.range.disabled);
  }

  for (const f of Object.values(fix)) {
    rowOf(f.on).classList.toggle('off', !f.on.checked);
    rowOf(f.on).classList.toggle('na', f.on.disabled);
  }
  autoFit.checked = s ? s.autoFit : true;
}

const touchButton = /** @type {HTMLButtonElement} */ ($('touchup'));
const undoButton = /** @type {HTMLButtonElement} */ ($('undo'));
const TOUCH_TITLE = touchButton.title;
const brushSizes = /** @type {HTMLInputElement[]} */ ([...document.querySelectorAll('input[name=brush]')]);
const tools = /** @type {HTMLInputElement[]} */ ([...document.querySelectorAll('input[name=tool]')]);
const TOUCH_NOTES = matchMedia('(pointer: coarse)').matches
  ? { area: 'Tap or drag areas to toggle them. Pinch to zoom.', brush: 'Drag from empty to cut, else to fill. Pinch to zoom.' }
  : {
    area: 'Click or drag over areas to remove or restore them. Scroll to zoom.',
    brush: 'Drag from empty to cut, from the subject to fill. Scroll to zoom.',
  };
/** The render count when Touch up was last edited. */
let edited = 0;
/** The Area drag in progress, kept as the last edit while it goes. @type {import('./pipeline/touchup.js').AreaDrag | null} */
let liveEdit = null;
/** The render of it whose view hasn't come back yet, or Infinity, and whether it has moved since. */
let liveSeq = Infinity, liveMoved = false;

/** @returns {'area' | 'brush'} */
const tool = () => (tools.find((el) => el.checked)?.value === 'brush' ? 'brush' : 'area');
const touchNote = () => TOUCH_NOTES[tool()];

/** @param {boolean} on */
function setTouch(on) {
  touching = on;
  touchButton.textContent = on ? 'Done' : 'Touch up';
  touchButton.classList.toggle('on', on);
  // While touching up, New image and the crop's own tools give way to Touch up's.
  for (const el of [autoFit.parentElement, $('replace')]) /** @type {HTMLElement} */ (el).hidden = on;
  $('tool').hidden = !on;
  $('brush').hidden = !on || tool() !== 'brush';
  cropUI.setTouch(on);
  showNote(on ? touchNote() : '');
  syncUndo();
}

/** @param {'area' | 'brush'} next */
function setTool(next) {
  for (const el of tools) el.checked = el.value === next;
  $('brush').hidden = !touching || next !== 'brush';
  cropUI.setTool(next);
  if (touching && !modelNoteShown) showNote(touchNote());
}

function syncUndo() {
  undoButton.hidden = !touching;
  undoButton.disabled = !settings?.knockout.edits.length;
}

/** Renders a change to Touch up, after which views rendered before it are dropped. */
function renderEdit() {
  syncUndo();
  render();
  edited = seq;
}

/** @param {import('./pipeline/touchup.js').Edit} e */
function edit(e) {
  if (!settings) return;
  settings.knockout.edits = [...settings.knockout.edits, e];
  renderEdit();
}

/**
 * Shows an Area drag as it goes, as the last edit. Each render waits for the last one's view, so
 * the worker never falls behind and the crop box view keeps up.
 * @param {{ x: number, y: number }[] | null} points null if the drag was cancelled
 * @param {boolean} done
 */
function areaDrag(points, done) {
  if (!settings) return;
  const edits = settings.knockout.edits;
  const before = liveEdit && edits.at(-1) === liveEdit ? edits.slice(0, -1) : edits;
  const at = (/** @type {number} */ v) => Math.round(v * 10) / 10;
  /** @type {import('./pipeline/touchup.js').AreaDrag | null} */
  const e = points && { area: true, points: points.map((p) => ({ x: at(p.x), y: at(p.y) })) };
  settings.knockout.edits = e ? [...before, e] : before;
  liveEdit = done ? null : e;
  if (!done && liveSeq !== Infinity) {
    syncUndo();
    liveMoved = true;
    return;
  }
  renderEdit();
  liveSeq = done ? Infinity : seq;
  liveMoved = false;
}

/** The Area drag's render is in: renders the drag again if it has moved since. */
function liveDone() {
  liveSeq = Infinity;
  if (!liveMoved || !liveEdit) return;
  liveMoved = false;
  renderEdit();
  liveSeq = seq;
}

function undoTouch() {
  if (!settings?.knockout.edits.length) return;
  settings.knockout.edits = settings.knockout.edits.slice(0, -1);
  renderEdit();
}

/** @param {number} i index of the brush size */
function setBrush(i) {
  const el = brushSizes[Math.min(brushSizes.length - 1, Math.max(0, i))];
  el.checked = true;
  cropUI.setBrush(Number(el.value));
}

touchButton.addEventListener('click', () => setTouch(!touching));
for (const el of tools) el.addEventListener('change', () => setTool(tool()));
undoButton.addEventListener('click', undoTouch);
for (const el of brushSizes) el.addEventListener('change', () => cropUI.setBrush(Number(el.value)));
document.addEventListener('keydown', (e) => {
  if (!touching || !settings || help.open || e.target instanceof HTMLInputElement && e.target.type === 'text') return;
  const key = e.key.toLowerCase(), plain = !e.ctrlKey && !e.metaKey && !e.altKey;
  if (e.key === 'Escape') setTouch(false);
  else if (key === 'z' && (e.ctrlKey || e.metaKey) && settings.knockout.edits.length) undoTouch();
  else if (e.key === '[' || e.key === ']') setBrush(brushSizes.findIndex((el) => el.checked) + (e.key === ']' ? 1 : -1));
  else if (plain && (key === 'a' || key === 'b')) setTool(key === 'a' ? 'area' : 'brush');
  else if (plain && (key === '+' || key === '=')) cropUI.zoomBy(2);
  else if (plain && (key === '-' || key === '−' || key === '_')) cropUI.zoomBy(1 / 2);
  else if (plain && (key === '0' || key === 'f')) cropUI.fit();
  else return;
  e.preventDefault();
});

const modelBar = /** @type {HTMLProgressElement} */ ($('model-bar'));
let modelNoteShown = false;
/**
 * Shows the segmentation model's progress on the crop stage while Advanced removal waits for it.
 * @param {boolean} advanced
 * @param {boolean} on
 */
function modelNote(advanced, on) {
  const busy = advanced && on && (model === 'loading' || model === 'download' || model === 'running');
  modelBar.hidden = !busy;
  // Without a value the bar is indeterminate: the model's run has no progress to report.
  if (model === 'download') modelBar.value = modelPercent;
  else modelBar.removeAttribute('value');
  const text = !advanced
    ? ''
    : model === 'failed'
      ? 'Couldn’t load the photo model.'
      : model === 'empty' && on
        ? 'No clear subject found. Lower the cutoff to keep more.'
        : !busy
        ? ''
        : model === 'download'
          ? `Downloading the photo model (${Math.round(modelBytes / 1e6)} MB, once). ${ROUGH}`
          : `Finding the subject… ${ROUGH}`;
  // The bar shows the download's progress; the note, a live region, changes only when there is
  // something new to announce.
  if (text) {
    if (text !== noteText) showNote(text);
  } else if (modelNoteShown) showNote('');
  modelNoteShown = !!text;
}

/**
 * @template {HTMLInputElement | HTMLSelectElement} E
 * @param {E} el
 * @param {(s: Settings, el: E) => void} apply
 * @param {boolean} [refit] whether the change is to background removal
 */
function onFix(el, apply, refit = false) {
  el.addEventListener('input', () => {
    if (!settings) return;
    apply(settings, el);
    syncFixes();
    render(refit);
  });
}

/**
 * Lets a value be typed in its field: Enter, or leaving the field, commits it, and Escape puts
 * back the one in use, as does committing text that isn't a value.
 * @param {HTMLInputElement} field
 * @param {(text: string) => void} commit
 * @param {() => void} show writes the value in use to the field
 */
function onType(field, commit, show) {
  const done = () => {
    editing = null;
    show();
  };
  field.addEventListener('input', () => (editing = field));
  field.addEventListener('change', () => {
    editing = null;
    commit(field.value);
    show();
  });
  field.addEventListener('blur', done);
  field.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && editing === field) {
      e.stopPropagation();
      done();
    }
  });
}

/**
 * A whole number from 0 to 100 typed in a value field, or NaN if the text isn't a number.
 * @param {string} text
 */
const typed = (text) => {
  const m = /^\s*(\d+(?:\.\d*)?)\s*%?\s*$/.exec(text);
  return m ? Math.min(100, Math.round(Number(m[1]))) : NaN;
};

/**
 * Wires a fix's slider and its value field to one setting.
 * @param {HTMLInputElement} range
 * @param {(s: Settings, v: number) => void} set takes the value as shown, from 0 to 100
 * @param {boolean} [refit]
 */
function onValue(range, set, refit = false) {
  onFix(range, (s, el) => set(s, Number(el.value)), refit);
  onType(valOf(range), (text) => {
    const v = typed(text);
    if (!settings || Number.isNaN(v)) return;
    set(settings, v);
    syncFixes();
    render(refit);
  }, syncFixes);
}

onFix(fix.knockout.on, (s, el) => (s.knockout.on = el.checked), true);
onValue(fix.knockout.range, (s, v) => {
  if (s.knockout.method === 'simple') {
    s.knockout.tolerance = v / 2;
    s.auto.tolerance = false;
  } else s.knockout.cutoff = v / 2;
}, true);
for (const el of fix.knockout.methods) {
  // Choosing what the image is asks for its background removed.
  onFix(el, (s) => {
    s.knockout.method = /** @type {Method} */ (el.value);
    s.knockout.on = true;
    if (s.knockout.method === 'advanced' && model === 'failed') {
      model = 'idle';
      worker.postMessage({ type: 'retry' });
    }
  }, true);
}
onFix(fix.color.on, (s, el) => {
  s.color.on = el.checked;
  s.auto.colorOn = false;
});
onValue(fix.color.range, (s, v) => (s.color.amount = v / 100));
onFix(fix.tone.on, (s, el) => {
  s.tone.on = el.checked;
  s.auto.toneOn = false;
});
onFix(fix.tone.black, (s, el) => {
  s.tone.black = Math.min(Number(el.value), s.tone.white - 1);
  s.auto.tone = false;
});
onFix(fix.tone.white, (s, el) => {
  s.tone.white = Math.max(Number(el.value), s.tone.black + 1);
  s.auto.tone = false;
});
onFix(fix.tone.mid, (s, el) => {
  s.tone.gamma = gammaOf(Number(el.value) / 1000);
  s.auto.tone = false;
});
// Brightness takes its three values, black point, midtone and white point, between any separators.
onType(valOf(fix.tone.mid), (text) => {
  const v = (text.match(/\d+(?:\.\d*)?/g) ?? []).map((n) => Math.min(255, Math.round(Number(n) * 2.55)));
  if (!settings || v.length !== 3 || v[0] >= v[2]) return;
  const [black, mid, white] = v, t = fix.tone;
  const lo = Number(t.mid.min) / 1000, hi = Number(t.mid.max) / 1000;
  Object.assign(settings.tone, {
    black, white, gamma: gammaOf(Math.min(hi, Math.max(lo, (mid - black) / (white - black)))),
  });
  settings.auto.tone = false;
  syncFixes();
  render();
}, syncFixes);
onFix(fix.local.on, (s, el) => (s.local.on = el.checked));
onValue(fix.local.range, (s, v) => {
  s.local.amount = v / 100;
  s.auto.local = false;
});
onFix(fix.sharpen.on, (s, el) => {
  s.sharpen.on = el.checked;
  s.auto.sharpenOn = false;
  if (el.checked && s.sharpen.amount === 0) {
    s.sharpen.amount = jpeg ? SHARPEN_ON_JPEG : SHARPEN_ON;
    s.auto.sharpen = false;
  }
});
onValue(fix.sharpen.range, (s, v) => {
  s.sharpen.amount = v / 100;
  s.auto.sharpen = false;
});

/**
 * Moves the midtone by one gamma step, which a single step of its input may not reach.
 * @param {boolean} up towards white
 */
function stepMid(up) {
  if (!settings) return;
  const step = up ? -0.05 : 0.05;
  settings.tone.gamma = Math.min(GAMMA_MAX, Math.max(GAMMA_MIN, Math.round((settings.tone.gamma + step) * 20) / 20));
  settings.auto.tone = false;
  syncFixes();
  render();
}

fix.tone.mid.addEventListener('keydown', (e) => {
  const up = e.key === 'ArrowRight' || e.key === 'ArrowUp';
  if (!settings || (!up && e.key !== 'ArrowLeft' && e.key !== 'ArrowDown')) return;
  e.preventDefault();
  stepMid(up);
});

/** Pixels of scrolling, as a trackpad sends them, that move a slider one step. */
const WHEEL_STEP = 40;
/** @type {EventTarget | null} */
let wheeled = null;
let wheelPx = 0;
/**
 * The step a wheel event moves a slider by: 1 up or right, -1 down or left, or 0. A notch is one
 * step; a trackpad's many small events add up to one per WHEEL_STEP pixels, and no event moves
 * more than one step, so a fast swipe doesn't race to the end.
 * @param {WheelEvent} e
 * @param {EventTarget} el
 */
function wheelStep(e, el) {
  const d = Math.abs(e.deltaX) > Math.abs(e.deltaY) ? e.deltaX : -e.deltaY;
  // Lines and pages come a notch at a time.
  const px = e.deltaMode === WheelEvent.DOM_DELTA_PIXEL ? d : Math.sign(d) * WHEEL_STEP;
  if (el !== wheeled || Math.sign(px) !== Math.sign(wheelPx)) wheelPx = 0;
  wheeled = el;
  wheelPx += px;
  if (Math.abs(wheelPx) < WHEEL_STEP) return 0;
  const step = Math.sign(wheelPx);
  wheelPx = 0;
  return step;
}

/**
 * Moves a range input one step, as dragging it would.
 * @param {HTMLInputElement} el
 * @param {number} dir 1 or -1
 */
function nudge(el, dir) {
  const v = Math.min(Number(el.max), Math.max(Number(el.min), Number(el.value) + dir * (Number(el.step) || 1)));
  if (String(v) === el.value) return;
  el.value = String(v);
  el.dispatchEvent(new Event('input', { bubbles: true }));
  el.dispatchEvent(new Event('change', { bubbles: true }));
}

for (const el of [fix.knockout.range, fix.color.range, fix.local.range, fix.sharpen.range, quality]) {
  el.addEventListener('wheel', (e) => {
    if (el.disabled) return;
    e.preventDefault();
    const dir = wheelStep(e, el);
    if (dir) nudge(el, dir);
  }, { passive: false });
}

// The layered inputs take the pointer only on their handles, so a press elsewhere on the bar
// moves the nearest handle there and drags it, as a single range input would.
{
  const t = fix.tone;
  const levels = /** @type {HTMLElement} */ (t.black.parentElement);
  /** @type {HTMLInputElement | null} */
  let held = null;

  /** @param {MouseEvent} e */
  const valueAt = (e) => {
    const r = levels.getBoundingClientRect();
    const thumb = parseFloat(getComputedStyle(levels).getPropertyValue('--thumb'));
    return Math.min(255, Math.max(0, ((e.clientX - r.left - thumb / 2) / (r.width - thumb)) * 255));
  };

  /** @param {PointerEvent} e */
  const move = (e) => {
    if (!settings || !held) return;
    const tone = settings.tone, v = valueAt(e);
    if (held === t.black) tone.black = Math.min(Math.round(v), tone.white - 1);
    else if (held === t.white) tone.white = Math.max(Math.round(v), tone.black + 1);
    else {
      const lo = Number(t.mid.min) / 1000, hi = Number(t.mid.max) / 1000;
      tone.gamma = gammaOf(Math.min(hi, Math.max(lo, (v - tone.black) / (tone.white - tone.black))));
    }
    settings.auto.tone = false;
    syncFixes();
    render();
  };

  /**
   * The handle nearest the pointer.
   * @param {import('./pipeline/tone.js').Levels} tone
   * @param {MouseEvent} e
   */
  const nearest = ({ black, white, gamma }, e) => {
    const v = valueAt(e), mid = black + (white - black) * midOf(gamma);
    const near = [[t.black, black], [t.mid, mid], [t.white, white]].sort(
      (a, b) => Math.abs(/** @type {number} */ (a[1]) - v) - Math.abs(/** @type {number} */ (b[1]) - v),
    );
    return /** @type {HTMLInputElement} */ (near[0][0]);
  };

  levels.addEventListener('pointerdown', (e) => {
    if (!settings?.tone.on || e.target !== levels || e.button !== 0) return;
    held = nearest(settings.tone, e);
    held.focus({ preventScroll: true, focusVisible: false });
    levels.setPointerCapture(e.pointerId);
    e.preventDefault();
    move(e);
  });
  levels.addEventListener('pointermove', move);
  for (const type of ['pointerup', 'pointercancel']) levels.addEventListener(type, () => (held = null));

  levels.addEventListener('wheel', (e) => {
    if (!settings?.tone.on) return;
    e.preventDefault();
    const dir = wheelStep(e, levels);
    if (!dir) return;
    const el = nearest(settings.tone, e);
    if (el === t.mid) stepMid(dir > 0);
    else nudge(el, dir);
  }, { passive: false });
}

function resetSettings() {
  if (!defaults) return;
  /** @type {Settings} */
  const s = {
    crop: { ...defaults.crop },
    autoFit: true,
    region: null,
    auto: { tolerance: true, colorOn: true, tone: true, toneOn: true, local: true, sharpen: true, sharpenOn: true },
    ...structuredClone(defaults.fixes),
  };
  if (measured && sameCrop(measured.crop, s.crop)) applyAuto(s, measured);
  useSettings(s);
}

/** @param {Settings} s */
function useSettings(s) {
  settings = s;
  cropUI.setCrop(s.crop);
  syncFixes();
  render();
}
$('reset').addEventListener('click', resetSettings);

// ---------------------------------------------------------------------------------------------
// Preview

const preview = createPreview($('themes'));

/** The emoji in the selected format, once there is one. */
function current() {
  if (!png) return null;
  return prefs.format === 'avif' && avif?.pixelSeq === png.seq ? avif.url : png.url;
}

function updateOutputs() {
  const url = current();
  if (url) {
    preview.setSource(url);
    if (outImg.src !== url) outImg.src = url;
  }
  updateExport();
}

// ---------------------------------------------------------------------------------------------
// Export

for (const [id, t] of Object.entries(TARGETS)) targetSelect.add(new Option(t.label, id));
targetSelect.value = prefs.target;
quality.value = String(prefs.quality);

const FORMAT_LABEL = { avif: 'AVIF', png: 'PNG' };
/** @type {Map<Format, { row: HTMLTableRowElement, first: HTMLTableCellElement, radio: HTMLInputElement }>} */
let rows = new Map();

function buildFormats() {
  rows = new Map();
  formatRows.replaceChildren();
  for (const f of TARGETS[prefs.target].formats) {
    const row = formatRows.insertRow();
    const first = row.insertCell();
    const label = document.createElement('label');
    label.className = 'fmt';
    const radio = Object.assign(document.createElement('input'), { type: 'radio', name: 'format', value: f });
    radio.checked = f === prefs.format;
    radio.addEventListener('change', () => {
      prefs.format = f;
      savePrefs(prefs);
      render();
    });
    const kind = Object.assign(document.createElement('span'), { className: 'kind', textContent: f === 'png' ? '(lossless)' : '(lossy)' });
    label.append(radio, FORMAT_LABEL[f], kind);
    first.append(label);
    rows.set(f, { row, first, radio });
  }
}

/**
 * @param {string} text
 * @param {string} [className]
 * @param {number} [span]
 */
function cell(text, className = '', span = 1) {
  const td = document.createElement('td');
  td.textContent = text;
  td.className = className;
  td.colSpan = span;
  return td;
}

function fileName() {
  return `${sanitizeName(nameInput.value, prefs.target)}.${prefs.format}`;
}

/** Bytes of the file Download would save, or null while it isn't ready. */
function exportBlob() {
  if (!png || rendered !== seq) return null;
  if (prefs.format === 'png') return png.after;
  return !avifPending && avif?.pixelSeq === png.seq ? avif.after : null;
}

let lastAnnounced = '';
/** @type {ReturnType<typeof setTimeout> | undefined} */
let announceTimer;

function updateExport() {
  const target = TARGETS[prefs.target];
  const px = `${target.size} × ${target.size}`;
  const pngBytes = png?.after.size;
  const avifReady = !!avif && !avifPending && avif.pixelSeq === png?.seq;
  const avifBytes = avifReady ? avif?.after.size : undefined;
  /** @param {number | undefined} b */
  const over = (b) => b !== undefined && b > target.limit;
  const empty = !settings && !png;

  for (const [f, { row, first, radio }] of rows) {
    radio.checked = f === prefs.format;
    const bytes = f === 'png' ? pngBytes : avifBytes;
    /** @type {HTMLTableCellElement[]} */
    let cells;
    if (f === 'avif' && avifFailed) {
      cells = [cell(px), cell('Unavailable', 'sz loading wrap', 2)];
    } else if (f === 'avif' && encoder === 'loading' && !avif && !empty) {
      cells = [cell('Loading encoder…', 'sz loading', 3)];
    } else {
      const size = empty ? '—' : bytes === undefined ? '…' : kb(bytes) + (over(bytes) ? ' · over limit' : '');
      const ratio =
        empty ? '—' : f === 'png' ? '1.00' : bytes !== undefined && pngBytes ? (bytes / pngBytes).toFixed(2) : '…';
      // Placeholders are muted, as Loading encoder… is.
      const muted = (/** @type {string} */ text) => (text === '—' || text === '…' ? 'loading' : '');
      cells = [cell(px), cell(size, `sz ${over(bytes) ? 'wrap' : muted(size)}`), cell(ratio, muted(ratio))];
    }
    row.replaceChildren(first, ...cells);
  }

  const selectedBytes = prefs.format === 'png' ? pngBytes : avifBytes;
  summary.replaceChildren();
  if (over(selectedBytes)) {
    summary.textContent = `Over the ${target.limitText} ${target.platform} limit.`;
  } else if (target.formats.includes('avif') && avifBytes !== undefined && pngBytes) {
    if (avifBytes < pngBytes) {
      const b = document.createElement('b');
      b.textContent = `${(pngBytes / avifBytes).toFixed(1)}×`;
      summary.append('AVIF is ', b, ' smaller than PNG.');
    } else {
      summary.textContent = `AVIF is ${(avifBytes / pngBytes).toFixed(1)}× larger than PNG.`;
    }
  }

  qualityRow.hidden = prefs.format !== 'avif';
  if (qualityField !== editing) qualityField.value = String(prefs.quality);

  const blob = exportBlob();
  // Until the model has run, the result still has its background.
  const waiting =
    !!settings?.knockout.on && settings.knockout.method === 'advanced' && !transparent &&
    (model === 'loading' || model === 'download' || model === 'running');
  download.disabled = !blob || over(blob.size) || waiting;
  $('dl-size').textContent = waiting ? 'Removing background' : blob ? kb(blob.size) : settings ? '…' : '';
  $('dl-name').textContent = settings ? fileName() : '';
  copy.disabled = !png || rendered !== seq || waiting;

  // Announce settled numbers only, so screen readers aren't flooded while a slider moves.
  clearTimeout(announceTimer);
  if (!pngBytes || (target.formats.includes('avif') && avifBytes === undefined && !avifFailed)) return;
  const parts = [...rows.keys()].map((f) => {
    const b = f === 'png' ? pngBytes : avifBytes;
    return b === undefined ? '' : `${FORMAT_LABEL[f]} ${kb(b)}, ratio ${(b / pngBytes).toFixed(2)}.`;
  });
  const text = [...parts, summary.textContent].filter(Boolean).join(' ');
  announceTimer = setTimeout(() => {
    if (text !== lastAnnounced) announce.textContent = lastAnnounced = text;
  }, 500);
}

const measure = /** @type {HTMLElement} */ (document.querySelector('.name .measure'));
function sizeName() {
  measure.textContent = nameInput.value || nameInput.placeholder;
  nameInput.style.width = `${measure.offsetWidth + 2}px`;
}
// Measured as 0 while the sidebar is hidden, before the first image in one column.
new ResizeObserver(sizeName).observe(measure);

nameInput.placeholder = 'emoji';
nameInput.addEventListener('input', () => {
  const { value } = nameInput;
  const converted = convertName(value, prefs.target);
  if (converted !== value) {
    const caret = convertName(value.slice(0, nameInput.selectionStart ?? value.length), prefs.target).length;
    nameInput.value = converted;
    nameInput.setSelectionRange(caret, caret);
  }
  sizeName();
  updateExport();
  autosave();
});
nameInput.addEventListener('change', () => {
  if (nameInput.value) nameInput.value = sanitizeName(nameInput.value, prefs.target);
  sizeName();
  updateExport();
});
/** @type {HTMLElement} */ (document.querySelector('.input.name')).addEventListener('click', () => nameInput.focus());

targetSelect.addEventListener('change', () => {
  prefs.target = /** @type {TargetId} */ (targetSelect.value);
  prefs.format = formatFor(prefs.target, prefs.format);
  savePrefs(prefs);
  if (nameInput.value) nameInput.value = sanitizeName(nameInput.value, prefs.target);
  sizeName();
  buildFormats();
  warmEncoder();
  render();
  updateExport();
});

quality.addEventListener('input', () => {
  prefs.quality = Number(quality.value);
  render();
});
quality.addEventListener('change', () => savePrefs(prefs));
onType(qualityField, (text) => {
  const v = typed(text);
  if (Number.isNaN(v)) return;
  prefs.quality = v;
  quality.value = String(v);
  savePrefs(prefs);
  render();
}, () => (qualityField.value = String(prefs.quality)));

download.addEventListener('click', () => {
  const blob = exportBlob();
  if (!blob) return;
  const url = URL.createObjectURL(blob);
  const a = Object.assign(document.createElement('a'), { href: url, download: fileName() });
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
});

copy.hidden = !(navigator.clipboard && 'write' in navigator.clipboard && 'ClipboardItem' in window);
/** @type {ReturnType<typeof setTimeout> | undefined} */
let copyTimer;
copy.addEventListener('click', async () => {
  if (!png || rendered !== seq) return;
  // Keeps its width while it reports, so Download beside it doesn't resize.
  copy.style.minWidth = `${copy.offsetWidth}px`;
  clearTimeout(copyTimer);
  try {
    await navigator.clipboard.write([new ClipboardItem({ 'image/png': png.after })]);
    copy.textContent = 'Copied';
  } catch {
    copy.textContent = 'Couldn’t copy';
  }
  copyTimer = setTimeout(() => {
    copy.textContent = 'Copy image';
    copy.style.minWidth = '';
  }, 1500);
});

// ---------------------------------------------------------------------------------------------
// Help, offline

const help = /** @type {HTMLDialogElement} */ ($('help'));
$('help-open').addEventListener('click', () => help.showModal());

// ---------------------------------------------------------------------------------------------
// Cross-origin isolation, model prefetch

const isolating = stored(() => sessionStorage.getItem(ISOLATING));
let isolationTried = !!isolating || !!stored(() => localStorage.getItem(UNISOLATED));
if (crossOriginIsolated) stored(() => sessionStorage.removeItem(ISOLATING));
else if (isolating && navigator.serviceWorker?.controller) stored(() => localStorage.setItem(UNISOLATED, '1'));

/** Whether a reload would make the page cross-origin isolated, as far as can be told, and is still to be tried. */
const canIsolate = () => crossOriginIsolated === false && !isolationTried;

/** Whether the settings need the segmentation model. */
const needsModel = () => !!settings?.knockout.on && settings.knockout.method === 'advanced' && !transparent;

/**
 * Reloads the page to make it cross-origin isolated, once the work, if any, is saved to be restored
 * after. If that fails, or the reload can't be marked as tried, it carries on instead.
 */
async function isolate() {
  isolationTried = reloading = true;
  showNote('Setting up…');
  try {
    await saveNow();
    sessionStorage.setItem(ISOLATING, 'tried');
    localStorage.removeItem(MODEL_RUNNING);
    location.reload();
  } catch {
    reloading = false;
    showNote('');
    render();
  }
}

// ---------------------------------------------------------------------------------------------
// Keeping work across reloads

/**
 * The image and how it is set, with Touch up edits as first applied, so they act the same when
 * restored; null before an image is open.
 * @returns {Promise<Work | null>}
 */
async function currentWork() {
  if (!settings || !sourceFile) return null;
  const s = structuredClone(settings), file = sourceFile, name = nameInput.value;
  /** @type {Edit[]} */
  const edits = await new Promise((resolve) => {
    editsWanted.push(resolve);
    worker.postMessage({ type: 'edits', edits: s.knockout.edits });
  });
  s.knockout.edits = edits;
  return { file, name, settings: s };
}

async function saveNow() {
  clearTimeout(saveTimer);
  const work = await currentWork();
  if (!work) return;
  await saveWork(work);
  stored(() => localStorage.setItem(SAVED, '1'));
}

/** In local storage once work has been saved; theme.js reads it too. */
const SAVED = 'squint.saved';
/** Changes are saved once they pause for this long, in milliseconds. */
const SAVE_MS = 500;
/** @type {ReturnType<typeof setTimeout> | undefined} */
let saveTimer;
/** Saves the work once changes pause, so a reload, or a closed tab, doesn't lose it. */
function autosave() {
  clearTimeout(saveTimer);
  saveTimer = setTimeout(() => saveNow().catch(() => {}), SAVE_MS);
}

/** Shows the page, which theme.js hides while saved work is restored so it doesn't show empty first. */
function restored() {
  delete document.documentElement.dataset.restoring;
}
// Shown once the restored image is in place, or there is none to restore; and regardless after a
// while, should restoring stall.
setTimeout(restored, 3000);
loadWork()
  .then((work) => {
    if (work && !opening) return open(work.file, work);
  })
  .catch(() => {})
  .finally(() => {
    if (!sourceFile) restored();
  });

if ('serviceWorker' in navigator) {
  navigator.serviceWorker.register('sw.js').catch(() => {});
  navigator.serviceWorker.ready.then((registration) => {
    if (!opening && !picked && canIsolate()) isolate();
    // Fetches the model into the service worker's cache ahead of need, on a fast connection only.
    else if (photoWorks && connection?.effectiveType === '4g' && !connection.saveData) {
      idle(async () => registration.active?.postMessage({ type: 'prefetch', gpu: !!(await gpuAdapter()) }));
    }
  });
}

buildFormats();
syncFixes();
sizeName();
updateExport();

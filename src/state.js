// @ts-check
import { TARGETS } from './targets.js';

/** @typedef {import('./targets.js').Format} Format */
/** @typedef {import('./targets.js').TargetId} TargetId */
/** @typedef {import('./defaults.js').Fixes} Fixes */
/** @typedef {import('./pipeline/crop.js').Crop} Crop */
/** @typedef {import('./pipeline/tone.js').Levels} Levels */
/** @typedef {{ target: TargetId, format: Format, quality: number }} Prefs */
/**
 * Which values of the fixes still follow the crop: each stops when the user sets it. A fix's
 * value and whether it is on are tracked apart, since turning a fix on or off keeps its value.
 * @typedef {{
 *   tolerance: boolean,
 *   colorOn: boolean,
 *   tone: boolean,
 *   toneOn: boolean,
 *   local: boolean,
 *   sharpen: boolean,
 *   sharpenOn: boolean,
 * }} Auto
 */
/**
 * `region` is the crop the user last set by hand, which Auto-fit then fits within.
 * @typedef {{ crop: Crop, autoFit: boolean, region: Crop | null, auto: Auto } & Fixes} Settings
 */
/**
 * Values of the fixes measured on a crop.
 * @typedef {{
 *   crop: Crop,
 *   tolerance?: number,
 *   color: { on: boolean },
 *   tone: { on: boolean } & Levels,
 *   local: { amount: number },
 *   sharpen: { on: boolean, amount: number },
 * }} AutoValues
 */

/**
 * What the worker renders: only the values that are in effect.
 * @typedef {{
 *   crop: Crop,
 *   size: number,
 *   knockout: {
 *     method: import('./defaults.js').Method,
 *     amount: number,
 *     edits: import('./pipeline/touchup.js').Edit[],
 *   } | null,
 *   color: number,
 *   tone: Levels | null,
 *   local: number,
 *   sharpen: number,
 *   avif: boolean,
 *   quality: number,
 *   view: number,
 *   settled: boolean,
 * }} RenderSettings
 */

/**
 * The image being worked on, as opened, and how it is set, kept across reloads.
 * @typedef {{ file: File, name: string, settings: Settings }} Work
 */

const PREFS_KEY = 'squint.prefs';
const WORK_DB = 'squint', WORK = 'work';

/** @param {unknown} v @returns {v is TargetId} */
const isTarget = (v) => typeof v === 'string' && Object.hasOwn(TARGETS, v);

/**
 * @param {TargetId} target
 * @param {unknown} format
 * @returns {Format}
 */
export function formatFor(target, format) {
  const formats = TARGETS[target].formats;
  return formats.find((f) => f === format) ?? formats[0];
}

/** @returns {Prefs} */
export function loadPrefs() {
  /** @type {Record<string, unknown>} */
  let saved = {};
  try {
    saved = JSON.parse(localStorage.getItem(PREFS_KEY) ?? '{}') ?? {};
  } catch {}
  const target = isTarget(saved.target) ? saved.target : 'discord';
  const q = Number(saved.quality);
  return {
    target,
    format: formatFor(target, saved.format),
    quality: Number.isInteger(q) && q >= 0 && q <= 100 ? q : 70,
  };
}

/** @param {Prefs} prefs */
export function savePrefs(prefs) {
  try {
    localStorage.setItem(PREFS_KEY, JSON.stringify(prefs));
  } catch {}
}

/**
 * Runs `fn` on the store that keeps work across a reload, in one transaction.
 * @template T
 * @param {IDBTransactionMode} mode
 * @param {(store: IDBObjectStore) => IDBRequest<T>} fn
 * @returns {Promise<T>}
 */
function withWork(mode, fn) {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(WORK_DB, 1);
    req.onupgradeneeded = () => req.result.createObjectStore(WORK);
    req.onerror = () => reject(req.error);
    req.onsuccess = () => {
      const db = req.result;
      try {
        const tx = db.transaction(WORK, mode), result = fn(tx.objectStore(WORK));
        tx.oncomplete = () => resolve(result.result);
        tx.onerror = tx.onabort = () => reject(tx.error);
      } catch (e) {
        reject(e);
      } finally {
        db.close();
      }
    };
  });
}

/** @param {Work} work */
export const saveWork = (work) => withWork('readwrite', (store) => store.put(work, WORK));

/**
 * The work last saved, if any.
 * @returns {Promise<Work | undefined>}
 */
export const loadWork = () => withWork('readonly', (store) => store.get(WORK));

/**
 * A source with its own transparency keeps it instead of removing a background.
 * @param {Settings} s
 * @param {Prefs} prefs
 * @param {boolean} transparent
 * @param {number} view size in pixels of the crop box view, or 0 for none
 * @param {boolean} settled whether the crop has stopped moving
 * @returns {RenderSettings}
 */
export function renderSettings(s, prefs, transparent, view, settled) {
  const target = TARGETS[prefs.target];
  return {
    crop: s.crop,
    size: target.size,
    knockout:
      s.knockout.on && !transparent
        ? {
            method: s.knockout.method,
            amount: s.knockout.method === 'simple' ? s.knockout.tolerance : s.knockout.cutoff,
            edits: s.knockout.edits,
          }
        : null,
    color: s.color.on ? s.color.amount : 0,
    tone: s.tone.on ? { black: s.tone.black, white: s.tone.white, gamma: s.tone.gamma } : null,
    local: s.local.on ? s.local.amount : 0,
    sharpen: s.sharpen.on ? s.sharpen.amount : 0,
    avif: target.formats.includes('avif'),
    quality: prefs.quality,
    view,
    settled,
  };
}

/**
 * Sets the values of the fixes that still follow the crop to those measured on it.
 * @param {Settings} s
 * @param {AutoValues} v
 * @returns {boolean} whether anything changed
 */
export function applyAuto(s, v) {
  let changed = false;
  /**
   * @template {object} T
   * @param {T} fix
   * @param {Partial<T>} values
   */
  const set = (fix, values) => {
    for (const [k, value] of Object.entries(values)) {
      if (fix[/** @type {keyof T} */ (k)] === value) continue;
      fix[/** @type {keyof T} */ (k)] = value;
      changed = true;
    }
  };
  const { color, tone, local, sharpen } = v;
  if (s.auto.tolerance && v.tolerance !== undefined) set(s.knockout, { tolerance: v.tolerance });
  if (s.auto.colorOn) set(s.color, { on: color.on });
  if (s.auto.tone) set(s.tone, { black: tone.black, white: tone.white, gamma: tone.gamma });
  if (s.auto.toneOn) set(s.tone, { on: tone.on });
  if (s.auto.local) set(s.local, { amount: local.amount });
  if (s.auto.sharpen) set(s.sharpen, { amount: sharpen.amount });
  if (s.auto.sharpenOn) set(s.sharpen, { on: sharpen.on });
  return changed;
}

/** @param {number} bytes */
export const kb = (bytes) => `${(bytes / 1024).toFixed(1)} KB`;

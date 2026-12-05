// @ts-check
import { clampCrop, extendImage, MIN_CROP, scaleCrop } from './pipeline/crop.js';

/** @typedef {import('./pipeline/crop.js').Crop} Crop */

/** Gap between the largest crop and the stage edge, so its handles stay visible. */
const INSET = 10;
const WHEEL_RATE = 0.0015;
/** The crop has settled once it has stayed this long, in milliseconds, with nothing dragged. */
const SETTLE_MS = 300;

/** The view of the crop with fixes applied is rendered no larger than this. */
const VIEW_MAX = 1024;
/** In Touch up mode, a press that moves less than this, in CSS pixels, is a click; more, a drag. */
const TAP = 5;
/** A stroke gains a point each time the pointer moves this far, in CSS pixels. */
const STEP = 2;
/** The Area cursor's size, in CSS pixels. */
const TARGET = 36;
/** Touch up's view zooms from fitting the stage up to this many times that. */
const ZOOM_MAX = 8;
/** How fast the view zooms per pixel of wheel, and of a trackpad pinch, which sends far smaller deltas. */
const ZOOM_RATE = 0.0022, PINCH_RATE = 0.01;
/** The view is rendered again at the zoom's resolution once the zoom has stayed this long, in milliseconds. */
const SHARPEN_MS = 150;
/** Once a pixel of a zoomed view covers this many device pixels, it is drawn as a square, not blurred. */
const PIXELATED = 2;
/** How long the view takes to fade from a rough cut to the real one, in milliseconds. */
const FADE_MS = 200;
const reducedMotion = matchMedia('(prefers-reduced-motion: reduce)');

/**
 * A canvas context to read pixels back from, which some setups' GPU canvases, the default, read back
 * blank.
 * @param {number} width
 * @param {number} height
 */
const readable2d = (width, height) =>
  /** @type {CanvasRenderingContext2D} */ (
    Object.assign(document.createElement('canvas'), { width, height }).getContext('2d', { willReadFrequently: true })
  );

/** style.css's one-column layout, where the page scrolls. */
const scrolls = matchMedia('(max-width: 983px), (max-height: 599px)');

/**
 * The crop stage: the source letterboxed with room for the largest crop, its edges extended into
 * that room as the crop pads them, and the crop box over it showing the crop with the fixes applied.
 * @param {{
 *   stage: HTMLElement,
 *   onChange: (crop: Crop) => void,
 *   onPick: () => void,
 *   onResize: () => void,
 *   onTouch: (p: { x: number, y: number }) => void,
 *   onArea: (points: { x: number, y: number }[] | null, done: boolean) => void,
 *   onStroke: (s: import('./pipeline/touchup.js').Stroke) => void,
 *   onSettle: () => void,
 * }} opts onChange is called for every change the user makes; onResize when the crop box's size
 *   on screen changes without one; in Touch up mode, onTouch with the source pixel clicked with the
 *   Area tool, onArea with the points of an Area drag as it goes and once more, with done set, when
 *   it ends, or with null if it is cancelled, and onStroke with each drag or click of the Brush; and
 *   onSettle when the user's changes stop
 */
export function createCropUI({ stage, onChange, onPick, onResize, onTouch, onArea, onStroke, onSettle }) {
  const imgbox = /** @type {HTMLElement} */ (stage.querySelector('.imgbox'));
  const canvas = /** @type {HTMLCanvasElement} */ (stage.querySelector('canvas.src'));
  const shade = /** @type {HTMLElement} */ (stage.querySelector('.shade'));
  const view = /** @type {HTMLCanvasElement} */ (stage.querySelector('canvas.view'));
  // A 2D context rather than 'bitmaprenderer', which Firefox draws as solid black here. Without
  // willReadFrequently, whose software canvas some Firefox setups show with red and blue swapped;
  // Touch up reads the rendered view from `shown` instead.
  const viewCtx = /** @type {CanvasRenderingContext2D} */ (view.getContext('2d'));
  const box = /** @type {HTMLElement} */ (stage.querySelector('.crop'));
  const brush = /** @type {HTMLElement} */ (stage.querySelector('.brush'));
  const chip = /** @type {HTMLButtonElement} */ (stage.querySelector('.zoom'));

  let W = 0, H = 0, scale = 1, ox = 0, oy = 0;
  /** How far past the image a crop can reach on each side, horizontally and vertically. */
  let padX = 0, padY = 0;
  /** @type {Crop | null} */
  let crop = null;
  /** The crop the view was rendered for, and the view as rendered. */
  let viewCrop = /** @type {Crop | null} */ (null), shown = /** @type {ImageData | null} */ (null);
  /** Whether the view last shown, or still to be shown, is a rough cut, so the real one fades in. */
  let rough = false;
  /** The source, for drawing strokes that restore it. @type {CanvasPattern | null} */
  let sourcePattern = null;
  /** Touch up mode: clicks and drags in the crop box go to onTouch and onStroke, and the box doesn't move. */
  let touching = false;
  /** @type {'area' | 'brush'} */
  let tool = 'area';
  /** The Touch up brush's radius, as a share of the crop's size while the view fits the stage. */
  let brushShare = 0.06;
  /**
   * Touch up's view of the stage: as laid out to fit, scaled by `zoom` about the stage's top left,
   * then moved by panX and panY, in CSS pixels.
   */
  let zoom = 1, panX = 0, panY = 0;
  /**
   * A pan or pinch of the view in progress: the centre and spread of the pointers, in the stage, and
   * the view, as they were when it started.
   * @type {{ x: number, y: number, dist: number, zoom: number, panX: number, panY: number } | null}
   */
  let nav = null;
  /** Whether Space is held, so a drag pans the view. */
  let space = false;
  /** @type {ReturnType<typeof setTimeout> | undefined} */
  let sharpenTimer;
  /** @type {ReturnType<typeof setTimeout> | undefined} */
  let glideTimer;
  /** The view's size before the zoom began to change. */
  let sizeBefore = 0;
  /**
   * A press in Touch up mode: where it started on screen, its points in source pixels, the brush's
   * radius, whether it removes as far as the view shows, fixed when it starts, and whether it has
   * moved far enough to be a drag. An Area press also keeps the view as it was when it started, and
   * its last sample, which may not be among its points.
   * @type {{
   *   id: number, x: number, y: number, points: { x: number, y: number }[], radius: number,
   *   remove: boolean | undefined, stroking: boolean, area: boolean, start: ImageData | null,
   *   last: { x: number, y: number },
   * } | null}
   */
  let press = null;
  let settled = true;
  /** @type {ReturnType<typeof setTimeout> | undefined} */
  let settleTimer;

  function unsettle() {
    settled = false;
    clearTimeout(settleTimer);
    settleTimer = setTimeout(() => {
      // A drag that pauses hasn't settled; its release starts the wait again.
      if (drag) return;
      settled = true;
      onSettle();
    }, SETTLE_MS);
  }

  /** @param {Crop | null} a @param {Crop | null} b */
  const same = (a, b) => !!a && !!b && a.x === b.x && a.y === b.y && a.size === b.size;

  // The view only covers the source while it matches the crop exactly and nothing is being
  // dragged; otherwise the plain source shows through.
  function updateView() {
    view.hidden = !!drag || !same(viewCrop, crop);
  }

  /** @param {number} v */
  const px = (v) => `${v}px`;

  function layout() {
    if (!W) return;
    const sw = stage.clientWidth - 2 * INSET, sh = stage.clientHeight - 2 * INSET;
    const before = viewSize();
    scale = Math.min(sw, sh) / Math.max(W, H);
    ox = INSET + (sw - W * scale) / 2;
    oy = INSET + (sh - H * scale) / 2;
    // The image box, padding included, covers everywhere a crop can reach, which can run past the
    // room left for the largest crop when it is pushed to one side.
    Object.assign(imgbox.style, {
      left: px(ox - padX * scale), top: px(oy - padY * scale),
      width: px((W + 2 * padX) * scale), height: px((H + 2 * padY) * scale),
      // The stage's top left, so the view zooms about it.
      transformOrigin: `${px(padX * scale - ox)} ${px(padY * scale - oy)}`,
    });
    place();
    if (zoom > 1) setZoom(zoom, panX, panY);
    if (viewSize() !== before) onResize();
  }

  function place() {
    // A new source shows shaded, without a crop box, until its own crop arrives.
    box.hidden = !crop;
    if (!crop) {
      Object.assign(shade.style, { width: '0', height: '0' });
      return;
    }
    const { x, y, size } = crop;
    const rect = { width: px(size * scale), height: px(size * scale) };
    const inImage = { left: px((x + padX) * scale), top: px((y + padY) * scale), ...rect };
    Object.assign(shade.style, inImage);
    Object.assign(view.style, inImage);
    Object.assign(box.style, {
      left: px((ox + x * scale) * zoom + panX), top: px((oy + y * scale) * zoom + panY),
      width: px(size * scale * zoom), height: px(size * scale * zoom),
    });
    updateView();
  }

  /**
   * Device pixels across the crop box as zoomed, which is the size the view needs, up to one per
   * pixel of the crop: the worker renders it no larger.
   */
  function viewSize() {
    return crop ? Math.min(VIEW_MAX, crop.size, Math.round(crop.size * scale * zoom * devicePixelRatio)) : 0;
  }

  /**
   * A pan along one axis, kept so that the crop stays in sight, filling at least half the stage
   * within INSET of its edges or, if smaller, all of it there, and, where that allows, so that the
   * view shows nothing the stage doesn't at fit.
   * @param {number} pan
   * @param {number} start where the crop starts along the axis, as laid out to fit
   * @param {number} length the stage's length along it
   */
  function clampPan(pan, start, length) {
    const size = /** @type {Crop} */ (crop).size * scale * zoom, keep = Math.min(size, (length - 2 * INSET) / 2);
    const a = INSET + keep - size - start * zoom, b = length - INSET - keep - start * zoom;
    const lo = Math.max(a, length * (1 - zoom)), hi = Math.min(b, 0);
    return lo <= hi ? Math.min(hi, Math.max(lo, pan)) : Math.min(b, Math.max(a, pan));
  }

  /**
   * Zooms and pans Touch up's view, within bounds, and asks for a view as sharp as the zoom once it
   * stops changing.
   * @param {number} z
   * @param {number} x
   * @param {number} y
   * @param {boolean} [glide] whether to ease into it, as for a key or button rather than a gesture
   */
  function setZoom(z, x, y, glide = false) {
    if (sharpenTimer === undefined) sizeBefore = viewSize();
    const from = imgbox.style.transform;
    zoom = Math.min(ZOOM_MAX, Math.max(1, z));
    if (zoom === 1 || !crop) [panX, panY] = [0, 0];
    else {
      panX = clampPan(x, ox + crop.x * scale, stage.clientWidth);
      panY = clampPan(y, oy + crop.y * scale, stage.clientHeight);
    }
    imgbox.style.transform = zoom === 1 ? '' : `translate(${px(panX)}, ${px(panY)}) scale(${zoom})`;
    // The class that eases changes is taken off again once they are done, so drags aren't eased.
    clearTimeout(glideTimer);
    stage.classList.toggle('glide', glide && imgbox.style.transform !== from);
    glideTimer = setTimeout(() => stage.classList.remove('glide'), 250);
    stage.classList.toggle('zoomed', zoom > 1);
    stage.style.setProperty('--zoom', String(zoom));
    chip.hidden = zoom === 1;
    chip.textContent = `${Math.round(zoom * 100)}%`;
    place();
    pixelate();
    clearTimeout(sharpenTimer);
    sharpenTimer = setTimeout(() => {
      sharpenTimer = undefined;
      if (viewSize() !== sizeBefore) onResize();
    }, SHARPEN_MS);
  }

  /**
   * Zooms the view to z, keeping the point `at` of the stage where it is.
   * @param {number} z
   * @param {{ x: number, y: number }} at
   * @param {boolean} [glide]
   */
  function zoomAt(z, at, glide = false) {
    z = Math.min(ZOOM_MAX, Math.max(1, z));
    setZoom(z, at.x - ((at.x - panX) * z) / zoom, at.y - ((at.y - panY) * z) / zoom, glide);
  }

  /** Draws the source and the view with square pixels while zoomed in far enough to place a brush on them. */
  function pixelate() {
    const k = zoom > 1 ? scale * zoom * devicePixelRatio : 0;
    canvas.classList.toggle('px', k >= PIXELATED);
    view.classList.toggle('px', !!crop && view.width > 0 && (k * crop.size) / view.width >= PIXELATED);
  }

  /** @param {Crop} next */
  function change(next) {
    const c = clampCrop(next, W, H);
    if (crop && c.x === crop.x && c.y === crop.y && c.size === crop.size) return;
    crop = c;
    unsettle();
    place();
    onChange(c);
  }

  /**
   * A point on the page in the stage's coordinates.
   * @param {{ clientX: number, clientY: number }} e
   */
  function local(e) {
    const r = stage.getBoundingClientRect();
    return { x: e.clientX - r.left - stage.clientLeft, y: e.clientY - r.top - stage.clientTop };
  }

  /**
   * Pointer position in source pixels.
   * @param {PointerEvent} e
   */
  function toSource(e) {
    const p = local(e);
    return { x: ((p.x - panX) / zoom - ox) / scale, y: ((p.y - panY) / zoom - oy) / scale };
  }

  /** @type {Map<number, { x: number, y: number }>} */
  const pointers = new Map();
  /** @type {{ mode: 'move' | 'resize' | 'pinch', handle?: string, from: Crop, x: number, y: number, dist?: number } | null} */
  let drag = null;

  const spread = () => {
    const [a, b] = [...pointers.values()];
    return Math.hypot(a.x - b.x, a.y - b.y);
  };

  /** The centre of the pointers pressed, in the stage. */
  function centre() {
    const ps = [...pointers.values()];
    const sum = ps.reduce((s, p) => ({ x: s.x + p.x, y: s.y + p.y }), { x: 0, y: 0 });
    return local({ clientX: sum.x / ps.length, clientY: sum.y / ps.length });
  }

  /** Starts panning the view with the pointers pressed, and pinching it if there are two. */
  function startNav() {
    nav = { ...centre(), dist: pointers.size > 1 ? spread() : 0, zoom, panX, panY };
    stage.classList.add('panning');
  }

  /** Pans and pinches the view so what was under the pointers' centre stays under it. */
  function moveNav() {
    if (!nav) return;
    const c = centre();
    const z = Math.min(ZOOM_MAX, Math.max(1, nav.dist ? (nav.zoom * spread()) / nav.dist : nav.zoom));
    setZoom(z, c.x - ((nav.x - nav.panX) * z) / nav.zoom, c.y - ((nav.y - nav.panY) * z) / nav.zoom);
  }

  stage.addEventListener('click', () => {
    if (!crop) onPick();
  });

  /**
   * Whether the view as last rendered shows the source pixel at p removed, or undefined if the view
   * doesn't show it.
   * @param {{ x: number, y: number }} p
   */
  const removedAt = (p) => (view.hidden || !shown ? undefined : removedIn(shown, p));

  /**
   * Whether a view of viewCrop shows the source pixel at p removed, or undefined if it doesn't show it.
   * @param {ImageData} image
   * @param {{ x: number, y: number }} p
   */
  function removedIn(image, p) {
    if (!viewCrop) return undefined;
    const k = image.width / viewCrop.size;
    const x = Math.floor((p.x - viewCrop.x) * k), y = Math.floor((p.y - viewCrop.y) * k);
    if (x < 0 || y < 0 || x >= image.width || y >= image.height) return undefined;
    return image.data[(y * image.width + x) * 4 + 3] < 128;
  }

  /**
   * Draws part of the stroke in progress on the view, so it shows before the worker's render; one
   * point draws a dab. Restoring draws the plain source until that render, with the fixes, replaces it.
   * @param {{ x: number, y: number }[]} points
   */
  function drawStroke(points) {
    if (!press || press.remove === undefined || !viewCrop) return;
    const k = view.width / viewCrop.size;
    viewCtx.save();
    viewCtx.setTransform(k, 0, 0, k, -viewCrop.x * k, -viewCrop.y * k);
    viewCtx.globalCompositeOperation = press.remove ? 'destination-out' : 'source-over';
    viewCtx.strokeStyle = viewCtx.fillStyle = press.remove ? '#000' : /** @type {CanvasPattern} */ (sourcePattern);
    viewCtx.lineWidth = 2 * press.radius;
    viewCtx.lineCap = viewCtx.lineJoin = 'round';
    viewCtx.beginPath();
    if (points.length === 1) {
      viewCtx.arc(points[0].x, points[0].y, press.radius, 0, 2 * Math.PI);
      viewCtx.fill();
    } else {
      for (const p of points) viewCtx.lineTo(p.x, p.y);
      viewCtx.stroke();
    }
    viewCtx.restore();
  }

  /** Drops the press in progress: a stroke from the view, and an Area drag from the edits. */
  function cancelPress() {
    if (press?.stroking && press.area) onArea(null, true);
    else if (press?.stroking && shown) viewCtx.putImageData(shown, 0, 0);
    press = null;
  }

  /**
   * Adds samples along an Area drag up to p, about a pixel of the view apart so no speck the view
   * shows is skipped, and reports the drag.
   * @param {{ x: number, y: number }} p
   */
  function sampleArea(p) {
    if (!press || !crop) return;
    const step = crop.size / Math.max(1, viewSize());
    const before = press.points.length;
    let { last } = press;
    for (let d = Math.hypot(p.x - last.x, p.y - last.y); d >= step; d -= step) {
      last = { x: last.x + ((p.x - last.x) * step) / d, y: last.y + ((p.y - last.y) * step) / d };
      // A sample the drag has already changed, as far as the view shows yet, would do nothing.
      if (press.start && shown && removedIn(press.start, last) !== removedIn(shown, last)) continue;
      press.points.push(last);
    }
    press.last = last;
    if (press.points.length > before) onArea(press.points, false);
  }

  /**
   * Whether the Area tool, or the Brush, would remove from the source pixel at p, as the view shows.
   * @param {{ x: number, y: number }} p
   */
  function removesAt(p) {
    const removed = removedAt(p);
    return tool === 'area' && removed !== undefined ? !removed : removed;
  }

  /** The cursor's size, in CSS pixels. */
  const cursorSize = () => px(tool === 'area' ? TARGET : crop ? 2 * brushShare * crop.size * scale : 0);

  /**
   * Shows the tool's cursor at the pointer, while it is over the crop box in Touch up mode or
   * pressed there, with whether it would remove or restore from there.
   * @param {PointerEvent} e
   */
  function placeBrush(e) {
    const over = press ? press.id === e.pointerId : e.pointerType !== 'touch' && box.contains(/** @type {Node} */ (e.target));
    brush.hidden = !touching || !crop || !over || space || !!nav;
    if (brush.hidden || !crop) return;
    const p = local(e);
    const remove = press ? press.remove : removesAt(toSource(e));
    brush.classList.toggle('area', tool === 'area');
    brush.classList.toggle('minus', remove === true);
    brush.classList.toggle('plus', remove === false);
    // Over the checkerboard, where a brush cuts and an area is restored.
    brush.classList.toggle('clear', remove === (tool === 'brush'));
    const size = cursorSize();
    Object.assign(brush.style, {
      left: px(p.x),
      top: px(p.y),
      width: size,
      height: size,
    });
  }

  stage.addEventListener('pointerdown', (e) => {
    const target = /** @type {Element} */ (e.target);
    // In Touch up the middle button pans.
    if (!crop || e.button > (touching ? 1 : 0) || chip.contains(target)) return;
    pointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
    stage.setPointerCapture(e.pointerId);
    if (touching) {
      e.preventDefault();
      // A second finger is a gesture, not a stroke; Space, the middle button, or pressing beside
      // the zoomed crop, a pan.
      if (pointers.size > 1 || nav || space || e.button === 1 || (zoom > 1 && !box.contains(target))) {
        cancelPress();
        startNav();
      } else if (box.contains(target)) {
        const p = toSource(e);
        press = {
          id: e.pointerId, x: e.clientX, y: e.clientY, points: [p],
          // The brush keeps its size on screen, so zooming in makes it finer.
          radius: Math.max(0.1, Math.round((brushShare * crop.size * 10) / zoom) / 10),
          remove: removesAt(p), stroking: false, area: tool === 'area', start: shown, last: p,
        };
      }
      placeBrush(e);
      return;
    }
    if (pointers.size === 2) {
      drag = { mode: 'pinch', from: crop, x: 0, y: 0, dist: spread() };
    } else if (pointers.size === 1 && box.contains(target)) {
      const handle = target.closest('[data-handle]')?.getAttribute('data-handle') ?? undefined;
      drag = { mode: handle ? 'resize' : 'move', handle, from: crop, x: e.clientX, y: e.clientY };
      box.focus({ preventScroll: true, focusVisible: false });
      e.preventDefault();
    }
    updateView();
  });

  stage.addEventListener('pointermove', (e) => {
    if (pointers.has(e.pointerId)) pointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
    if (touching) {
      if (nav) {
        if (pointers.has(e.pointerId)) moveNav();
        return;
      }
      if (press?.id === e.pointerId && (press.stroking || Math.hypot(e.clientX - press.x, e.clientY - press.y) >= TAP)) {
        press.stroking = true;
        const p = toSource(e), last = /** @type {{ x: number, y: number }} */ (press.points.at(-1));
        if (press.area) sampleArea(p);
        else if (Math.hypot(p.x - last.x, p.y - last.y) * scale * zoom >= STEP) {
          press.points.push(p);
          drawStroke([last, p]);
        }
      }
      placeBrush(e);
      return;
    }
    if (!pointers.has(e.pointerId) || !drag) return;
    const { from } = drag;
    if (drag.mode === 'pinch') {
      if (pointers.size === 2) change(scaleCrop(from, spread() / /** @type {number} */ (drag.dist), W, H));
    } else if (drag.mode === 'move') {
      change({
        ...from,
        x: from.x + (e.clientX - drag.x) / scale,
        y: from.y + (e.clientY - drag.y) / scale,
      });
    } else {
      const dx = (e.clientX - drag.x) / scale, dy = (e.clientY - drag.y) / scale;
      change(resized(from, /** @type {string} */ (drag.handle), dx, dy));
    }
  });

  /**
   * The crop with a handle dragged by dx, dy: a corner resizes from the opposite corner, and a side
   * from the opposite side, staying centred along it. The centred axis may shift, as clampCrop
   * does.
   * @param {Crop} from
   * @param {string} handle t, r, b or l, or a corner: tl, tr, bl or br
   * @param {number} dx in source pixels
   * @param {number} dy
   */
  function resized(from, handle, dx, dy) {
    let hi = Math.max(W, H), reach = -Infinity;
    /**
     * Where the crop starts along one axis once resized to `size`.
     * @type {((size: number) => number)[]}
     */
    const starts = [
      [handle.endsWith('l') ? -1 : handle.endsWith('r') ? 1 : 0, from.x, dx, W],
      [handle.startsWith('t') ? -1 : handle.startsWith('b') ? 1 : 0, from.y, dy, H],
    ].map(([dir, start, moved, length]) => {
      if (!dir) return (size) => start + (from.size - size) / 2;
      const fixed = dir > 0 ? start : start + from.size;
      reach = Math.max(reach, from.size + dir * moved);
      // A fixed side inside the image stops the dragged one at the image's far edge. One out in
      // the padding can't stay put once the crop is narrower than the image, so clampCrop slides
      // it in rather than stopping a shrinking crop.
      const back = dir > 0 ? fixed : length - fixed;
      if (back > 0) hi = Math.min(hi, length - back);
      return (size) => (dir > 0 ? fixed : fixed - size);
    });
    const size = Math.round(Math.max(MIN_CROP, Math.min(hi, reach)));
    return { x: starts[0](size), y: starts[1](size), size };
  }

  /** @param {PointerEvent} e */
  const release = (e) => {
    pointers.delete(e.pointerId);
    // A pan or pinch goes on with the pointers left, until the last is lifted.
    if (nav && pointers.size) startNav();
    else if (nav) {
      nav = null;
      stage.classList.remove('panning');
    }
    if (press?.id === e.pointerId) {
      if (e.type === 'pointercancel') cancelPress();
      else if (press.area) {
        if (press.stroking) onArea(press.points, true);
        else onTouch(toSource(e));
      } else {
        const { points, radius, remove, stroking } = press;
        const at = (/** @type {number} */ v) => Math.round(v * 10) / 10;
        if (!stroking) drawStroke(points);
        onStroke({ points: points.map((p) => ({ x: at(p.x), y: at(p.y) })), radius, remove });
      }
      press = null;
      if (e.pointerType === 'touch') brush.hidden = true;
    }
    if (drag?.mode === 'pinch' && pointers.size === 1 && crop) {
      const [p] = pointers.values();
      drag = { mode: 'move', from: crop, x: p.x, y: p.y };
    } else if (pointers.size === 0) drag = null;
    if (!drag && !settled) unsettle();
    updateView();
  };
  stage.addEventListener('pointerup', release);
  stage.addEventListener('pointercancel', release);
  stage.addEventListener('pointerleave', () => {
    if (!press) brush.hidden = true;
  });

  stage.addEventListener(
    'wheel',
    (e) => {
      if (!crop) return;
      if (touching) {
        e.preventDefault();
        wheelView(e);
        return;
      }
      // Where the page scrolls, the wheel scrolls it, unless pinching or the box has focus.
      if (scrolls.matches && !e.ctrlKey && document.activeElement !== box) return;
      e.preventDefault();
      const dy = e.deltaMode === 1 ? e.deltaY * 16 : e.deltaY;
      change(scaleCrop(crop, Math.exp(-dy * WHEEL_RATE), W, H));
    },
    { passive: false },
  );

  /**
   * Zooms Touch up's view about the pointer with the wheel or a trackpad pinch, or pans it with a
   * trackpad's two-finger scroll once zoomed in.
   * @param {WheelEvent} e
   */
  function wheelView(e) {
    // deltaMode is read first: Firefox reports lines, as a mouse wheel's notches, only to pages
    // that ask for it before the deltas.
    const unit = e.deltaMode === 1 ? 33 : e.deltaMode === 2 ? stage.clientHeight : 1;
    const dx = e.deltaX * unit, dy = e.deltaY * unit;
    if (!e.ctrlKey && zoom > 1 && fromTrackpad(e)) setZoom(zoom, panX - dx, panY - dy);
    else zoomAt(zoom * Math.exp(e.ctrlKey ? -Math.max(-30, Math.min(30, dy)) * PINCH_RATE : -dy * ZOOM_RATE), local(e));
  }

  /**
   * Whether a wheel event is a trackpad's scroll rather than a mouse wheel's, as far as browsers
   * tell: it moves sideways too, or, in Chrome, its legacy wheelDelta is exactly -3 times its delta,
   * where a notch of a wheel's is 120.
   * @param {WheelEvent} e
   */
  function fromTrackpad(e) {
    const legacy = /** @type {WheelEvent & { wheelDeltaY?: number }} */ (e).wheelDeltaY;
    return e.deltaMode === 0 && (e.deltaX !== 0 || (!!legacy && Math.abs(legacy + 3 * e.deltaY) < 1));
  }

  /** @param {KeyboardEvent} e */
  const spaceKey = (e) => e.code === 'Space' && !(e.target instanceof HTMLInputElement && e.target.type === 'text');
  /** @param {boolean} on */
  function setSpace(on) {
    space = on;
    stage.classList.toggle('grab', on);
    if (on) brush.hidden = true;
  }
  // Space pans while the pointer is over the stage, as in image editors; elsewhere it still presses
  // the focused button.
  document.addEventListener('keydown', (e) => {
    if (!touching || !spaceKey(e) || (!space && !stage.matches(':hover'))) return;
    if (e.target instanceof HTMLInputElement && e.target.type === 'text') return;
    e.preventDefault();
    setSpace(true);
  });
  document.addEventListener('keyup', (e) => {
    if (!space || !spaceKey(e)) return;
    e.preventDefault();
    setSpace(false);
  });
  addEventListener('blur', () => setSpace(false));

  chip.addEventListener('click', () => setZoom(1, 0, 0, true));

  box.addEventListener('keydown', (e) => {
    // Touch up's keys are the page's, and the crop stays put.
    if (!crop || touching || e.altKey || e.ctrlKey || e.metaKey) return;
    const step = e.shiftKey ? 10 : 1;
    const moves = {
      ArrowLeft: [-step, 0], ArrowRight: [step, 0], ArrowUp: [0, -step], ArrowDown: [0, step],
    };
    if (e.key in moves) {
      const [dx, dy] = moves[/** @type {keyof moves} */ (e.key)];
      change({ ...crop, x: crop.x + dx, y: crop.y + dy });
    } else if (e.key === '+' || e.key === '=') {
      change(scaleCrop(crop, 1.05, W, H));
    } else if (e.key === '-' || e.key === '−' || e.key === '_') {
      change(scaleCrop(crop, 1 / 1.05, W, H));
    } else return;
    e.preventDefault();
  });

  new ResizeObserver(layout).observe(stage);

  return {
    /**
     * Draws a new source on the stage.
     * @param {ImageBitmap} bitmap
     */
    setSource(bitmap) {
      W = bitmap.width;
      H = bitmap.height;
      padX = Math.max(W, H) - W;
      padY = Math.max(W, H) - H;
      canvas.width = W + 2 * padX;
      canvas.height = H + 2 * padY;
      const ctx = /** @type {CanvasRenderingContext2D} */ (canvas.getContext('2d'));
      if (W === H) ctx.drawImage(bitmap, 0, 0);
      else {
        const read = readable2d(W, H);
        read.drawImage(bitmap, 0, 0);
        const { data } = extendImage(read.getImageData(0, 0, W, H), { x0: -padX, y0: -padY, x1: W + padX, y1: H + padY });
        ctx.putImageData(new ImageData(data, canvas.width, canvas.height), 0, 0);
      }
      sourcePattern = viewCtx.createPattern(canvas, 'no-repeat');
      sourcePattern?.setTransform(new DOMMatrix([1, 0, 0, 1, -padX, -padY]));
      crop = viewCrop = shown = null;
      rough = false;
      updateView();
      layout();
    },
    viewSize,
    /**
     * Whether the crop has stopped moving: nothing is dragged and the last change has settled. An
     * Area drag in progress isn't settled either, so its renders skip what waits for that.
     */
    settled: () => settled && !(press?.area && press.stroking),
    /**
     * Shows the crop with the fixes applied, fading in from a rough cut shown before it.
     * @param {ImageData} image
     * @param {Crop} forCrop the crop it was rendered for
     * @param {boolean} [isRough] whether its background removal stands in for a better one to come
     */
    setView(image, forCrop, isRough = false) {
      const visible = !drag && same(forCrop, crop);
      const fade = rough && !isRough && visible && !reducedMotion.matches;
      rough = isRough || (rough && !visible);
      /** The rough cut, kept beneath the view while the real one fades in over it. */
      let under = null;
      if (fade && !view.hidden) {
        under = /** @type {HTMLCanvasElement} */ (view.cloneNode());
        under.getContext('2d')?.drawImage(view, 0, 0);
        view.before(under);
      }
      view.width = image.width;
      view.height = image.height;
      viewCtx.putImageData(image, 0, 0);
      shown = image;
      viewCrop = forCrop;
      updateView();
      if (fade) {
        const a = view.animate({ opacity: [0, 1] }, FADE_MS);
        a.onfinish = a.oncancel = () => under?.remove();
      }
      pixelate();
      if (press?.stroking && !press.area) drawStroke(press.points);
    },
    /**
     * Turns Touch up mode on or off.
     * @param {boolean} on
     */
    setTouch(on) {
      touching = on;
      cancelPress();
      nav = null;
      stage.classList.remove('panning');
      setSpace(false);
      if (!on) setZoom(1, 0, 0, true);
      brush.hidden = true;
      stage.classList.toggle('touch', on);
    },
    /**
     * Zooms Touch up's view in or out about the stage's centre.
     * @param {number} by
     */
    zoomBy(by) {
      if (touching) zoomAt(zoom * by, { x: stage.clientWidth / 2, y: stage.clientHeight / 2 }, true);
    },
    /** Fits Touch up's view to the stage again. */
    fit() {
      setZoom(1, 0, 0, true);
    },
    /**
     * Sets the Touch up tool.
     * @param {'area' | 'brush'} next
     */
    setTool(next) {
      tool = next;
      cancelPress();
      brush.hidden = true;
    },
    /**
     * Sets the Touch up brush's radius.
     * @param {number} share of the crop's size while the view fits the stage
     */
    setBrush(share) {
      brushShare = share;
      const size = cursorSize();
      Object.assign(brush.style, { width: size, height: size });
    },
    /**
     * Sets the crop without reporting it as a change.
     * @param {Crop} next
     */
    setCrop(next) {
      crop = clampCrop(next, W, H);
      settled = true;
      clearTimeout(settleTimer);
      stage.removeAttribute('data-empty');
      layout();
    },
  };
}

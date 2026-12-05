import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  analyze,
  autoFitCrop,
  autoFixes,
  colorDefaults,
  cutCrop,
  fixDefaults,
  hasTransparency,
  localDefaults,
  maskCrop,
  sceneOf,
  sharpenDefaults,
  subjectBox,
  toneDefaults,
} from '../src/defaults.js';
import { balance, measureCast } from '../src/pipeline/balance.js';
import { oklab, toLinear, toSrgb } from '../src/pipeline/color.js';
import { cropImage } from '../src/pipeline/crop.js';
import { floodLevels, knockout } from '../src/pipeline/knockout.js';
import { paint, pixel } from './helpers.js';

/** A dark blob on a gently graded light background, like the mockup's test image. */
function scene() {
  return paint(600, 450, (x, y) => {
    const t = Math.min(1, Math.hypot((x - 300) / 450, (y - 200) / 340));
    const bg = [216 - 31 * t, 201 - 32 * t, 173 - 33 * t, 255];
    const inBlob = Math.hypot((x - 380) / 95, (y - 240) / 105) < 1;
    return inBlob ? [44, 53, 84, 255] : bg.map(Math.round);
  });
}

test('a flat-background photo turns on background removal and tone', () => {
  const img = scene();
  const a = analyze(img);
  assert.equal(a.transparent, false);
  assert.equal(a.borderUniform, true);

  const crop = autoFitCrop(img, a);
  // The blob spans 285–475 × 135–345: 210 px tall, so the square is 210 × 1.08.
  assert.ok(Math.abs(crop.size - 227) <= 3, `size ${crop.size}`);
  assert.ok(Math.abs(crop.x + crop.size / 2 - 380) <= 2);
  assert.ok(Math.abs(crop.y + crop.size / 2 - 240) <= 2);

  const c = cropImage(img, crop);
  const fixes = fixDefaults(a, { crop: c, cut: knockout(c, floodLevels(c), 12), size: crop.size, scene: sceneOf(img, a) });
  assert.equal(fixes.knockout.on, true);
  assert.equal(fixes.tone.on, true);
  assert.ok(fixes.tone.gamma > 1, 'a dark subject is brightened');
  assert.equal(fixes.local.on, true);
});

test('a small transparent sprite keeps its transparency and gets the usual fixes', () => {
  const palette = Array.from({ length: 16 }, (_, i) => [i * 16, 100, 255 - i * 16, 255]);
  const sprite = paint(32, 32, (x, y) =>
    Math.hypot(x - 15.5, y - 15.5) < 12 ? palette[(x + y) % 16] : [0, 0, 0, 0],
  );
  const a = analyze(sprite);
  assert.equal(a.transparent, true);
  const fixes = fixDefaults(a, { crop: sprite, size: 32, scene: sceneOf(sprite, a) });
  assert.equal(fixes.knockout.on, false);
  assert.equal(fixes.local.on, true);
});

test('transparency needs more than 1% of pixels', () => {
  assert.equal(hasTransparency(paint(10, 10, (x, y) => (x + y === 0 ? [0, 0, 0, 0] : [9, 9, 9, 255]))), false);
  assert.equal(hasTransparency(paint(10, 10, (x, y) => (y === 0 && x < 2 ? [0, 0, 0, 0] : [9, 9, 9, 255]))), true);
});

test('transparent sources are framed by their opaque pixels', () => {
  const img = paint(200, 100, (x, y) => (x >= 120 && x < 160 && y >= 20 && y < 60 ? [9, 9, 9, 255] : [0, 0, 0, 0]));
  const crop = autoFitCrop(img, analyze(img));
  assert.equal(crop.size, 43);
  assert.equal(crop.x, 119);
});

test('a strongly graded background does not drag the frame to a corner', () => {
  const [from, to] = [[0x88, 0x77, 0xaa], [0xdd, 0xcc, 0xbb]];
  const img = paint(512, 384, (x, y) => {
    const t = (x * 4000 / 512 * 4000 + y * 3000 / 384 * 3000) / (4000 * 4000 + 3000 * 3000);
    return Math.hypot((x - 269) / 90, (y - 192) / 102) < 1
      ? [0x33, 0x33, 0x44, 255]
      : [...from.map((v, i) => Math.round(v + (to[i] - v) * t)), 255];
  });
  assert.deepEqual(subjectBox(img, analyze(img)), { x0: 180, x1: 359, y0: 91, y1: 294 });
});

test('an empty image falls back to the centred square', () => {
  const img = paint(120, 80, () => [10, 10, 10, 255]);
  assert.deepEqual(autoFitCrop(img, analyze(img)), { x: 20, y: 0, size: 80 });
});

test('tone stays neutral for a well-exposed subject', () => {
  const img = paint(50, 50, (x) => [x * 5, x * 5, x * 5, 255]);
  assert.deepEqual(toneDefaults(img), { on: false, black: 0, white: 255, gamma: 1 });
});

test('tone stretches a narrow range', () => {
  const img = paint(50, 50, (x) => [120 + x, 120 + x, 120 + x, 255]);
  const t = toneDefaults(img);
  assert.equal(t.on, true);
  assert.ok(t.black > 0 && t.white < 255 && t.white > t.black, JSON.stringify(t));
});

test('drawn art keeps its colours: a red ball outlined in black isn’t stretched to white', () => {
  const ball = paint(40, 40, (x, y) => {
    const r = Math.hypot(x - 20, y - 20);
    return r < 14 ? [220, 30, 30, 255] : r < 18 ? [0, 0, 0, 255] : [0, 0, 0, 0];
  });
  assert.equal(toneDefaults(ball).white < 255, true, 'a photo’s narrow range would be stretched');
  assert.deepEqual(toneDefaults(ball, true), { on: false, black: 0, white: 255, gamma: 1 });
});

test('a dark subject is lifted so its median lightness lands near the middle', () => {
  const t = toneDefaults(paint(20, 20, () => [44, 53, 84, 255]));
  assert.ok(Math.abs(t.gamma - 1.55) <= 0.1, `gamma ${t.gamma}`);
});

test('a photo’s plain backdrop is not taken for a drawn flat background', () => {
  const noisy = paint(300, 200, (x, y) => {
    const n = ((x * 7919 + y * 104729) % 13) - 6;
    return [180 + n, 150 + n, 120 + n, 255];
  });
  const a = analyze(noisy);
  assert.equal(a.borderUniform, false);
  const fixes = fixDefaults(a, { crop: noisy, size: 200, scene: sceneOf(noisy, a) });
  assert.equal(fixes.knockout.method, 'advanced');
  assert.equal(fixes.knockout.on, true);
});

test('a soft image gets Sharpen and a crisp one doesn’t', () => {
  const crisp = paint(256, 256, (x, y) => ((x >> 4) + (y >> 4)) % 2 ? [20, 20, 20, 255] : [235, 235, 235, 255]);
  const soft = paint(256, 256, (x, y) => {
    const v = 128 + 100 * Math.sin((2 * Math.PI * x) / 64) * Math.sin((2 * Math.PI * y) / 64);
    return [v, v, v, 255];
  });
  assert.deepEqual(sharpenDefaults(crisp), { on: false, amount: 0 });
  assert.ok(sharpenDefaults(soft).on && sharpenDefaults(soft).amount >= 0.6, JSON.stringify(sharpenDefaults(soft)));
});

test('the model’s mask frames the subject', () => {
  // Logits positive in the block 32–63 × 16–31 of a 64 × 64 mask over a 640 × 640 source.
  const logits = Float32Array.from({ length: 64 * 64 }, (_, i) => {
    const x = i % 64, y = Math.floor(i / 64);
    return x >= 32 && y >= 16 && y < 32 ? 5 : -5;
  });
  const crop = maskCrop({ width: 64, height: 64, logits, region: { x0: 0, y0: 0, x1: 640, y1: 640 } }, 640, 640);
  assert.ok(crop && crop.x <= 320 && crop.x + crop.size >= 640 - 1 && crop.y <= 160 && crop.y + crop.size >= 320, JSON.stringify(crop));
});

test('a mask of part of the source frames the subject where that part is', () => {
  // Logits positive in the middle quarter of a mask over 1000–1200 × 400–600.
  const logits = Float32Array.from({ length: 64 * 64 }, (_, i) => {
    const x = i % 64, y = Math.floor(i / 64);
    return x >= 24 && x < 40 && y >= 24 && y < 40 ? 5 : -5;
  });
  const region = { x0: 1000, y0: 400, x1: 1200, y1: 600 };
  assert.deepEqual(maskCrop({ width: 64, height: 64, logits, region }, 1920, 1080), { x: 1073, y: 473, size: 54 });
  assert.equal(maskCrop({ width: 64, height: 64, logits: logits.map(() => -5), region }, 1920, 1080), null);
});

test('Auto-fit within a crop frames what removal left of it, and fitting again keeps it', () => {
  // A cut-out blob at 230–289 × 140–179 of a 640 × 480 source; the rest removed.
  const src = paint(640, 480, (x, y) => (x >= 230 && x < 290 && y >= 140 && y < 180 ? [200, 40, 60, 255] : [0, 0, 0, 0]));
  const region = { x: 150, y: 60, size: 300 };
  const crop = cutCrop(cropImage(src, region), region, 640, 480);
  // 60 px wide, with 4% margins: a 65 px square around the blob's centre.
  assert.deepEqual(crop, { x: 228, y: 128, size: 65 });
  const again = cutCrop(cropImage(src, /** @type {any} */ (crop)), /** @type {any} */ (crop), 640, 480);
  assert.deepEqual(again, crop);
  assert.equal(cutCrop(cropImage(src, { x: 400, y: 300, size: 100 }), { x: 400, y: 300, size: 100 }, 640, 480), null);
});

test('a bright subject cropped out of a dark frame isn’t lifted', () => {
  // A mostly black screenshot, with a well-exposed photo of a face small at the right.
  const frame = paint(960, 540, (x, y) => {
    if (x >= 700 && x < 800 && y >= 250 && y < 400) {
      const v = 60 + Math.round(((x - 700) / 100) * 140 + ((y - 250) / 150) * 50);
      return [v + 30, v, v - 20, 255];
    }
    return (x + y) % 97 < 2 ? [120, 120, 120, 255] : [15, 15, 15, 255];
  });
  const whole = cropImage(frame, { x: 210, y: 0, size: 540 });
  assert.ok(autoFixes(whole, whole, { size: 540, scene: null }).tone.gamma > 1, 'the frame alone would be lifted');
  const face = cropImage(frame, { x: 690, y: 245, size: 160 });
  const { tone } = autoFixes(face, face, { size: 160, scene: null });
  assert.ok(tone.gamma <= 1, JSON.stringify(tone));
});

/**
 * A photo of a shaded grey wall with a white mug, a red ball and a blue box in front of it, with
 * sensor noise, under neutral light.
 */
function photo() {
  return paint(256, 256, (x, y) => {
    const n = ((x * 7919 + y * 104729) % 13) - 6;
    const shade = (/** @type {number[]} */ c, k) => [...c.map((v) => v * k + n), 255];
    if (Math.hypot(x - 80, y - 170) < 45) return shade([200, 40, 50], 1 - (x - 35) / 300);
    if (x >= 150 && x < 230 && y >= 130 && y < 230) return shade([40, 70, 180], 1 - (y - 130) / 400);
    if (Math.abs(x - 128) < 30 && y >= 30 && y < 100) return shade([236, 236, 236], 1 - Math.abs(x - 128) / 150);
    return shade([150, 150, 150], 0.7 + (x + y) / 1700);
  });
}

/**
 * The image under light of another colour: each channel scaled in linear light by its factor.
 * @param {import('../src/pipeline/image.js').Img} img
 * @param {number[]} k
 */
const tint = (img, k) => ({
  ...img,
  data: img.data.map((v, i) => (i % 4 === 3 ? v : toSrgb(toLinear[v] * k[i % 4]))),
});

test('Correct colors stays off for a photo under neutral light', () => {
  assert.equal(colorDefaults(photo()).on, false);
});

for (const [name, k] of /** @type {const} */ ([['warm', [1.25, 1, 0.6]], ['green', [0.75, 1, 0.75]]])) {
  test(`a photo under ${name} light gets Correct colors, which brings its greys back to grey`, () => {
    const cast = tint(photo(), k);
    assert.equal(colorDefaults(cast).on, true);
    const { gains } = measureCast(cast);
    // The gains undo the light's, up to a common factor that keeps the cast's luminance.
    for (const c of [0, 2]) assert.ok(Math.abs((gains[c] * k[c]) / gains[1] - 1) < 0.02, `gains ${gains}`);
    const lab = oklab(...pixel(balance(cast, gains, 1), 10, 240).slice(0, 3));
    assert.ok(Math.hypot(lab[1], lab[2]) < 0.004, `wall ${lab}`);
  });
}

test('a flat, saturated emoji keeps its colours', () => {
  // A blue blob with white eyes, and a yellow face with a dark mouth, on transparency.
  const blob = paint(128, 128, (x, y) => {
    if (Math.hypot(x - 50, y - 55) < 9 || Math.hypot(x - 78, y - 55) < 9) return [255, 255, 255, 255];
    return Math.hypot(x - 64, y - 64) < 50 ? [70, 110, 230, 255] : [0, 0, 0, 0];
  });
  const face = paint(128, 128, (x, y) => {
    if (Math.abs(x - 64) < 25 && Math.abs(y - 85) < 5) return [60, 40, 20, 255];
    return Math.hypot(x - 64, y - 64) < 50 ? [255, 204, 77, 255] : [0, 0, 0, 0];
  });
  assert.equal(colorDefaults(blob).on, false);
  assert.equal(colorDefaults(face).on, false);
});

test('skin isn’t taken for a cast when the whites of the eyes are neutral', () => {
  const face = paint(128, 128, (x, y) => {
    const n = ((x * 7919 + y * 104729) % 9) - 4, k = 1.05 - Math.hypot(x - 50, y - 40) / 160;
    if (Math.hypot(x - 48, y - 55) < 7 || Math.hypot(x - 80, y - 55) < 7) return [235 + n, 235 + n, 232 + n, 255];
    if (Math.abs(x - 64) < 18 && Math.abs(y - 88) < 4) return [120, 40, 40, 255];
    return Math.hypot(x - 64, y - 64) < 52 ? [241 * k + n, 194 * k + n, 167 * k + n, 255] : [0, 0, 0, 0];
  });
  assert.equal(colorDefaults(face).on, false);
});

/**
 * Leaves only the pixels of a crop of img within radius r of (cx, cy), as background removal would.
 * @param {import('../src/pipeline/image.js').Img} img
 * @param {import('../src/pipeline/crop.js').Crop} crop
 * @param {number} cx
 * @param {number} cy
 * @param {number} r
 */
function cutOut(img, crop, cx, cy, r) {
  const c = cropImage(img, crop);
  for (let i = 0; i < crop.size * crop.size; i++) {
    const x = crop.x + (i % crop.size), y = crop.y + Math.floor(i / crop.size);
    if (Math.hypot(x - cx, y - cy) >= r) c.data[i * 4 + 3] = 0;
  }
  return c;
}

test('Correct colors judges the light by the whole photo when the subject has no greys', () => {
  const k = [1.25, 1, 0.6], warm = tint(photo(), k);
  const ball = cutOut(warm, { x: 30, y: 120, size: 100 }, 80, 170, 45);
  assert.equal(colorDefaults(ball).on, false, 'the red ball alone shows no cast');
  assert.equal(colorDefaults(ball, warm).on, true);
  const { gains } = measureCast(ball, warm);
  for (const c of [0, 2]) assert.ok(Math.abs((gains[c] * k[c]) / gains[1] - 1) < 0.05, `gains ${gains}`);
});

test('a subject coloured on purpose isn’t taken for a cast when the photo around it is grey', () => {
  const beige = paint(256, 256, (x, y) => {
    const n = ((x * 7919 + y * 104729) % 13) - 6, k = 0.75 + (x + y) / 1800;
    const c = Math.hypot(x - 128, y - 128) < 70 ? [225, 205, 170] : [150, 150, 150];
    return [...c.map((v) => v * k + n), 255];
  });
  const cut = cutOut(beige, { x: 58, y: 58, size: 140 }, 128, 128, 70);
  assert.equal(colorDefaults(cut).on, true, 'alone, the beige looks like warm light');
  assert.equal(colorDefaults(cut, beige).on, false);
});

test('a drawn or transparent source has no scene, so its art is judged alone', () => {
  const drawn = paint(200, 200, (x, y) => (Math.hypot(x - 100, y - 100) < 60 ? [250, 240, 200, 255] : [255, 248, 220, 255]));
  assert.equal(sceneOf(drawn, analyze(drawn)), null);
  const sprite = paint(64, 64, (x, y) => (Math.hypot(x - 32, y - 32) < 20 ? [200, 180, 150, 255] : [0, 0, 0, 0]));
  assert.equal(sceneOf(sprite, analyze(sprite)), null);
  assert.ok(sceneOf(photo(), analyze(photo())));
});

test('Structure grows with how far the crop is shrunk, and is gentler on drawn art', () => {
  assert.deepEqual(localDefaults(768, false), { amount: 0.3 }, 'a typical photo crop keeps 30');
  assert.deepEqual(localDefaults(1536, false), { amount: 0.4 });
  assert.deepEqual(localDefaults(192, false), { amount: 0.1 });
  assert.deepEqual(localDefaults(64, false), { amount: 0.1 }, 'never below the minimum');
  assert.deepEqual(localDefaults(8192, false), { amount: 0.5 }, 'nor above the maximum');
  assert.deepEqual(localDefaults(768, true), { amount: 0.15 });
});

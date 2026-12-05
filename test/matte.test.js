import assert from 'node:assert/strict';
import { test } from 'node:test';
import { defringe } from '../src/pipeline/knockout.js';
import { extendAlpha, matte, sampleMask } from '../src/pipeline/matte.js';
import { touchUp } from '../src/pipeline/touchup.js';
import { inked, paint, pixel } from './helpers.js';

const BG = [40, 160, 60, 255];
const INK = [200, 40, 60, 255];
const WHITE = [255, 255, 255, 255];

test('the mask is sampled for the crop', () => {
  // Logits high on the left half of a 200 × 100 source.
  const logits = Float32Array.from({ length: 64 }, (_, i) => (i % 8 < 4 ? 8 : -8));
  const mask = { width: 8, height: 8, logits, region: { x0: 0, y0: 0, x1: 200, y1: 100 } };
  const left = sampleMask(mask, { x: 0, y: 0, size: 80 }, 16, 0);
  const right = sampleMask(mask, { x: 120, y: 20, size: 80 }, 16, 0);
  assert.ok(left.every((a) => a > 0.99));
  assert.ok(right.every((a) => a < 0.01));
  assert.ok(sampleMask(mask, { x: 0, y: 0, size: 80 }, 16, 10)[0] < 0.5, 'a shift removes more');
});

test('a mask of part of the source is sampled where that part is', () => {
  // Logits high on the left half of the region 1000–1200 × 500–700 of a large source.
  const logits = Float32Array.from({ length: 64 }, (_, i) => (i % 8 < 4 ? 8 : -8));
  const mask = { width: 8, height: 8, logits, region: { x0: 1000, y0: 500, x1: 1200, y1: 700 } };
  const alpha = sampleMask(mask, { x: 1050, y: 550, size: 100 }, 20, 0);
  assert.ok(alpha[10 * 20 + 2] > 0.99, 'left of the middle is kept');
  assert.ok(alpha[10 * 20 + 17] < 0.01, 'right of the middle is removed');
});

test('alpha continues into the padding from the nearest pixel of the source', () => {
  // An 80 × 60 source, cropped 10 past its left edge and 20 past its top and bottom, at half size:
  // columns 0–4 and rows 0–9 and 40–49 are padding. A subject runs off the bottom from column 20
  // to 29; the padding starts out half opaque.
  const crop = { x: -10, y: -20, size: 100 }, w = 50;
  const padding = (/** @type {number} */ x, /** @type {number} */ y) => x < 5 || y < 10 || y >= 40;
  const alpha = Float32Array.from({ length: w * w }, (_, i) => {
    const x = i % w, y = Math.floor(i / w);
    return padding(x, y) ? 0.5 : x >= 20 && x < 30 && y >= 25 ? 1 : 0;
  });
  extendAlpha(alpha, crop, w, 80, 60);
  const at = (/** @type {number} */ x, /** @type {number} */ y) => alpha[y * w + x];
  assert.equal(at(25, 45), 1, 'the subject carries on below the source');
  assert.equal(at(25, 49), 1);
  assert.equal(at(35, 45), 0, 'the background beside it stays clear');
  assert.equal(at(25, 5), 0, 'and above the source');
  assert.equal(at(2, 30), 0, 'and left of it');
  assert.equal(at(25, 30), 1, 'the source itself is left alone');
});

test('a coarse mask takes on the image’s sharp edge', () => {
  const img = paint(64, 64, (x) => (x < 32 ? INK : BG));
  // A soft ramp ten pixels wide, centred on the real edge.
  const alpha = Float32Array.from({ length: 64 * 64 }, (_, i) => Math.min(1, Math.max(0, (37 - (i % 64)) / 10)));
  const out = matte(img, alpha, 6);
  assert.equal(pixel(out, 29, 30)[3], 255);
  assert.equal(pixel(out, 34, 30)[3], 0);
  assert.deepEqual(pixel(out, 31, 30), INK);
});

test('matte un-mixes edge colours and clears specks', () => {
  const mix = BG.map((v, c) => Math.round((v + INK[c]) / 2));
  const img = paint(40, 40, (x) => (x < 20 ? INK : x === 20 ? mix : BG));
  const alpha = Float32Array.from({ length: 1600 }, (_, i) => (i % 40 < 20 ? 1 : i % 40 === 20 ? 0.5 : 0));
  alpha[35 * 40 + 35] = 1;
  const out = matte(img, alpha, 1);
  const [r, g, b, a] = pixel(out, 20, 10);
  assert.ok(a > 60 && a < 200, `alpha ${a}`);
  assert.ok(Math.abs(r - INK[0]) <= 8 && Math.abs(g - INK[1]) <= 8 && Math.abs(b - INK[2]) <= 8, `${r},${g},${b}`);
  assert.equal(pixel(out, 35, 35)[3], 0);
});

/**
 * A block of ink with a 6-pixel hole and a 30-pixel one of the background colour, and a mask with
 * the small hole's rim half transparent, as a model's soft edge is.
 */
function holed() {
  const block = (/** @type {number} */ x, /** @type {number} */ y) => x >= 40 && x < 216 && y >= 40 && y < 216;
  const small = (/** @type {number} */ x, /** @type {number} */ y) => x >= 80 && x < 86 && y >= 80 && y < 86;
  const large = (/** @type {number} */ x, /** @type {number} */ y) => x >= 140 && x < 170 && y >= 140 && y < 170;
  const img = paint(256, 256, (x, y) => (block(x, y) && !small(x, y) && !large(x, y) ? INK : BG));
  const alpha = Float32Array.from({ length: 256 * 256 }, (_, i) => {
    const x = i % 256, y = Math.floor(i / 256);
    if (!block(x, y) || large(x, y)) return 0;
    if (!small(x, y)) return 1;
    return x > 80 && x < 85 && y > 80 && y < 85 ? 0 : 0.5;
  });
  return { img, cut: matte(img, alpha, 1) };
}

test('matte fills small holes in the subject, rim and all, and leaves large ones', () => {
  const { cut } = holed();
  for (const [x, y] of [[80, 80], [82, 83], [85, 81]]) assert.deepEqual(pixel(cut, x, y), BG, `small hole at ${x},${y}`);
  assert.equal(pixel(cut, 155, 155)[3], 0, 'large hole');
  assert.equal(pixel(cut, 10, 10)[3], 0, 'background');
});

test('matte keeps what an outline encloses when the model finds only the outline', () => {
  // A drawn circle whose fill is the background colour, its outline broken by a 2-pixel gap, and a
  // model that marks only the outline as subject, faintly in one stretch.
  const ring = (/** @type {number} */ x, /** @type {number} */ y) => {
    const d = Math.hypot(x + 0.5 - 128, y + 0.5 - 128);
    return d > 80 && d < 84 && !(y >= 127 && y < 129 && x > 200);
  };
  const img = paint(256, 256, (x, y) => (ring(x, y) ? INK : BG));
  const alpha = Float32Array.from({ length: 256 * 256 }, (_, i) => {
    const x = i % 256, y = Math.floor(i / 256);
    return !ring(x, y) ? 0 : y < 60 ? 0.3 : 1;
  });
  const cut = matte(img, alpha, 2);
  assert.deepEqual(pixel(cut, 128, 128), BG, 'inside');
  assert.equal(pixel(cut, 10, 10)[3], 0, 'outside');
});

test('matte keeps what the model missed apart from the background, unless it is the background’s colour', () => {
  // A subject running off the bottom of the frame, with two notches up into it from there that
  // the model takes for background: a grey shirt, and the background seen through a gap.
  const SHIRT = [150, 150, 160, 255];
  const body = (/** @type {number} */ x, /** @type {number} */ y) => x >= 40 && x < 216 && y >= 60;
  const shirt = (/** @type {number} */ x, /** @type {number} */ y) => x >= 70 && x < 100 && y >= 170;
  const gap = (/** @type {number} */ x, /** @type {number} */ y) => x >= 160 && x < 190 && y >= 170;
  const img = paint(256, 256, (x, y) => (shirt(x, y) ? SHIRT : body(x, y) && !gap(x, y) ? INK : BG));
  const alpha = Float32Array.from({ length: 256 * 256 }, (_, i) => {
    const x = i % 256, y = Math.floor(i / 256);
    return body(x, y) && !shirt(x, y) && !gap(x, y) ? 1 : 0;
  });
  const cut = matte(img, alpha, 2);
  assert.deepEqual(pixel(cut, 85, 220), SHIRT, 'shirt');
  assert.equal(pixel(cut, 175, 220)[3], 0, 'gap');
  assert.equal(pixel(cut, 10, 10)[3], 0, 'background');
});

test('a Touch up click removes a filled hole, and it stays removed', () => {
  const { img, cut } = holed();
  const out = touchUp(img, cut, [{ x: 82, y: 82 }], { x: 0, y: 0, size: 256 });
  assert.equal(pixel(out, 82, 82)[3], 0);
  assert.equal(pixel(out, 60, 60)[3], 255, 'the ink around it stays');
});

/** A square of ink on white with a white pocket in it, cut to the square, shown by an 80-pixel crop. */
function pocketCut() {
  const square = (/** @type {number} */ x, /** @type {number} */ y) => x >= 10 && x < 30 && y >= 10 && y < 30;
  const img = paint(40, 40, (x, y) => (square(x, y) && !(x >= 15 && x < 25 && y >= 15 && y < 25) ? INK : WHITE));
  const cut = paint(40, 40, (x, y) => (square(x, y) ? pixel(img, x, y) : [255, 255, 255, 0]));
  return { img, cut, crop: { x: 100, y: 100, size: 80 } };
}

test('an Area click bringing an area back brings its specks and soft rim with it', () => {
  // A grey patch the cut removed, with a darker speck inside it and a half-transparent rim where
  // it meets the subject, and background beside it that stays removed.
  const GREY = [150, 150, 160, 255], SPECK = [90, 90, 100, 255];
  const img = paint(64, 64, (x, y) => (x < 20 ? INK : x < 40 ? (x === 30 && y === 30 ? SPECK : GREY) : BG));
  const cut = paint(64, 64, (x, y) => (x < 19 ? INK : x === 19 ? [...INK.slice(0, 3), 200] : x === 20 ? [...GREY.slice(0, 3), 60] : [0, 0, 0, 0]));
  const out = touchUp(img, cut, [{ x: 25, y: 10 }], { x: 0, y: 0, size: 64 });
  assert.deepEqual(pixel(out, 25, 10), GREY, 'area');
  assert.deepEqual(pixel(out, 30, 30), SPECK, 'speck');
  assert.deepEqual(pixel(out, 19, 10), INK, 'rim');
  assert.deepEqual(pixel(out, 20, 10), GREY, 'rim');
  assert.equal(pixel(out, 50, 10)[3], 0, 'background');
});

test('Touch up removes a kept area and brings a removed one back', () => {
  const { img, cut, crop } = pocketCut();
  const removed = touchUp(img, cut, [{ x: 140, y: 140 }], crop);
  assert.equal(pixel(removed, 20, 20)[3], 0, 'the pocket');
  assert.equal(pixel(removed, 12, 12)[3], 255, 'the ink stays');
  const back = touchUp(img, cut, [{ x: 140, y: 140 }, { x: 140, y: 140 }], crop);
  assert.deepEqual(pixel(back, 20, 20), WHITE, 'a second click brings it back');
  assert.equal(pixel(back, 2, 2)[3], 0, 'only that area');
});

test('a Touch up click keeps its action when the cut beneath it changes', () => {
  const { img, cut: keptPocket, crop } = pocketCut();
  const edits = [{ x: 140, y: 140 }];
  touchUp(img, keptPocket, edits, crop);
  assert.equal(edits[0].remove, true, 'the click removed the pocket');
  // The cut now removes the pocket by itself; the same click must not bring it back.
  const lostPocket = paint(40, 40, (x, y) => (x >= 15 && x < 25 && y >= 15 && y < 25 ? [255, 255, 255, 0] : pixel(keptPocket, x, y)));
  assert.equal(pixel(touchUp(img, lostPocket, edits, crop), 20, 20)[3], 0);
});

test('a Touch up click removes only the area it hits, keeping pockets of its colour by it, and unmixes its edge', () => {
  const LINE = [0, 0, 0, 255];
  // A black bar splitting white in two, kept whole by the cut, with a white hole in the bar near
  // its left side and a 50% grey column of anti-aliasing along that side.
  const img = paint(256, 256, (x, y) => {
    if (x === 99) return [128, 128, 128, 255];
    if (x >= 102 && x < 104 && y >= 122 && y < 125) return WHITE;
    return x >= 100 && x < 108 ? LINE : WHITE;
  });
  const out = touchUp(img, img, [{ x: 50, y: 50 }], { x: 0, y: 0, size: 256 });
  assert.equal(pixel(out, 50, 50)[3], 0, 'the area clicked');
  assert.deepEqual(pixel(out, 102, 123), WHITE, 'the pocket in the bar');
  assert.equal(pixel(out, 200, 50)[3], 255, 'the white beyond the bar');
  const [r, , , a] = pixel(out, 99, 50);
  assert.ok(a > 100 && a < 160 && r < 40, `edge ${r}, ${a}`);
});

/** Ink on white, cut so that only the ink square from 10 to 30 is kept, shown by an 80-pixel crop. */
function inkCut() {
  const ink = (/** @type {number} */ x, /** @type {number} */ y) => x >= 10 && x < 30 && y >= 10 && y < 30;
  const img = paint(40, 40, (x, y) => (ink(x, y) ? INK : WHITE));
  const cut = paint(40, 40, (x, y) => (ink(x, y) ? INK : [255, 255, 255, 0]));
  return { img, cut, crop: { x: 100, y: 100, size: 80 } };
}

test('a Touch up stroke from a removed pixel removes, and from a kept one restores', () => {
  const { img, cut, crop } = inkCut();
  // Across the middle, from the removed left edge: a brush 3 pixels of the cut in radius.
  const cutting = { points: [{ x: 104, y: 141 }, { x: 176, y: 141 }], radius: 6 };
  const cutOut = touchUp(img, cut, [cutting], crop);
  assert.equal(cutting.remove, true);
  assert.equal(pixel(cutOut, 20, 20)[3], 0, 'the ink under the stroke is removed');
  assert.equal(pixel(cutOut, 20, 13)[3], 255, 'the ink beside it stays');
  // Up from the ink into the removed white above it.
  const filling = { points: [{ x: 141, y: 141 }, { x: 141, y: 104 }], radius: 6 };
  const filled = touchUp(img, cut, [filling], crop);
  assert.equal(filling.remove, false);
  assert.deepEqual(pixel(filled, 20, 5), WHITE, 'the source comes back where the stroke went');
  assert.equal(pixel(filled, 5, 5)[3], 0, 'and nowhere else');
});

test('a Touch up stroke keeps its action when the cut beneath it changes', () => {
  const { img, cut, crop } = inkCut();
  const stroke = { points: [{ x: 104, y: 141 }, { x: 176, y: 141 }], radius: 6 };
  touchUp(img, cut, [stroke], crop);
  assert.equal(stroke.remove, true);
  // Now the cut keeps everything, so the stroke starts on a kept pixel; it must still remove.
  const kept = paint(40, 40, (x, y) => pixel(img, x, y));
  const out = touchUp(img, kept, [stroke], crop);
  assert.equal(pixel(out, 5, 20)[3], 0);
  assert.equal(pixel(out, 20, 20)[3], 0);
});

test('a Touch up stroke has a smooth edge', () => {
  const { img, crop } = inkCut();
  const kept = paint(40, 40, (x, y) => pixel(img, x, y));
  // Centred on row 20 of the cut, 3 pixels in radius: row 23's centre is right on the edge.
  const out = touchUp(img, kept, [{ points: [{ x: 100, y: 141 }, { x: 180, y: 141 }], radius: 6, remove: true }], crop);
  assert.equal(pixel(out, 20, 22)[3], 0);
  const edge = pixel(out, 20, 23)[3];
  assert.ok(edge > 100 && edge < 160, `edge alpha ${edge}`);
  assert.equal(pixel(out, 20, 24)[3], 255);
});

test('Touch up edits apply in order, and undo takes off the last', () => {
  const { img, cut, crop } = pocketCut();
  // Remove the pocket with a click, then bring part of it back with a stroke in from the ink.
  const edits = [{ x: 140, y: 140 }, { points: [{ x: 124, y: 141 }, { x: 140, y: 141 }], radius: 2 }];
  const both = touchUp(img, cut, edits, crop);
  assert.deepEqual(pixel(both, 18, 20), WHITE, 'the stroke, after the click, restores');
  assert.equal(pixel(both, 22, 22)[3], 0, 'the rest of the pocket stays removed');
  const undone = touchUp(img, cut, edits.slice(0, -1), crop);
  assert.equal(pixel(undone, 18, 20)[3], 0, 'undoing the stroke leaves the click');
  assert.deepEqual(touchUp(img, cut, edits.slice(0, 0), crop), cut, 'undoing the click too leaves the cut');
});

/** Dark specks on white, 4 × 4 pixels every 10 along row 20, kept by the cut; the white is removed. */
function speckCut() {
  const speck = (/** @type {number} */ x, /** @type {number} */ y) => y >= 18 && y < 22 && x % 10 >= 3 && x % 10 < 7;
  const img = paint(60, 40, (x, y) => (speck(x, y) ? INK : WHITE));
  const cut = paint(60, 40, (x, y) => (speck(x, y) ? INK : [255, 255, 255, 0]));
  return { img, cut, crop: { x: 0, y: 0, size: 60 } };
}
/** Points one pixel apart along row 20, from x0 to x1, in pixel centres. */
const row = (/** @type {number} */ x0, /** @type {number} */ x1) =>
  Array.from({ length: Math.abs(x1 - x0) + 1 }, (_, i) => ({ x: x0 + Math.sign(x1 - x0) * i + 0.5, y: 20.5 }));

test('an Area drag removes each speck it crosses, but not the background between them', () => {
  const { img, cut, crop } = speckCut();
  const drag = { area: /** @type {const} */ (true), points: row(4, 35) };
  const out = touchUp(img, cut, [drag], crop);
  assert.equal(drag.remove, true, 'it started on a speck');
  for (const x of [4, 14, 24, 34]) assert.equal(pixel(out, x, 20)[3], 0, `the speck at ${x}`);
  assert.equal(pixel(out, 44, 20)[3], 255, 'a speck past the drag stays');
  assert.equal(pixel(out, 9, 20)[3], 0, 'the background between stays removed');
});

test('an Area drag from the background restores each removed area it crosses, and only those', () => {
  const { img, cut, crop } = speckCut();
  // The cut keeps only the speck at 13 to 17; the drag starts on the background beside it.
  const lone = paint(60, 40, (x, y) => (x >= 10 && x < 20 ? pixel(cut, x, y) : pixel(cut, 0, 0)));
  const drag = { area: /** @type {const} */ (true), points: row(11, 25) };
  const out = touchUp(img, lone, [drag], crop);
  assert.equal(drag.remove, false);
  assert.deepEqual(pixel(out, 24, 20), INK, 'the removed speck crossed comes back');
  assert.equal(pixel(out, 34, 20)[3], 0, 'one past the drag does not');
});

test('an Area drag changes each area once, however often it crosses it', () => {
  const { img, cut, crop } = speckCut();
  // Across three specks and back over the first two.
  const out = touchUp(img, cut, [{ area: true, points: [...row(4, 25), ...row(25, 4)] }], crop);
  for (const x of [4, 14, 24]) assert.equal(pixel(out, x, 20)[3], 0, `the speck at ${x} stays removed`);
  assert.equal(pixel(out, 9, 20)[3], 0, 'the background between stays removed');
});

test('undo takes off a whole Area drag', () => {
  const { img, cut, crop } = speckCut();
  const edits = [{ x: 45, y: 20 }, { area: /** @type {const} */ (true), points: row(4, 35) }];
  const clickOnly = touchUp(img, cut, edits.slice(0, 1), crop);
  assert.equal(pixel(touchUp(img, cut, edits, crop), 14, 20)[3], 0);
  assert.deepEqual(touchUp(img, cut, edits.slice(0, -1), crop), clickOnly);
  assert.equal(pixel(clickOnly, 44, 20)[3], 0, 'the click before it stays');
  assert.equal(pixel(clickOnly, 14, 20)[3], 255, 'every speck the drag removed is back');
});

test('a Brush dab removes or restores a disc around one point', () => {
  const { img, cut, crop } = inkCut();
  // On the removed white just left of the ink, 3 pixels of the cut in radius: it cuts into the ink.
  const cutting = { points: [{ x: 119, y: 141 }], radius: 6 };
  const cutOut = touchUp(img, cut, [cutting], crop);
  assert.equal(cutting.remove, true);
  assert.equal(pixel(cutOut, 11, 20)[3], 0, 'the ink in reach');
  assert.equal(pixel(cutOut, 14, 20)[3], 255, 'the ink out of reach');
  assert.equal(pixel(cutOut, 11, 25)[3], 255, 'the ink beside the disc');
  // On the ink by its left edge: it brings back the white beside it.
  const filling = { points: [{ x: 121, y: 141 }], radius: 6 };
  const filled = touchUp(img, cut, [filling], crop);
  assert.equal(filling.remove, false);
  assert.deepEqual(pixel(filled, 8, 20), WHITE);
  assert.equal(pixel(filled, 5, 20)[3], 0);
});

test('defringing near a few removed pixels matches a pass over the whole image', () => {
  // A white disc ringed with ink, its inside removed.
  const W = 400, C = 200;
  const img = inked(W, W, (x, y) => {
    const r = Math.hypot(x - C, y - C);
    return r >= 30 && r < 33;
  });
  const src = img.data;
  const gone = new Uint8Array(W * W);
  for (let y = 0; y < W; y++) {
    for (let x = 0; x < W; x++) if (Math.hypot(x - C, y - C) < 30 && src[(y * W + x) * 4] > 230) gone[y * W + x] = 1;
  }
  const keep = Uint8Array.from(gone, (v) => 1 - v);
  // A removed pixel in a corner of removed pixels changes nothing but makes the pass cover the
  // whole image, where without it it covers only the part around the disc.
  for (let y = 0; y < 4; y++) for (let x = 0; x < 4; x++) keep[y * W + x] = 0;
  const goneAll = gone.slice();
  goneAll[0] = 1;

  const data = src.slice();
  for (let i = 0; i < W * W; i++) if (!keep[i]) data[i * 4 + 3] = 0;
  const dataAll = data.slice();
  defringe(src, data, keep, gone, W, W);
  defringe(src, dataAll, keep, goneAll, W, W);
  assert.deepEqual(data, dataAll);
  const unmixed = data.filter((v, i) => i % 4 === 3 && v > 0 && v < 255).length;
  assert.ok(unmixed > 50, `${unmixed} edge pixels unmixed`);
});

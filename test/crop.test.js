import assert from 'node:assert/strict';
import { test } from 'node:test';
import { centredSquare, clampCrop, cropImage, scaleCrop, squareAround } from '../src/pipeline/crop.js';
import { floodLevels, knockout } from '../src/pipeline/knockout.js';
import { paint, pixel } from './helpers.js';

test('clampCrop shifts before shrinking', () => {
  assert.deepEqual(clampCrop({ x: 90, y: -5, size: 40 }, 100, 80), { x: 60, y: 0, size: 40 });
  assert.deepEqual(clampCrop({ x: 0, y: 0, size: 500 }, 100, 80), { x: 0, y: 0, size: 100 });
});

test('clampCrop lets a crop larger than the short side cover it with padding either side', () => {
  // A 600 × 800 image allows an 800 square with x from −200 to 0.
  assert.deepEqual(clampCrop({ x: -100, y: 0, size: 800 }, 600, 800), { x: -100, y: 0, size: 800 });
  assert.deepEqual(clampCrop({ x: -300, y: 50, size: 800 }, 600, 800), { x: -200, y: 0, size: 800 });
  assert.deepEqual(clampCrop({ x: 40, y: 0, size: 800 }, 600, 800), { x: 0, y: 0, size: 800 });
  assert.deepEqual(clampCrop({ x: -200, y: -100, size: 1000 }, 600, 800), { x: -100, y: 0, size: 800 });
  // Along an axis at least as long as the crop, it stays inside.
  assert.deepEqual(clampCrop({ x: -50, y: 700, size: 700 }, 600, 800), { x: -50, y: 100, size: 700 });
  assert.deepEqual(clampCrop({ x: -50, y: 0, size: 500 }, 600, 800), { x: 0, y: 0, size: 500 });
});

test('clampCrop enforces the 16 px minimum, or the whole image if it is smaller', () => {
  assert.equal(clampCrop({ x: 0, y: 0, size: 4 }, 100, 100).size, 16);
  assert.equal(clampCrop({ x: 0, y: 0, size: 4 }, 10, 12).size, 10);
});

test('centredSquare uses the short side', () => {
  assert.deepEqual(centredSquare(120, 80), { x: 20, y: 0, size: 80 });
});

test('squareAround adds the margin on each side', () => {
  const c = squareAround({ x0: 40, y0: 30, x1: 60, y1: 80 }, 200, 200, 0.04);
  assert.equal(c.size, 54);
  assert.equal(c.x + c.size / 2, 50);
  assert.equal(c.y + c.size / 2, 55);
});

test('squareAround frames a subject taller than a portrait image is wide without cutting it off', () => {
  const c = squareAround({ x0: 0, y0: 100, x1: 600, y1: 800 }, 600, 800, 0.04);
  assert.equal(c.size, 756);
  assert.equal(c.x, -78);
  assert.ok(c.y <= 100 && c.y + c.size >= 800, `y ${c.y}`);
});

test('scaleCrop resizes around the centre', () => {
  assert.deepEqual(scaleCrop({ x: 40, y: 40, size: 20 }, 2, 200, 200), { x: 30, y: 30, size: 40 });
});

test('cropImage copies the region', () => {
  const img = paint(8, 8, (x, y) => [x, y, 0, 255]);
  const c = cropImage(img, { x: 2, y: 3, size: 4 });
  assert.equal(c.width, 4);
  assert.deepEqual(pixel(c, 0, 0), [2, 3, 0, 255]);
  assert.deepEqual(pixel(c, 3, 3), [5, 6, 0, 255]);
});

test('cropImage pads past the edges with each edge’s local median, so lines don’t streak', () => {
  // A vertical gradient with a 3 px dark line ending at the left edge.
  const img = paint(60, 100, (x, y) => (y >= 48 && y < 51 && x < 30 ? [0, 0, 0, 255] : [100 + y, 50, 200 - y, 255]));
  const c = cropImage(img, { x: -20, y: 0, size: 100 });
  assert.deepEqual(pixel(c, 25, 10), pixel(img, 5, 10), 'the source is copied');
  // The window is ±5 rows here, so the line's 3 rows are outvoted.
  const [r, g, b] = pixel(c, 0, 49);
  assert.ok(Math.abs(r - 149) <= 3 && g === 50 && Math.abs(b - 151) <= 3, `the line stops at the edge: ${[r, g, b]}`);
  assert.deepEqual(pixel(c, 0, 10), [110, 50, 190, 255], 'the gradient carries on');
  assert.deepEqual(pixel(c, 0, 90), [190, 50, 110, 255]);
  assert.deepEqual(pixel(c, 99, 30), [130, 50, 170, 255], 'the right edge too');
});

test('cropImage fills corners from the nearest corner of the image', () => {
  const img = paint(10, 10, (x, y) => (x < 5 && y < 5 ? [200, 0, 0, 255] : [0, 0, 200, 255]));
  const c = cropImage(img, { x: -3, y: -3, size: 16 });
  assert.deepEqual(pixel(c, 0, 0), [200, 0, 0, 255]);
  assert.deepEqual(pixel(c, 15, 15), [0, 0, 200, 255]);
});

test('Simple removal removes the padding along with the background', () => {
  const BG = [230, 220, 200, 255], INK = [40, 50, 90, 255];
  // A tall disc in a narrow image, with a thin line running off the right edge.
  const img = paint(60, 100, (x, y) =>
    Math.hypot((x - 30) / 26, (y - 50) / 40) < 1 || (y === 20 && x > 30) ? INK : BG,
  );
  const crop = { x: -20, y: 0, size: 100 };
  const c = cropImage(img, crop);
  const out = knockout(c, floodLevels(c), 12);
  for (const [x, y] of [[0, 0], [5, 50], [95, 20], [99, 99]]) assert.equal(pixel(out, x, y)[3], 0, `padding at ${x}, ${y}`);
  assert.equal(pixel(out, 50, 50)[3], 255, 'the subject is kept');
  assert.equal(pixel(out, 25, 50)[3], 255, 'up to its edge');
});

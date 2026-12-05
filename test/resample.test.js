import assert from 'node:assert/strict';
import { test } from 'node:test';
import { resampleArea } from '../src/pipeline/resample.js';
import { paint, pixel } from './helpers.js';

test('a flat colour stays the same', () => {
  const out = resampleArea(paint(300, 300, () => [200, 100, 50, 255]), 128);
  assert.equal(out.width, 128);
  for (const v of [pixel(out, 0, 0), pixel(out, 64, 100), pixel(out, 127, 127)]) {
    assert.deepEqual(v, [200, 100, 50, 255]);
  }
});

test('averaging happens in linear light', () => {
  const out = resampleArea(paint(2, 2, (x) => (x ? [255, 255, 255, 255] : [0, 0, 0, 255])), 1);
  assert.equal(out.data[0], 188);
});

test('transparent pixels do not tint their neighbours', () => {
  const out = resampleArea(paint(2, 1, (x) => (x ? [0, 0, 255, 255] : [255, 0, 0, 0])), 1, 1);
  assert.deepEqual(pixel(out, 0, 0), [0, 0, 255, 128]);
});

test('non-integer downscales cover every input pixel', () => {
  const out = resampleArea(paint(3, 3, () => [10, 20, 30, 255]), 2);
  assert.deepEqual(pixel(out, 1, 1), [10, 20, 30, 255]);
});

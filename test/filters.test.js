import assert from 'node:assert/strict';
import { test } from 'node:test';
import { balance } from '../src/pipeline/balance.js';
import { autoTolerance, findGap, floodLevels, knockout } from '../src/pipeline/knockout.js';
import { applyTone, toneCurve } from '../src/pipeline/tone.js';
import { boxWidths, unsharp } from '../src/pipeline/unsharp.js';
import { inked, paint, pixel } from './helpers.js';

const BG = [230, 220, 200, 255];
const INK = [40, 50, 90, 255];

test('knockout removes the background reachable from the border', () => {
  // A ring of ink with background colour both outside and inside it.
  const img = paint(40, 40, (x, y) => {
    const d = Math.hypot(x - 19.5, y - 19.5);
    return d > 8 && d < 14 ? INK : BG;
  });
  const out = knockout(img, floodLevels(img), 12);
  assert.equal(pixel(out, 0, 0)[3], 0);
  assert.equal(pixel(out, 19, 19)[3], 255, 'enclosed background is kept');
  assert.equal(pixel(out, 19, 8)[3], 255, 'ink interior is opaque');
});

test('knockout keeps hard edges hard', () => {
  const img = paint(20, 20, (x, y) => (x >= 10 && y >= 5 && y < 15 ? INK : BG));
  const out = knockout(img, floodLevels(img), 12);
  assert.equal(pixel(out, 9, 10)[3], 0);
  assert.deepEqual(pixel(out, 10, 10), INK);
});

test('knockout un-mixes the background from anti-aliased edges', () => {
  // Column 10 is a 50/50 blend of background and ink.
  const mix = BG.map((v, c) => Math.round((v + INK[c]) / 2));
  const img = paint(30, 30, (x, y) => (y < 8 || y >= 22 || x < 10 ? BG : x === 10 ? mix : INK));
  const out = knockout(img, floodLevels(img), 12);
  const [r, g, b, a] = pixel(out, 10, 15);
  assert.ok(Math.abs(a - 128) <= 3, `alpha ${a}`);
  assert.ok(Math.abs(r - INK[0]) <= 3 && Math.abs(g - INK[1]) <= 3 && Math.abs(b - INK[2]) <= 3, `${r},${g},${b}`);
});

test('a different-coloured neighbour does not eat into the subject', () => {
  // A yellow block outlined in black on one side: yellow's edge pixels are not a background blend.
  const YELLOW = [250, 210, 40, 255];
  const img = paint(30, 30, (x, y) => (y < 8 || y >= 22 || x < 10 ? BG : x < 12 ? [20, 20, 20, 255] : YELLOW));
  const out = knockout(img, floodLevels(img), 12);
  assert.deepEqual(pixel(out, 12, 15), YELLOW);
});

test('line art cut off by the frame keeps its interior', () => {
  // A white-bodied character outlined in black, running off the bottom edge.
  const WHITE = [255, 255, 255, 255], BODY = [255, 250, 253, 255], LINE = [0, 0, 0, 255];
  const img = paint(60, 60, (x, y) => {
    const half = (y - 10) * 0.4;
    if (y < 10 || Math.abs(x - 29.5) > half + 2) return WHITE;
    return Math.abs(x - 29.5) > half || y < 12 ? LINE : BODY;
  });
  const out = knockout(img, floodLevels(img), 12);
  assert.equal(pixel(out, 2, 2)[3], 0);
  assert.equal(pixel(out, 29, 40)[3], 255, 'interior');
  assert.equal(pixel(out, 29, 59)[3], 255, 'interior at the frame');
  assert.equal(pixel(out, 2, 59)[3], 0, 'background beside it');
});

test('gaps in an outline are bridged so a white body isn’t flooded', () => {
  // A white body outlined in black, with a 3-pixel break in its left side, running off the bottom.
  const WHITE = [255, 255, 255, 255], LINE = [0, 0, 0, 255];
  const img = paint(80, 80, (x, y) => {
    const half = (y - 10) * 0.4, d = Math.abs(x - 39.5);
    if (y < 10 || d > half + 1.5) return WHITE;
    if (d > half - 0.5 || y < 12) return y >= 40 && y < 43 && x < 40 ? WHITE : LINE;
    return WHITE;
  });
  const flood = floodLevels(img);
  assert.equal(pixel(knockout(img, flood, 12), 39, 50)[3], 0, 'without bridging, the fill leaks in');
  const gap = findGap(flood, 80, 80, 12);
  assert.ok(gap >= 2 && gap <= 4, `gap ${gap}`);
  const out = knockout(img, flood, 12, gap);
  assert.equal(pixel(out, 39, 50)[3], 255, 'body');
  assert.equal(pixel(out, 39, 79)[3], 255, 'body at the frame');
  assert.equal(pixel(out, 2, 70)[3], 0, 'background beside it');
  assert.equal(pixel(out, 39, 3)[3], 0, 'background above it');
});

/**
 * A white disc outlined in black, with a stroke running off it into the background.
 * @param {number} width of the lines
 */
const outlined = (width) =>
  inked(80, 80, (x, y) => {
    const d = Math.hypot(x - 40.3, y - 40.7);
    return Math.abs(d - 22) < width / 2 || (d > 22 && x < 30 && Math.abs(y - 0.4 * x - 3) < width / 2);
  });

test('thin anti-aliased lines leave no light rim, and the white they enclose stays', () => {
  for (const width of [1, 1.5, 3]) {
    const out = knockout(outlined(width), floodLevels(outlined(width)), 12);
    for (let y = 0; y < 80; y++) {
      for (let x = 0; x < 80; x++) {
        const [r, , , a] = pixel(out, x, y);
        const d = Math.hypot(x + 0.5 - 40.3, y + 0.5 - 40.7);
        if (d < 22 - width / 2 - 1) assert.equal(a, 255, `width ${width}: interior ${x},${y}`);
        const edge = [[1, 0], [-1, 0], [0, 1], [0, -1]].some(([dx, dy]) => pixel(out, x + dx, y + dy)?.[3] === 0);
        if (a > 0 && edge) assert.ok(r <= 128, `width ${width}: light rim ${r} at ${x},${y}`);
      }
    }
  }
});

test('a 1-pixel line survives', () => {
  const out = knockout(outlined(1), floodLevels(outlined(1)), 12);
  // The stroke crosses column 15 around y = 9.
  const column = [6, 7, 8, 9, 10, 11, 12].map((y) => pixel(out, 15, y));
  const coverage = column.reduce((sum, [, , , a]) => sum + a, 0) / 255;
  assert.ok(coverage > 0.8 && coverage < 1.5, `coverage ${coverage}`);
  for (const [r, , , a] of column) if (a > 0) assert.ok(r < 64, `colour ${r}`);
});

test('isolated specks are removed, and a small separate dot above the limit stays', () => {
  const img = paint(128, 128, (x, y) => {
    const disc = Math.hypot(x - 60, y - 60) < 30;
    const dot = Math.hypot(x - 110, y - 110) < 3.5;
    const speck = x >= 10 && x < 12 && y >= 10 && y < 12;
    return disc || dot || speck ? INK : BG;
  });
  const out = knockout(img, floodLevels(img), 12);
  assert.equal(pixel(out, 10, 10)[3], 0, 'speck');
  assert.equal(pixel(out, 110, 110)[3], 255, 'dot');
  assert.equal(pixel(out, 60, 60)[3], 255, 'subject');
});

/**
 * A 512-pixel drawing of a closed, 4-pixel outline around a white palm, with a break `gap` pixels
 * wide in its left side and two finger lines inside.
 * @param {number} gap
 */
const hand = (gap) =>
  inked(512, 512, (x, y) => {
    const d = Math.hypot(Math.max(0, Math.abs(x - 256) - 60), Math.max(0, Math.abs(y - 270) - 80)) - 40;
    const finger = (Math.abs(y - 240) < 2 || Math.abs(y - 300) < 2) && x > 230 && x < 330;
    return (Math.abs(d) < 2 && !(x < 256 && Math.abs(y - 300) < gap / 2)) || finger;
  });

test('a gap in an outline narrower than about one emoji pixel is bridged, and the palm kept whole', () => {
  for (const gap of [2, 4, 6]) {
    const img = hand(gap);
    const out = knockout(img, floodLevels(img), 12);
    assert.equal(pixel(out, 10, 10)[3], 0, `gap ${gap}: background`);
    assert.equal(pixel(out, 150, 300)[3], 0, `gap ${gap}: background outside the break`);
    for (let y = 160; y < 380; y++) {
      for (let x = 160; x < 352; x++) {
        const d = Math.hypot(Math.max(0, Math.abs(x + 0.5 - 256) - 60), Math.max(0, Math.abs(y + 0.5 - 270) - 80)) - 40;
        if (d < -4) assert.equal(pixel(out, x, y)[3], 255, `gap ${gap}: palm at ${x},${y}`);
      }
    }
  }
});

test('a wide opening in an outline is not bridged', () => {
  const img = hand(24);
  assert.equal(pixel(knockout(img, floodLevels(img), 12), 256, 270)[3], 0);
});

test('notches between spikes are cleared to their tips', () => {
  // Three outlined spikes of hair rising from a band, with narrowing notches of background between them.
  const inside = (/** @type {number} */ x, /** @type {number} */ y) =>
    (y >= 200 && y < 240 && x >= 40 && x < 216) ||
    (y >= 60 && y < 200 && [78, 128, 178].some((cx) => Math.abs(x + 0.5 - cx) < (30 * (y - 60)) / 140));
  const img = paint(256, 256, (x, y) => {
    if (!inside(x, y)) return [255, 255, 255, 255];
    const edge = [[-2, 0], [2, 0], [0, -2], [0, 2]].some(([dx, dy]) => !inside(x + dx, y + dy));
    return edge ? INK : [190, 70, 70, 255];
  });
  const out = knockout(img, floodLevels(img), 12);
  assert.equal(pixel(out, 128, 150)[3], 255, 'spike');
  let notch = 0, kept = 0;
  for (let y = 120; y < 200; y++) {
    for (let x = 90; x < 116; x++) {
      if (inside(x, y)) continue;
      notch++;
      if (pixel(out, x, y)[3]) kept++;
    }
  }
  assert.ok(notch > 100 && kept === 0, `${kept} of ${notch} notch pixels kept`);
});

test('tolerance decides which outlines hold the fill back', () => {
  // A white disc ringed in light grey, about 19 ΔE×100 from the white around it.
  const img = paint(256, 256, (x, y) => {
    const d = Math.hypot(x - 127.5, y - 127.5);
    return d > 60 && d < 64 ? [200, 200, 200, 255] : [255, 255, 255, 255];
  });
  const flood = floodLevels(img);
  assert.equal(pixel(knockout(img, flood, 12), 128, 128)[3], 255, 'the ring is ink');
  assert.equal(pixel(knockout(img, flood, 12), 2, 2)[3], 0);
  assert.equal(pixel(knockout(img, flood, 25), 128, 128)[3], 0, 'the ring is background');
});

test('auto tolerance grows to cover a graded background', () => {
  const graded = paint(64, 64, (x, y) => {
    const t = Math.hypot(x - 32, y - 32) / 45;
    return Math.hypot(x - 32, y - 32) < 10 ? INK : [230 - 110 * (1 - t), 220 - 110 * (1 - t), 200 - 110 * (1 - t), 255];
  });
  const { levels } = floodLevels(graded);
  const t = autoTolerance(levels, 12, 30);
  assert.ok(t > 12 && t <= 30, `tolerance ${t}`);
  assert.equal(autoTolerance(floodLevels(paint(64, 64, (x, y) => (Math.hypot(x - 32, y - 32) < 10 ? INK : BG))).levels, 12, 30), 12);
});

test('the tone curve maps black, white and gamma', () => {
  const identity = toneCurve({ black: 0, white: 255, gamma: 1 });
  assert.ok(identity.every((v, i) => Math.abs(v - i / 1024) < 1e-6));
  const stretched = toneCurve({ black: 51, white: 204, gamma: 1 });
  assert.equal(stretched[0], 0);
  assert.equal(stretched[1024], 1);
  assert.ok(Math.abs(stretched[512] - 0.5) < 0.01);
  assert.ok(toneCurve({ black: 0, white: 255, gamma: 2 })[256] > 0.25);
});

test('neutral tone leaves colours alone', () => {
  const img = paint(16, 16, (x, y) => [x * 16, y * 16, (x * y) % 256, 255]);
  const out = applyTone(img, toneCurve({ black: 0, white: 255, gamma: 1 }));
  for (let i = 0; i < img.data.length; i++) assert.ok(Math.abs(out.data[i] - img.data[i]) <= 1, `index ${i}`);
});

test('brightening keeps colour instead of washing it out', () => {
  const navy = paint(1, 1, () => [44, 53, 84, 200]);
  const [r, g, b, a] = pixel(applyTone(navy, toneCurve({ black: 0, white: 255, gamma: 1.6 })), 0, 0);
  assert.equal(a, 200);
  assert.ok(r + g + b > 44 + 53 + 84 + 60, 'lighter');
  assert.ok(b - r >= 84 - 44, `still as blue: ${r},${g},${b}`);
});

test('box widths approximate the Gaussian', () => {
  const widths = boxWidths(23);
  assert.equal(widths.length, 3);
  const variance = widths.reduce((s, w) => s + (w * w - 1) / 12, 0);
  assert.ok(Math.abs(Math.sqrt(variance) - 23) < 1);
});

test('unsharp leaves flat areas alone and steepens edges, for fine and wide radii', () => {
  // A radius of 36 on a 300 px image is blurred on a grid 12 times coarser.
  for (const [size, radius] of [[32, 2], [300, 36]]) {
    const flat = paint(size, size, () => [120, 130, 140, 255]);
    assert.deepEqual(pixel(unsharp(flat, radius, 1), 16, 16), [120, 130, 140, 255]);
    const half = size / 2;
    const edge = paint(size, size, (x) => (x < half ? [80, 80, 80, 255] : [160, 160, 160, 255]));
    const out = unsharp(edge, radius, 1);
    assert.ok(pixel(out, half - 1, 16)[0] < 80, `radius ${radius}`);
    assert.ok(pixel(out, half, 16)[0] > 160, `radius ${radius}`);
    assert.ok(pixel(out, 0, 16)[0] >= 78 && pixel(out, size - 1, 16)[0] <= 162, `radius ${radius}: far from the edge`);
    assert.equal(pixel(out, half, 16)[3], 255);
  }
});

test('unsharp ignores the colour of transparent pixels', () => {
  const img = paint(32, 32, (x) => (x < 16 ? [255, 0, 0, 0] : [100, 100, 100, 255]));
  assert.deepEqual(pixel(unsharp(img, 3, 1), 16, 16), [100, 100, 100, 255]);
});

test('colour balance at strength 0, or with unit gains, leaves the image alone', () => {
  const img = paint(16, 16, (x, y) => [x * 16, y * 16, (x * y) % 256, 128 + x]);
  assert.deepEqual(balance(img, [1.4, 0.9, 0.6], 0).data, img.data);
  assert.deepEqual(balance(img, [1, 1, 1], 1).data, img.data);
});

test('colour balance scales channels in linear light and keeps alpha', () => {
  const grey = paint(1, 1, () => [128, 128, 128, 77]);
  const [r, g, b, a] = pixel(balance(grey, [1.2, 1, 0.8], 0.5), 0, 0);
  // Gains of 1.1 and 0.9 in linear light: 0.2158 × 1.1 and × 0.9, back to sRGB.
  assert.deepEqual([r, g, b, a], [134, 128, 122, 77]);
});

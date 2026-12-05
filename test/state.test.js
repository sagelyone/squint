import assert from 'node:assert/strict';
import { test } from 'node:test';
import { applyAuto } from '../src/state.js';

/** Settings for a new image, with every automatic value still following the crop. */
function fresh() {
  return {
    crop: { x: 0, y: 0, size: 100 },
    autoFit: true,
    region: null,
    auto: { tolerance: true, colorOn: true, tone: true, toneOn: true, local: true, sharpen: true, sharpenOn: true },
    knockout: { on: true, method: /** @type {const} */ ('simple'), tolerance: 12, cutoff: 25, edits: [] },
    color: { on: false, amount: 1 },
    tone: { on: true, black: 0, white: 255, gamma: 1.8 },
    local: { on: true, amount: 0.3 },
    sharpen: { on: false, amount: 0 },
  };
}

const measured = {
  crop: { x: 0, y: 0, size: 100 },
  tolerance: 20,
  color: { on: true },
  tone: { on: false, black: 0, white: 255, gamma: 1 },
  local: { amount: 0.4 },
  sharpen: { on: true, amount: 0.5 },
};

test('automatic values follow the crop', () => {
  const s = fresh();
  assert.equal(applyAuto(s, measured), true);
  assert.equal(s.knockout.tolerance, 20);
  assert.deepEqual(s.color, { on: true, amount: 1 });
  assert.deepEqual(s.tone, { on: false, black: 0, white: 255, gamma: 1 });
  assert.deepEqual(s.local, { on: true, amount: 0.4 });
  assert.deepEqual(s.sharpen, { on: true, amount: 0.5 });
  assert.equal(applyAuto(s, measured), false, 'nothing changes the second time');
});

test('automatic values stay put after a manual adjustment', () => {
  const s = fresh();
  // The user set the midtone and the tolerance, and turned Sharpen on.
  s.tone.gamma = 1.3;
  s.knockout.tolerance = 8;
  s.sharpen.on = true;
  s.auto.tone = s.auto.tolerance = s.auto.sharpenOn = false;
  applyAuto(s, { ...measured, sharpen: { on: false, amount: 0 } });
  assert.equal(s.tone.gamma, 1.3);
  assert.equal(s.knockout.tolerance, 8);
  assert.equal(s.tone.on, false, 'Tone was never turned on or off by hand, so it follows');
  assert.equal(s.sharpen.on, true, 'turning Sharpen on keeps it on');
  assert.equal(s.sharpen.amount, 0, 'but its amount still follows');
});

test('Correct colors keeps a hand setting while the cast is measured again', () => {
  const s = fresh();
  // The user turned it on at half strength; the next crop measures no cast.
  s.color = { on: true, amount: 0.5 };
  s.auto.colorOn = false;
  applyAuto(s, { ...measured, color: { on: false } });
  assert.deepEqual(s.color, { on: true, amount: 0.5 });
  s.auto.colorOn = true;
  applyAuto(s, { ...measured, color: { on: false } });
  assert.deepEqual(s.color, { on: false, amount: 0.5 }, 'once automatic again, it follows the crop');
});

test('Structure follows the crop until it is set by hand', () => {
  const s = fresh();
  s.local.amount = 0.25;
  s.auto.local = false;
  applyAuto(s, measured);
  assert.deepEqual(s.local, { on: true, amount: 0.25 });
  s.auto.local = true;
  applyAuto(s, measured);
  assert.deepEqual(s.local, { on: true, amount: 0.4 }, 'once automatic again, it follows the crop');
});

import { createImage } from '../src/pipeline/image.js';

/**
 * An image filled by fn(x, y) → [r, g, b, a].
 * @param {number} w
 * @param {number} h
 * @param {(x: number, y: number) => number[]} fn
 */
export function paint(w, h, fn) {
  const img = createImage(w, h);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) img.data.set(fn(x, y), (y * w + x) * 4);
  }
  return img;
}

/** @param {import('../src/pipeline/image.js').Img} img */
export function pixel(img, x, y) {
  return [...img.data.subarray((y * img.width + x) * 4, (y * img.width + x) * 4 + 4)];
}

/**
 * Black shapes on white, anti-aliased by s × s supersampling.
 * @param {number} w
 * @param {number} h
 * @param {(x: number, y: number) => boolean} ink whether the point (x, y) is inked
 * @param {number} [s]
 */
export function inked(w, h, ink, s = 4) {
  return paint(w, h, (x, y) => {
    let c = 0;
    for (let j = 0; j < s; j++) for (let i = 0; i < s; i++) if (ink(x + (i + 0.5) / s, y + (j + 0.5) / s)) c++;
    const v = Math.round(255 * (1 - c / (s * s)));
    return [v, v, v, 255];
  });
}

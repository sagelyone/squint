// @ts-check

/** Straight-alpha sRGB pixels, 4 bytes per pixel. @typedef {{ width: number, height: number, data: Uint8ClampedArray<ArrayBuffer> }} Img */

/**
 * @param {number} width
 * @param {number} height
 * @returns {Img}
 */
export function createImage(width, height) {
  return { width, height, data: new Uint8ClampedArray(width * height * 4) };
}

/**
 * Indices of the pixels on the edge of a width × height image, each listed once.
 * @param {number} width
 * @param {number} height
 */
export function borderIndices(width, height) {
  if (width === 0 || height === 0) return new Uint32Array(0);
  if (height === 1) return Uint32Array.from({ length: width }, (_, x) => x);
  if (width === 1) return Uint32Array.from({ length: height }, (_, y) => y);
  const out = new Uint32Array(2 * width + 2 * (height - 2));
  let n = 0;
  for (let x = 0; x < width; x++) {
    out[n++] = x;
    out[n++] = (height - 1) * width + x;
  }
  for (let y = 1; y < height - 1; y++) {
    out[n++] = y * width;
    out[n++] = y * width + width - 1;
  }
  return out;
}

/**
 * Per-channel median colour of the given pixels.
 * @param {Img} img
 * @param {ArrayLike<number>} indices
 * @returns {[number, number, number]}
 */
export function medianColor(img, indices) {
  const hist = new Uint32Array(768);
  for (let k = 0; k < indices.length; k++) {
    const p = indices[k] * 4;
    hist[img.data[p]]++;
    hist[256 + img.data[p + 1]]++;
    hist[512 + img.data[p + 2]]++;
  }
  const half = indices.length / 2;
  /** @param {number} c */
  const median = (c) => {
    let acc = 0;
    for (let v = 0; v < 256; v++) {
      acc += hist[c * 256 + v];
      if (acc >= half) return v;
    }
    return 255;
  };
  return [median(0), median(1), median(2)];
}

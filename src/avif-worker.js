// @ts-check
// AVIF encoding gets its own worker so that a slow encode never delays a render. The pipeline
// worker sends jobs over a MessagePort; this worker reports encoder status to the page.

/** jSquash's defaults (meta.js), with speed 6, 4:4:4 chroma, and alpha at the colour quality. */
const OPTIONS = {
  denoiseLevel: 0,
  tileColsLog2: 0,
  tileRowsLog2: 0,
  speed: 6,
  subsample: 3,
  chromaDeltaQ: false,
  sharpness: 0,
  tune: 0,
  enableSharpYUV: false,
  bitDepth: 8,
  lossless: false,
};

/** @type {Promise<import('../vendor/avif/avif_enc.js').AVIFModule> | undefined} */
let encoder;

function load() {
  encoder ??= import('../vendor/avif/avif_enc.js')
    .then((m) => m.default({ noInitialRun: true }))
    .then(
      (module) => {
        self.postMessage({ type: 'ready' });
        return module;
      },
      (e) => {
        self.postMessage({ type: 'failed' });
        throw e;
      },
    );
  return encoder;
}

/**
 * @param {MessagePort} port
 * @param {{ width: number, height: number, data: Uint8ClampedArray<ArrayBuffer>, quality: number }} job
 */
async function encode(port, { width, height, data, quality }) {
  try {
    const module = await load();
    const out = module.encode(new Uint8Array(data.buffer), width, height, {
      ...OPTIONS,
      quality,
      qualityAlpha: quality,
    });
    if (!out) throw new Error('Encoding failed');
    port.postMessage({ bytes: out.buffer }, [out.buffer]);
  } catch {
    port.postMessage({});
  }
}

self.onmessage = ({ data: msg }) => {
  if (msg.type === 'warm') load().catch(() => {});
  if (msg.type === 'port') {
    /** @type {MessagePort} */
    const port = msg.port;
    port.onmessage = ({ data }) => encode(port, data);
  }
};

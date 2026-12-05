// @ts-check
// Finds the subject of a photo with BiRefNet-lite, a segmentation model run by ONNX Runtime Web:
// on the GPU with WebGPU where there is a hardware adapter, otherwise on the CPU with WebAssembly.
// The runtime and model are fetched the first time they are needed, then cached by the service
// worker. On the CPU the model runs on several threads once the page is cross-origin isolated,
// which the service worker arranges from the second visit on, and on one before.
import { gpuAdapter } from './gpu.js';

const MODEL = new URL('../vendor/birefnet/model.onnx', import.meta.url);
/**
 * Each backend's WebAssembly runtime, and the sizes of it and the model, for download progress;
 * responses may be compressed in transit.
 */
const RUNTIMES = {
  webgpu: { url: new URL('../vendor/onnxruntime/ort-wasm-simd-threaded.asyncify.wasm', import.meta.url), bytes: 28747738 },
  wasm: { url: new URL('../vendor/onnxruntime/ort-wasm-simd-threaded.wasm', import.meta.url), bytes: 14848852 },
};
const MODEL_BYTES = 59651071;
/**
 * A GPU that takes longer than this, in milliseconds, to start the model or to run it has failed
 * without saying so, or is slower than the CPU would be.
 */
const GPU_MS = 10000;
const MEAN = [0.485, 0.456, 0.406];
const STD = [0.229, 0.224, 0.225];

/** @param {any} msg @param {Transferable[]} [transfer] */
const post = (msg, transfer = []) => self.postMessage(msg, { transfer });

/**
 * Rejects if `promise` takes longer than GPU_MS.
 * @template T
 * @param {Promise<T>} promise
 */
function inTime(promise) {
  /** @type {ReturnType<typeof setTimeout> | undefined} */
  let timer;
  const late = new Promise((_, reject) => (timer = setTimeout(() => reject(new Error('The GPU took too long')), GPU_MS)));
  return /** @type {Promise<T>} */ (Promise.race([promise, late])).finally(() => clearTimeout(timer));
}

let loaded = 0;
let total = 0;
let reported = -1;

/** A download that receives nothing for this long has stalled. */
const STALL_MS = 30000;

/** @param {URL} url */
async function download(url) {
  const abort = new AbortController();
  let timer = setTimeout(() => abort.abort(), STALL_MS);
  const res = await fetch(url, { signal: abort.signal });
  if (!res.ok || !res.body) throw new Error(`${url.pathname}: HTTP ${res.status}`);
  const reader = res.body.getReader();
  const chunks = [];
  let size = 0;
  for (let r = await reader.read(); !r.done; r = await reader.read()) {
    clearTimeout(timer);
    timer = setTimeout(() => abort.abort(), STALL_MS);
    const chunk = r.value;
    chunks.push(chunk);
    size += chunk.length;
    loaded += chunk.length;
    const percent = Math.min(99, Math.floor((100 * loaded) / total));
    if (percent !== reported) post({ type: 'progress', percent: (reported = percent), bytes: total });
  }
  clearTimeout(timer);
  const bytes = new Uint8Array(size);
  let at = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, at);
    at += chunk.length;
  }
  return bytes;
}

/**
 * Fetches the runtime and the model and starts the model on the GPU's adapter, or on the CPU.
 * @param {GPUAdapter | null} adapter
 */
async function start(adapter) {
  const runtime = adapter ? RUNTIMES.webgpu : RUNTIMES.wasm;
  loaded = 0;
  total = runtime.bytes + MODEL_BYTES;
  reported = -1;
  const [ort, wasm, model] = await Promise.all([
    adapter ? import('../vendor/onnxruntime/ort.webgpu.bundle.min.mjs') : import('../vendor/onnxruntime/ort.wasm.bundle.min.mjs'),
    download(runtime.url),
    download(MODEL),
  ]);
  ort.env.wasm.wasmBinary = wasm;
  if (adapter) ort.env.webgpu.adapter = adapter;
  const create = ort.InferenceSession.create(model, {
    executionProviders: [adapter ? 'webgpu' : 'wasm'],
    graphOptimizationLevel: 'all',
  });
  const session = await (adapter ? inTime(create) : create);
  return { ort, session, gpu: !!adapter };
}

/** Starts the model on the GPU if there is one, falling back to the CPU if that fails. */
async function load() {
  const adapter = await gpuAdapter();
  return (adapter && (await start(adapter).catch(() => null))) || start(null);
}

/** @type {ReturnType<typeof start> | null} */
let ready = null;

/**
 * @param {number} width
 * @param {number} height
 * @param {Uint8ClampedArray} data RGBA at the model's input size
 */
async function segment(width, height, data) {
  ready ??= load();
  let m = await ready;
  post({ type: 'running' });
  const n = width * height;
  const input = new Float32Array(3 * n);
  for (let i = 0; i < n; i++) {
    for (let c = 0; c < 3; c++) input[c * n + i] = (data[i * 4 + c] / 255 - MEAN[c]) / STD[c];
  }
  const feeds = { [m.session.inputNames[0]]: new m.ort.Tensor('float32', input, [1, 3, height, width]) };
  let out;
  try {
    out = await (m.gpu ? inTime(m.session.run(feeds)) : m.session.run(feeds));
  } catch (e) {
    if (!m.gpu) throw e;
    // A GPU that fails to run the model hands it to the CPU for good.
    m.session.release().catch(() => {});
    m = await (ready = start(null));
    out = await m.session.run(feeds);
  }
  return Float32Array.from(out[m.session.outputNames[0]].data.subarray(0, n));
}

self.onmessage = async ({ data: msg }) => {
  try {
    const logits = await segment(msg.width, msg.height, msg.data);
    post({ type: 'mask', id: msg.id, width: msg.width, height: msg.height, logits }, [logits.buffer]);
  } catch {
    ready = null;
    post({ type: 'error', id: msg.id });
  }
};

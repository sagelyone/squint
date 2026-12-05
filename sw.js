// @ts-check
// Serves Squint from cache first, so it works offline after one visit. Bump VERSION whenever any
// file changes; the new worker installs, takes over, and the next page load uses the new files.

const VERSION = 'squint-27';
// The segmentation model and its runtime are large and change rarely, so they are kept in their
// own cache across versions. Bump MODELS when any file under these paths changes.
const MODELS = 'squint-models-2';
const MODEL_PATHS = ['vendor/birefnet/', 'vendor/onnxruntime/'];
/** The files under them the segmentation worker fetches on each backend, which the page may ask to prefetch. */
const MODEL_FILES = {
  webgpu: ['vendor/birefnet/model.onnx', 'vendor/onnxruntime/ort-wasm-simd-threaded.asyncify.wasm', 'vendor/onnxruntime/ort.webgpu.bundle.min.mjs'],
  wasm: ['vendor/birefnet/model.onnx', 'vendor/onnxruntime/ort-wasm-simd-threaded.wasm', 'vendor/onnxruntime/ort.wasm.bundle.min.mjs'],
};

// Every file the page loads, except the AVIF encoder, which is cached the first time it is
// fetched, and the segmentation model and runtime, cached the first time Advanced removal runs or,
// on a fast connection, prefetched once the page is idle.
const PRECACHE = [
  './',
  'index.html',
  'style.css',
  'vendor/inter/inter.woff2',
  'icon.svg',
  'src/main.js',
  'src/theme.js',
  'src/state.js',
  'src/targets.js',
  'src/crop-ui.js',
  'src/gpu.js',
  'src/preview.js',
  'src/worker.js',
  'src/avif-worker.js',
  'src/segment-worker.js',
  'src/defaults.js',
  'src/pipeline/balance.js',
  'src/pipeline/color.js',
  'src/pipeline/crop.js',
  'src/pipeline/image.js',
  'src/pipeline/knockout.js',
  'src/pipeline/matte.js',
  'src/pipeline/resample.js',
  'src/pipeline/tone.js',
  'src/pipeline/touchup.js',
  'src/pipeline/unsharp.js',
];

/** @typedef {Event & { waitUntil(p: Promise<unknown>): void }} LifecycleEvent */
/** @typedef {Event & { request: Request, respondWith(r: Promise<Response>): void }} FetchEvent */
/** @typedef {LifecycleEvent & { data: unknown }} MessageEvt */
/**
 * The parts of ServiceWorkerGlobalScope used here; its full type can't share a program with DOM.
 * @typedef {{
 *   skipWaiting(): Promise<void>,
 *   registration: { scope: string },
 *   clients: { claim(): Promise<void> },
 *   addEventListener(type: 'install' | 'activate', fn: (e: LifecycleEvent) => void): void,
 *   addEventListener(type: 'fetch', fn: (e: FetchEvent) => void): void,
 *   addEventListener(type: 'message', fn: (e: MessageEvt) => void): void,
 * }} Scope
 */
const sw = /** @type {Scope} */ (/** @type {unknown} */ (self));

sw.addEventListener('install', (e) => {
  e.waitUntil(
    caches
      .open(VERSION)
      // Bypass the HTTP cache, which could hand back files older than this version.
      .then((cache) => cache.addAll(PRECACHE.map((u) => new Request(u, { cache: 'reload' }))))
      .then(() => sw.skipWaiting()),
  );
});

sw.addEventListener('activate', (e) => {
  e.waitUntil(
    caches
      .keys()
      .then((keys) =>
        Promise.all(keys.filter((k) => k !== VERSION && k !== MODELS).map((k) => caches.delete(k))),
      )
      // Control the page that installed the worker too, so a model it downloads is cached.
      .then(() => sw.clients.claim()),
  );
});

/**
 * The page and its workers with the headers that make them cross-origin isolated, which GitHub
 * Pages can't send, so the segmentation model can run on several threads. Every file is
 * same-origin, so requiring CORP of cross-origin ones blocks nothing.
 * @param {Request} request
 * @param {Response} response
 */
function isolate(request, response) {
  if (!response.ok || (request.mode !== 'navigate' && request.destination !== 'worker')) return response;
  const headers = new Headers(response.headers);
  headers.set('Cross-Origin-Opener-Policy', 'same-origin');
  headers.set('Cross-Origin-Embedder-Policy', 'require-corp');
  return new Response(response.body, { status: response.status, statusText: response.statusText, headers });
}

/**
 * Prefetches in progress, by URL. A request for one of their files fetches it afresh instead, as it
 * can't be served the part already downloaded, and stops the prefetch so the two don't compete.
 * @type {Map<string, AbortController>}
 */
const prefetching = new Map();

sw.addEventListener('message', (e) => {
  const msg = /** @type {{ type?: string, gpu?: boolean } | null} */ (e.data);
  if (msg?.type !== 'prefetch') return;
  e.waitUntil(
    caches.open(MODELS).then((cache) =>
      Promise.all(
        MODEL_FILES[msg.gpu ? 'webgpu' : 'wasm'].map(async (path) => {
          const url = new URL(path, sw.registration.scope).href;
          if (prefetching.has(url) || (await cache.match(url))) return;
          const abort = new AbortController();
          prefetching.set(url, abort);
          try {
            const response = await fetch(url, { signal: abort.signal });
            if (response.ok) await cache.put(url, response);
          } catch {
            // Left for the segmentation worker to download when it needs it.
          } finally {
            prefetching.delete(url);
          }
        }),
      ),
    ),
  );
});

sw.addEventListener('fetch', (e) => {
  const { request } = e;
  const url = new URL(request.url);
  if (request.method !== 'GET' || url.origin !== location.origin) return;
  const scope = new URL(/** @type {string} */ (sw.registration.scope));
  const path = url.pathname.slice(scope.pathname.length);
  const store = MODEL_PATHS.some((p) => path.startsWith(p)) ? MODELS : VERSION;
  e.respondWith(
    caches
      .match(request, { ignoreSearch: true })
      .then((hit) => {
        if (hit) return hit;
        prefetching.get(request.url)?.abort();
        return fetch(request).then((response) => {
          if (response.ok) {
            const copy = response.clone();
            caches.open(store).then((cache) => cache.put(request, copy));
          }
          return response;
        });
      })
      .then((response) => isolate(request, response)),
  );
});

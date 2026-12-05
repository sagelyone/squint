// @ts-check

/**
 * The GPU's WebGPU adapter, or null if there is no hardware one. A software fallback adapter runs
 * the segmentation model slower than WebAssembly on the CPU does.
 * @returns {Promise<GPUAdapter | null>}
 */
export async function gpuAdapter() {
  try {
    const adapter = await navigator.gpu?.requestAdapter();
    if (!adapter) return null;
    // Older browsers report this on the adapter rather than its info.
    const fallback = adapter.info?.isFallbackAdapter ?? /** @type {{ isFallbackAdapter?: boolean }} */ (adapter).isFallbackAdapter;
    return fallback ? null : adapter;
  } catch {
    return null;
  }
}

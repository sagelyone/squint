// Types for the parts of ONNX Runtime Web that Squint uses.
export class Tensor {
  constructor(type: 'float32', data: Float32Array, dims: readonly number[]);
  readonly data: Float32Array;
  readonly dims: readonly number[];
}
export class InferenceSession {
  static create(model: Uint8Array, options?: object): Promise<InferenceSession>;
  readonly inputNames: readonly string[];
  readonly outputNames: readonly string[];
  run(feeds: Record<string, Tensor>): Promise<Record<string, Tensor>>;
  release(): Promise<void>;
}
export const env: {
  wasm: { numThreads: number; wasmBinary?: ArrayBufferLike | Uint8Array };
  webgpu: { adapter?: GPUAdapter };
};

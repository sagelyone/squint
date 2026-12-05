// Types for the parts of jSquash's Emscripten encoder module that Squint uses.
export interface AVIFModule {
  encode(data: BufferSource, width: number, height: number, options: object): Uint8Array | null;
}
declare function factory(options: { noInitialRun: boolean }): Promise<AVIFModule>;
export default factory;

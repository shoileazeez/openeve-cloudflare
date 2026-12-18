import quickjsWasm from './quickjsWasm.wasm';
import encodingSo from './encodingSo.wasm';
import headersSo from './headersSo.wasm';
import urlSo from './urlSo.wasm';
import structuredCloneSo from './structuredCloneSo.wasm';

export { quickjsWasm };
export const quickjsWasiVersion = '__QUICKJS_WASI_VERSION__';
export const quickjsAssetDigests = __QUICKJS_ASSET_DIGESTS__;
export const quickjsExtensions = [
  { name: 'encoding', wasm: encodingSo },
  { name: 'headers', wasm: headersSo },
  { name: 'url', wasm: urlSo },
  { name: 'structured-clone', wasm: structuredCloneSo, initFn: 'qjs_ext_structured_clone_init' },
];

(globalThis[Symbol.for(`@workflow/core//quickjsCompiledAssets@${quickjsWasiVersion}/v1`)] ??= {}).promise = Promise.resolve({
  wasm: quickjsWasm,
  extensions: quickjsExtensions,
});

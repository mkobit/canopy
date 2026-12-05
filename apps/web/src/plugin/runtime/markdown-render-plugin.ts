import { once } from 'remeda';
import { WASIShim } from '@bytecodealliance/preview2-shim/instantiation';
import type { WasmHostBindings } from '@canopy/plugin-host';
// The transpiled component and its core modules are build-time artifacts of the
// `codegen:wit` pipeline (gitignored), regenerated before every build/test. The
// graph's stored `wasm_binary` is the same component; Tier-1 executes the
// build-time-transpiled artifact bundled with the app rather than JIT-transpiling
// the stored bytes (a runtime component transpiler is deferred with Tier 2).
// eslint-disable-next-line import/extensions -- jco emits `plugin.js`; the extension is required to resolve it
import { instantiate, type ImportObject, type Root } from '../markdown/transpiled/plugin.js';
import coreUrl from '../markdown/transpiled/plugin.core.wasm?url';
import core2Url from '../markdown/transpiled/plugin.core2.wasm?url';
import core3Url from '../markdown/transpiled/plugin.core3.wasm?url';
import core4Url from '../markdown/transpiled/plugin.core4.wasm?url';

const CORE_MODULE_URLS: Readonly<Record<string, string>> = {
  'plugin.core.wasm': coreUrl,
  'plugin.core2.wasm': core2Url,
  'plugin.core3.wasm': core3Url,
  'plugin.core4.wasm': core4Url,
};

const getCoreModule = async (name: string): Promise<WebAssembly.Module> => {
  const url = CORE_MODULE_URLS[name];
  if (url === undefined) {
    throw new Error(`Unknown Markdown plugin core module: ${name}`);
  }
  const response = await fetch(url);
  return WebAssembly.compile(await response.arrayBuffer());
};

// Isolate the jco ImportObject boundary coercion: WASIShim's preview2-shim types
// differ structurally from jco's generated ImportObject, and `plugin-manifest` is
// a pure record interface with no host functions.
const buildImportObject = (): Readonly<ImportObject> =>
  // eslint-disable-next-line @typescript-eslint/no-unsafe-type-assertion -- bridging @bytecodealliance/preview2-shim WASI import object to jco ImportObject
  ({
    ...new WASIShim().getImportObject(),
    'canopy:graph/plugin-manifest': {},
  }) as unknown as ImportObject;

// Instantiate the Markdown component once and reuse it across every block. WASI
// imports come from the sandboxed preview2 browser shim.
const instantiateOnce = once(async (): Promise<Root> =>
  instantiate(getCoreModule, buildImportObject()),
);

// `WasmGuestPlugin` adapter fed to `executeSandboxedGuestPlugin`. The Markdown
// guest declares no host capabilities, so `hostBindings` is unused; the guest's
// exported `render` returns the `{ html }` envelope (or throws a string, mapped
// to a thrown error by jco), which we re-serialize as the executor's JSON output.
export const markdownRenderGuest = async (
  _hostBindings: WasmHostBindings,
  inputJson: string,
): Promise<string> => {
  const root = await instantiateOnce();
  const output = root.contentRendering.render(inputJson);
  return JSON.stringify(output);
};

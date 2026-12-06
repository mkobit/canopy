# Web plugin & benchmark scripts

## Overview

This directory contains the WIT codegen and plugin-packaging CLI scripts (`wit-codegen.ts`, `package-plugin.ts`), their shared configuration types (`plugin-config.ts`), and manual WASM/worker render benchmarks (`bench-wasm-render.ts`, `bench-render-worker.ts`).

## Interface

- `[plugin-config.ts:PluginConfig]` Exported interface with `readonly` fields `name`, `entrypoint`, `world`, and `outDir`.
- `[plugin-config.ts:ConfigSchema]` Exported interface with `readonly` field `plugins: readonly PluginConfig[]`.
- `[bench-render-worker.ts:self.onmessage]` Worker message handler accepting `{ id: number; inputJson: string }` and posting `{ id: number; ok: boolean }`.
- `[bench-wasm-render.ts:main]` Top-level executable CLI benchmark entrypoint invoked at module load.
- `[package-plugin.ts:PackagePluginOptions]`, `[package-plugin.ts:runPackagePlugin]` Exported options interface (`readonly cwd?: string; readonly force?: boolean`) and plugin packaging runner (also invoked at module load when `import.meta.main`).
- `[wit-codegen.ts:WitCodegenOptions]`, `[wit-codegen.ts:runWitCodegen]`, `[wit-codegen.ts:isForceBypassRequested]`, `[wit-codegen.ts:getBundledJsName]`, `[wit-codegen.ts:getWorldSlug]`, `[wit-codegen.ts:collectWitCodegenInputFiles]`, `[wit-codegen.ts:getToolVersionTokens]`, `[wit-codegen.ts:computeFilesHash]`, `[wit-codegen.ts:hasAllWitCodegenOutputs]`, `[wit-codegen.ts:readCachedHash]`, `[wit-codegen.ts:writeCachedHash]` Exported options interface, WIT codegen/transpile pipeline runner (also invoked at module load when `import.meta.main`), force-bypass helper, and deterministic input-hashing/cache helpers.

## Invariants

- `[plugin-config.ts:PluginConfig]` and `[plugin-config.ts:ConfigSchema]` All properties and arrays are `readonly`.
- `[bench-render-worker.ts:self.onmessage]` Looks up `WORKER_GUESTS.get('fixture:interactive')` and executes `'render:interactive'`, posting `{ id, ok: false }` if guest or graph context is undefined.
- `[bench-wasm-render.ts:process.on]` Swallows only `uncaughtException` errors whose message includes `'tcp_wrap'`; instantiates `../src/plugin/markdown/transpiled/plugin.js` with `WASIShim({ sandbox: { enableNetwork: false } })`.
- `[package-plugin.ts:extractManifest]` Requires a `getManifest() { return ...; }` block in `plugin.entrypoint`; `[package-plugin.ts:runPackagePlugin]` skips packaging and returns `false` unless forced (`options.force`, `--force`, or `CANOPY_FORCE_WIT_CODEGEN=1`/`true`) when `src/plugin/types/.package-plugin-cache.json` (`version: 1`) matches the SHA-256 hash of `plugins.config.json`, `scripts/plugin-config.ts`, `scripts/package-plugin.ts`, and all plugin `plugin.wasm`/entrypoint files and all `plugin-node.json` outputs exist; otherwise writes `GraphNode` (`system:node:plugin-<slug>`) with Brotli-compressed base64 `wasm_binary` and JSON-stringified `manifest`, updates `.package-plugin-cache.json`, and returns `true`.
- `[wit-codegen.ts:runWitCodegen]` Skips codegen and returns `false` unless forced (`options.force`, `--force`, or `CANOPY_FORCE_WIT_CODEGEN=1`/`true`) when `src/plugin/types/.wit-codegen-cache.json` (`version: 1`) matches the SHA-256 hash of `witPath` (default `../../packages/plugin-host/schema-baselines/plugin.wit`), `package.json`, `plugins.config.json`, `scripts/plugin-config.ts`, `scripts/wit-codegen.ts`, configured plugin entrypoints, `src/plugin/**` (excluding generated outputs), and tool version tokens (`bun`, `jco`) and `hasAllWitCodegenOutputs` is `true`; otherwise runs `jco types`, `Bun.build` (target `'browser'`, format `'esm'`, external `canopy:graph/*`), `jco componentize`, and `jco transpile --instantiation` sequentially per plugin, throwing on non-zero exit codes, updates `.wit-codegen-cache.json`, and returns `true`.

## Side Effects

- `[bench-render-worker.ts:self.onmessage]` Creates a graph/context at module load, registers a worker `message` listener, and calls `self.postMessage`.
- `[bench-wasm-render.ts:main]` Registers a global `uncaughtException` listener, reads/compiles WASM files, spawns/terminates a Web Worker, and logs benchmark timings to stdout.
- `[package-plugin.ts:runPackagePlugin]` Reads `plugins.config.json`, guest entrypoints, `plugin.wasm` (evaluating `getManifest()` via `new Function`), and `src/plugin/types/.package-plugin-cache.json`; writes `<outDir>/plugin-node.json` and `.package-plugin-cache.json`; exits with code `1` on error when run as CLI.
- `[wit-codegen.ts:runWitCodegen]` Reads `plugins.config.json` and `src/plugin/types/.wit-codegen-cache.json`, spawns external `bunx jco` subprocesses, writes bundled JS, generated WIT/WASM/transpiled files, and `.wit-codegen-cache.json`, and exits with code `1` on error when run as CLI.

## Verification

- Run: `bun test`

# Web plugin system

## Overview

This directory adapts between `@canopy/graph` domain types (`PropertyValue`, `Node`, `Graph`) and WIT component-model representations via `draft-session-shim.ts`, and groups guest type declarations, first-party/mock guest implementations, and the Web Worker runtime.

## Interface

- `[draft-session-shim.ts:WitShimPropertyValue]`, `[draft-session-shim.ts:WitShimGraphNode]` Typed WIT shim structures.
- `[draft-session-shim.ts:mapTsValueToWit]`, `[draft-session-shim.ts:mapTsNodeToWit]` Pure conversion helpers from `@canopy/graph` types to WIT representations.
- `[draft-session-shim.ts:DraftSessionHandle]` Read-only handle over the projected `Graph` (`getParentRevision`, `getNode`, `queryNodes`, `[Symbol.dispose]`).
- Subdirectories:
  - [guest-types](./guest-types/README.md) — Ambient `.d.ts` declarations for `canopy:graph/render-plugin` and `canopy:graph/plugin`.
  - [markdown](./markdown/README.md) — First-party Tier-1 Markdown renderer guest plugin.
  - [mock](./mock/README.md) — Two-step mock wizard guest plugin (`WizardSession`).
  - [runtime](./runtime/README.md) — Tier-1 Markdown WASM adapter and Tier-2 Web Worker runtime.

## Invariants

- `[draft-session-shim.ts:mapTsValueToWit]` Maps integer numbers to `{ tag: 'integer', val: BigInt(value) }`, non-integer numbers to `{ tag: 'decimal', val: value }`, arrays to `'list-of-text'` filtered to strings, and `null`/`undefined`/unsupported values to `{ tag: 'none' }`.
- `[draft-session-shim.ts:DraftSessionHandle]` Reads exclusively from the projected read-only `Graph` passed at construction without mutating graph state.

## Side effects

- None; draft staging, commit, and discard are executed on the server via `CanopyV0Client` in `PluginProvider`.

## Verification

- Run: `bun test apps/web/src/context`

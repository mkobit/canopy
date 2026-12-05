# `@canopy/web`

## Overview

The `@canopy/web` application is the browser-based React SPA for Canopy, running as a thin client over `CanopyV0Client` (connecting to `VITE_CANOPY_SERVER_URL` or falling back to an in-process `canopy.v0` router backed by IndexedDB), providing graph exploration, block editing, schema authoring, `RenderSelector` view resolution, zero-trust permission prompts, and Tier-1/Tier-2 WASM plugin rendering.

## Subdirectories & boundaries

- Scripts: [scripts](./scripts/README.md) — WIT codegen, plugin packaging CLI scripts, and manual WASM/worker render benchmarks.
- Source: [src](./src/README.md) — Application bootstrap, UI `components`, React `context` providers, `pages`, `plugin` runtime/guests, and `utils`.

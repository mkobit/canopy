# Canopy server (`@canopy/server`)

## Overview

`apps/server` implements the standalone `canopy-server` HTTP and WebSocket host over `canopy.v0`. It manages multi-graph `EventLogStore` lifecycles (`memory`, `file`, `sqlite`), isolates `system:sysgraph` as the persistent catalog and policy store, enforces default-deny authorization (`forbid` overrides `permit`), streams live and replayed events over WebSocket, and wires `SysGraph` authorization into `@canopy/plugin-host` non-hermetic bindings.

## Interface

- `[src/index.ts:*]` Re-exports public symbols from `auth`, `server`, `storage`, `stream-hub`, and `sysgraph`, and runs the CLI entrypoint (`canopy-server`) when executed directly.
- `[src/server.ts:CanopyServerOptions]`, `[src/server.ts:CanopyServer]`, `[src/server.ts:createCanopyServer]` Server lifecycle factory, HTTP/WebSocket `Bun.serve` host, startup graph hydration, and `createPluginHostBindings`.
- `[src/storage.ts:StorageBackendKind]`, `[src/storage.ts:ServerStorageConfig]`, `[src/storage.ts:StorageFactory]`, `[src/storage.ts:createStorageFactory]` Backend factory for `'memory'`, `'file'`, and file-backed `'sqlite'` `EventLogStore` instances.
- `[src/sysgraph.ts:SYSGRAPH_ID]`, `[src/sysgraph.ts:CatalogedGraphEntry]`, `[src/sysgraph.ts:PolicyRule]`, `[src/sysgraph.ts:SysGraphManager]`, `[src/sysgraph.ts:initializeSysGraph]` Isolated `system:sysgraph` bootstrap, graph catalog persistence, and policy rule storage.
- `[src/auth.ts:Principal]`, `[src/auth.ts:PolicyDecision]`, `[src/auth.ts:AuthorizationPort]`, `[src/auth.ts:evaluatePolicyRules]`, `[src/auth.ts:createSysGraphAuthorizationPort]`, `[src/auth.ts:extractPrincipalFromRequest]` Default-deny policy evaluator and HTTP request principal extractor.
- `[src/stream-hub.ts:DEFAULT_WS_BUFFER_CAPACITY]`, `[src/stream-hub.ts:StreamSocketData]`, `[src/stream-hub.ts:StreamHub]`, `[src/stream-hub.ts:createStreamHub]` Bounded WebSocket stream hub with replay and `overflow_disconnect` handling.

## Invariants

- `[src/sysgraph.ts:SYSGRAPH_ID]` `system:sysgraph` runs in its own `EventLogStore` and `GraphSession`, is excluded from `listGraphs`, and is rejected with `FORBIDDEN` on `createGraph` and `deleteGraph`.
- `[src/auth.ts:evaluatePolicyRules]` Default-deny: requests without a matching `permit` rule are forbidden, and any matching `forbid` rule overrides `permit`.
- `[src/server.ts:createCanopyServer]` Authorizes every HTTP request before `router.dispatch` and every WebSocket upgrade (`GET /v0/graphs/{graphId}/streams/ws`) before upgrading; `createGraph` compensates `SysGraph` catalog failures with `closeEventLogStore`.
- `[src/stream-hub.ts:createStreamHub]` Bounds per-socket queued envelopes at `bufferCapacity` (default `1000`), emitting `'overflow_disconnect'` and closing on overflow.

## Side Effects

- `[src/storage.ts:createStorageFactory]` Reads/writes `device-id`, JSONL segment directories (`file`), and SQLite database files (`sqlite`) under `dataDir`.
- `[src/server.ts:createCanopyServer]` Binds a TCP HTTP/WebSocket listener via `Bun.serve`.
- `[src/sysgraph.ts:initializeSysGraph]` Appends bootstrap events to `system:sysgraph` when empty and commits catalog/policy nodes via `GraphSession.commit`.

## Verification

- Run: `bun test`

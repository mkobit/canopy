# Web React contexts

## Overview

This directory provides three React context providers (`StorageProvider`, `GraphProvider`, and `PluginProvider`) that select between remote HTTP (`VITE_CANOPY_SERVER_URL`) and in-process IndexedDB `CanopyV0Client` transports, project read-only `Graph` state from `canopy.v0` queries and transactions, and coordinate plugin discovery and server-backed wizard draft lifecycles.

## Interface

- `[storage-context.tsx:StorageProvider]` and `[storage-context.tsx:useStorage]` Context provider and hook exposing `client: CanopyV0Client | null`, `deviceId`, `principalId`, `isLoading`, and `error`.
- `[graph-context.tsx:GraphProvider]` and `[graph-context.tsx:useGraph]` Context provider and hook exposing `graph`, `appliedCommitSeq`, `entitySeqs`, `isLoading`, `error`, `loadGraph`, `closeGraph`, `refreshGraph`, `createNode`, `createEdge`, `updateNodeProperties`, `deleteNode`, `createNamespace`, `createNodeType`, `createEdgeType`, `createPropertyType`, and `commitBatch`.
- `[plugin-context.tsx:PluginProvider]` and `[plugin-context.tsx:usePlugin]` Context provider and hook exposing `loadedPlugins`, `menuItems`, `commands`, `activeWizard` (with `graphId` and `draftId`), `startWizard`, `submitWizardStep`, and `cancelWizard`.
- `[projection-helpers.ts:buildProvenance]`, `[projection-helpers.ts:decodePropertyEntries]`, `[projection-helpers.ts:encodePropertyMap]`, `[projection-helpers.ts:encodePropertyRecord]`, `[projection-helpers.ts:nodeRecordToNode]`, `[projection-helpers.ts:edgeRecordToEdge]`, `[projection-helpers.ts:buildProjectedGraph]` Pure helpers converting `canopy.v0` wire records to read-only `@canopy/graph` domain types.

## Invariants

- `[storage-context.tsx:StorageProvider]` Uses `createFetchCanopyV0Transport` when `VITE_CANOPY_SERVER_URL` is set; otherwise initializes `IndexedDBEventLog` and `GraphRegistry`, optionally seeds demo data, hydrates `initialGraphs`, and wraps `createCanopyV0InProcessHandlers` + `createCanopyV0ServerRouter` with `createInProcessCanopyV0Transport`.
- `[graph-context.tsx:GraphProvider]` Exposes only a projected read-only `Graph` (no `GraphSession`); routes all mutations through `client.transactions.commitTransaction`, refreshes projections with `minCommitSeq` read-your-writes consistency, and leaves local state untouched on commit failure.
- `[plugin-context.tsx:PluginProvider]` Creates, stages, commits, and discards wizard drafts through `client.transactions.*` and passes a read-only `DraftSessionHandle` backed by the projected `Graph`.

## Side effects

- `[storage-context.tsx:StorageProvider]` Reads `VITE_CANOPY_SERVER_URL`, `VITE_CANOPY_PRINCIPAL_ID`, and `VITE_CANOPY_DEMO_SEED`, initializes IndexedDB stores in local fallback mode, and updates React state.
- `[graph-context.tsx:GraphProvider]` Cancels in-flight requests via `AbortController`, invokes `CanopyV0Client` graph/query/bundle/transaction/stream endpoints, and updates React state.
- `[plugin-context.tsx:PluginProvider]` Invokes `client.transactions.createDraft`, `stageDraftOperations`, `commitDraft`, and `discardDraft`, and calls `refreshGraph` on completion.

## Verification

- Run: `bun test apps/web/src/context`

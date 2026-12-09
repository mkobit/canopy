# Canopy CLI source

## Overview

This directory implements the `canopy` Effect CLI, dynamic schema-driven shape commands, plugin hooks, and the `canopy mcp` JSON-RPC 2.0 stdio server over `@canopy/graph-access` (`createCanopyV0Client` + `createFetchCanopyV0Transport`).

## Interface

- `[index.ts:createCliProgram]` Builds the `canopy` root `Command` with shared global flags (`--url`, `--graph`, `--principal`, `--actor`, `--device-id`, `--json`), core subcommands (`graph`, `node`, `edge`, `query`, `view`, `schema`, `bundle`, `beads`, `mcp`), and plugin-registered subcommands.
- `[index.ts:rootCommand]` Default `createCliProgram()` root command instance.
- `[index.ts:runCli]` Runs `argv` through `matchDynamicShapeCreate` first or `Command.runWith` otherwise, wrapped in `runWithCliOutput` and `withExecutableErrorReporting` without mutating `process.argv`.
- `[plugin-hooks.ts:CanopyCliPlugin]` Immutable plugin hook interface (`id`, `registerCommands`, `beforeCommit`, `afterResponse`).
- `[mcp.ts:McpLineStream]` Immutable line-stream interface (`readLines: AsyncIterable<string>`, `writeLine`) for stdio JSON-RPC 2.0.
- `[mcp.ts:runMcpServer]` Handles `initialize`, `notifications/initialized`, `ping`, `tools/list`, and `tools/call` (`canopy_read_graph`, `canopy_execute_query`, `canopy_commit_transaction`, `canopy_get_schema`, `canopy_install_bundle`, `canopy_resolve_view`, `canopy_beads_pour`, `canopy_beads_claim`).
- `[cli-output.ts:withExecutableErrorReporting]` Wraps an `Effect` with `Effect.tapCause` to report non-interrupt, error-reported failures via `reportDiagnostic`.
- `[cli-output.ts:runWithCliOutput]` Runs a CLI `Effect` with a custom `CliOutput.Formatter` and `Console.Console` proxy that defers help output and reports `ShowHelp` errors.
- `[cli-output.ts:cliOutputLayer]` Constructs a `CliOutput.Formatter` rendering help text, option descriptions, command synopses, version, and error messages.

## Invariants

- `[dynamic-shape-command.ts:matchDynamicShapeCreate]` Scans past global flags before matching `node <ShapeName> create ...` and gives static `node` subcommands (`get`, `create`, `update`, `delete`) precedence.
- `[dynamic-shape-command.ts:runDynamicShapeCreate]` Resolves the target shape and property types from `client.bundles.getSchema`, coerces `--prop key=value` and `--<key> <value>` flags against `valueKind` and `cardinality`, enforces required properties, and commits via `client.transactions.commitTransaction`.
- `[mcp.ts:runMcpServer]` Maps `GraphAccessError` responses (including `CONCURRENCY_CONFLICT`) to MCP `isError: true` tool results and emits no response for JSON-RPC notifications.
- `[cli-output.ts:runWithCliOutput]` Defers at most one help write in `Ref<DeferredHelp>`; when `ShowHelp` fails with `error.errors.length > 0`, deferred help is suppressed and errors/diagnostics are emitted instead.
- `[index.ts:teardown]` Interrupt-only failures exit with status code `0` instead of delegating to `Runtime.defaultTeardown`.

## Side Effects

- `[context.ts:createCliClient]` Issues HTTP requests to the `canopy.v0` server via `fetch` with optional `x-canopy-principal` and `x-canopy-actor` headers.
- `[mcp.ts:createProcessStdioLineStream]` Reads newline-delimited JSON-RPC frames from `process.stdin` and writes responses to `process.stdout`.
- `[cli-output.ts:runWithCliOutput]` Intercepts `Console.Console.log` via a `Proxy`, flushes buffered help text, writes formatted errors to `Console.error`, and emits diagnostics via `Effect.logError`.
- `[index.ts:NodeRuntime.runMain]` Top-level check on `process.argv[1]` ending with `'index.ts'` or `'index.js'` executes `runCli(process.argv.slice(2))` with `NodeServices.layer`.

## Verification

- Run: `bun test apps/cli`

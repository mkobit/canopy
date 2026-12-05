# `@canopy/cli`

## Overview

The `@canopy/cli` application provides the `canopy` Effect CLI (`runCli`, `createCliProgram`, `rootCommand`) and stdio JSON-RPC 2.0 MCP server (`canopy mcp`) backed by the `canopy.v0` TypeSpec client SDK (`@canopy/graph-access`).

## Subdirectories & Boundaries

- Source: [src](./src/README.md) — Effect CLI command tree (`index.ts`), shared client/config context (`context.ts`), core subcommands (`commands/*`), dynamic schema-driven `node <ShapeName> create` interceptor (`dynamic-shape-command.ts`), plugin hooks (`plugin-hooks.ts`), MCP stdio server (`mcp.ts`), and custom CLI output/diagnostic formatting (`cli-output.ts`).

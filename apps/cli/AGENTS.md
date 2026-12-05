# apps/cli

Effect-based command-line entry point and MCP stdio server over the `canopy.v0` TypeSpec client SDK.

## Allowed dependencies

`@canopy/graph`, `@canopy/graph-access` (plus `@canopy/server` in `devDependencies` for E2E tests).
External: `effect`, `@effect/cli`, `@effect/platform-node`.

## Forbidden

- No React, no browser globals.
- Use Effect / `Result<T, E>` for I/O and error handling, not throw/try-catch.
- Do not add `eslint-disable` comments or mutable Node stream types.

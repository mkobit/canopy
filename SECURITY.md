# Security policy

## Reporting a vulnerability

Report security vulnerabilities privately through GitHub Security Advisories rather than opening a public issue.

1. Open the repository's **Security** tab on GitHub and select **Report a vulnerability**.
2. Include a description of the issue, affected package or workflow, reproduction steps, and potential impact.
3. Do not disclose details publicly until a fix or mitigation is available.

## Threat model and sandbox architecture

Canopy treats third-party plugins, foreign shared graphs, and untrusted inputs as untrusted by default:

- [Canopy v0 architecture](docs/architecture/canopy-v0-architecture.md) — Zero-trust foreign-graph viewing, hermetic WASM sandboxing, and capability-gated WIT host bindings.
- [Extension and execution model](docs/design/2026-02-08-extension-and-execution-model.md) — Capability manifests and WASM execution boundaries.
- [WASM plugin lifecycle and wizard](docs/design/2026-07-16-wasm-plugin-lifecycle-and-wizard.md) — Plugin installation, permission prompts, and trust transitions.
- [Safe rendering of untrusted plugin output](docs/research/2026-08-14-safe-rendering-untrusted-plugin-output.md) — Tier-1 sanitized closed Shadow DOM, Tier-2 opaque-origin sandboxed iframes, and DOMPurify sanitization.
- [Plugin host package](packages/plugin-host/README.md) — Fuel, memory, reentrancy, and timeout guards for guest WASM execution.
- [Graph access package](packages/graph-access/README.md) — Bounded query depth, cost, and stream limits.

## Supply-chain and dependency controls

- `bunfig.toml` sets `ignoreScripts = true` and `minimumReleaseAge = 172800` (48 hours) to block lifecycle scripts and newly published packages; do not bypass `minimumReleaseAge`.
- `.github/dependabot.yml` enforces a 14-day cooldown on dependency updates.
- `.github/workflows/codeql.yml` runs CodeQL static analysis for JavaScript and TypeScript on pushes to `main` and pull requests.
- `.github/workflows/security-audit.yml` runs `bun audit --audit-level=high` on pushes to `main`, pull requests, and weekly schedules.

### Dependency audit allowlist process

`bun audit --audit-level=high` fails CI on any new `high` or `critical` advisory.

When an advisory cannot be resolved immediately without violating `minimumReleaseAge` or waiting for an upstream release:

1. Verify whether the vulnerable code path is reachable in Canopy (for example, dev-only tooling or an unused platform branch).
2. Add `--ignore=<GHSA-ID>` to `.github/workflows/security-audit.yml` only with an explicit rationale and tracking issue.
3. Remove the `--ignore` flag as soon as a patched version satisfies `minimumReleaseAge` and passes CI.

Current baseline allowlisted advisories in `.github/workflows/security-audit.yml` (tracked for upstream/dev-dependency upgrades):

- `brace-expansion` (`GHSA-6j4f-fj2g-mc7p`, `GHSA-mh99-v99m-4gvg`, `GHSA-qhr7-859c-m2p7`, `GHSA-rgw5-rvv9-x895`): transitive devDependency via `eslint`, `typescript-eslint`, `@bytecodealliance/jco`, and `@storybook/react-vite`.
- `browserslist` (`GHSA-73wf-gq98-2v4g`, `GHSA-c83g-rgw3-j3cx`): transitive devDependency via `eslint-plugin-unicorn`, `eslint-plugin-react-hooks`, `autoprefixer`, and `@storybook/react`.
- `cross-spawn` (`GHSA-ghv9-86vm-4v8m`, `GHSA-m6qr-m48x-3xhh`): transitive devDependency via `eslint` (Windows batch/argument injection).
- `deepmerge-ts` (`GHSA-ggr8-5vv4-36mx`): transitive devDependency via `eslint-plugin-functional`.
- `dompurify` (`GHSA-hrxw-jjj6-2g2j`): `@canopy/web` dependency; awaiting patched `>=3.5.0` release.
- `tar` (`GHSA-25mm-r35j-6hgm`, `GHSA-3wwj-8j6r-q339`, `GHSA-4pf9-5fpx-xmr6`, `GHSA-6wwr-g865-f46r`, `GHSA-72fp-85cc-g945`, `GHSA-7c32-79xj-j3jp`, `GHSA-98v3-7xjr-fg83`, `GHSA-9hmx-4f52-v64x`, `GHSA-ffhw-4r4q-5cwv`, `GHSA-gvrf-jx37-rjv5`, `GHSA-hqgx-p3r3-2cfg`, `GHSA-jmj2-9c5q-vw73`, `GHSA-mhqm-9wj8-w7r4`, `GHSA-mpg7-vg3p-wc3m`, `GHSA-qv2w-fc3h-pm27`, `GHSA-rgjp-p5j7-w36x`, `GHSA-wpwg-r92p-fjjh`, `GHSA-xm6h-2993-3ch9`): transitive devDependency via `@bytecodealliance/jco` -> `@bytecodealliance/weval`.
- `ws` (`GHSA-37g9-w4hg-h9qr`): transitive dependency via `happy-dom`, `storybook`, and `@effect/platform-node-shared`.

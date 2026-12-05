# Permission prompts

## Overview

This directory provides browser-style permission prompt components for zero-trust foreign graph viewing and interactive plugin capability requests.

## Interface

- `[plugin-permission-prompt.tsx:PluginPermissionPromptProperties]` Props interface for `PluginPermissionPrompt`.
- `[plugin-permission-prompt.tsx:PluginPermissionPrompt]` Prompt banner offering **Allow once**, **Always allow for this graph**, and **Deny / Keep restricted** actions.

## Invariants

- `[plugin-permission-prompt.tsx:PluginPermissionPrompt]` Renders an accessible `region` with `data-testid="plugin-permission-prompt"`, `data-plugin-id`, and `data-graph-id` attributes, and dispatches user choices exclusively via callback props.

## Side effects

- None; state persistence and grant updates are delegated to the caller (`useRenderGrants`).

## Verification

- Run: `bun test apps/web/src/components/permissions`

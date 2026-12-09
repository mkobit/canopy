# View layout components

## Overview

This directory implements stateless React view layout components (`CardsLayout`, `DependencyLayout`, `KanbanLayout`, `ListLayout`, and `TableLayout`) plus `BeadsWorkflowPanel` that render `readonly Node[]` / `readonly Edge[]` collections and delegate user actions via callbacks.

## Interface

- `[beads-workflow-panel.tsx:BeadsWorkflowPanelData, BeadsWorkflowPanelEvents, BeadsWorkflowPanelProperties, BeadsWorkflowPanel]` Stateless Formula-to-Molecule pour toolbar (`onPourFormula`).
- `[cards-layout.tsx:CardsLayoutData]`, `[cards-layout.tsx:CardsLayoutEvents]`, `[cards-layout.tsx:CardsLayoutProperties]`, `[cards-layout.tsx:CardsLayout]` `React.FC<CardsLayoutProperties>` rendering nodes as cards.
- `[dependency-layout.tsx:DependencyLayoutData, DependencyLayoutEvents, DependencyLayoutProperties, DependencyLayout]` `React.FC<DependencyLayoutProperties>` rendering an SVG DAG (`dependency-graph-svg`) and dependency cards for `nodes` and connecting `edges`.
- `[kanban-layout.tsx:KanbanLayoutData, KanbanLayoutEvents, KanbanLayoutProperties, KanbanLayout]` `React.FC<KanbanLayoutProperties>` rendering status/group columns (`open`, `in_progress`, `blocked`, `deferred`, `closed`), cards, and optional `onClaimNode` CAS buttons.
- `[list-layout.tsx:ListLayoutData]`, `[list-layout.tsx:ListLayoutEvents]`, `[list-layout.tsx:ListLayoutProperties]`, `[list-layout.tsx:ListLayout]` `React.FC<ListLayoutProperties>` rendering nodes in optional grouped lists (`groupBy?: string`).
- `[table-layout.tsx:TableLayoutData]`, `[table-layout.tsx:TableLayoutEvents]`, `[table-layout.tsx:TableLayoutProperties]`, `[table-layout.tsx:TableLayout]` `React.FC<TableLayoutProperties>` rendering nodes in a table (`displayProperties?: readonly string[]`).

## Invariants

- All exported `*Data` and `*Events` prop fields are `readonly`.
- `[cards-layout.tsx:CardsLayout]`, `[dependency-layout.tsx:DependencyLayout]`, `[kanban-layout.tsx:KanbanLayout]`, `[list-layout.tsx:ListLayout]`, `[table-layout.tsx:TableLayout]` Render `'No nodes found.'` when `nodes.length === 0`.
- `[kanban-layout.tsx:KanbanLayout]` Defaults `groupBy` to `'status'`, shows default Beads lifecycle columns plus any extra discovered group keys sorted alphabetically, and renders a Claim button only on `'open'` cards when `onClaimNode` is supplied.
- `[dependency-layout.tsx:DependencyLayout]` Filters `edges` to endpoints present in `nodes` and bounds cycle-safe depth relaxation to `nodes.length` passes.
- `[list-layout.tsx:groupNodes]` Groups by `node.shape ?? 'Open'` when `groupBy === 'type'`, otherwise by string value of `node.properties.get(groupBy)` or `'Ungrouped'`, and sorts group keys via `localeCompare` without mutating input.
- `[list-layout.tsx:NodeListItem]` Displays string property `'name'` or falls back to `` `${node.id.slice(0, 8)}…` ``.
- `[table-layout.tsx:TableLayout]` Defaults columns to `['name', 'description']` when `displayProperties` is `undefined` or empty, always renders a leading `'Type'` column, and renders `'—'` when `node.properties.get(col) === undefined`.

## Side Effects

- `[beads-workflow-panel.tsx:BeadsWorkflowPanel]`, `[cards-layout.tsx:CardsLayout]`, `[dependency-layout.tsx:DependencyLayout]`, `[kanban-layout.tsx:KanbanLayout]`, `[list-layout.tsx:NodeListItem]`, `[table-layout.tsx:TableLayout]` Invoke caller-provided callbacks (`onNodeClick`, `onClaimNode`, `onPourFormula`) cleanly; no storage or network side effects.

## Verification

- Run: `bun test`

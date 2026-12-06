import React from 'react';
import type { Node } from '@canopy/graph';

export interface KanbanLayoutData {
  readonly nodes: readonly Node[];
  readonly groupBy?: string | undefined;
  readonly columns?: readonly string[] | undefined;
  readonly displayProperties?: readonly string[] | undefined;
}

export interface KanbanLayoutEvents {
  readonly onNodeClick: (node: Node) => unknown;
  readonly onClaimNode?: ((node: Node) => unknown) | undefined;
}

export type KanbanLayoutProperties = KanbanLayoutData & KanbanLayoutEvents;

const DEFAULT_KANBAN_COLUMNS: readonly string[] = [
  'open',
  'in_progress',
  'blocked',
  'deferred',
  'closed',
];

const readDisplayScalar = (node: Node, key: string): string | undefined => {
  const value = node.properties.get(key);
  if (typeof value === 'string' && value.length > 0) return value;
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  if (Array.isArray(value) && value.length > 0) return value.map(String).join(', ');
  return undefined;
};

const resolveGroupKey = (node: Node, groupBy: string): string => {
  return groupBy === 'type'
    ? (node.shape ?? 'open')
    : (readDisplayScalar(node, groupBy) ?? 'unassigned');
};

const formatColumnHeading = (column: string): string => {
  const normalized = column.replaceAll('_', ' ');
  return normalized.length === 0
    ? 'Unassigned'
    : `${normalized.charAt(0).toUpperCase()}${normalized.slice(1)}`;
};

interface KanbanCardProperties {
  readonly node: Node;
  readonly groupValue: string;
  readonly displayProperties: readonly string[];
  readonly onNodeClick: (node: Node) => unknown;
  readonly onClaimNode?: ((node: Node) => unknown) | undefined;
}

const KanbanCard: React.FC<KanbanCardProperties> = ({
  node,
  groupValue,
  displayProperties,
  onNodeClick,
  onClaimNode,
}) => {
  const title =
    readDisplayScalar(node, 'title') ??
    readDisplayScalar(node, 'name') ??
    `${node.id.slice(0, 12)}…`;
  const issueType = readDisplayScalar(node, 'issueType');
  const priority = readDisplayScalar(node, 'priority');
  const assignee = readDisplayScalar(node, 'assignee');
  const extraKeys = displayProperties.filter(
    (key) => !['title', 'name', 'issueType', 'priority', 'assignee', 'status'].includes(key),
  );
  const showClaimButton = onClaimNode !== undefined && groupValue === 'open';

  return (
    <div
      data-testid={`kanban-card-${node.id}`}
      onClick={() => {
        onNodeClick(node);
      }}
      className="p-3 bg-white border border-gray-200 rounded-md shadow-xs hover:border-blue-400 cursor-pointer space-y-2 transition-colors"
    >
      <div className="flex items-start justify-between gap-2">
        <span className="text-sm font-medium text-gray-900 leading-snug">{title}</span>
        {priority !== undefined && (
          <span className="shrink-0 text-[11px] font-mono px-1.5 py-0.5 rounded bg-slate-100 text-slate-700">
            P{priority}
          </span>
        )}
      </div>

      <div className="flex flex-wrap items-center gap-1.5 text-xs text-gray-600">
        {issueType !== undefined && (
          <span className="px-1.5 py-0.5 rounded bg-blue-50 text-blue-700 font-medium">
            {issueType}
          </span>
        )}
        {assignee !== undefined && (
          <span
            data-testid={`kanban-assignee-${node.id}`}
            className="px-1.5 py-0.5 rounded bg-emerald-50 text-emerald-700 font-mono"
          >
            @{assignee}
          </span>
        )}
        <span className="text-[11px] font-mono text-gray-400 truncate max-w-[140px]">
          {node.id}
        </span>
      </div>

      {extraKeys.length > 0 && (
        <dl className="space-y-0.5 text-xs text-gray-500">
          {extraKeys.map((key) => {
            const value = readDisplayScalar(node, key);
            return value === undefined ? null : (
              <div key={key} className="flex gap-1">
                <dt className="font-medium">{key}:</dt>
                <dd className="truncate">{value}</dd>
              </div>
            );
          })}
        </dl>
      )}

      {showClaimButton && (
        <div className="pt-1 flex justify-end">
          <button
            type="button"
            data-testid={`kanban-claim-${node.id}`}
            onClick={(event) => {
              event.stopPropagation();
              onClaimNode(node);
            }}
            className="px-2.5 py-1 text-xs font-medium rounded bg-blue-600 text-white hover:bg-blue-700 transition-colors"
          >
            Claim
          </button>
        </div>
      )}
    </div>
  );
};

export const KanbanLayout: React.FC<KanbanLayoutProperties> = ({
  nodes,
  groupBy = 'status',
  columns,
  displayProperties = [],
  onNodeClick,
  onClaimNode,
}) => {
  if (nodes.length === 0) {
    return <div className="p-8 text-center text-gray-500">No nodes found.</div>;
  }

  const baseColumns = columns ?? (groupBy === 'status' ? DEFAULT_KANBAN_COLUMNS : []);
  const discoveredColumns = [
    ...new Set(nodes.map((node) => resolveGroupKey(node, groupBy))),
  ].filter((col) => !baseColumns.includes(col));
  const allColumns = [...baseColumns, ...discoveredColumns.toSorted((a, b) => a.localeCompare(b))];

  return (
    <div
      data-testid="kanban-layout"
      className="p-4 flex gap-4 overflow-x-auto items-start min-h-full bg-gray-50"
    >
      {allColumns.map((column) => {
        const columnNodes = nodes.filter((node) => resolveGroupKey(node, groupBy) === column);
        return (
          <section
            key={column}
            data-testid={`kanban-column-${column}`}
            aria-label={formatColumnHeading(column)}
            className="w-72 shrink-0 bg-gray-100 rounded-lg border border-gray-200 p-3 space-y-3"
          >
            <header className="flex items-center justify-between">
              <h3 className="text-xs font-semibold uppercase tracking-wider text-gray-700">
                {formatColumnHeading(column)}
              </h3>
              <span className="text-xs font-mono px-1.5 py-0.5 rounded bg-gray-200 text-gray-700">
                {columnNodes.length}
              </span>
            </header>
            <div className="space-y-2">
              {columnNodes.map((node) => (
                <KanbanCard
                  key={node.id}
                  node={node}
                  groupValue={column}
                  displayProperties={displayProperties}
                  onNodeClick={onNodeClick}
                  onClaimNode={onClaimNode}
                />
              ))}
            </div>
          </section>
        );
      })}
    </div>
  );
};

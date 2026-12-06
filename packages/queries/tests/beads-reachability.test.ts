import { describe, expect, it } from 'bun:test';
import {
  addEdge,
  addNode,
  asDeviceId,
  asEdgeId,
  asGraphId,
  asInstant,
  asNodeId,
  asShapeId,
  createGraph,
  type Edge,
  type Graph,
  type Node,
  type PropertyValue,
} from '@canopy/graph';
import { executeQuery, executeQueryScanOnly } from '../src/engine';
import type { Query } from '../src/model';

const DEVICE_ID = asDeviceId('00000000-0000-0000-0000-00000000b001');
const ISSUE_SHAPE = asShapeId('beads:shape:issue');
const BLOCKS_EDGE = asShapeId('beads:edge:blocks');
const PARENT_EDGE = asShapeId('beads:edge:parent');

const withIssue = (graph: Graph, id: string, status: string, priority = 2): Graph => {
  const properties = new Map<string, PropertyValue>([
    ['title', `Issue ${id}`],
    ['issueType', 'task'],
    ['status', status],
    ['priority', priority],
  ]);
  const node: Node = {
    id: asNodeId(id),
    shape: ISSUE_SHAPE,
    properties,
    metadata: {
      created: asInstant('2026-01-01T00:00:00Z'),
      modified: asInstant('2026-01-01T00:00:00Z'),
      modifiedBy: DEVICE_ID,
    },
  };
  const added = addNode(graph, node, { deviceId: DEVICE_ID, validate: false });
  if (!added.ok) throw added.error;
  return added.value.graph;
};

const withEdge = (
  graph: Graph,
  id: string,
  shape: ReturnType<typeof asShapeId>,
  source: string,
  target: string,
): Graph => {
  const edge: Edge = {
    id: asEdgeId(id),
    shape,
    source: asNodeId(source),
    target: asNodeId(target),
    properties: new Map(),
    metadata: {
      created: asInstant('2026-01-01T00:00:00Z'),
      modified: asInstant('2026-01-01T00:00:00Z'),
      modifiedBy: DEVICE_ID,
    },
  };
  const added = addEdge(graph, edge, { deviceId: DEVICE_ID, validate: false });
  if (!added.ok) throw added.error;
  return added.value.graph;
};

const READY_QUERY: Query = {
  steps: [
    { kind: 'node-scan', shape: ISSUE_SHAPE },
    { kind: 'filter', predicate: { property: 'status', operator: 'eq', value: 'open' } },
    {
      kind: 'filter-match',
      mode: 'all',
      conditions: [
        {
          kind: 'reachable',
          exists: false,
          propagateAlong: [{ shape: PARENT_EDGE, direction: 'out' }],
          edges: [{ shape: BLOCKS_EDGE, direction: 'in' }],
          viaPredicates: [{ property: 'status', operator: 'neq', value: 'closed' }],
          targetPredicates: [{ property: 'status', operator: 'neq', value: 'closed' }],
        },
      ],
    },
    { kind: 'sort', sort: { property: 'priority', direction: 'asc' } },
  ],
};

describe('transitive reachability and multi-hop traversal', () => {
  it('propagates blocking from parent epics and transitive blocks chains without flagging open unblocked parents', () => {
    const created = createGraph(asGraphId('g-beads-reach-1'), 'Reachability 1');
    if (!created.ok) throw created.error;
    const graph0 = created.value;
    const graph1 = withIssue(graph0, 'epic-blocked', 'open', 1);
    const graph2 = withIssue(graph1, 'epic-free', 'open', 1);
    const graph3 = withIssue(graph2, 'blocker', 'open', 0);
    const graph4 = withIssue(graph3, 'child-under-blocked-epic', 'open', 1);
    const graph5 = withIssue(graph4, 'grandchild-under-blocked-epic', 'open', 1);
    const graph6 = withIssue(graph5, 'child-under-free-epic', 'open', 2);
    const graph7 = withIssue(graph6, 'closed-blocker', 'closed', 0);
    const graph8 = withIssue(graph7, 'unblocked-by-close', 'open', 3);

    const g9 = withEdge(graph8, 'e1', BLOCKS_EDGE, 'blocker', 'epic-blocked');
    const g10 = withEdge(g9, 'e2', PARENT_EDGE, 'child-under-blocked-epic', 'epic-blocked');
    const g11 = withEdge(
      g10,
      'e3',
      PARENT_EDGE,
      'grandchild-under-blocked-epic',
      'child-under-blocked-epic',
    );
    const g12 = withEdge(g11, 'e4', PARENT_EDGE, 'child-under-free-epic', 'epic-free');
    const g13 = withEdge(g12, 'e5', BLOCKS_EDGE, 'closed-blocker', 'unblocked-by-close');

    const ready = executeQuery(g13, READY_QUERY);
    const scanReady = executeQueryScanOnly(g13, READY_QUERY);
    expect(ready.ok).toBe(true);
    expect(scanReady.ok).toBe(true);
    if (!ready.ok || !scanReady.ok) return;

    const readyIds = ready.value.nodes.map((node) => node.id);
    expect(readyIds).toEqual([
      asNodeId('blocker'),
      asNodeId('epic-free'),
      asNodeId('child-under-free-epic'),
      asNodeId('unblocked-by-close'),
    ]);
    expect(scanReady.value.nodes.map((node) => node.id)).toEqual(readyIds);
  });

  it('supports id equality filters and bounded multi-hop traversal even with cycles', () => {
    const created = createGraph(asGraphId('g-beads-reach-2'), 'Reachability 2');
    if (!created.ok) throw created.error;
    const graph0 = created.value;
    const graph1 = withIssue(graph0, 'n1', 'open');
    const graph2 = withIssue(graph1, 'n2', 'open');
    const graph3 = withIssue(graph2, 'n3', 'open');
    const g4 = withEdge(graph3, 'e1', BLOCKS_EDGE, 'n1', 'n2');
    const g5 = withEdge(g4, 'e2', BLOCKS_EDGE, 'n2', 'n3');
    const g6 = withEdge(g5, 'e3', BLOCKS_EDGE, 'n3', 'n1');

    const transitiveQuery: Query = {
      steps: [
        { kind: 'node-scan', shape: ISSUE_SHAPE },
        { kind: 'filter', predicate: { property: 'id', operator: 'eq', value: 'n3' } },
        { kind: 'traversal', shape: BLOCKS_EDGE, direction: 'in', maxDepth: 10 },
      ],
    };

    const indexed = executeQuery(g6, transitiveQuery);
    const scanned = executeQueryScanOnly(g6, transitiveQuery);
    expect(indexed.ok).toBe(true);
    expect(scanned.ok).toBe(true);
    if (!indexed.ok || !scanned.ok) return;

    const ids = indexed.value.nodes.map((n) => n.id).toSorted((a, b) => a.localeCompare(b));
    expect(ids).toEqual([asNodeId('n1'), asNodeId('n2'), asNodeId('n3')]);
    expect(scanned.value.nodes.map((n) => n.id).toSorted((a, b) => a.localeCompare(b))).toEqual(
      ids,
    );
  });
});

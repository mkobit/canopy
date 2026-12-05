import type { Graph } from './graph';
import type { GraphEvent } from './events';
import type { Node } from './node';
import type { Edge } from './edge';
import type { NodeId, EdgeId, EventId, DeviceId, CommitSeq } from './identifiers';
import type { Instant } from './temporal';
import type { HlcTimestamp } from './hlc';
import { compareHlcTimestamp, synthesizeLegacyHlc } from './hlc';
import { lwwWins, projectGraph, sortEventsCausally } from './projection';
import type { Result } from './result';
import { ok } from './result';
import { validateBatch, type CommitError } from './batch-validation';
import { asCommitSeq, createBatchId, ZERO_COMMIT_SEQ } from './factories';
import { incrementalUpdateIndexes } from './indexes';
import { accumulateRevision } from './revision';

export interface PropertyWriterStamp {
  readonly eventId: EventId;
  readonly timestamp: Instant;
  readonly deviceId: DeviceId;
  readonly hlcTimestamp?: HlcTimestamp | undefined;
}

export function writerStampFromEvent(event: GraphEvent): PropertyWriterStamp {
  return {
    eventId: event.eventId,
    timestamp: event.timestamp,
    deviceId: event.deviceId,
    hlcTimestamp: event.hlcTimestamp,
  };
}

function propertyWriterWins(event: GraphEvent, writer: PropertyWriterStamp | undefined): boolean {
  if (writer === undefined) return true;
  if (event.hlcTimestamp === undefined && writer.hlcTimestamp === undefined) {
    if (event.timestamp !== writer.timestamp) {
      return event.timestamp > writer.timestamp;
    }
    return event.deviceId === writer.deviceId
      ? event.eventId > writer.eventId
      : event.deviceId > writer.deviceId;
  }
  const incomingHlc = event.hlcTimestamp ?? synthesizeLegacyHlc(event.timestamp, event.deviceId);
  const currentHlc = writer.hlcTimestamp ?? synthesizeLegacyHlc(writer.timestamp, writer.deviceId);
  const cmp = compareHlcTimestamp(incomingHlc, currentHlc);
  if (cmp !== 0) return cmp > 0;
  return event.deviceId === writer.deviceId
    ? event.eventId > writer.eventId
    : event.deviceId > writer.deviceId;
}

/**
Per-entity merge bookkeeping: which event last wrote each property
(removals count as writes), and whether the entity is permanently
tombstoned. Display metadata (modified/modifiedBy/hlcTimestamp) lives on the Node/Edge
itself in the graph and is kept in sync via the same lwwWins comparator
canonical projection uses, so it converges to the identical value.
*/
export interface EntityMergeMeta {
  readonly exists: boolean;
  readonly tombstoned: boolean;
  readonly propertyWriters: ReadonlyMap<string, PropertyWriterStamp>;
}

function emptyMeta(): EntityMergeMeta {
  return { exists: false, tombstoned: false, propertyWriters: new Map() };
}

/**
A batchId group (or a singleton for events with no batchId) parked on an unmet dependency.
*/
interface PendingGroup {
  readonly id: number;
  readonly events: readonly GraphEvent[];
  readonly firstSeenEventId: EventId;
}

export interface MergeState {
  readonly nodeMeta: ReadonlyMap<NodeId, EntityMergeMeta>;
  readonly edgeMeta: ReadonlyMap<EdgeId, EntityMergeMeta>;
  readonly pendingGroups: ReadonlyMap<number, PendingGroup>;
  readonly pendingByDependency: ReadonlyMap<string, ReadonlySet<number>>;
  readonly nextPendingId: number;
  readonly headCommitSeq: CommitSeq;
  readonly entitySeqs: ReadonlyMap<NodeId | EdgeId, CommitSeq>;
}

export function createMergeState(): MergeState {
  return {
    nodeMeta: new Map(),
    edgeMeta: new Map(),
    pendingGroups: new Map(),
    pendingByDependency: new Map(),
    nextPendingId: 0,
    headCommitSeq: ZERO_COMMIT_SEQ,
    entitySeqs: new Map(),
  };
}

export interface ResolvedEventCommitSeq {
  readonly event: GraphEvent;
  readonly commitSeq: CommitSeq;
}

export interface ResolvedCommitSeqBatch {
  readonly entries: readonly ResolvedEventCommitSeq[];
  readonly headCommitSeq: CommitSeq;
}

/**
Deterministically assigns effective `commitSeq` values to a sequence of events
starting from `startingSeq`. Stamped events preserve `event.commitSeq`; consecutive
legacy events lacking `commitSeq` that share a non-undefined `batchId` share one
incremented sequence, and legacy events without `batchId` increment by 1 each.
*/
export function resolveEventCommitSeqs(
  events: readonly GraphEvent[],
  startingSeq: CommitSeq = ZERO_COMMIT_SEQ,
): ResolvedCommitSeqBatch {
  const cursorCell = {
    current: {
      head: startingSeq as number,
      lastLegacyBatchId: undefined as string | undefined,
    },
  };
  const entries = events.map((event): ResolvedEventCommitSeq => {
    const previous = cursorCell.current;
    if (event.commitSeq !== undefined) {
      cursorCell.current = {
        head: Math.max(previous.head, event.commitSeq),
        lastLegacyBatchId: undefined,
      };
      return { event, commitSeq: event.commitSeq };
    }
    if (event.batchId !== undefined && event.batchId === previous.lastLegacyBatchId) {
      return { event, commitSeq: asCommitSeq(previous.head) };
    }
    const nextHead = previous.head + 1;
    cursorCell.current = { head: nextHead, lastLegacyBatchId: event.batchId };
    return { event, commitSeq: asCommitSeq(nextHead) };
  });

  return { entries, headCommitSeq: asCommitSeq(cursorCell.current.head) };
}

export interface StalePendingWarning {
  readonly dependencyKey: string;
  readonly eventIds: readonly EventId[];
  readonly ageMs: number;
}

export interface MergeResult {
  readonly state: MergeState;
  readonly graph: Graph;
  /**
  Events actually applied to the graph by this call, including any drained pending groups.
  */
  readonly applied: readonly GraphEvent[];
  readonly stale: readonly StalePendingWarning[];
}

export const DEFAULT_STALE_THRESHOLD_MS = 5 * 60 * 1000;

/**
Decodes the 48-bit unix-ms timestamp embedded in a UUIDv7 eventId. Inverse of history.ts's encoding.
*/
export function epochMsFromEventId(eventId: EventId): number {
  const hex = eventId.replaceAll('-', '').slice(0, 12);
  return Number.parseInt(hex, 16);
}

function dependencyKeysFor(event: GraphEvent): readonly string[] {
  switch (event.type) {
    case 'NodeCreated': {
      return [];
    }
    case 'NodePropertiesUpdated':
    case 'NodeDeleted': {
      return [`node:${event.id}`];
    }
    case 'EdgeCreated': {
      return [`node:${event.source}`, `node:${event.target}`];
    }
    case 'EdgePropertiesUpdated':
    case 'EdgeDeleted': {
      return [`edge:${event.id}`];
    }
    case 'WorkflowStarted':
    case 'WorkflowCompleted':
    case 'ShapeMigrationRegistered': {
      return [];
    }
    case 'ShapeMigrationSwapped': {
      return [
        ...event.migratedNodes.map((patch) => `node:${patch.id}`),
        ...event.migratedEdges.map((patch) => `edge:${patch.id}`),
      ];
    }
    default: {
      return [];
    }
  }
}

function updateTemporalMetadata(current: Graph['metadata'], event: GraphEvent): Graph['metadata'] {
  const isWins = lwwWins(
    { timestamp: event.timestamp, deviceId: event.deviceId, hlcTimestamp: event.hlcTimestamp },
    {
      timestamp: current.modified,
      deviceId: current.modifiedBy,
      hlcTimestamp: current.hlcTimestamp,
    },
  );
  if (!isWins) {
    return current;
  }
  return {
    ...current,
    modified: event.timestamp,
    modifiedBy: event.deviceId,
    ...(event.hlcTimestamp !== undefined && { hlcTimestamp: event.hlcTimestamp }),
  };
}

function computeNodeCreated(
  nodes: ReadonlyMap<NodeId, Node>,
  nodeMeta: ReadonlyMap<NodeId, EntityMergeMeta>,
  event: Extract<GraphEvent, Readonly<{ type: 'NodeCreated' }>>,
): Readonly<{ node: Node; meta: EntityMergeMeta }> | undefined {
  const meta =
    nodeMeta.get(event.id) ??
    (nodes.has(event.id)
      ? { exists: true, tombstoned: false, propertyWriters: new Map() }
      : emptyMeta());
  if (meta.tombstoned || meta.exists) {
    return undefined;
  }

  const propertyWriters = new Map<string, PropertyWriterStamp>();
  const writerStamp = writerStampFromEvent(event);

  for (const key of event.properties.keys()) {
    propertyWriters.set(key, writerStamp);
  }

  const node: Node = {
    id: event.id,
    ...(event.shapeId !== undefined && { shape: event.shapeId }),
    properties: event.properties,
    metadata: {
      created: event.timestamp,
      modified: event.timestamp,
      modifiedBy: event.deviceId,
      ...(event.hlcTimestamp !== undefined && { hlcTimestamp: event.hlcTimestamp }),
    },
  };

  return { node, meta: { exists: true, tombstoned: false, propertyWriters } };
}

function computeNodeUpdated(
  nodes: ReadonlyMap<NodeId, Node>,
  nodeMeta: ReadonlyMap<NodeId, EntityMergeMeta>,
  event: Extract<GraphEvent, Readonly<{ type: 'NodePropertiesUpdated' }>>,
): Readonly<{ node: Node; meta: EntityMergeMeta }> | undefined {
  const meta =
    nodeMeta.get(event.id) ??
    (nodes.has(event.id)
      ? { exists: true, tombstoned: false, propertyWriters: new Map() }
      : undefined);
  const node = nodes.get(event.id);
  if (!meta || !node || !meta.exists || meta.tombstoned) {
    return undefined;
  }

  const propertyWriters = new Map(meta.propertyWriters);
  const properties = new Map(node.properties);
  const writerStamp = writerStampFromEvent(event);

  for (const [key, value] of event.changes) {
    const writer = propertyWriters.get(key);
    if (!propertyWriterWins(event, writer)) {
      continue;
    }
    properties.set(key, value);
    propertyWriters.set(key, writerStamp);
  }

  const isTouchWins = lwwWins(
    {
      timestamp: event.timestamp,
      deviceId: event.deviceId,
      hlcTimestamp: event.hlcTimestamp,
    },
    {
      timestamp: node.metadata.modified,
      deviceId: node.metadata.modifiedBy,
      hlcTimestamp: node.metadata.hlcTimestamp,
    },
  );

  const updatedNode: Node = {
    ...node,
    properties,
    metadata: isTouchWins
      ? {
          ...node.metadata,
          modified: event.timestamp,
          modifiedBy: event.deviceId,
          ...(event.hlcTimestamp !== undefined && { hlcTimestamp: event.hlcTimestamp }),
        }
      : node.metadata,
  };

  return { node: updatedNode, meta: { ...meta, propertyWriters } };
}

function computeNodeDeleted(
  nodes: ReadonlyMap<NodeId, Node>,
  edges: ReadonlyMap<EdgeId, Edge>,
  nodeMeta: ReadonlyMap<NodeId, EntityMergeMeta>,
  event: Extract<GraphEvent, Readonly<{ type: 'NodeDeleted' }>>,
): Readonly<{ meta: EntityMergeMeta; touchingEdgeIds: readonly EdgeId[] }> | undefined {
  const meta =
    nodeMeta.get(event.id) ??
    (nodes.has(event.id)
      ? { exists: true, tombstoned: false, propertyWriters: new Map() }
      : undefined);
  if (!meta || !meta.exists || meta.tombstoned) {
    return undefined;
  }

  const touchingEdgeIds = new Set<EdgeId>();
  for (const edge of edges.values()) {
    if (edge.source === event.id || edge.target === event.id) {
      touchingEdgeIds.add(edge.id);
    }
  }

  return {
    meta: { ...meta, tombstoned: true },
    touchingEdgeIds: [...touchingEdgeIds],
  };
}

function computeEdgeCreated(
  nodes: ReadonlyMap<NodeId, Node>,
  edges: ReadonlyMap<EdgeId, Edge>,
  edgeMeta: ReadonlyMap<EdgeId, EntityMergeMeta>,
  event: Extract<GraphEvent, Readonly<{ type: 'EdgeCreated' }>>,
): Readonly<{ edge?: Edge; meta: EntityMergeMeta }> | undefined {
  const meta =
    edgeMeta.get(event.id) ??
    (edges.has(event.id)
      ? { exists: true, tombstoned: false, propertyWriters: new Map() }
      : emptyMeta());
  if (meta.tombstoned || meta.exists) {
    return undefined;
  }
  // Defensive: dependency tracking only proves the endpoints were ever
  // created, not that they are still live. A dangling reference here
  // means the endpoint was deleted before this (out-of-order) arrival.
  if (!nodes.has(event.source) || !nodes.has(event.target)) {
    return { meta: { exists: true, tombstoned: true, propertyWriters: new Map() } };
  }

  const propertyWriters = new Map<string, PropertyWriterStamp>();
  const writerStamp = writerStampFromEvent(event);

  for (const key of event.properties.keys()) {
    propertyWriters.set(key, writerStamp);
  }

  const edge: Edge = {
    id: event.id,
    ...(event.shapeId !== undefined && { shape: event.shapeId }),
    source: event.source,
    target: event.target,
    properties: event.properties,
    metadata: {
      created: event.timestamp,
      modified: event.timestamp,
      modifiedBy: event.deviceId,
      ...(event.hlcTimestamp !== undefined && { hlcTimestamp: event.hlcTimestamp }),
    },
  };

  return { edge, meta: { exists: true, tombstoned: false, propertyWriters } };
}

function computeEdgeUpdated(
  edges: ReadonlyMap<EdgeId, Edge>,
  edgeMeta: ReadonlyMap<EdgeId, EntityMergeMeta>,
  event: Extract<GraphEvent, Readonly<{ type: 'EdgePropertiesUpdated' }>>,
): Readonly<{ edge: Edge; meta: EntityMergeMeta }> | undefined {
  const meta =
    edgeMeta.get(event.id) ??
    (edges.has(event.id)
      ? { exists: true, tombstoned: false, propertyWriters: new Map() }
      : undefined);
  const edge = edges.get(event.id);
  if (!meta || !edge || !meta.exists || meta.tombstoned) {
    return undefined;
  }

  const propertyWriters = new Map(meta.propertyWriters);
  const properties = new Map(edge.properties);
  const writerStamp = writerStampFromEvent(event);

  for (const [key, value] of event.changes) {
    const writer = propertyWriters.get(key);
    if (!propertyWriterWins(event, writer)) {
      continue;
    }
    properties.set(key, value);
    propertyWriters.set(key, writerStamp);
  }

  const isTouchWins = lwwWins(
    {
      timestamp: event.timestamp,
      deviceId: event.deviceId,
      hlcTimestamp: event.hlcTimestamp,
    },
    {
      timestamp: edge.metadata.modified,
      deviceId: edge.metadata.modifiedBy,
      hlcTimestamp: edge.metadata.hlcTimestamp,
    },
  );

  const updatedEdge: Edge = {
    ...edge,
    properties,
    metadata: isTouchWins
      ? {
          ...edge.metadata,
          modified: event.timestamp,
          modifiedBy: event.deviceId,
          ...(event.hlcTimestamp !== undefined && { hlcTimestamp: event.hlcTimestamp }),
        }
      : edge.metadata,
  };

  return { edge: updatedEdge, meta: { ...meta, propertyWriters } };
}

function computeEdgeDeleted(
  edges: ReadonlyMap<EdgeId, Edge>,
  edgeMeta: ReadonlyMap<EdgeId, EntityMergeMeta>,
  event: Extract<GraphEvent, Readonly<{ type: 'EdgeDeleted' }>>,
): EntityMergeMeta | undefined {
  const meta =
    edgeMeta.get(event.id) ??
    (edges.has(event.id)
      ? { exists: true, tombstoned: false, propertyWriters: new Map() }
      : undefined);
  return !meta || !meta.exists || meta.tombstoned ? undefined : { ...meta, tombstoned: true };
}

function computeMigratedEntityMetadata(
  current: Node['metadata'],
  event: GraphEvent,
): Node['metadata'] {
  const isTouchWins = lwwWins(
    {
      timestamp: event.timestamp,
      deviceId: event.deviceId,
      hlcTimestamp: event.hlcTimestamp,
    },
    {
      timestamp: current.modified,
      deviceId: current.modifiedBy,
      hlcTimestamp: current.hlcTimestamp,
    },
  );
  return isTouchWins
    ? {
        ...current,
        modified: event.timestamp,
        modifiedBy: event.deviceId,
        ...(event.hlcTimestamp !== undefined && { hlcTimestamp: event.hlcTimestamp }),
      }
    : current;
}

function computeMigratedEntityMeta(
  existingMeta: EntityMergeMeta | undefined,
  properties: Node['properties'],
  writerStamp: PropertyWriterStamp,
): EntityMergeMeta {
  const base = existingMeta ?? { exists: true, tombstoned: false, propertyWriters: new Map() };
  const propertyWriters = new Map<string, PropertyWriterStamp>();
  for (const key of properties.keys()) {
    propertyWriters.set(key, writerStamp);
  }
  return {
    ...base,
    exists: true,
    tombstoned: false,
    propertyWriters,
  };
}

function isNodeEvent(
  event: GraphEvent,
): event is Extract<
  GraphEvent,
  Readonly<{ type: 'NodeCreated' | 'NodePropertiesUpdated' | 'NodeDeleted' }>
> {
  switch (event.type) {
    case 'NodeCreated':
    case 'NodePropertiesUpdated':
    case 'NodeDeleted': {
      return true;
    }
    case 'EdgeCreated':
    case 'EdgePropertiesUpdated':
    case 'EdgeDeleted':
    case 'WorkflowStarted':
    case 'WorkflowCompleted':
    case 'ShapeMigrationRegistered':
    case 'ShapeMigrationSwapped': {
      return false;
    }
  }
}

function advanceIndexesForEvent(
  input: Readonly<{
    baseGraph: Graph;
    indexes: NonNullable<Graph['_indexes']>;
    event: GraphEvent;
    metadata: Graph['metadata'];
    revision: Graph['revision'];
    nodes: ReadonlyMap<NodeId, Node>;
    edges: ReadonlyMap<EdgeId, Edge>;
    previousNode: Node | undefined;
    previousEdge: Edge | undefined;
  }>,
): NonNullable<Graph['_indexes']> {
  const emptyNodes: ReadonlyMap<NodeId, Node> = new Map();
  const emptyEdges: ReadonlyMap<EdgeId, Edge> = new Map();
  const nextGraph: Graph = {
    ...input.baseGraph,
    metadata: input.metadata,
    revision: input.revision,
    nodes: input.nodes,
    edges: input.edges,
    _indexes: input.indexes,
  };
  const previousGraph: Graph = {
    ...input.baseGraph,
    metadata: input.metadata,
    revision: input.revision,
    nodes:
      input.previousNode === undefined
        ? emptyNodes
        : new Map([[input.previousNode.id, input.previousNode]]),
    edges:
      input.previousEdge === undefined
        ? emptyEdges
        : new Map([[input.previousEdge.id, input.previousEdge]]),
    _indexes: input.indexes,
  };
  return incrementalUpdateIndexes(input.indexes, input.event, previousGraph, nextGraph);
}

function unmetDependencyKeysForEvent(
  event: GraphEvent,
  nodes: ReadonlyMap<NodeId, Node>,
  edges: ReadonlyMap<EdgeId, Edge>,
  nodeMeta: ReadonlyMap<NodeId, EntityMergeMeta>,
  edgeMeta: ReadonlyMap<EdgeId, EntityMergeMeta>,
  createdInGroup: ReadonlySet<string>,
): readonly string[] {
  // eslint-disable-next-line functional/prefer-immutable-types
  const unmet: string[] = [];

  for (const key of dependencyKeysFor(event)) {
    if (createdInGroup.has(key)) {
      continue;
    }

    const separatorIndex = key.indexOf(':');
    const kind = key.slice(0, separatorIndex);
    const id = key.slice(separatorIndex + 1);
    const isSatisfied =
      kind === 'node'
        ? (nodeMeta.get(id as NodeId)?.exists ?? nodes.has(id as NodeId))
        : (edgeMeta.get(id as EdgeId)?.exists ?? edges.has(id as EdgeId));
    if (!isSatisfied) {
      unmet.push(key);
    }
  }
  return unmet;
}

function dependenciesSatisfied(
  events: readonly GraphEvent[],
  nodes: ReadonlyMap<NodeId, Node>,
  edges: ReadonlyMap<EdgeId, Edge>,
  nodeMeta: ReadonlyMap<NodeId, EntityMergeMeta>,
  edgeMeta: ReadonlyMap<EdgeId, EntityMergeMeta>,
  createdInGroup: ReadonlySet<string>,
): readonly string[] {
  const unmet = new Set<string>();

  for (const event of events) {
    for (const key of unmetDependencyKeysForEvent(
      event,
      nodes,
      edges,
      nodeMeta,
      edgeMeta,
      createdInGroup,
    )) {
      unmet.add(key);
    }
  }
  return [...unmet];
}

function groupEvents(events: readonly GraphEvent[]): readonly (readonly GraphEvent[])[] {
  const byKey = new Map<string, GraphEvent[]>();

  let singletonCounter = 0;

  for (const event of events) {
    singletonCounter += 1;
    const key =
      event.batchId === undefined ? `single:${singletonCounter}` : `batch:${event.batchId}`;
    const existing = byKey.get(key);
    if (existing) {
      existing.push(event);
    } else {
      byKey.set(key, [event]);
    }
  }
  return [...byKey.values()];
}

/**
Merges a set of events (typically one commit or one ingest chunk) into the
current (state, graph), applying eagerly where possible and parking events
whose dependencies are not yet satisfied. Draining previously-parked groups
that this call's new entities unblock is handled transitively.

Convergence invariant: for any partition of a valid event set E into calls,
in any order, repeated application of this function reaches the same graph
as `projectGraph(sort(E), initialGraph)`.
*/
// eslint-disable-next-line max-lines-per-function
export function mergeEvents(
  state: MergeState,
  graph: Graph,
  events: readonly GraphEvent[],
  now: Instant = Temporal.Now.instant().toString() as Instant,
): MergeResult {
  const resolved = resolveEventCommitSeqs(events, state.headCommitSeq);
  const eventSeqMap = new Map(
    resolved.entries.map((entry) => [entry.event.eventId, entry.commitSeq]),
  );
  const groups = groupEvents(events);

  // Lazy copy-on-first-write working maps: mutated in place during this call,
  // then returned as ReadonlyMap values without ever mutating the caller's inputs.
  let mutableNodes = state.nextPendingId < 0 ? new Map(graph.nodes) : undefined;
  let mutableEdges = state.nextPendingId < 0 ? new Map(graph.edges) : undefined;
  let mutableNodeMeta = state.nextPendingId < 0 ? new Map(state.nodeMeta) : undefined;
  let mutableEdgeMeta = state.nextPendingId < 0 ? new Map(state.edgeMeta) : undefined;
  let mutableEntitySeqs = state.nextPendingId < 0 ? new Map(state.entitySeqs) : undefined;
  let mutablePendingGroups = state.nextPendingId < 0 ? new Map(state.pendingGroups) : undefined;
  let mutablePendingByDependency =
    state.nextPendingId < 0 ? new Map<string, Set<number>>() : undefined;

  let workingMetadata = graph.metadata;
  let workingRevision = graph.revision;
  let workingIndexes = graph._indexes;
  let workingHeadCommitSeq: number = state.headCommitSeq;
  let workingNextPendingId = state.nextPendingId;
  let graphChanged = false;

  const currentNodes = (): ReadonlyMap<NodeId, Node> => mutableNodes ?? graph.nodes;
  const currentEdges = (): ReadonlyMap<EdgeId, Edge> => mutableEdges ?? graph.edges;
  const currentNodeMeta = (): ReadonlyMap<NodeId, EntityMergeMeta> =>
    mutableNodeMeta ?? state.nodeMeta;
  const currentEdgeMeta = (): ReadonlyMap<EdgeId, EntityMergeMeta> =>
    mutableEdgeMeta ?? state.edgeMeta;
  const currentPendingGroups = (): ReadonlyMap<number, PendingGroup> =>
    mutablePendingGroups ?? state.pendingGroups;
  const currentPendingByDependency = (): ReadonlyMap<string, ReadonlySet<number>> =>
    mutablePendingByDependency ?? state.pendingByDependency;

  // eslint-disable-next-line functional/prefer-immutable-types
  const applied: GraphEvent[] = [];
  // eslint-disable-next-line functional/prefer-immutable-types
  const readyQueue: string[] = [];

  const applyNodeEventInPlace = (
    event: Extract<
      GraphEvent,
      Readonly<{ type: 'NodeCreated' | 'NodePropertiesUpdated' | 'NodeDeleted' }>
    >,
  ): readonly (NodeId | EdgeId)[] => {
    switch (event.type) {
      case 'NodeCreated': {
        const outcome = computeNodeCreated(currentNodes(), currentNodeMeta(), event);
        if (!outcome) return [];
        mutableNodes ??= new Map(graph.nodes);
        mutableNodes.set(outcome.node.id, outcome.node);
        mutableNodeMeta ??= new Map(state.nodeMeta);
        mutableNodeMeta.set(event.id, outcome.meta);
        return [event.id];
      }
      case 'NodePropertiesUpdated': {
        const outcome = computeNodeUpdated(currentNodes(), currentNodeMeta(), event);
        if (!outcome) return [];
        mutableNodes ??= new Map(graph.nodes);
        mutableNodes.set(event.id, outcome.node);
        mutableNodeMeta ??= new Map(state.nodeMeta);
        mutableNodeMeta.set(event.id, outcome.meta);
        return [event.id];
      }
      case 'NodeDeleted': {
        const outcome = computeNodeDeleted(
          currentNodes(),
          currentEdges(),
          currentNodeMeta(),
          event,
        );
        if (!outcome) return [];
        mutableNodes ??= new Map(graph.nodes);
        mutableNodes.delete(event.id);
        mutableNodeMeta ??= new Map(state.nodeMeta);
        mutableNodeMeta.set(event.id, outcome.meta);

        if (outcome.touchingEdgeIds.length > 0) {
          mutableEdges ??= new Map(graph.edges);
          mutableEdgeMeta ??= new Map(state.edgeMeta);
          for (const edgeId of outcome.touchingEdgeIds) {
            mutableEdges.delete(edgeId);
            const existingEdgeMeta = mutableEdgeMeta.get(edgeId) ?? emptyMeta();
            mutableEdgeMeta.set(edgeId, { ...existingEdgeMeta, tombstoned: true });
          }
        }
        return [event.id, ...outcome.touchingEdgeIds];
      }
    }
  };

  const applyEdgeEventInPlace = (
    event: Extract<
      GraphEvent,
      Readonly<{ type: 'EdgeCreated' | 'EdgePropertiesUpdated' | 'EdgeDeleted' }>
    >,
  ): readonly (NodeId | EdgeId)[] => {
    switch (event.type) {
      case 'EdgeCreated': {
        const outcome = computeEdgeCreated(
          currentNodes(),
          currentEdges(),
          currentEdgeMeta(),
          event,
        );
        if (!outcome) return [];
        mutableEdgeMeta ??= new Map(state.edgeMeta);
        mutableEdgeMeta.set(event.id, outcome.meta);
        if (!outcome.edge) return [];
        mutableEdges ??= new Map(graph.edges);
        mutableEdges.set(outcome.edge.id, outcome.edge);
        return [event.id];
      }
      case 'EdgePropertiesUpdated': {
        const outcome = computeEdgeUpdated(currentEdges(), currentEdgeMeta(), event);
        if (!outcome) return [];
        mutableEdges ??= new Map(graph.edges);
        mutableEdges.set(event.id, outcome.edge);
        mutableEdgeMeta ??= new Map(state.edgeMeta);
        mutableEdgeMeta.set(event.id, outcome.meta);
        return [event.id];
      }
      case 'EdgeDeleted': {
        const meta = computeEdgeDeleted(currentEdges(), currentEdgeMeta(), event);
        if (!meta) return [];
        mutableEdges ??= new Map(graph.edges);
        mutableEdges.delete(event.id);
        mutableEdgeMeta ??= new Map(state.edgeMeta);
        mutableEdgeMeta.set(event.id, meta);
        return [event.id];
      }
    }
  };

  const applyShapeMigrationSwappedInPlace = (
    event: Extract<GraphEvent, Readonly<{ type: 'ShapeMigrationSwapped' }>>,
  ): readonly (NodeId | EdgeId)[] => {
    const writerStamp = writerStampFromEvent(event);
    const touchedNodes = event.migratedNodes.flatMap((patch): readonly NodeId[] => {
      const existing = currentNodes().get(patch.id);
      if (!existing) return [];
      mutableNodes ??= new Map(graph.nodes);
      mutableNodeMeta ??= new Map(state.nodeMeta);
      mutableNodes.set(patch.id, {
        ...existing,
        shape: event.toShapeId,
        properties: patch.properties,
        metadata: computeMigratedEntityMetadata(existing.metadata, event),
      });
      mutableNodeMeta.set(
        patch.id,
        computeMigratedEntityMeta(mutableNodeMeta.get(patch.id), patch.properties, writerStamp),
      );
      return [patch.id];
    });
    const touchedEdges = event.migratedEdges.flatMap((patch): readonly EdgeId[] => {
      const existing = currentEdges().get(patch.id);
      if (!existing) return [];
      mutableEdges ??= new Map(graph.edges);
      mutableEdgeMeta ??= new Map(state.edgeMeta);
      mutableEdges.set(patch.id, {
        ...existing,
        shape: event.toShapeId,
        properties: patch.properties,
        metadata: computeMigratedEntityMetadata(existing.metadata, event),
      });
      mutableEdgeMeta.set(
        patch.id,
        computeMigratedEntityMeta(mutableEdgeMeta.get(patch.id), patch.properties, writerStamp),
      );
      return [patch.id];
    });
    return [...touchedNodes, ...touchedEdges];
  };

  const applyEventInPlace = (event: GraphEvent): readonly (NodeId | EdgeId)[] => {
    if (event.type === 'WorkflowStarted' || event.type === 'WorkflowCompleted') {
      return [];
    }
    if (event.type === 'ShapeMigrationRegistered') {
      graphChanged = true;
      workingRevision = accumulateRevision(workingRevision, event.eventId);
      workingMetadata = updateTemporalMetadata(workingMetadata, event);
      return [];
    }
    if (event.type === 'ShapeMigrationSwapped') {
      const touched = applyShapeMigrationSwappedInPlace(event);
      graphChanged = true;
      workingRevision = accumulateRevision(workingRevision, event.eventId);
      workingMetadata = updateTemporalMetadata(workingMetadata, event);
      if (workingIndexes !== undefined) {
        workingIndexes = advanceIndexesForEvent({
          baseGraph: graph,
          indexes: workingIndexes,
          event,
          metadata: workingMetadata,
          revision: workingRevision,
          nodes: currentNodes(),
          edges: currentEdges(),
          previousNode: undefined,
          previousEdge: undefined,
        });
      }
      return touched;
    }

    const previousNode =
      workingIndexes !== undefined &&
      (event.type === 'NodeDeleted' || event.type === 'NodePropertiesUpdated')
        ? currentNodes().get(event.id)
        : undefined;
    const previousEdge =
      workingIndexes !== undefined && event.type === 'EdgeDeleted'
        ? currentEdges().get(event.id)
        : undefined;

    const touched = isNodeEvent(event)
      ? applyNodeEventInPlace(event)
      : applyEdgeEventInPlace(event);

    graphChanged = true;
    workingRevision = accumulateRevision(workingRevision, event.eventId);
    workingMetadata = updateTemporalMetadata(workingMetadata, event);

    if (workingIndexes !== undefined) {
      workingIndexes = advanceIndexesForEvent({
        baseGraph: graph,
        indexes: workingIndexes,
        event,
        metadata: workingMetadata,
        revision: workingRevision,
        nodes: currentNodes(),
        edges: currentEdges(),
        previousNode,
        previousEdge,
      });
    }

    return touched;
  };

  const ensureMutablePending = (): boolean => {
    mutablePendingGroups ??= new Map(state.pendingGroups);
    if (mutablePendingByDependency) return true;
    mutablePendingByDependency = new Map();
    for (const [dependencyKey, ids] of state.pendingByDependency) {
      mutablePendingByDependency.set(dependencyKey, new Set(ids));
    }
    return true;
  };

  const registerPendingInPlace = (group: PendingGroup, keys: readonly string[]): boolean => {
    ensureMutablePending();
    mutablePendingGroups?.set(group.id, group);
    for (const key of keys) {
      const existing = mutablePendingByDependency?.get(key);
      if (existing) {
        existing.add(group.id);
      } else {
        mutablePendingByDependency?.set(key, new Set([group.id]));
      }
    }
    return true;
  };

  const removePendingGroupInPlace = (groupId: number): boolean => {
    ensureMutablePending();
    mutablePendingGroups?.delete(groupId);
    if (!mutablePendingByDependency) return false;
    for (const [key, ids] of mutablePendingByDependency) {
      if (!ids.delete(groupId) || ids.size > 0) continue;
      mutablePendingByDependency.delete(key);
    }
    return true;
  };

  // eslint-disable-next-line functional/no-return-void
  const tryApply = (candidateEvents: readonly GraphEvent[], pendingGroupId?: number): void => {
    const sorted = sortEventsCausally(candidateEvents);
    const createdInGroup = new Set<string>();

    for (const event of sorted) {
      if (event.type === 'NodeCreated') {
        createdInGroup.add(`node:${event.id}`);
      } else if (event.type === 'EdgeCreated') {
        createdInGroup.add(`edge:${event.id}`);
      }
    }

    const unmet = dependenciesSatisfied(
      sorted,
      currentNodes(),
      currentEdges(),
      currentNodeMeta(),
      currentEdgeMeta(),
      createdInGroup,
    );

    if (unmet.length === 0) {
      const touchedByEvent = new Map<EventId, readonly (NodeId | EdgeId)[]>();
      for (const event of sorted) {
        const touched = applyEventInPlace(event);
        if (touched.length > 0) {
          touchedByEvent.set(event.eventId, touched);
        }
      }

      for (const event of candidateEvents) {
        const eventSeq = eventSeqMap.get(event.eventId);
        if (eventSeq === undefined) continue;
        workingHeadCommitSeq = Math.max(workingHeadCommitSeq, eventSeq);
        const touched = touchedByEvent.get(event.eventId);
        if (!touched) continue;
        mutableEntitySeqs ??= new Map(state.entitySeqs);
        for (const entityId of touched) {
          mutableEntitySeqs.set(entityId, eventSeq);
        }
      }

      if (pendingGroupId !== undefined) {
        removePendingGroupInPlace(pendingGroupId);
      }

      for (const event of candidateEvents) {
        applied.push(event);
        if (event.type === 'NodeCreated') {
          readyQueue.push(`node:${event.id}`);
        } else if (event.type === 'EdgeCreated') {
          readyQueue.push(`edge:${event.id}`);
        }
      }
      return;
    }

    const firstEvent = candidateEvents[0];
    if (firstEvent === undefined) return;

    let firstSeenEventId = firstEvent.eventId;

    for (const event_ of candidateEvents) {
      if (event_.eventId < firstSeenEventId) {
        firstSeenEventId = event_.eventId;
      }
    }
    const groupId = pendingGroupId ?? workingNextPendingId;
    if (pendingGroupId === undefined) {
      workingNextPendingId += 1;
    }
    registerPendingInPlace({ id: groupId, events: candidateEvents, firstSeenEventId }, unmet);
  };

  for (const group of groups) {
    tryApply(group);
  }

  // Drain: newly-ready dependency keys may unblock previously-pending groups
  // (including ones parked before this call).

  while (readyQueue.length > 0) {
    const key = readyQueue.shift();
    if (key === undefined) break;
    const groupIds = [...(currentPendingByDependency().get(key) ?? [])];

    for (const groupId of groupIds) {
      const group = currentPendingGroups().get(groupId);
      if (!group) {
        continue;
      }

      // Removed here; tryApply will re-register under any still-unmet keys.
      removePendingGroupInPlace(groupId);
      tryApply(group.events, groupId);
    }
  }

  const finalPendingGroups = currentPendingGroups();
  const finalPendingByDependency = currentPendingByDependency();

  const nowMs = Temporal.Instant.from(now).epochMilliseconds;
  const dependencyKeysByGroup = new Map<number, string[]>();

  for (const [key, ids] of finalPendingByDependency) {
    for (const id of ids) {
      const keys = dependencyKeysByGroup.get(id);
      if (keys) {
        keys.push(key);
      } else {
        dependencyKeysByGroup.set(id, [key]);
      }
    }
  }

  // eslint-disable-next-line functional/prefer-immutable-types
  const stale: StalePendingWarning[] = [];

  for (const [groupId, keys] of dependencyKeysByGroup) {
    const group = finalPendingGroups.get(groupId);
    if (!group) continue;
    const ageMs = nowMs - epochMsFromEventId(group.firstSeenEventId);
    if (ageMs < DEFAULT_STALE_THRESHOLD_MS) continue;
    stale.push({
      dependencyKey: keys.join(','),
      eventIds: group.events.map((event_) => event_.eventId),
      ageMs,
    });
  }

  const finalGraph: Graph = graphChanged
    ? {
        ...graph,
        metadata: workingMetadata,
        revision: workingRevision,
        nodes: currentNodes(),
        edges: currentEdges(),
        _indexes: workingIndexes,
      }
    : graph;

  const finalState: MergeState = {
    nodeMeta: currentNodeMeta(),
    edgeMeta: currentEdgeMeta(),
    pendingGroups: finalPendingGroups,
    pendingByDependency: finalPendingByDependency,
    nextPendingId: workingNextPendingId,
    headCommitSeq: asCommitSeq(workingHeadCommitSeq),
    entitySeqs: mutableEntitySeqs ?? state.entitySeqs,
  };

  return { state: finalState, graph: finalGraph, applied, stale };
}

/**
Projects a combined graph overlaying staged draft events on top of a parent graph.
*/
export function projectDraftOverlay(
  parentGraph: Graph,
  draftEvents: readonly GraphEvent[],
): Result<Graph, Error> {
  return projectGraph(draftEvents, parentGraph);
}

/**
Stages a batch of events onto the draft graph projection.
Returns the updated list of draft events if validation passes.
*/
export function applyDraftEvents(
  parentGraph: Graph,
  currentDraftEvents: readonly GraphEvent[],
  newEvents: readonly GraphEvent[],
): Result<readonly GraphEvent[], Error | CommitError> {
  const currentProjectionResult = projectDraftOverlay(parentGraph, currentDraftEvents);
  if (!currentProjectionResult.ok) {
    return currentProjectionResult;
  }

  const batchId =
    newEvents.find((event) => event.batchId !== undefined)?.batchId ?? createBatchId();
  const validation = validateBatch(currentProjectionResult.value, newEvents, batchId);
  return validation.ok ? ok([...currentDraftEvents, ...newEvents]) : validation;
}

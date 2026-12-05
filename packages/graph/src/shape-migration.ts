import type { Edge } from './edge';
import type { EventLogStore } from './event-log';
import type {
  GraphEvent,
  MigratedEdgePatch,
  MigratedNodePatch,
  ShapeMigrationSwapped,
} from './events';
import { createEventId, createInstant } from './factories';
import type { Graph } from './graph';
import type {
  CommitOptions,
  CommitSuccess,
  GraphSession,
  ShadowSessionSnapshot,
} from './graph-session';
import type { ActorKind, HlcTimestamp } from './hlc';
import type {
  ActorId,
  BatchId,
  CommitSeq,
  DeviceId,
  EdgeId,
  EventId,
  GraphId,
  NodeId,
  PrincipalId,
  ShapeId,
} from './identifiers';
import {
  mergeEvents,
  writerStampFromEvent,
  type EntityMergeMeta,
  type MergeState,
  type PropertyWriterStamp,
} from './incremental-projection';
import { buildGraphIndexes } from './indexes';
import type { Node } from './node';
import { resolveShape } from './queries';
import type { Result } from './result';
import { err as error, ok } from './result';
import type { Instant } from './temporal';
import { validateEdge, validateNode } from './validation';

export type ShapeMigrationStatus = 'registered' | 'building-green' | 'swapped' | 'aborted';

export interface ShapeMigrationRecord {
  readonly migrationId: string;
  readonly fromShapeId: ShapeId;
  readonly toShapeId: ShapeId;
  readonly transformWasmRef: string;
  readonly status: ShapeMigrationStatus;
  readonly registeredCommitSeq: CommitSeq;
  readonly cutoverCommitSeq?: CommitSeq | undefined;
  readonly errorMessage?: string | undefined;
}

export type ShapeEntityTransform = (
  entity: Node | Edge,
  graph: Graph,
) => Result<Node | Edge, string>;

export interface ShapeMigrationMetadata {
  readonly eventId: EventId;
  readonly timestamp: Instant;
  readonly deviceId: DeviceId;
  readonly batchId?: BatchId | undefined;
  readonly hlcTimestamp?: HlcTimestamp | undefined;
  readonly principalId?: PrincipalId | undefined;
  readonly actorId?: ActorId | undefined;
  readonly actorKind?: ActorKind | undefined;
}

export interface GreenShadowBuild {
  readonly greenGraph: Graph;
  readonly greenMergeState: MergeState;
  readonly migratedNodeIds: ReadonlySet<NodeId>;
  readonly migratedEdgeIds: ReadonlySet<EdgeId>;
  readonly baseSeq: CommitSeq;
  readonly lastSeenEventId: EventId | undefined;
}

export interface ShapeMigrationAbortedError {
  readonly status: 'aborted';
  readonly errors: readonly string[];
}

export interface ShapeMigrationSwapSuccess {
  readonly status: 'swapped';
  readonly cutoverCommitSeq: CommitSeq;
  readonly commitSuccess: CommitSuccess;
}

export interface RunShadowShapeMigrationOptions {
  readonly maxSwapRetries?: number | undefined;
  readonly provenance?: CommitOptions['provenance'] | undefined;
  readonly deviceId?: DeviceId | undefined;
}

interface TransformEntitiesOutcome<TId extends NodeId | EdgeId, TEntity extends Node | Edge> {
  readonly transformedEntries: readonly (readonly [TId, TEntity])[];
  readonly metaEntries: readonly (readonly [TId, EntityMergeMeta])[];
  readonly migratedIds: readonly TId[];
  readonly errors: readonly string[];
}

function isEdgeEntity(entity: Node | Edge): entity is Edge {
  return 'source' in entity && 'target' in entity;
}

function buildReplacedWriters(
  properties: ReadonlyMap<string, unknown>,
  writerStamp: PropertyWriterStamp,
): ReadonlyMap<string, PropertyWriterStamp> {
  return new Map([...properties.keys()].map((key) => [key, writerStamp] as const));
}

function updateEntityMetaForMigration(
  existing: EntityMergeMeta | undefined,
  properties: ReadonlyMap<string, unknown>,
  writerStamp: PropertyWriterStamp,
): EntityMergeMeta {
  return {
    exists: existing?.exists ?? true,
    tombstoned: existing?.tombstoned ?? false,
    propertyWriters: buildReplacedWriters(properties, writerStamp),
  };
}

function transformSingleNode(
  node: Node,
  graph: Graph,
  toShapeId: ShapeId,
  transform: ShapeEntityTransform,
): Result<Node, string> {
  const transformed = transform(node, graph);
  if (!transformed.ok) {
    return error(`Transform failed for node ${node.id}: ${transformed.error}`);
  }
  if (isEdgeEntity(transformed.value) || transformed.value.id !== node.id) {
    return error(`Transform mutated identity for node ${node.id}`);
  }
  return ok({
    ...transformed.value,
    shape: toShapeId,
  });
}

function transformSingleEdge(
  edge: Edge,
  graph: Graph,
  toShapeId: ShapeId,
  transform: ShapeEntityTransform,
): Result<Edge, string> {
  const transformed = transform(edge, graph);
  if (!transformed.ok) {
    return error(`Transform failed for edge ${edge.id}: ${transformed.error}`);
  }
  if (
    !isEdgeEntity(transformed.value) ||
    transformed.value.id !== edge.id ||
    transformed.value.source !== edge.source ||
    transformed.value.target !== edge.target
  ) {
    return error(`Transform mutated identity or endpoints for edge ${edge.id}`);
  }
  return ok({
    ...transformed.value,
    shape: toShapeId,
  });
}

function splitTransformOutcomes<TId extends NodeId | EdgeId, TEntity extends Node | Edge>(
  results: readonly Readonly<{ id: TId; result: Result<TEntity, string> }>[],
  existingMeta: ReadonlyMap<TId, EntityMergeMeta>,
  writerStamp: PropertyWriterStamp,
): TransformEntitiesOutcome<TId, TEntity> {
  const errors = results
    .filter(
      (item): item is Readonly<{ id: TId; result: Readonly<{ ok: false; error: string }> }> =>
        !item.result.ok,
    )
    .map((item) => item.result.error);
  const succeeded = results
    .filter(
      (item): item is Readonly<{ id: TId; result: Readonly<{ ok: true; value: TEntity }> }> =>
        item.result.ok,
    )
    .map((item) => ({ id: item.id, entity: item.result.value }));
  return {
    transformedEntries: succeeded.map((item) => [item.id, item.entity] as const),
    metaEntries: succeeded.map(
      (item) =>
        [
          item.id,
          updateEntityMetaForMigration(
            existingMeta.get(item.id),
            item.entity.properties,
            writerStamp,
          ),
        ] as const,
    ),
    migratedIds: succeeded.map((item) => item.id),
    errors,
  };
}

function transformMatchingNodes(
  nodesToTransform: readonly Node[],
  graph: Graph,
  existingMeta: ReadonlyMap<NodeId, EntityMergeMeta>,
  toShapeId: ShapeId,
  transform: ShapeEntityTransform,
  writerStamp: PropertyWriterStamp,
): TransformEntitiesOutcome<NodeId, Node> {
  const results = nodesToTransform.map((node) => ({
    id: node.id,
    result: transformSingleNode(node, graph, toShapeId, transform),
  }));
  return splitTransformOutcomes(results, existingMeta, writerStamp);
}

function transformMatchingEdges(
  edgesToTransform: readonly Edge[],
  graph: Graph,
  existingMeta: ReadonlyMap<EdgeId, EntityMergeMeta>,
  toShapeId: ShapeId,
  transform: ShapeEntityTransform,
  writerStamp: PropertyWriterStamp,
): TransformEntitiesOutcome<EdgeId, Edge> {
  const results = edgesToTransform.map((edge) => ({
    id: edge.id,
    result: transformSingleEdge(edge, graph, toShapeId, transform),
  }));
  return splitTransformOutcomes(results, existingMeta, writerStamp);
}

function validateMigratedEntities(
  greenGraph: Graph,
  referenceGraph: Graph,
  migratedNodeIds: ReadonlySet<NodeId>,
  migratedEdgeIds: ReadonlySet<EdgeId>,
): readonly string[] {
  const nodeErrors = [...migratedNodeIds].flatMap((nodeId): readonly string[] => {
    const node = greenGraph.nodes.get(nodeId);
    if (!node) return [];
    const validation = validateNode(greenGraph, node, 'update', referenceGraph.nodes.get(nodeId));
    return validation.errors.map((issue) => issue.message);
  });
  const edgeErrors = [...migratedEdgeIds].flatMap((edgeId): readonly string[] => {
    const edge = greenGraph.edges.get(edgeId);
    if (!edge) return [];
    const validation = validateEdge(greenGraph, edge, 'update');
    return validation.errors.map((issue) => issue.message);
  });
  return [...nodeErrors, ...edgeErrors];
}

function buildWriterStamp(metadata: ShapeMigrationMetadata): PropertyWriterStamp {
  return writerStampFromEvent({
    type: 'ShapeMigrationRegistered',
    migrationId: 'shadow-stamp',
    fromShapeId: '' as ShapeId,
    toShapeId: '' as ShapeId,
    transformWasmRef: 'shadow-stamp',
    ...metadata,
  });
}

function validateTargetShape(
  graph: Graph,
  toShapeId: ShapeId,
): Result<void, ShapeMigrationAbortedError> {
  const resolved = resolveShape(graph, toShapeId);
  if (!resolved.ok) {
    return error({ status: 'aborted', errors: [resolved.error.message] });
  }
  if (resolved.value.status === 'inactive') {
    return error({
      status: 'aborted',
      errors: [`Target shape '${toShapeId}' is inactive (SHAPE_INACTIVE)`],
    });
  }
  return ok(undefined);
}

/**
Builds an isolated Green shadow projection from a Blue `GraphSession` snapshot,
transforming and validating all entities matching `fromShapeId` into `toShapeId`
and warming read-model indexes before cutover.
*/
export function projectGreenShadow(
  snapshot: ShadowSessionSnapshot,
  migration: Readonly<{
    migrationId: string;
    fromShapeId: ShapeId;
    toShapeId: ShapeId;
    transformWasmRef: string;
  }>,
  transform: ShapeEntityTransform,
  metadata: ShapeMigrationMetadata,
): Result<GreenShadowBuild, ShapeMigrationAbortedError> {
  const isolatedBaseGraph: Graph = {
    ...snapshot.graph,
    nodes: new Map(snapshot.graph.nodes),
    edges: new Map(snapshot.graph.edges),
    _indexes: undefined,
  };
  const targetShapeCheck = validateTargetShape(isolatedBaseGraph, migration.toShapeId);
  if (!targetShapeCheck.ok) {
    return targetShapeCheck;
  }
  const writerStamp = buildWriterStamp(metadata);

  const nodeOutcome = transformMatchingNodes(
    [...isolatedBaseGraph.nodes.values()].filter((node) => node.shape === migration.fromShapeId),
    isolatedBaseGraph,
    snapshot.mergeState.nodeMeta,
    migration.toShapeId,
    transform,
    writerStamp,
  );
  const edgeOutcome = transformMatchingEdges(
    [...isolatedBaseGraph.edges.values()].filter((edge) => edge.shape === migration.fromShapeId),
    isolatedBaseGraph,
    snapshot.mergeState.edgeMeta,
    migration.toShapeId,
    transform,
    writerStamp,
  );

  const allTransformErrors = [...nodeOutcome.errors, ...edgeOutcome.errors];
  if (allTransformErrors.length > 0) {
    return error({ status: 'aborted', errors: allTransformErrors });
  }

  const migratedNodeIds = new Set(nodeOutcome.migratedIds);
  const migratedEdgeIds = new Set(edgeOutcome.migratedIds);
  const unindexedGreen: Graph = {
    ...isolatedBaseGraph,
    nodes: new Map([...isolatedBaseGraph.nodes, ...nodeOutcome.transformedEntries]),
    edges: new Map([...isolatedBaseGraph.edges, ...edgeOutcome.transformedEntries]),
    _indexes: undefined,
  };
  const validationErrors = validateMigratedEntities(
    unindexedGreen,
    snapshot.graph,
    migratedNodeIds,
    migratedEdgeIds,
  );
  if (validationErrors.length > 0) {
    return error({ status: 'aborted', errors: validationErrors });
  }

  return ok({
    greenGraph: {
      ...unindexedGreen,
      _indexes: buildGraphIndexes(unindexedGreen),
    },
    greenMergeState: {
      ...snapshot.mergeState,
      nodeMeta: new Map([...snapshot.mergeState.nodeMeta, ...nodeOutcome.metaEntries]),
      edgeMeta: new Map([...snapshot.mergeState.edgeMeta, ...edgeOutcome.metaEntries]),
    },
    migratedNodeIds,
    migratedEdgeIds,
    baseSeq: snapshot.headCommitSeq,
    lastSeenEventId: snapshot.lastAppliedEventId,
  });
}

interface TailRetransformPlan {
  readonly migratedNodeIds: ReadonlySet<NodeId>;
  readonly migratedEdgeIds: ReadonlySet<EdgeId>;
  readonly retransformNodeIds: ReadonlySet<NodeId>;
  readonly retransformEdgeIds: ReadonlySet<EdgeId>;
}

function stepTailPlan(
  accumulator: TailRetransformPlan,
  event: GraphEvent,
  mergedGraph: Graph,
  fromShapeId: ShapeId,
): TailRetransformPlan {
  switch (event.type) {
    case 'NodeCreated': {
      const isMatch = mergedGraph.nodes.get(event.id)?.shape === fromShapeId;
      if (!isMatch) return accumulator;
      return {
        ...accumulator,
        retransformNodeIds: new Set([...accumulator.retransformNodeIds, event.id]),
      };
    }
    case 'NodePropertiesUpdated': {
      if (!accumulator.migratedNodeIds.has(event.id)) return accumulator;
      return {
        ...accumulator,
        retransformNodeIds: new Set([...accumulator.retransformNodeIds, event.id]),
      };
    }
    case 'NodeDeleted': {
      return {
        migratedNodeIds: new Set([...accumulator.migratedNodeIds].filter((id) => id !== event.id)),
        retransformNodeIds: new Set(
          [...accumulator.retransformNodeIds].filter((id) => id !== event.id),
        ),
        migratedEdgeIds: new Set(
          [...accumulator.migratedEdgeIds].filter((edgeId) => mergedGraph.edges.has(edgeId)),
        ),
        retransformEdgeIds: new Set(
          [...accumulator.retransformEdgeIds].filter((edgeId) => mergedGraph.edges.has(edgeId)),
        ),
      };
    }
    case 'EdgeCreated': {
      const isMatch = mergedGraph.edges.get(event.id)?.shape === fromShapeId;
      if (!isMatch) return accumulator;
      return {
        ...accumulator,
        retransformEdgeIds: new Set([...accumulator.retransformEdgeIds, event.id]),
      };
    }
    case 'EdgePropertiesUpdated': {
      if (!accumulator.migratedEdgeIds.has(event.id)) return accumulator;
      return {
        ...accumulator,
        retransformEdgeIds: new Set([...accumulator.retransformEdgeIds, event.id]),
      };
    }
    case 'EdgeDeleted': {
      return {
        ...accumulator,
        migratedEdgeIds: new Set([...accumulator.migratedEdgeIds].filter((id) => id !== event.id)),
        retransformEdgeIds: new Set(
          [...accumulator.retransformEdgeIds].filter((id) => id !== event.id),
        ),
      };
    }
    case 'WorkflowStarted':
    case 'WorkflowCompleted':
    case 'ShapeMigrationRegistered':
    case 'ShapeMigrationSwapped': {
      return accumulator;
    }
  }
}

function collectTailRetransformPlan(
  applied: readonly GraphEvent[],
  mergedGraph: Graph,
  initialMigratedNodeIds: ReadonlySet<NodeId>,
  initialMigratedEdgeIds: ReadonlySet<EdgeId>,
  fromShapeId: ShapeId,
): TailRetransformPlan {
  const step = (index: number, current: TailRetransformPlan): TailRetransformPlan => {
    const event = applied[index];
    return event === undefined
      ? current
      : step(index + 1, stepTailPlan(current, event, mergedGraph, fromShapeId));
  };
  return step(0, {
    migratedNodeIds: initialMigratedNodeIds,
    migratedEdgeIds: initialMigratedEdgeIds,
    retransformNodeIds: new Set<NodeId>(),
    retransformEdgeIds: new Set<EdgeId>(),
  });
}

function applyTailCatchup(
  current: GreenShadowBuild,
  tailEvents: readonly GraphEvent[],
  migration: Readonly<{ fromShapeId: ShapeId; toShapeId: ShapeId }>,
  transform: ShapeEntityTransform,
  metadata: ShapeMigrationMetadata,
): Result<GreenShadowBuild, ShapeMigrationAbortedError> {
  if (tailEvents.length === 0) {
    return ok(current);
  }

  const merged = mergeEvents(
    current.greenMergeState,
    { ...current.greenGraph, _indexes: undefined },
    tailEvents,
  );
  const targetShapeCheck = validateTargetShape(merged.graph, migration.toShapeId);
  if (!targetShapeCheck.ok) {
    return targetShapeCheck;
  }
  const plan = collectTailRetransformPlan(
    merged.applied,
    merged.graph,
    current.migratedNodeIds,
    current.migratedEdgeIds,
    migration.fromShapeId,
  );
  const writerStamp = buildWriterStamp(metadata);
  const transformGraph: Graph = { ...merged.graph, _indexes: undefined };

  const nodeOutcome = transformMatchingNodes(
    [...plan.retransformNodeIds]
      .map((id) => merged.graph.nodes.get(id))
      .filter((node): node is Node => node !== undefined),
    transformGraph,
    merged.state.nodeMeta,
    migration.toShapeId,
    transform,
    writerStamp,
  );
  const edgeOutcome = transformMatchingEdges(
    [...plan.retransformEdgeIds]
      .map((id) => merged.graph.edges.get(id))
      .filter((edge): edge is Edge => edge !== undefined),
    transformGraph,
    merged.state.edgeMeta,
    migration.toShapeId,
    transform,
    writerStamp,
  );

  const transformErrors = [...nodeOutcome.errors, ...edgeOutcome.errors];
  if (transformErrors.length > 0) {
    return error({ status: 'aborted', errors: transformErrors });
  }

  const unindexedGreen: Graph = {
    ...merged.graph,
    nodes: new Map([...merged.graph.nodes, ...nodeOutcome.transformedEntries]),
    edges: new Map([...merged.graph.edges, ...edgeOutcome.transformedEntries]),
    _indexes: undefined,
  };
  const validationErrors = validateMigratedEntities(
    unindexedGreen,
    merged.graph,
    plan.retransformNodeIds,
    plan.retransformEdgeIds,
  );
  if (validationErrors.length > 0) {
    return error({ status: 'aborted', errors: validationErrors });
  }

  return ok({
    greenGraph: {
      ...unindexedGreen,
      _indexes: buildGraphIndexes(unindexedGreen),
    },
    greenMergeState: {
      ...merged.state,
      nodeMeta: new Map([...merged.state.nodeMeta, ...nodeOutcome.metaEntries]),
      edgeMeta: new Map([...merged.state.edgeMeta, ...edgeOutcome.metaEntries]),
    },
    migratedNodeIds: new Set([...plan.migratedNodeIds, ...nodeOutcome.migratedIds]),
    migratedEdgeIds: new Set([...plan.migratedEdgeIds, ...edgeOutcome.migratedIds]),
    baseSeq: merged.state.headCommitSeq,
    lastSeenEventId: tailEvents.at(-1)?.eventId ?? current.lastSeenEventId,
  });
}

function buildSwappedEventInput(
  build: GreenShadowBuild,
  migration: Readonly<{
    migrationId: string;
    fromShapeId: ShapeId;
    toShapeId: ShapeId;
    transformWasmRef: string;
  }>,
  metadata: ShapeMigrationMetadata,
): Omit<ShapeMigrationSwapped, 'cutoverSeq'> {
  const migratedNodes: readonly MigratedNodePatch[] = [...build.migratedNodeIds].flatMap(
    (nodeId): readonly MigratedNodePatch[] => {
      const node = build.greenGraph.nodes.get(nodeId);
      return node ? [{ id: nodeId, properties: node.properties }] : [];
    },
  );
  const migratedEdges: readonly MigratedEdgePatch[] = [...build.migratedEdgeIds].flatMap(
    (edgeId): readonly MigratedEdgePatch[] => {
      const edge = build.greenGraph.edges.get(edgeId);
      return edge ? [{ id: edgeId, properties: edge.properties }] : [];
    },
  );

  return {
    type: 'ShapeMigrationSwapped',
    ...metadata,
    migrationId: migration.migrationId,
    fromShapeId: migration.fromShapeId,
    toShapeId: migration.toShapeId,
    transformWasmRef: migration.transformWasmRef,
    migratedNodes,
    migratedEdges,
  };
}

/**
Executes the full Blue-Green shadow projection, incremental tail catch-up, and
atomic `GraphSession.swapShadowProjection` cutover with bounded CAS retries.
*/
export async function runShadowShapeMigration(
  session: GraphSession,
  eventLog: EventLogStore,
  graphId: GraphId,
  migration: Readonly<{
    migrationId: string;
    fromShapeId: ShapeId;
    toShapeId: ShapeId;
    transformWasmRef: string;
  }>,
  transform: ShapeEntityTransform,
  options?: RunShadowShapeMigrationOptions,
): Promise<Result<ShapeMigrationSwapSuccess, ShapeMigrationAbortedError>> {
  const defaultMetadata: ShapeMigrationMetadata = {
    eventId: createEventId(),
    timestamp: createInstant(),
    deviceId:
      options?.provenance?.deviceId ??
      options?.deviceId ??
      ('00000000-0000-0000-0000-000000000000' as DeviceId),
    ...(options?.provenance?.principalId !== undefined && {
      principalId: options.provenance.principalId,
    }),
    ...(options?.provenance?.actorId !== undefined && {
      actorId: options.provenance.actorId,
    }),
    ...(options?.provenance?.actorKind !== undefined && {
      actorKind: options.provenance.actorKind,
    }),
  };

  const initialBuildResult = projectGreenShadow(
    session.snapshotForShadow(),
    migration,
    transform,
    defaultMetadata,
  );
  if (!initialBuildResult.ok) {
    return initialBuildResult;
  }

  const maxAttempts = Math.max(1, options?.maxSwapRetries ?? 3);

  const attemptSwap = async (
    currentBuild: GreenShadowBuild,
    attempt: number,
  ): Promise<Result<ShapeMigrationSwapSuccess, ShapeMigrationAbortedError>> => {
    const tailResult = await eventLog.getEvents(
      graphId,
      currentBuild.lastSeenEventId === undefined
        ? undefined
        : { after: currentBuild.lastSeenEventId },
    );
    if (!tailResult.ok) {
      return error({ status: 'aborted', errors: [tailResult.error.message] });
    }

    const attemptMetadata: ShapeMigrationMetadata = {
      ...defaultMetadata,
      eventId: createEventId(),
      timestamp: createInstant(),
    };
    const caughtUpResult = applyTailCatchup(
      currentBuild,
      tailResult.value,
      migration,
      transform,
      attemptMetadata,
    );
    if (!caughtUpResult.ok) {
      return caughtUpResult;
    }

    const nextBuild = caughtUpResult.value;
    const swappedEventInput = buildSwappedEventInput(nextBuild, migration, attemptMetadata);
    const swapResult = await session.swapShadowProjection(
      nextBuild.baseSeq,
      nextBuild.greenGraph,
      nextBuild.greenMergeState,
      swappedEventInput,
      options?.provenance ? { provenance: options.provenance } : undefined,
    );

    if (swapResult.ok) {
      return ok({
        status: 'swapped',
        cutoverCommitSeq: swapResult.value.commitSeq,
        commitSuccess: swapResult.value,
      });
    }

    return swapResult.error.kind === 'concurrency-conflict' && attempt < maxAttempts
      ? attemptSwap(nextBuild, attempt + 1)
      : error({ status: 'aborted', errors: [swapResult.error.message] });
  };

  return attemptSwap(initialBuildResult.value, 1);
}

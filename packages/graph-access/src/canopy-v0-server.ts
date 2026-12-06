import type {
  BatchId,
  CommitError,
  CommitSeq,
  Edge,
  EdgeId,
  EventId,
  EventLogQueryOptions,
  EventLogStore,
  Graph,
  GraphEvent,
  GraphSession,
  Instant,
  Node,
  NodeId,
  PropertyDefinition,
  PropertyValue,
  PropertyValueKind,
  ReadConsistency,
  ReadConsistencyError,
  ReadModelPort,
  Result,
  ShapeEntityTransform,
  ValidationError,
  WritePrecondition,
} from '@canopy/graph';
import {
  SYSTEM_EDGE_SHAPES,
  SYSTEM_IDS,
  ShapePropertyBindingSchema,
  asActorId,
  asBatchId,
  asCommitSeq,
  asDeviceId,
  asEdgeId,
  asEventId,
  asGraphId,
  asHlcTimestamp,
  asNodeId,
  asPrincipalId,
  asShapeId,
  canonicalizeUri,
  createBatchId,
  createDeviceId,
  createDraftSession,
  createEdgeId,
  createEventId,
  createGraph,
  createGraphId,
  createGraphSession,
  createIndexedReadModel,
  createInstant,
  createMergeState,
  createNodeId,
  decodeStoredEvent,
  err,
  extractPropertyTypeDefinition,
  fromThrowable,
  getGraphIndexes,
  getGraphSnapshotAt,
  mergeEvents,
  ok,
  runShadowShapeMigration,
  parseInstant,
} from '@canopy/graph';
import {
  executeQuery as executeQueryEngine,
  executeStoredQuery as executeStoredQueryEngine,
  getQueryDefinition,
  type QueryStep,
} from '@canopy/queries';
import { BEADS_BUNDLE_MANIFEST, buildBeadsBundleOperations, isBeadsBundleId } from './beads-bundle';
import type {
  CanopyV0ActorProvenance,
  CanopyV0BatchOperation,
  CanopyV0BundleManifestRecord,
  CanopyV0CommitDraftRequest,
  CanopyV0CommitTransactionRequest,
  CanopyV0CommitTransactionResponse,
  CanopyV0CreateDraftRequest,
  CanopyV0CreateGraphRequest,
  CanopyV0DeleteGraphRequest,
  CanopyV0DiscardDraftRequest,
  CanopyV0EdgeRecord,
  CanopyV0EntityCasPrecondition,
  CanopyV0ExecuteStoredQueryRequest,
  CanopyV0GetDraftRequest,
  CanopyV0GetGraphRequest,
  CanopyV0GetSchemaRequest,
  CanopyV0GetViewDefinitionRequest,
  CanopyV0GraphId,
  CanopyV0GraphSummary,
  CanopyV0HistorySnapshotRequest,
  CanopyV0HttpMethod,
  CanopyV0InstallBundleRequest,
  CanopyV0ListBundlesRequest,
  CanopyV0ListGraphsRequest,
  CanopyV0LookupPropertiesRequest,
  CanopyV0NodeRecord,
  CanopyV0PropertyCardinality,
  CanopyV0PropertyConstraints,
  CanopyV0PropertyEntry,
  CanopyV0PropertyTypeRecord,
  CanopyV0PropertyValueKind,
  CanopyV0QueryEdgesRequest,
  CanopyV0QueryNodesRequest,
  CanopyV0ReadConsistency,
  CanopyV0RegisterShapeMigrationRequest,
  CanopyV0ResolveSettingRequest,
  CanopyV0ResolveViewRequest,
  CanopyV0RouteDescriptor,
  CanopyV0ServiceHandlers,
  CanopyV0SettingScope,
  CanopyV0ShapeMigrationRecord,
  CanopyV0ShapePropertyBinding,
  CanopyV0ShapeRecord,
  CanopyV0StageDraftOperationsRequest,
  CanopyV0StreamEnvelope,
  CanopyV0StreamReplayRequest,
  CanopyV0StreamSubscribeRequest,
  CanopyV0TraverseGraphRequest,
  CanopyV0ValidationIssue,
  CanopyV0ViewBindingKind,
  CanopyV0ViewDefinitionRecord,
  CanopyV0WritePrecondition,
} from './canopy-v0-contract';
import { CANOPY_V0_ROUTES } from './canopy-v0-contract';
import type { GraphAccessContext } from './graph-access-context';
import type { GraphAccessResponse } from './graph-access-payloads';
import { createGraphAccessError, type GraphAccessErrorCategory } from './result-errors';

export interface CanopyV0RouteRequest {
  readonly method: CanopyV0HttpMethod;
  readonly path: string;
  readonly body?: unknown;
  readonly query?: Readonly<Record<string, string | undefined>> | undefined;
  readonly signal?: AbortSignal | undefined;
}

type CanopyV0HandlerOptions = Readonly<{
  signal?: AbortSignal | undefined;
}>;

export interface CanopyV0RouteResponse {
  readonly status: number;
  readonly body: GraphAccessResponse<unknown>;
}

export interface CanopyV0ServerRouter {
  readonly dispatch: (request: CanopyV0RouteRequest) => Promise<CanopyV0RouteResponse>;
}

export interface CanopyV0CommitNotification {
  readonly graphId: CanopyV0GraphId;
  readonly commitSeq: number;
  readonly batchId: BatchId;
  readonly hlcTimestamp: string;
  readonly events: readonly GraphEvent[];
}

export interface CanopyV0InitialCommitRecord {
  readonly commitSeq: number;
  readonly batchId: BatchId;
  readonly hlcTimestamp: string;
  readonly eventIds: readonly EventId[];
  readonly events: readonly GraphEvent[];
  readonly snapshotGraph: Graph;
}

export interface CanopyV0InitialGraph {
  readonly graphId: CanopyV0GraphId;
  readonly name: string;
  readonly graph: Graph;
  readonly session?: GraphSession | undefined;
  readonly eventLogStore?: EventLogStore | undefined;
  readonly createdAt?: string | undefined;
  readonly updatedAt?: string | undefined;
  readonly headCommitSeq?: number | undefined;
  readonly entitySeqs?: ReadonlyMap<string, number> | undefined;
  readonly commitLog?: readonly CanopyV0InitialCommitRecord[] | undefined;
}

type CommittedV0BatchRecord = CanopyV0InitialCommitRecord;

interface ManagedV0DraftState {
  readonly draftId: string;
  readonly graphId: CanopyV0GraphId;
  readonly status: 'open' | 'committed' | 'discarded';
  readonly baseCommitSeq: number;
  readonly parentRevision: string;
  readonly operations: readonly CanopyV0BatchOperation[];
  readonly createdAt: string;
  readonly updatedAt: string;
}

interface ManagedV0GraphState {
  readonly graphId: CanopyV0GraphId;
  readonly name: string;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly headCommitSeq: number;
  readonly graph: Graph;
  readonly session?: GraphSession | undefined;
  readonly eventLogStore?: EventLogStore | undefined;
  readonly entitySeqs: ReadonlyMap<string, number>;
  readonly commitLog: readonly CommittedV0BatchRecord[];
  readonly drafts: ReadonlyMap<string, ManagedV0DraftState>;
  readonly bundles: readonly CanopyV0BundleManifestRecord[];
  readonly migrations: readonly CanopyV0ShapeMigrationRecord[];
}

interface GraphRegistryStore {
  readonly readAll: () => ReadonlyMap<string, ManagedV0GraphState>;
  readonly writeAll: (next: ReadonlyMap<string, ManagedV0GraphState>) => number;
  readonly withGraphWriteLock: <T>(graphId: string, operation: () => Promise<T>) => Promise<T>;
  readonly notifyCommit: (notification: CanopyV0CommitNotification) => Promise<void>;
}

interface BuiltOperationStep {
  readonly events: readonly GraphEvent[];
  readonly touchedEntityIds: readonly string[];
  readonly migration?: CanopyV0ShapeMigrationRecord | undefined;
}

interface BuiltOperationsResult {
  readonly events: readonly GraphEvent[];
  readonly touchedEntityIds: readonly string[];
  readonly newMigrations: readonly CanopyV0ShapeMigrationRecord[];
}

const DEFAULT_MAX_VIEW_DEPTH = 16;

const createEmbeddedEventLogStore = (): EventLogStore => {
  const eventsCell = {
    current: new Map<string, readonly GraphEvent[]>() as ReadonlyMap<string, readonly GraphEvent[]>,
  };

  const appendEvents = async (
    graphId: string,
    events: readonly GraphEvent[],
  ): Promise<Result<void, Error>> => {
    const existing = eventsCell.current.get(graphId) ?? [];
    eventsCell.current = new Map(eventsCell.current).set(graphId, [...existing, ...events]);
    return ok(undefined);
  };

  const getEvents = async (
    graphId: string,
    options?: EventLogQueryOptions,
  ): Promise<Result<readonly GraphEvent[], Error>> => {
    const existing = eventsCell.current.get(graphId) ?? [];
    const decodedResults = existing.map((event) => decodeStoredEvent(event));
    const firstError = decodedResults.find((result) => !result.ok);
    if (firstError && !firstError.ok) return err(new Error(firstError.error.message));
    const decodedEvents = decodedResults.flatMap((result) =>
      result.ok && result.value !== null ? [result.value] : [],
    );
    const afterFiltered =
      options?.after === undefined
        ? decodedEvents
        : decodedEvents.filter((event) => (event.eventId as string) > (options.after as string));
    const beforeFiltered =
      options?.before === undefined
        ? afterFiltered
        : afterFiltered.filter((event) => (event.eventId as string) < (options.before as string));
    const ordered = options?.reverse ? [...beforeFiltered].toReversed() : beforeFiltered;
    const limited = options?.limit === undefined ? ordered : ordered.slice(0, options.limit);
    return ok(limited);
  };

  return { appendEvents, getEvents };
};

const isJsonScalar = (value: unknown): value is string | number | boolean | null =>
  value === null ||
  typeof value === 'string' ||
  typeof value === 'number' ||
  typeof value === 'boolean';

const isRecordObject = (value: unknown): value is Readonly<Record<string, unknown>> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

const parsePropertyValueJson = (valueJson: string): PropertyValue => {
  const parsed = fromThrowable(() => JSON.parse(valueJson) as unknown);
  if (!parsed.ok) return valueJson;
  const candidate = parsed.value;
  if (isJsonScalar(candidate)) return candidate;
  if (Array.isArray(candidate) && candidate.every(isJsonScalar)) {
    return candidate;
  }
  return isRecordObject(candidate) &&
    typeof candidate.graph === 'string' &&
    typeof candidate.target === 'string'
    ? { graph: asGraphId(candidate.graph), target: asNodeId(candidate.target) }
    : valueJson;
};

const toPropertyMap = (
  entries: readonly CanopyV0PropertyEntry[] | undefined,
): ReadonlyMap<string, PropertyValue> =>
  new Map(
    (entries ?? []).map((entry) => [entry.key, parsePropertyValueJson(entry.valueJson)] as const),
  );

const serializePropertyEntries = (
  properties: ReadonlyMap<string, PropertyValue>,
): readonly CanopyV0PropertyEntry[] =>
  [...properties].map(([key, value]) => ({
    key,
    valueJson: JSON.stringify(value),
  }));

const toNodeRecord = (node: Node, entitySeqs: ReadonlyMap<string, number>): CanopyV0NodeRecord => ({
  nodeId: node.id,
  ...(node.shape !== undefined && { shapeId: node.shape }),
  entitySeq: entitySeqs.get(node.id) ?? 0,
  properties: serializePropertyEntries(node.properties),
  createdAt: node.metadata.created,
  updatedAt: node.metadata.modified,
});

const toEdgeRecord = (edge: Edge, entitySeqs: ReadonlyMap<string, number>): CanopyV0EdgeRecord => ({
  edgeId: edge.id,
  ...(edge.shape !== undefined && { shapeId: edge.shape }),
  sourceNodeId: edge.source,
  targetNodeId: edge.target,
  entitySeq: entitySeqs.get(edge.id) ?? 0,
  properties: serializePropertyEntries(edge.properties),
});

const currentGraphOf = (state: ManagedV0GraphState): Graph =>
  state.session ? state.session.graph() : state.graph;

const createGraphSummary = (state: ManagedV0GraphState): CanopyV0GraphSummary => {
  const graph = currentGraphOf(state);
  return {
    graphId: state.graphId,
    name: state.name,
    headCommitSeq: state.headCommitSeq,
    revision: graph.revision,
    nodeCount: graph.nodes.size,
    edgeCount: graph.edges.size,
    createdAt: state.createdAt,
    updatedAt: state.updatedAt,
  };
};

const mapReadConsistencyError = (readError: ReadConsistencyError): GraphAccessErrorCategory => {
  switch (readError.kind) {
    case 'consistency-timeout':
    case 'consistency-aborted': {
      return 'CONCURRENCY_CONFLICT';
    }
    case 'not-found': {
      return 'NOT_FOUND';
    }
    case 'validation': {
      return 'VALIDATION_ERROR';
    }
    case 'resource-exhausted': {
      return 'RESOURCE_EXHAUSTED';
    }
    case 'storage': {
      return 'INTERNAL_ERROR';
    }
  }
};

const DEFAULT_READ_WAIT_TIMEOUT_MS = 5000;

const toSessionReadConsistency = (
  consistency: CanopyV0ReadConsistency | undefined,
  parsedAtTimestamp?: Instant,
  signal?: AbortSignal,
): ReadConsistency => ({
  ...(consistency?.minCommitSeq !== undefined && {
    minCommitSeq: asCommitSeq(consistency.minCommitSeq),
    timeoutMs: consistency.timeoutMs ?? DEFAULT_READ_WAIT_TIMEOUT_MS,
  }),
  ...(consistency?.atCommitSeq !== undefined && {
    atCommitSeq: asCommitSeq(consistency.atCommitSeq),
  }),
  ...(parsedAtTimestamp !== undefined && {
    atTimestamp: parsedAtTimestamp,
  }),
  ...(consistency?.linearizable !== undefined && { linearizable: consistency.linearizable }),
  ...(signal !== undefined && { signal }),
});

const hasEntitySeqs = (
  value: Readonly<{ graph: Graph; commitSeq: number }>,
): value is Readonly<{
  graph: Graph;
  commitSeq: number;
  entitySeqs: ReadonlyMap<string, number>;
}> => 'entitySeqs' in value && value.entitySeqs instanceof Map;

const computeEntitySeqsFromCommitLog = (
  commitLog: readonly CommittedV0BatchRecord[],
  upToCommitSeq: number,
): ReadonlyMap<string, number> => {
  const emptyGraph = createGraph(asGraphId('snapshot'), 'snapshot');
  if (!emptyGraph.ok) {
    return new Map();
  }
  const events = commitLog
    .filter((entry) => entry.commitSeq <= upToCommitSeq)
    .flatMap((entry) => entry.events);
  return mergeEvents(createMergeState(), emptyGraph.value, events).state.entitySeqs;
};

const resolveSessionConsistentGraph = async (
  state: ManagedV0GraphState,
  session: GraphSession,
  consistency: CanopyV0ReadConsistency | undefined,
  parsedAtTimestamp: Instant | undefined,
  signal?: AbortSignal,
): Promise<
  GraphAccessResponse<
    Readonly<{ graph: Graph; commitSeq: number; entitySeqs: ReadonlyMap<string, number> }>
  >
> => {
  const readResult = await session.readGraph(
    toSessionReadConsistency(consistency, parsedAtTimestamp, signal),
  );
  if (!readResult.ok) {
    return err(
      createGraphAccessError(mapReadConsistencyError(readResult.error), readResult.error.message),
    );
  }
  const isHistorical = consistency?.atCommitSeq !== undefined || parsedAtTimestamp !== undefined;
  if (!isHistorical) {
    return ok({
      graph: readResult.value.graph,
      commitSeq: readResult.value.commitSeq,
      entitySeqs: session.entitySeqs(),
    });
  }
  if (hasEntitySeqs(readResult.value)) {
    return ok({
      graph: readResult.value.graph,
      commitSeq: readResult.value.commitSeq,
      entitySeqs: readResult.value.entitySeqs,
    });
  }
  const target =
    consistency?.atCommitSeq === undefined
      ? parsedAtTimestamp === undefined
        ? undefined
        : { timestamp: parsedAtTimestamp }
      : { commitSeq: asCommitSeq(consistency.atCommitSeq) };
  if (target && state.eventLogStore) {
    const snapshotResult = await getGraphSnapshotAt(state.eventLogStore, state.graphId, target);
    if (snapshotResult.ok) {
      return ok(snapshotResult.value);
    }
  }
  return ok({
    graph: readResult.value.graph,
    commitSeq: readResult.value.commitSeq,
    entitySeqs: computeEntitySeqsFromCommitLog(state.commitLog, readResult.value.commitSeq),
  });
};

const resolveConsistentGraph = async (
  state: ManagedV0GraphState,
  consistency: CanopyV0ReadConsistency | undefined,
  signal?: AbortSignal,
): Promise<
  GraphAccessResponse<
    Readonly<{ graph: Graph; commitSeq: number; entitySeqs: ReadonlyMap<string, number> }>
  >
> => {
  if (consistency?.atCommitSeq !== undefined && consistency?.atTimestamp !== undefined) {
    return err(
      createGraphAccessError(
        'VALIDATION_ERROR',
        'atCommitSeq and atTimestamp are mutually exclusive',
      ),
    );
  }
  const parsedTimestampResult =
    consistency?.atTimestamp === undefined ? undefined : parseInstant(consistency.atTimestamp);
  if (parsedTimestampResult && !parsedTimestampResult.ok) {
    return err(createGraphAccessError('VALIDATION_ERROR', parsedTimestampResult.error.message));
  }
  const parsedAtTimestamp = parsedTimestampResult?.ok ? parsedTimestampResult.value : undefined;

  if (state.session) {
    return resolveSessionConsistentGraph(
      state,
      state.session,
      consistency,
      parsedAtTimestamp,
      signal,
    );
  }
  if (consistency?.atCommitSeq !== undefined) {
    if (consistency.atCommitSeq === 0 && state.commitLog.length === 0) {
      return ok({ graph: currentGraphOf(state), commitSeq: 0, entitySeqs: new Map() });
    }
    if (state.eventLogStore) {
      const snapshotResult = await getGraphSnapshotAt(state.eventLogStore, state.graphId, {
        commitSeq: asCommitSeq(consistency.atCommitSeq),
      });
      return snapshotResult.ok
        ? ok(snapshotResult.value)
        : err(createGraphAccessError('NOT_FOUND', snapshotResult.error.message));
    }
    const matching = state.commitLog.findLast(
      (entry) => entry.commitSeq <= (consistency.atCommitSeq ?? 0),
    );
    return matching
      ? ok({
          graph: matching.snapshotGraph,
          commitSeq: matching.commitSeq,
          entitySeqs: computeEntitySeqsFromCommitLog(state.commitLog, matching.commitSeq),
        })
      : err(
          createGraphAccessError(
            'NOT_FOUND',
            `No snapshot found at commitSeq ${consistency.atCommitSeq}`,
          ),
        );
  }
  if (parsedAtTimestamp !== undefined && state.eventLogStore) {
    const snapshotResult = await getGraphSnapshotAt(state.eventLogStore, state.graphId, {
      timestamp: parsedAtTimestamp,
    });
    return snapshotResult.ok
      ? ok(snapshotResult.value)
      : err(createGraphAccessError('INTERNAL_ERROR', snapshotResult.error.message));
  }
  return consistency?.minCommitSeq !== undefined && consistency.minCommitSeq > state.headCommitSeq
    ? err(
        createGraphAccessError(
          'CONCURRENCY_CONFLICT',
          `Graph commitSeq ${state.headCommitSeq} has not reached minCommitSeq ${consistency.minCommitSeq}`,
        ),
      )
    : ok({
        graph: currentGraphOf(state),
        commitSeq: state.headCommitSeq,
        entitySeqs: state.entitySeqs,
      });
};

const buildCreateNodeEvent = (
  operation: CanopyV0BatchOperation,
  provenance: CanopyV0ActorProvenance,
  batchId: BatchId,
): GraphAccessResponse<BuiltOperationStep> => {
  const nodeId = asNodeId(operation.entityId ?? createNodeId());
  return ok({
    events: [
      {
        type: 'NodeCreated',
        eventId: createEventId(),
        id: nodeId,
        ...(operation.shapeId !== undefined && { shapeId: asShapeId(operation.shapeId) }),
        properties: toPropertyMap(operation.properties),
        timestamp: createInstant(),
        deviceId: asDeviceId(provenance.deviceId),
        batchId,
      },
    ],
    touchedEntityIds: [nodeId],
  });
};

const buildUpdateNodePropertiesEvent = (
  operation: CanopyV0BatchOperation,
  provenance: CanopyV0ActorProvenance,
  batchId: BatchId,
): GraphAccessResponse<BuiltOperationStep> => {
  if (!operation.entityId) {
    return err(
      createGraphAccessError('VALIDATION_ERROR', 'entityId is required for update-node-properties'),
    );
  }
  const nodeId = asNodeId(operation.entityId);
  return ok({
    events: [
      {
        type: 'NodePropertiesUpdated',
        eventId: createEventId(),
        id: nodeId,
        changes: toPropertyMap(operation.properties),
        timestamp: createInstant(),
        deviceId: asDeviceId(provenance.deviceId),
        batchId,
      },
    ],
    touchedEntityIds: [nodeId],
  });
};

const buildDeleteNodeEvents = (
  operation: CanopyV0BatchOperation,
  provenance: CanopyV0ActorProvenance,
  batchId: BatchId,
  currentGraph: Graph,
): GraphAccessResponse<BuiltOperationStep> => {
  if (!operation.entityId) {
    return err(createGraphAccessError('VALIDATION_ERROR', 'entityId is required for delete-node'));
  }
  const nodeId = asNodeId(operation.entityId);
  const deviceId = asDeviceId(provenance.deviceId);
  const timestamp = createInstant();
  const matchingEdges = [...currentGraph.edges.values()].filter(
    (edge) => edge.source === nodeId || edge.target === nodeId,
  );
  const edgeEvents: readonly GraphEvent[] = matchingEdges.map((edge) => ({
    type: 'EdgeDeleted',
    eventId: createEventId(),
    id: edge.id,
    timestamp,
    deviceId,
    batchId,
  }));
  const nodeEvent: GraphEvent = {
    type: 'NodeDeleted',
    eventId: createEventId(),
    id: nodeId,
    timestamp,
    deviceId,
    batchId,
  };
  return ok({
    events: [nodeEvent, ...edgeEvents],
    touchedEntityIds: [nodeId, ...matchingEdges.map((edge) => edge.id)],
  });
};

const buildCreateEdgeEvent = (
  operation: CanopyV0BatchOperation,
  provenance: CanopyV0ActorProvenance,
  batchId: BatchId,
): GraphAccessResponse<BuiltOperationStep> => {
  if (!operation.sourceNodeId || !operation.targetNodeId) {
    return err(
      createGraphAccessError(
        'VALIDATION_ERROR',
        'sourceNodeId and targetNodeId are required for create-edge',
      ),
    );
  }
  const edgeId = asEdgeId(operation.entityId ?? createEdgeId());
  return ok({
    events: [
      {
        type: 'EdgeCreated',
        eventId: createEventId(),
        id: edgeId,
        ...(operation.shapeId !== undefined && { shapeId: asShapeId(operation.shapeId) }),
        source: asNodeId(operation.sourceNodeId),
        target: asNodeId(operation.targetNodeId),
        properties: toPropertyMap(operation.properties),
        timestamp: createInstant(),
        deviceId: asDeviceId(provenance.deviceId),
        batchId,
      },
    ],
    touchedEntityIds: [edgeId],
  });
};

const buildDeleteEdgeEvent = (
  operation: CanopyV0BatchOperation,
  provenance: CanopyV0ActorProvenance,
  batchId: BatchId,
): GraphAccessResponse<BuiltOperationStep> => {
  if (!operation.entityId) {
    return err(createGraphAccessError('VALIDATION_ERROR', 'entityId is required for delete-edge'));
  }
  const edgeId = asEdgeId(operation.entityId);
  return ok({
    events: [
      {
        type: 'EdgeDeleted',
        eventId: createEventId(),
        id: edgeId,
        timestamp: createInstant(),
        deviceId: asDeviceId(provenance.deviceId),
        batchId,
      },
    ],
    touchedEntityIds: [edgeId],
  });
};

const buildRegisterMigrationEvents = (
  operation: CanopyV0BatchOperation,
  provenance: CanopyV0ActorProvenance,
  batchId: BatchId,
  nextCommitSeq: number,
): GraphAccessResponse<BuiltOperationStep> => {
  if (!operation.fromShapeId || !operation.toShapeId || !operation.transformWasmRef) {
    return err(
      createGraphAccessError(
        'VALIDATION_ERROR',
        'fromShapeId, toShapeId, and transformWasmRef are required for register-shape-migration',
      ),
    );
  }
  const migrationId = operation.migrationId ?? `migration:${createNodeId()}`;
  const migrationNodeId = asNodeId(operation.entityId ?? migrationId);
  const migration: CanopyV0ShapeMigrationRecord = {
    migrationId,
    fromShapeId: operation.fromShapeId,
    toShapeId: operation.toShapeId,
    transformWasmRef: operation.transformWasmRef,
    status: 'registered',
    registeredCommitSeq: nextCommitSeq,
  };
  const registeredEvent: GraphEvent = {
    type: 'ShapeMigrationRegistered',
    eventId: createEventId(),
    migrationId,
    fromShapeId: asShapeId(operation.fromShapeId),
    toShapeId: asShapeId(operation.toShapeId),
    transformWasmRef: operation.transformWasmRef,
    timestamp: createInstant(),
    deviceId: asDeviceId(provenance.deviceId),
    batchId,
  };
  const migrationEvent: GraphEvent = {
    type: 'NodeCreated',
    eventId: createEventId(),
    id: migrationNodeId,
    shapeId: asShapeId('system:nodetype:shape-migration'),
    properties: new Map<string, PropertyValue>([
      ['migrationId', migrationId],
      ['fromShapeId', operation.fromShapeId],
      ['toShapeId', operation.toShapeId],
      ['transformWasmRef', operation.transformWasmRef],
      ['status', 'registered'],
    ]),
    timestamp: createInstant(),
    deviceId: asDeviceId(provenance.deviceId),
    batchId,
  };
  return ok({
    events: [registeredEvent, migrationEvent],
    touchedEntityIds: [migrationNodeId],
    migration,
  });
};

const buildOperationEvent = (
  operation: CanopyV0BatchOperation,
  provenance: CanopyV0ActorProvenance,
  batchId: BatchId,
  nextCommitSeq: number,
  currentGraph: Graph,
): GraphAccessResponse<BuiltOperationStep> => {
  switch (operation.kind) {
    case 'create-node': {
      return buildCreateNodeEvent(operation, provenance, batchId);
    }
    case 'update-node-properties': {
      return buildUpdateNodePropertiesEvent(operation, provenance, batchId);
    }
    case 'delete-node': {
      return buildDeleteNodeEvents(operation, provenance, batchId, currentGraph);
    }
    case 'create-edge': {
      return buildCreateEdgeEvent(operation, provenance, batchId);
    }
    case 'delete-edge': {
      return buildDeleteEdgeEvent(operation, provenance, batchId);
    }
    case 'register-shape-migration': {
      return buildRegisterMigrationEvents(operation, provenance, batchId, nextCommitSeq);
    }
  }
};

const compileBatchOperations = (
  operations: readonly CanopyV0BatchOperation[],
  provenance: CanopyV0ActorProvenance,
  batchId: BatchId,
  nextCommitSeq: number,
  currentGraph: Graph,
): GraphAccessResponse<BuiltOperationsResult> => {
  const step = (
    remaining: readonly CanopyV0BatchOperation[],
    accumulated: BuiltOperationsResult,
  ): GraphAccessResponse<BuiltOperationsResult> => {
    const [head, ...tail] = remaining;
    if (!head) return ok(accumulated);
    const built = buildOperationEvent(head, provenance, batchId, nextCommitSeq, currentGraph);
    if (!built.ok) return built;
    return step(tail, {
      events: [...accumulated.events, ...built.value.events],
      touchedEntityIds: [...accumulated.touchedEntityIds, ...built.value.touchedEntityIds],
      newMigrations: built.value.migration
        ? [...accumulated.newMigrations, built.value.migration]
        : accumulated.newMigrations,
    });
  };
  return step(operations, { events: [], touchedEntityIds: [], newMigrations: [] });
};

const toValidationIssue = (issue: ValidationError): CanopyV0ValidationIssue => ({
  code: issue.code,
  severity: issue.severity,
  ...(issue.entityKind !== undefined && { entityKind: issue.entityKind }),
  ...(issue.entityId !== undefined && { entityId: issue.entityId }),
  path: issue.path,
  message: issue.message,
  ...(issue.expected !== undefined && { expected: issue.expected }),
  ...(issue.actual !== undefined && { actual: issue.actual }),
});

const mapCommitErrorDetails = (
  commitError: CommitError,
): Readonly<{ batchId?: BatchId | undefined; errors: readonly CanopyV0ValidationIssue[] }> => ({
  ...('batchId' in commitError && { batchId: commitError.batchId }),
  errors: commitError.kind === 'validation' ? commitError.errors.map(toValidationIssue) : [],
});

const mapCommitErrorToCategory = (commitError: CommitError): GraphAccessErrorCategory => {
  switch (commitError.kind) {
    case 'validation':
    case 'batch':
    case 'projection': {
      return 'VALIDATION_ERROR';
    }
    case 'system-node': {
      return 'FORBIDDEN';
    }
    case 'concurrency-conflict': {
      return 'CONCURRENCY_CONFLICT';
    }
    case 'storage': {
      return 'INTERNAL_ERROR';
    }
  }
};

const toSessionPrecondition = (precondition: CanopyV0WritePrecondition): WritePrecondition => {
  if (precondition.mode === 'graph-cas') {
    return {
      mode: 'graph-cas',
      expectedGraphSeq: asCommitSeq(precondition.expectedGraphSeq ?? 0),
    };
  }
  if (precondition.mode === 'entity-cas') {
    return {
      mode: 'entity-cas',
      expectedEntitySeq: new Map<NodeId | EdgeId, CommitSeq>(
        (precondition.expectedEntitySeq ?? []).map((item) => [
          item.entityId as NodeId | EdgeId,
          asCommitSeq(item.expectedSeq),
        ]),
      ),
    };
  }
  return { mode: 'unconditional' };
};

const buildCommittedGraphResult = (
  state: ManagedV0GraphState,
  session: GraphSession,
  commitValue: Readonly<{
    graph: Graph;
    batchId: BatchId;
    commitSeq: CommitSeq;
    hlcTimestamp: string;
    events: readonly GraphEvent[];
    warnings: readonly ValidationError[];
  }>,
  responseBatchId: BatchId,
  touchedEntityIds: readonly string[],
  newMigrations: readonly CanopyV0ShapeMigrationRecord[],
): Readonly<{ nextState: ManagedV0GraphState; response: CanopyV0CommitTransactionResponse }> => {
  const nextCommitSeq = commitValue.commitSeq;
  const affectedEntitySeqs: readonly CanopyV0EntityCasPrecondition[] = [
    ...new Set(touchedEntityIds),
  ].map((entityId) => ({ entityId, expectedSeq: nextCommitSeq }));
  const eventIds = commitValue.events.map((event) => event.eventId);
  const nextState: ManagedV0GraphState = {
    ...state,
    updatedAt: createInstant(),
    headCommitSeq: nextCommitSeq,
    graph: commitValue.graph,
    session,
    entitySeqs: session.entitySeqs(),
    commitLog: [
      ...state.commitLog,
      {
        commitSeq: nextCommitSeq,
        batchId: responseBatchId,
        hlcTimestamp: commitValue.hlcTimestamp,
        eventIds,
        events: commitValue.events,
        snapshotGraph: commitValue.graph,
      },
    ],
    migrations: [...state.migrations, ...newMigrations],
  };

  return {
    nextState,
    response: {
      graphId: state.graphId,
      batchId: responseBatchId,
      commitSeq: nextCommitSeq,
      hlcTimestamp: commitValue.hlcTimestamp,
      revision: commitValue.graph.revision,
      committedEventIds: eventIds,
      affectedEntitySeqs,
      warnings: commitValue.warnings.map(toValidationIssue),
    },
  };
};

const commitOperationsToGraphState = async (
  state: ManagedV0GraphState,
  operations: readonly CanopyV0BatchOperation[],
  provenance: CanopyV0ActorProvenance,
  precondition: CanopyV0WritePrecondition,
  batchIdInput?: string,
): Promise<
  GraphAccessResponse<
    Readonly<{ nextState: ManagedV0GraphState; response: CanopyV0CommitTransactionResponse }>
  >
> => {
  if (batchIdInput === '') {
    return err(createGraphAccessError('VALIDATION_ERROR', 'batchId must not be empty'));
  }

  const parsedHlc = asHlcTimestamp(provenance.hlcTimestamp);
  if (!parsedHlc.ok) {
    return err(createGraphAccessError('VALIDATION_ERROR', parsedHlc.error.message));
  }

  const batchId = batchIdInput === undefined ? createBatchId() : asBatchId(batchIdInput);
  const compiled = compileBatchOperations(
    operations,
    provenance,
    batchId,
    state.headCommitSeq + 1,
    currentGraphOf(state),
  );
  if (!compiled.ok) return compiled;

  const eventLogStore =
    state.eventLogStore ?? (state.session ? undefined : createEmbeddedEventLogStore());
  const session =
    state.session ??
    createGraphSession(
      eventLogStore ?? createEmbeddedEventLogStore(),
      asGraphId(state.graphId),
      asDeviceId(provenance.deviceId),
    );
  const commitResult = await session.commit(compiled.value.events, {
    provenance: {
      principalId: asPrincipalId(provenance.principalId),
      actorId: asActorId(provenance.actorId),
      actorKind: provenance.actorKind,
      deviceId: asDeviceId(provenance.deviceId),
      hlcTimestamp: parsedHlc.value,
    },
    precondition: toSessionPrecondition(precondition),
  });
  if (!commitResult.ok) {
    return err(
      createGraphAccessError(
        mapCommitErrorToCategory(commitResult.error),
        commitResult.error.message,
        mapCommitErrorDetails(commitResult.error),
      ),
    );
  }

  const nextBaseState: ManagedV0GraphState =
    eventLogStore === undefined ? state : { ...state, eventLogStore };

  return ok(
    buildCommittedGraphResult(
      nextBaseState,
      session,
      commitResult.value,
      operations.length === 0 ? batchId : commitResult.value.batchId,
      compiled.value.touchedEntityIds,
      compiled.value.newMigrations,
    ),
  );
};

const parseViewBindingKind = (
  bindingProperty: PropertyValue | undefined,
  queryReference: PropertyValue | undefined,
): CanopyV0ViewBindingKind => {
  if (bindingProperty === 'standalone') return 'standalone';
  if (bindingProperty === 'shape-bound') return 'shape-bound';
  if (bindingProperty === 'open-node') return 'open-node';
  if (bindingProperty === 'entity-bound') return 'entity-bound';
  if (bindingProperty === 'query-bound') return 'query-bound';
  return typeof queryReference === 'string' ? 'query-bound' : 'standalone';
};

const extractViewDefinitionRecord = (node: Node): CanopyV0ViewDefinitionRecord => {
  const nameValue = node.properties.get('name');
  const layoutValue = node.properties.get('layout');
  const queryReference = node.properties.get('queryRef');
  const rendererReference = node.properties.get('rendererPluginRef');
  const groupByProperty = node.properties.get('groupBy');
  const displayProperty = node.properties.get('displayProperties');
  const displayProperties = Array.isArray(displayProperty)
    ? displayProperty.filter((item): item is string => typeof item === 'string')
    : undefined;
  const isHermeticProperty = node.properties.get('isHermetic');

  return {
    viewNodeId: node.id,
    name: typeof nameValue === 'string' ? nameValue : node.id,
    layout: typeof layoutValue === 'string' ? layoutValue : 'layout-stack',
    bindingKind: parseViewBindingKind(node.properties.get('bindingKind'), queryReference),
    ...(typeof queryReference === 'string' && { queryNodeId: queryReference }),
    ...(typeof rendererReference === 'string' && { rendererPluginRef: rendererReference }),
    ...(typeof groupByProperty === 'string' && { groupBy: groupByProperty }),
    ...(displayProperties !== undefined && { displayProperties }),
    isHermetic: isHermeticProperty !== false,
  };
};

const resolveCandidateViewNode = (
  graph: Graph,
  readModel: ReadModelPort,
  request: CanopyV0ResolveViewRequest,
): Node | undefined => {
  const context = request.context ?? 'default';
  const indexes = getGraphIndexes(graph);

  const nodeSelector =
    request.targetNodeId === undefined
      ? undefined
      : readModel.resolveRenderSelector(asNodeId(request.targetNodeId), context);
  if (nodeSelector) return nodeSelector;

  const resolvedTargetShapeId =
    request.targetShapeId ??
    (request.targetNodeId === undefined
      ? undefined
      : graph.nodes.get(asNodeId(request.targetNodeId))?.shape);

  const shapeSelector =
    resolvedTargetShapeId === undefined
      ? undefined
      : readModel.resolveRenderSelector(asShapeId(resolvedTargetShapeId), context);
  if (shapeSelector) return shapeSelector;

  const querySelector =
    request.queryNodeId === undefined
      ? undefined
      : readModel.resolveRenderSelector(asNodeId(request.queryNodeId), context);
  if (querySelector) return querySelector;

  const overrideView =
    request.targetNodeId === undefined
      ? undefined
      : indexes.viewOverrides.get(asNodeId(request.targetNodeId));
  if (overrideView) return overrideView;

  const defaultShapeView =
    resolvedTargetShapeId === undefined
      ? undefined
      : indexes.defaultViews.get(asShapeId(resolvedTargetShapeId));
  return defaultShapeView ?? graph.nodes.get(SYSTEM_IDS.VIEW_ALL_NODES);
};

interface ViewChainState {
  readonly currentViewId: NodeId;
  readonly context: string;
  readonly visitedViewIds: readonly string[];
  readonly visitedNodeIds: ReadonlySet<string>;
  readonly depth: number;
  readonly maxDepth: number;
}

const hasNonViewRendererEdge = (graph: Graph, readModel: ReadModelPort, viewId: NodeId): boolean =>
  [...readModel.neighbours(viewId, SYSTEM_EDGE_SHAPES.USES_RENDERER, 'out')].some(
    (targetId) => graph.nodes.get(targetId)?.shape !== SYSTEM_IDS.VIEW_DEFINITION,
  );

const followViewChain = (
  graph: Graph,
  readModel: ReadModelPort,
  state: ViewChainState,
): Readonly<{ terminalViewId: string; visitedPath: readonly string[]; cycleDetected: boolean }> => {
  const { currentViewId, context, visitedViewIds, visitedNodeIds, depth, maxDepth } = state;
  if (visitedNodeIds.has(currentViewId)) {
    return {
      terminalViewId: currentViewId,
      visitedPath: [...visitedViewIds, currentViewId],
      cycleDetected: true,
    };
  }
  const nextPath = [...visitedViewIds, currentViewId];
  const nextVisited = new Set([...visitedNodeIds, currentViewId]);
  const currentNode = graph.nodes.get(currentViewId);

  // Leaf termination: explicit rendererPluginRef or outgoing USES_RENDERER to a non-view target.
  const rendererReference = currentNode?.properties.get('rendererPluginRef');
  if (
    (typeof rendererReference === 'string' && rendererReference.length > 0) ||
    hasNonViewRendererEdge(graph, readModel, currentViewId)
  ) {
    return { terminalViewId: currentViewId, visitedPath: nextPath, cycleDetected: false };
  }

  const nextViewNode = readModel.resolveRenderSelector(currentViewId, context);
  if (!nextViewNode) {
    // Leaf termination: host leaf primitive `layout` (or no further delegation).
    return { terminalViewId: currentViewId, visitedPath: nextPath, cycleDetected: false };
  }
  if (depth >= maxDepth) {
    return { terminalViewId: currentViewId, visitedPath: nextPath, cycleDetected: true };
  }
  return followViewChain(graph, readModel, {
    currentViewId: nextViewNode.id,
    context,
    visitedViewIds: nextPath,
    visitedNodeIds: nextVisited,
    depth: depth + 1,
    maxDepth,
  });
};

const resolveViewNodesForDisplay = (
  graph: Graph,
  view: CanopyV0ViewDefinitionRecord,
  request: CanopyV0ResolveViewRequest,
  entitySeqs: ReadonlyMap<string, number>,
): readonly CanopyV0NodeRecord[] => {
  const effectiveQueryId = request.queryNodeId ?? view.queryNodeId;
  if (effectiveQueryId !== undefined) {
    const queryResult = getQueryDefinition(graph, asNodeId(effectiveQueryId));
    if (queryResult.ok) {
      const executed = executeQueryEngine(graph, queryResult.value);
      if (executed.ok) {
        return executed.value.nodes.map((node) => toNodeRecord(node, entitySeqs));
      }
    }
  }
  if (request.targetNodeId !== undefined) {
    const targetNode = graph.nodes.get(asNodeId(request.targetNodeId));
    return targetNode ? [toNodeRecord(targetNode, entitySeqs)] : [];
  }
  return [];
};

const formatSettingValueJson = (rawValue: PropertyValue): string =>
  typeof rawValue === 'string' && fromThrowable(() => JSON.parse(rawValue) as unknown).ok
    ? rawValue
    : JSON.stringify(rawValue);

const buildSettingScopeCandidates = (
  request: CanopyV0ResolveSettingRequest,
): readonly Readonly<{
  scope: CanopyV0SettingScope;
  acceptedScopeTypes: readonly string[];
  targetId?: string | undefined;
}>[] => [
  ...(request.nodeId === undefined
    ? []
    : [{ scope: 'node' as const, acceptedScopeTypes: ['node'], targetId: request.nodeId }]),
  ...(request.shapeId === undefined
    ? []
    : [
        {
          scope: 'shape' as const,
          acceptedScopeTypes: ['shape', 'type'],
          targetId: request.shapeId,
        },
      ]),
  ...(request.namespaceId === undefined
    ? []
    : [
        {
          scope: 'namespace' as const,
          acceptedScopeTypes: ['namespace'],
          targetId: request.namespaceId,
        },
      ]),
  { scope: 'global' as const, acceptedScopeTypes: ['global'], targetId: undefined },
];

const resolveSettingFromGraph = (
  graph: Graph,
  request: CanopyV0ResolveSettingRequest,
): Readonly<{ scope: CanopyV0SettingScope; valueJson?: string; found: boolean }> => {
  const schemaNode = graph.nodes
    .values()
    .find(
      (node) =>
        node.shape === SYSTEM_IDS.SETTINGS_SCHEMA && node.properties.get('key') === request.key,
    );
  const settingNodes = [...graph.nodes.values()].filter(
    (node) =>
      node.shape === SYSTEM_IDS.USER_SETTING &&
      (node.properties.get('key') === request.key ||
        (schemaNode !== undefined && node.properties.get('schemaId') === schemaNode.id)),
  );

  const matchedScope = buildSettingScopeCandidates(request)
    .map((candidate) => {
      const hit = settingNodes.find((node) => {
        const nodeScope = node.properties.get('scopeType') ?? node.properties.get('scope');
        const nodeTarget = node.properties.get('scopeTarget') ?? node.properties.get('targetId');
        return (
          typeof nodeScope === 'string' &&
          candidate.acceptedScopeTypes.includes(nodeScope) &&
          (candidate.targetId === undefined || nodeTarget === candidate.targetId)
        );
      });
      return hit ? { scope: candidate.scope, node: hit } : undefined;
    })
    .find(
      (item): item is Readonly<{ scope: CanopyV0SettingScope; node: Node }> => item !== undefined,
    );

  if (matchedScope) {
    const rawValue = matchedScope.node.properties.get('value');
    return {
      scope: matchedScope.scope,
      ...(rawValue !== undefined && { valueJson: formatSettingValueJson(rawValue) }),
      found: rawValue !== undefined,
    };
  }

  const defaultValue = schemaNode?.properties.get('defaultValue');
  return defaultValue === undefined
    ? { scope: 'default', found: false }
    : { scope: 'default', valueJson: formatSettingValueJson(defaultValue), found: true };
};

const toWireValueKindAndCardinality = (
  valueKind: PropertyValueKind,
  cardinality?: 'one' | 'many' | undefined,
): Readonly<{ valueKind: CanopyV0PropertyValueKind; cardinality: CanopyV0PropertyCardinality }> => {
  if (valueKind === 'list') {
    return { valueKind: 'text', cardinality: 'many' };
  }
  return {
    valueKind,
    cardinality: cardinality === 'many' ? 'many' : 'one',
  };
};

const extractPropertyConstraints = (
  definition: PropertyDefinition,
): CanopyV0PropertyConstraints | undefined => {
  const targetShapeId = definition.targetShapeId ?? definition.targetTypeId;
  const constraints: CanopyV0PropertyConstraints = {
    ...(definition.min !== undefined && { min: definition.min }),
    ...(definition.max !== undefined && { max: definition.max }),
    ...(definition.regex !== undefined && { regex: definition.regex }),
    ...(definition.choices !== undefined && { choices: definition.choices }),
    ...(definition.unique !== undefined && { unique: definition.unique }),
    ...(targetShapeId !== undefined && { targetShapeId }),
    ...(definition.nullable !== undefined && { nullable: definition.nullable }),
  };
  return Object.keys(constraints).length > 0 ? constraints : undefined;
};

const resolveReferenceCardinality = (
  graph: Graph,
  propertyTypeId: string,
  override?: 'one' | 'many' | undefined,
): CanopyV0PropertyCardinality | undefined => {
  if (override !== undefined) return override;
  const ptNode = graph.nodes.get(asNodeId(propertyTypeId));
  if (!ptNode) return undefined;
  const extracted = extractPropertyTypeDefinition(ptNode);
  if (!extracted.ok) return undefined;
  return extracted.value.valueKind === 'list' ? 'many' : (extracted.value.cardinality ?? 'one');
};

const extractShapeRecordsFromGraph = (graph: Graph): readonly CanopyV0ShapeRecord[] =>
  [...graph.nodes.values()]
    .filter((node) => node.shape === SYSTEM_IDS.SHAPE)
    .map((node) => {
      const nameValue = node.properties.get('name');
      const schemaOrgValue = node.properties.get('schemaOrgUri');
      const rawProperties = node.properties.get('properties');
      const parsedBindings: readonly CanopyV0ShapePropertyBinding[] = (() => {
        if (typeof rawProperties !== 'string') return [];
        const parsed = fromThrowable(() => JSON.parse(rawProperties) as unknown);
        if (!parsed.ok || !Array.isArray(parsed.value)) return [];
        return parsed.value.flatMap((entry): readonly CanopyV0ShapePropertyBinding[] => {
          const decoded = ShapePropertyBindingSchema.safeParse(entry);
          if (!decoded.success) return [];
          const binding = decoded.data;
          if (binding.kind === 'reference') {
            const cardinality = resolveReferenceCardinality(
              graph,
              binding.propertyTypeId,
              binding.cardinality,
            );
            return [
              {
                key: binding.name,
                propertyTypeId: binding.propertyTypeId,
                required: binding.required,
                ...(cardinality !== undefined && { cardinality }),
              },
            ];
          }
          const { valueKind, cardinality } = toWireValueKindAndCardinality(
            binding.definition.valueKind,
            binding.definition.cardinality,
          );
          const constraints = extractPropertyConstraints(binding.definition);
          return [
            {
              key: binding.definition.name,
              required: binding.definition.required,
              cardinality,
              inline: {
                valueKind,
                ...(constraints !== undefined && { constraints }),
                ...(binding.definition.schemaOrgUri !== undefined && {
                  schemaOrgUri: binding.definition.schemaOrgUri,
                }),
              },
            },
          ];
        });
      })();

      return {
        shapeId: node.id,
        name: typeof nameValue === 'string' ? nameValue : node.id,
        entityKind: node.properties.get('entityKind') === 'edge' ? 'edge' : 'node',
        closed: node.properties.get('closed') === true,
        properties: parsedBindings,
        ...(typeof schemaOrgValue === 'string' && { schemaOrgUri: schemaOrgValue }),
      };
    });

const extractPropertyTypesFromGraph = (graph: Graph): readonly CanopyV0PropertyTypeRecord[] =>
  [...graph.nodes.values()]
    .filter((node) => node.shape === SYSTEM_IDS.PROPERTY_TYPE)
    .flatMap((node): readonly CanopyV0PropertyTypeRecord[] => {
      const extracted = extractPropertyTypeDefinition(node);
      if (!extracted.ok) return [];
      const definition = extracted.value;
      const { valueKind, cardinality } = toWireValueKindAndCardinality(
        definition.valueKind,
        definition.cardinality,
      );
      const constraints = extractPropertyConstraints(definition);
      return [
        {
          propertyTypeId: node.id,
          name: definition.name,
          valueKind,
          cardinality,
          ...(constraints !== undefined && { constraints }),
          ...(definition.schemaOrgUri !== undefined && { schemaOrgUri: definition.schemaOrgUri }),
        },
      ];
    });

const formatGraphEventJson = (event: GraphEvent): string =>
  JSON.stringify({
    ...event,
    ...('properties' in event && { properties: Object.fromEntries(event.properties) }),
    ...('changes' in event && { changes: Object.fromEntries(event.changes) }),
    ...(event.type === 'ShapeMigrationSwapped' && {
      migratedNodes: event.migratedNodes.map((patch) => ({
        ...patch,
        properties: Object.fromEntries(patch.properties),
      })),
      migratedEdges: event.migratedEdges.map((patch) => ({
        ...patch,
        properties: Object.fromEntries(patch.properties),
      })),
    }),
  });

const stepBfsTraversal = (
  graph: Graph,
  startNodeIds: readonly NodeId[],
  edgeShapeId: string | undefined,
  direction: 'in' | 'out' | 'both',
  maxDepth: number,
  maxCost: number,
): GraphAccessResponse<Readonly<{ nodes: readonly Node[]; edges: readonly Edge[] }>> => {
  const initialNodes = startNodeIds
    .map((id) => graph.nodes.get(id))
    .filter((node): node is Node => node !== undefined);
  const allEdges = [...graph.edges.values()];

  const walk = (
    queue: readonly Readonly<{ id: NodeId; depth: number }>[],
    visitedNodeIds: ReadonlySet<string>,
    visitedEdgeIds: ReadonlySet<string>,
    collectedNodes: readonly Node[],
    collectedEdges: readonly Edge[],
  ): GraphAccessResponse<Readonly<{ nodes: readonly Node[]; edges: readonly Edge[] }>> => {
    const [current, ...restQueue] = queue;
    if (!current) return ok({ nodes: collectedNodes, edges: collectedEdges });
    if (current.depth >= maxDepth) {
      return walk(restQueue, visitedNodeIds, visitedEdgeIds, collectedNodes, collectedEdges);
    }

    const matchingEdges = allEdges.filter((edge) => {
      if (edgeShapeId && edge.shape !== edgeShapeId) return false;
      const outMatch = (direction === 'out' || direction === 'both') && edge.source === current.id;
      const inMatch = (direction === 'in' || direction === 'both') && edge.target === current.id;
      return outMatch || inMatch;
    });

    const nextEdges = matchingEdges.filter((edge) => !visitedEdgeIds.has(edge.id));
    const nextEdgeSet = new Set([...visitedEdgeIds, ...nextEdges.map((edge) => edge.id)]);
    const neighborIds = matchingEdges
      .map((edge) => (edge.source === current.id ? edge.target : edge.source))
      .filter((id) => !visitedNodeIds.has(id));
    const uniqueNewNodes = [...new Set(neighborIds)]
      .map((id) => graph.nodes.get(id))
      .filter((node): node is Node => node !== undefined);

    if (visitedNodeIds.size + uniqueNewNodes.length > maxCost) {
      return err(
        createGraphAccessError('RESOURCE_EXHAUSTED', `Traversal cost exceeded limit ${maxCost}`),
      );
    }

    const nextNodeSet = new Set([...visitedNodeIds, ...uniqueNewNodes.map((node) => node.id)]);
    const nextQueue = [
      ...restQueue,
      ...uniqueNewNodes.map((node) => ({ id: node.id, depth: current.depth + 1 })),
    ];
    return walk(
      nextQueue,
      nextNodeSet,
      nextEdgeSet,
      [...collectedNodes, ...uniqueNewNodes],
      [...collectedEdges, ...nextEdges],
    );
  };

  return walk(
    initialNodes.map((node) => ({ id: node.id, depth: 0 })),
    new Set(initialNodes.map((node) => node.id)),
    new Set(),
    initialNodes,
    [],
  );
};

const getManagedGraphFromRegistry = (
  registry: GraphRegistryStore,
  graphId: CanopyV0GraphId,
): GraphAccessResponse<ManagedV0GraphState> => {
  const state = registry.readAll().get(graphId);
  return state
    ? ok(state)
    : err(createGraphAccessError('NOT_FOUND', `Graph not found: ${graphId}`));
};

const setManagedGraphInRegistry = (
  registry: GraphRegistryStore,
  state: ManagedV0GraphState,
): ManagedV0GraphState => {
  registry.writeAll(new Map(registry.readAll()).set(state.graphId, state));
  return state;
};

const handleCreateGraph = (
  registry: GraphRegistryStore,
  request: CanopyV0CreateGraphRequest,
  options?: CanopyV0ServerHandlerOptions,
) => {
  const graphId = asGraphId(request.graphId ?? createGraphId());
  return registry.withGraphWriteLock(graphId, async () => {
    if (registry.readAll().has(graphId)) {
      return err(createGraphAccessError('CONCURRENCY_CONFLICT', `Graph ${graphId} already exists`));
    }
    const createdResult = createGraph(graphId, request.name);
    if (!createdResult.ok) {
      return err(createGraphAccessError('VALIDATION_ERROR', createdResult.error.message));
    }
    const store = options?.createEventLogStore
      ? await options.createEventLogStore(graphId)
      : createEmbeddedEventLogStore();
    const deviceId = asDeviceId(request.provenance?.deviceId ?? createDeviceId());
    const session = createGraphSession(store, graphId, deviceId);
    const loadResult = await session.load();
    if (!loadResult.ok) {
      if (options?.closeEventLogStore) {
        await options.closeEventLogStore(graphId, store);
      }
      return err(createGraphAccessError('INTERNAL_ERROR', loadResult.error.message));
    }
    const timestamp = createInstant();
    const candidateState: ManagedV0GraphState = {
      graphId,
      name: request.name,
      createdAt: timestamp,
      updatedAt: timestamp,
      headCommitSeq: 0,
      graph: session.graph(),
      session,
      eventLogStore: store,
      entitySeqs: new Map(),
      commitLog: [],
      drafts: new Map(),
      bundles: [],
      migrations: [],
    };
    const summary = createGraphSummary(candidateState);
    if (options?.onGraphCreated) {
      const hookResult = await options.onGraphCreated(summary);
      if (!hookResult.ok) {
        if (options.closeEventLogStore) {
          await options.closeEventLogStore(graphId, store);
        }
        return hookResult;
      }
    }
    setManagedGraphInRegistry(registry, candidateState);
    return ok(summary);
  });
};

const createGraphsHandlers = (
  registry: GraphRegistryStore,
  options?: CanopyV0ServerHandlerOptions,
): CanopyV0ServiceHandlers['graphs'] => ({
  listGraphs: async (request: CanopyV0ListGraphsRequest) => {
    const allSummaries = [...registry.readAll().values()].map(createGraphSummary);
    const limited =
      request.limit !== undefined && request.limit > 0
        ? allSummaries.slice(0, request.limit)
        : allSummaries;
    return ok({ graphs: limited });
  },
  createGraph: (request: CanopyV0CreateGraphRequest) =>
    handleCreateGraph(registry, request, options),
  getGraph: async (request: CanopyV0GetGraphRequest, handlerOptions?: CanopyV0HandlerOptions) => {
    const stateResult = getManagedGraphFromRegistry(registry, request.graphId);
    if (!stateResult.ok) return stateResult;
    const consistent = await resolveConsistentGraph(
      stateResult.value,
      request.consistency,
      handlerOptions?.signal,
    );
    if (!consistent.ok) return consistent;
    const summary = createGraphSummary(stateResult.value);
    return ok({
      ...summary,
      headCommitSeq: consistent.value.commitSeq,
      revision: consistent.value.graph.revision,
      nodeCount: consistent.value.graph.nodes.size,
      edgeCount: consistent.value.graph.edges.size,
    });
  },
  deleteGraph: (request: CanopyV0DeleteGraphRequest) =>
    registry.withGraphWriteLock(request.graphId, async () => {
      const stateResult = getManagedGraphFromRegistry(registry, request.graphId);
      if (!stateResult.ok) return stateResult;
      if (
        request.expectedGraphSeq !== undefined &&
        request.expectedGraphSeq !== stateResult.value.headCommitSeq
      ) {
        return err(
          createGraphAccessError(
            'CONCURRENCY_CONFLICT',
            `Delete graph CAS mismatch: expected ${request.expectedGraphSeq}, actual ${stateResult.value.headCommitSeq}`,
          ),
        );
      }
      if (options?.onGraphDeleted) {
        const hookResult = await options.onGraphDeleted(request.graphId);
        if (!hookResult.ok) return hookResult;
      }
      registry.writeAll(new Map([...registry.readAll()].filter(([id]) => id !== request.graphId)));
      if (stateResult.value.eventLogStore && options?.closeEventLogStore) {
        await options.closeEventLogStore(request.graphId, stateResult.value.eventLogStore);
      }
      return ok({ graphId: request.graphId, deleted: true });
    }),
});

const handleCommitTransaction = (
  registry: GraphRegistryStore,
  request: CanopyV0CommitTransactionRequest,
) =>
  registry.withGraphWriteLock(request.graphId, async () => {
    const stateResult = getManagedGraphFromRegistry(registry, request.graphId);
    if (!stateResult.ok) return stateResult;
    const committed = await commitOperationsToGraphState(
      stateResult.value,
      request.operations,
      request.provenance,
      request.precondition,
      request.batchId,
    );
    if (!committed.ok) return committed;
    setManagedGraphInRegistry(registry, committed.value.nextState);
    const latestBatch = committed.value.nextState.commitLog.at(-1);
    if (latestBatch) {
      await registry.notifyCommit({
        graphId: committed.value.nextState.graphId,
        commitSeq: latestBatch.commitSeq,
        batchId: latestBatch.batchId,
        hlcTimestamp: latestBatch.hlcTimestamp,
        events: latestBatch.events,
      });
    }
    return ok(committed.value.response);
  });

const handleCreateDraft = (registry: GraphRegistryStore, request: CanopyV0CreateDraftRequest) =>
  registry.withGraphWriteLock(request.graphId, async () => {
    const stateResult = getManagedGraphFromRegistry(registry, request.graphId);
    if (!stateResult.ok) return stateResult;
    const state = stateResult.value;
    const draftId = request.draftId ?? `draft:${createEventId()}`;
    if (state.drafts.has(draftId)) {
      return err(createGraphAccessError('CONCURRENCY_CONFLICT', `Draft ${draftId} already exists`));
    }
    const draftSession = state.session ? createDraftSession(state.session) : undefined;
    const revisionResult = draftSession?.getParentRevision();
    const parentRevision = revisionResult?.ok
      ? revisionResult.value
      : currentGraphOf(state).revision;
    const timestamp = createInstant();
    const draft: ManagedV0DraftState = {
      draftId,
      graphId: state.graphId,
      status: 'open',
      baseCommitSeq: state.headCommitSeq,
      parentRevision,
      operations: [],
      createdAt: timestamp,
      updatedAt: timestamp,
    };
    setManagedGraphInRegistry(registry, {
      ...state,
      drafts: new Map(state.drafts).set(draftId, draft),
    });
    return ok({
      draftId: draft.draftId,
      graphId: draft.graphId,
      status: draft.status,
      baseCommitSeq: draft.baseCommitSeq,
      parentRevision: draft.parentRevision,
      stagedOperationCount: 0,
      createdAt: draft.createdAt,
      updatedAt: draft.updatedAt,
    });
  });

const handleGetDraft = async (registry: GraphRegistryStore, request: CanopyV0GetDraftRequest) => {
  const stateResult = getManagedGraphFromRegistry(registry, request.graphId);
  if (!stateResult.ok) return stateResult;
  const draft = stateResult.value.drafts.get(request.draftId);
  return draft
    ? ok({
        draftId: draft.draftId,
        graphId: draft.graphId,
        status: draft.status,
        baseCommitSeq: draft.baseCommitSeq,
        parentRevision: draft.parentRevision,
        stagedOperationCount: draft.operations.length,
        createdAt: draft.createdAt,
        updatedAt: draft.updatedAt,
      })
    : err(createGraphAccessError('NOT_FOUND', `Draft not found: ${request.draftId}`));
};

const handleStageDraftOperations = (
  registry: GraphRegistryStore,
  request: CanopyV0StageDraftOperationsRequest,
) =>
  registry.withGraphWriteLock(request.graphId, async () => {
    const stateResult = getManagedGraphFromRegistry(registry, request.graphId);
    if (!stateResult.ok) return stateResult;
    const draft = stateResult.value.drafts.get(request.draftId);
    if (!draft) {
      return err(createGraphAccessError('NOT_FOUND', `Draft not found: ${request.draftId}`));
    }
    if (draft.status !== 'open') {
      return err(
        createGraphAccessError('CONCURRENCY_CONFLICT', `Draft ${draft.draftId} is ${draft.status}`),
      );
    }
    const updatedDraft: ManagedV0DraftState = {
      ...draft,
      operations: [...draft.operations, ...request.operations],
      updatedAt: createInstant(),
    };
    setManagedGraphInRegistry(registry, {
      ...stateResult.value,
      drafts: new Map(stateResult.value.drafts).set(draft.draftId, updatedDraft),
    });
    return ok({
      draftId: updatedDraft.draftId,
      graphId: updatedDraft.graphId,
      status: updatedDraft.status,
      baseCommitSeq: updatedDraft.baseCommitSeq,
      parentRevision: updatedDraft.parentRevision,
      stagedOperationCount: updatedDraft.operations.length,
      createdAt: updatedDraft.createdAt,
      updatedAt: updatedDraft.updatedAt,
    });
  });

const handleCommitDraft = (registry: GraphRegistryStore, request: CanopyV0CommitDraftRequest) =>
  registry.withGraphWriteLock(request.graphId, async () => {
    const stateResult = getManagedGraphFromRegistry(registry, request.graphId);
    if (!stateResult.ok) return stateResult;
    const draft = stateResult.value.drafts.get(request.draftId);
    if (!draft) {
      return err(createGraphAccessError('NOT_FOUND', `Draft not found: ${request.draftId}`));
    }
    if (draft.status !== 'open') {
      return err(
        createGraphAccessError('CONCURRENCY_CONFLICT', `Draft ${draft.draftId} is ${draft.status}`),
      );
    }
    const precondition: CanopyV0WritePrecondition = request.precondition ?? {
      mode: 'graph-cas',
      expectedGraphSeq: draft.baseCommitSeq,
    };
    const committed = await commitOperationsToGraphState(
      stateResult.value,
      draft.operations,
      request.provenance,
      precondition,
    );
    if (!committed.ok) return committed;
    const nextDraft: ManagedV0DraftState = {
      ...draft,
      status: 'committed',
      updatedAt: createInstant(),
    };
    setManagedGraphInRegistry(registry, {
      ...committed.value.nextState,
      drafts: new Map(committed.value.nextState.drafts).set(draft.draftId, nextDraft),
    });
    const latestBatch = committed.value.nextState.commitLog.at(-1);
    if (latestBatch) {
      await registry.notifyCommit({
        graphId: committed.value.nextState.graphId,
        commitSeq: latestBatch.commitSeq,
        batchId: latestBatch.batchId,
        hlcTimestamp: latestBatch.hlcTimestamp,
        events: latestBatch.events,
      });
    }
    return ok(committed.value.response);
  });

const handleDiscardDraft = (registry: GraphRegistryStore, request: CanopyV0DiscardDraftRequest) =>
  registry.withGraphWriteLock(request.graphId, async () => {
    const stateResult = getManagedGraphFromRegistry(registry, request.graphId);
    if (!stateResult.ok) return stateResult;
    const draft = stateResult.value.drafts.get(request.draftId);
    if (!draft) {
      return err(createGraphAccessError('NOT_FOUND', `Draft not found: ${request.draftId}`));
    }
    const discarded: ManagedV0DraftState = {
      ...draft,
      status: 'discarded',
      updatedAt: createInstant(),
    };
    setManagedGraphInRegistry(registry, {
      ...stateResult.value,
      drafts: new Map(stateResult.value.drafts).set(draft.draftId, discarded),
    });
    return ok({
      draftId: discarded.draftId,
      graphId: discarded.graphId,
      status: discarded.status,
      baseCommitSeq: discarded.baseCommitSeq,
      parentRevision: discarded.parentRevision,
      stagedOperationCount: discarded.operations.length,
      createdAt: discarded.createdAt,
      updatedAt: discarded.updatedAt,
    });
  });

const createTransactionsHandlers = (
  registry: GraphRegistryStore,
): CanopyV0ServiceHandlers['transactions'] => ({
  commitTransaction: (request) => handleCommitTransaction(registry, request),
  createDraft: (request) => handleCreateDraft(registry, request),
  getDraft: (request) => handleGetDraft(registry, request),
  stageDraftOperations: (request) => handleStageDraftOperations(registry, request),
  commitDraft: (request) => handleCommitDraft(registry, request),
  discardDraft: (request) => handleDiscardDraft(registry, request),
});

const handleQueryNodes = async (
  registry: GraphRegistryStore,
  request: CanopyV0QueryNodesRequest,
  options?: CanopyV0HandlerOptions,
) => {
  const stateResult = getManagedGraphFromRegistry(registry, request.graphId);
  if (!stateResult.ok) return stateResult;
  const consistent = await resolveConsistentGraph(
    stateResult.value,
    request.consistency,
    options?.signal,
  );
  if (!consistent.ok) return consistent;
  const graph = consistent.value.graph;

  if (request.nodeId !== undefined) {
    const found = graph.nodes.get(asNodeId(request.nodeId));
    return found
      ? ok({
          graphId: request.graphId,
          appliedCommitSeq: consistent.value.commitSeq,
          nodes: [toNodeRecord(found, consistent.value.entitySeqs)],
        })
      : err(createGraphAccessError('NOT_FOUND', `Node not found: ${request.nodeId}`));
  }

  if (request.canonicalUri !== undefined) {
    const canonical = canonicalizeUri(request.canonicalUri);
    if (!canonical.ok) {
      return err(createGraphAccessError('VALIDATION_ERROR', canonical.error.message));
    }
    const matchingIds = createIndexedReadModel(graph).nodesWhereEquals(
      'uri',
      canonical.value,
      SYSTEM_IDS.PROXY,
    );
    const matches = [...matchingIds]
      .map((id) => graph.nodes.get(id))
      .filter((node): node is Node => node !== undefined);
    const limited =
      request.limit !== undefined && request.limit > 0 ? matches.slice(0, request.limit) : matches;
    return ok({
      graphId: request.graphId,
      appliedCommitSeq: consistent.value.commitSeq,
      nodes: limited.map((node) => toNodeRecord(node, consistent.value.entitySeqs)),
    });
  }

  const steps: readonly QueryStep[] = [
    {
      kind: 'node-scan',
      ...(request.shapeId !== undefined && { shape: asShapeId(request.shapeId) }),
    },
    ...(request.limit !== undefined && request.limit > 0
      ? [{ kind: 'limit' as const, limit: request.limit }]
      : []),
  ];
  const queryResult = executeQueryEngine(graph, { steps });
  return queryResult.ok
    ? ok({
        graphId: request.graphId,
        appliedCommitSeq: consistent.value.commitSeq,
        nodes: queryResult.value.nodes.map((node) =>
          toNodeRecord(node, consistent.value.entitySeqs),
        ),
      })
    : err(createGraphAccessError('INTERNAL_ERROR', queryResult.error.message));
};

const handleQueryEdges = async (
  registry: GraphRegistryStore,
  request: CanopyV0QueryEdgesRequest,
  options?: CanopyV0HandlerOptions,
) => {
  const stateResult = getManagedGraphFromRegistry(registry, request.graphId);
  if (!stateResult.ok) return stateResult;
  const consistent = await resolveConsistentGraph(
    stateResult.value,
    request.consistency,
    options?.signal,
  );
  if (!consistent.ok) return consistent;
  const graph = consistent.value.graph;

  if (request.edgeId !== undefined) {
    const found = graph.edges.get(asEdgeId(request.edgeId));
    return found
      ? ok({
          graphId: request.graphId,
          appliedCommitSeq: consistent.value.commitSeq,
          edges: [toEdgeRecord(found, consistent.value.entitySeqs)],
        })
      : err(createGraphAccessError('NOT_FOUND', `Edge not found: ${request.edgeId}`));
  }

  const limit =
    request.limit !== undefined && request.limit > 0 ? Math.min(request.limit, 1000) : 1000;
  const edges = [...graph.edges.values()]
    .filter(
      (edge) =>
        (request.shapeId === undefined || edge.shape === request.shapeId) &&
        (request.sourceNodeId === undefined || edge.source === request.sourceNodeId) &&
        (request.targetNodeId === undefined || edge.target === request.targetNodeId),
    )
    .slice(0, limit)
    .map((edge) => toEdgeRecord(edge, consistent.value.entitySeqs));
  return ok({ graphId: request.graphId, appliedCommitSeq: consistent.value.commitSeq, edges });
};

const handleLookupProperties = async (
  registry: GraphRegistryStore,
  request: CanopyV0LookupPropertiesRequest,
  options?: CanopyV0HandlerOptions,
) => {
  const stateResult = getManagedGraphFromRegistry(registry, request.graphId);
  if (!stateResult.ok) return stateResult;
  const consistent = await resolveConsistentGraph(
    stateResult.value,
    request.consistency,
    options?.signal,
  );
  if (!consistent.ok) return consistent;
  const graph = consistent.value.graph;
  const entity =
    graph.nodes.get(asNodeId(request.entityId)) ?? graph.edges.get(asEdgeId(request.entityId));
  if (!entity) {
    return err(createGraphAccessError('NOT_FOUND', `Entity not found: ${request.entityId}`));
  }
  if (request.propertyKey !== undefined) {
    const value = entity.properties.get(request.propertyKey);
    return value === undefined
      ? err(
          createGraphAccessError(
            'NOT_FOUND',
            `Property '${request.propertyKey}' not found on ${request.entityId}`,
          ),
        )
      : ok({
          graphId: request.graphId,
          appliedCommitSeq: consistent.value.commitSeq,
          entityId: request.entityId,
          properties: [{ key: request.propertyKey, valueJson: JSON.stringify(value) }],
        });
  }
  return ok({
    graphId: request.graphId,
    appliedCommitSeq: consistent.value.commitSeq,
    entityId: request.entityId,
    properties: serializePropertyEntries(entity.properties),
  });
};

const handleTraverseGraph = async (
  registry: GraphRegistryStore,
  context: GraphAccessContext,
  request: CanopyV0TraverseGraphRequest,
  options?: CanopyV0HandlerOptions,
) => {
  const stateResult = getManagedGraphFromRegistry(registry, request.graphId);
  if (!stateResult.ok) return stateResult;
  if (request.startNodeIds.length === 0) {
    return err(createGraphAccessError('VALIDATION_ERROR', 'startNodeIds must not be empty'));
  }
  const consistent = await resolveConsistentGraph(
    stateResult.value,
    request.consistency,
    options?.signal,
  );
  if (!consistent.ok) return consistent;
  const maxDepth = Math.min(
    request.maxDepth ?? context.limits?.maxQueryDepth ?? 10,
    context.limits?.maxQueryDepth ?? 10,
  );
  const maxCost = Math.min(
    request.maxCost ?? context.limits?.maxQueryCost ?? 1000,
    context.limits?.maxQueryCost ?? 1000,
  );
  const traversal = stepBfsTraversal(
    consistent.value.graph,
    request.startNodeIds.map(asNodeId),
    request.edgeShapeId,
    request.direction ?? 'out',
    maxDepth,
    maxCost,
  );
  return traversal.ok
    ? ok({
        graphId: request.graphId,
        appliedCommitSeq: consistent.value.commitSeq,
        nodes: traversal.value.nodes.map((node) => toNodeRecord(node, consistent.value.entitySeqs)),
        edges: traversal.value.edges.map((edge) => toEdgeRecord(edge, consistent.value.entitySeqs)),
      })
    : traversal;
};

const parseStoredQueryParameters = (
  parametersJson: string | undefined,
): GraphAccessResponse<Readonly<Record<string, unknown>>> => {
  if (parametersJson === undefined || parametersJson.trim().length === 0) {
    return ok({});
  }
  const parsed = fromThrowable(() => JSON.parse(parametersJson) as unknown);
  if (!parsed.ok) {
    return err(
      createGraphAccessError('VALIDATION_ERROR', `Invalid parametersJson: ${String(parsed.error)}`),
    );
  }
  if (typeof parsed.value !== 'object' || parsed.value === null || Array.isArray(parsed.value)) {
    return err(
      createGraphAccessError('VALIDATION_ERROR', 'parametersJson must decode to a JSON object'),
    );
  }
  return ok(parsed.value as Readonly<Record<string, unknown>>);
};

const handleExecuteStoredQuery = async (
  registry: GraphRegistryStore,
  request: CanopyV0ExecuteStoredQueryRequest,
  options?: CanopyV0HandlerOptions,
) => {
  const parametersResult = parseStoredQueryParameters(request.parametersJson);
  if (!parametersResult.ok) return parametersResult;
  const stateResult = getManagedGraphFromRegistry(registry, request.graphId);
  if (!stateResult.ok) return stateResult;
  const consistent = await resolveConsistentGraph(
    stateResult.value,
    request.consistency,
    options?.signal,
  );
  if (!consistent.ok) return consistent;
  const queryDefinition = getQueryDefinition(consistent.value.graph, asNodeId(request.queryNodeId));
  if (!queryDefinition.ok) {
    return err(createGraphAccessError('NOT_FOUND', queryDefinition.error.message));
  }
  const executed = executeStoredQueryEngine(
    consistent.value.graph,
    asNodeId(request.queryNodeId),
    parametersResult.value,
  );
  return executed.ok
    ? ok({
        graphId: request.graphId,
        queryNodeId: request.queryNodeId,
        appliedCommitSeq: consistent.value.commitSeq,
        nodes: executed.value.nodes.map((node) => toNodeRecord(node, consistent.value.entitySeqs)),
        edges: executed.value.edges.map((edge) => toEdgeRecord(edge, consistent.value.entitySeqs)),
      })
    : err(createGraphAccessError('INTERNAL_ERROR', executed.error.message));
};

const handleGetHistorySnapshot = async (
  registry: GraphRegistryStore,
  request: CanopyV0HistorySnapshotRequest,
) => {
  const stateResult = getManagedGraphFromRegistry(registry, request.graphId);
  if (!stateResult.ok) return stateResult;
  const state = stateResult.value;
  const selectorCount = [
    request.atEventId !== undefined,
    request.atCommitSeq !== undefined,
    request.atTimestamp !== undefined,
  ].filter(Boolean).length;
  if (selectorCount > 1) {
    return err(
      createGraphAccessError(
        'VALIDATION_ERROR',
        'atEventId, atCommitSeq, and atTimestamp are mutually exclusive',
      ),
    );
  }
  if (request.atEventId !== undefined) {
    if (!state.eventLogStore) {
      return err(
        createGraphAccessError(
          'NOT_FOUND',
          `Event log store unavailable for atEventId ${request.atEventId}`,
        ),
      );
    }
    const snapshotResult = await getGraphSnapshotAt(state.eventLogStore, state.graphId, {
      eventId: asEventId(request.atEventId),
    });
    return snapshotResult.ok
      ? ok({
          graphId: request.graphId,
          snapshotCommitSeq: snapshotResult.value.commitSeq,
          revision: snapshotResult.value.graph.revision,
          nodes: [...snapshotResult.value.graph.nodes.values()].map((node) =>
            toNodeRecord(node, snapshotResult.value.entitySeqs),
          ),
          edges: [...snapshotResult.value.graph.edges.values()].map((edge) =>
            toEdgeRecord(edge, snapshotResult.value.entitySeqs),
          ),
        })
      : err(createGraphAccessError('INTERNAL_ERROR', snapshotResult.error.message));
  }
  const consistent = await resolveConsistentGraph(state, {
    ...(request.atCommitSeq !== undefined && { atCommitSeq: request.atCommitSeq }),
    ...(request.atTimestamp !== undefined && { atTimestamp: request.atTimestamp }),
  });
  return consistent.ok
    ? ok({
        graphId: request.graphId,
        snapshotCommitSeq: consistent.value.commitSeq,
        revision: consistent.value.graph.revision,
        nodes: [...consistent.value.graph.nodes.values()].map((node) =>
          toNodeRecord(node, consistent.value.entitySeqs),
        ),
        edges: [...consistent.value.graph.edges.values()].map((edge) =>
          toEdgeRecord(edge, consistent.value.entitySeqs),
        ),
      })
    : consistent;
};

const createQueriesHandlers = (
  registry: GraphRegistryStore,
  context: GraphAccessContext,
): CanopyV0ServiceHandlers['queries'] => ({
  queryNodes: (request, options?: CanopyV0HandlerOptions) =>
    handleQueryNodes(registry, request, options),
  queryEdges: (request, options?: CanopyV0HandlerOptions) =>
    handleQueryEdges(registry, request, options),
  lookupProperties: (request, options?: CanopyV0HandlerOptions) =>
    handleLookupProperties(registry, request, options),
  traverseGraph: (request, options?: CanopyV0HandlerOptions) =>
    handleTraverseGraph(registry, context, request, options),
  executeStoredQuery: (request, options?: CanopyV0HandlerOptions) =>
    handleExecuteStoredQuery(registry, request, options),
  getHistorySnapshot: (request) => handleGetHistorySnapshot(registry, request),
});

const collectDisplayedEdges = (
  graph: Graph,
  nodes: readonly CanopyV0NodeRecord[],
  entitySeqs: ReadonlyMap<string, number>,
): readonly CanopyV0EdgeRecord[] => {
  const displayedNodeIds = new Set(nodes.map((node) => node.nodeId));
  return [...graph.edges.values()]
    .filter((edge) => displayedNodeIds.has(edge.source) && displayedNodeIds.has(edge.target))
    .map((edge) => toEdgeRecord(edge, entitySeqs));
};

const handleResolveView = async (
  registry: GraphRegistryStore,
  request: CanopyV0ResolveViewRequest,
  options?: CanopyV0HandlerOptions,
) => {
  const stateResult = getManagedGraphFromRegistry(registry, request.graphId);
  if (!stateResult.ok) return stateResult;
  const consistent = await resolveConsistentGraph(
    stateResult.value,
    request.consistency,
    options?.signal,
  );
  if (!consistent.ok) return consistent;
  const graph = consistent.value.graph;
  const context = request.context ?? 'default';
  const readModel = createIndexedReadModel(graph);

  const entryViewNode =
    request.viewNodeId === undefined
      ? resolveCandidateViewNode(graph, readModel, request)
      : (() => {
          const directViewNode = graph.nodes.get(asNodeId(request.viewNodeId));
          return directViewNode?.shape === SYSTEM_IDS.VIEW_DEFINITION ? directViewNode : undefined;
        })();
  if (!entryViewNode) {
    return err(
      createGraphAccessError(
        'NOT_FOUND',
        request.viewNodeId === undefined
          ? 'No matching ViewDefinition found'
          : `ViewDefinition not found: ${request.viewNodeId}`,
      ),
    );
  }

  const chain = followViewChain(graph, readModel, {
    currentViewId: entryViewNode.id,
    context,
    visitedViewIds: [],
    visitedNodeIds: new Set(),
    depth: 0,
    maxDepth: request.maxDepth ?? DEFAULT_MAX_VIEW_DEPTH,
  });
  const terminalNode = graph.nodes.get(asNodeId(chain.terminalViewId)) ?? entryViewNode;
  const viewRecord = extractViewDefinitionRecord(terminalNode);
  const nodes = resolveViewNodesForDisplay(graph, viewRecord, request, consistent.value.entitySeqs);
  return ok({
    graphId: request.graphId,
    appliedCommitSeq: consistent.value.commitSeq,
    view: viewRecord,
    resolvedPathViewIds: chain.visitedPath,
    cycleDetected: chain.cycleDetected,
    leafRenderer: viewRecord.rendererPluginRef ?? viewRecord.layout,
    nodes,
    edges: collectDisplayedEdges(graph, nodes, consistent.value.entitySeqs),
  });
};

const createViewsHandlers = (registry: GraphRegistryStore): CanopyV0ServiceHandlers['views'] => ({
  resolveView: (request: CanopyV0ResolveViewRequest, options?: CanopyV0HandlerOptions) =>
    handleResolveView(registry, request, options),
  getViewDefinition: async (
    request: CanopyV0GetViewDefinitionRequest,
    options?: CanopyV0HandlerOptions,
  ) => {
    const stateResult = getManagedGraphFromRegistry(registry, request.graphId);
    if (!stateResult.ok) return stateResult;
    const consistent = await resolveConsistentGraph(
      stateResult.value,
      request.consistency,
      options?.signal,
    );
    if (!consistent.ok) return consistent;
    const node = consistent.value.graph.nodes.get(asNodeId(request.viewNodeId));
    return node?.shape === SYSTEM_IDS.VIEW_DEFINITION
      ? ok(extractViewDefinitionRecord(node))
      : err(createGraphAccessError('NOT_FOUND', `ViewDefinition not found: ${request.viewNodeId}`));
  },
  resolveSetting: async (
    request: CanopyV0ResolveSettingRequest,
    options?: CanopyV0HandlerOptions,
  ) => {
    const stateResult = getManagedGraphFromRegistry(registry, request.graphId);
    if (!stateResult.ok) return stateResult;
    const consistent = await resolveConsistentGraph(
      stateResult.value,
      request.consistency,
      options?.signal,
    );
    if (!consistent.ok) return consistent;
    const resolved = resolveSettingFromGraph(consistent.value.graph, request);
    return ok({
      graphId: request.graphId,
      appliedCommitSeq: consistent.value.commitSeq,
      key: request.key,
      resolvedScope: resolved.scope,
      ...(resolved.valueJson !== undefined && { valueJson: resolved.valueJson }),
      found: resolved.found,
    });
  },
});

const resolveEffectiveBundleManifest = (
  bundle: CanopyV0BundleManifestRecord,
): CanopyV0BundleManifestRecord =>
  isBeadsBundleId(bundle.bundleId)
    ? {
        bundleId: bundle.bundleId,
        name: bundle.name.length > 0 ? bundle.name : BEADS_BUNDLE_MANIFEST.name,
        version: bundle.version.length > 0 ? bundle.version : BEADS_BUNDLE_MANIFEST.version,
        shapeIds: bundle.shapeIds.length > 0 ? bundle.shapeIds : BEADS_BUNDLE_MANIFEST.shapeIds,
        queryNodeIds:
          bundle.queryNodeIds.length > 0 ? bundle.queryNodeIds : BEADS_BUNDLE_MANIFEST.queryNodeIds,
        viewNodeIds:
          bundle.viewNodeIds.length > 0 ? bundle.viewNodeIds : BEADS_BUNDLE_MANIFEST.viewNodeIds,
        pluginIds: bundle.pluginIds.length > 0 ? bundle.pluginIds : BEADS_BUNDLE_MANIFEST.pluginIds,
        activationKeyRequired: bundle.activationKeyRequired,
      }
    : bundle;

const resolveBundleProvisioning = (
  request: CanopyV0InstallBundleRequest,
  currentGraph: Graph,
): Readonly<{
  operations: readonly CanopyV0BatchOperation[];
  nodeIds: readonly string[];
  manifest: CanopyV0BundleManifestRecord;
}> => {
  const manifest = resolveEffectiveBundleManifest(request.bundle);
  if (request.operations !== undefined) {
    const nodeIds = request.operations
      .filter(
        (operation): operation is CanopyV0BatchOperation & Readonly<{ entityId: string }> =>
          operation.kind === 'create-node' && typeof operation.entityId === 'string',
      )
      .map((operation) => operation.entityId);
    return { operations: request.operations, nodeIds, manifest };
  }
  if (isBeadsBundleId(request.bundle.bundleId)) {
    const provisioned = buildBeadsBundleOperations(currentGraph);
    return { operations: provisioned.operations, nodeIds: provisioned.nodeIds, manifest };
  }
  return { operations: [], nodeIds: [], manifest };
};

const extractInstalledBundlesFromGraph = (
  graph: Graph,
  inMemoryBundles: readonly CanopyV0BundleManifestRecord[],
): readonly CanopyV0BundleManifestRecord[] => {
  const persistedEntries = [...graph.nodes.values()]
    .filter((node) => node.shape === SYSTEM_IDS.BUNDLE)
    .flatMap((node): readonly (readonly [string, CanopyV0BundleManifestRecord])[] => {
      const manifestRaw = node.properties.get('manifestJson');
      if (typeof manifestRaw === 'string') {
        const parsed = fromThrowable(() => JSON.parse(manifestRaw) as CanopyV0BundleManifestRecord);
        if (parsed.ok && typeof parsed.value.bundleId === 'string') {
          return [[parsed.value.bundleId, resolveEffectiveBundleManifest(parsed.value)]];
        }
      }
      const bundleIdProperty = node.properties.get('bundleId');
      const nameProperty = node.properties.get('name');
      const versionProperty = node.properties.get('version');
      if (typeof bundleIdProperty !== 'string') return [];
      const fallback: CanopyV0BundleManifestRecord = resolveEffectiveBundleManifest({
        bundleId: bundleIdProperty,
        name: typeof nameProperty === 'string' ? nameProperty : bundleIdProperty,
        version: typeof versionProperty === 'string' ? versionProperty : '0.0.0',
        shapeIds: [],
        queryNodeIds: [],
        viewNodeIds: [],
        pluginIds: [],
        activationKeyRequired: false,
      });
      return [[fallback.bundleId, fallback]];
    });

  const combined = new Map<string, CanopyV0BundleManifestRecord>([
    ...persistedEntries,
    ...inMemoryBundles.map((entry): readonly [string, CanopyV0BundleManifestRecord] => [
      entry.bundleId,
      entry,
    ]),
  ]);
  return [...combined.values()];
};

const handleInstallBundle = (registry: GraphRegistryStore, request: CanopyV0InstallBundleRequest) =>
  registry.withGraphWriteLock(request.graphId, async () => {
    const stateResult = getManagedGraphFromRegistry(registry, request.graphId);
    if (!stateResult.ok) return stateResult;
    if (
      request.bundle.activationKeyRequired &&
      (!request.activationKey || request.activationKey.trim().length === 0)
    ) {
      return err(
        createGraphAccessError(
          'FORBIDDEN',
          `Activation key required to install bundle ${request.bundle.bundleId}`,
        ),
      );
    }
    const currentGraph = currentGraphOf(stateResult.value);
    const provisioned = resolveBundleProvisioning(request, currentGraph);
    const installedNodeId = asNodeId(`bundle:${request.bundle.bundleId}`);
    const manifestJson = JSON.stringify(provisioned.manifest);
    const bundleOperation: CanopyV0BatchOperation = currentGraph.nodes.has(installedNodeId)
      ? {
          kind: 'update-node-properties',
          entityId: installedNodeId,
          properties: [
            { key: 'name', valueJson: JSON.stringify(provisioned.manifest.name) },
            { key: 'version', valueJson: JSON.stringify(provisioned.manifest.version) },
            { key: 'manifestJson', valueJson: JSON.stringify(manifestJson) },
          ],
        }
      : {
          kind: 'create-node',
          entityId: installedNodeId,
          shapeId: asShapeId('system:nodetype:bundle'),
          properties: [
            { key: 'bundleId', valueJson: JSON.stringify(provisioned.manifest.bundleId) },
            { key: 'name', valueJson: JSON.stringify(provisioned.manifest.name) },
            { key: 'version', valueJson: JSON.stringify(provisioned.manifest.version) },
            { key: 'manifestJson', valueJson: JSON.stringify(manifestJson) },
          ],
        };
    const committed = await commitOperationsToGraphState(
      stateResult.value,
      [bundleOperation, ...provisioned.operations],
      request.provenance,
      request.precondition ?? { mode: 'unconditional' },
    );
    if (!committed.ok) return committed;
    const remainingBundles = committed.value.nextState.bundles.filter(
      (bundle) => bundle.bundleId !== request.bundle.bundleId,
    );
    setManagedGraphInRegistry(registry, {
      ...committed.value.nextState,
      bundles: [...remainingBundles, provisioned.manifest],
    });
    const latestBatch = committed.value.nextState.commitLog.at(-1);
    if (latestBatch) {
      await registry.notifyCommit({
        graphId: committed.value.nextState.graphId,
        commitSeq: latestBatch.commitSeq,
        batchId: latestBatch.batchId,
        hlcTimestamp: latestBatch.hlcTimestamp,
        events: latestBatch.events,
      });
    }
    return ok({
      graphId: request.graphId,
      bundleId: request.bundle.bundleId,
      commitSeq: committed.value.response.commitSeq,
      installedNodeIds: [...new Set([installedNodeId, ...provisioned.nodeIds])],
    });
  });

const updateMigrationStatusInRegistry = (
  registry: GraphRegistryStore,
  graphId: string,
  migrationId: string,
  status: CanopyV0ShapeMigrationRecord['status'],
): boolean => {
  const stateResult = getManagedGraphFromRegistry(registry, graphId);
  if (!stateResult.ok) return false;
  const state = stateResult.value;
  setManagedGraphInRegistry(registry, {
    ...state,
    migrations: state.migrations.map((item) =>
      item.migrationId === migrationId ? { ...item, status } : item,
    ),
  });
  return true;
};

const executeBackgroundShadowMigration = async (
  registry: GraphRegistryStore,
  graphId: string,
  migration: CanopyV0ShapeMigrationRecord,
  provenance: CanopyV0ActorProvenance,
  resolveMigrationTransform: (
    transformWasmReference: string,
  ) => Result<ShapeEntityTransform, string>,
): Promise<boolean> => {
  const startState = await registry.withGraphWriteLock(graphId, async () => {
    const stateResult = getManagedGraphFromRegistry(registry, graphId);
    if (!stateResult.ok) return undefined;
    updateMigrationStatusInRegistry(registry, graphId, migration.migrationId, 'building-green');
    return {
      session: stateResult.value.session,
      eventLogStore: stateResult.value.eventLogStore,
    };
  });
  if (!startState) return false;

  const transformResult = resolveMigrationTransform(migration.transformWasmRef);
  if (!transformResult.ok || !startState.session || !startState.eventLogStore) {
    return registry.withGraphWriteLock(graphId, async () =>
      updateMigrationStatusInRegistry(registry, graphId, migration.migrationId, 'aborted'),
    );
  }

  const migrationResult = await runShadowShapeMigration(
    startState.session,
    startState.eventLogStore,
    asGraphId(graphId),
    {
      migrationId: migration.migrationId,
      fromShapeId: asShapeId(migration.fromShapeId),
      toShapeId: asShapeId(migration.toShapeId),
      transformWasmRef: migration.transformWasmRef,
    },
    transformResult.value,
    {
      provenance: {
        principalId: asPrincipalId(provenance.principalId),
        actorId: asActorId(provenance.actorId),
        actorKind: provenance.actorKind,
        deviceId: asDeviceId(provenance.deviceId),
      },
    },
  );

  return registry.withGraphWriteLock(graphId, async () => {
    const stateResult = getManagedGraphFromRegistry(registry, graphId);
    if (!stateResult.ok) return false;
    const state = stateResult.value;
    if (!migrationResult.ok) {
      return updateMigrationStatusInRegistry(registry, graphId, migration.migrationId, 'aborted');
    }
    const { cutoverCommitSeq, commitSuccess } = migrationResult.value;
    setManagedGraphInRegistry(registry, {
      ...state,
      updatedAt: createInstant(),
      headCommitSeq: cutoverCommitSeq,
      graph: commitSuccess.graph,
      entitySeqs: startState.session ? startState.session.entitySeqs() : state.entitySeqs,
      commitLog: [
        ...state.commitLog,
        {
          commitSeq: cutoverCommitSeq,
          batchId: commitSuccess.batchId,
          hlcTimestamp: commitSuccess.hlcTimestamp,
          eventIds: commitSuccess.events.map((event) => event.eventId),
          events: commitSuccess.events,
          snapshotGraph: commitSuccess.graph,
        },
      ],
      migrations: state.migrations.map((item) =>
        item.migrationId === migration.migrationId ? { ...item, status: 'swapped' } : item,
      ),
    });
    await registry.notifyCommit({
      graphId: state.graphId,
      commitSeq: cutoverCommitSeq,
      batchId: commitSuccess.batchId,
      hlcTimestamp: commitSuccess.hlcTimestamp,
      events: commitSuccess.events,
    });
    return true;
  });
};

const createBundlesHandlers = (
  registry: GraphRegistryStore,
  resolveMigrationTransform?: (
    transformWasmReference: string,
  ) => Result<ShapeEntityTransform, string>,
): CanopyV0ServiceHandlers['bundles'] => ({
  listBundles: async (request: CanopyV0ListBundlesRequest, options?: CanopyV0HandlerOptions) => {
    const stateResult = getManagedGraphFromRegistry(registry, request.graphId);
    if (!stateResult.ok) return stateResult;
    const consistent = await resolveConsistentGraph(
      stateResult.value,
      request.consistency,
      options?.signal,
    );
    return consistent.ok
      ? ok({
          graphId: request.graphId,
          appliedCommitSeq: consistent.value.commitSeq,
          bundles: extractInstalledBundlesFromGraph(
            consistent.value.graph,
            stateResult.value.bundles,
          ),
        })
      : consistent;
  },
  installBundle: (request) => handleInstallBundle(registry, request),
  getSchema: async (request: CanopyV0GetSchemaRequest, options?: CanopyV0HandlerOptions) => {
    const stateResult = getManagedGraphFromRegistry(registry, request.graphId);
    if (!stateResult.ok) return stateResult;
    const consistent = await resolveConsistentGraph(
      stateResult.value,
      request.consistency,
      options?.signal,
    );
    return consistent.ok
      ? ok({
          graphId: request.graphId,
          appliedCommitSeq: consistent.value.commitSeq,
          propertyTypes: extractPropertyTypesFromGraph(consistent.value.graph),
          shapes: extractShapeRecordsFromGraph(consistent.value.graph),
          migrations: stateResult.value.migrations,
        })
      : consistent;
  },
  registerShapeMigration: async (request: CanopyV0RegisterShapeMigrationRequest) => {
    const lockedResult = await registry.withGraphWriteLock(request.graphId, async () => {
      const stateResult = getManagedGraphFromRegistry(registry, request.graphId);
      if (!stateResult.ok) return stateResult;
      const committed = await commitOperationsToGraphState(
        stateResult.value,
        [
          {
            kind: 'register-shape-migration',
            ...(request.migrationId !== undefined && { migrationId: request.migrationId }),
            fromShapeId: request.fromShapeId,
            toShapeId: request.toShapeId,
            transformWasmRef: request.transformWasmRef,
          },
        ],
        request.provenance,
        { mode: 'unconditional' },
      );
      if (!committed.ok) return committed;
      setManagedGraphInRegistry(registry, committed.value.nextState);
      const latestBatch = committed.value.nextState.commitLog.at(-1);
      if (latestBatch) {
        await registry.notifyCommit({
          graphId: committed.value.nextState.graphId,
          commitSeq: latestBatch.commitSeq,
          batchId: latestBatch.batchId,
          hlcTimestamp: latestBatch.hlcTimestamp,
          events: latestBatch.events,
        });
      }
      const created = committed.value.nextState.migrations.at(-1);
      return created
        ? ok(created)
        : err(createGraphAccessError('INTERNAL_ERROR', 'Shape migration was not recorded'));
    });

    if (resolveMigrationTransform && lockedResult.ok) {
      void executeBackgroundShadowMigration(
        registry,
        request.graphId,
        lockedResult.value,
        request.provenance,
        resolveMigrationTransform,
      );
    }

    return lockedResult;
  },
});

const createStreamsHandlers = (
  registry: GraphRegistryStore,
): CanopyV0ServiceHandlers['streams'] => ({
  subscribeEvents: async (request: CanopyV0StreamSubscribeRequest) => {
    const stateResult = getManagedGraphFromRegistry(registry, request.graphId);
    if (!stateResult.ok) return stateResult;
    const state = stateResult.value;
    const afterSeq = request.afterCommitSeq ?? 0;
    const batches = state.commitLog.filter((entry) => entry.commitSeq > afterSeq);
    const envelopes: readonly CanopyV0StreamEnvelope[] = batches.flatMap((batch) =>
      batch.events.map((event) => ({
        kind: 'event' as const,
        commitSeq: batch.commitSeq,
        eventId: event.eventId,
        eventJson: formatGraphEventJson(event),
      })),
    );
    const capacity = request.bufferCapacity ?? 1000;
    const boundedEnvelopes: readonly CanopyV0StreamEnvelope[] =
      envelopes.length > capacity
        ? [
            {
              kind: 'overflow_disconnect',
              gapCount: envelopes.length,
              reason: `Subscription buffer capacity ${capacity} exceeded`,
            },
          ]
        : envelopes;
    return ok({
      graphId: request.graphId,
      headCommitSeq: state.headCommitSeq,
      envelopes: boundedEnvelopes,
    });
  },
  replayEvents: async (request: CanopyV0StreamReplayRequest) => {
    const stateResult = getManagedGraphFromRegistry(registry, request.graphId);
    if (!stateResult.ok) return stateResult;
    const state = stateResult.value;
    const maxReplay = request.maxReplayCount ?? 1000;
    const afterSeq = request.afterCommitSeq ?? 0;
    const batches = state.commitLog.filter((entry) => entry.commitSeq > afterSeq);
    const allEnvelopes: readonly CanopyV0StreamEnvelope[] = batches.flatMap((batch) =>
      batch.events
        .filter(
          (event) =>
            request.lastSeenEventId === undefined ||
            (event.eventId as string) > request.lastSeenEventId,
        )
        .map((event) => ({
          kind: 'event' as const,
          commitSeq: batch.commitSeq,
          eventId: event.eventId,
          eventJson: formatGraphEventJson(event),
        })),
    );
    const envelopes: readonly CanopyV0StreamEnvelope[] =
      allEnvelopes.length > maxReplay
        ? [
            {
              kind: 'gap',
              gapCount: allEnvelopes.length,
              ...(request.lastSeenEventId !== undefined && {
                lastSeenEventId: request.lastSeenEventId,
              }),
              reason: `Unacknowledged event count (${allEnvelopes.length}) exceeds maxReplayCount (${maxReplay})`,
            },
          ]
        : allEnvelopes;
    return ok({
      graphId: request.graphId,
      headCommitSeq: state.headCommitSeq,
      envelopes,
    });
  },
});

export type CanopyV0ServerHandlerOptions = Readonly<{
  resolveMigrationTransform?: (
    transformWasmReference: string,
  ) => Result<ShapeEntityTransform, string>;
  createEventLogStore?: (graphId: CanopyV0GraphId) => EventLogStore | Promise<EventLogStore>;
  closeEventLogStore?: (graphId: CanopyV0GraphId, store: EventLogStore) => void | Promise<void>;
  onCommit?: (notification: CanopyV0CommitNotification) => void | Promise<void>;
  onGraphCreated?: (
    summary: CanopyV0GraphSummary,
  ) => GraphAccessResponse<void> | Promise<GraphAccessResponse<void>>;
  onGraphDeleted?: (
    graphId: CanopyV0GraphId,
  ) => GraphAccessResponse<void> | Promise<GraphAccessResponse<void>>;
}> &
  Readonly<{
    initialGraphs?: readonly CanopyV0InitialGraph[] | undefined;
  }>;

const toManagedInitialState = (
  initial: CanopyV0InitialGraph,
  now: string,
): ManagedV0GraphState => ({
  graphId: initial.graphId,
  name: initial.name,
  createdAt: initial.createdAt ?? initial.graph.metadata.created ?? now,
  updatedAt: initial.updatedAt ?? initial.graph.metadata.modified ?? now,
  headCommitSeq: initial.headCommitSeq ?? 0,
  graph: initial.graph,
  session: initial.session,
  eventLogStore: initial.eventLogStore,
  entitySeqs: initial.entitySeqs ?? new Map(),
  commitLog: initial.commitLog ?? [],
  drafts: new Map(),
  bundles: [],
  migrations: [],
});

export const createCanopyV0InProcessHandlers = (
  context: GraphAccessContext,
  options?: CanopyV0ServerHandlerOptions,
): CanopyV0ServiceHandlers => {
  const now = createInstant();
  const initialEntries: readonly (readonly [string, ManagedV0GraphState])[] =
    options?.initialGraphs === undefined
      ? (() => {
          const initialGraph = context.session ? context.session.graph() : context.graph;
          return [
            [
              initialGraph.id,
              toManagedInitialState(
                {
                  graphId: initialGraph.id,
                  name: initialGraph.name,
                  graph: initialGraph,
                  session: context.session,
                  eventLogStore: context.eventLogStore,
                },
                now,
              ),
            ],
          ];
        })()
      : options.initialGraphs.map((entry) => [entry.graphId, toManagedInitialState(entry, now)]);
  const registryCell = {
    current: new Map<string, ManagedV0GraphState>(initialEntries) as ReadonlyMap<
      string,
      ManagedV0GraphState
    >,
  };
  const writeQueuesCell = {
    current: new Map<string, Promise<unknown>>() as ReadonlyMap<string, Promise<unknown>>,
  };
  const registry: GraphRegistryStore = {
    readAll: () => registryCell.current,
    writeAll: (next) => {
      registryCell.current = next;
      return next.size;
    },
    withGraphWriteLock: <T>(graphId: string, operation: () => Promise<T>): Promise<T> => {
      const previous = writeQueuesCell.current.get(graphId) ?? Promise.resolve();
      const next = previous.catch(() => undefined).then(operation);
      const settled = next.catch(() => undefined);
      writeQueuesCell.current = new Map(writeQueuesCell.current).set(graphId, settled);
      void settled.then(() => {
        if (writeQueuesCell.current.get(graphId) === settled) {
          writeQueuesCell.current = new Map(
            [...writeQueuesCell.current].filter(([id]) => id !== graphId),
          );
        }
        return undefined;
      });
      return next;
    },
    notifyCommit: async (notification) => {
      if (options?.onCommit) {
        await options.onCommit(notification);
      }
    },
  };

  return {
    graphs: createGraphsHandlers(registry, options),
    transactions: createTransactionsHandlers(registry),
    queries: createQueriesHandlers(registry, context),
    views: createViewsHandlers(registry),
    bundles: createBundlesHandlers(registry, options?.resolveMigrationTransform),
    streams: createStreamsHandlers(registry),
  };
};

const ERROR_CATEGORY_TO_STATUS: Readonly<Record<GraphAccessErrorCategory, number>> = {
  VALIDATION_ERROR: 400,
  UNAUTHORIZED: 401,
  FORBIDDEN: 403,
  NOT_FOUND: 404,
  CONCURRENCY_CONFLICT: 409,
  RESOURCE_EXHAUSTED: 429,
  INTERNAL_ERROR: 500,
};

const splitPathSegments = (rawPath: string): readonly string[] =>
  rawPath
    .split('/')
    .map((segment) => segment.trim())
    .filter((segment) => segment.length > 0);

const parseRouteAndQuery = (
  rawPath: string,
  extraQuery: Readonly<Record<string, string | undefined>> | undefined,
): Readonly<{ pathname: string; queryMap: Readonly<Record<string, string>> }> => {
  const questionIndex = rawPath.indexOf('?');
  const pathname = questionIndex === -1 ? rawPath : rawPath.slice(0, questionIndex);
  const queryString = questionIndex === -1 ? '' : rawPath.slice(questionIndex + 1);
  const parsedPairs = [...new URLSearchParams(queryString)];
  const extraPairs = Object.entries(extraQuery ?? {}).flatMap(([key, value]) =>
    value === undefined ? [] : ([[key, value]] as const),
  );
  return {
    pathname,
    queryMap: Object.fromEntries([...parsedPairs, ...extraPairs]),
  };
};

const matchRouteDescriptor = (
  route: CanopyV0RouteDescriptor,
  method: CanopyV0HttpMethod,
  pathname: string,
): Readonly<Record<string, string>> | undefined => {
  if (route.method !== method) return undefined;
  const routeSegments = splitPathSegments(route.path);
  const pathSegments = splitPathSegments(pathname);
  if (routeSegments.length !== pathSegments.length) return undefined;

  const entries = routeSegments.map((patternSegment, index) => {
    const actualSegment = pathSegments[index];
    if (actualSegment === undefined) return undefined;
    if (patternSegment.startsWith('{') && patternSegment.endsWith('}')) {
      return [patternSegment.slice(1, -1), decodeURIComponent(actualSegment)] as const;
    }
    return patternSegment === actualSegment ? null : undefined;
  });

  if (entries.includes(undefined)) return undefined;
  const parameterPairs = entries.filter(
    (entry): entry is readonly [string, string] => entry !== null && entry !== undefined,
  );
  return Object.fromEntries(parameterPairs);
};

const parseQueryParameters = (
  queryMap: Readonly<Record<string, string>>,
): Readonly<Record<string, unknown>> => {
  const numericFields = new Set(['limit', 'expectedGraphSeq', 'atCommitSeq']);
  const consistencyFields: Readonly<Record<string, unknown>> = {
    ...(queryMap.minCommitSeq !== undefined && { minCommitSeq: Number(queryMap.minCommitSeq) }),
    ...(queryMap.atCommitSeq !== undefined && { atCommitSeq: Number(queryMap.atCommitSeq) }),
    ...(queryMap.atTimestamp !== undefined && { atTimestamp: queryMap.atTimestamp }),
    ...(queryMap.linearizable !== undefined && {
      linearizable: queryMap.linearizable === 'true',
    }),
    ...(queryMap.timeoutMs !== undefined && { timeoutMs: Number(queryMap.timeoutMs) }),
  };

  const baseEntries = Object.entries(queryMap)
    .filter(([key]) => !['minCommitSeq', 'linearizable', 'timeoutMs'].includes(key))
    .map(([key, value]) => [key, numericFields.has(key) ? Number(value) : value] as const);

  return {
    ...Object.fromEntries(baseEntries),
    ...(Object.keys(consistencyFields).length > 0 && { consistency: consistencyFields }),
  };
};

const dispatchRouteOperation = (
  handlers: CanopyV0ServiceHandlers,
  route: CanopyV0RouteDescriptor,
  payload: unknown,
  signal?: AbortSignal,
): Promise<GraphAccessResponse<unknown>> => {
  type SignalAwareHandler = (
    request: never,
    options?: CanopyV0HandlerOptions,
  ) => Promise<GraphAccessResponse<unknown>>;
  const input = payload as never;
  const options: CanopyV0HandlerOptions | undefined = signal === undefined ? undefined : { signal };
  switch (route.id) {
    case 'Graphs.listGraphs': {
      return handlers.graphs.listGraphs(input);
    }
    case 'Graphs.createGraph': {
      return handlers.graphs.createGraph(input);
    }
    case 'Graphs.getGraph': {
      return (handlers.graphs.getGraph as SignalAwareHandler)(input, options);
    }
    case 'Graphs.deleteGraph': {
      return handlers.graphs.deleteGraph(input);
    }
    case 'Transactions.commitTransaction': {
      return handlers.transactions.commitTransaction(input);
    }
    case 'Transactions.createDraft': {
      return handlers.transactions.createDraft(input);
    }
    case 'Transactions.getDraft': {
      return handlers.transactions.getDraft(input);
    }
    case 'Transactions.stageDraftOperations': {
      return handlers.transactions.stageDraftOperations(input);
    }
    case 'Transactions.commitDraft': {
      return handlers.transactions.commitDraft(input);
    }
    case 'Transactions.discardDraft': {
      return handlers.transactions.discardDraft(input);
    }
    case 'Queries.queryNodes': {
      return (handlers.queries.queryNodes as SignalAwareHandler)(input, options);
    }
    case 'Queries.queryEdges': {
      return (handlers.queries.queryEdges as SignalAwareHandler)(input, options);
    }
    case 'Queries.lookupProperties': {
      return (handlers.queries.lookupProperties as SignalAwareHandler)(input, options);
    }
    case 'Queries.traverseGraph': {
      return (handlers.queries.traverseGraph as SignalAwareHandler)(input, options);
    }
    case 'Queries.executeStoredQuery': {
      return (handlers.queries.executeStoredQuery as SignalAwareHandler)(input, options);
    }
    case 'Queries.getHistorySnapshot': {
      return handlers.queries.getHistorySnapshot(input);
    }
    case 'Views.resolveView': {
      return (handlers.views.resolveView as SignalAwareHandler)(input, options);
    }
    case 'Views.getViewDefinition': {
      return (handlers.views.getViewDefinition as SignalAwareHandler)(input, options);
    }
    case 'Views.resolveSetting': {
      return (handlers.views.resolveSetting as SignalAwareHandler)(input, options);
    }
    case 'Bundles.listBundles': {
      return (handlers.bundles.listBundles as SignalAwareHandler)(input, options);
    }
    case 'Bundles.installBundle': {
      return handlers.bundles.installBundle(input);
    }
    case 'Bundles.getSchema': {
      return (handlers.bundles.getSchema as SignalAwareHandler)(input, options);
    }
    case 'Bundles.registerShapeMigration': {
      return handlers.bundles.registerShapeMigration(input);
    }
    case 'Streams.subscribeEvents': {
      return handlers.streams.subscribeEvents(input);
    }
    case 'Streams.replayEvents': {
      return handlers.streams.replayEvents(input);
    }
  }
};

export const createCanopyV0ServerRouter = (
  handlers: CanopyV0ServiceHandlers,
): CanopyV0ServerRouter => ({
  dispatch: async (request: CanopyV0RouteRequest): Promise<CanopyV0RouteResponse> => {
    const { pathname, queryMap } = parseRouteAndQuery(request.path, request.query);
    const matched = CANOPY_V0_ROUTES.map((route) => {
      const pathParameters = matchRouteDescriptor(route, request.method, pathname);
      return pathParameters === undefined ? undefined : { route, pathParameters };
    }).find(
      (
        candidate,
      ): candidate is Readonly<{
        route: CanopyV0RouteDescriptor;
        pathParameters: Readonly<Record<string, string>>;
      }> => candidate !== undefined,
    );

    if (!matched) {
      return {
        status: 404,
        body: err(
          createGraphAccessError('NOT_FOUND', `Route not found: ${request.method} ${pathname}`),
        ),
      };
    }

    const parsedQuery = parseQueryParameters(queryMap);
    const bodyObject = isRecordObject(request.body) ? request.body : {};
    const mergedPayload = {
      ...parsedQuery,
      ...bodyObject,
      ...matched.pathParameters,
    };
    const result = await dispatchRouteOperation(
      handlers,
      matched.route,
      mergedPayload,
      request.signal,
    );
    const status = result.ok ? 200 : ERROR_CATEGORY_TO_STATUS[result.error.category];
    return { status, body: result };
  },
});

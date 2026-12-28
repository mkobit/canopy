import type React from 'react';
import { createContext, useCallback, useContext, useEffect, useRef, useState } from 'react';
import { z } from 'zod';
import type {
  CreateNamespaceInput,
  CreatePropertyTypeInput,
  CreateShapeInput,
  EdgeId,
  Graph,
  GraphId,
  GraphResult,
  NodeId,
  PropertyValue,
  Result,
  ValidationError,
} from '@canopy/graph';
import {
  createEdgeId,
  createNamespace as createNamespaceOp,
  createNodeId,
  createPropertyType as createPropertyTypeOp,
  createShape as createShapeOp,
  err,
  fromAsyncThrowable,
  ok,
  PropertyValueSchema,
  ShapeIdSchema,
} from '@canopy/graph';
import type {
  CanopyV0BatchOperation,
  CanopyV0Client,
  CanopyV0CommitSeq,
  CanopyV0CommitTransactionResponse,
  CanopyV0ReadConsistency,
  CanopyV0WritePrecondition,
} from '@canopy/graph-access';
import { useStorage } from './storage-context';
import {
  buildProjectedGraph,
  buildProvenance,
  encodePropertyMap,
  encodePropertyRecord,
} from './projection-helpers';

const validationErrorToError = (validationError: ValidationError): Error =>
  new Error(
    validationError.path.length > 0
      ? `${validationError.path.join('.')}: ${validationError.message}`
      : validationError.message,
  );

interface GraphContextState {
  readonly graph: Graph | null;
  readonly appliedCommitSeq: CanopyV0CommitSeq;
  readonly entitySeqs: ReadonlyMap<string, CanopyV0CommitSeq>;
  readonly isLoading: boolean;
  readonly error: Error | null;
}

interface GraphContextActions {
  readonly loadGraph: (graphId: GraphId) => Promise<Result<void, Error>>;
  readonly closeGraph: () => Result<void, Error>;
  readonly refreshGraph: (minCommitSeq?: CanopyV0CommitSeq) => Promise<Result<void, Error>>;
  readonly createNode: (
    type: string | undefined,
    properties?: Readonly<Record<string, unknown>>,
  ) => Promise<Result<NodeId, Error>>;
  readonly createEdge: (
    type: string | undefined,
    source: NodeId,
    target: NodeId,
    properties?: Readonly<Record<string, unknown>>,
  ) => Promise<Result<EdgeId, Error>>;
  readonly updateNodeProperties: (
    nodeId: NodeId,
    changes: ReadonlyMap<string, PropertyValue>,
  ) => Promise<Result<void, Error>>;
  readonly deleteNode: (nodeId: NodeId) => Promise<Result<void, Error>>;
  readonly createNamespace: (input: CreateNamespaceInput) => Promise<Result<NodeId, Error>>;
  readonly createNodeType: (
    input: Omit<CreateShapeInput, 'entityKind'>,
  ) => Promise<Result<NodeId, Error>>;
  readonly createEdgeType: (
    input: Omit<CreateShapeInput, 'entityKind'>,
  ) => Promise<Result<NodeId, Error>>;
  readonly createPropertyType: (input: CreatePropertyTypeInput) => Promise<Result<NodeId, Error>>;
  readonly commitBatch: (
    operations: readonly CanopyV0BatchOperation[],
    precondition?: CanopyV0WritePrecondition,
  ) => Promise<Result<CanopyV0CommitTransactionResponse, Error>>;
}

type GraphContextType = GraphContextState & GraphContextActions;

const CreateNodeInputSchema = z.object({
  type: ShapeIdSchema.optional(),
  properties: z.record(z.string(), PropertyValueSchema).optional(),
});

const CreateEdgeInputSchema = z.object({
  type: ShapeIdSchema.optional(),
  properties: z.record(z.string(), PropertyValueSchema).optional(),
});

const GraphContext = createContext<GraphContextType>({
  graph: null,
  appliedCommitSeq: 0,
  entitySeqs: new Map(),
  isLoading: false,
  error: null,
  loadGraph: async () => ok(undefined),
  closeGraph: () => ok(undefined),
  refreshGraph: async () => ok(undefined),
  createNode: async () => err(new Error('Not initialized')),
  createEdge: async () => err(new Error('Not initialized')),
  updateNodeProperties: async () => err(new Error('Not initialized')),
  deleteNode: async () => err(new Error('Not initialized')),
  createNamespace: async () => err(new Error('Not initialized')),
  createNodeType: async () => err(new Error('Not initialized')),
  createEdgeType: async () => err(new Error('Not initialized')),
  createPropertyType: async () => err(new Error('Not initialized')),
  commitBatch: async () => err(new Error('Not initialized')),
});

const fetchProjectionSnapshot = async (
  client: CanopyV0Client,
  graphId: GraphId,
  minCommitSeq: CanopyV0CommitSeq | undefined,
  signal?: AbortSignal,
) => {
  const consistency: CanopyV0ReadConsistency | undefined =
    minCommitSeq === undefined ? undefined : { minCommitSeq };
  const requestOptions = signal ? { signal } : undefined;

  const getResult = await client.graphs.getGraph({ graphId, consistency }, requestOptions);
  if (!getResult.ok) return err(new Error(getResult.error.message));

  const readConsistency: CanopyV0ReadConsistency = {
    minCommitSeq: minCommitSeq ?? getResult.value.headCommitSeq,
  };

  const [nodesResult, edgesResult, schemaResult] = await Promise.all([
    client.queries.queryNodes({ graphId, consistency: readConsistency }, requestOptions),
    client.queries.queryEdges({ graphId, consistency: readConsistency }, requestOptions),
    client.bundles.getSchema({ graphId, consistency: readConsistency }, requestOptions),
  ]);

  if (!nodesResult.ok) return err(new Error(nodesResult.error.message));
  if (!edgesResult.ok) return err(new Error(edgesResult.error.message));
  if (!schemaResult.ok) return err(new Error(schemaResult.error.message));

  return ok({
    summary: getResult.value,
    nodes: nodesResult.value.nodes,
    edges: edgesResult.value.edges,
    appliedCommitSeq: nodesResult.value.appliedCommitSeq,
  });
};

const DEFAULT_PRECONDITION: CanopyV0WritePrecondition = { mode: 'unconditional' };

const useCreateEntityActions = (
  graph: Graph | null,
  commitBatch: GraphContextActions['commitBatch'],
) => {
  const createNode = useCallback(
    async (
      type: string | undefined,
      properties: Readonly<Record<string, unknown>> = {},
    ): Promise<Result<NodeId, Error>> => {
      if (!graph) return err(new Error('No graph loaded'));
      const parsedResult = await fromAsyncThrowable(async () => {
        const normalizedType = type === '' ? undefined : type;
        const input = CreateNodeInputSchema.parse({ type: normalizedType, properties });
        const nodeId = createNodeId();
        const encodedProperties = input.properties ? encodePropertyRecord(input.properties) : [];
        return { nodeId, shapeId: input.type, encodedProperties };
      });
      if (!parsedResult.ok) return err(parsedResult.error);
      const { nodeId, shapeId, encodedProperties } = parsedResult.value;
      const batchResult = await commitBatch([
        {
          kind: 'create-node',
          entityId: nodeId,
          ...(shapeId !== undefined && { shapeId }),
          properties: encodedProperties,
        },
      ]);
      return batchResult.ok ? ok(nodeId) : err(batchResult.error);
    },
    [commitBatch, graph],
  );

  const createEdge = useCallback(
    async (
      type: string | undefined,
      source: NodeId,
      target: NodeId,
      properties: Readonly<Record<string, unknown>> = {},
    ): Promise<Result<EdgeId, Error>> => {
      if (!graph) return err(new Error('No graph loaded'));
      const parsedResult = await fromAsyncThrowable(async () => {
        const normalizedType = type === '' ? undefined : type;
        const input = CreateEdgeInputSchema.parse({ type: normalizedType, properties });
        const edgeId = createEdgeId();
        const encodedProperties = input.properties ? encodePropertyRecord(input.properties) : [];
        return { edgeId, shapeId: input.type, encodedProperties };
      });
      if (!parsedResult.ok) return err(parsedResult.error);
      const { edgeId, shapeId, encodedProperties } = parsedResult.value;
      const batchResult = await commitBatch([
        {
          kind: 'create-edge',
          entityId: edgeId,
          ...(shapeId !== undefined && { shapeId }),
          sourceNodeId: source,
          targetNodeId: target,
          properties: encodedProperties,
        },
      ]);
      return batchResult.ok ? ok(edgeId) : err(batchResult.error);
    },
    [commitBatch, graph],
  );

  return { createNode, createEdge };
};

const useUpdateEntityActions = (
  graph: Graph | null,
  entitySeqs: ReadonlyMap<string, CanopyV0CommitSeq>,
  commitBatch: GraphContextActions['commitBatch'],
) => {
  const entityPrecondition = useCallback(
    (entityId: string): CanopyV0WritePrecondition => {
      const expectedSeq = entitySeqs.get(entityId);
      return expectedSeq === undefined
        ? DEFAULT_PRECONDITION
        : { mode: 'entity-cas', expectedEntitySeq: [{ entityId, expectedSeq }] };
    },
    [entitySeqs],
  );

  const updateNodeProperties = useCallback(
    async (
      nodeId: NodeId,
      changes: ReadonlyMap<string, PropertyValue>,
    ): Promise<Result<void, Error>> => {
      if (!graph) return err(new Error('No graph loaded'));
      const batchResult = await commitBatch(
        [
          {
            kind: 'update-node-properties',
            entityId: nodeId,
            properties: encodePropertyMap(changes),
          },
        ],
        entityPrecondition(nodeId),
      );
      return batchResult.ok ? ok(undefined) : err(batchResult.error);
    },
    [commitBatch, entityPrecondition, graph],
  );

  const deleteNode = useCallback(
    async (nodeId: NodeId): Promise<Result<void, Error>> => {
      if (!graph) return err(new Error('No graph loaded'));
      const batchResult = await commitBatch(
        [{ kind: 'delete-node', entityId: nodeId }],
        entityPrecondition(nodeId),
      );
      return batchResult.ok ? ok(undefined) : err(batchResult.error);
    },
    [commitBatch, entityPrecondition, graph],
  );

  return { updateNodeProperties, deleteNode };
};

const useGraphEntityMutations = (
  graph: Graph | null,
  entitySeqs: ReadonlyMap<string, CanopyV0CommitSeq>,
  commitBatch: GraphContextActions['commitBatch'],
) => {
  const { createNode, createEdge } = useCreateEntityActions(graph, commitBatch);
  const { updateNodeProperties, deleteNode } = useUpdateEntityActions(
    graph,
    entitySeqs,
    commitBatch,
  );
  return { createNode, createEdge, updateNodeProperties, deleteNode };
};

const useGraphSchemaMutations = (
  graph: Graph | null,
  deviceId: ReturnType<typeof useStorage>['deviceId'],
  commitBatch: GraphContextActions['commitBatch'],
) => {
  const commitCreatedNodeOp = useCallback(
    async (
      opResult: Result<GraphResult<Graph>, ValidationError>,
    ): Promise<Result<NodeId, Error>> => {
      if (!opResult.ok) return err(validationErrorToError(opResult.error));
      const created = opResult.value.events.find((event) => event.type === 'NodeCreated');
      if (!created) return err(new Error('Expected op to produce a NodeCreated event'));

      const batchResult = await commitBatch([
        {
          kind: 'create-node',
          entityId: created.id,
          ...(created.shapeId !== undefined && { shapeId: created.shapeId }),
          properties: encodePropertyMap(created.properties),
        },
      ]);
      return batchResult.ok ? ok(created.id) : err(batchResult.error);
    },
    [commitBatch],
  );

  const createNamespace = useCallback(
    (input: CreateNamespaceInput): Promise<Result<NodeId, Error>> =>
      graph
        ? commitCreatedNodeOp(createNamespaceOp(graph, input, { deviceId }))
        : Promise.resolve(err(new Error('No graph loaded'))),
    [commitCreatedNodeOp, deviceId, graph],
  );

  const createNodeType = useCallback(
    (input: Omit<CreateShapeInput, 'entityKind'>): Promise<Result<NodeId, Error>> =>
      graph
        ? commitCreatedNodeOp(createShapeOp(graph, { ...input, entityKind: 'node' }, { deviceId }))
        : Promise.resolve(err(new Error('No graph loaded'))),
    [commitCreatedNodeOp, deviceId, graph],
  );

  const createEdgeType = useCallback(
    (input: Omit<CreateShapeInput, 'entityKind'>): Promise<Result<NodeId, Error>> =>
      graph
        ? commitCreatedNodeOp(createShapeOp(graph, { ...input, entityKind: 'edge' }, { deviceId }))
        : Promise.resolve(err(new Error('No graph loaded'))),
    [commitCreatedNodeOp, deviceId, graph],
  );

  const createPropertyType = useCallback(
    (input: CreatePropertyTypeInput): Promise<Result<NodeId, Error>> =>
      graph
        ? commitCreatedNodeOp(createPropertyTypeOp(graph, input, { deviceId }))
        : Promise.resolve(err(new Error('No graph loaded'))),
    [commitCreatedNodeOp, deviceId, graph],
  );

  return { createNamespace, createNodeType, createEdgeType, createPropertyType };
};

const ensureGraphExistsOnServer = async (
  client: CanopyV0Client,
  graphId: GraphId,
  principalId: ReturnType<typeof useStorage>['principalId'],
  deviceId: ReturnType<typeof useStorage>['deviceId'],
  signal: AbortSignal,
): Promise<void> => {
  const getResult = await client.graphs.getGraph({ graphId }, { signal });
  if (getResult.ok) return;
  if (getResult.error.category !== 'NOT_FOUND') {
    throw new Error(getResult.error.message);
  }
  const createResult = await client.graphs.createGraph(
    { graphId, name: graphId, provenance: buildProvenance(principalId, deviceId) },
    { signal },
  );
  if (!createResult.ok) throw new Error(createResult.error.message);
};

const useProjectionState = (deviceId: ReturnType<typeof useStorage>['deviceId']) => {
  const [graph, setGraph] = useState<Graph | null>(null);
  const [appliedCommitSeq, setAppliedCommitSeq] = useState<CanopyV0CommitSeq>(0);
  const [entitySeqs, setEntitySeqs] = useState<ReadonlyMap<string, CanopyV0CommitSeq>>(new Map());

  const applySnapshot = useCallback(
    async (
      targetClient: CanopyV0Client,
      graphId: GraphId,
      minCommitSeq: CanopyV0CommitSeq | undefined,
      signal?: AbortSignal,
    ): Promise<Result<void, Error>> => {
      const snapshotResult = await fetchProjectionSnapshot(
        targetClient,
        graphId,
        minCommitSeq,
        signal,
      );
      if (!snapshotResult.ok) return snapshotResult;

      const projected = buildProjectedGraph(
        snapshotResult.value.summary,
        snapshotResult.value.nodes,
        snapshotResult.value.edges,
        deviceId,
      );
      setGraph(projected.graph);
      setAppliedCommitSeq(snapshotResult.value.appliedCommitSeq);
      setEntitySeqs(projected.entitySeqs);
      return ok(undefined);
    },
    [deviceId],
  );

  const resetProjection = useCallback(() => {
    setGraph(null);
    setAppliedCommitSeq(0);
    setEntitySeqs(new Map());
  }, []);

  return { graph, appliedCommitSeq, entitySeqs, applySnapshot, resetProjection };
};

const useGraphLifecycle = (
  client: CanopyV0Client | null,
  deviceId: ReturnType<typeof useStorage>['deviceId'],
  principalId: ReturnType<typeof useStorage>['principalId'],
) => {
  const activeGraphIdReference = useRef<GraphId | null>(null);
  const abortControllerReference = useRef<AbortController | null>(null);
  const { graph, appliedCommitSeq, entitySeqs, applySnapshot, resetProjection } =
    useProjectionState(deviceId);
  const [isLoading, setIsLoading] = useState(false);
  const [error, setError] = useState<Error | null>(null);

  const loadGraph = useCallback(
    async (graphId: GraphId): Promise<Result<void, Error>> => {
      if (!client) return err(new Error('Client not available'));
      abortControllerReference.current?.abort();
      const controller = new AbortController();
      abortControllerReference.current = controller;
      setIsLoading(true);
      setError(null);

      const result = await fromAsyncThrowable(async () => {
        await ensureGraphExistsOnServer(client, graphId, principalId, deviceId, controller.signal);
        const applyResult = await applySnapshot(client, graphId, undefined, controller.signal);
        if (!applyResult.ok) throw applyResult.error;
        activeGraphIdReference.current = graphId;
        void client.streams.subscribeEvents(
          { graphId, afterCommitSeq: 0 },
          { signal: controller.signal },
        );
        return undefined;
      });

      if (!result.ok) {
        console.error('Failed to load graph:', result.error);
        setError(result.error);
      }
      setIsLoading(false);
      return result;
    },
    [applySnapshot, client, deviceId, principalId],
  );

  const closeGraph = useCallback((): Result<void, Error> => {
    abortControllerReference.current?.abort();
    abortControllerReference.current = null;
    activeGraphIdReference.current = null;
    resetProjection();
    return ok(undefined);
  }, [resetProjection]);

  useEffect(
    () => () => {
      abortControllerReference.current?.abort();
    },
    [],
  );

  return {
    activeGraphIdReference,
    graph,
    appliedCommitSeq,
    entitySeqs,
    isLoading,
    error,
    applySnapshot,
    loadGraph,
    closeGraph,
  };
};

export const GraphProvider: React.FC<Readonly<{ children: React.ReactNode }>> = ({ children }) => {
  const { client, deviceId, principalId } = useStorage();
  const {
    activeGraphIdReference,
    graph,
    appliedCommitSeq,
    entitySeqs,
    isLoading,
    error,
    applySnapshot,
    loadGraph,
    closeGraph,
  } = useGraphLifecycle(client, deviceId, principalId);

  const refreshGraph = useCallback(
    async (minCommitSeq?: CanopyV0CommitSeq): Promise<Result<void, Error>> => {
      return client && activeGraphIdReference.current
        ? applySnapshot(client, activeGraphIdReference.current, minCommitSeq)
        : err(new Error('No graph loaded'));
    },
    [activeGraphIdReference, applySnapshot, client],
  );

  const commitBatch = useCallback(
    async (
      operations: readonly CanopyV0BatchOperation[],
      precondition = DEFAULT_PRECONDITION,
    ): Promise<Result<CanopyV0CommitTransactionResponse, Error>> => {
      if (!client || !activeGraphIdReference.current) {
        return err(new Error('No graph loaded'));
      }

      const graphId = activeGraphIdReference.current;
      const commitResult = await client.transactions.commitTransaction({
        graphId,
        provenance: buildProvenance(principalId, deviceId),
        precondition,
        operations,
      });

      if (!commitResult.ok) {
        return err(new Error(commitResult.error.message));
      }

      const refreshResult = await applySnapshot(client, graphId, commitResult.value.commitSeq);
      return refreshResult.ok ? ok(commitResult.value) : err(refreshResult.error);
    },
    [activeGraphIdReference, applySnapshot, client, deviceId, principalId],
  );

  const { createNode, createEdge, updateNodeProperties, deleteNode } = useGraphEntityMutations(
    graph,
    entitySeqs,
    commitBatch,
  );
  const { createNamespace, createNodeType, createEdgeType, createPropertyType } =
    useGraphSchemaMutations(graph, deviceId, commitBatch);

  return (
    <GraphContext.Provider
      value={{
        graph,
        appliedCommitSeq,
        entitySeqs,
        isLoading,
        error,
        loadGraph,
        closeGraph,
        refreshGraph,
        createNode,
        createEdge,
        updateNodeProperties,
        deleteNode,
        createNamespace,
        createNodeType,
        createEdgeType,
        createPropertyType,
        commitBatch,
      }}
    >
      {children}
    </GraphContext.Provider>
  );
};

export const useGraph = () => useContext(GraphContext);

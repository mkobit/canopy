import type {
  DeviceId,
  EventLogStore,
  Graph,
  GraphEvent,
  GraphId,
  GraphSession,
  PropertyValue,
  Result,
} from '@canopy/graph';
import {
  asActorId,
  asBatchId,
  asCommitSeq,
  asGraphId,
  asNodeId,
  asPrincipalId,
  bootstrap,
  createEventId,
  createGraph,
  createGraphSession,
  createHlcClock,
  createInstant,
  err,
  fromThrowable,
  ok,
} from '@canopy/graph';
import type { CanopyV0GraphSummary } from '@canopy/graph-access';

export const SYSGRAPH_ID: GraphId = asGraphId('system:sysgraph');

export interface CatalogedGraphEntry {
  readonly graphId: GraphId;
  readonly name: string;
  readonly createdAt: string;
}

export interface PolicyRule {
  readonly ruleId: string;
  readonly effect: 'permit' | 'forbid';
  readonly principal: string;
  readonly action: string;
  readonly resource: string;
  readonly condition?: Readonly<Record<string, unknown>> | undefined;
}

export type SysGraphManager = Readonly<{
  graphId: GraphId;
  session: GraphSession;
  eventLogStore: EventLogStore;
}> &
  Readonly<{
    listCatalogedGraphs: () => readonly CatalogedGraphEntry[];
    recordGraphCreated: (summary: CanopyV0GraphSummary) => Promise<Result<void, Error>>;
    recordGraphDeleted: (graphId: string) => Promise<Result<void, Error>>;
    listPolicyRules: () => readonly PolicyRule[];
    addPolicyRule: (rule: PolicyRule) => Promise<Result<void, Error>>;
  }>;

const CATALOG_NODE_PREFIX = 'sysgraph:catalog:';
const POLICY_NODE_PREFIX = 'sysgraph:policy:';

const createBootstrapEventsFromGraph = (
  bootstrappedGraph: Graph,
  deviceId: DeviceId,
): readonly GraphEvent[] => {
  const timestamp = createInstant();
  const actorId = asActorId('actor:system');
  const hlcTimestamp = createHlcClock(actorId).tick();
  const batchId = asBatchId('batch:sysgraph:bootstrap');
  const commitSeq = asCommitSeq(1);
  const provenance = {
    principalId: asPrincipalId('principal:system'),
    actorId,
    actorKind: 'workflow' as const,
    deviceId,
  };

  const nodeEvents: readonly GraphEvent[] = [...bootstrappedGraph.nodes.values()].map((node) => ({
    type: 'NodeCreated',
    eventId: createEventId(),
    timestamp,
    hlcTimestamp,
    commitSeq,
    batchId,
    ...provenance,
    id: node.id,
    ...(node.shape !== undefined && { shape: node.shape }),
    properties: node.properties,
  }));

  const edgeEvents: readonly GraphEvent[] = [...bootstrappedGraph.edges.values()].map((edge) => ({
    type: 'EdgeCreated',
    eventId: createEventId(),
    timestamp,
    hlcTimestamp,
    commitSeq,
    batchId,
    ...provenance,
    id: edge.id,
    ...(edge.shape !== undefined && { shape: edge.shape }),
    source: edge.source,
    target: edge.target,
    properties: edge.properties,
  }));

  return [...nodeEvents, ...edgeEvents];
};

const getStringProperty = (
  properties: ReadonlyMap<string, PropertyValue>,
  key: string,
): string | undefined => {
  const value = properties.get(key);
  return typeof value === 'string' ? value : undefined;
};

const parseConditionJson = (
  raw: string | undefined,
): Readonly<Record<string, unknown>> | undefined => {
  if (raw === undefined) return undefined;
  const parsedResult = fromThrowable(() => JSON.parse(raw) as unknown);
  if (!parsedResult.ok) return undefined;
  const parsed = parsedResult.value;
  return typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)
    ? (parsed as Readonly<Record<string, unknown>>)
    : undefined;
};

const createSysGraphCatalogOps = (
  session: GraphSession,
  deviceId: DeviceId,
  systemProvenance: Readonly<{
    principalId: ReturnType<typeof asPrincipalId>;
    actorId: ReturnType<typeof asActorId>;
    actorKind: 'workflow';
    deviceId: DeviceId;
  }>,
) => ({
  listCatalogedGraphs: (): readonly CatalogedGraphEntry[] =>
    [...session.graph().nodes.values()]
      .filter((node) => getStringProperty(node.properties, 'kind') === 'graph-catalog')
      .map((node) => {
        const graphId = getStringProperty(node.properties, 'graphId');
        const name = getStringProperty(node.properties, 'name');
        const createdAt = getStringProperty(node.properties, 'createdAt');
        return graphId === undefined || name === undefined || createdAt === undefined
          ? undefined
          : { graphId: asGraphId(graphId), name, createdAt };
      })
      .filter((entry): entry is CatalogedGraphEntry => entry !== undefined),

  recordGraphCreated: async (summary: CanopyV0GraphSummary): Promise<Result<void, Error>> => {
    const result = await session.commit(
      [
        {
          type: 'NodeCreated',
          eventId: createEventId(),
          timestamp: createInstant(),
          deviceId,
          id: asNodeId(`${CATALOG_NODE_PREFIX}${summary.graphId}`),
          properties: new Map<string, PropertyValue>([
            ['kind', 'graph-catalog'],
            ['graphId', summary.graphId],
            ['name', summary.name],
            ['createdAt', summary.createdAt],
          ]),
        },
      ],
      { provenance: systemProvenance, precondition: { mode: 'unconditional' } },
    );
    return result.ok ? ok(undefined) : err(new Error(result.error.message));
  },

  recordGraphDeleted: async (graphId: string): Promise<Result<void, Error>> => {
    const nodeId = asNodeId(`${CATALOG_NODE_PREFIX}${graphId}`);
    if (!session.graph().nodes.has(nodeId)) {
      return ok(undefined);
    }
    const result = await session.commit(
      [
        {
          type: 'NodeDeleted',
          eventId: createEventId(),
          timestamp: createInstant(),
          deviceId,
          id: nodeId,
        },
      ],
      { provenance: systemProvenance, precondition: { mode: 'unconditional' } },
    );
    return result.ok ? ok(undefined) : err(new Error(result.error.message));
  },
});

const createSysGraphPolicyOps = (
  session: GraphSession,
  deviceId: DeviceId,
  systemProvenance: Readonly<{
    principalId: ReturnType<typeof asPrincipalId>;
    actorId: ReturnType<typeof asActorId>;
    actorKind: 'workflow';
    deviceId: DeviceId;
  }>,
) => ({
  listPolicyRules: (): readonly PolicyRule[] =>
    [...session.graph().nodes.values()]
      .filter((node) => getStringProperty(node.properties, 'kind') === 'policy-rule')
      .map((node): PolicyRule | undefined => {
        const ruleId = getStringProperty(node.properties, 'ruleId');
        const effect = getStringProperty(node.properties, 'effect');
        const principal = getStringProperty(node.properties, 'principal');
        const action = getStringProperty(node.properties, 'action');
        const resource = getStringProperty(node.properties, 'resource');
        if (
          ruleId === undefined ||
          principal === undefined ||
          action === undefined ||
          resource === undefined ||
          (effect !== 'permit' && effect !== 'forbid')
        ) {
          return undefined;
        }
        const condition = parseConditionJson(getStringProperty(node.properties, 'conditionJson'));
        return {
          ruleId,
          effect,
          principal,
          action,
          resource,
          ...(condition !== undefined && { condition }),
        };
      })
      .filter((rule): rule is PolicyRule => rule !== undefined),

  addPolicyRule: async (rule: PolicyRule): Promise<Result<void, Error>> => {
    const nodeId = asNodeId(`${POLICY_NODE_PREFIX}${rule.ruleId}`);
    if (session.graph().nodes.has(nodeId)) {
      return ok(undefined);
    }
    const properties = new Map<string, PropertyValue>([
      ['kind', 'policy-rule'],
      ['ruleId', rule.ruleId],
      ['effect', rule.effect],
      ['principal', rule.principal],
      ['action', rule.action],
      ['resource', rule.resource],
      ...(rule.condition === undefined
        ? []
        : ([['conditionJson', JSON.stringify(rule.condition)]] as const)),
    ]);
    const result = await session.commit(
      [
        {
          type: 'NodeCreated',
          eventId: createEventId(),
          timestamp: createInstant(),
          deviceId,
          id: nodeId,
          properties,
        },
      ],
      { provenance: systemProvenance, precondition: { mode: 'unconditional' } },
    );
    return result.ok ? ok(undefined) : err(new Error(result.error.message));
  },
});

const createSysGraphOperations = (session: GraphSession, deviceId: DeviceId) => {
  const systemProvenance = {
    principalId: asPrincipalId('principal:system'),
    actorId: asActorId('actor:system'),
    actorKind: 'workflow' as const,
    deviceId,
  };
  return {
    ...createSysGraphCatalogOps(session, deviceId, systemProvenance),
    ...createSysGraphPolicyOps(session, deviceId, systemProvenance),
  };
};

export const initializeSysGraph = async (
  eventLogStore: EventLogStore,
  deviceId: DeviceId,
  initialPolicies: readonly PolicyRule[] = [],
): Promise<Result<SysGraphManager, Error>> => {
  const existingEventsResult = await eventLogStore.getEvents(SYSGRAPH_ID);
  if (!existingEventsResult.ok) return existingEventsResult;

  if (existingEventsResult.value.length === 0) {
    const emptyResult = createGraph(SYSGRAPH_ID, 'SysGraph');
    if (!emptyResult.ok) return emptyResult;
    const bootstrappedResult = bootstrap(emptyResult.value);
    if (!bootstrappedResult.ok) return bootstrappedResult;
    const bootstrapEvents = createBootstrapEventsFromGraph(bootstrappedResult.value, deviceId);
    const appendResult = await eventLogStore.appendEvents(SYSGRAPH_ID, bootstrapEvents);
    if (!appendResult.ok) return appendResult;
  }

  const session = createGraphSession(eventLogStore, SYSGRAPH_ID, deviceId);
  const loadResult = await session.load();
  if (!loadResult.ok) return err(new Error(loadResult.error.message));

  const operations = createSysGraphOperations(session, deviceId);
  const seedResults = await Promise.all(
    initialPolicies.map((rule) => operations.addPolicyRule(rule)),
  );
  const failedSeed = seedResults.find((seedResult) => !seedResult.ok);
  if (failedSeed && !failedSeed.ok) {
    return failedSeed;
  }

  return ok({
    graphId: SYSGRAPH_ID,
    session,
    eventLogStore,
    ...operations,
  });
};

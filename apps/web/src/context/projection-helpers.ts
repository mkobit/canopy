import type { DeviceId, Edge, Graph, Node, PrincipalId, PropertyValue } from '@canopy/graph';
import {
  asActorId,
  asEdgeId,
  asGraphId,
  asInstant,
  asNodeId,
  asRevision,
  asShapeId,
  createHlcClock,
  fromThrowable,
  PropertyValueSchema,
} from '@canopy/graph';
import type {
  CanopyV0ActorProvenance,
  CanopyV0CommitSeq,
  CanopyV0EdgeRecord,
  CanopyV0GraphSummary,
  CanopyV0NodeRecord,
  CanopyV0PropertyEntry,
} from '@canopy/graph-access';

export const buildProvenance = (
  principalId: PrincipalId,
  deviceId: DeviceId,
): CanopyV0ActorProvenance => ({
  principalId,
  actorId: deviceId,
  actorKind: 'user',
  deviceId,
  hlcTimestamp: createHlcClock(asActorId(deviceId)).tick(),
});

export const decodePropertyEntries = (
  entries: readonly CanopyV0PropertyEntry[],
): ReadonlyMap<string, PropertyValue> => {
  const pairs: readonly (readonly [string, PropertyValue])[] = entries.flatMap((entry) => {
    const parsedJson = fromThrowable<unknown>(() => JSON.parse(entry.valueJson));
    if (!parsedJson.ok) return [];
    const validated = PropertyValueSchema.safeParse(parsedJson.value);
    return validated.success ? [[entry.key, validated.data] as const] : [];
  });
  return new Map(pairs);
};

export const encodePropertyMap = (
  properties: ReadonlyMap<string, PropertyValue>,
): readonly CanopyV0PropertyEntry[] =>
  [...properties].map(([key, value]) => ({
    key,
    valueJson: JSON.stringify(value),
  }));

export const encodePropertyRecord = (
  properties: Readonly<Record<string, PropertyValue>>,
): readonly CanopyV0PropertyEntry[] =>
  Object.entries(properties).map(([key, value]) => ({
    key,
    valueJson: JSON.stringify(value),
  }));

export const nodeRecordToNode = (record: CanopyV0NodeRecord, deviceId: DeviceId): Node => ({
  id: asNodeId(record.nodeId),
  ...(record.shapeId !== undefined && { shape: asShapeId(record.shapeId) }),
  properties: decodePropertyEntries(record.properties),
  metadata: {
    created: asInstant(record.createdAt),
    modified: asInstant(record.updatedAt),
    modifiedBy: deviceId,
  },
});

export const edgeRecordToEdge = (
  record: CanopyV0EdgeRecord,
  summary: CanopyV0GraphSummary,
  deviceId: DeviceId,
): Edge => ({
  id: asEdgeId(record.edgeId),
  ...(record.shapeId !== undefined && { shape: asShapeId(record.shapeId) }),
  source: asNodeId(record.sourceNodeId),
  target: asNodeId(record.targetNodeId),
  properties: decodePropertyEntries(record.properties),
  metadata: {
    created: asInstant(summary.createdAt),
    modified: asInstant(summary.updatedAt),
    modifiedBy: deviceId,
  },
});

export const buildProjectedGraph = (
  summary: CanopyV0GraphSummary,
  nodeRecords: readonly CanopyV0NodeRecord[],
  edgeRecords: readonly CanopyV0EdgeRecord[],
  deviceId: DeviceId,
): Readonly<{
  graph: Graph;
  entitySeqs: ReadonlyMap<string, CanopyV0CommitSeq>;
}> => {
  const nodes = new Map(
    nodeRecords.map((record) => [asNodeId(record.nodeId), nodeRecordToNode(record, deviceId)]),
  );
  const edges = new Map(
    edgeRecords.map((record) => [
      asEdgeId(record.edgeId),
      edgeRecordToEdge(record, summary, deviceId),
    ]),
  );
  const entitySeqs = new Map<string, CanopyV0CommitSeq>([
    ...nodeRecords.map((record) => [record.nodeId, record.entitySeq] as const),
    ...edgeRecords.map((record) => [record.edgeId, record.entitySeq] as const),
  ]);

  return {
    graph: {
      id: asGraphId(summary.graphId),
      name: summary.name,
      metadata: {
        created: asInstant(summary.createdAt),
        modified: asInstant(summary.updatedAt),
        modifiedBy: deviceId,
      },
      revision: asRevision(summary.revision),
      nodes,
      edges,
    },
    entitySeqs,
  };
};

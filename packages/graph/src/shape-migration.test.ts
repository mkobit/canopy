import { describe, expect, it } from 'bun:test';
import {
  GraphEventSchema,
  SYSTEM_IDS,
  asDeviceId,
  asNodeId,
  asPropertyTypeId,
  asShapeId,
  createEdgeId,
  createEventId,
  createGraph,
  createGraphId,
  createGraphSession,
  createInstant,
  createMergeState,
  createNodeId,
  getGraphIndexes,
  getGraphSnapshotAt,
  mergeEvents,
  ok,
  projectGraph,
  projectGreenShadow,
  runShadowShapeMigration,
  type EventLogQueryOptions,
  type EventLogStore,
  type GraphEvent,
  type Node,
  type NodeCreated,
  type PropertyValue,
  type ShapeMigrationRegistered,
  type ShapeMigrationSwapped,
} from './index';

function createTestEventLog(): EventLogStore {
  const events: GraphEvent[] = [];
  return {
    appendEvents: (_graphId, newEvents) => {
      const seen = new Set(events.map((event) => event.eventId));
      for (const event of newEvents) {
        if (seen.has(event.eventId)) continue;
        events.push(event);
        seen.add(event.eventId);
      }
      events.sort((a, b) => a.eventId.localeCompare(b.eventId));
      return Promise.resolve(ok(undefined));
    },
    getEvents: (_graphId, options?: EventLogQueryOptions) => {
      let result = [...events];
      const after = options?.after;
      if (after !== undefined) {
        result = result.filter((event) => event.eventId > after);
      }
      const before = options?.before;
      if (before !== undefined) {
        result = result.filter((event) => event.eventId < before);
      }
      if (options?.reverse) {
        result.reverse();
      }
      if (options?.limit !== undefined) {
        result = result.slice(0, options.limit);
      }
      return Promise.resolve(ok(result));
    },
  };
}

const deviceId = asDeviceId('00000000-0000-4000-8000-0000000000aa');
const v1NodeShapeId = asShapeId('shape:task@1');
const v2NodeShapeId = asShapeId('shape:task@2');
const v1EdgeShapeId = asShapeId('shape:depends@1');
const v2EdgeShapeId = asShapeId('shape:depends@2');

function makeShapeNodeEvent(
  shapeId: ReturnType<typeof asShapeId>,
  requiredProperty: string,
): NodeCreated {
  const propertyTypeId = asPropertyTypeId(`prop:${shapeId}:${requiredProperty}`);
  return {
    type: 'NodeCreated',
    eventId: createEventId(),
    id: asNodeId(shapeId),
    shapeId: SYSTEM_IDS.SHAPE,
    properties: new Map<string, PropertyValue>([
      ['name', shapeId],
      ['namespace', 'user'],
      ['entityKind', 'node'],
      ['closed', false],
      [
        'properties',
        JSON.stringify([
          {
            kind: 'inline',
            definition: {
              id: propertyTypeId,
              name: requiredProperty,
              valueKind: 'text',
              required: true,
              cardinality: 'one',
            },
          },
        ]),
      ],
    ]),
    timestamp: createInstant(),
    deviceId,
  };
}

function makeEdgeShapeNodeEvent(
  shapeId: ReturnType<typeof asShapeId>,
  requiredProperty: string,
): NodeCreated {
  const propertyTypeId = asPropertyTypeId(`prop:${shapeId}:${requiredProperty}`);
  return {
    type: 'NodeCreated',
    eventId: createEventId(),
    id: asNodeId(shapeId),
    shapeId: SYSTEM_IDS.SHAPE,
    properties: new Map<string, PropertyValue>([
      ['name', shapeId],
      ['namespace', 'user'],
      ['entityKind', 'edge'],
      ['closed', false],
      [
        'properties',
        JSON.stringify([
          {
            kind: 'inline',
            definition: {
              id: propertyTypeId,
              name: requiredProperty,
              valueKind: 'text',
              required: true,
              cardinality: 'one',
            },
          },
        ]),
      ],
    ]),
    timestamp: createInstant(),
    deviceId,
  };
}

describe('Shape migration Blue-Green shadow projection', () => {
  it('validates ShapeMigrationRegistered and ShapeMigrationSwapped via GraphEventSchema', () => {
    const reg: ShapeMigrationRegistered = {
      type: 'ShapeMigrationRegistered',
      eventId: createEventId(),
      migrationId: 'mig-1',
      fromShapeId: v1NodeShapeId,
      toShapeId: v2NodeShapeId,
      transformWasmRef: 'wasm:task-v1-to-v2',
      timestamp: createInstant(),
      deviceId,
    };
    const swapped: ShapeMigrationSwapped = {
      type: 'ShapeMigrationSwapped',
      eventId: createEventId(),
      migrationId: 'mig-1',
      fromShapeId: v1NodeShapeId,
      toShapeId: v2NodeShapeId,
      transformWasmRef: 'wasm:task-v1-to-v2',
      cutoverSeq: 3 as ShapeMigrationSwapped['cutoverSeq'],
      migratedNodes: [
        {
          id: createNodeId(),
          properties: new Map([['summary', 'hello']]),
        },
      ],
      migratedEdges: [
        {
          id: createEdgeId(),
          properties: new Map([['reason', 'blocks']]),
        },
      ],
      timestamp: createInstant(),
      deviceId,
    };

    const parsedReg = GraphEventSchema.safeParse(reg);
    expect(parsedReg.success).toBe(true);

    const parsedSwapped = GraphEventSchema.safeParse(swapped);
    expect(parsedSwapped.success).toBe(true);
  });

  it('builds isolated Green shadow with warmed indexes while keeping Blue untouched', async () => {
    const eventLog = createTestEventLog();
    const graphId = createGraphId();
    const session = createGraphSession(eventLog, graphId, deviceId);

    const n1 = createNodeId();
    const n2 = createNodeId();
    const edge1 = createEdgeId();

    const commitResult = await session.commit([
      makeShapeNodeEvent(v1NodeShapeId, 'title'),
      makeShapeNodeEvent(v2NodeShapeId, 'summary'),
      makeEdgeShapeNodeEvent(v1EdgeShapeId, 'note'),
      makeEdgeShapeNodeEvent(v2EdgeShapeId, 'reason'),
      {
        type: 'NodeCreated',
        eventId: createEventId(),
        id: n1,
        shapeId: v1NodeShapeId,
        properties: new Map([['title', 'Task A']]),
        timestamp: createInstant(),
        deviceId,
      },
      {
        type: 'NodeCreated',
        eventId: createEventId(),
        id: n2,
        shapeId: v1NodeShapeId,
        properties: new Map([['title', 'Task B']]),
        timestamp: createInstant(),
        deviceId,
      },
      {
        type: 'EdgeCreated',
        eventId: createEventId(),
        id: edge1,
        shapeId: v1EdgeShapeId,
        source: n1,
        target: n2,
        properties: new Map([['note', 'dep']]),
        timestamp: createInstant(),
        deviceId,
      },
    ]);
    expect(commitResult.ok).toBe(true);

    const snapshot = session.snapshotForShadow();
    const greenResult = projectGreenShadow(
      snapshot,
      {
        migrationId: 'mig-green',
        fromShapeId: v1NodeShapeId,
        toShapeId: v2NodeShapeId,
        transformWasmRef: 'wasm:v1-to-v2',
      },
      (entity) => {
        const title = entity.properties.get('title');
        return ok({
          ...entity,
          properties: new Map([['summary', title ?? '']]),
        });
      },
      {
        eventId: createEventId(),
        timestamp: createInstant(),
        deviceId,
      },
    );

    expect(greenResult.ok).toBe(true);
    if (!greenResult.ok) return;

    // Blue remains untouched
    expect(session.graph().nodes.get(n1)?.shape).toBe(v1NodeShapeId);
    expect(session.graph().nodes.get(n1)?.properties.get('title')).toBe('Task A');

    // Green has v2 shape, transformed properties, and warmed indexes
    const green = greenResult.value.greenGraph;
    expect(green.nodes.get(n1)?.shape).toBe(v2NodeShapeId);
    expect(green.nodes.get(n1)?.properties.get('summary')).toBe('Task A');
    expect(green._indexes).toBeDefined();
    expect(getGraphIndexes(green).typeIndex.get(v2NodeShapeId)?.has(n1)).toBe(true);
    expect(green.edges.get(edge1)?.shape).toBe(v1EdgeShapeId);
  });

  it('aborts shadow build on target-shape validation failure or identity mutation', async () => {
    const eventLog = createTestEventLog();
    const graphId = createGraphId();
    const session = createGraphSession(eventLog, graphId, deviceId);
    const n1 = createNodeId();

    await session.commit([
      makeShapeNodeEvent(v1NodeShapeId, 'title'),
      makeShapeNodeEvent(v2NodeShapeId, 'summary'),
      {
        type: 'NodeCreated',
        eventId: createEventId(),
        id: n1,
        shapeId: v1NodeShapeId,
        properties: new Map([['title', 'Task A']]),
        timestamp: createInstant(),
        deviceId,
      },
    ]);

    const snapshot = session.snapshotForShadow();

    // Missing required 'summary' property on v2
    const invalidResult = projectGreenShadow(
      snapshot,
      {
        migrationId: 'mig-bad-validation',
        fromShapeId: v1NodeShapeId,
        toShapeId: v2NodeShapeId,
        transformWasmRef: 'wasm:bad',
      },
      (entity) => ok({ ...entity, properties: new Map() }),
      { eventId: createEventId(), timestamp: createInstant(), deviceId },
    );
    expect(invalidResult.ok).toBe(false);
    if (!invalidResult.ok) {
      expect(invalidResult.error.status).toBe('aborted');
      expect(invalidResult.error.errors.length).toBeGreaterThan(0);
    }

    // Mutating node ID
    const mutatedIdResult = projectGreenShadow(
      snapshot,
      {
        migrationId: 'mig-bad-id',
        fromShapeId: v1NodeShapeId,
        toShapeId: v2NodeShapeId,
        transformWasmRef: 'wasm:bad-id',
      },
      (entity) => ok({ ...(entity as Node), id: createNodeId() }),
      { eventId: createEventId(), timestamp: createInstant(), deviceId },
    );
    expect(mutatedIdResult.ok).toBe(false);
    if (mutatedIdResult.ok) return;
    expect(mutatedIdResult.error.status).toBe('aborted');
    expect(mutatedIdResult.error.errors[0]).toContain('mutated identity');
  });

  it('runs tail catch-up on concurrent writes, swaps atomically, and replays deterministically with time-travel', async () => {
    const eventLog = createTestEventLog();
    const graphId = createGraphId();
    const session = createGraphSession(eventLog, graphId, deviceId);

    const n1 = createNodeId();
    const n2 = createNodeId();

    await session.commit([
      makeShapeNodeEvent(v1NodeShapeId, 'title'),
      makeShapeNodeEvent(v2NodeShapeId, 'summary'),
      {
        type: 'NodeCreated',
        eventId: createEventId(),
        id: n1,
        shapeId: v1NodeShapeId,
        properties: new Map([['title', 'Initial']]),
        timestamp: createInstant(),
        deviceId,
      },
    ]);

    const preMigrationSeq = session.headCommitSeq();
    const appliedDeltas: GraphEvent[] = [];
    session.subscribe((_graph, delta) => {
      appliedDeltas.push(...delta.applied);
    });

    // Simulate a concurrent Blue write right as the transform runs for n1
    let injectedConcurrentWrite = false;
    const migrationResult = await runShadowShapeMigration(
      session,
      eventLog,
      graphId,
      {
        migrationId: 'mig-tail',
        fromShapeId: v1NodeShapeId,
        toShapeId: v2NodeShapeId,
        transformWasmRef: 'wasm:tail',
      },
      (entity) => {
        if (!injectedConcurrentWrite) {
          injectedConcurrentWrite = true;
          void session.commit([
            {
              type: 'NodeCreated',
              eventId: createEventId(),
              id: n2,
              shapeId: v1NodeShapeId,
              properties: new Map([['title', 'Concurrent']]),
              timestamp: createInstant(),
              deviceId,
            },
          ]);
        }
        const title = entity.properties.get('title');
        return ok({
          ...entity,
          properties: new Map([['summary', `v2:${String(title ?? '')}`]]),
        });
      },
      { deviceId },
    );

    expect(migrationResult.ok).toBe(true);
    if (!migrationResult.ok) return;

    const cutoverSeq = migrationResult.value.cutoverCommitSeq;
    expect(cutoverSeq).toBeGreaterThan(preMigrationSeq);
    expect(session.headCommitSeq()).toBe(cutoverSeq);
    expect(session.graph().nodes.get(n1)?.shape).toBe(v2NodeShapeId);
    expect(session.graph().nodes.get(n1)?.properties.get('summary')).toBe('v2:Initial');
    expect(session.graph().nodes.get(n2)?.shape).toBe(v2NodeShapeId);
    expect(session.graph().nodes.get(n2)?.properties.get('summary')).toBe('v2:Concurrent');
    expect(session.entitySeqs().get(n1)).toBe(cutoverSeq);
    expect(session.entitySeqs().get(n2)).toBe(cutoverSeq);
    expect(appliedDeltas.some((event) => event.type === 'ShapeMigrationSwapped')).toBe(true);

    // Cold replay on a fresh GraphSession without running WASM
    const replayedSession = createGraphSession(eventLog, graphId, deviceId);
    const loadResult = await replayedSession.load();
    expect(loadResult.ok).toBe(true);
    expect(replayedSession.headCommitSeq()).toBe(cutoverSeq);
    expect(replayedSession.graph().nodes.get(n1)?.shape).toBe(v2NodeShapeId);
    expect(replayedSession.graph().nodes.get(n2)?.shape).toBe(v2NodeShapeId);
    expect(replayedSession.entitySeqs().get(n1)).toBe(cutoverSeq);

    // Time-travel before and at cutoverSeq
    const beforeCutover = await getGraphSnapshotAt(eventLog, graphId, {
      commitSeq: (cutoverSeq - 1) as typeof cutoverSeq,
    });
    expect(beforeCutover.ok).toBe(true);
    if (beforeCutover.ok) {
      expect(beforeCutover.value.graph.nodes.get(n1)?.shape).toBe(v1NodeShapeId);
      expect(beforeCutover.value.graph.nodes.get(n2)?.shape).toBe(v1NodeShapeId);
    }

    const atCutover = await getGraphSnapshotAt(eventLog, graphId, { commitSeq: cutoverSeq });
    expect(atCutover.ok).toBe(true);
    if (!atCutover.ok) return;
    expect(atCutover.value.graph.nodes.get(n1)?.shape).toBe(v2NodeShapeId);
    expect(atCutover.value.graph.nodes.get(n2)?.shape).toBe(v2NodeShapeId);
  });

  it('parks out-of-order ShapeMigrationSwapped until dependency NodeCreated arrives and matches projectGraph', () => {
    const graphId = createGraphId();
    const initial = createGraph(graphId, 'test');
    expect(initial.ok).toBe(true);
    if (!initial.ok) return;

    const n1 = createNodeId();
    const created: NodeCreated = {
      type: 'NodeCreated',
      eventId: createEventId(),
      id: n1,
      shapeId: v1NodeShapeId,
      properties: new Map([['title', 'Hello']]),
      timestamp: createInstant(),
      deviceId,
    };
    const swapped: ShapeMigrationSwapped = {
      type: 'ShapeMigrationSwapped',
      eventId: createEventId(),
      migrationId: 'mig-ooo',
      fromShapeId: v1NodeShapeId,
      toShapeId: v2NodeShapeId,
      transformWasmRef: 'wasm:ooo',
      cutoverSeq: 2 as ShapeMigrationSwapped['cutoverSeq'],
      migratedNodes: [{ id: n1, properties: new Map([['summary', 'Hello']]) }],
      migratedEdges: [],
      timestamp: createInstant(),
      deviceId,
    };

    // Out-of-order: swapped arrives first, parks on node:<n1>
    const step1 = mergeEvents(createMergeState(), initial.value, [swapped]);
    expect(step1.state.pendingGroups.size).toBe(1);
    expect(step1.graph.nodes.has(n1)).toBe(false);

    // Dependency arrives: drains swapped
    const step2 = mergeEvents(step1.state, step1.graph, [created]);
    expect(step2.state.pendingGroups.size).toBe(0);
    expect(step2.graph.nodes.get(n1)?.shape).toBe(v2NodeShapeId);
    expect(step2.graph.nodes.get(n1)?.properties.get('summary')).toBe('Hello');

    const projected = projectGraph([created, swapped], initial.value);
    expect(projected.ok).toBe(true);
    if (!projected.ok) return;
    expect(step2.graph.revision).toBe(projected.value.revision);
    expect(step2.graph.nodes.get(n1)?.shape).toBe(projected.value.nodes.get(n1)?.shape);
  });
});

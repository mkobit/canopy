import { describe, expect, it } from 'bun:test';
import {
  SYSTEM_IDS,
  asDeviceId,
  asNodeId,
  asShapeId,
  createBatchId,
  createEdgeId,
  createEventId,
  createGraph,
  createGraphId,
  createInstant,
  createNodeId,
  projectGraph,
  removeNode,
  validateBatch,
  type EdgeCreated,
  type Graph,
  type GraphEvent,
  type NodeCreated,
  type NodeDeleted,
  type PropertyValue,
} from './index';

const DEVICE_ID = asDeviceId('00000000-0000-4000-8000-0000000000bb');

function makePropertyTypeEvent(id: string, name: string): NodeCreated {
  return {
    type: 'NodeCreated',
    eventId: createEventId(),
    id: asNodeId(id),
    shapeId: SYSTEM_IDS.PROPERTY_TYPE,
    properties: new Map<string, PropertyValue>([
      ['name', name],
      ['namespace', 'user'],
      ['valueKind', 'text'],
    ]),
    timestamp: createInstant(),
    deviceId: DEVICE_ID,
  };
}

function makeShapeEvent(
  id: string,
  entityKind: PropertyValue,
  bindings: readonly Readonly<{
    kind: 'reference';
    name: string;
    required: boolean;
    propertyTypeId: string;
  }>[] = [],
): NodeCreated {
  return {
    type: 'NodeCreated',
    eventId: createEventId(),
    id: asNodeId(id),
    shapeId: SYSTEM_IDS.SHAPE,
    properties: new Map<string, PropertyValue>([
      ['name', id],
      ['namespace', 'user'],
      ['entityKind', entityKind],
      ['closed', false],
      ['properties', JSON.stringify(bindings)],
    ]),
    timestamp: createInstant(),
    deviceId: DEVICE_ID,
  };
}

function makeDeleteEvent(id: string): NodeDeleted {
  return {
    type: 'NodeDeleted',
    eventId: createEventId(),
    id: asNodeId(id),
    timestamp: createInstant(),
    deviceId: DEVICE_ID,
  };
}

function buildGraphFromEvents(events: readonly GraphEvent[]): Graph {
  const initial = createGraph(createGraphId(), 'lifecycle-test');
  expect(initial.ok).toBe(true);
  if (!initial.ok) {
    throw new Error('Failed to create initial graph');
  }
  const projected = projectGraph(events, initial.value);
  expect(projected.ok).toBe(true);
  if (!projected.ok) {
    throw new Error('Failed to project graph');
  }
  return projected.value;
}

describe('Shape and PropertyType lifecycle guards', () => {
  it('rejects NodeDeleted of a node Shape when a node still references it (SHAPE_IN_USE)', () => {
    const shapeId = 'shape:test:note';
    const nodeId = createNodeId();
    const graph = buildGraphFromEvents([
      makeShapeEvent(shapeId, 'node'),
      {
        type: 'NodeCreated',
        eventId: createEventId(),
        id: nodeId,
        shapeId: asShapeId(shapeId),
        properties: new Map(),
        timestamp: createInstant(),
        deviceId: DEVICE_ID,
      },
    ]);

    const result = validateBatch(graph, [makeDeleteEvent(shapeId)], createBatchId());
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error.kind).toBe('validation');
    if (result.error.kind !== 'validation') return;
    expect(result.error.errors).toHaveLength(1);
    expect(result.error.errors[0]?.code).toBe('SHAPE_IN_USE');
    expect(result.error.errors[0]?.entityId).toBe(asNodeId(shapeId));
  });

  it('rejects NodeDeleted of an edge Shape when an edge still references it (SHAPE_IN_USE)', () => {
    const edgeShapeId = 'shape:test:links';
    const n1 = createNodeId();
    const n2 = createNodeId();
    const edgeId = createEdgeId();
    const n1Event: NodeCreated = {
      type: 'NodeCreated',
      eventId: createEventId(),
      id: n1,
      properties: new Map(),
      timestamp: createInstant(),
      deviceId: DEVICE_ID,
    };
    const n2Event: NodeCreated = {
      type: 'NodeCreated',
      eventId: createEventId(),
      id: n2,
      properties: new Map(),
      timestamp: createInstant(),
      deviceId: DEVICE_ID,
    };
    const edgeEvent: EdgeCreated = {
      type: 'EdgeCreated',
      eventId: createEventId(),
      id: edgeId,
      shapeId: asShapeId(edgeShapeId),
      source: n1,
      target: n2,
      properties: new Map(),
      timestamp: createInstant(),
      deviceId: DEVICE_ID,
    };
    const graph = buildGraphFromEvents([
      makeShapeEvent(edgeShapeId, 'edge'),
      n1Event,
      n2Event,
      edgeEvent,
    ]);

    const result = validateBatch(graph, [makeDeleteEvent(edgeShapeId)], createBatchId());
    expect(result.ok).toBe(false);
    if (!result.ok && result.error.kind === 'validation') {
      expect(result.error.errors[0]?.code).toBe('SHAPE_IN_USE');
    }
  });

  it('checks both nodes and edges when deleted Shape has non-node/non-edge entityKind', () => {
    const shapeId = 'shape:test:unknown-kind';
    const nodeId = createNodeId();
    const graph = buildGraphFromEvents([
      makeShapeEvent(shapeId, 'custom'),
      {
        type: 'NodeCreated',
        eventId: createEventId(),
        id: nodeId,
        shapeId: asShapeId(shapeId),
        properties: new Map(),
        timestamp: createInstant(),
        deviceId: DEVICE_ID,
      },
    ]);

    const result = validateBatch(graph, [makeDeleteEvent(shapeId)], createBatchId());
    expect(result.ok).toBe(false);
    if (!result.ok && result.error.kind === 'validation') {
      expect(result.error.errors[0]?.code).toBe('SHAPE_IN_USE');
    }
  });

  it('allows within-batch cascade delete of referencing entity and Shape', () => {
    const shapeId = 'shape:test:cascade-note';
    const nodeId = createNodeId();
    const graph = buildGraphFromEvents([
      makeShapeEvent(shapeId, 'node'),
      {
        type: 'NodeCreated',
        eventId: createEventId(),
        id: nodeId,
        shapeId: asShapeId(shapeId),
        properties: new Map(),
        timestamp: createInstant(),
        deviceId: DEVICE_ID,
      },
    ]);

    const result = validateBatch(
      graph,
      [makeDeleteEvent(nodeId), makeDeleteEvent(shapeId)],
      createBatchId(),
    );
    expect(result.ok).toBe(true);
  });

  it('rejects NodeDeleted of a PropertyType referenced by a Shape and collects all errors without short-circuiting', () => {
    const ptId = 'prop:test:author';
    const shapeId = 'shape:test:book';
    const graph = buildGraphFromEvents([
      makePropertyTypeEvent(ptId, 'author'),
      makeShapeEvent(shapeId, 'node', [
        { kind: 'reference', name: 'author', required: false, propertyTypeId: ptId },
      ]),
    ]);

    const invalidNodeEvent: NodeCreated = {
      type: 'NodeCreated',
      eventId: createEventId(),
      id: createNodeId(),
      shapeId: asShapeId('shape:missing:other'),
      properties: new Map(),
      timestamp: createInstant(),
      deviceId: DEVICE_ID,
    };

    const result = validateBatch(
      graph,
      [invalidNodeEvent, makeDeleteEvent(ptId), makeDeleteEvent(ptId)],
      createBatchId(),
    );
    expect(result.ok).toBe(false);
    if (result.ok || result.error.kind !== 'validation') return;
    const codes = result.error.errors.map((issue) => issue.code);
    expect(codes).toContain('SHAPE_NOT_FOUND');
    expect(codes.filter((code) => code === 'PROPERTY_TYPE_IN_USE')).toHaveLength(1);
  });

  it('allows within-batch cascade delete of referencing Shape and PropertyType', () => {
    const ptId = 'prop:test:cascade-pt';
    const shapeId = 'shape:test:cascade-shape';
    const graph = buildGraphFromEvents([
      makePropertyTypeEvent(ptId, 'cascadePt'),
      makeShapeEvent(shapeId, 'node', [
        { kind: 'reference', name: 'cascadePt', required: false, propertyTypeId: ptId },
      ]),
    ]);

    const result = validateBatch(
      graph,
      [makeDeleteEvent(shapeId), makeDeleteEvent(ptId)],
      createBatchId(),
    );
    expect(result.ok).toBe(true);
  });

  it('rejects NodeCreated + NodeDeleted of a PropertyType in the same batch when a Shape references it', () => {
    const ptId = 'prop:test:same-batch-pt';
    const shapeId = 'shape:test:same-batch-shape';
    const graph = buildGraphFromEvents([]);

    const result = validateBatch(
      graph,
      [
        makePropertyTypeEvent(ptId, 'sameBatchPt'),
        makeShapeEvent(shapeId, 'node', [
          { kind: 'reference', name: 'sameBatchPt', required: false, propertyTypeId: ptId },
        ]),
        makeDeleteEvent(ptId),
      ],
      createBatchId(),
    );
    expect(result.ok).toBe(false);
    if (result.ok || result.error.kind !== 'validation') return;
    expect(result.error.errors.some((issue) => issue.code === 'PROPERTY_TYPE_IN_USE')).toBe(true);
  });

  it('enforces SHAPE_IN_USE and PROPERTY_TYPE_IN_USE in removeNode when validate is true', () => {
    const ptId = 'prop:test:ops-pt';
    const shapeId = 'shape:test:ops-shape';
    const entityId = createNodeId();
    const graph = buildGraphFromEvents([
      makePropertyTypeEvent(ptId, 'opsPt'),
      makeShapeEvent(shapeId, 'node', [
        { kind: 'reference', name: 'opsPt', required: false, propertyTypeId: ptId },
      ]),
      {
        type: 'NodeCreated',
        eventId: createEventId(),
        id: entityId,
        shapeId: asShapeId(shapeId),
        properties: new Map(),
        timestamp: createInstant(),
        deviceId: DEVICE_ID,
      },
    ]);

    const shapeDelete = removeNode(graph, asNodeId(shapeId), {
      deviceId: DEVICE_ID,
      validate: true,
    });
    expect(shapeDelete.ok).toBe(false);
    if (!shapeDelete.ok) {
      expect(shapeDelete.error.message).toContain('SHAPE_IN_USE');
    }

    const ptDelete = removeNode(graph, asNodeId(ptId), {
      deviceId: DEVICE_ID,
      validate: true,
    });
    expect(ptDelete.ok).toBe(false);
    if (!ptDelete.ok) {
      expect(ptDelete.error.message).toContain('PROPERTY_TYPE_IN_USE');
    }

    // Without validate: true, removeNode remains permissive
    const unvalidated = removeNode(graph, asNodeId(shapeId), { deviceId: DEVICE_ID });
    expect(unvalidated.ok).toBe(true);
  });
});

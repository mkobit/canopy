import { describe, it, expect } from 'bun:test';
import { createGraphSession } from './graph-session';
import { createDraftSession } from './draft-session';

import {
  createGraphId,
  createNodeId,
  createEdgeId,
  createEventId,
  asDeviceId,
  asNodeId,
  asShapeId,
  createInstant,
  SYSTEM_IDS,
  unwrap,
  ok,
  type GraphEvent,
  type NodeCreated,
  type NodePropertiesUpdated,
  type NodeDeleted,
  type EdgeCreated,
} from '@canopy/graph';
import type { EventLogStore, EventLogQueryOptions } from './event-log';

function createTestEventLog(): EventLogStore {
  const events: GraphEvent[] = [];
  return {
    appendEvents: (_graphId, newEvents) => {
      const seen = new Set(events.map((event) => event.eventId));
      for (const event of newEvents) {
        if (seen.has(event.eventId)) {
          continue;
        }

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

const sessionDeviceId = asDeviceId('00000000-0000-0000-0000-0000000000aa');
const otherDeviceId = asDeviceId('00000000-0000-0000-0000-0000000000bb');

function nodeCreatedEvent(overrides: Partial<NodeCreated> = {}): NodeCreated {
  return {
    type: 'NodeCreated',
    eventId: createEventId(),
    id: createNodeId(),
    properties: new Map([['name', 'a']]),
    timestamp: createInstant(),
    deviceId: otherDeviceId,
    ...overrides,
  };
}

describe('DraftSession', () => {
  it('creates draft session and verifies combined projection stages events', async () => {
    const eventLog = createTestEventLog();
    const graphId = createGraphId();
    const parentSession = createGraphSession(eventLog, graphId, sessionDeviceId);
    await parentSession.load();

    const draftSession = createDraftSession(parentSession);

    expect(draftSession.graph().nodes.size).toBe(parentSession.graph().nodes.size);

    const event = nodeCreatedEvent();
    const applyResult = draftSession.applyEvents([event]);
    expect(applyResult.ok).toBe(true);

    expect(draftSession.graph().nodes.has(event.id)).toBe(true);
    expect(parentSession.graph().nodes.has(event.id)).toBe(false);

    const getNodeResult = draftSession.getNode(event.id);
    expect(getNodeResult.ok).toBe(true);
    if (getNodeResult.ok) {
      expect(getNodeResult.value.id).toBe(event.id);
    }

    const queryResult = draftSession.queryNodes('a');
    expect(queryResult.ok).toBe(true);
    if (queryResult.ok) {
      expect(queryResult.value.some((n) => n.id === event.id)).toBe(true);
    }
  });

  it('commit succeeds if revision matches and appends to parent session', async () => {
    const eventLog = createTestEventLog();
    const graphId = createGraphId();
    const parentSession = createGraphSession(eventLog, graphId, sessionDeviceId);
    await parentSession.load();

    const draftSession = createDraftSession(parentSession);
    const event = nodeCreatedEvent();
    draftSession.applyEvents([event]);

    const revisionResult = draftSession.getParentRevision();
    expect(revisionResult.ok).toBe(true);
    const expectedRevision = unwrap(revisionResult);

    const commitResult = await draftSession.commit(expectedRevision);
    expect(commitResult.ok).toBe(true);

    expect(parentSession.graph().nodes.has(event.id)).toBe(true);
    expect(draftSession.graph().nodes.size).toBe(parentSession.graph().nodes.size);
  });

  it('commit fails if revision has changed concurrently', async () => {
    const eventLog = createTestEventLog();
    const graphId = createGraphId();
    const parentSession = createGraphSession(eventLog, graphId, sessionDeviceId);
    await parentSession.load();

    const draftSession = createDraftSession(parentSession);
    const event = nodeCreatedEvent();
    draftSession.applyEvents([event]);

    const expectedRevision = unwrap(draftSession.getParentRevision());
    // The revision token is now a collision-proof EventId-derived value, not
    // a parseable Instant -- the out-of-band event just needs any timestamp
    // (concurrency is detected via the revision advancing, not the clock).
    const concurrentEvent = nodeCreatedEvent({ timestamp: createInstant() });
    await parentSession.commit([concurrentEvent]);

    const commitResult = await draftSession.commit(expectedRevision);
    expect(commitResult.ok).toBe(false);
    if (!commitResult.ok) {
      expect(commitResult.error.type).toBe('concurrent-modification');
    }

    expect(draftSession.graph().nodes.has(event.id)).toBe(true);
  });

  it('discard deletes staged events and keeps parent unchanged', async () => {
    const eventLog = createTestEventLog();
    const graphId = createGraphId();
    const parentSession = createGraphSession(eventLog, graphId, sessionDeviceId);
    await parentSession.load();

    const draftSession = createDraftSession(parentSession);
    const event = nodeCreatedEvent();
    draftSession.applyEvents([event]);

    const discardResult = draftSession.discard();
    expect(discardResult.ok).toBe(true);

    expect(draftSession.graph().nodes.has(event.id)).toBe(false);
    expect(parentSession.graph().nodes.has(event.id)).toBe(false);
  });

  it('getNode returns error if node not found', async () => {
    const eventLog = createTestEventLog();
    const graphId = createGraphId();
    const parentSession = createGraphSession(eventLog, graphId, sessionDeviceId);
    await parentSession.load();

    const draftSession = createDraftSession(parentSession);
    const getNodeResult = draftSession.getNode(createNodeId());
    expect(getNodeResult.ok).toBe(false);
    if (!getNodeResult.ok) {
      expect(getNodeResult.error.type).toBe('node-not-found');
    }
  });

  it('rebase succeeds with empty staged events after concurrent parent commit', async () => {
    const eventLog = createTestEventLog();
    const graphId = createGraphId();
    const parentSession = createGraphSession(eventLog, graphId, sessionDeviceId);
    await parentSession.load();

    const draftSession = createDraftSession(parentSession);
    const initialRevision = unwrap(draftSession.getParentRevision());

    const concurrentEvent = nodeCreatedEvent();
    await parentSession.commit([concurrentEvent]);

    const conflictsResult = draftSession.inspectConflicts();
    expect(conflictsResult.ok).toBe(true);
    if (conflictsResult.ok) {
      expect(conflictsResult.value).toHaveLength(0);
    }

    const rebaseResult = draftSession.rebase();
    expect(rebaseResult.ok).toBe(true);
    if (!rebaseResult.ok) return;
    expect(rebaseResult.value).not.toBe(initialRevision);
    expect(rebaseResult.value).toBe(parentSession.graph().revision);
  });

  it('rebase re-projects non-conflicting staged events onto updated parent and allows commit', async () => {
    const eventLog = createTestEventLog();
    const graphId = createGraphId();
    const parentSession = createGraphSession(eventLog, graphId, sessionDeviceId);
    await parentSession.load();

    const draftSession = createDraftSession(parentSession);
    const staleRevision = unwrap(draftSession.getParentRevision());

    const draftNodeEvent = nodeCreatedEvent({ properties: new Map([['name', 'draft-node']]) });
    expect(draftSession.applyEvents([draftNodeEvent]).ok).toBe(true);

    const concurrentNodeEvent = nodeCreatedEvent({
      properties: new Map([['name', 'concurrent-node']]),
    });
    const concurrentCommit = await parentSession.commit([concurrentNodeEvent]);
    expect(concurrentCommit.ok).toBe(true);

    const staleCommit = await draftSession.commit(staleRevision);
    expect(staleCommit.ok).toBe(false);
    if (!staleCommit.ok) {
      expect(staleCommit.error.type).toBe('concurrent-modification');
    }

    const rebaseResult = draftSession.rebase();
    expect(rebaseResult.ok).toBe(true);
    if (!rebaseResult.ok) return;

    const rebasedRevision = rebaseResult.value;
    expect(rebasedRevision).toBe(parentSession.graph().revision);
    expect(draftSession.graph().nodes.has(draftNodeEvent.id)).toBe(true);
    expect(draftSession.graph().nodes.has(concurrentNodeEvent.id)).toBe(true);

    const commitResult = await draftSession.commit(rebasedRevision);
    expect(commitResult.ok).toBe(true);
    expect(parentSession.graph().nodes.has(draftNodeEvent.id)).toBe(true);
    expect(parentSession.graph().nodes.has(concurrentNodeEvent.id)).toBe(true);
  });

  it('rebase surfaces referential conflict when concurrently deleted node is updated in draft', async () => {
    const eventLog = createTestEventLog();
    const graphId = createGraphId();
    const parentSession = createGraphSession(eventLog, graphId, sessionDeviceId);
    await parentSession.load();

    const targetNode = nodeCreatedEvent({ properties: new Map([['name', 'shared']]) });
    const seedCommit = await parentSession.commit([targetNode]);
    expect(seedCommit.ok).toBe(true);

    const draftSession = createDraftSession(parentSession);
    const updateEvent: NodePropertiesUpdated = {
      type: 'NodePropertiesUpdated',
      eventId: createEventId(),
      id: targetNode.id,
      changes: new Map([['name', 'draft-updated']]),
      timestamp: createInstant(),
      deviceId: sessionDeviceId,
    };
    expect(draftSession.applyEvents([updateEvent]).ok).toBe(true);

    const deleteEvent: NodeDeleted = {
      type: 'NodeDeleted',
      eventId: createEventId(),
      id: targetNode.id,
      timestamp: createInstant(),
      deviceId: otherDeviceId,
    };
    const deleteCommit = await parentSession.commit([deleteEvent]);
    expect(deleteCommit.ok).toBe(true);

    const rebaseResult = draftSession.rebase();
    expect(rebaseResult.ok).toBe(false);
    if (!rebaseResult.ok) {
      expect(rebaseResult.error.type).toBe('validation-failure');
      if (rebaseResult.error.type === 'validation-failure') {
        expect(rebaseResult.error.conflicts).toHaveLength(1);
        expect(rebaseResult.error.conflicts?.[0]?.category).toBe('referential');
        expect(rebaseResult.error.conflicts?.[0]?.eventId).toBe(updateEvent.eventId);
        expect(rebaseResult.error.conflicts?.[0]?.eventIndex).toBe(0);
      }
    }

    const inspected = unwrap(draftSession.inspectConflicts());
    expect(inspected).toHaveLength(1);
    expect(inspected[0]?.category).toBe('referential');
    expect(inspected[0]?.eventId).toBe(updateEvent.eventId);
  });

  it('rebase surfaces referential conflict when draft edge endpoint is concurrently deleted', async () => {
    const eventLog = createTestEventLog();
    const graphId = createGraphId();
    const parentSession = createGraphSession(eventLog, graphId, sessionDeviceId);
    await parentSession.load();

    const sourceNode = nodeCreatedEvent();
    const targetNode = nodeCreatedEvent();
    const seedCommit = await parentSession.commit([sourceNode, targetNode]);
    expect(seedCommit.ok).toBe(true);

    const draftSession = createDraftSession(parentSession);
    const edgeEvent: EdgeCreated = {
      type: 'EdgeCreated',
      eventId: createEventId(),
      id: createEdgeId(),
      source: sourceNode.id,
      target: targetNode.id,
      properties: new Map(),
      timestamp: createInstant(),
      deviceId: sessionDeviceId,
    };
    expect(draftSession.applyEvents([edgeEvent]).ok).toBe(true);

    const deleteTarget: NodeDeleted = {
      type: 'NodeDeleted',
      eventId: createEventId(),
      id: targetNode.id,
      timestamp: createInstant(),
      deviceId: otherDeviceId,
    };
    const deleteCommit = await parentSession.commit([deleteTarget]);
    expect(deleteCommit.ok).toBe(true);

    const rebaseResult = draftSession.rebase();
    expect(rebaseResult.ok).toBe(false);
    if (rebaseResult.ok) return;
    expect(rebaseResult.error.type).toBe('validation-failure');
    if (rebaseResult.error.type !== 'validation-failure') return;
    expect(rebaseResult.error.conflicts).toHaveLength(1);
    expect(rebaseResult.error.conflicts?.[0]?.category).toBe('referential');
    expect(rebaseResult.error.conflicts?.[0]?.eventId).toBe(edgeEvent.eventId);
  });

  it('rebase surfaces referential conflict when same node ID is created concurrently', async () => {
    const eventLog = createTestEventLog();
    const graphId = createGraphId();
    const parentSession = createGraphSession(eventLog, graphId, sessionDeviceId);
    await parentSession.load();

    const sharedId = createNodeId();
    const draftSession = createDraftSession(parentSession);
    const draftCreate = nodeCreatedEvent({ id: sharedId });
    expect(draftSession.applyEvents([draftCreate]).ok).toBe(true);

    const concurrentCreate = nodeCreatedEvent({ id: sharedId });
    const concurrentCommit = await parentSession.commit([concurrentCreate]);
    expect(concurrentCommit.ok).toBe(true);

    const rebaseResult = draftSession.rebase();
    expect(rebaseResult.ok).toBe(false);
    if (rebaseResult.ok) return;
    expect(rebaseResult.error.type).toBe('validation-failure');
    if (rebaseResult.error.type !== 'validation-failure') return;
    expect(rebaseResult.error.conflicts).toHaveLength(1);
    expect(rebaseResult.error.conflicts?.[0]?.category).toBe('referential');
    expect(rebaseResult.error.conflicts?.[0]?.eventId).toBe(draftCreate.eventId);
  });

  it('rebase surfaces type validation conflict when shape becomes inactive concurrently', async () => {
    const eventLog = createTestEventLog();
    const graphId = createGraphId();
    const parentSession = createGraphSession(eventLog, graphId, sessionDeviceId);
    await parentSession.load();

    const shapeNodeId = asNodeId('shape:custom-note');
    const shapeId = asShapeId(shapeNodeId);
    const createShape: NodeCreated = {
      type: 'NodeCreated',
      eventId: createEventId(),
      id: shapeNodeId,
      shapeId: SYSTEM_IDS.SHAPE,
      properties: new Map([
        ['name', 'CustomNote'],
        ['namespace', 'user'],
        ['entityKind', 'node'],
        ['status', 'active'],
      ]),
      timestamp: createInstant(),
      deviceId: sessionDeviceId,
    };
    const shapeCommit = await parentSession.commit([createShape]);
    expect(shapeCommit.ok).toBe(true);

    const draftSession = createDraftSession(parentSession);
    const draftNode = nodeCreatedEvent({ shapeId, properties: new Map() });
    expect(draftSession.applyEvents([draftNode]).ok).toBe(true);

    const deactivateShape: NodePropertiesUpdated = {
      type: 'NodePropertiesUpdated',
      eventId: createEventId(),
      id: shapeNodeId,
      changes: new Map([['status', 'inactive']]),
      timestamp: createInstant(),
      deviceId: otherDeviceId,
    };
    const deactivateCommit = await parentSession.commit([deactivateShape]);
    expect(deactivateCommit.ok).toBe(true);

    const rebaseResult = draftSession.rebase();
    expect(rebaseResult.ok).toBe(false);
    if (rebaseResult.ok) return;
    expect(rebaseResult.error.type).toBe('validation-failure');
    if (rebaseResult.error.type !== 'validation-failure') return;
    expect(rebaseResult.error.conflicts).toHaveLength(1);
    expect(rebaseResult.error.conflicts?.[0]?.category).toBe('validation');
    expect(rebaseResult.error.conflicts?.[0]?.eventId).toBe(draftNode.eventId);
    expect(rebaseResult.error.conflicts?.[0]?.errors[0]?.code).toBe('SHAPE_INACTIVE');
    expect(rebaseResult.error.errors?.[0]?.code).toBe('SHAPE_INACTIVE');
  });

  it('rebase reports exact conflicting event index among multiple staged events', async () => {
    const eventLog = createTestEventLog();
    const graphId = createGraphId();
    const parentSession = createGraphSession(eventLog, graphId, sessionDeviceId);
    await parentSession.load();

    const existingNode = nodeCreatedEvent();
    const seedCommit = await parentSession.commit([existingNode]);
    expect(seedCommit.ok).toBe(true);

    const draftSession = createDraftSession(parentSession);
    const validCreate = nodeCreatedEvent();
    const conflictingUpdate: NodePropertiesUpdated = {
      type: 'NodePropertiesUpdated',
      eventId: createEventId(),
      id: existingNode.id,
      changes: new Map([['name', 'updated']]),
      timestamp: createInstant(),
      deviceId: sessionDeviceId,
    };
    expect(draftSession.applyEvents([validCreate, conflictingUpdate]).ok).toBe(true);

    const concurrentDelete: NodeDeleted = {
      type: 'NodeDeleted',
      eventId: createEventId(),
      id: existingNode.id,
      timestamp: createInstant(),
      deviceId: otherDeviceId,
    };
    const deleteCommit = await parentSession.commit([concurrentDelete]);
    expect(deleteCommit.ok).toBe(true);

    const inspected = unwrap(draftSession.inspectConflicts());
    expect(inspected).toHaveLength(1);
    expect(inspected[0]?.eventIndex).toBe(1);
    expect(inspected[0]?.eventId).toBe(conflictingUpdate.eventId);
    expect(inspected[0]?.category).toBe('referential');
  });
});

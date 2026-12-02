import { describe, it, expect, beforeEach, afterEach } from 'bun:test';
import { createSQLiteEventLog } from './sqlite-event-log';
import type { SQLiteEventLog, SQLitePersistence } from './sqlite-event-log';
import {
  unwrap,
  asNodeId,
  asShapeId,
  asEventId,
  asInstant,
  asDeviceId,
  createEdgeId,
} from '@canopy/graph';
import type { NodeCreated, GraphEvent } from '@canopy/graph';

const mockGraphId = 'test-graph-id';

const assertDefined = <T>(value: T | null | undefined): T => {
  if (value === null || value === undefined) {
    throw new Error('Expected value to be defined');
  }
  return value;
};

// Helper to create events
const createEvent = (index: number): NodeCreated => ({
  type: 'NodeCreated',
  eventId: asEventId(`018d9${index.toString().padStart(3, '0')}-0000-7000-8000-000000000000`), // Dummy UUIDv7-ish
  id: asNodeId(`node-${index}`),
  shapeId: asShapeId('test-type'),
  properties: new Map(),
  timestamp: asInstant(
    Temporal.Instant.from(`2024-01-01T10:${String(index).padStart(2, '0')}:00.000Z`).toString(),
  ),
  deviceId: asDeviceId('00000000-0000-0000-0000-000000000000'),
});

describe('SQLiteEventLog', () => {
  let adapter: SQLiteEventLog;

  beforeEach(async () => {
    adapter = createSQLiteEventLog();
    await adapter.init();
  });

  afterEach(async () => {
    await adapter.close();
  });

  it('should append and get events', async () => {
    const events: GraphEvent[] = [createEvent(1), createEvent(2)];
    await unwrap(await adapter.appendEvents(mockGraphId, events));

    const result = unwrap(await adapter.getEvents(mockGraphId));
    expect(result).toHaveLength(2);
    expect(assertDefined(result[0]).eventId).toEqual(assertDefined(events[0]).eventId);
    expect(assertDefined(result[1]).eventId).toEqual(assertDefined(events[1]).eventId);
  });

  it('should filter by after (incremental sync)', async () => {
    const events = [createEvent(1), createEvent(2), createEvent(3)];
    await unwrap(await adapter.appendEvents(mockGraphId, events));

    // Get events after event 1
    const result = unwrap(
      await adapter.getEvents(mockGraphId, {
        after: assertDefined(events[0]).eventId,
      }),
    );
    expect(result).toHaveLength(2);
    expect(assertDefined(result[0]).eventId).toEqual(assertDefined(events[1]).eventId);
    expect(assertDefined(result[1]).eventId).toEqual(assertDefined(events[2]).eventId);
  });

  it('should filter by before', async () => {
    const events = [createEvent(1), createEvent(2), createEvent(3)];
    await unwrap(await adapter.appendEvents(mockGraphId, events));

    // Get events before event 3
    const result = unwrap(
      await adapter.getEvents(mockGraphId, {
        before: assertDefined(events[2]).eventId,
      }),
    );
    expect(result).toHaveLength(2);
    expect(assertDefined(result[0]).eventId).toEqual(assertDefined(events[0]).eventId);
    expect(assertDefined(result[1]).eventId).toEqual(assertDefined(events[1]).eventId);
  });

  it('should respect limit', async () => {
    const events = [createEvent(1), createEvent(2), createEvent(3)];
    await unwrap(await adapter.appendEvents(mockGraphId, events));

    const result = unwrap(await adapter.getEvents(mockGraphId, { limit: 2 }));
    expect(result).toHaveLength(2);
    expect(assertDefined(result[0]).eventId).toEqual(assertDefined(events[0]).eventId);
    expect(assertDefined(result[1]).eventId).toEqual(assertDefined(events[1]).eventId);
  });

  it('should sort reverse', async () => {
    const events = [createEvent(1), createEvent(2), createEvent(3)];
    await unwrap(await adapter.appendEvents(mockGraphId, events));

    const result = unwrap(await adapter.getEvents(mockGraphId, { reverse: true }));
    expect(result).toHaveLength(3);
    expect(assertDefined(result[0]).eventId).toEqual(assertDefined(events[2]).eventId);
    expect(assertDefined(result[1]).eventId).toEqual(assertDefined(events[1]).eventId);
    expect(assertDefined(result[2]).eventId).toEqual(assertDefined(events[0]).eventId);
  });

  it('should ignore duplicate events', async () => {
    const event = createEvent(1);
    await unwrap(await adapter.appendEvents(mockGraphId, [event]));
    await unwrap(await adapter.appendEvents(mockGraphId, [event])); // Append same event again

    const result = unwrap(await adapter.getEvents(mockGraphId));
    expect(result).toHaveLength(1);
  });

  it('upcasts legacy nodeType/edgeType and canopy:open sentinel and round-trips open entities', async () => {
    const legacyNode = {
      type: 'NodeCreated',
      eventId: asEventId('018d9001-0000-7000-8000-000000000000'),
      id: asNodeId('node-legacy'),
      nodeType: 'legacy:task',
      properties: new Map([['title', 'Legacy']]),
      timestamp: asInstant('2024-01-01T10:00:00.000Z'),
      deviceId: asDeviceId('00000000-0000-0000-0000-000000000000'),
    } as unknown as GraphEvent;

    const legacySentinel = {
      type: 'NodeCreated',
      eventId: asEventId('018d9002-0000-7000-8000-000000000000'),
      id: asNodeId('node-open-sentinel'),
      nodeType: 'canopy:open',
      properties: new Map(),
      timestamp: asInstant('2024-01-01T10:01:00.000Z'),
      deviceId: asDeviceId('00000000-0000-0000-0000-000000000000'),
    } as unknown as GraphEvent;

    const legacyEdge = {
      type: 'EdgeCreated',
      eventId: asEventId('018d9003-0000-7000-8000-000000000000'),
      id: createEdgeId(),
      edgeType: 'legacy:rel',
      source: asNodeId('node-legacy'),
      target: asNodeId('node-open-sentinel'),
      properties: new Map(),
      timestamp: asInstant('2024-01-01T10:02:00.000Z'),
      deviceId: asDeviceId('00000000-0000-0000-0000-000000000000'),
    } as unknown as GraphEvent;

    const openEdge: GraphEvent = {
      type: 'EdgeCreated',
      eventId: asEventId('018d9004-0000-7000-8000-000000000000'),
      id: createEdgeId(),
      source: asNodeId('node-legacy'),
      target: asNodeId('node-open-sentinel'),
      properties: new Map(),
      timestamp: asInstant('2024-01-01T10:03:00.000Z'),
      deviceId: asDeviceId('00000000-0000-0000-0000-000000000000'),
    };

    await unwrap(
      await adapter.appendEvents('legacy-graph', [
        legacyNode,
        legacySentinel,
        legacyEdge,
        openEdge,
      ]),
    );
    const result = unwrap(await adapter.getEvents('legacy-graph'));
    expect(result).toHaveLength(4);
    expect(result[0]?.type === 'NodeCreated' && result[0].shapeId).toBe(asShapeId('legacy:task'));
    expect(result[1]?.type === 'NodeCreated' && result[1].shapeId).toBeUndefined();
    expect(result[2]?.type === 'EdgeCreated' && result[2].shapeId).toBe(asShapeId('legacy:rel'));
    expect(result[3]?.type === 'EdgeCreated' && result[3].shapeId).toBeUndefined();
  });
});

const createDeferred = () => Promise.withResolvers<undefined>();

describe('SQLiteEventLog with SQLitePersistence', () => {
  it('persists events and round-trips across close and reopen', async () => {
    let storedBytes = null as Uint8Array | null;
    const persistence: SQLitePersistence = {
      read: async () => storedBytes,
      write: async (data) => {
        storedBytes = data;
      },
    };

    const firstLog = createSQLiteEventLog(persistence);
    unwrap(await firstLog.init());
    const events = [createEvent(1), createEvent(2)];
    unwrap(await firstLog.appendEvents(mockGraphId, events));
    unwrap(await firstLog.close());

    expect(storedBytes).not.toBeNull();

    const reopenedLog = createSQLiteEventLog(persistence);
    unwrap(await reopenedLog.init());
    const replayed = unwrap(await reopenedLog.getEvents(mockGraphId));
    expect(replayed).toHaveLength(2);
    expect(assertDefined(replayed[0]).eventId).toEqual(assertDefined(events[0]).eventId);
    expect(assertDefined(replayed[1]).eventId).toEqual(assertDefined(events[1]).eventId);
    unwrap(await reopenedLog.close());
  });

  it('returns err without retaining failed events on persistence.write rejection and supports retry', async () => {
    let storedBytes = null as Uint8Array | null;
    let shouldFailWrite = false;
    const persistence: SQLitePersistence = {
      read: async () => storedBytes,
      write: async (data) => {
        if (shouldFailWrite) {
          throw new Error('Disk write failed');
        }
        storedBytes = data;
      },
    };

    const log = createSQLiteEventLog(persistence);
    unwrap(await log.init());

    const committedEvent = createEvent(1);
    unwrap(await log.appendEvents(mockGraphId, [committedEvent]));

    shouldFailWrite = true;
    const failedEvent = createEvent(2);
    const failedResult = await log.appendEvents(mockGraphId, [failedEvent]);
    expect(failedResult.ok).toBe(false);
    if (!failedResult.ok) {
      expect(failedResult.error.message).toContain('Disk write failed');
    }

    // Live in-memory database must not retain the failed event
    const liveEvents = unwrap(await log.getEvents(mockGraphId));
    expect(liveEvents).toHaveLength(1);
    expect(assertDefined(liveEvents[0]).eventId).toEqual(committedEvent.eventId);

    // Stored bytes must not retain the failed event
    const reopenedBeforeRetry = createSQLiteEventLog(persistence);
    unwrap(await reopenedBeforeRetry.init());
    const persistedBeforeRetry = unwrap(await reopenedBeforeRetry.getEvents(mockGraphId));
    expect(persistedBeforeRetry).toHaveLength(1);
    expect(assertDefined(persistedBeforeRetry[0]).eventId).toEqual(committedEvent.eventId);
    unwrap(await reopenedBeforeRetry.close());

    // Subsequent retry must succeed cleanly
    shouldFailWrite = false;
    const retryResult = await log.appendEvents(mockGraphId, [failedEvent]);
    expect(retryResult.ok).toBe(true);

    const liveAfterRetry = unwrap(await log.getEvents(mockGraphId));
    expect(liveAfterRetry).toHaveLength(2);
    expect(assertDefined(liveAfterRetry[1]).eventId).toEqual(failedEvent.eventId);
    unwrap(await log.close());

    const reopenedAfterRetry = createSQLiteEventLog(persistence);
    unwrap(await reopenedAfterRetry.init());
    const persistedAfterRetry = unwrap(await reopenedAfterRetry.getEvents(mockGraphId));
    expect(persistedAfterRetry).toHaveLength(2);
    expect(assertDefined(persistedAfterRetry[1]).eventId).toEqual(failedEvent.eventId);
    unwrap(await reopenedAfterRetry.close());
  });

  it('serializes overlapping appendEvents so an older snapshot cannot overwrite a newer one', async () => {
    let storedBytes = null as Uint8Array | null;
    let writeCount = 0;
    let inFlightWrites = 0;
    let maxConcurrentWrites = 0;
    const firstWriteStarted = createDeferred();
    const releaseFirstWrite = createDeferred();

    const persistence: SQLitePersistence = {
      read: async () => storedBytes,
      write: async (data) => {
        writeCount += 1;
        inFlightWrites += 1;
        maxConcurrentWrites = Math.max(maxConcurrentWrites, inFlightWrites);
        const currentWrite = writeCount;
        if (currentWrite === 1) {
          firstWriteStarted.resolve(undefined);
          await releaseFirstWrite.promise;
        }
        storedBytes = data;
        inFlightWrites -= 1;
      },
    };

    const log = createSQLiteEventLog(persistence);
    unwrap(await log.init());

    const event1 = createEvent(1);
    const event2 = createEvent(2);

    const append1 = log.appendEvents(mockGraphId, [event1]);
    await firstWriteStarted.promise;

    // Start second append while first persistence.write is still held
    const append2 = log.appendEvents(mockGraphId, [event2]);

    // Give microtasks a chance to run; second write must not start yet
    await Promise.resolve();
    expect(writeCount).toBe(1);

    releaseFirstWrite.resolve(undefined);

    const [result1, result2] = await Promise.all([append1, append2]);
    expect(result1.ok).toBe(true);
    expect(result2.ok).toBe(true);
    expect(maxConcurrentWrites).toBe(1);
    expect(writeCount).toBe(2);

    const liveEvents = unwrap(await log.getEvents(mockGraphId));
    expect(liveEvents).toHaveLength(2);
    expect(assertDefined(liveEvents[0]).eventId).toEqual(event1.eventId);
    expect(assertDefined(liveEvents[1]).eventId).toEqual(event2.eventId);
    unwrap(await log.close());

    const reopenedLog = createSQLiteEventLog(persistence);
    unwrap(await reopenedLog.init());
    const replayed = unwrap(await reopenedLog.getEvents(mockGraphId));
    expect(replayed).toHaveLength(2);
    expect(assertDefined(replayed[0]).eventId).toEqual(event1.eventId);
    expect(assertDefined(replayed[1]).eventId).toEqual(event2.eventId);
    unwrap(await reopenedLog.close());
  });

  it('allows queued appendEvents to succeed when an earlier overlapping write rejects', async () => {
    let storedBytes = null as Uint8Array | null;
    let writeCount = 0;
    const firstWriteStarted = createDeferred();
    const releaseFirstWrite = createDeferred();

    const persistence: SQLitePersistence = {
      read: async () => storedBytes,
      write: async (data) => {
        writeCount += 1;
        if (writeCount === 1) {
          firstWriteStarted.resolve(undefined);
          await releaseFirstWrite.promise;
        }
        storedBytes = data;
      },
    };

    const log = createSQLiteEventLog(persistence);
    unwrap(await log.init());

    const event1 = createEvent(1);
    const event2 = createEvent(2);

    const append1 = log.appendEvents(mockGraphId, [event1]);
    await firstWriteStarted.promise;
    const append2 = log.appendEvents(mockGraphId, [event2]);

    releaseFirstWrite.reject(new Error('Transient write failure'));

    const [result1, result2] = await Promise.all([append1, append2]);
    expect(result1.ok).toBe(false);
    expect(result2.ok).toBe(true);

    const liveEvents = unwrap(await log.getEvents(mockGraphId));
    expect(liveEvents).toHaveLength(1);
    expect(assertDefined(liveEvents[0]).eventId).toEqual(event2.eventId);
    unwrap(await log.close());

    const reopenedLog = createSQLiteEventLog(persistence);
    unwrap(await reopenedLog.init());
    const replayed = unwrap(await reopenedLog.getEvents(mockGraphId));
    expect(replayed).toHaveLength(1);
    expect(assertDefined(replayed[0]).eventId).toEqual(event2.eventId);
    unwrap(await reopenedLog.close());
  });

  it('waits for in-flight appendEvents before closing and rejects subsequent appends', async () => {
    let storedBytes = null as Uint8Array | null;
    const writeStarted = createDeferred();
    const releaseWrite = createDeferred();

    const persistence: SQLitePersistence = {
      read: async () => storedBytes,
      write: async (data) => {
        writeStarted.resolve(undefined);
        await releaseWrite.promise;
        storedBytes = data;
      },
    };

    const log = createSQLiteEventLog(persistence);
    unwrap(await log.init());

    const event1 = createEvent(1);
    const event2 = createEvent(2);

    const appendPromise = log.appendEvents(mockGraphId, [event1]);
    await writeStarted.promise;

    const closePromise = log.close();
    const postCloseAppendPromise = log.appendEvents(mockGraphId, [event2]);

    releaseWrite.resolve(undefined);

    const [appendResult, closeResult, postCloseResult] = await Promise.all([
      appendPromise,
      closePromise,
      postCloseAppendPromise,
    ]);
    expect(appendResult.ok).toBe(true);
    expect(closeResult.ok).toBe(true);
    expect(postCloseResult.ok).toBe(false);

    const reopenedLog = createSQLiteEventLog(persistence);
    unwrap(await reopenedLog.init());
    const replayed = unwrap(await reopenedLog.getEvents(mockGraphId));
    expect(replayed).toHaveLength(1);
    expect(assertDefined(replayed[0]).eventId).toEqual(event1.eventId);
    unwrap(await reopenedLog.close());
  });
});

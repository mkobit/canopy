import type { Graph } from './graph';
import type { CommitSeq, EventId } from './identifiers';
import type { Result } from './result';
import type { Instant } from './temporal';
import type { EventLogStore } from './event-log';
import { createMergeState, mergeEvents, resolveEventCommitSeqs } from './incremental-projection';
import { createGraph } from './create-graph';
import { asGraphId, ZERO_COMMIT_SEQ } from './factories';
import { fromAsyncThrowable } from './result';

export type TimeTravelTarget =
  | Readonly<{ timestamp: Instant }>
  | Readonly<{ eventId: EventId }>
  | Readonly<{ commitSeq: CommitSeq }>;

/**
Returns the maximum possible UUIDv7 (lexicographically) for a given timestamp (ms precision).
Used to query events "up to and including" a timestamp.
*/
export function maxEventIdForTimestamp(timestamp: Instant): EventId {
  const epochMs = Temporal.Instant.from(timestamp).epochMilliseconds;
  const hex = epochMs.toString(16).padStart(12, '0');
  const part1 = hex.slice(0, 8);
  const part2 = hex.slice(8, 12);

  // UUIDv7 structure:
  // 0-8: unix_ts_ms (32)
  // 9-13: unix_ts_ms (16)
  // 14-18: ver (4) + rand_a (12) -> 7fff (max)
  // 19-23: var (2) + rand_b (62) -> variant 10xx (b) + fff...
  // 24-36: rand_b (rest) -> ffffffffffff

  return `${part1}-${part2}-7fff-bfff-ffffffffffff` as EventId;
}

/**
Increments a UUIDv7 string lexicographically by 1.
Used to transform an inclusive upper bound to an exclusive one.
*/
export function incrementEventId(eventId: EventId): EventId {
  const chars = eventId.toLowerCase().split('');
  const incrementIndex = chars.findLastIndex((char) => char !== '-' && char !== 'f');

  if (incrementIndex === -1) {
    // Overflow (should not happen for valid UUIDs in our lifetime)
    return eventId;
  }

  const incrementedChars = chars.map((char, index) => {
    if (char === '-') return '-';
    if (index < incrementIndex) return char;
    return index === incrementIndex ? (Number.parseInt(char, 16) + 1).toString(16) : '0';
  });

  return incrementedChars.join('') as EventId;
}

export interface GraphSnapshot {
  readonly graph: Graph;
  readonly commitSeq: CommitSeq;
  readonly entitySeqs: ReadonlyMap<string, CommitSeq>;
}

/**
Reconstructs the graph state and its effective `commitSeq` at a specific point
in time (`timestamp`, `eventId`, or `commitSeq`).
*/
export async function getGraphSnapshotAt(
  store: EventLogStore,
  graphId: string,
  target: TimeTravelTarget,
): Promise<Result<GraphSnapshot, Error>> {
  return fromAsyncThrowable(async () => {
    if ('commitSeq' in target) {
      const initialGraphResult = createGraph(asGraphId(graphId), 'graph');
      if (!initialGraphResult.ok) {
        throw initialGraphResult.error;
      }
      if (target.commitSeq === 0) {
        return {
          graph: initialGraphResult.value,
          commitSeq: ZERO_COMMIT_SEQ,
          entitySeqs: new Map(),
        };
      }

      const eventsResult = await store.getEvents(graphId);
      if (!eventsResult.ok) {
        throw eventsResult.error;
      }

      const resolved = resolveEventCommitSeqs(eventsResult.value, ZERO_COMMIT_SEQ);
      if (target.commitSeq > resolved.headCommitSeq) {
        throw new Error(
          `CommitSeq ${target.commitSeq} exceeds graph headCommitSeq ${resolved.headCommitSeq}`,
        );
      }

      const filtered = resolved.entries
        .filter((entry) => entry.commitSeq <= target.commitSeq)
        .map((entry) => entry.event);
      const merged = mergeEvents(createMergeState(), initialGraphResult.value, filtered);
      return {
        graph: merged.graph,
        commitSeq: target.commitSeq,
        entitySeqs: merged.state.entitySeqs,
      };
    }

    const beforeEventId =
      'eventId' in target
        ? incrementEventId(target.eventId)
        : maxEventIdForTimestamp(target.timestamp);

    // We fetch ALL events up to that point.
    const eventsResult = await store.getEvents(graphId, {
      before: beforeEventId,
    });

    if (!eventsResult.ok) {
      throw eventsResult.error;
    }

    const events = eventsResult.value;

    const initialGraphResult = createGraph(asGraphId(graphId), 'Reconstructed Graph');

    if (!initialGraphResult.ok) {
      throw initialGraphResult.error;
    }

    const initialGraph = initialGraphResult.value;
    const resolved = resolveEventCommitSeqs(events, ZERO_COMMIT_SEQ);
    const merged = mergeEvents(createMergeState(), initialGraph, events);

    return {
      graph: merged.graph,
      commitSeq: resolved.headCommitSeq,
      entitySeqs: merged.state.entitySeqs,
    };
  });
}

/**
Reconstructs the graph state at a specific point in time (timestamp, eventId, or commitSeq).

@param store The EventLogStore containing the history.
@param graphId The ID of the graph to reconstruct.
@param target The target point in time (timestamp, eventId, or commitSeq).
@returns The reconstructed Graph.
*/
export async function getGraphAt(
  store: EventLogStore,
  graphId: string,
  target: TimeTravelTarget,
): Promise<Result<Graph, Error>> {
  const snapshotResult = await getGraphSnapshotAt(store, graphId, target);
  return snapshotResult.ok ? { ok: true, value: snapshotResult.value.graph } : snapshotResult;
}

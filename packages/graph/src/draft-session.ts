import type { Graph } from './graph';
import type { GraphSession } from './graph-session';
import type { GraphEvent } from './events';
import type { EventId, NodeId } from './identifiers';
import type { Node } from './node';
import type { Result } from './result';
import { ok, err as error } from './result';
import { projectDraftOverlay, applyDraftEvents } from './incremental-projection';
import { applyEvent } from './projection';
import { validateBatch } from './batch-validation';
import { createBatchId } from './factories';
import { isSystemNodeId } from './system';
import { validateDefinitionDeletion, validateEdge, validateNode } from './validation';
import type { ValidationError } from './validation-types';

export type DraftConflictCategory = 'referential' | 'validation' | 'system-node';

export interface DraftConflict {
  readonly eventIndex: number;
  readonly eventId: EventId;
  readonly eventType: GraphEvent['type'];
  readonly category: DraftConflictCategory;
  readonly message: string;
  readonly errors: readonly ValidationError[];
}

export type DraftError =
  | Readonly<{ type: 'parent-not-found' }>
  | Readonly<{ type: 'unauthorized' }>
  | Readonly<{ type: 'invalid-event-format' }>
  | Readonly<{
      type: 'validation-failure';
      message: string;
      conflicts?: readonly DraftConflict[];
      errors?: readonly ValidationError[];
    }>
  | Readonly<{ type: 'concurrent-modification' }>
  | Readonly<{ type: 'storage-error'; message: string }>;

export type QueryError =
  | Readonly<{ type: 'invalid-query' }>
  | Readonly<{ type: 'node-not-found' }>
  | Readonly<{ type: 'access-denied' }>;

export interface DraftSession {
  /**
  Stages a batch of events onto the draft graph projection.
  */
  readonly applyEvents: (events: readonly GraphEvent[]) => Result<void, DraftError>;
  /**
  Commits staged events to the parent session if the parent revision matches.
  */
  readonly commit: (expectedParentRevision: string) => Promise<Result<void, DraftError>>;
  /**
  Re-evaluates staged events against the current parent graph revision.
  Returns the current parent revision if all staged events project and validate cleanly.
  */
  readonly rebase: () => Result<string, DraftError>;
  /**
  Inspects staged events against the current parent graph and returns any referential or validation conflicts.
  */
  readonly inspectConflicts: () => Result<readonly DraftConflict[], DraftError>;
  /**
  Discards the draft session.
  */
  readonly discard: () => Result<void, DraftError>;
  /**
  Gets the current revision of the parent graph.
  */
  readonly getParentRevision: () => Result<string, DraftError>;
  /**
  Fetches a single node from the combined projection.
  */
  readonly getNode: (id: NodeId) => Result<Node, QueryError>;
  /**
  Executes a search on the combined projection.
  */
  readonly queryNodes: (queryString: string) => Result<readonly Node[], QueryError>;
  /**
  Gets the current combined projected graph.
  */
  readonly graph: () => Graph;
}

interface ConflictInspectionState {
  readonly cursorGraph: Graph;
  readonly conflicts: readonly DraftConflict[];
}

function validateSingleEvent(
  previousGraph: Graph,
  nextGraph: Graph,
  event: GraphEvent,
): readonly ValidationError[] {
  switch (event.type) {
    case 'NodeCreated': {
      const node = nextGraph.nodes.get(event.id);
      return node ? validateNode(nextGraph, node, 'create', undefined).errors : [];
    }
    case 'NodePropertiesUpdated': {
      const node = nextGraph.nodes.get(event.id);
      return node
        ? validateNode(nextGraph, node, 'update', previousGraph.nodes.get(event.id)).errors
        : [];
    }
    case 'EdgeCreated': {
      const edge = nextGraph.edges.get(event.id);
      return edge ? validateEdge(nextGraph, edge, 'create').errors : [];
    }
    case 'EdgePropertiesUpdated': {
      const edge = nextGraph.edges.get(event.id);
      return edge ? validateEdge(nextGraph, edge, 'update').errors : [];
    }
    case 'NodeDeleted': {
      if (nextGraph.nodes.has(event.id) || isSystemNodeId(event.id)) {
        return [];
      }
      const previousNode = previousGraph.nodes.get(event.id);
      return previousNode
        ? validateDefinitionDeletion(
            nextGraph,
            event.id,
            previousNode.shape,
            previousNode.properties.get('entityKind'),
          )
        : [];
    }
    case 'EdgeDeleted':
    case 'ShapeMigrationRegistered':
    case 'ShapeMigrationSwapped':
    case 'WorkflowCompleted':
    case 'WorkflowStarted': {
      return [];
    }
  }
}

function inspectSingleEvent(
  state: ConflictInspectionState,
  event: GraphEvent,
  eventIndex: number,
): ConflictInspectionState {
  if (event.type === 'NodeDeleted' && isSystemNodeId(event.id)) {
    return {
      cursorGraph: state.cursorGraph,
      conflicts: [
        ...state.conflicts,
        {
          eventIndex,
          eventId: event.eventId,
          eventType: event.type,
          category: 'system-node',
          message: `Cannot delete system node: ${event.id}`,
          errors: [],
        },
      ],
    };
  }

  const applied = applyEvent(state.cursorGraph, event);
  if (!applied.ok) {
    return {
      cursorGraph: state.cursorGraph,
      conflicts: [
        ...state.conflicts,
        {
          eventIndex,
          eventId: event.eventId,
          eventType: event.type,
          category: 'referential',
          message: applied.error.message,
          errors: [],
        },
      ],
    };
  }

  const nextGraph = applied.value;
  const validationErrors = validateSingleEvent(state.cursorGraph, nextGraph, event);
  if (validationErrors.length > 0) {
    return {
      cursorGraph: nextGraph,
      conflicts: [
        ...state.conflicts,
        {
          eventIndex,
          eventId: event.eventId,
          eventType: event.type,
          category: 'validation',
          message: validationErrors.map((issue) => issue.message).join('; '),
          errors: validationErrors,
        },
      ],
    };
  }

  return {
    cursorGraph: nextGraph,
    conflicts: state.conflicts,
  };
}

function inspectEventsRecursively(
  state: ConflictInspectionState,
  stagedEvents: readonly GraphEvent[],
  eventIndex: number,
): ConflictInspectionState {
  const event = stagedEvents[eventIndex];
  return event
    ? inspectEventsRecursively(
        inspectSingleEvent(state, event, eventIndex),
        stagedEvents,
        eventIndex + 1,
      )
    : state;
}

function inspectStagedConflicts(
  parentGraph: Graph,
  stagedEvents: readonly GraphEvent[],
): readonly DraftConflict[] {
  if (stagedEvents.length === 0) {
    return [];
  }

  const cleanParentGraph: Graph = { ...parentGraph, _indexes: undefined };
  const batchValidation = validateBatch(cleanParentGraph, stagedEvents, createBatchId());
  if (batchValidation.ok) {
    return [];
  }

  const inspected = inspectEventsRecursively(
    { cursorGraph: cleanParentGraph, conflicts: [] },
    stagedEvents,
    0,
  );

  if (inspected.conflicts.length > 0) {
    return inspected.conflicts;
  }

  const fallbackEvent = stagedEvents[0];
  if (!fallbackEvent) {
    return [];
  }

  const batchError = batchValidation.error;
  return [
    {
      eventIndex: 0,
      eventId: fallbackEvent.eventId,
      eventType: fallbackEvent.type,
      category:
        batchError.kind === 'system-node'
          ? 'system-node'
          : batchError.kind === 'validation'
            ? 'validation'
            : 'referential',
      message: batchError.message,
      errors: batchError.kind === 'validation' ? batchError.errors : [],
    },
  ];
}

function matchesQuery(node: Node, query: string): boolean {
  if (node.id.toLowerCase().includes(query) || node.shape?.toLowerCase().includes(query)) {
    return true;
  }

  return node.properties.values().some((value) => {
    return (
      (typeof value === 'string' && value.toLowerCase().includes(query)) ||
      (Array.isArray(value) &&
        value.some((item) => typeof item === 'string' && item.toLowerCase().includes(query)))
    );
  });
}

function rebaseAgainstParent(
  parentGraph: Graph,
  stagedEvents: readonly GraphEvent[],
): Result<string, DraftError> {
  const conflicts = inspectStagedConflicts(parentGraph, stagedEvents);
  if (conflicts.length === 0) {
    return ok(parentGraph.revision);
  }
  const validationErrors = conflicts.flatMap((conflict) => conflict.errors);
  const message = conflicts.map((conflict) => conflict.message).join('; ');
  return error({
    type: 'validation-failure',
    message,
    conflicts,
    ...(validationErrors.length > 0 && { errors: validationErrors }),
  });
}

/**
Creates a new draft session overlaying a parent graph session.
*/
export function createDraftSession(parentSession: GraphSession): DraftSession {
  const stagedEventsCell = { current: [] as readonly GraphEvent[] };

  const graph = (): Graph => {
    const parentGraph = parentSession.graph();
    const result = projectDraftOverlay(parentGraph, stagedEventsCell.current);
    return result.ok ? result.value : parentGraph;
  };

  const applyEvents = (events: readonly GraphEvent[]): Result<void, DraftError> => {
    const parentGraph = parentSession.graph();
    const result = applyDraftEvents(parentGraph, stagedEventsCell.current, events);
    if (!result.ok) {
      return error({ type: 'validation-failure', message: result.error.message });
    }
    stagedEventsCell.current = result.value;
    return ok(undefined);
  };

  const commit = async (expectedParentRevision: string): Promise<Result<void, DraftError>> => {
    const parentGraph = parentSession.graph();
    const currentRevision = parentGraph.revision;
    if (currentRevision !== expectedParentRevision) {
      return error({ type: 'concurrent-modification' });
    }

    const commitResult = await parentSession.commit(stagedEventsCell.current);
    if (!commitResult.ok) {
      if (commitResult.error.kind === 'concurrency-conflict') {
        return error({ type: 'concurrent-modification' });
      }
      return error({
        type: commitResult.error.kind === 'storage' ? 'storage-error' : 'validation-failure',
        message: commitResult.error.message,
      });
    }

    stagedEventsCell.current = [];
    return ok(undefined);
  };

  const inspectConflicts = (): Result<readonly DraftConflict[], DraftError> => {
    const parentGraph = parentSession.graph();
    return ok(inspectStagedConflicts(parentGraph, stagedEventsCell.current));
  };

  const rebase = (): Result<string, DraftError> =>
    rebaseAgainstParent(parentSession.graph(), stagedEventsCell.current);

  const discard = (): Result<void, DraftError> => {
    stagedEventsCell.current = [];
    return ok(undefined);
  };

  const getParentRevision = (): Result<string, DraftError> => {
    const parentGraph = parentSession.graph();
    return ok(parentGraph.revision);
  };

  const getNode = (id: NodeId): Result<Node, QueryError> => {
    const currentGraph = graph();
    const node = currentGraph.nodes.get(id);
    return node ? ok(node) : error({ type: 'node-not-found' });
  };

  const queryNodes = (queryString: string): Result<readonly Node[], QueryError> => {
    const currentGraph = graph();
    const query = queryString.trim().toLowerCase();
    const nodes = [...currentGraph.nodes.values()];
    if (query === '') {
      return ok(nodes);
    }

    const matches = nodes.filter((node) => matchesQuery(node, query));

    return ok(matches);
  };

  return {
    applyEvents,
    commit,
    rebase,
    inspectConflicts,
    discard,
    getParentRevision,
    getNode,
    queryNodes,
    graph,
  };
}

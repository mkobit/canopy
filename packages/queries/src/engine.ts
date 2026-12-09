import type {
  Graph,
  Node,
  Edge,
  NodeId,
  QueryResult,
  PropertyValue,
  ReadModelPort,
  Result,
  ScalarValue,
} from '@canopy/graph';
import { ok, err, asShapeId, createIndexedReadModel } from '@canopy/graph';
import type {
  Query,
  Filter,
  Sort,
  QueryStep,
  EdgeHop,
  MatchCondition,
  ReachabilityCondition,
} from './model';
import { reduce, filter, unique, flatMap, map } from 'remeda';

type GraphItem = Node | Edge;

// Helper to accumulate results with error handling in reduce
interface Accumulator {
  readonly items: readonly GraphItem[];
  readonly isNodeContext: boolean;
  readonly error?: Error;
  readonly rows?: readonly Readonly<Record<string, unknown>>[];
}

export function executeQuery(graph: Graph, query: Query): Result<QueryResult, Error> {
  // We need to keep track of isNodeContext which changes based on steps.
  // reduce is suitable here.
  const initial: Accumulator = { items: [], isNodeContext: false };
  const readModel = createIndexedReadModel(graph);

  const result = reduce(
    query.steps,
    (accumulator, step: QueryStep): Accumulator => {
      if (accumulator.error) return accumulator; // Propagate error

      switch (step.kind) {
        case 'node-scan': {
          const scanShape = step.shape ?? step.type;
          return {
            items: scanShape ? scanNodesIndexed(readModel, graph, scanShape) : scanNodes(graph),
            isNodeContext: true,
          };
        }
        case 'edge-scan': {
          const scanShape = step.shape ?? step.type;
          return {
            items: scanEdges(graph, scanShape),
            isNodeContext: false,
          };
        }
        case 'filter': {
          return {
            ...accumulator,
            items: applyFilterIndexed(
              readModel,
              accumulator.items,
              accumulator.isNodeContext,
              step.predicate,
            ),
          };
        }
        case 'filter-match': {
          const resolver: NeighboursResolver = (nodeId, edgeShape, direction) =>
            readModel.neighbours(nodeId, edgeShape ? asShapeId(edgeShape) : undefined, direction);
          return {
            ...accumulator,
            items: applyMatchFilter(graph, accumulator.items, step.mode, step.conditions, resolver),
          };
        }
        case 'traversal': {
          if (!accumulator.isNodeContext) {
            return {
              ...accumulator,
              error: new Error('Traversal can only be performed on nodes.'),
            };
          }
          const edgeShape = step.shape ?? step.edgeType;
          return {
            items: traverseIndexed(
              readModel,
              graph,
              accumulator.items as readonly Node[],
              edgeShape,
              step.direction,
              step.maxDepth ?? 1,
            ),
            isNodeContext: true, // Traversal returns nodes
          };
        }
        case 'sort': {
          return { ...accumulator, items: applySort(accumulator.items, step.sort) };
        }
        case 'limit': {
          return { ...accumulator, items: accumulator.items.slice(0, step.limit) };
        }
        case 'project': {
          return { ...accumulator, rows: projectItems(accumulator.items, step.properties) };
        }
        default: {
          return accumulator;
        }
      }
    },
    initial,
  );

  return toQueryResult(result);
}

function toQueryResult(result: Accumulator): Result<QueryResult, Error> {
  if (result.error) {
    return err(result.error);
  }
  const baseResult = result.isNodeContext
    ? { nodes: result.items as readonly Node[], edges: [] }
    : { nodes: [], edges: result.items as readonly Edge[] };
  return ok(result.rows === undefined ? baseResult : { ...baseResult, rows: result.rows });
}

/**
Reference oracle for the scan-vs-index equivalence property test (design.md Decision 7):
identical step handling to `executeQuery`, but never consults the read model -- every step
scans `graph.nodes`/`graph.edges` directly. Deliberately a standalone copy of the reduce loop
rather than derived from `executeQuery`, so a bug shared by both wouldn't be masked; the two are
kept in lockstep only by the property test that compares their output on random graphs/queries.
*/
export function executeQueryScanOnly(graph: Graph, query: Query): Result<QueryResult, Error> {
  const initial: Accumulator = { items: [], isNodeContext: false };

  const result = reduce(
    query.steps,
    (accumulator, step: QueryStep): Accumulator => {
      if (accumulator.error) return accumulator;

      switch (step.kind) {
        case 'node-scan': {
          return { items: scanNodes(graph, step.shape ?? step.type), isNodeContext: true };
        }
        case 'edge-scan': {
          return { items: scanEdges(graph, step.shape ?? step.type), isNodeContext: false };
        }
        case 'filter': {
          return { ...accumulator, items: applyFilter(accumulator.items, step.predicate) };
        }
        case 'filter-match': {
          return {
            ...accumulator,
            items: applyMatchFilter(
              graph,
              accumulator.items,
              step.mode,
              step.conditions,
              (nodeId, edgeShape, direction) =>
                scanNodeNeighbourIds(graph, nodeId, edgeShape, direction),
            ),
          };
        }
        case 'traversal': {
          if (!accumulator.isNodeContext) {
            return {
              ...accumulator,
              error: new Error('Traversal can only be performed on nodes.'),
            };
          }
          return {
            items: traverse(
              graph,
              accumulator.items as readonly Node[],
              step.shape ?? step.edgeType,
              step.direction,
              step.maxDepth ?? 1,
            ),
            isNodeContext: true,
          };
        }
        case 'sort': {
          return { ...accumulator, items: applySort(accumulator.items, step.sort) };
        }
        case 'limit': {
          return { ...accumulator, items: accumulator.items.slice(0, step.limit) };
        }
        case 'project': {
          return { ...accumulator, rows: projectItems(accumulator.items, step.properties) };
        }
        default: {
          return accumulator;
        }
      }
    },
    initial,
  );

  if (result.error) {
    return err(result.error);
  }

  const baseResult = result.isNodeContext
    ? { nodes: result.items as readonly Node[], edges: [] }
    : { nodes: [], edges: result.items as readonly Edge[] };

  return ok(result.rows === undefined ? baseResult : { ...baseResult, rows: result.rows });
}

function scanNodes(graph: Graph, shape?: string): readonly Node[] {
  const nodes = [...graph.nodes.values()];
  return shape ? filter(nodes, (node) => node.shape === shape) : nodes;
}

/**
Resolves a `node-scan` by shape through the read model's type index instead of a full scan.
*/
function scanNodesIndexed(readModel: ReadModelPort, graph: Graph, shape: string): readonly Node[] {
  return resolveNodeIds(graph, readModel.typedNodeIds(asShapeId(shape)));
}

function scanEdges(graph: Graph, shape?: string): readonly Edge[] {
  const edges = [...graph.edges.values()];
  return shape ? filter(edges, (edge) => edge.shape === shape) : edges;
}

function resolveNodeIds(graph: Graph, ids: Iterable<NodeId>): readonly Node[] {
  return [...ids]
    .map((id) => graph.nodes.get(id))
    .filter((node): node is Node => node !== undefined);
}

/**
Resolves a `traversal` step through the read model's adjacency index instead of scanning every
edge once per hop. Semantically identical to `traverse` below (same per-node out/in/both union,
same edge-shape narrowing, same dedup-by-id), just sourced from the index.
*/
function traverseIndexed(
  readModel: ReadModelPort,
  graph: Graph,
  nodes: readonly Node[],
  edgeShape: string | undefined,
  direction: 'out' | 'in' | 'both',
  maxDepth = 1,
): readonly Node[] {
  const shapeId = edgeShape ? asShapeId(edgeShape) : undefined;
  if (maxDepth > 1) {
    return traverseMultiHop(graph, nodes, edgeShape, direction, maxDepth, (nodeId) =>
      readModel.neighbours(nodeId, shapeId, direction),
    );
  }
  const neighbourIds = new Set(
    flatMap(nodes, (node) => [...readModel.neighbours(node.id, shapeId, direction)]),
  );
  return resolveNodeIds(graph, neighbourIds);
}

type NeighboursResolver = (
  nodeId: NodeId,
  edgeShape: string | undefined,
  direction: 'out' | 'in' | 'both',
) => Iterable<NodeId>;

function projectItems(
  items: readonly GraphItem[],
  properties: readonly string[],
): readonly Readonly<Record<string, unknown>>[] {
  return map(items, (item) =>
    reduce(
      properties,
      (row, property) => ({ ...row, [property]: getItemFieldValue(item, property) }),
      {} as Readonly<Record<string, unknown>>,
    ),
  );
}

function scanNodeNeighbourIds(
  graph: Graph,
  nodeId: NodeId,
  edgeShape: string | undefined,
  direction: 'out' | 'in' | 'both',
): readonly NodeId[] {
  return unique(
    flatMap([...graph.edges.values()], (edge: Edge) => {
      if (edgeShape && edge.shape !== edgeShape) return [];
      const outMatch =
        (direction === 'out' || direction === 'both') &&
        edge.source === nodeId &&
        graph.nodes.has(edge.target);
      const inMatch =
        (direction === 'in' || direction === 'both') &&
        edge.target === nodeId &&
        graph.nodes.has(edge.source);
      return [...(outMatch ? [edge.target] : []), ...(inMatch ? [edge.source] : [])];
    }),
  );
}

function traverseMultiHop(
  graph: Graph,
  startNodes: readonly Node[],
  edgeShape: string | undefined,
  direction: 'out' | 'in' | 'both',
  maxDepth: number,
  neighboursOf: NeighboursResolver,
): readonly Node[] {
  const stepExpand = (
    depthRemaining: number,
    frontier: readonly NodeId[],
    expanded: ReadonlySet<NodeId>,
    found: ReadonlySet<NodeId>,
  ): ReadonlySet<NodeId> => {
    if (depthRemaining <= 0 || frontier.length === 0) return found;
    const nextExpanded = new Set([...expanded, ...frontier]);
    const nextNeighbours = unique(
      flatMap(frontier, (id) => [...neighboursOf(id, edgeShape, direction)]),
    );
    const nextFound = new Set([...found, ...nextNeighbours]);
    const nextFrontier = nextNeighbours.filter((id) => !nextExpanded.has(id));
    return stepExpand(depthRemaining - 1, nextFrontier, nextExpanded, nextFound);
  };
  const resultIds = stepExpand(
    Math.max(0, maxDepth),
    unique(startNodes.map((node) => node.id)),
    new Set<NodeId>(),
    new Set<NodeId>(),
  );
  return resolveNodeIds(graph, resultIds);
}

/**
Resolves an equality `filter` step on node items through the read model's property-equality
index, falling back to `applyFilter` for anything the index can't answer: non-`eq` operators,
edge items (only node properties are indexed), and values that aren't a plain scalar (`null`
and `ExternalReferenceValue` unwrap differently than they're indexed -- see `unwrapScalar`).
The index result is a narrowing pre-filter, not a final arbiter: `applyFilter` re-verifies every
candidate, so an index/scan serialization mismatch (e.g. `NaN` self-equality) can only produce a
false *negative* pre-filter, never a wrong final result.
*/
function applyFilterIndexed(
  readModel: ReadModelPort,
  items: readonly GraphItem[],
  isNodeContext: boolean,
  predicate: Filter,
): readonly GraphItem[] {
  if (
    !isNodeContext ||
    predicate.operator !== 'eq' ||
    predicate.property === 'id' ||
    predicate.property.startsWith('metadata.')
  ) {
    return applyFilter(items, predicate);
  }
  const { value } = predicate;
  if (predicate.property === 'shape' || predicate.property === 'type') {
    if (typeof value !== 'string') {
      return applyFilter(items, predicate);
    }
    const nodes = items as readonly Node[];
    const candidateIds = new Set(readModel.typedNodeIds(asShapeId(value)));
    const candidates = filter(nodes, (node) => candidateIds.has(node.id));
    return applyFilter(candidates, predicate);
  }
  if (typeof value !== 'string' && typeof value !== 'number' && typeof value !== 'boolean') {
    return applyFilter(items, predicate);
  }
  // isNodeContext guarantees `items` are Node[] here -- same invariant the 'traversal' case above
  // relies on when it casts accumulator.items to readonly Node[].
  const nodes = items as readonly Node[];
  const candidateIds = new Set(readModel.nodesWhereEquals(predicate.property, value));
  const candidates = filter(nodes, (node) => candidateIds.has(node.id));
  return applyFilter(candidates, predicate);
}

function getPredicateValue(item: GraphItem, property: string): unknown {
  if (property === 'id') return item.id;
  if (property === 'shape' || property === 'type') return item.shape;
  if (property === 'source' && 'source' in item) return item.source;
  if (property === 'target' && 'target' in item) return item.target;

  const propertyValue = item.properties.get(property);
  return propertyValue === undefined ? undefined : unwrapValue(propertyValue);
}

function matchesPredicate(item: GraphItem, predicate: Filter): boolean {
  const pValue = getPredicateValue(item, predicate.property);
  if (pValue === undefined) {
    return false;
  }

  const value = predicate.value;

  switch (predicate.operator) {
    case 'eq': {
      return pValue === value;
    }
    case 'neq': {
      return pValue !== value;
    }
    case 'gt': {
      return compare(pValue, value) > 0;
    }
    case 'gte': {
      return compare(pValue, value) >= 0;
    }
    case 'lt': {
      return compare(pValue, value) < 0;
    }
    case 'lte': {
      return compare(pValue, value) <= 0;
    }
    case 'contains': {
      return (
        (Array.isArray(pValue) && pValue.includes(value)) ||
        (typeof pValue === 'string' && pValue.includes(value as string))
      );
    }
    case 'starts-with': {
      return typeof pValue === 'string' && typeof value === 'string' && pValue.startsWith(value);
    }
    case 'ends-with': {
      return typeof pValue === 'string' && typeof value === 'string' && pValue.endsWith(value);
    }
    case 'exists': {
      return pValue !== undefined && pValue !== null;
    }
    default: {
      return false;
    }
  }
}

function applyFilter(items: readonly GraphItem[], predicate: Filter): readonly GraphItem[] {
  return filter(items, (item) => matchesPredicate(item, predicate));
}

function hopNeighbours(
  nodeId: NodeId,
  hops: readonly EdgeHop[],
  neighboursOf: NeighboursResolver,
): readonly NodeId[] {
  return unique(
    flatMap(hops, (hop) => [...neighboursOf(nodeId, hop.shape ?? hop.edgeType, hop.direction)]),
  );
}

function collectSeedWithPropagation(
  startId: NodeId,
  propagateAlong: readonly EdgeHop[] | undefined,
  maxDepth: number,
  neighboursOf: NeighboursResolver,
): readonly NodeId[] {
  if (!propagateAlong || propagateAlong.length === 0) return [startId];
  const recur = (
    depthRemaining: number,
    frontier: readonly NodeId[],
    visited: ReadonlySet<NodeId>,
  ): ReadonlySet<NodeId> => {
    if (depthRemaining <= 0 || frontier.length === 0) return visited;
    const nextIds = unique(
      flatMap(frontier, (id) => hopNeighbours(id, propagateAlong, neighboursOf)),
    ).filter((id) => !visited.has(id));
    return nextIds.length === 0
      ? visited
      : recur(depthRemaining - 1, nextIds, new Set([...visited, ...nextIds]));
  };
  return [...recur(maxDepth, [startId], new Set([startId]))];
}

function matchesAllPredicates(node: Node, predicates: readonly Filter[] | undefined): boolean {
  return !predicates || predicates.every((predicate) => matchesPredicate(node, predicate));
}

function hasReachableMatch(
  graph: Graph,
  startNode: Node,
  condition: ReachabilityCondition,
  neighboursOf: NeighboursResolver,
): boolean {
  const maxDepth = Math.max(1, condition.maxDepth ?? 32);
  const seeds = collectSeedWithPropagation(
    startNode.id,
    condition.propagateAlong,
    maxDepth,
    neighboursOf,
  );
  const firstHopIds = unique(
    flatMap(seeds, (id) => hopNeighbours(id, condition.edges, neighboursOf)),
  );

  const search = (
    depthRemaining: number,
    frontier: readonly NodeId[],
    visited: ReadonlySet<NodeId>,
  ): boolean => {
    if (frontier.length === 0) return false;
    const candidates = resolveNodeIds(graph, frontier);
    if (
      candidates.some((candidate) => matchesAllPredicates(candidate, condition.targetPredicates))
    ) {
      return true;
    }
    if (depthRemaining <= 1) return false;
    const nextVisited = new Set([...visited, ...frontier]);
    const expandable = candidates.filter((candidate) =>
      matchesAllPredicates(candidate, condition.viaPredicates),
    );
    const nextFrontier = unique(
      flatMap(expandable, (candidate) =>
        hopNeighbours(candidate.id, condition.edges, neighboursOf),
      ),
    ).filter((id) => !nextVisited.has(id));
    return search(depthRemaining - 1, nextFrontier, nextVisited);
  };

  return search(maxDepth, firstHopIds, new Set<NodeId>());
}

function matchesCondition(
  graph: Graph,
  item: GraphItem,
  condition: MatchCondition,
  neighboursOf: NeighboursResolver,
): boolean {
  switch (condition.kind) {
    case 'predicate': {
      return matchesPredicate(item, condition.predicate);
    }
    case 'not': {
      return !matchesCondition(graph, item, condition.condition, neighboursOf);
    }
    case 'group': {
      return condition.mode === 'all'
        ? condition.conditions.every((child) => matchesCondition(graph, item, child, neighboursOf))
        : condition.conditions.some((child) => matchesCondition(graph, item, child, neighboursOf));
    }
    case 'reachable': {
      if ('source' in item) return false;
      const matched = hasReachableMatch(graph, item, condition, neighboursOf);
      return condition.exists ? matched : !matched;
    }
    default: {
      return false;
    }
  }
}

function applyMatchFilter(
  graph: Graph,
  items: readonly GraphItem[],
  mode: 'all' | 'any',
  conditions: readonly MatchCondition[],
  neighboursOf: NeighboursResolver,
): readonly GraphItem[] {
  return filter(items, (item) =>
    mode === 'all'
      ? conditions.every((condition) => matchesCondition(graph, item, condition, neighboursOf))
      : conditions.some((condition) => matchesCondition(graph, item, condition, neighboursOf)),
  );
}

function traverse(
  graph: Graph,
  nodes: readonly Node[],
  edgeType: string | undefined,
  direction: 'out' | 'in' | 'both',
  maxDepth = 1,
): readonly Node[] {
  if (maxDepth > 1) {
    return traverseMultiHop(graph, nodes, edgeType, direction, maxDepth, (nodeId) =>
      scanNodeNeighbourIds(graph, nodeId, edgeType, direction),
    );
  }
  const nodeIds = new Set(nodes.map((n) => n.id));

  // Get all edges that match the criteria
  const edges = [...graph.edges.values()];

  return unique(
    flatMap(edges, (edge: Edge) => {
      if (edgeType && edge.shape !== edgeType) return [];

      const isSourceMatches = nodeIds.has(edge.source);
      const isTargetMatches = nodeIds.has(edge.target);

      const targetNode = graph.nodes.get(edge.target);
      const sourceNode = graph.nodes.get(edge.source);
      switch (direction) {
        case 'out': {
          return isSourceMatches && targetNode ? [targetNode] : [];
        }
        case 'in': {
          return isTargetMatches && sourceNode ? [sourceNode] : [];
        }
        case 'both': {
          return [
            ...(isSourceMatches && targetNode ? [targetNode] : []),
            ...(isTargetMatches && sourceNode ? [sourceNode] : []),
          ];
        }
        default: {
          return [];
        }
      }
    }),
  );
}

function getItemFieldValue(item: GraphItem, property: string): unknown {
  if (property === 'id') return item.id;
  if (property === 'shape' || property === 'type') return item.shape;
  if (property.startsWith('metadata.')) {
    const metaKey = property.slice('metadata.'.length) as keyof typeof item.metadata;
    return item.metadata[metaKey];
  }
  return unwrapValue(item.properties.get(property));
}

function applySort(items: readonly GraphItem[], sort: Sort): readonly GraphItem[] {
  return items.toSorted((a, b) => {
    const valueA = getItemFieldValue(a, sort.property);
    const valueB = getItemFieldValue(b, sort.property);

    if (valueA === valueB) return 0;
    if (valueA === undefined) return 1; // undefined last
    if (valueB === undefined) return -1;

    const comparison = compare(valueA, valueB);
    return sort.direction === 'asc' ? comparison : -comparison;
  });
}

function compare(a: unknown, b: unknown): number {
  if (typeof a === 'number' && typeof b === 'number') {
    return a < b ? -1 : a > b ? 1 : 0;
  }
  if (typeof a === 'string' && typeof b === 'string') {
    return a < b ? -1 : a > b ? 1 : 0;
  }
  if (typeof a === 'boolean' && typeof b === 'boolean') {
    return a === b ? 0 : a ? 1 : -1;
  }
  // Incomparable or mixed types treat as equal for sorting stability or specific ordering?
  // Let's rely on string representation fallback or just return 0
  return 0;
}

function unwrapValue(property: PropertyValue | undefined): unknown {
  if (property === undefined) return undefined;
  return Array.isArray(property)
    ? property.map(unwrapScalar)
    : // Explicitly tell TS that prop is ScalarValue here
      unwrapScalar(property as ScalarValue);
}

function unwrapScalar(scalar: ScalarValue): unknown {
  if (scalar === null) return undefined;
  if (typeof scalar === 'object') {
    // ExternalReferenceValue check
    return 'graph' in scalar && 'target' in scalar
      ? `${scalar.graph}://${scalar.target}`
      : // Any other object? No other objects in ScalarValue union.
        scalar;
  }
  return scalar;
}

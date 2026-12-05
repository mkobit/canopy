import type { NodeId, ShapeId } from './identifiers';
import type { Node } from './node';
import type { Edge } from './edge';
import type { PropertyValue } from './properties';
import { serializeScalarForIndex } from './scalars';
import type { ScalarValue } from './scalars';
import type { Graph } from './graph';
import type { GraphEvent } from './events';
import type { ReadModelPort } from './read-model';
import type { Result } from './result';
import { fromThrowable, ok, err as error } from './result';
import { SYSTEM_IDS, SYSTEM_EDGE_SHAPES } from './system';
import { asShapeId } from './factories';

/**
Pre-computed settings, view, and read-model indexes for O(1)/O(delta) lookup.

`typeIndex`, `adjacencyOut`, `adjacencyIn`, and `propertyEquality` back the `ReadModelPort`
(see `read-model.ts` and `createIndexedReadModel` below). They are populated by a full scan in
`buildGraphIndexes`, and kept correct across incremental merges by `incrementalUpdateIndexes`
(O(delta) per event -- see `updateReadModelIndexesForEvent`), called from both
`applyOneEvent` (`incremental-projection.ts`) and `applyEvent` (`projection.ts`) whenever
`graph._indexes` is already populated. No executor consumes them yet -- that's a separate,
follow-on change.
*/
export interface GraphIndexes {
  readonly settingsSchemas: ReadonlyMap<string, Node>; // key -> SettingsSchema node
  readonly userSettings: ReadonlyMap<string, PropertyValue>; // schemaNodeId\0scopeType\0scopeTarget -> parsed value (deeply frozen)
  readonly viewOverrides: ReadonlyMap<NodeId, Node>; // nodeId -> ViewDefinition node
  readonly defaultViews: ReadonlyMap<ShapeId, Node>; // shapeId -> ViewDefinition node
  readonly renderSelectors: ReadonlyMap<string, Node>; // target\0context -> winning ViewDefinition node
  readonly typeIndex: ReadonlyMap<ShapeId, ReadonlySet<NodeId>>; // shapeId -> node IDs of that shape (open nodes omitted)
  // nodeId -> (edgeShape | null) -> (neighbour node ID -> number of edges of that shape/direction contributing
  // that neighbour). Counted, not a plain Set: parallel edges (including self-loops) between the
  // same pair can independently come and go, so a neighbour must stay present until every
  // contributing edge is gone, not just the most recently deleted one.
  readonly adjacencyOut: ReadonlyMap<
    NodeId,
    ReadonlyMap<ShapeId | null, ReadonlyMap<NodeId, number>>
  >;
  readonly adjacencyIn: ReadonlyMap<
    NodeId,
    ReadonlyMap<ShapeId | null, ReadonlyMap<NodeId, number>>
  >;
  readonly propertyEquality: ReadonlyMap<string, ReadonlyMap<string, ReadonlySet<NodeId>>>; // property -> serialized scalar value -> node IDs
}

/**
Serializes a scalar property value into a map key that distinguishes values of different
runtime types (e.g. number `1` vs string `"1"`) that would otherwise collide once stringified.
Array-valued properties are never passed here -- see `nodesWhereEquals`.
*/
/**
`Array.isArray` alone does not narrow a `readonly T[]` union member reliably; wrap it in an explicit predicate.
*/
function isScalarValue(value: PropertyValue): value is ScalarValue {
  return !Array.isArray(value);
}

/**
Records `nodeId` under `propertyEquality[property][serializedValue]`, creating buckets as
needed. Arrays are never indexed -- see `nodesWhereEquals`. Extracted to its own function (with
its own early return) rather than an early `continue` in the caller's loop, since that loop is
itself nested inside the per-node scan in `buildGraphIndexes`.
*/
function indexNodeProperty(
  // eslint-disable-next-line functional/prefer-immutable-types
  propertyEquality: Map<string, Map<string, Set<NodeId>>>,
  nodeId: NodeId,
  property: string,
  value: PropertyValue,
  // eslint-disable-next-line functional/no-return-void
): void {
  if (!isScalarValue(value)) return;
  const valueKey = serializeScalarForIndex(value);
  const byProperty = propertyEquality.get(property) ?? new Map<string, Set<NodeId>>();
  const byValue = byProperty.get(valueKey) ?? new Set<NodeId>();

  byValue.add(nodeId);

  byProperty.set(valueKey, byValue);

  propertyEquality.set(property, byProperty);
}

/**
Increments `adjacency[nodeId][edgeShape][neighbourId]`'s edge count, creating buckets as needed.
A count (not a plain Set) because parallel edges between the same pair must each contribute
independently -- see the `GraphIndexes.adjacencyOut` doc comment.
*/
function addNeighbour(
  // eslint-disable-next-line functional/prefer-immutable-types
  adjacency: Map<NodeId, Map<ShapeId | null, Map<NodeId, number>>>,
  nodeId: NodeId,
  edgeShape: ShapeId | null,
  neighbourId: NodeId,
  // eslint-disable-next-line functional/no-return-void
): void {
  const byEdgeShape = adjacency.get(nodeId) ?? new Map<ShapeId | null, Map<NodeId, number>>();
  const bucket = byEdgeShape.get(edgeShape) ?? new Map<NodeId, number>();

  bucket.set(neighbourId, (bucket.get(neighbourId) ?? 0) + 1);

  byEdgeShape.set(edgeShape, bucket);

  adjacency.set(nodeId, byEdgeShape);
}

/**
Immutably adds `value` under `map[key]`, copying only the touched bucket and outer map.
*/
function addToSet<K>(
  map: ReadonlyMap<K, ReadonlySet<NodeId>>,
  key: K,
  value: NodeId,
): ReadonlyMap<K, ReadonlySet<NodeId>> {
  const bucket = new Set(map.get(key));

  bucket.add(value);
  const nextMap = new Map(map);

  nextMap.set(key, bucket);
  return nextMap;
}

/**
Immutably removes `value` from `map[key]`, dropping the bucket/key if it becomes empty.
*/
function removeFromSet<K>(
  map: ReadonlyMap<K, ReadonlySet<NodeId>>,
  key: K,
  value: NodeId,
): ReadonlyMap<K, ReadonlySet<NodeId>> {
  const bucket = map.get(key);
  if (!bucket || !bucket.has(value)) return map;
  const nextBucket = new Set(bucket);

  nextBucket.delete(value);
  const nextMap = new Map(map);
  if (nextBucket.size === 0) {
    nextMap.delete(key);
  } else {
    nextMap.set(key, nextBucket);
  }
  return nextMap;
}

/**
Immutably adds `value` under `map[key1][key2]`, copying only the touched path.
*/
function addToNestedSet<K1, K2>(
  map: ReadonlyMap<K1, ReadonlyMap<K2, ReadonlySet<NodeId>>>,
  key1: K1,
  key2: K2,
  value: NodeId,
): ReadonlyMap<K1, ReadonlyMap<K2, ReadonlySet<NodeId>>> {
  const inner = map.get(key1) ?? new Map<K2, ReadonlySet<NodeId>>();
  const nextInner = addToSet(inner, key2, value);
  const nextMap = new Map(map);

  nextMap.set(key1, nextInner);
  return nextMap;
}

/**
Immutably removes `value` from `map[key1][key2]`, dropping empty buckets/keys at both levels.
*/
function removeFromNestedSet<K1, K2>(
  map: ReadonlyMap<K1, ReadonlyMap<K2, ReadonlySet<NodeId>>>,
  key1: K1,
  key2: K2,
  value: NodeId,
): ReadonlyMap<K1, ReadonlyMap<K2, ReadonlySet<NodeId>>> {
  const inner = map.get(key1);
  if (!inner) return map;
  const nextInner = removeFromSet(inner, key2, value);
  if (nextInner === inner) return map;
  const nextMap = new Map(map);
  if (nextInner.size === 0) {
    nextMap.delete(key1);
  } else {
    nextMap.set(key1, nextInner);
  }
  return nextMap;
}

/**
Immutably increments `map[key1][key2][neighbour]`'s count by one, copying only the touched path.
Used for adjacency, where multiple parallel edges can each independently contribute the same
neighbour -- see the `GraphIndexes.adjacencyOut` doc comment.
*/
function incrementNestedCount<K1, K2>(
  map: ReadonlyMap<K1, ReadonlyMap<K2, ReadonlyMap<NodeId, number>>>,
  key1: K1,
  key2: K2,
  neighbour: NodeId,
): ReadonlyMap<K1, ReadonlyMap<K2, ReadonlyMap<NodeId, number>>> {
  const inner = map.get(key1) ?? new Map<K2, ReadonlyMap<NodeId, number>>();
  const bucket = inner.get(key2) ?? new Map<NodeId, number>();
  const nextBucket = new Map(bucket);

  nextBucket.set(neighbour, (nextBucket.get(neighbour) ?? 0) + 1);
  const nextInner = new Map(inner);

  nextInner.set(key2, nextBucket);
  const nextMap = new Map(map);

  nextMap.set(key1, nextInner);
  return nextMap;
}

/**
Immutably decrements `map[key1][key2][neighbour]`'s count by one, removing the neighbour and any
now-empty buckets/keys once the count reaches zero. Use this when exactly one contributing edge
is gone (`removeEdgeFromReadModelIndexes`); use `removeAllFromNestedCount` when every edge a
neighbour contributed is gone at once (node-deletion cascade).
*/
function decrementNestedCount<K1, K2>(
  map: ReadonlyMap<K1, ReadonlyMap<K2, ReadonlyMap<NodeId, number>>>,
  key1: K1,
  key2: K2,
  neighbour: NodeId,
): ReadonlyMap<K1, ReadonlyMap<K2, ReadonlyMap<NodeId, number>>> {
  const inner = map.get(key1);
  const bucket = inner?.get(key2);
  const count = bucket?.get(neighbour);
  if (!inner || !bucket || count === undefined) return map;
  const nextBucket = new Map(bucket);
  if (count <= 1) {
    nextBucket.delete(neighbour);
  } else {
    nextBucket.set(neighbour, count - 1);
  }
  const nextInner = new Map(inner);
  if (nextBucket.size === 0) {
    nextInner.delete(key2);
  } else {
    nextInner.set(key2, nextBucket);
  }
  const nextMap = new Map(map);
  if (nextInner.size === 0) {
    nextMap.delete(key1);
  } else {
    nextMap.set(key1, nextInner);
  }
  return nextMap;
}

/**
Immutably removes `map[key1][key2][neighbour]` entirely, regardless of its current count. Used
when cascading a node deletion: every edge that node contributed to a neighbour relationship is
gone at once, not just one of several, so the whole entry -- not one count -- must go.
*/
function removeAllFromNestedCount<K1, K2>(
  map: ReadonlyMap<K1, ReadonlyMap<K2, ReadonlyMap<NodeId, number>>>,
  key1: K1,
  key2: K2,
  neighbour: NodeId,
): ReadonlyMap<K1, ReadonlyMap<K2, ReadonlyMap<NodeId, number>>> {
  const inner = map.get(key1);
  const bucket = inner?.get(key2);
  if (!inner || !bucket || !bucket.has(neighbour)) return map;
  const nextBucket = new Map(bucket);

  nextBucket.delete(neighbour);
  const nextInner = new Map(inner);
  if (nextBucket.size === 0) {
    nextInner.delete(key2);
  } else {
    nextInner.set(key2, nextBucket);
  }
  const nextMap = new Map(map);
  if (nextInner.size === 0) {
    nextMap.delete(key1);
  } else {
    nextMap.set(key1, nextInner);
  }
  return nextMap;
}

/**
Recursively freezes an object to ensure absolute immutability of cached values.
*/
function deepFreeze<T>(object: T): T {
  if (object === null || typeof object !== 'object') {
    return object;
  }

  for (const value of Object.values(object)) {
    deepFreeze(value);
  }
  return Object.freeze(object);
}

/**
Orders `RENDER_SELECTOR` edges deterministically so the winning selector sorts first:
1. `priority` descending (default `0`)
2. `isDefault === true` first
3. `metadata.created` descending
4. `edge.id` descending
*/
function compareRenderSelectorEdges(a: Edge, b: Edge): number {
  const rawPriorityA = a.properties.get('priority');
  const rawPriorityB = b.properties.get('priority');
  const priorityA = typeof rawPriorityA === 'number' ? rawPriorityA : 0;
  const priorityB = typeof rawPriorityB === 'number' ? rawPriorityB : 0;
  if (priorityA !== priorityB) return priorityB - priorityA;

  const defaultA = a.properties.get('isDefault') === true;
  const defaultB = b.properties.get('isDefault') === true;
  if (defaultA !== defaultB) return defaultA ? -1 : 1;

  if (a.metadata.created > b.metadata.created) return -1;
  return a.metadata.created < b.metadata.created ? 1 : b.id.localeCompare(a.id);
}

/**
Builds the graph indexes from scratch using a single scan of the graph nodes and edges.
*/
// eslint-disable-next-line max-lines-per-function
export function buildGraphIndexes(graph: Graph): GraphIndexes {
  const settingsSchemas = new Map<string, Node>();
  const userSettings = new Map<string, PropertyValue>();
  const typeIndex = new Map<ShapeId, Set<NodeId>>();
  const propertyEquality = new Map<string, Map<string, Set<NodeId>>>();

  // 1. Scan nodes for SettingsSchema and UserSetting, and populate the type/property-equality
  //    read-model indexes (every node, not just settings-related ones).

  for (const node of graph.nodes.values()) {
    if (node.shape === SYSTEM_IDS.SETTINGS_SCHEMA) {
      const key = node.properties.get('key');
      if (typeof key === 'string') {
        settingsSchemas.set(key, node);
      }
    } else if (node.shape === SYSTEM_IDS.USER_SETTING) {
      const schemaId = node.properties.get('schemaId');
      const scopeType = node.properties.get('scopeType');
      const scopeTarget = node.properties.get('scopeTarget');
      const valueRaw = node.properties.get('value');

      if (typeof schemaId === 'string' && typeof scopeType === 'string') {
        const key = `${schemaId}\0${scopeType}\0${typeof scopeTarget === 'string' ? scopeTarget : ''}`;
        if (typeof valueRaw === 'string') {
          const result = fromThrowable(() => JSON.parse(valueRaw) as PropertyValue);
          if (result.ok) {
            userSettings.set(key, deepFreeze(result.value));
          }
        }
      }
    }

    if (node.shape !== undefined) {
      const typeBucket = typeIndex.get(node.shape) ?? new Set<NodeId>();
      typeBucket.add(node.id);
      typeIndex.set(node.shape, typeBucket);
    }

    for (const [property, value] of node.properties) {
      indexNodeProperty(propertyEquality, node.id, property, value);
    }
  }

  // 2. Scan edges for ViewOverride and DefaultView, and populate the adjacency read-model
  //    indexes (every edge, not just view-related ones).
  // eslint-disable-next-line functional/prefer-immutable-types
  const overrideEdges: Edge[] = [];
  // eslint-disable-next-line functional/prefer-immutable-types
  const defaultEdges: Edge[] = [];
  const bestRenderSelectorEdges = new Map<string, Edge>();
  const adjacencyOut = new Map<NodeId, Map<ShapeId | null, Map<NodeId, number>>>();
  const adjacencyIn = new Map<NodeId, Map<ShapeId | null, Map<NodeId, number>>>();

  for (const edge of graph.edges.values()) {
    if (edge.shape === SYSTEM_EDGE_SHAPES.VIEW_OVERRIDE) {
      overrideEdges.push(edge);
    }
    if (edge.shape === SYSTEM_EDGE_SHAPES.DEFAULT_VIEW) {
      defaultEdges.push(edge);
    }
    if (edge.shape === SYSTEM_EDGE_SHAPES.RENDER_SELECTOR) {
      const targetNode = graph.nodes.get(edge.target);
      if (targetNode?.shape === SYSTEM_IDS.VIEW_DEFINITION) {
        const rawContext = edge.properties.get('context');
        const context =
          typeof rawContext === 'string' && rawContext.length > 0 ? rawContext : 'default';
        const key = `${edge.source}\0${context}`;
        const current = bestRenderSelectorEdges.get(key);
        if (!current || compareRenderSelectorEdges(edge, current) < 0) {
          bestRenderSelectorEdges.set(key, edge);
        }
      }
    }

    const edgeShape = edge.shape ?? null;
    addNeighbour(adjacencyOut, edge.source, edgeShape, edge.target);
    addNeighbour(adjacencyIn, edge.target, edgeShape, edge.source);
  }

  // 3. Group and resolve view override edges deterministically
  const overridesBySource = Map.groupBy(overrideEdges, (edge) => edge.source);

  const viewOverrides = new Map<NodeId, Node>();

  for (const [source, list] of overridesBySource) {
    list.sort((a, b) => {
      if (a.metadata.created > b.metadata.created) return -1;
      return a.metadata.created < b.metadata.created ? 1 : b.id.localeCompare(a.id);
    });

    const matchingEdge = list.find((edge) => {
      const targetNode = graph.nodes.get(edge.target);
      return targetNode !== undefined && targetNode.shape === SYSTEM_IDS.VIEW_DEFINITION;
    });
    if (!matchingEdge) continue;
    const targetNode = graph.nodes.get(matchingEdge.target);
    if (targetNode) viewOverrides.set(source, targetNode);
  }

  // 4. Group and resolve default view edges deterministically
  const defaultsBySource = Map.groupBy(defaultEdges, (edge) => asShapeId(edge.source));

  const defaultViews = new Map<ShapeId, Node>();

  for (const [source, list] of defaultsBySource) {
    list.sort((a, b) => {
      if (a.metadata.created > b.metadata.created) return -1;
      return a.metadata.created < b.metadata.created ? 1 : b.id.localeCompare(a.id);
    });

    const matchingEdge = list.find((edge) => {
      const targetNode = graph.nodes.get(edge.target);
      return targetNode !== undefined && targetNode.shape === SYSTEM_IDS.VIEW_DEFINITION;
    });
    if (!matchingEdge) continue;
    const targetNode = graph.nodes.get(matchingEdge.target);
    if (targetNode) defaultViews.set(source, targetNode);
  }

  const renderSelectors = new Map<string, Node>();
  for (const [key, edge] of bestRenderSelectorEdges) {
    const targetNode = graph.nodes.get(edge.target);
    if (targetNode) {
      renderSelectors.set(key, targetNode);
    }
  }

  return {
    settingsSchemas,
    userSettings,
    viewOverrides,
    defaultViews,
    renderSelectors,
    typeIndex,
    adjacencyOut,
    adjacencyIn,
    propertyEquality,
  };
}

// Global WeakMap to store cached indexes for Graph references
const graphCache = new WeakMap<Graph, GraphIndexes>();

/**
Gets the pre-computed indexes for a graph, lazily building and caching them if needed.

Checks `graph._indexes` before falling back to a full rebuild: every graph produced by a merge
that started from an already-indexed graph carries incrementally-maintained indexes on this
field (see `incrementalUpdateIndexes`), even though it's a new object the `graphCache` WeakMap
has never seen. Skipping this check would silently discard that O(delta) maintenance and force
a full O(V+E) rebuild on the first read of every new graph snapshot.
*/
export function getGraphIndexes(graph: Graph): GraphIndexes {
  const cached = graphCache.get(graph);
  if (cached) {
    return cached;
  }
  if (graph._indexes) {
    graphCache.set(graph, graph._indexes);
    return graph._indexes;
  }
  const indexes = buildGraphIndexes(graph);
  graphCache.set(graph, indexes);

  (graph as { _indexes?: GraphIndexes | undefined })._indexes = indexes;
  return indexes;
}

const CONFIG_EDGE_SHAPES: ReadonlySet<ShapeId> = new Set([
  SYSTEM_EDGE_SHAPES.VIEW_OVERRIDE,
  SYSTEM_EDGE_SHAPES.DEFAULT_VIEW,
  SYSTEM_EDGE_SHAPES.RENDER_SELECTOR,
]);

function isConfigEdgeShape(shape: ShapeId | undefined): boolean {
  return shape !== undefined && CONFIG_EDGE_SHAPES.has(shape);
}

const CONFIG_NODE_SHAPES: ReadonlySet<ShapeId> = new Set([
  SYSTEM_IDS.SETTINGS_SCHEMA,
  SYSTEM_IDS.USER_SETTING,
  SYSTEM_IDS.VIEW_DEFINITION,
]);

function isConfigNodeShape(shape: ShapeId | undefined): boolean {
  return shape !== undefined && CONFIG_NODE_SHAPES.has(shape);
}

/**
Checks if an event modifies settings schema, user settings, view definitions, or view/render selector edges.
*/
function isConfigEvent(event: GraphEvent, previousGraph: Graph, nextGraph: Graph): boolean {
  switch (event.type) {
    case 'EdgeCreated': {
      return isConfigEdgeShape(event.shapeId);
    }
    case 'EdgeDeleted': {
      return isConfigEdgeShape(previousGraph.edges.get(event.id)?.shape);
    }
    case 'EdgePropertiesUpdated': {
      return isConfigEdgeShape(nextGraph.edges.get(event.id)?.shape);
    }
    case 'NodeCreated': {
      return isConfigNodeShape(event.shapeId);
    }
    case 'NodeDeleted': {
      return isConfigNodeShape(previousGraph.nodes.get(event.id)?.shape);
    }
    case 'NodePropertiesUpdated': {
      return isConfigNodeShape(nextGraph.nodes.get(event.id)?.shape);
    }
    case 'WorkflowStarted':
    case 'WorkflowCompleted':
    case 'ShapeMigrationRegistered': {
      return false;
    }
    case 'ShapeMigrationSwapped': {
      return true;
    }
  }
}

/**
Adds a newly-created node's shape (if shaped) and scalar properties to the read-model indexes.
*/
function addNodeToReadModelIndexes(indexes: GraphIndexes, node: Node): GraphIndexes {
  const typeIndex =
    node.shape === undefined ? indexes.typeIndex : addToSet(indexes.typeIndex, node.shape, node.id);

  let propertyEquality = indexes.propertyEquality;

  for (const [property, value] of node.properties) {
    if (isScalarValue(value)) {
      propertyEquality = addToNestedSet(
        propertyEquality,
        property,
        serializeScalarForIndex(value),
        node.id,
      );
    }
  }
  return { ...indexes, typeIndex, propertyEquality };
}

/**
Removes a deleted node's shape and scalar properties from the read-model indexes, and cascades
to every adjacency entry (both directions) touching it -- driven by the read-model's own prior
adjacency state, not by re-deriving which edges were removed from the event.
*/
function removeNodeFromReadModelIndexes(indexes: GraphIndexes, node: Node): GraphIndexes {
  const typeIndex =
    node.shape === undefined
      ? indexes.typeIndex
      : removeFromSet(indexes.typeIndex, node.shape, node.id);

  let propertyEquality = indexes.propertyEquality;

  for (const [property, value] of node.properties) {
    if (isScalarValue(value)) {
      propertyEquality = removeFromNestedSet(
        propertyEquality,
        property,
        serializeScalarForIndex(value),
        node.id,
      );
    }
  }

  let adjacencyOut = indexes.adjacencyOut;

  let adjacencyIn = indexes.adjacencyIn;
  const outBuckets =
    indexes.adjacencyOut.get(node.id) ?? new Map<ShapeId | null, ReadonlyMap<NodeId, number>>();

  for (const [edgeShape, targets] of outBuckets) {
    for (const target of targets.keys()) {
      adjacencyIn = removeAllFromNestedCount(adjacencyIn, target, edgeShape, node.id);
    }
  }
  const inBuckets =
    indexes.adjacencyIn.get(node.id) ?? new Map<ShapeId | null, ReadonlyMap<NodeId, number>>();

  for (const [edgeShape, sources] of inBuckets) {
    for (const source of sources.keys()) {
      adjacencyOut = removeAllFromNestedCount(adjacencyOut, source, edgeShape, node.id);
    }
  }
  const finalAdjacencyOut = new Map(adjacencyOut);

  finalAdjacencyOut.delete(node.id);
  const finalAdjacencyIn = new Map(adjacencyIn);

  finalAdjacencyIn.delete(node.id);

  return {
    ...indexes,
    typeIndex,
    propertyEquality,
    adjacencyOut: finalAdjacencyOut,
    adjacencyIn: finalAdjacencyIn,
  };
}

/**
Adds a newly-created edge's adjacency entries (incrementing, not just setting) in both directions.
*/
function addEdgeToReadModelIndexes(indexes: GraphIndexes, edge: Edge): GraphIndexes {
  const edgeShape = edge.shape ?? null;
  return {
    ...indexes,
    adjacencyOut: incrementNestedCount(indexes.adjacencyOut, edge.source, edgeShape, edge.target),
    adjacencyIn: incrementNestedCount(indexes.adjacencyIn, edge.target, edgeShape, edge.source),
  };
}

/**
Removes a deleted edge's adjacency entries (decrementing, not unconditionally clearing) in both
directions -- a parallel edge to the same neighbour, if any, keeps that neighbour present.
*/
function removeEdgeFromReadModelIndexes(indexes: GraphIndexes, edge: Edge): GraphIndexes {
  const edgeShape = edge.shape ?? null;
  return {
    ...indexes,
    adjacencyOut: decrementNestedCount(indexes.adjacencyOut, edge.source, edgeShape, edge.target),
    adjacencyIn: decrementNestedCount(indexes.adjacencyIn, edge.target, edgeShape, edge.source),
  };
}

/**
Moves a node's changed scalar properties between property-equality buckets by diffing the
before/after graph state for each changed key -- correct regardless of per-property LWW
granularity, since a key whose write lost is unchanged between `previousNode`/`nextNode` and is
naturally skipped.
*/
function updateNodePropertiesInReadModelIndexes(
  indexes: GraphIndexes,
  changes: ReadonlyMap<string, PropertyValue>,
  previousNode: Node,
  nextNode: Node,
): GraphIndexes {
  let propertyEquality = indexes.propertyEquality;

  for (const property of changes.keys()) {
    const oldValue = previousNode.properties.get(property);
    const newValue = nextNode.properties.get(property);
    const oldKey = oldValue !== undefined && isScalarValue(oldValue) ? oldValue : undefined;
    const newKey = newValue !== undefined && isScalarValue(newValue) ? newValue : undefined;
    const oldSerialized = oldKey === undefined ? undefined : serializeScalarForIndex(oldKey);
    const newSerialized = newKey === undefined ? undefined : serializeScalarForIndex(newKey);
    if (oldSerialized === newSerialized) continue; // unchanged, or this key's write lost LWW

    if (oldSerialized !== undefined) {
      propertyEquality = removeFromNestedSet(
        propertyEquality,
        property,
        oldSerialized,
        previousNode.id,
      );
    }
    if (newSerialized !== undefined) {
      propertyEquality = addToNestedSet(propertyEquality, property, newSerialized, nextNode.id);
    }
  }
  return { ...indexes, propertyEquality };
}

/**
Dispatches O(delta) read-model index maintenance for one applied (non-no-op, non-config) event.
*/
function updateReadModelIndexesForEvent(
  indexes: GraphIndexes,
  event: GraphEvent,
  previousGraph: Graph,
  nextGraph: Graph,
): GraphIndexes {
  switch (event.type) {
    case 'NodeCreated': {
      const node = nextGraph.nodes.get(event.id);
      return node ? addNodeToReadModelIndexes(indexes, node) : indexes;
    }
    case 'NodeDeleted': {
      const node = previousGraph.nodes.get(event.id);
      return node ? removeNodeFromReadModelIndexes(indexes, node) : indexes;
    }
    case 'EdgeCreated': {
      const edge = nextGraph.edges.get(event.id);
      return edge ? addEdgeToReadModelIndexes(indexes, edge) : indexes;
    }
    case 'EdgeDeleted': {
      const edge = previousGraph.edges.get(event.id);
      return edge ? removeEdgeFromReadModelIndexes(indexes, edge) : indexes;
    }
    case 'NodePropertiesUpdated': {
      const previousNode = previousGraph.nodes.get(event.id);
      const nextNode = nextGraph.nodes.get(event.id);
      return previousNode && nextNode
        ? updateNodePropertiesInReadModelIndexes(indexes, event.changes, previousNode, nextNode)
        : indexes;
    }
    case 'EdgePropertiesUpdated': {
      // Edge properties aren't part of any read-model index (only type/source/target/adjacency
      // are, and those are immutable on an edge).
      return indexes;
    }
    case 'WorkflowStarted':
    case 'WorkflowCompleted':
    case 'ShapeMigrationRegistered':
    case 'ShapeMigrationSwapped': {
      return indexes; // no graph-shape change (or handled via isConfigEvent rebuild)
    }
  }
}

/**
Incrementally updates the read model and config (settings/view) indexes for one applied event.
Config-mutating events still trigger a full rebuild (unchanged, rare); everything else is O(delta)
against the read-model indexes (type/adjacency/property-equality), or an O(1) passthrough for a
no-op event (detected via `previousGraph === nextGraph` reference equality -- every no-op branch
in `applyEvent`/`applyOneEventInternal` returns the input graph unchanged).
*/
export function incrementalUpdateIndexes(
  previousIndexes: GraphIndexes,
  event: GraphEvent,
  previousGraph: Graph,
  nextGraph: Graph,
): GraphIndexes {
  if (isConfigEvent(event, previousGraph, nextGraph)) {
    return buildGraphIndexes(nextGraph);
  }
  return previousGraph === nextGraph
    ? previousIndexes
    : updateReadModelIndexesForEvent(previousIndexes, event, previousGraph, nextGraph);
}

function collectNeighbours(
  adjacency: ReadonlyMap<NodeId, ReadonlyMap<ShapeId | null, ReadonlyMap<NodeId, number>>>,
  nodeId: NodeId,
  edgeShape: ShapeId | null | undefined,
): ReadonlySet<NodeId> {
  const byEdgeShape = adjacency.get(nodeId);
  if (!byEdgeShape) return new Set();
  if (edgeShape !== undefined) return new Set(byEdgeShape.get(edgeShape)?.keys());

  const combined = new Set<NodeId>();

  for (const bucket of byEdgeShape.values()) {
    for (const id of bucket.keys()) {
      combined.add(id);
    }
  }
  return combined;
}

/**
Creates a `ReadModelPort` backed by this graph's `GraphIndexes` (lazily built and cached via
`getGraphIndexes`, which reuses `graph._indexes` when a prior merge already maintained it
incrementally). `tryExecutePipeline` is intentionally omitted: no push-down implementation
exists yet.
*/
export function createIndexedReadModel(graph: Graph): ReadModelPort {
  return {
    typedNodeIds: (shape) => getGraphIndexes(graph).typeIndex.get(shape) ?? new Set(),
    neighbours: (nodeId, edgeShape, direction) => {
      const indexes = getGraphIndexes(graph);
      if (direction === 'out') return collectNeighbours(indexes.adjacencyOut, nodeId, edgeShape);
      if (direction === 'in') return collectNeighbours(indexes.adjacencyIn, nodeId, edgeShape);
      const out = collectNeighbours(indexes.adjacencyOut, nodeId, edgeShape);
      const inbound = collectNeighbours(indexes.adjacencyIn, nodeId, edgeShape);
      // Set#union/#intersection (ES2025) are unavailable under this project's "ES2024" tsconfig
      // lib target -- see tsconfig.base.json.
      // eslint-disable-next-line unicorn/prefer-set-methods
      return new Set([...out, ...inbound]);
    },
    nodesWhereEquals: (property, value, shape) => {
      if (!isScalarValue(value)) return new Set(); // arrays are never indexed
      const indexes = getGraphIndexes(graph);
      const matches = indexes.propertyEquality.get(property)?.get(serializeScalarForIndex(value));
      if (!matches) return new Set();
      if (shape === undefined) return matches;
      const typed = indexes.typeIndex.get(shape) ?? new Set();
      // eslint-disable-next-line unicorn/prefer-set-methods -- Set#intersection is ES2025, see above
      return new Set([...matches].filter((id) => typed.has(id)));
    },
    resolveRenderSelector: (target, context = 'default') => {
      const indexes = getGraphIndexes(graph);
      const exact = indexes.renderSelectors.get(`${target}\0${context}`);
      const candidate =
        exact ??
        (context === 'default' ? undefined : indexes.renderSelectors.get(`${target}\0default`));
      return candidate?.shape === SYSTEM_IDS.VIEW_DEFINITION ? candidate : undefined;
    },
  };
}

const compareMapKeys = (a: unknown, b: unknown): number => {
  if (a === b) return 0;
  if (a === null) return -1;
  return b === null ? 1 : String(a).localeCompare(String(b));
};

const tagMapKey = (key: unknown): string => (key === null ? 'null' : `s:${String(key)}`);

/**
Canonicalizes the read-model portion of `GraphIndexes` into a JSON string with sorted keys, so
two independently-constructed index sets (e.g. incrementally-maintained vs from-scratch) can be
compared for equal content regardless of Map/Set insertion order.
*/
function canonicalizeReadModelIndexes(indexes: GraphIndexes): string {
  const canonicalizeValue = (value: unknown): unknown => {
    if (value instanceof Map) {
      return [...value]
        .toSorted(([a], [b]) => compareMapKeys(a, b))
        .map(([key, nested]) => [tagMapKey(key), canonicalizeValue(nested)]);
    }
    return value instanceof Set
      ? [...value].map(String).toSorted((a, b) => a.localeCompare(b))
      : value;
  };
  return JSON.stringify(
    canonicalizeValue(
      new Map<string, unknown>([
        ['typeIndex', indexes.typeIndex],
        ['adjacencyOut', indexes.adjacencyOut],
        ['adjacencyIn', indexes.adjacencyIn],
        ['propertyEquality', indexes.propertyEquality],
        ['renderSelectors', indexes.renderSelectors],
      ]),
    ),
  );
}

/**
Dev-mode assertion: rebuilds the read-model indexes for `graph` from scratch and compares them
against `graph._indexes` (presumed incrementally-maintained), returning an error describing the
divergence if they disagree. Intended for use in tests and debug assertions, not the hot path.
*/
export function verifyIndexes(graph: Graph): Result<void, Error> {
  const current = graph._indexes;
  if (!current) {
    return error(
      new Error('verifyIndexes: graph has no _indexes to verify (call getGraphIndexes first)'),
    );
  }
  const rebuilt = buildGraphIndexes(graph);
  return canonicalizeReadModelIndexes(current) === canonicalizeReadModelIndexes(rebuilt)
    ? ok(undefined)
    : error(
        new Error(
          'verifyIndexes: incrementally-maintained read-model indexes diverged from a from-scratch rebuild',
        ),
      );
}

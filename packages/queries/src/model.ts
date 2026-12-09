export type Operator =
  'eq' | 'neq' | 'gt' | 'gte' | 'lt' | 'lte' | 'contains' | 'exists' | 'starts-with' | 'ends-with';

export interface Filter {
  readonly property: string;
  readonly operator: Operator;
  readonly value?: unknown; // Value to compare against
}

export interface Sort {
  readonly property: string;
  readonly direction: 'asc' | 'desc';
}

export interface Traversal {
  readonly edgeType?: string;
  readonly direction: 'out' | 'in' | 'both';
  readonly targetFilter?: NodeQuery; // Recursive filter on the target node
}

export interface EdgeHop {
  readonly shape?: string | undefined;
  readonly edgeType?: string | undefined;
  readonly direction: 'out' | 'in' | 'both';
}

export type ReachabilityCondition = Readonly<{
  kind: 'reachable';
  exists: boolean;
  propagateAlong?: readonly EdgeHop[] | undefined;
  edges: readonly EdgeHop[];
  viaPredicates?: readonly Filter[] | undefined;
  targetPredicates?: readonly Filter[] | undefined;
  maxDepth?: number | undefined;
}>;

export type MatchCondition =
  | Readonly<{ kind: 'predicate'; predicate: Filter }>
  | ReachabilityCondition
  | Readonly<{ kind: 'not'; condition: MatchCondition }>
  | Readonly<{
      kind: 'group';
      mode: 'all' | 'any';
      conditions: readonly MatchCondition[];
    }>;

// A step in the query pipeline
export type QueryStep =
  | Readonly<{ kind: 'node-scan'; shape?: string | undefined; type?: string | undefined }> // Start with nodes
  | Readonly<{ kind: 'edge-scan'; shape?: string | undefined; type?: string | undefined }> // Start with edges
  | Readonly<{ kind: 'filter'; predicate: Filter }> // Filter current set
  | Readonly<{
      kind: 'filter-match';
      mode: 'all' | 'any';
      conditions: readonly MatchCondition[];
    }> // Composable property and reachability filter
  | Readonly<{
      kind: 'traversal';
      shape?: string | undefined;
      edgeType?: string | undefined;
      direction: 'out' | 'in' | 'both';
      maxDepth?: number | undefined;
    }> // Map nodes to connected nodes
  | Readonly<{ kind: 'sort'; sort: Sort }>
  | Readonly<{ kind: 'limit'; limit: number }>
  | Readonly<{ kind: 'project'; properties: readonly string[] }>;

export interface Query {
  readonly steps: readonly QueryStep[];
}

// Specific query types for type safety in builder if needed,
// but the pipeline is generic.

// For "NodeQuery" and "EdgeQuery" requested in the prompt,
// we can think of them as Queries that result in Nodes or Edges.
export interface NodeQuery {
  readonly steps: readonly QueryStep[];
}

export interface EdgeQuery {
  readonly steps: readonly QueryStep[];
}

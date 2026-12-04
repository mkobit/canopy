import type {
  Graph,
  Node,
  NodeId,
  PropertyValue,
  ScalarValue,
  Result,
  DeviceId,
  BatchId,
} from '@canopy/graph';
import { executeQuery } from './engine';
import {
  asBatchId,
  createNodeId,
  createInstant,
  ok,
  err,
  fromThrowable,
  asNodeId,
  SYSTEM_IDS,
  isSystemNodeId,
  addNode,
  SYSTEM_DEVICE_ID,
} from '@canopy/graph';
import type { Query, Sort } from './model';
import { getQueryDefinition } from './stored';

export type ViewBindingKind =
  'standalone' | 'shape-bound' | 'open-node' | 'entity-bound' | 'query-bound';

export interface ViewDefinition {
  readonly name: string;
  readonly description?: string;
  readonly queryRef?: NodeId;
  readonly layout: string;
  readonly bindingKind?: ViewBindingKind;
  readonly rendererPluginRef?: string;
  readonly isHermetic?: boolean;
  readonly sort?: readonly Sort[];
  readonly groupBy?: string;
  readonly displayProperties?: readonly string[];
  readonly pageSize?: number;
}

export type SaveViewOptions = Readonly<{
  deviceId: DeviceId;
  batchId?: BatchId | string;
  migrationId?: string;
}>;

export interface ResolvedView {
  readonly definition: ViewDefinition;
  readonly query?: Query;
}

// Helper to return a scalar value directly
function scalar(value: string | number | boolean): ScalarValue {
  return value;
}

// Helper to create a reference value
function reference(target: NodeId): PropertyValue {
  return target;
}

// Helper to create a list property
function list(items: readonly string[]): PropertyValue {
  return items;
}

export function saveViewDefinition(
  graph: Graph,
  view: ViewDefinition,
  options: SaveViewOptions,
): Result<{ graph: Graph; nodeId: NodeId }, Error> {
  const nodeId = createNodeId();

  const nameValue = scalar(view.name);
  const layoutValue = scalar(view.layout);
  const descriptionValue = view.description ? scalar(view.description) : undefined;
  const sortValue =
    view.sort && view.sort.length > 0 ? scalar(JSON.stringify(view.sort)) : undefined;
  const groupByValue = view.groupBy ? scalar(view.groupBy) : undefined;
  const pageSizeValue = view.pageSize ? scalar(view.pageSize) : undefined;

  const bindingKindValue = view.bindingKind === undefined ? undefined : scalar(view.bindingKind);
  const rendererPluginReferenceValue =
    view.rendererPluginRef === undefined ? undefined : scalar(view.rendererPluginRef);
  const isHermeticValue = view.isHermetic === undefined ? undefined : scalar(view.isHermetic);

  const properties = new Map<string, PropertyValue>([
    ['name', nameValue],
    ['layout', layoutValue],
    ...(view.queryRef ? [['queryRef', reference(view.queryRef)] as const] : []),
    ...(bindingKindValue === undefined ? [] : [['bindingKind', bindingKindValue] as const]),
    ...(rendererPluginReferenceValue === undefined
      ? []
      : [['rendererPluginRef', rendererPluginReferenceValue] as const]),
    ...(isHermeticValue === undefined ? [] : [['isHermetic', isHermeticValue] as const]),
    ...(descriptionValue === undefined ? [] : [['description', descriptionValue] as const]),
    ...(sortValue === undefined ? [] : [['sort', sortValue] as const]),
    ...(groupByValue === undefined ? [] : [['groupBy', groupByValue] as const]),
    ...(view.displayProperties && view.displayProperties.length > 0
      ? [['displayProperties', list(view.displayProperties)] as const]
      : []),
    ...(pageSizeValue === undefined ? [] : [['pageSize', pageSizeValue] as const]),
  ]);

  const node: Node = {
    id: nodeId,
    shape: SYSTEM_IDS.VIEW_DEFINITION,
    properties,
    metadata: {
      created: createInstant(),
      modified: createInstant(),
      modifiedBy: SYSTEM_DEVICE_ID,
    },
  };

  const newGraphResult = addNode(graph, node, {
    deviceId: options.deviceId,
    ...(options.batchId !== undefined && { batchId: asBatchId(options.batchId) }),
    ...(options.migrationId !== undefined && { migrationId: options.migrationId }),
  });
  return newGraphResult.ok
    ? ok({ graph: newGraphResult.value.graph, nodeId })
    : err(newGraphResult.error);
}

const VALID_VIEW_BINDING_KINDS = new Set<string>([
  'standalone',
  'shape-bound',
  'open-node',
  'entity-bound',
  'query-bound',
]);

function isViewBindingKind(value: unknown): value is ViewBindingKind {
  return typeof value === 'string' && VALID_VIEW_BINDING_KINDS.has(value);
}

export function getViewDefinition(graph: Graph, nodeId: NodeId): Result<ViewDefinition, Error> {
  const node = graph.nodes.get(nodeId);
  if (!node) {
    return err(new Error(`View definition node ${nodeId} not found`));
  }

  if (node.shape !== SYSTEM_IDS.VIEW_DEFINITION) {
    return err(new Error(`Node ${nodeId} is not a View Definition`));
  }

  const nameProperty = node.properties.get('name');
  if (typeof nameProperty !== 'string') return err(new Error('Invalid view name'));

  const queryReferenceProperty = node.properties.get('queryRef');
  if (queryReferenceProperty !== undefined && typeof queryReferenceProperty !== 'string') {
    return err(new Error('Invalid view queryRef'));
  }

  const layoutProperty = node.properties.get('layout');
  if (typeof layoutProperty !== 'string') return err(new Error('Invalid view layout'));

  const description = node.properties.get('description');
  const bindingKindProperty = node.properties.get('bindingKind');
  const rendererPluginReferenceProperty = node.properties.get('rendererPluginRef');
  const isHermeticProperty = node.properties.get('isHermetic');
  const sortProperty = node.properties.get('sort');
  const groupBy = node.properties.get('groupBy');
  const displayProperties = node.properties.get('displayProperties');
  const pageSize = node.properties.get('pageSize');

  const sort: readonly Sort[] | undefined = (() => {
    if (typeof sortProperty === 'string') {
      const parsed = fromThrowable(() => JSON.parse(sortProperty) as readonly Sort[]);
      if (parsed.ok) return parsed.value;
    }
    return;
  })();

  const displayPropertiesList = Array.isArray(displayProperties)
    ? displayProperties
        .filter((index) => typeof index === 'string')
        .map((index) => index as string)
        .filter((s) => s !== '')
    : undefined;

  return ok({
    name: nameProperty,
    layout: layoutProperty,
    ...(queryReferenceProperty !== undefined && { queryRef: asNodeId(queryReferenceProperty) }),
    ...(isViewBindingKind(bindingKindProperty) && { bindingKind: bindingKindProperty }),
    ...(typeof rendererPluginReferenceProperty === 'string' && {
      rendererPluginRef: rendererPluginReferenceProperty,
    }),
    ...(typeof isHermeticProperty === 'boolean' && { isHermetic: isHermeticProperty }),
    ...(typeof description === 'string' && { description: description }),
    ...(sort && { sort }),
    ...(typeof groupBy === 'string' && { groupBy: groupBy }),
    ...(displayPropertiesList && { displayProperties: displayPropertiesList }),
    ...(typeof pageSize === 'number' && { pageSize: pageSize }),
  });
}

export function listViewDefinitions(graph: Graph): readonly Node[] {
  return [...graph.nodes.values()].filter((node) => node.shape === SYSTEM_IDS.VIEW_DEFINITION);
}

export function isSystemNode(node: Node): boolean {
  return isSystemNodeId(node.id);
}

export function executeView(
  graph: Graph,
  viewNodeId: NodeId,
): Result<Readonly<{ definition: ViewDefinition; nodes: readonly Node[] }>, Error> {
  const resolved = resolveView(graph, viewNodeId);
  if (!resolved.ok) return err(resolved.error);

  if (resolved.value.query === undefined) {
    return ok({ definition: resolved.value.definition, nodes: [] });
  }

  const queryResult = executeQuery(graph, resolved.value.query);
  if (!queryResult.ok) return err(queryResult.error);

  const nodes = queryResult.value.nodes.filter((node) => !isSystemNode(node));
  return ok({ definition: resolved.value.definition, nodes });
}

export function resolveView(graph: Graph, viewNodeId: NodeId): Result<ResolvedView, Error> {
  const viewDefinition = getViewDefinition(graph, viewNodeId);
  if (!viewDefinition.ok) return err(viewDefinition.error);

  if (!viewDefinition.value.queryRef) {
    return ok({ definition: viewDefinition.value });
  }

  const queryDefinition = getQueryDefinition(graph, viewDefinition.value.queryRef);
  if (!queryDefinition.ok) return err(queryDefinition.error);

  return ok({
    definition: viewDefinition.value,
    query: queryDefinition.value,
  });
}

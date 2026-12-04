import type { Graph, Node, NodeId, ShapeId, Namespace, Result } from '@canopy/graph';
import {
  SYSTEM_IDS,
  ok,
  err,
  asNodeId,
  createIndexedReadModel,
  getGraphIndexes,
} from '@canopy/graph';
import { resolveSetting } from './cascade';

/**
Resolves the ViewDefinition node for a given node using the 5-step resolution precedence.
*/
export function resolveViewDefinition(
  graph: Graph,
  nodeId: NodeId,
  nodeType: ShapeId | undefined,
  nodeNamespace: Namespace,
  context = 'default',
): Result<Node, Error> {
  const indexes = getGraphIndexes(graph);
  const readModel = createIndexedReadModel(graph);

  // 1. Node-level RenderSelector edge (context-aware with 'default' fallback).
  const nodeSelectorTarget = readModel.resolveRenderSelector(nodeId, context);
  if (nodeSelectorTarget) {
    return ok(nodeSelectorTarget);
  }

  // 2. Node-level VIEW_OVERRIDE edge.
  const overrideTarget = indexes.viewOverrides.get(nodeId);
  if (overrideTarget) {
    return ok(overrideTarget);
  }

  // 3. Settings cascade ('default-view') when it resolves to a ViewDefinition node.
  const resolvedSetting = resolveSetting(graph, 'default-view', nodeId, nodeType, nodeNamespace);
  if (typeof resolvedSetting === 'string') {
    const targetId = asNodeId(resolvedSetting);
    const settingNode = graph.nodes.get(targetId);
    if (settingNode && settingNode.shape === SYSTEM_IDS.VIEW_DEFINITION) {
      return ok(settingNode);
    }
  }

  // 4. Shape-level RenderSelector edge (context-aware with 'default' fallback).
  const shapeSelectorTarget =
    nodeType === undefined ? undefined : readModel.resolveRenderSelector(nodeType, context);
  if (shapeSelectorTarget) {
    return ok(shapeSelectorTarget);
  }

  // 5. Shape-level DEFAULT_VIEW edge.
  const defaultTarget = nodeType === undefined ? undefined : indexes.defaultViews.get(nodeType);
  return defaultTarget
    ? ok(defaultTarget)
    : err(new Error(`Could not resolve view definition for node: ${nodeId}`));
}

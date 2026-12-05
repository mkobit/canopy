import React, { useEffect, useMemo, useState } from 'react';
import { z } from 'zod';
import type { Graph, Node, NodeId, SystemRendererEntryPoint } from '@canopy/graph';
import {
  SYSTEM_IDS,
  SYSTEM_EDGE_SHAPES,
  getEdgesFrom,
  resolveNamespace,
  asNodeId,
  fromThrowable,
} from '@canopy/graph';
import type { CanopyV0Client, CanopyV0ResolveViewResponse } from '@canopy/graph-access';
import { intersectCapabilities } from '@canopy/plugin-host';
import { resolveViewDefinition } from '@canopy/settings';
import { useStorage } from '../../context/storage-context';
import { useGraph } from '../../context/graph-context';
import { nodeRecordToNode } from '../../context/projection-helpers';
import { MarkdownRenderer } from './markdown-renderer';
import { TextBlockRenderer } from './text-block-renderer';
import { CodeBlockRenderer } from './code-block-renderer';
import { RENDERER_REGISTRY } from './registry';
import { WasmRenderedBlock } from './wasm-rendered-block';
import { Tier2RenderedBlock } from './tier2-rendered-block';
import { resolveRenderGrant, useRenderGrants } from './render-grants';
import { resolveWasmRenderDispatch } from './render-tier';
import { GenericPropertyTableInspector } from './generic-property-table-inspector';
import { PluginPermissionPrompt } from '../permissions/plugin-permission-prompt';

export interface BlockRendererProperties {
  readonly node: Node;
  readonly graph: Graph;
  readonly depth?: number;
  readonly visited?: ReadonlySet<NodeId>;
  readonly client?: CanopyV0Client | null;
}

type ResolvedRenderer =
  | Readonly<{ kind: 'system'; content: React.ReactNode }>
  | Readonly<{
      kind: 'wasm';
      pluginNode: Node;
      rendererId: NodeId;
      viewDefinitionId: NodeId;
      grantToken: string;
    }>
  | Readonly<{
      kind: 'tier2';
      pluginNode: Node;
      rendererId: NodeId;
      viewDefinitionId: NodeId;
      guestId: string;
      token: string;
    }>
  | Readonly<{ kind: 'unavailable' }>
  | Readonly<{ kind: 'property-table' }>
  | null;

interface CachedViewResolution {
  readonly response: CanopyV0ResolveViewResponse;
  readonly fetchedPluginNode?: Node | undefined;
}

interface ResolveViewCache {
  readonly get: (key: string) => CachedViewResolution | undefined;
  readonly set: (key: string, value: CachedViewResolution) => void;
  readonly clear: () => void;
}

const createResolveViewCache = (): ResolveViewCache => {
  const entriesCell: React.RefObject<ReadonlyMap<string, CachedViewResolution>> = {
    current: new Map(),
  };
  return {
    get: (key) => entriesCell.current.get(key),
    set: (key, value) => {
      entriesCell.current = new Map([...entriesCell.current, [key, value]]);
    },
    clear: () => {
      entriesCell.current = new Map();
    },
  };
};

const resolveViewCache = createResolveViewCache();

export const clearResolveViewCacheForTest = (): void => {
  resolveViewCache.clear();
};

const manifestSchema = z.object({
  name: z.string().optional(),
  capabilities: z.array(z.string()),
});

const parseManifest = (
  pluginNode: Node,
): Readonly<{ name: string; capabilities: readonly string[] }> => {
  const raw = pluginNode.properties.get('manifest');
  if (typeof raw !== 'string') return { name: pluginNode.id, capabilities: [] };
  const decoded = fromThrowable<unknown>(() => JSON.parse(raw));
  if (!decoded.ok) return { name: pluginNode.id, capabilities: [] };
  const parsed = manifestSchema.safeParse(decoded.value);
  return parsed.success
    ? { name: parsed.data.name ?? pluginNode.id, capabilities: parsed.data.capabilities }
    : { name: pluginNode.id, capabilities: [] };
};

const resolveTier1GrantToken = (pluginNode: Node, graphId: string): string =>
  intersectCapabilities(
    parseManifest(pluginNode).capabilities,
    resolveRenderGrant(pluginNode, graphId),
  );

const isSystemRendererEntryPoint = (value: string): value is SystemRendererEntryPoint =>
  (['system:text', 'system:code', 'system:markdown'] as readonly string[]).includes(value);

function renderNativeFallback(node: Node): React.ReactNode {
  if (node.shape === undefined) {
    return <GenericPropertyTableInspector node={node} />;
  }
  switch (node.shape) {
    case SYSTEM_IDS.TYPE_TEXT_BLOCK: {
      return <TextBlockRenderer node={node} />;
    }
    case SYSTEM_IDS.TYPE_CODE_BLOCK: {
      return <CodeBlockRenderer node={node} />;
    }
    case SYSTEM_IDS.TYPE_MARKDOWN: {
      return <MarkdownRenderer node={node} />;
    }
    default: {
      return <GenericPropertyTableInspector node={node} />;
    }
  }
}

export function renderUnavailableInteractiveRenderer(): React.ReactNode {
  return (
    <div data-testid="renderer-unavailable" role="status">
      Interactive renderer unavailable
    </div>
  );
}

const buildWasmResolvedRenderer = (
  pluginNode: Node,
  rendererId: NodeId,
  viewDefinitionId: NodeId,
  graphId: string,
  rendererInactive: boolean,
): ResolvedRenderer => {
  const pluginInactive = pluginNode.properties.get('status') === 'inactive';
  const dispatch = resolveWasmRenderDispatch(pluginNode, graphId);
  if (dispatch.tier === 'tier2') {
    if (rendererInactive || pluginInactive) {
      return { kind: 'unavailable' };
    }
    return {
      kind: 'tier2',
      pluginNode,
      rendererId,
      viewDefinitionId,
      guestId: dispatch.guestId,
      token: dispatch.token,
    };
  }
  if (dispatch.tier === 'unavailable') {
    return { kind: 'unavailable' };
  }
  if (rendererInactive || pluginInactive) {
    return { kind: 'property-table' };
  }
  return {
    kind: 'wasm',
    pluginNode,
    rendererId,
    viewDefinitionId,
    grantToken: resolveTier1GrantToken(pluginNode, graphId),
  };
};

function resolveRendererLocal(node: Node, graph: Graph): ResolvedRenderer {
  const namespace = resolveNamespace(graph, node);
  const viewResult = resolveViewDefinition(graph, node.id, node.shape, namespace);
  if (!viewResult.ok) {
    return null;
  }
  const viewDefinitionNode = viewResult.value;
  const usesRendererEdges = getEdgesFrom(
    graph,
    viewDefinitionNode.id,
    SYSTEM_EDGE_SHAPES.USES_RENDERER,
  );
  const usesEdge = usesRendererEdges[0];
  if (!usesEdge) {
    return null;
  }
  const rendererId = usesEdge.target;
  const rendererNode = graph.nodes.get(rendererId);
  if (!rendererNode) {
    console.warn(`Renderer node not found: ${rendererId}`);
    return { kind: 'property-table' };
  }
  const entryPoint = rendererNode.properties.get('entryPoint');
  if (typeof entryPoint !== 'string') {
    return { kind: 'property-table' };
  }

  const rendererInactive = rendererNode.properties.get('status') === 'inactive';
  if (rendererNode.properties.get('rendererKind') === 'wasm') {
    const pluginNode = graph.nodes.get(asNodeId(entryPoint));
    if (!pluginNode) {
      console.warn(`WASM renderer plugin node not found: ${entryPoint}`);
      return { kind: 'property-table' };
    }
    return buildWasmResolvedRenderer(
      pluginNode,
      rendererId,
      viewDefinitionNode.id,
      graph.id,
      rendererInactive,
    );
  }

  if (rendererInactive || !isSystemRendererEntryPoint(entryPoint)) {
    return { kind: 'property-table' };
  }
  const rendererComponent = RENDERER_REGISTRY.get(entryPoint);
  if (!rendererComponent) {
    return { kind: 'property-table' };
  }
  return {
    kind: 'system',
    content: React.createElement(rendererComponent, {
      node,
      graph,
      config: viewDefinitionNode.properties,
    }),
  };
}

const resolveFromApiResponse = (
  node: Node,
  graph: Graph,
  cached: CachedViewResolution,
): ResolvedRenderer => {
  const { response, fetchedPluginNode } = cached;
  const viewNodeId = asNodeId(response.view.viewNodeId);
  const viewNode = graph.nodes.get(viewNodeId);

  if (response.view.rendererPluginRef !== undefined) {
    const pluginId = asNodeId(response.view.rendererPluginRef);
    const pluginNode = graph.nodes.get(pluginId) ?? fetchedPluginNode;
    if (!pluginNode) {
      return { kind: 'property-table' };
    }
    const usesEdges = getEdgesFrom(graph, viewNodeId, SYSTEM_EDGE_SHAPES.USES_RENDERER);
    const rendererId = usesEdges[0]?.target ?? pluginId;
    const rendererInactive = graph.nodes.get(rendererId)?.properties.get('status') === 'inactive';
    return buildWasmResolvedRenderer(
      pluginNode,
      rendererId,
      viewNodeId,
      graph.id,
      rendererInactive,
    );
  }

  if (isSystemRendererEntryPoint(response.leafRenderer)) {
    const rendererComponent = RENDERER_REGISTRY.get(response.leafRenderer);
    if (rendererComponent) {
      return {
        kind: 'system',
        content: React.createElement(rendererComponent, {
          node,
          graph,
          config: viewNode?.properties ?? new Map(),
        }),
      };
    }
  }

  return response.leafRenderer === 'property-table' ||
    response.leafRenderer === 'generic-property-table'
    ? { kind: 'property-table' }
    : null;
};

function renderResolvedContent(
  node: Node,
  graph: Graph,
  resolved: ResolvedRenderer,
): React.ReactNode {
  if (resolved === null) {
    return renderNativeFallback(node);
  }
  switch (resolved.kind) {
    case 'property-table': {
      return <GenericPropertyTableInspector node={node} />;
    }
    case 'wasm': {
      return (
        <WasmRenderedBlock
          node={node}
          graph={graph}
          pluginNode={resolved.pluginNode}
          rendererId={resolved.rendererId}
          viewDefinitionId={resolved.viewDefinitionId}
          grantToken={resolved.grantToken}
          fallback={renderNativeFallback(node)}
        />
      );
    }
    case 'tier2': {
      return (
        <Tier2RenderedBlock
          node={node}
          graph={graph}
          pluginNode={resolved.pluginNode}
          rendererId={resolved.rendererId}
          viewDefinitionId={resolved.viewDefinitionId}
          guestId={resolved.guestId}
          token={resolved.token}
          fallback={renderNativeFallback(node)}
        />
      );
    }
    case 'unavailable': {
      return renderUnavailableInteractiveRenderer();
    }
    case 'system': {
      return resolved.content;
    }
  }
}

const useResolvedView = (
  activeClient: CanopyV0Client | null,
  graph: Graph,
  node: Node,
  appliedCommitSeq: number,
  deviceId: ReturnType<typeof useStorage>['deviceId'],
): CachedViewResolution | undefined => {
  const viewContext = 'block';
  const targetKey = `${node.id}:${node.shape ?? ''}`;
  const cacheKey = `${graph.id}:${appliedCommitSeq}:${targetKey}:${viewContext}`;

  const [asyncResolution, setAsyncResolution] = useState<CachedViewResolution | undefined>();

  useEffect(() => {
    if (!activeClient || resolveViewCache.get(cacheKey) !== undefined) {
      return undefined;
    }

    const controller = new AbortController();
    const resolveAsync = async () => {
      const responseResult = await activeClient.views.resolveView(
        {
          graphId: graph.id,
          targetNodeId: node.id,
          ...(node.shape !== undefined && { targetShapeId: node.shape }),
          context: viewContext,
        },
        { signal: controller.signal },
      );

      if (controller.signal.aborted || !responseResult.ok) return;

      const response = responseResult.value;
      const pluginReference = response.view.rendererPluginRef;
      const fetchedPluginNode =
        pluginReference === undefined || graph.nodes.has(asNodeId(pluginReference))
          ? undefined
          : await activeClient.queries
              .queryNodes(
                { graphId: graph.id, nodeId: asNodeId(pluginReference) },
                { signal: controller.signal },
              )
              .then((queryResult) =>
                queryResult.ok && queryResult.value.nodes[0]
                  ? nodeRecordToNode(queryResult.value.nodes[0], deviceId)
                  : undefined,
              );

      if (controller.signal.aborted) return;

      const entry: CachedViewResolution = { response, fetchedPluginNode };
      resolveViewCache.set(cacheKey, entry);
      setAsyncResolution(entry);
    };

    void resolveAsync();
    return () => {
      controller.abort();
      return undefined;
    };
  }, [activeClient, cacheKey, deviceId, graph.id, graph.nodes, node.id, node.shape]);

  return resolveViewCache.get(cacheKey) ?? asyncResolution;
};

const getPromptPluginNode = (
  resolved: ResolvedRenderer,
  graphId: string,
  getDecision: (pluginNodeId: string, graphId?: string) => string | undefined,
) => {
  if (resolved === null || resolved.kind !== 'wasm') return undefined;
  const manifest = parseManifest(resolved.pluginNode);
  const wantsInteractive = manifest.capabilities.includes('render:interactive');
  const hasInteractiveGrant = resolveRenderGrant(resolved.pluginNode, graphId).includes(
    'render:interactive',
  );
  const decision = getDecision(resolved.pluginNode.id, graphId);
  return wantsInteractive && !hasInteractiveGrant && decision !== 'denied'
    ? { pluginNode: resolved.pluginNode, manifest }
    : undefined;
};

export const BlockRenderer: React.FC<BlockRendererProperties> = ({
  node,
  graph,
  depth = 0,
  visited = new Set<NodeId>(),
  client: propertyClient,
}) => {
  const { client: storageClient, deviceId } = useStorage();
  const { appliedCommitSeq } = useGraph();
  const { allowOnce, allowAlwaysForGraph, denyForGraph, getDecision } = useRenderGrants();

  const activeClient = propertyClient === undefined ? storageClient : propertyClient;
  const cachedResolution = useResolvedView(activeClient, graph, node, appliedCommitSeq, deviceId);

  const nextVisited = useMemo(() => {
    return new Set<NodeId>([...visited, node.id]);
  }, [visited, node.id]);

  const children = useMemo(() => {
    const childEdges = [...graph.edges.values()].filter(
      (edge) => edge.target === node.id && edge.shape === SYSTEM_EDGE_SHAPES.CHILD_OF,
    );

    const sortedEdges = childEdges.toSorted((a, b) => {
      const posA = String(a.properties.get('position') ?? '');
      const posB = String(b.properties.get('position') ?? '');
      return posA < posB ? -1 : posA > posB ? 1 : 0;
    });

    return sortedEdges
      .map((edge) => graph.nodes.get(edge.source))
      .filter((n): n is Node => n !== undefined);
  }, [graph, node.id]);

  if (visited.has(node.id)) {
    return (
      <div className="text-red-500 font-medium p-2 border border-red-200 bg-red-50 rounded">
        Cycle detected: {node.id}
      </div>
    );
  }

  const resolved: ResolvedRenderer = activeClient
    ? cachedResolution
      ? resolveFromApiResponse(node, graph, cachedResolution)
      : null
    : resolveRendererLocal(node, graph);

  const content = renderResolvedContent(node, graph, resolved);

  const promptPluginNode = getPromptPluginNode(resolved, graph.id, getDecision);

  const hasChildren = children.length > 0;

  return (
    <div className="flex flex-col mb-4">
      {cachedResolution?.response.cycleDetected && (
        <div
          data-testid="view-cycle-warning"
          role="alert"
          className="mb-2 px-3 py-1.5 text-xs text-amber-800 bg-amber-50 border border-amber-200 rounded"
        >
          View resolution detected a cycle and terminated at the fallback boundary.
        </div>
      )}
      {promptPluginNode && (
        <PluginPermissionPrompt
          pluginName={promptPluginNode.manifest.name}
          pluginId={promptPluginNode.pluginNode.id}
          graphId={graph.id}
          requestedCapabilities={promptPluginNode.manifest.capabilities}
          onAllowOnce={() =>
            allowOnce(promptPluginNode.pluginNode.id, 'render:interactive', graph.id)
          }
          onAllowAlways={() =>
            allowAlwaysForGraph(promptPluginNode.pluginNode.id, 'render:interactive', graph.id)
          }
          onDeny={() => denyForGraph(promptPluginNode.pluginNode.id, graph.id)}
        />
      )}
      <div className="w-full relative group">{content}</div>

      {hasChildren && (
        <div className="mt-2 ml-4 pl-4 border-l-2 border-gray-100 flex flex-col gap-2">
          {children.map((child) => (
            <BlockRenderer
              key={child.id}
              node={child}
              graph={graph}
              depth={depth + 1}
              visited={nextVisited}
              {...(propertyClient !== undefined && { client: propertyClient })}
            />
          ))}
        </div>
      )}
    </div>
  );
};

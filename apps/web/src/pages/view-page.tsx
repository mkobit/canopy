import type React from 'react';
import { useEffect, useMemo, useState } from 'react';
import { useParams, useNavigate } from 'react-router-dom';
import { useGraph } from '../context/graph-context';
import { useStorage } from '../context/storage-context';
import {
  buildProvenance,
  decodePropertyEntries,
  nodeRecordToNode,
} from '../context/projection-helpers';
import {
  BeadsWorkflowPanel,
  CardsLayout,
  DependencyLayout,
  KanbanLayout,
  ListLayout,
  TableLayout,
} from '../components';
import {
  asEdgeId,
  asInstant,
  asNodeId,
  asShapeId,
  err,
  ok,
  type Edge,
  type Graph,
  type Node,
  type Result,
} from '@canopy/graph';
import {
  BEADS_IDS,
  claimBeadsIssueCas,
  instantiateBeadsFormulaToMolecule,
  type CanopyV0EdgeRecord,
  type CanopyV0ResolveViewResponse,
} from '@canopy/graph-access';

interface ResolvedViewState {
  readonly response: CanopyV0ResolveViewResponse;
  readonly nodes: readonly Node[];
  readonly edges: readonly Edge[];
}

interface RenderLayoutOptions {
  readonly layout: string;
  readonly nodes: readonly Node[];
  readonly edges: readonly Edge[];
  readonly displayProperties: readonly string[] | undefined;
  readonly groupBy: string | undefined;
  readonly onNodeClick: (node: Node) => undefined;
  readonly onClaimNode?: ((node: Node) => undefined) | undefined;
}

const renderViewLayout = (options: RenderLayoutOptions) => {
  const { layout, nodes, edges, displayProperties, groupBy, onNodeClick, onClaimNode } = options;
  switch (layout) {
    case 'kanban': {
      return (
        <KanbanLayout
          nodes={nodes}
          {...(groupBy ? { groupBy } : {})}
          {...(displayProperties ? { displayProperties } : {})}
          onNodeClick={onNodeClick}
          {...(onClaimNode ? { onClaimNode } : {})}
        />
      );
    }
    case 'dependency':
    case 'graph': {
      return <DependencyLayout nodes={nodes} edges={edges} onNodeClick={onNodeClick} />;
    }
    case 'list': {
      return (
        <ListLayout nodes={nodes} {...(groupBy ? { groupBy } : {})} onNodeClick={onNodeClick} />
      );
    }
    case 'cards': {
      return <CardsLayout nodes={nodes} onNodeClick={onNodeClick} />;
    }
    default: {
      return (
        <TableLayout
          nodes={nodes}
          {...(displayProperties ? { displayProperties } : {})}
          onNodeClick={onNodeClick}
        />
      );
    }
  }
};

const edgeRecordToViewEdge = (
  record: CanopyV0EdgeRecord,
  graph: Graph,
  deviceId: ReturnType<typeof useStorage>['deviceId'],
): Edge => ({
  id: asEdgeId(record.edgeId),
  ...(record.shapeId !== undefined && { shape: asShapeId(record.shapeId) }),
  source: asNodeId(record.sourceNodeId),
  target: asNodeId(record.targetNodeId),
  properties: decodePropertyEntries(record.properties),
  metadata: {
    created: asInstant(graph.metadata.created),
    modified: asInstant(graph.metadata.modified),
    modifiedBy: deviceId,
  },
});

const collectGraphEdgesForNodes = (graph: Graph, nodes: readonly Node[]): readonly Edge[] => {
  const nodeIds = new Set(nodes.map((node) => node.id));
  return [...graph.edges.values()].filter(
    (edge) => nodeIds.has(edge.source) && nodeIds.has(edge.target),
  );
};

const useResolvedViewPage = (
  client: ReturnType<typeof useStorage>['client'],
  graph: ReturnType<typeof useGraph>['graph'],
  viewId: string | undefined,
  appliedCommitSeq: number,
  deviceId: ReturnType<typeof useStorage>['deviceId'],
) => {
  const [resolved, setResolved] = useState<ResolvedViewState | null>(null);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);

  useEffect(() => {
    if (!client || !graph || !viewId) {
      return undefined;
    }

    const controller = new AbortController();
    const loadView = async () => {
      const resolveResult = await client.views.resolveView(
        {
          graphId: graph.id,
          viewNodeId: asNodeId(viewId),
          consistency: { minCommitSeq: appliedCommitSeq },
        },
        { signal: controller.signal },
      );

      if (controller.signal.aborted) return;

      if (!resolveResult.ok) {
        setErrorMessage(resolveResult.error.message);
        setResolved(null);
        return;
      }

      const viewResponse = resolveResult.value;
      const queryNodes = viewResponse.view.queryNodeId
        ? await client.queries.executeStoredQuery(
            {
              graphId: graph.id,
              queryNodeId: viewResponse.view.queryNodeId,
              consistency: { minCommitSeq: viewResponse.appliedCommitSeq },
            },
            { signal: controller.signal },
          )
        : undefined;

      if (controller.signal.aborted) return;

      const rawRecords = queryNodes && queryNodes.ok ? queryNodes.value.nodes : viewResponse.nodes;
      const resolvedNodes = rawRecords.map((record) => nodeRecordToNode(record, deviceId));
      const resolvedEdges =
        viewResponse.edges && viewResponse.edges.length > 0
          ? viewResponse.edges.map((edgeRecord) =>
              edgeRecordToViewEdge(edgeRecord, graph, deviceId),
            )
          : collectGraphEdgesForNodes(graph, resolvedNodes);

      setResolved({
        response: viewResponse,
        nodes: resolvedNodes,
        edges: resolvedEdges,
      });
      setErrorMessage(null);
    };

    void loadView();
    return () => {
      controller.abort();
      return undefined;
    };
  }, [appliedCommitSeq, client, deviceId, graph, viewId]);

  return { resolved, errorMessage };
};

const ViewPageHeader: React.FC<
  Readonly<{
    name: string;
    description: string | undefined;
    nodeCount: number;
    cycleDetected: boolean;
  }>
> = ({ name, description, nodeCount, cycleDetected }) => (
  <div className="px-6 py-4 border-b border-gray-200 bg-white shrink-0">
    <h2 className="text-lg font-semibold text-gray-900">{name}</h2>
    {description && <p className="text-sm text-gray-500 mt-0.5">{description}</p>}
    <p className="text-xs text-gray-400 mt-1">
      {nodeCount} node{nodeCount === 1 ? '' : 's'}
    </p>
    {cycleDetected && (
      <div
        data-testid="view-cycle-warning"
        role="alert"
        className="mt-2 px-3 py-1.5 text-xs text-amber-800 bg-amber-50 border border-amber-200 rounded"
      >
        View resolution detected a cycle and terminated at the fallback boundary.
      </div>
    )}
  </div>
);

const readViewDisplayMetadata = (graph: Graph, resolved: ResolvedViewState) => {
  const { view } = resolved.response;
  const viewNode = graph.nodes.get(asNodeId(view.viewNodeId));
  const rawDescription = viewNode?.properties.get('description');
  const rawDisplayProperties = viewNode?.properties.get('displayProperties');
  const fallbackDisplayProperties = Array.isArray(rawDisplayProperties)
    ? rawDisplayProperties.filter((item): item is string => typeof item === 'string')
    : undefined;
  const rawGroupBy = viewNode?.properties.get('groupBy');
  return {
    description: typeof rawDescription === 'string' ? rawDescription : undefined,
    displayProperties: view.displayProperties ?? fallbackDisplayProperties,
    groupBy: view.groupBy ?? (typeof rawGroupBy === 'string' ? rawGroupBy : undefined),
  };
};

const useBeadsViewActions = (
  client: ReturnType<typeof useStorage>['client'],
  graph: Graph | null,
  principalId: ReturnType<typeof useStorage>['principalId'],
  deviceId: ReturnType<typeof useStorage>['deviceId'],
  refreshGraph: ReturnType<typeof useGraph>['refreshGraph'],
) => {
  const [actionPending, setActionPending] = useState(false);
  const [actionStatus, setActionStatus] = useState<string | undefined>(undefined);
  const [actionError, setActionError] = useState<string | undefined>(undefined);

  const runBeadsAction = (
    action: () => Promise<Result<number, Error>>,
    successText: (seq: number) => string,
  ) => {
    const executeAction = async () => {
      setActionPending(true);
      setActionError(undefined);
      setActionStatus(undefined);
      const outcome = await action();
      if (!outcome.ok) {
        setActionError(outcome.error.message);
        setActionPending(false);
        return;
      }
      await refreshGraph(outcome.value);
      setActionStatus(successText(outcome.value));
      setActionPending(false);
    };
    void executeAction();
    return undefined;
  };

  const handleClaimNode = (node: Node) => {
    if (!client || !graph) return undefined;
    return runBeadsAction(
      async () => {
        const claimed = await claimBeadsIssueCas(client, {
          graphId: graph.id,
          issueNodeId: node.id,
          provenance: buildProvenance(principalId, deviceId),
        });
        return claimed.ok ? ok(claimed.value.commitSeq) : err(new Error(claimed.error.message));
      },
      (commitSeq) => `Claimed ${node.id} at seq=${commitSeq}`,
    );
  };

  const handlePourFormula = (formulaId: string, variables: Readonly<Record<string, string>>) => {
    if (!client || !graph) return undefined;
    return runBeadsAction(
      async () => {
        const poured = await instantiateBeadsFormulaToMolecule(client, {
          graphId: graph.id,
          formulaNodeId: formulaId,
          variables,
          provenance: buildProvenance(principalId, deviceId),
        });
        return poured.ok ? ok(poured.value.commitSeq) : err(new Error(poured.error.message));
      },
      (commitSeq) => `Poured molecule from ${formulaId} at seq=${commitSeq}`,
    );
  };

  return { actionPending, actionStatus, actionError, handleClaimNode, handlePourFormula };
};

export const ViewPage = () => {
  const { viewId, graphId } = useParams<Readonly<{ viewId: string; graphId: string }>>();
  const { graph, appliedCommitSeq, refreshGraph } = useGraph();
  const { client, deviceId, principalId } = useStorage();
  const navigate = useNavigate();
  const { actionPending, actionStatus, actionError, handleClaimNode, handlePourFormula } =
    useBeadsViewActions(client, graph, principalId, deviceId, refreshGraph);

  const { resolved, errorMessage } = useResolvedViewPage(
    client,
    graph,
    viewId,
    appliedCommitSeq,
    deviceId,
  );

  const formulas = useMemo(
    () =>
      graph
        ? [...graph.nodes.values()].filter((node) => node.shape === BEADS_IDS.SHAPE_FORMULA)
        : [],
    [graph],
  );

  if (!graph || !viewId) {
    return <div className="p-8 text-center text-gray-500">No graph loaded.</div>;
  }

  if (errorMessage !== null) {
    return <div className="p-8 text-center text-red-500">Error: {errorMessage}</div>;
  }

  if (!resolved) {
    return <div className="p-8 text-center text-gray-400">Loading view…</div>;
  }

  const handleNodeClick = (node: Node) => {
    navigate(`/graph/${graphId}/node/${node.id}`);
    return undefined;
  };

  const { view, cycleDetected } = resolved.response;
  const metadata = readViewDisplayMetadata(graph, resolved);
  const isBeadsView =
    viewId.startsWith('beads:') || view.layout === 'kanban' || view.layout === 'dependency';

  return (
    <div className="flex flex-col h-full overflow-hidden">
      <ViewPageHeader
        name={view.name}
        description={metadata.description}
        nodeCount={resolved.nodes.length}
        cycleDetected={cycleDetected}
      />

      {isBeadsView && formulas.length > 0 && (
        <BeadsWorkflowPanel
          formulas={formulas}
          isPending={actionPending}
          statusMessage={actionStatus}
          errorMessage={actionError}
          onPourFormula={handlePourFormula}
        />
      )}

      {(!isBeadsView || formulas.length === 0) && actionError !== undefined && (
        <div
          role="alert"
          className="px-6 py-2 text-xs text-red-700 bg-red-50 border-b border-red-200"
        >
          {actionError}
        </div>
      )}

      <div className="flex-1 overflow-y-auto">
        {renderViewLayout({
          layout: view.layout,
          nodes: resolved.nodes,
          edges: resolved.edges,
          displayProperties: metadata.displayProperties,
          groupBy: metadata.groupBy,
          onNodeClick: handleNodeClick,
          onClaimNode: client ? handleClaimNode : undefined,
        })}
      </div>
    </div>
  );
};

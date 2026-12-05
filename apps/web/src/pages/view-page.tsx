import React, { useEffect, useState } from 'react';
import { useParams, useNavigate } from 'react-router-dom';
import { useGraph } from '../context/graph-context';
import { useStorage } from '../context/storage-context';
import { nodeRecordToNode } from '../context/projection-helpers';
import { TableLayout, ListLayout, CardsLayout } from '../components';
import { asNodeId } from '@canopy/graph';
import type { Node } from '@canopy/graph';
import type { CanopyV0ResolveViewResponse } from '@canopy/graph-access';

interface ResolvedViewState {
  readonly response: CanopyV0ResolveViewResponse;
  readonly nodes: readonly Node[];
}

const renderViewLayout = (
  layout: string,
  nodes: readonly Node[],
  displayProperties: readonly string[] | undefined,
  groupBy: string | undefined,
  onNodeClick: (node: Node) => undefined,
) => {
  switch (layout) {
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

      setResolved({
        response: viewResponse,
        nodes: rawRecords.map((record) => nodeRecordToNode(record, deviceId)),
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

export const ViewPage = () => {
  const { viewId, graphId } = useParams<Readonly<{ viewId: string; graphId: string }>>();
  const { graph, appliedCommitSeq } = useGraph();
  const { client, deviceId } = useStorage();
  const navigate = useNavigate();
  const { resolved, errorMessage } = useResolvedViewPage(
    client,
    graph,
    viewId,
    appliedCommitSeq,
    deviceId,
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
  const viewNode = graph.nodes.get(asNodeId(view.viewNodeId));
  const rawDescription = viewNode?.properties.get('description');
  const description = typeof rawDescription === 'string' ? rawDescription : undefined;
  const rawDisplayProperties = viewNode?.properties.get('displayProperties');
  const displayProperties = Array.isArray(rawDisplayProperties)
    ? rawDisplayProperties.filter((item): item is string => typeof item === 'string')
    : undefined;
  const rawGroupBy = viewNode?.properties.get('groupBy');
  const groupBy = typeof rawGroupBy === 'string' ? rawGroupBy : undefined;

  return (
    <div className="flex flex-col h-full overflow-hidden">
      <div className="px-6 py-4 border-b border-gray-200 bg-white shrink-0">
        <h2 className="text-lg font-semibold text-gray-900">{view.name}</h2>
        {description && <p className="text-sm text-gray-500 mt-0.5">{description}</p>}
        <p className="text-xs text-gray-400 mt-1">
          {resolved.nodes.length} node{resolved.nodes.length === 1 ? '' : 's'}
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
      <div className="flex-1 overflow-y-auto">
        {renderViewLayout(view.layout, resolved.nodes, displayProperties, groupBy, handleNodeClick)}
      </div>
    </div>
  );
};

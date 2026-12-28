import type React from 'react';
import type { Edge, Node } from '@canopy/graph';

export interface DependencyLayoutData {
  readonly nodes: readonly Node[];
  readonly edges: readonly Edge[];
}

export interface DependencyLayoutEvents {
  readonly onNodeClick: (node: Node) => unknown;
}

export type DependencyLayoutProperties = DependencyLayoutData & DependencyLayoutEvents;

const shortShapeLabel = (shape: string | undefined): string => {
  if (!shape) return 'link';
  const lastColon = shape.lastIndexOf(':');
  return lastColon === -1 ? shape : shape.slice(lastColon + 1);
};

const readNodeLabel = (node: Node): string => {
  const title = node.properties.get('title');
  if (typeof title === 'string' && title.length > 0) return title;
  const name = node.properties.get('name');
  return typeof name === 'string' && name.length > 0 ? name : node.id;
};

const readNodeStatus = (node: Node): string | undefined => {
  const status = node.properties.get('status');
  return typeof status === 'string' ? status : undefined;
};

const isDependencyFlowEdge = (edge: Edge): boolean =>
  ['blocks', 'parent', 'contains'].includes(shortShapeLabel(edge.shape));

const computeNodeDepths = (
  nodes: readonly Node[],
  edges: readonly Edge[],
): ReadonlyMap<string, number> => {
  const nodeIds = new Set(nodes.map((node) => node.id));
  const flowEdges = edges.filter(
    (edge) => nodeIds.has(edge.source) && nodeIds.has(edge.target) && isDependencyFlowEdge(edge),
  );
  const initialDepths = new Map<string, number>(nodes.map((node) => [node.id, 0]));
  const maxPasses = Math.max(1, nodes.length);

  const relax = (
    passesLeft: number,
    depths: ReadonlyMap<string, number>,
  ): ReadonlyMap<string, number> => {
    if (passesLeft <= 0) return depths;
    const nextPairs = nodes.map((node): readonly [string, number] => {
      const current = depths.get(node.id) ?? 0;
      const candidateDepths = flowEdges
        .filter((edge) => edge.target === node.id)
        .map((edge) => (depths.get(edge.source) ?? 0) + 1);
      const incomingMax = Math.max(current, ...candidateDepths);
      return [node.id, Math.min(incomingMax, maxPasses)];
    });
    const nextMap = new Map(nextPairs);
    const changed = nodes.some((node) => nextMap.get(node.id) !== depths.get(node.id));
    return changed ? relax(passesLeft - 1, nextMap) : nextMap;
  };

  return relax(maxPasses, initialDepths);
};

interface NodePosition {
  readonly node: Node;
  readonly x: number;
  readonly y: number;
  readonly layer: number;
}

const buildNodePositions = (
  nodes: readonly Node[],
  depths: ReadonlyMap<string, number>,
): readonly NodePosition[] => {
  const maxLayer = Math.max(0, ...depths.values());
  const layers = Array.from({ length: maxLayer + 1 }, (_item, index) =>
    nodes
      .filter((node) => (depths.get(node.id) ?? 0) === index)
      .toSorted((a, b) => a.id.localeCompare(b.id)),
  );
  return layers.flatMap((layerNodes, layerIndex) =>
    layerNodes.map((node, rowIndex) => ({
      node,
      layer: layerIndex,
      x: 40 + layerIndex * 240,
      y: 40 + rowIndex * 96,
    })),
  );
};

const NODE_BOX_WIDTH = 180;
const NODE_BOX_HEIGHT = 56;

const DependencyGraphSvg: React.FC<
  Readonly<{
    positions: readonly NodePosition[];
    visibleEdges: readonly Edge[];
    onNodeClick: (node: Node) => unknown;
  }>
> = ({ positions, visibleEdges, onNodeClick }) => {
  const positionById = new Map(positions.map((pos) => [pos.node.id, pos]));
  const svgWidth = Math.max(480, ...positions.map((pos) => pos.x + NODE_BOX_WIDTH + 60));
  const svgHeight = Math.max(220, ...positions.map((pos) => pos.y + NODE_BOX_HEIGHT + 40));

  return (
    <div className="bg-white border border-gray-200 rounded-lg p-3 overflow-x-auto">
      <svg
        data-testid="dependency-graph-svg"
        role="img"
        aria-label="Dependency graph"
        width={svgWidth}
        height={svgHeight}
        className="block"
      >
        <defs>
          <marker
            id="dependency-arrow"
            markerWidth="8"
            markerHeight="8"
            refX="7"
            refY="3"
            orient="auto"
          >
            <path d="M0,0 L0,6 L7,3 z" fill="#475569" />
          </marker>
        </defs>
        {visibleEdges.map((edge) => {
          const sourcePos = positionById.get(edge.source);
          const targetPos = positionById.get(edge.target);
          if (!sourcePos || !targetPos) return null;
          const x1 = sourcePos.x + NODE_BOX_WIDTH;
          const y1 = sourcePos.y + NODE_BOX_HEIGHT / 2;
          const x2 = targetPos.x;
          const y2 = targetPos.y + NODE_BOX_HEIGHT / 2;
          return (
            <g key={edge.id} data-testid={`dependency-edge-${edge.id}`}>
              <line
                x1={x1}
                y1={y1}
                x2={x2}
                y2={y2}
                stroke="#64748b"
                strokeWidth={1.5}
                markerEnd="url(#dependency-arrow)"
              />
              <text
                x={(x1 + x2) / 2}
                y={(y1 + y2) / 2 - 6}
                fontSize="10"
                fill="#334155"
                textAnchor="middle"
              >
                {shortShapeLabel(edge.shape)}
              </text>
            </g>
          );
        })}
        {positions.map((pos) => {
          const label = readNodeLabel(pos.node);
          const status = readNodeStatus(pos.node) ?? '';
          return (
            <g
              key={pos.node.id}
              transform={`translate(${pos.x}, ${pos.y})`}
              onClick={() => {
                onNodeClick(pos.node);
              }}
              className="cursor-pointer"
            >
              <rect
                width={NODE_BOX_WIDTH}
                height={NODE_BOX_HEIGHT}
                rx={6}
                fill="#ffffff"
                stroke="#94a3b8"
                strokeWidth={1.5}
              />
              <text x={10} y={22} fontSize="12" fontWeight="600" fill="#0f172a">
                {label.slice(0, 22)}
              </text>
              <text x={10} y={40} fontSize="10" fill="#475569">
                {status ? `${status} · ${pos.node.id.slice(0, 14)}` : pos.node.id.slice(0, 20)}
              </text>
            </g>
          );
        })}
      </svg>
    </div>
  );
};

const DependencyNodeCard: React.FC<
  Readonly<{
    node: Node;
    visibleEdges: readonly Edge[];
    nodeMap: ReadonlyMap<string, Node>;
    onNodeClick: (node: Node) => unknown;
  }>
> = ({ node, visibleEdges, nodeMap, onNodeClick }) => {
  const outgoing = visibleEdges.filter((edge) => edge.source === node.id);
  const incoming = visibleEdges.filter((edge) => edge.target === node.id);
  const status = readNodeStatus(node);

  return (
    <div
      data-testid={`dependency-node-${node.id}`}
      onClick={() => {
        onNodeClick(node);
      }}
      className="p-3 bg-white border border-gray-200 rounded-md hover:border-blue-400 cursor-pointer space-y-2"
    >
      <div className="flex items-center justify-between gap-2">
        <span className="text-sm font-medium text-gray-900">{readNodeLabel(node)}</span>
        {status !== undefined && (
          <span className="text-xs px-1.5 py-0.5 rounded bg-slate-100 text-slate-700 font-mono">
            {status}
          </span>
        )}
      </div>
      <div className="text-[11px] font-mono text-gray-400">{node.id}</div>
      {(outgoing.length > 0 || incoming.length > 0) && (
        <ul className="space-y-1 text-xs text-gray-600">
          {outgoing.map((edge) => {
            const targetNode = nodeMap.get(edge.target);
            return (
              <li key={edge.id} className="truncate">
                {shortShapeLabel(edge.shape)} {'->'}{' '}
                {targetNode ? readNodeLabel(targetNode) : edge.target}
              </li>
            );
          })}
          {incoming.map((edge) => {
            const sourceNode = nodeMap.get(edge.source);
            return (
              <li key={`in-${edge.id}`} className="truncate text-gray-500">
                {'<-'} {shortShapeLabel(edge.shape)} from{' '}
                {sourceNode ? readNodeLabel(sourceNode) : edge.source}
              </li>
            );
          })}
        </ul>
      )}
    </div>
  );
};

export const DependencyLayout: React.FC<DependencyLayoutProperties> = ({
  nodes,
  edges,
  onNodeClick,
}) => {
  if (nodes.length === 0) {
    return <div className="p-8 text-center text-gray-500">No nodes found.</div>;
  }

  const nodeMap = new Map(nodes.map((node) => [node.id, node]));
  const visibleEdges = edges.filter((edge) => nodeMap.has(edge.source) && nodeMap.has(edge.target));
  const depths = computeNodeDepths(nodes, visibleEdges);
  const positions = buildNodePositions(nodes, depths);

  return (
    <div data-testid="dependency-layout" className="p-4 space-y-6 bg-gray-50 min-h-full">
      <DependencyGraphSvg
        positions={positions}
        visibleEdges={visibleEdges}
        onNodeClick={onNodeClick}
      />
      <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-3">
        {nodes.map((node) => (
          <DependencyNodeCard
            key={node.id}
            node={node}
            visibleEdges={visibleEdges}
            nodeMap={nodeMap}
            onNodeClick={onNodeClick}
          />
        ))}
      </div>
    </div>
  );
};

import type { Graph, Node, PropertyValue as TsPropertyValue } from '@canopy/graph';
import { asNodeId } from '@canopy/graph';

export type WitShimPropertyValue =
  | Readonly<{ tag: 'text'; val: string }>
  | Readonly<{ tag: 'integer'; val: bigint }>
  | Readonly<{ tag: 'decimal'; val: number }>
  | Readonly<{ tag: 'boolean'; val: boolean }>
  | Readonly<{ tag: 'date-time'; val: string }>
  | Readonly<{ tag: 'node-id'; val: string }>
  | Readonly<{ tag: 'list-of-text'; val: readonly string[] }>
  | Readonly<{ tag: 'none' }>;

export interface WitShimGraphNode {
  readonly id: string;
  readonly shapeId?: string;
  readonly properties: readonly Readonly<{ name: string; value: WitShimPropertyValue }>[];
}

export const mapTsValueToWit = (value: TsPropertyValue): WitShimPropertyValue => {
  if (value === null || value === undefined) {
    return { tag: 'none' };
  }
  if (typeof value === 'string') {
    return { tag: 'text', val: value };
  }
  if (typeof value === 'number') {
    return Number.isInteger(value)
      ? { tag: 'integer', val: BigInt(value) }
      : { tag: 'decimal', val: value };
  }
  if (typeof value === 'boolean') {
    return { tag: 'boolean', val: value };
  }
  if (Array.isArray(value)) {
    return {
      tag: 'list-of-text',
      val: value.filter((item): item is string => typeof item === 'string'),
    };
  }
  return { tag: 'none' };
};

export const mapTsNodeToWit = (node: Node): WitShimGraphNode => ({
  id: node.id,
  ...(node.shape !== undefined && { shapeId: node.shape }),
  properties: [...node.properties.entries()].map(([name, value]) => ({
    name,
    value: mapTsValueToWit(value),
  })),
});

export class DraftSessionHandle {
  private readonly graph: Graph;
  private readonly parentRevision: string;

  constructor(graph: Graph, parentRevision?: string) {
    this.graph = graph;
    this.parentRevision = parentRevision ?? graph.revision;
  }

  public getParentRevision(): string {
    return this.parentRevision;
  }

  public getNode(id: string): WitShimGraphNode | undefined {
    const node = this.graph.nodes.get(asNodeId(id));
    return node ? mapTsNodeToWit(node) : undefined;
  }

  public queryNodes(queryString: string): readonly WitShimGraphNode[] {
    const normalized = queryString.trim().toLowerCase();
    const allNodes = [...this.graph.nodes.values()];
    const matched =
      normalized.length === 0
        ? allNodes
        : allNodes.filter((node) => {
            if (node.id.toLowerCase().includes(normalized)) return true;
            if (node.shape?.toLowerCase().includes(normalized)) return true;
            return [...node.properties.values()].some(
              (value) => typeof value === 'string' && value.toLowerCase().includes(normalized),
            );
          });
    return matched.map(mapTsNodeToWit);
  }

  public [Symbol.dispose](): void {
    // Read-only projection handle; draft lifecycle is managed on the server via CanopyV0Client.
  }
}

import { describe, it, expect } from 'bun:test';
import {
  createGraph,
  asGraphId,
  asNodeId,
  asShapeId,
  asEdgeId,
  asNamespace,
  unwrap,
  createInstant,
  SYSTEM_IDS,
  SYSTEM_EDGE_SHAPES,
  SYSTEM_DEVICE_ID,
  addNode,
  addEdge,
  createShape,
} from '@canopy/graph';
import type { Node, Edge } from '@canopy/graph';
import { resolveViewDefinition } from '../src/view-resolution';

describe('View resolution engine', () => {
  it('resolves using a node-specific view override edge', () => {
    let graph = unwrap(createGraph(asGraphId('test-graph'), 'Test Graph'));

    const nodeId = asNodeId('user:node:1');
    const typeId = asShapeId('user:nodetype:custom');
    const namespace = asNamespace('user');

    // 1. Create a ViewDefinition node
    const viewNode: Node = {
      id: asNodeId('user:view:override-target'),
      shape: SYSTEM_IDS.VIEW_DEFINITION,
      properties: new Map([
        ['name', 'Override View'],
        ['layout', 'list'],
      ]),
      metadata: {
        created: createInstant(),
        modified: createInstant(),
        modifiedBy: SYSTEM_DEVICE_ID,
      },
    };
    graph = unwrap(addNode(graph, viewNode, { deviceId: SYSTEM_DEVICE_ID })).graph;

    // 2. Create the target node
    const targetNode: Node = {
      id: nodeId,
      shape: typeId,
      properties: new Map(),
      metadata: {
        created: createInstant(),
        modified: createInstant(),
        modifiedBy: SYSTEM_DEVICE_ID,
      },
    };
    graph = unwrap(addNode(graph, targetNode, { deviceId: SYSTEM_DEVICE_ID })).graph;

    // 3. Create the VIEW_OVERRIDE edge
    const overrideEdge: Edge = {
      id: asEdgeId('user:edge:override'),
      shape: SYSTEM_EDGE_SHAPES.VIEW_OVERRIDE,
      source: nodeId,
      target: viewNode.id,
      properties: new Map(),
      metadata: {
        created: createInstant(),
        modified: createInstant(),
        modifiedBy: SYSTEM_DEVICE_ID,
      },
    };
    graph = unwrap(addEdge(graph, overrideEdge, { deviceId: SYSTEM_DEVICE_ID })).graph;

    // Resolve view
    const result = resolveViewDefinition(graph, nodeId, typeId, namespace);
    expect(result.ok).toBe(true);
    expect(unwrap(result).id).toBe(viewNode.id);
  });

  it('resolves using the default-view setting from cascade', () => {
    let graph = unwrap(createGraph(asGraphId('test-graph'), 'Test Graph'));

    const nodeId = asNodeId('user:node:1');
    const typeId = asShapeId('user:nodetype:custom');
    const namespace = asNamespace('user');

    // 1. Create a ViewDefinition node
    const viewNode: Node = {
      id: asNodeId('user:view:setting-target'),
      shape: SYSTEM_IDS.VIEW_DEFINITION,
      properties: new Map([
        ['name', 'Setting View'],
        ['layout', 'grid'],
      ]),
      metadata: {
        created: createInstant(),
        modified: createInstant(),
        modifiedBy: SYSTEM_DEVICE_ID,
      },
    };
    graph = unwrap(addNode(graph, viewNode, { deviceId: SYSTEM_DEVICE_ID })).graph;

    // 2. Create the target node
    const targetNode: Node = {
      id: nodeId,
      shape: typeId,
      properties: new Map(),
      metadata: {
        created: createInstant(),
        modified: createInstant(),
        modifiedBy: SYSTEM_DEVICE_ID,
      },
    };
    graph = unwrap(addNode(graph, targetNode, { deviceId: SYSTEM_DEVICE_ID })).graph;

    // 3. Create a UserSetting node scope='node' for default-view pointing to the viewNode.id
    const userSettingNode: Node = {
      id: asNodeId('user:setting:default-view-override'),
      shape: SYSTEM_IDS.USER_SETTING,
      properties: new Map([
        ['schemaId', SYSTEM_IDS.SETTING_DEFAULT_VIEW],
        ['scopeType', 'node'],
        ['scopeTarget', nodeId],
        ['value', JSON.stringify(viewNode.id)],
      ]),
      metadata: {
        created: createInstant(),
        modified: createInstant(),
        modifiedBy: SYSTEM_DEVICE_ID,
      },
    };
    graph = unwrap(addNode(graph, userSettingNode, { deviceId: SYSTEM_DEVICE_ID })).graph;

    // Resolve view
    const result = resolveViewDefinition(graph, nodeId, typeId, namespace);
    expect(result.ok).toBe(true);
    expect(unwrap(result).id).toBe(viewNode.id);
  });

  it('resolves using a default_view edge from the node type definition node', () => {
    let graph = unwrap(createGraph(asGraphId('test-graph'), 'Test Graph'));

    const nodeId = asNodeId('user:node:1');
    const typeId = asShapeId('user:nodetype:custom');
    const namespace = asNamespace('user');

    // 1. Create a ViewDefinition node
    const viewNode: Node = {
      id: asNodeId('user:view:type-default-target'),
      shape: SYSTEM_IDS.VIEW_DEFINITION,
      properties: new Map([
        ['name', 'Type Default View'],
        ['layout', 'board'],
      ]),
      metadata: {
        created: createInstant(),
        modified: createInstant(),
        modifiedBy: SYSTEM_DEVICE_ID,
      },
    };
    graph = unwrap(addNode(graph, viewNode, { deviceId: SYSTEM_DEVICE_ID })).graph;

    // 2. Create the Node Type definition node (using typeId as the ID)
    const typeDefinitionNode: Node = {
      id: asNodeId(typeId),
      shape: SYSTEM_IDS.SHAPE,
      properties: new Map([['name', 'Custom Type Definition']]),
      metadata: {
        created: createInstant(),
        modified: createInstant(),
        modifiedBy: SYSTEM_DEVICE_ID,
      },
    };
    graph = unwrap(addNode(graph, typeDefinitionNode, { deviceId: SYSTEM_DEVICE_ID })).graph;

    // 3. Create the target node
    const targetNode: Node = {
      id: nodeId,
      shape: typeId,
      properties: new Map(),
      metadata: {
        created: createInstant(),
        modified: createInstant(),
        modifiedBy: SYSTEM_DEVICE_ID,
      },
    };
    graph = unwrap(addNode(graph, targetNode, { deviceId: SYSTEM_DEVICE_ID })).graph;

    // 4. Create the DEFAULT_VIEW edge from typeDefinitionNode to viewNode
    const defaultViewEdge: Edge = {
      id: asEdgeId('user:edge:default-view'),
      shape: SYSTEM_EDGE_SHAPES.DEFAULT_VIEW,
      source: typeDefinitionNode.id,
      target: viewNode.id,
      properties: new Map(),
      metadata: {
        created: createInstant(),
        modified: createInstant(),
        modifiedBy: SYSTEM_DEVICE_ID,
      },
    };
    graph = unwrap(addEdge(graph, defaultViewEdge, { deviceId: SYSTEM_DEVICE_ID })).graph;

    // Resolve view
    const result = resolveViewDefinition(graph, nodeId, typeId, namespace);
    expect(result.ok).toBe(true);
    expect(unwrap(result).id).toBe(viewNode.id);
  });

  it('returns a failed Result when no override or default exists', () => {
    const graph = unwrap(createGraph(asGraphId('test-graph'), 'Test Graph'));
    const nodeId = asNodeId('user:node:1');
    const typeId = asShapeId('user:nodetype:custom');
    const namespace = asNamespace('user');

    const result = resolveViewDefinition(graph, nodeId, typeId, namespace);
    expect(result.ok).toBe(false);
  });

  it('resolves the auto-generated default view for a type authored via createShape', () => {
    let graph = unwrap(createGraph(asGraphId('test-graph'), 'Test Graph'));

    const authored = createShape(
      graph,
      {
        name: 'Widget',
        namespace: 'user',
        entityKind: 'node',
        properties: [{ kind: 'inline', name: 'title', valueKind: 'text', required: true }],
      },
      { deviceId: SYSTEM_DEVICE_ID },
    );
    if (!authored.ok) throw new Error('expected type authoring to succeed');
    graph = authored.value.value;

    const nodeType = graph.nodes
      .values()
      .find((node) => node.shape === SYSTEM_IDS.SHAPE && node.properties.get('name') === 'Widget');
    if (!nodeType) throw new Error('expected authored NodeType');
    const typeId = asShapeId(nodeType.id);

    // An instance of the authored type carries the NodeType node id as its type.
    const instanceId = asNodeId('user:node:widget-1');
    const instance: Node = {
      id: instanceId,
      shape: typeId,
      properties: new Map(),
      metadata: {
        created: createInstant(),
        modified: createInstant(),
        modifiedBy: SYSTEM_DEVICE_ID,
      },
    };
    graph = unwrap(addNode(graph, instance, { deviceId: SYSTEM_DEVICE_ID })).graph;

    const result = resolveViewDefinition(graph, instanceId, typeId, asNamespace('user'));
    expect(result.ok).toBe(true);
    const view = unwrap(result);
    expect(view.properties.get('name')).toBe('Widget (table)');
    expect(view.properties.get('layout')).toBe('table');
    expect(view.properties.get('displayProperties')).toEqual(['title']);
  });

  it('lets a node-level override win over the auto-generated default view', () => {
    let graph = unwrap(createGraph(asGraphId('test-graph'), 'Test Graph'));

    const authored = createShape(
      graph,
      { name: 'Widget', namespace: 'user', entityKind: 'node', properties: [] },
      { deviceId: SYSTEM_DEVICE_ID },
    );
    if (!authored.ok) throw new Error('expected type authoring to succeed');
    graph = authored.value.value;

    const nodeType = graph.nodes
      .values()
      .find((node) => node.shape === SYSTEM_IDS.SHAPE && node.properties.get('name') === 'Widget');
    if (!nodeType) throw new Error('expected authored NodeType');
    const typeId = asShapeId(nodeType.id);

    // A hand-authored override view + instance with a view_override edge to it.
    const overrideView: Node = {
      id: asNodeId('user:view:override-target'),
      shape: SYSTEM_IDS.VIEW_DEFINITION,
      properties: new Map([
        ['name', 'Override View'],
        ['layout', 'list'],
      ]),
      metadata: {
        created: createInstant(),
        modified: createInstant(),
        modifiedBy: SYSTEM_DEVICE_ID,
      },
    };
    graph = unwrap(addNode(graph, overrideView, { deviceId: SYSTEM_DEVICE_ID })).graph;

    const instanceId = asNodeId('user:node:widget-1');
    const instance: Node = {
      id: instanceId,
      shape: typeId,
      properties: new Map(),
      metadata: {
        created: createInstant(),
        modified: createInstant(),
        modifiedBy: SYSTEM_DEVICE_ID,
      },
    };
    graph = unwrap(addNode(graph, instance, { deviceId: SYSTEM_DEVICE_ID })).graph;

    const overrideEdge: Edge = {
      id: asEdgeId('user:edge:override'),
      shape: SYSTEM_EDGE_SHAPES.VIEW_OVERRIDE,
      source: instanceId,
      target: overrideView.id,
      properties: new Map(),
      metadata: {
        created: createInstant(),
        modified: createInstant(),
        modifiedBy: SYSTEM_DEVICE_ID,
      },
    };
    graph = unwrap(addEdge(graph, overrideEdge, { deviceId: SYSTEM_DEVICE_ID })).graph;

    const result = resolveViewDefinition(graph, instanceId, typeId, asNamespace('user'));
    expect(result.ok).toBe(true);
    expect(unwrap(result).id).toBe(overrideView.id);
  });

  it('resolves node-level override for an open node (nodeType undefined) and errors when none exists', () => {
    let graph = unwrap(createGraph(asGraphId('test-graph'), 'Test Graph'));
    const openNodeId = asNodeId('user:node:open-1');
    const openNode: Node = {
      id: openNodeId,
      properties: new Map(),
      metadata: {
        created: createInstant(),
        modified: createInstant(),
        modifiedBy: SYSTEM_DEVICE_ID,
      },
    };
    graph = unwrap(addNode(graph, openNode, { deviceId: SYSTEM_DEVICE_ID })).graph;

    expect(resolveViewDefinition(graph, openNodeId, undefined, asNamespace('user')).ok).toBe(false);

    const viewNode: Node = {
      id: asNodeId('user:view:open-override'),
      shape: SYSTEM_IDS.VIEW_DEFINITION,
      properties: new Map([
        ['name', 'Open Override View'],
        ['layout', 'document'],
      ]),
      metadata: {
        created: createInstant(),
        modified: createInstant(),
        modifiedBy: SYSTEM_DEVICE_ID,
      },
    };
    graph = unwrap(addNode(graph, viewNode, { deviceId: SYSTEM_DEVICE_ID })).graph;

    const overrideEdge: Edge = {
      id: asEdgeId('user:edge:open-override'),
      shape: SYSTEM_EDGE_SHAPES.VIEW_OVERRIDE,
      source: openNodeId,
      target: viewNode.id,
      properties: new Map(),
      metadata: {
        created: createInstant(),
        modified: createInstant(),
        modifiedBy: SYSTEM_DEVICE_ID,
      },
    };
    graph = unwrap(addEdge(graph, overrideEdge, { deviceId: SYSTEM_DEVICE_ID })).graph;

    const result = resolveViewDefinition(graph, openNodeId, undefined, asNamespace('user'));
    expect(result.ok).toBe(true);
    expect(unwrap(result).id).toBe(viewNode.id);
  });

  it('prefers node RenderSelector over VIEW_OVERRIDE, and shape RenderSelector over DEFAULT_VIEW', () => {
    let graph = unwrap(createGraph(asGraphId('test-graph-selectors'), 'Test Graph'));
    const nodeId = asNodeId('user:node:sel-1');
    const typeId = asShapeId('user:nodetype:sel-type');
    const namespace = asNamespace('user');

    const makeView = (id: string, name: string): Node => ({
      id: asNodeId(id),
      shape: SYSTEM_IDS.VIEW_DEFINITION,
      properties: new Map([
        ['name', name],
        ['layout', 'list'],
      ]),
      metadata: {
        created: createInstant(),
        modified: createInstant(),
        modifiedBy: SYSTEM_DEVICE_ID,
      },
    });

    const nodeSelectorView = makeView('user:view:node-sel', 'Node Selector');
    const nodeMobileView = makeView('user:view:node-mobile', 'Node Mobile');
    const overrideView = makeView('user:view:override', 'Override');
    const shapeSelectorView = makeView('user:view:shape-sel', 'Shape Selector');
    const defaultView = makeView('user:view:default', 'Default');

    for (const v of [
      nodeSelectorView,
      nodeMobileView,
      overrideView,
      shapeSelectorView,
      defaultView,
      {
        id: asNodeId(typeId),
        shape: SYSTEM_IDS.SHAPE,
        properties: new Map([['name', 'SelType']]),
        metadata: {
          created: createInstant(),
          modified: createInstant(),
          modifiedBy: SYSTEM_DEVICE_ID,
        },
      },
      {
        id: nodeId,
        shape: typeId,
        properties: new Map(),
        metadata: {
          created: createInstant(),
          modified: createInstant(),
          modifiedBy: SYSTEM_DEVICE_ID,
        },
      },
    ]) {
      graph = unwrap(addNode(graph, v, { deviceId: SYSTEM_DEVICE_ID })).graph;
    }

    // Add DEFAULT_VIEW and shape-level RENDER_SELECTOR
    graph = unwrap(
      addEdge(
        graph,
        {
          id: asEdgeId('edge:default-view'),
          shape: SYSTEM_EDGE_SHAPES.DEFAULT_VIEW,
          source: asNodeId(typeId),
          target: defaultView.id,
          properties: new Map(),
          metadata: {
            created: createInstant(),
            modified: createInstant(),
            modifiedBy: SYSTEM_DEVICE_ID,
          },
        },
        { deviceId: SYSTEM_DEVICE_ID },
      ),
    ).graph;

    graph = unwrap(
      addEdge(
        graph,
        {
          id: asEdgeId('edge:shape-selector'),
          shape: SYSTEM_EDGE_SHAPES.RENDER_SELECTOR,
          source: asNodeId(typeId),
          target: shapeSelectorView.id,
          properties: new Map([['priority', 5]]),
          metadata: {
            created: createInstant(),
            modified: createInstant(),
            modifiedBy: SYSTEM_DEVICE_ID,
          },
        },
        { deviceId: SYSTEM_DEVICE_ID },
      ),
    ).graph;

    // Shape-level RenderSelector beats DEFAULT_VIEW
    expect(unwrap(resolveViewDefinition(graph, nodeId, typeId, namespace)).id).toBe(
      shapeSelectorView.id,
    );

    // VIEW_OVERRIDE beats shape-level RenderSelector
    graph = unwrap(
      addEdge(
        graph,
        {
          id: asEdgeId('edge:view-override'),
          shape: SYSTEM_EDGE_SHAPES.VIEW_OVERRIDE,
          source: nodeId,
          target: overrideView.id,
          properties: new Map(),
          metadata: {
            created: createInstant(),
            modified: createInstant(),
            modifiedBy: SYSTEM_DEVICE_ID,
          },
        },
        { deviceId: SYSTEM_DEVICE_ID },
      ),
    ).graph;
    expect(unwrap(resolveViewDefinition(graph, nodeId, typeId, namespace)).id).toBe(
      overrideView.id,
    );

    // Node-level RenderSelector beats VIEW_OVERRIDE and respects context
    graph = unwrap(
      addEdge(
        graph,
        {
          id: asEdgeId('edge:node-selector-default'),
          shape: SYSTEM_EDGE_SHAPES.RENDER_SELECTOR,
          source: nodeId,
          target: nodeSelectorView.id,
          properties: new Map([['priority', 1]]),
          metadata: {
            created: createInstant(),
            modified: createInstant(),
            modifiedBy: SYSTEM_DEVICE_ID,
          },
        },
        { deviceId: SYSTEM_DEVICE_ID },
      ),
    ).graph;
    graph = unwrap(
      addEdge(
        graph,
        {
          id: asEdgeId('edge:node-selector-mobile'),
          shape: SYSTEM_EDGE_SHAPES.RENDER_SELECTOR,
          source: nodeId,
          target: nodeMobileView.id,
          properties: new Map<string, string | number>([
            ['context', 'mobile'],
            ['priority', 1],
          ]),
          metadata: {
            created: createInstant(),
            modified: createInstant(),
            modifiedBy: SYSTEM_DEVICE_ID,
          },
        },
        { deviceId: SYSTEM_DEVICE_ID },
      ),
    ).graph;

    expect(unwrap(resolveViewDefinition(graph, nodeId, typeId, namespace)).id).toBe(
      nodeSelectorView.id,
    );
    expect(unwrap(resolveViewDefinition(graph, nodeId, typeId, namespace, 'mobile')).id).toBe(
      nodeMobileView.id,
    );
  });
});

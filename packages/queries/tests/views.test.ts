import { describe, it, expect } from 'bun:test';
import { createGraph, SYSTEM_IDS } from '@canopy/graph';
import {
  saveViewDefinition,
  getViewDefinition,
  resolveView,
  executeView,
  listViewDefinitions,
} from '../src/views';
import { saveQueryDefinition } from '../src/stored';
import { unwrap, createGraphId, asDeviceId } from '@canopy/graph';
import { pipe } from 'remeda';
import { query, nodes } from '../src/pipeline';

describe('View Definitions', () => {
  it('should save and retrieve a view definition', () => {
    let graph = unwrap(createGraph(createGraphId(), 'Test Graph'));

    // Create a query first
    const q = pipe(query(), nodes());
    const { graph: g1, nodeId: queryId } = unwrap(
      saveQueryDefinition(graph, 'My Query', q, {
        deviceId: asDeviceId('00000000-0000-0000-0000-000000000000'),
      }),
    );
    graph = g1;

    // Save view
    const { graph: g2, nodeId: viewId } = unwrap(
      saveViewDefinition(
        graph,
        {
          name: 'My View',
          description: 'A test view',
          queryRef: queryId,
          layout: 'table',
          sort: [{ property: 'name', direction: 'asc' }],
          pageSize: 20,
        },
        { deviceId: asDeviceId('00000000-0000-0000-0000-000000000000') },
      ),
    );
    graph = g2;

    // Retrieve view
    const view = unwrap(getViewDefinition(graph, viewId));
    expect(view.name).toBe('My View');
    expect(view.description).toBe('A test view');
    expect(view.queryRef).toBe(queryId);
    expect(view.layout).toBe('table');
    expect(view.sort).toEqual([{ property: 'name', direction: 'asc' }]);
    expect(view.pageSize).toBe(20);
  });

  it('should resolve a view to its query', () => {
    let graph = unwrap(createGraph(createGraphId(), 'Test Graph'));

    const q = pipe(query(), nodes());
    const { graph: g1, nodeId: queryId } = unwrap(
      saveQueryDefinition(graph, 'My Query', q, {
        deviceId: asDeviceId('00000000-0000-0000-0000-000000000000'),
      }),
    );
    graph = g1;

    const { graph: g2, nodeId: viewId } = unwrap(
      saveViewDefinition(
        graph,
        {
          name: 'Resolved View',
          queryRef: queryId,
          layout: 'list',
        },
        { deviceId: asDeviceId('00000000-0000-0000-0000-000000000000') },
      ),
    );
    graph = g2;

    const resolved = unwrap(resolveView(graph, viewId));
    expect(resolved.definition.name).toBe('Resolved View');
    expect(resolved.query).toEqual(q);
  });

  it('should list all view definitions', () => {
    const graph = unwrap(createGraph(createGraphId(), 'Test Graph'));

    // Check default system views
    const views = listViewDefinitions(graph);
    expect(views.length).toBeGreaterThanOrEqual(3);

    const names = views.map((v) => v.properties.get('name') as string);
    expect(names).toContain('All Nodes');
    expect(names).toContain('By Type');
    expect(names).toContain('Recent');
  });

  it('should have correct default views setup via bootstrap', () => {
    const graph = unwrap(createGraph(createGraphId(), 'Test Graph'));

    const allNodesView = unwrap(getViewDefinition(graph, SYSTEM_IDS.VIEW_ALL_NODES));
    expect(allNodesView.name).toBe('All Nodes');
    expect(allNodesView.layout).toBe('table');
    expect(allNodesView.queryRef).toBe(SYSTEM_IDS.QUERY_ALL_NODES);

    const resolved = unwrap(resolveView(graph, SYSTEM_IDS.VIEW_ALL_NODES));
    expect(resolved.query).toEqual({ steps: [{ kind: 'node-scan' }] });
  });

  it('should save and retrieve a view definition without queryRef', () => {
    let graph = unwrap(createGraph(createGraphId(), 'Test Graph'));

    // Save view without queryRef
    const { graph: g2, nodeId: viewId } = unwrap(
      saveViewDefinition(
        graph,
        {
          name: 'My Custom View',
          description: 'A test view without queryRef',
          layout: 'document',
        },
        { deviceId: asDeviceId('00000000-0000-0000-0000-000000000000') },
      ),
    );
    graph = g2;

    // Retrieve view
    const view = unwrap(getViewDefinition(graph, viewId));
    expect(view.name).toBe('My Custom View');
    expect(view.description).toBe('A test view without queryRef');
    expect(view.queryRef).toBeUndefined();
    expect(view.layout).toBe('document');

    // Resolving and executing a view without queryRef should succeed
    const resolved = unwrap(resolveView(graph, viewId));
    expect(resolved.definition.name).toBe('My Custom View');
    expect(resolved.query).toBeUndefined();

    const executed = unwrap(executeView(graph, viewId));
    expect(executed.definition.name).toBe('My Custom View');
    expect(executed.nodes).toEqual([]);
  });

  it('should persist and resolve bindingKind, rendererPluginRef, and isHermetic', () => {
    let graph = unwrap(createGraph(createGraphId(), 'Test Graph'));
    const deviceId = asDeviceId('00000000-0000-0000-0000-000000000000');

    const { graph: g1, nodeId: viewId } = unwrap(
      saveViewDefinition(
        graph,
        {
          name: 'Standalone Plugin View',
          layout: 'layout-stack',
          bindingKind: 'standalone',
          rendererPluginRef: 'plugin:markdown',
          isHermetic: false,
        },
        { deviceId },
      ),
    );
    graph = g1;

    const resolved = unwrap(resolveView(graph, viewId));
    expect(resolved.definition.bindingKind).toBe('standalone');
    expect(resolved.definition.rendererPluginRef).toBe('plugin:markdown');
    expect(resolved.definition.isHermetic).toBe(false);
    expect(resolved.query).toBeUndefined();
  });
});

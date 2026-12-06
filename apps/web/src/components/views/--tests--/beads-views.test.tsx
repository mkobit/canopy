import { afterEach, describe, expect, it, mock } from 'bun:test';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import path from 'node:path';
import React from 'react';
import {
  asDeviceId,
  asEdgeId,
  asGraphId,
  asInstant,
  asNodeId,
  asShapeId,
  type Edge,
  type Node,
  type PropertyValue,
} from '@canopy/graph';
import { BEADS_IDS } from '@canopy/graph-access';
import { BeadsWorkflowPanel } from '../beads-workflow-panel';
import { DependencyLayout } from '../dependency-layout';
import { KanbanLayout } from '../kanban-layout';

const DEVICE_ID = asDeviceId('00000000-0000-0000-0000-00000000b300');
const ISOLATED_FLOW_ENV_KEY = 'CANOPY_BEADS_WEB_FLOW_ISOLATED';

const makeIssueNode = (
  id: string,
  title: string,
  status: string,
  priority: number,
  assignee?: string,
): Node => ({
  id: asNodeId(id),
  shape: BEADS_IDS.SHAPE_ISSUE,
  properties: new Map<string, PropertyValue>([
    ['title', title],
    ['issueType', 'task'],
    ['status', status],
    ['priority', priority],
    ...(assignee === undefined ? [] : ([['assignee', assignee]] as const)),
  ]),
  metadata: {
    created: asInstant('2026-01-01T00:00:00Z'),
    modified: asInstant('2026-01-01T00:00:00Z'),
    modifiedBy: DEVICE_ID,
  },
});

const makeDependencyEdge = (
  id: string,
  shape: ReturnType<typeof asShapeId>,
  source: string,
  target: string,
): Edge => ({
  id: asEdgeId(id),
  shape,
  source: asNodeId(source),
  target: asNodeId(target),
  properties: new Map(),
  metadata: {
    created: asInstant('2026-01-01T00:00:00Z'),
    modified: asInstant('2026-01-01T00:00:00Z'),
    modifiedBy: DEVICE_ID,
  },
});

afterEach(() => {
  cleanup();
});

describe('Beads Kanban and Dependency view layouts', () => {
  it('renders empty state cleanly for KanbanLayout and DependencyLayout', () => {
    const emptyKanban = render(<KanbanLayout nodes={[]} onNodeClick={mock()} />);
    expect(emptyKanban.getByText('No nodes found.')).toBeDefined();
    emptyKanban.unmount();

    const emptyDependencies = render(
      <DependencyLayout nodes={[]} edges={[]} onNodeClick={mock()} />,
    );
    expect(emptyDependencies.getByText('No nodes found.')).toBeDefined();
  });

  it('groups Beads issues into Kanban columns and invokes onClaimNode without triggering onNodeClick', () => {
    const onNodeClick = mock();
    const onClaimNode = mock();
    const issues = [
      makeIssueNode('issue-1', 'Open Task', 'open', 1),
      makeIssueNode('issue-2', 'Active Task', 'in_progress', 0, 'alice'),
      makeIssueNode('issue-3', 'Blocked Task', 'blocked', 2),
      makeIssueNode('issue-4', 'Closed Task', 'closed', 3),
    ];

    render(<KanbanLayout nodes={issues} onNodeClick={onNodeClick} onClaimNode={onClaimNode} />);

    expect(within(screen.getByTestId('kanban-column-open')).getByText('Open Task')).toBeDefined();
    expect(
      within(screen.getByTestId('kanban-column-in_progress')).getByText('Active Task'),
    ).toBeDefined();
    expect(
      within(screen.getByTestId('kanban-column-blocked')).getByText('Blocked Task'),
    ).toBeDefined();
    expect(
      within(screen.getByTestId('kanban-column-closed')).getByText('Closed Task'),
    ).toBeDefined();
    expect(screen.getByTestId('kanban-assignee-issue-2').textContent).toBe('@alice');
    expect(screen.queryByTestId('kanban-claim-issue-2')).toBeNull();

    fireEvent.click(screen.getByTestId('kanban-claim-issue-1'));
    expect(onClaimNode).toHaveBeenCalledTimes(1);
    expect(onNodeClick).toHaveBeenCalledTimes(0);

    fireEvent.click(screen.getByTestId('kanban-card-issue-2'));
    expect(onNodeClick).toHaveBeenCalledTimes(1);
  });

  it('renders SVG DAG and typed dependency edges cleanly (even with cycles)', () => {
    const onNodeClick = mock();
    const nodes = [
      makeIssueNode('n1', 'Design Spec', 'closed', 1),
      makeIssueNode('n2', 'Implement Core', 'in_progress', 1, 'bob'),
      makeIssueNode('n3', 'Add E2E', 'open', 2),
    ];
    const edges = [
      makeDependencyEdge('e1', BEADS_IDS.EDGE_BLOCKS, 'n1', 'n2'),
      makeDependencyEdge('e2', BEADS_IDS.EDGE_BLOCKS, 'n2', 'n3'),
      makeDependencyEdge('e3', BEADS_IDS.EDGE_DISCOVERED_FROM, 'n3', 'n1'),
    ];

    render(<DependencyLayout nodes={nodes} edges={edges} onNodeClick={onNodeClick} />);

    expect(screen.getByTestId('dependency-graph-svg')).toBeDefined();
    expect(screen.getByTestId('dependency-edge-e1')).toBeDefined();
    expect(screen.getByTestId('dependency-edge-e2')).toBeDefined();
    expect(screen.getByTestId('dependency-edge-e3')).toBeDefined();
    expect(screen.getByTestId('dependency-node-n1')).toBeDefined();
    expect(screen.getByTestId('dependency-node-n2')).toBeDefined();
    expect(screen.getByTestId('dependency-node-n3')).toBeDefined();

    fireEvent.click(screen.getByTestId('dependency-node-n2'));
    expect(onNodeClick).toHaveBeenCalledTimes(1);
  });

  it('renders BeadsWorkflowPanel and submits selected formula with trimmed variables', () => {
    const empty = render(
      <BeadsWorkflowPanel formulas={[]} isPending={false} onPourFormula={mock()} />,
    );
    expect(screen.queryByTestId('beads-workflow-panel')).toBeNull();
    empty.unmount();

    const formulaNode: Node = {
      id: BEADS_IDS.FORMULA_FEATURE,
      shape: BEADS_IDS.SHAPE_FORMULA,
      properties: new Map<string, PropertyValue>([
        ['name', 'Feature Delivery'],
        ['variablesJson', JSON.stringify([{ name: 'feature', required: true }])],
      ]),
      metadata: {
        created: asInstant('2026-01-01T00:00:00Z'),
        modified: asInstant('2026-01-01T00:00:00Z'),
        modifiedBy: DEVICE_ID,
      },
    };
    const onPourFormula = mock();

    render(
      <BeadsWorkflowPanel
        formulas={[formulaNode]}
        isPending={false}
        statusMessage="Ready to pour"
        onPourFormula={onPourFormula}
      />,
    );

    expect(screen.getByTestId('beads-workflow-status').textContent).toBe('Ready to pour');
    fireEvent.change(screen.getByTestId('beads-formula-var-input'), {
      target: { value: '  OAuth Flow  ' },
    });
    fireEvent.click(screen.getByTestId('beads-pour-btn'));

    expect(onPourFormula).toHaveBeenCalledTimes(1);
    expect(onPourFormula).toHaveBeenCalledWith(BEADS_IDS.FORMULA_FEATURE, {
      feature: 'OAuth Flow',
    });
  });
});

describe('Beads Web UI flow integration (bundle install -> formula pour -> Kanban claim -> dependency view)', () => {
  it('installs bundle.beads on SchemaPage, pours a Molecule on ViewPage, claims via Entity CAS on Kanban, and renders Dependency DAG', async () => {
    // Isolate from sibling test files that register global Bun mock.module overrides
    if (process.env[ISOLATED_FLOW_ENV_KEY] !== '1') {
      const webRoot = path.resolve(import.meta.dir, '../../../..');
      const preloadPath = path.resolve(import.meta.dir, '../../../test/setup.ts');
      const result = Bun.spawnSync(
        [
          process.execPath,
          'test',
          import.meta.path,
          '--preload',
          preloadPath,
          '--test-name-pattern',
          'installs bundle.beads on SchemaPage',
        ],
        {
          cwd: webRoot,
          env: {
            ...process.env,
            [ISOLATED_FLOW_ENV_KEY]: '1',
          },
          stdout: 'pipe',
          stderr: 'pipe',
        },
      );
      const output = `${new TextDecoder().decode(result.stdout)}\n${new TextDecoder().decode(result.stderr)}`;
      expect(result.exitCode, output).toBe(0);
      expect(output).toContain('1 pass');
      return;
    }

    const [
      { MemoryRouter, Route, Routes },
      { Layout },
      { StorageProvider, useStorage },
      { GraphProvider, useGraph },
      { PluginProvider },
      { SchemaPage },
      { ViewPage },
    ] = await Promise.all([
      import('react-router-dom'),
      import('../../layout'),
      import('../../../context/storage-context'),
      import('../../../context/graph-context'),
      import('../../../context/plugin-context'),
      import('../../../pages/schema-page'),
      import('../../../pages/view-page'),
    ]);

    const LoadedGraphHarness: React.FC<
      Readonly<{ graphId: string; children: React.ReactNode }>
    > = ({ graphId, children }) => {
      const { client, isLoading: storageLoading } = useStorage();
      const { graph, loadGraph } = useGraph();
      const bootAttemptedReference = React.useRef(false);

      React.useEffect(() => {
        if (!client || storageLoading || bootAttemptedReference.current) return;
        bootAttemptedReference.current = true;
        const boot = async () => {
          const targetId = asGraphId(graphId);
          await client.graphs.createGraph({ graphId: targetId, name: 'Web Beads Parity Graph' });
          await loadGraph(targetId);
        };
        void boot();
      }, [client, graphId, loadGraph, storageLoading]);

      return graph ? <>{children}</> : <div>Booting graph…</div>;
    };

    const graphId = 'graph-web-beads-e2e';

    render(
      <MemoryRouter initialEntries={[`/graph/${graphId}/schema`]}>
        <StorageProvider>
          <GraphProvider>
            <PluginProvider>
              <LoadedGraphHarness graphId={graphId}>
                <Routes>
                  <Route element={<Layout />}>
                    <Route path="/graph/:graphId/schema" element={<SchemaPage />} />
                    <Route path="/graph/:graphId/view/:viewId" element={<ViewPage />} />
                  </Route>
                </Routes>
              </LoadedGraphHarness>
            </PluginProvider>
          </GraphProvider>
        </StorageProvider>
      </MemoryRouter>,
    );

    // 1. Install Beads bundle on SchemaPage
    const installButton = await waitFor(() => screen.getByTestId('install-beads-bundle-btn'), {
      timeout: 5000,
    });
    fireEvent.click(installButton);

    await waitFor(() => screen.getByTestId('beads-bundle-installed'), { timeout: 5000 });

    // 2. Navigate to Kanban view
    fireEvent.click(screen.getByTestId('beads-kanban-link'));
    await waitFor(() => screen.getByTestId('beads-workflow-panel'), { timeout: 5000 });

    // 3. Pour Feature Delivery formula into a Molecule DAG
    fireEvent.change(screen.getByTestId('beads-formula-var-input'), {
      target: { value: 'Billing Sync' },
    });
    fireEvent.click(screen.getByTestId('beads-pour-btn'));

    await waitFor(() => screen.getByText('Design Billing Sync'), { timeout: 5000 });
    expect(screen.getByText('Implement Billing Sync')).toBeDefined();
    expect(screen.getByText('Verify Billing Sync')).toBeDefined();

    // 4. Claim the open Design Billing Sync issue via Entity CAS on Kanban
    const openColumn = screen.getByTestId('kanban-column-open');
    const claimButtons = within(openColumn).getAllByRole('button', { name: 'Claim' });
    expect(claimButtons.length).toBeGreaterThanOrEqual(1);
    const firstClaimButton = claimButtons[0];
    if (!firstClaimButton) throw new Error('Expected Claim button on open Kanban card');
    fireEvent.click(firstClaimButton);

    await waitFor(
      () => {
        const inProgressColumn = screen.getByTestId('kanban-column-in_progress');
        return within(inProgressColumn).getByText('Design Billing Sync');
      },
      { timeout: 5000 },
    );

    // 5. Navigate via SideNavBar to Beads Dependencies view and verify SVG + typed edges
    fireEvent.click(screen.getByRole('link', { name: /Beads Dependencies/ }));
    await waitFor(() => screen.getByTestId('dependency-graph-svg'), { timeout: 5000 });
    expect(screen.getByTestId('dependency-layout')).toBeDefined();
    expect(screen.getAllByText('Design Billing Sync').length).toBeGreaterThanOrEqual(1);
  }, 15_000);
});

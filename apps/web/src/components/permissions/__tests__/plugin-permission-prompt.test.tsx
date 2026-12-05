import '../../../test/setup';
import { afterEach, describe, it, expect, mock } from 'bun:test';
import React from 'react';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { PluginPermissionPrompt } from '../plugin-permission-prompt';
import {
  allowAlwaysForGraph,
  allowOnceForPlugin,
  clearRenderGrantsForTest,
  denyForGraph,
  getRenderGrantDecision,
  resolveRenderGrant,
  useRenderGrants,
} from '../../renderers/render-grants';
import { SYSTEM_RENDER_GRANT } from '../../renderers/execute-wasm-render';
import { asNodeId, createInstant, SYSTEM_DEVICE_ID, type Node } from '@canopy/graph';

const makePluginNode = (id: string): Node => ({
  id: asNodeId(id),
  properties: new Map(),
  metadata: {
    created: createInstant(),
    modified: createInstant(),
    modifiedBy: SYSTEM_DEVICE_ID,
  },
});

const GrantObserver: React.FC<Readonly<{ pluginNode: Node; graphId: string }>> = ({
  pluginNode,
  graphId,
}) => {
  const { getDecision } = useRenderGrants();
  return (
    <div>
      <span data-testid="grant-value">{resolveRenderGrant(pluginNode, graphId)}</span>
      <span data-testid="decision-value">{getDecision(pluginNode.id, graphId) ?? 'none'}</span>
    </div>
  );
};

afterEach(() => {
  cleanup();
  clearRenderGrantsForTest();
});

describe('PluginPermissionPrompt and render-grants', () => {
  it('defaults to SYSTEM_RENDER_GRANT for unregistered plugins', () => {
    const pluginNode = makePluginNode('user:plugin:foreign');
    expect(resolveRenderGrant(pluginNode, 'graph-1')).toBe(SYSTEM_RENDER_GRANT);
    expect(getRenderGrantDecision(pluginNode.id, 'graph-1')).toBeUndefined();
  });

  it('invokes Allow once, Always allow for this graph, and Deny / Keep restricted buttons', () => {
    const onAllowOnce = mock(() => undefined);
    const onAllowAlways = mock(() => undefined);
    const onDeny = mock(() => undefined);

    render(
      <PluginPermissionPrompt
        pluginName="Foreign Interactive Chart"
        pluginId="user:plugin:chart"
        graphId="graph-foreign-1"
        requestedCapabilities={['render:interactive']}
        onAllowOnce={onAllowOnce}
        onAllowAlways={onAllowAlways}
        onDeny={onDeny}
      />,
    );

    expect(screen.getByTestId('plugin-permission-prompt')).not.toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Allow once' }));
    expect(onAllowOnce).toHaveBeenCalledTimes(1);

    fireEvent.click(screen.getByRole('button', { name: 'Always allow for this graph' }));
    expect(onAllowAlways).toHaveBeenCalledTimes(1);

    fireEvent.click(screen.getByRole('button', { name: 'Deny / Keep restricted' }));
    expect(onDeny).toHaveBeenCalledTimes(1);
  });

  it('reactively updates render grants for allowOnce, allowAlwaysForGraph, and denyForGraph', () => {
    const pluginNode = makePluginNode('user:plugin:reactive');
    render(<GrantObserver pluginNode={pluginNode} graphId="graph-reactive" />);

    expect(screen.getByTestId('grant-value').textContent).toBe(SYSTEM_RENDER_GRANT);
    expect(screen.getByTestId('decision-value').textContent).toBe('none');

    act(() => {
      allowOnceForPlugin(pluginNode.id, 'render:interactive', 'graph-reactive');
    });
    expect(screen.getByTestId('grant-value').textContent).toBe('render:interactive');
    expect(screen.getByTestId('decision-value').textContent).toBe('once');

    act(() => {
      allowAlwaysForGraph(pluginNode.id, 'render:interactive', 'graph-reactive');
    });
    expect(screen.getByTestId('grant-value').textContent).toBe('render:interactive');
    expect(screen.getByTestId('decision-value').textContent).toBe('always');

    act(() => {
      denyForGraph(pluginNode.id, 'graph-reactive');
    });
    expect(screen.getByTestId('grant-value').textContent).toBe('');
    expect(screen.getByTestId('decision-value').textContent).toBe('denied');
  });
});

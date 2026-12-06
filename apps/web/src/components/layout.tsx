import React, { useMemo, useState } from 'react';
import { Outlet, useNavigate } from 'react-router-dom';
import { SideNavBar, NewNodeDialog, WizardDialog, CommandPalette } from '.';
import { useGraph } from '../context/graph-context';
import { SYSTEM_IDS, type PropertyValue, type ShapeId } from '@canopy/graph';
import { listViewDefinitions } from '@canopy/queries';
import { withResultAlert } from '../utils/handlers';
import { showAlert } from '../utils/dialogs';
import { listAllowedNodeTypes } from '../utils/node-types';
import { listNamespaces } from '../utils/schema';

const handleLogout = () => {
  showAlert('Logout clicked');
  return undefined;
};

export const Layout = () => {
  const { createNode, graph } = useGraph();
  const navigate = useNavigate();
  const [isNewNodeOpen, setIsNewNodeOpen] = useState(false);

  const availableTypes = useMemo(
    () => (graph ? listAllowedNodeTypes(graph, listNamespaces(graph)) : []),
    [graph],
  );

  const availableViews = useMemo(() => {
    if (!graph) return [];
    const systemOrder: ReadonlyMap<string, number> = new Map([
      [SYSTEM_IDS.VIEW_ALL_NODES, 0],
      [SYSTEM_IDS.VIEW_BY_TYPE, 1],
      [SYSTEM_IDS.VIEW_RECENT, 2],
    ]);
    return listViewDefinitions(graph)
      .map((node) => {
        const nameProperty = node.properties.get('name');
        return {
          id: node.id,
          name: typeof nameProperty === 'string' ? nameProperty : node.id,
        };
      })
      .toSorted((left, right) => {
        const leftOrder = systemOrder.get(left.id) ?? 100;
        const rightOrder = systemOrder.get(right.id) ?? 100;
        return leftOrder === rightOrder
          ? left.name.localeCompare(right.name)
          : leftOrder - rightOrder;
      });
  }, [graph]);

  const handleNewNode = () => {
    if (!graph) {
      showAlert('Open a graph first.');
      return undefined;
    }
    setIsNewNodeOpen(true);
    return undefined;
  };

  const handleSubmitNewNode = (
    type: ShapeId,
    properties: Readonly<Record<string, PropertyValue>>,
  ) => {
    if (!graph) return undefined;
    return withResultAlert(
      () => createNode(type, properties),
      'Failed to create node',
      (value) => {
        setIsNewNodeOpen(false);
        navigate(`/graph/${graph.id}/node/${value}`);
      },
    )();
  };

  const handleCancelNewNode = () => {
    setIsNewNodeOpen(false);
    return undefined;
  };

  // Add the `dark` class to html/body implicitly via container, or manually update index.html.
  // Tailwind configured to expect 'dark' class. We'll set it on this main container.
  return (
    <div className="dark h-screen w-full bg-background text-on-surface font-sans overflow-hidden flex">
      <SideNavBar
        onNewNode={handleNewNode}
        onLogout={handleLogout}
        {...(graph === null ? {} : { graphId: graph.id, views: availableViews })}
      />
      <NewNodeDialog
        open={isNewNodeOpen}
        nodeTypes={availableTypes}
        onSubmit={handleSubmitNewNode}
        onCancel={handleCancelNewNode}
      />
      <WizardDialog />
      <CommandPalette />
      <main className="flex-1 ml-64 h-full relative overflow-hidden flex flex-col bg-surface">
        <Outlet />
      </main>
    </div>
  );
};

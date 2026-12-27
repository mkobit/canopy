import type React from 'react';
import { useMemo, useState } from 'react';
import { Link, useParams } from 'react-router-dom';
import { asNodeId, RESTRICTED_NAMESPACE_KINDS } from '@canopy/graph';
import { BEADS_BUNDLE_ID, BEADS_IDS, installBeadsBundle } from '@canopy/graph-access';
import { useGraph } from '../context/graph-context';
import { useStorage } from '../context/storage-context';
import { buildProvenance } from '../context/projection-helpers';
import { listNamespaces, listCreatableNamespaceKinds } from '../utils/schema';
import { NamespaceCreateForm } from '../components';

interface BeadsBundleSectionProperties {
  readonly graphId: string | undefined;
  readonly hasBeadsBundle: boolean;
  readonly hasClient: boolean;
  readonly bundlePending: boolean;
  readonly bundleError: string | undefined;
  readonly onInstall: () => unknown;
}

const BeadsBundleSection: React.FC<BeadsBundleSectionProperties> = ({
  graphId,
  hasBeadsBundle,
  hasClient,
  bundlePending,
  bundleError,
  onInstall,
}) => (
  <section data-testid="bundles-section" className="p-4 border rounded-lg bg-white space-y-3">
    <div className="flex items-center justify-between gap-4">
      <div>
        <h2 className="text-base font-semibold text-gray-900">Beads issue tracker bundle</h2>
        <p className="text-xs text-gray-500">
          Provisions Issue, Formula, and Molecule shapes, dependency edges, transitive ready
          queries, Kanban board, and dependency graph views.
        </p>
      </div>
      {hasBeadsBundle ? (
        <span
          data-testid="beads-bundle-installed"
          className="shrink-0 text-xs font-medium px-2.5 py-1 rounded bg-emerald-50 text-emerald-700 border border-emerald-200"
        >
          Installed
        </span>
      ) : (
        <button
          type="button"
          data-testid="install-beads-bundle-btn"
          disabled={bundlePending || !hasClient}
          onClick={onInstall}
          className="shrink-0 px-3 py-1.5 text-xs font-medium rounded bg-blue-600 text-white hover:bg-blue-700 disabled:opacity-50"
        >
          {bundlePending ? 'Installing…' : 'Install Beads bundle'}
        </button>
      )}
    </div>
    {bundleError !== undefined && (
      <div role="alert" className="text-xs text-red-600">
        {bundleError}
      </div>
    )}
    {hasBeadsBundle && graphId !== undefined && (
      <div className="flex flex-wrap gap-2 pt-1">
        <Link
          to={`/graph/${graphId}/view/${BEADS_IDS.VIEW_KANBAN}`}
          data-testid="beads-kanban-link"
          className="text-xs px-2.5 py-1 rounded border border-gray-200 hover:border-blue-400 text-blue-700"
        >
          Open Kanban board
        </Link>
        <Link
          to={`/graph/${graphId}/view/${BEADS_IDS.VIEW_DEPENDENCIES}`}
          data-testid="beads-dependencies-link"
          className="text-xs px-2.5 py-1 rounded border border-gray-200 hover:border-blue-400 text-blue-700"
        >
          Open dependency graph
        </Link>
        <Link
          to={`/graph/${graphId}/view/${BEADS_IDS.VIEW_READY}`}
          data-testid="beads-ready-link"
          className="text-xs px-2.5 py-1 rounded border border-gray-200 hover:border-blue-400 text-blue-700"
        >
          Open ready queue
        </Link>
        <Link
          to={`/graph/${graphId}/view/${BEADS_IDS.VIEW_BLOCKED}`}
          data-testid="beads-blocked-link"
          className="text-xs px-2.5 py-1 rounded border border-gray-200 hover:border-blue-400 text-blue-700"
        >
          Open blocked queue
        </Link>
      </div>
    )}
  </section>
);

export const SchemaPage = () => {
  const { graphId } = useParams<Readonly<{ graphId: string }>>();
  const { graph, createNamespace, refreshGraph } = useGraph();
  const { client, deviceId, principalId } = useStorage();
  const [bundlePending, setBundlePending] = useState(false);
  const [bundleError, setBundleError] = useState<string | undefined>(undefined);

  const namespaces = useMemo(() => (graph ? listNamespaces(graph) : []), [graph]);
  const creatableKinds = useMemo(() => listCreatableNamespaceKinds(namespaces), [namespaces]);

  if (!graph) {
    return <div className="p-8 text-center text-gray-500">No graph loaded.</div>;
  }

  const hasBeadsBundle =
    graph.nodes.has(asNodeId(`bundle:${BEADS_BUNDLE_ID}`)) || graph.nodes.has(BEADS_IDS.NAMESPACE);

  const handleInstallBeadsBundle = () => {
    if (!client) return;
    const executeInstall = async () => {
      setBundlePending(true);
      setBundleError(undefined);
      const installed = await installBeadsBundle(client, {
        graphId: graph.id,
        provenance: buildProvenance(principalId, deviceId),
      });
      if (!installed.ok) {
        setBundleError(installed.error.message);
        setBundlePending(false);
        return;
      }
      await refreshGraph(installed.value.commitSeq);
      setBundlePending(false);
    };
    void executeInstall();
  };

  return (
    <div className="max-w-3xl mx-auto p-8 space-y-8">
      <div>
        <h1 className="text-2xl font-bold text-gray-900 mb-1">Schema</h1>
        <p className="text-sm text-gray-500">
          Namespaces group NodeType, EdgeType, and PropertyType definitions.
        </p>
      </div>

      <BeadsBundleSection
        graphId={graphId}
        hasBeadsBundle={hasBeadsBundle}
        hasClient={client !== null}
        bundlePending={bundlePending}
        bundleError={bundleError}
        onInstall={handleInstallBeadsBundle}
      />

      <div className="space-y-2">
        {namespaces.map((ns) => (
          <Link
            key={ns.id}
            to={`/graph/${graphId}/schema/${ns.name}`}
            className="block p-4 border rounded-lg hover:border-blue-400 hover:shadow-sm transition-all bg-white"
          >
            <div className="flex justify-between items-baseline">
              <h3 className="text-lg font-semibold text-gray-900">{ns.name}</h3>
              <span className="text-xs text-gray-500 font-mono">
                kind: {ns.kind}
                {RESTRICTED_NAMESPACE_KINDS.has(ns.kind) ? ' · restricted' : ''}
              </span>
            </div>
            {ns.description && <p className="mt-1 text-sm text-gray-600">{ns.description}</p>}
          </Link>
        ))}
      </div>

      <NamespaceCreateForm existingKinds={creatableKinds} onSubmit={createNamespace} />
    </div>
  );
};

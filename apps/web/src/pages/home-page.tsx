import React, { useEffect, useState } from 'react';
import { useStorage } from '../context/storage-context';
import { buildProvenance } from '../context/projection-helpers';
import { showPrompt, showConfirm } from '../utils/dialogs';
import { useNavigate } from 'react-router-dom';
import { Plus, Trash2, FolderOpen } from 'lucide-react';
import type { CanopyV0GraphSummary } from '@canopy/graph-access';

// eslint-disable-next-line max-lines-per-function
export const HomePage = () => {
  const { client, deviceId, principalId, isLoading: isStorageLoading } = useStorage();
  const navigate = useNavigate();
  const [graphs, setGraphs] = useState<readonly CanopyV0GraphSummary[]>([]);
  const [isLoading, setLoading] = useState(false);

  const loadGraphs = React.useCallback(async () => {
    if (!client) return undefined;
    setLoading(true);

    const listResult = await client.graphs.listGraphs({});
    if (listResult.ok) {
      setGraphs(listResult.value.graphs);
    } else {
      console.error('Failed to list graphs', listResult.error);
    }

    setLoading(false);
    return undefined;
  }, [client]);

  useEffect(() => {
    if (client) {
      queueMicrotask(() => {
        void loadGraphs().catch(console.error);
      });
    }
    return undefined;
  }, [client, loadGraphs]);

  const handleCreateGraph = async () => {
    if (!client) return undefined;
    const name = showPrompt('Enter graph name:');
    if (!name) return undefined;

    const result = await client.graphs.createGraph({
      name,
      provenance: buildProvenance(principalId, deviceId),
    });
    if (result.ok) {
      await loadGraphs();
    } else {
      console.error('Failed to create graph', result.error);
    }
    return undefined;
  };

  const handleDeleteGraph = async (id: string, event_: React.MouseEvent) => {
    event_.stopPropagation();
    if (!client || !showConfirm('Are you sure you want to delete this graph?')) {
      return undefined;
    }

    const result = await client.graphs.deleteGraph({ graphId: id });
    if (result.ok) {
      await loadGraphs();
    } else {
      console.error('Failed to delete graph', result.error);
    }
    return undefined;
  };

  if (isStorageLoading || isLoading) return <div className="p-8">Loading...</div>;

  const handleOpenGraph = (id: string) => {
    navigate(`/graph/${id}`);
    return undefined;
  };

  return (
    <div className="p-8 max-w-4xl mx-auto">
      <div className="flex justify-between items-center mb-8">
        <h1 className="text-3xl font-bold text-gray-900">Your Graphs</h1>
        <button
          onClick={handleCreateGraph}
          className="flex items-center gap-2 px-4 py-2 bg-blue-600 text-white rounded-md hover:bg-blue-700 transition-colors"
        >
          <Plus size={20} />
          Create Graph
        </button>
      </div>

      {graphs.length === 0 ? (
        <div className="text-center p-12 bg-gray-50 rounded-lg border border-gray-200">
          <p className="text-gray-500 mb-4">No graphs found. Create one to get started.</p>
        </div>
      ) : (
        <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-4">
          {graphs.map((g) => (
            <div
              key={g.graphId}
              onClick={() => handleOpenGraph(g.graphId)}
              className="group relative p-6 bg-white border border-gray-200 rounded-lg shadow-sm hover:shadow-md hover:border-blue-300 cursor-pointer transition-all"
            >
              <div className="flex items-start justify-between">
                <div className="flex items-center gap-3">
                  <div className="p-2 bg-blue-50 text-blue-600 rounded-lg">
                    <FolderOpen size={24} />
                  </div>
                  <div>
                    <h3 className="font-semibold text-gray-900">{g.name}</h3>
                    <p className="text-sm text-gray-500 font-mono mt-1">
                      {g.graphId.slice(0, 8)}...
                    </p>
                  </div>
                </div>
                <button
                  onClick={(event_) => handleDeleteGraph(g.graphId, event_)}
                  className="p-2 text-gray-400 hover:text-red-600 hover:bg-red-50 rounded-full opacity-0 group-hover:opacity-100 transition-all"
                >
                  <Trash2 size={18} />
                </button>
              </div>
            </div>
          ))}
        </div>
      )}
    </div>
  );
};

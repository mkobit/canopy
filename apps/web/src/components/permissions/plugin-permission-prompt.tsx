import type React from 'react';
import { ShieldAlert } from 'lucide-react';

export interface PluginPermissionPromptProperties {
  readonly pluginName: string;
  readonly pluginId: string;
  readonly graphId: string;
  readonly requestedCapabilities: readonly string[];
  readonly onAllowOnce: () => void;
  readonly onAllowAlways: () => void;
  readonly onDeny: () => void;
}

export const PluginPermissionPrompt: React.FC<PluginPermissionPromptProperties> = ({
  pluginName,
  pluginId,
  graphId,
  requestedCapabilities,
  onAllowOnce,
  onAllowAlways,
  onDeny,
}) => (
  <div
    data-testid="plugin-permission-prompt"
    data-plugin-id={pluginId}
    data-graph-id={graphId}
    role="region"
    aria-label={`Permission request for ${pluginName}`}
    className="p-3 mb-2 border border-amber-300 bg-amber-50 rounded-md text-sm text-amber-950"
  >
    <div className="flex items-start gap-2">
      <ShieldAlert size={18} className="text-amber-700 shrink-0 mt-0.5" />
      <div className="flex-1">
        <p className="font-medium">
          Plugin <span className="font-semibold">{pluginName}</span> requests interactive render
          access
        </p>
        {requestedCapabilities.length > 0 && (
          <p className="text-xs text-amber-800 mt-1">
            Requested capabilities: {requestedCapabilities.join(', ')}
          </p>
        )}
        <div className="flex flex-wrap gap-2 mt-2">
          <button
            type="button"
            onClick={onAllowOnce}
            className="px-2.5 py-1 text-xs font-medium bg-amber-700 text-white rounded hover:bg-amber-800"
          >
            Allow once
          </button>
          <button
            type="button"
            onClick={onAllowAlways}
            className="px-2.5 py-1 text-xs font-medium bg-white border border-amber-400 text-amber-900 rounded hover:bg-amber-100"
          >
            Always allow for this graph
          </button>
          <button
            type="button"
            onClick={onDeny}
            className="px-2.5 py-1 text-xs font-medium text-amber-800 hover:text-amber-950 hover:underline"
          >
            Deny / Keep restricted
          </button>
        </div>
      </div>
    </div>
  </div>
);

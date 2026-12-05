import React, { createContext, useContext, useSyncExternalStore } from 'react';
import { z } from 'zod';
import { fromThrowable, type Node } from '@canopy/graph';
import { SYSTEM_RENDER_GRANT } from './execute-wasm-render';

// Host-controlled render-grant authority. Tier selection is gated by the GRANT,
// not the plugin's manifest self-declaration (design decision 2 / finding 5): a
// plugin must not talk its way from Tier-1 into Tier-2 by declaring a capability.
// Default is the first-party static grant `render:raw-html` (never Tier-2).

export type RenderGrantDecision = 'once' | 'always' | 'denied';

interface GrantStoreSnapshot {
  readonly overrides: ReadonlyMap<string, string>;
  readonly decisions: ReadonlyMap<string, RenderGrantDecision>;
}

const STORAGE_KEY = 'canopy:render-grants:v1';

const persistedGrantSchema = z.object({
  overrides: z.record(z.string(), z.string()),
  decisions: z.record(z.string(), z.enum(['once', 'always', 'denied'])),
});

const readPersistedSnapshot = (): GrantStoreSnapshot => {
  const rawResult = fromThrowable(() =>
    globalThis.localStorage === undefined ? null : localStorage.getItem(STORAGE_KEY),
  );
  if (!rawResult.ok) {
    return { overrides: new Map(), decisions: new Map() };
  }
  const raw = rawResult.value;
  if (typeof raw !== 'string') {
    return { overrides: new Map(), decisions: new Map() };
  }
  const jsonResult = fromThrowable<unknown>(() => JSON.parse(raw));
  if (!jsonResult.ok) {
    return { overrides: new Map(), decisions: new Map() };
  }
  const parsed = persistedGrantSchema.safeParse(jsonResult.value);
  if (!parsed.success) {
    return { overrides: new Map(), decisions: new Map() };
  }
  return {
    overrides: new Map(Object.entries(parsed.data.overrides)),
    decisions: new Map(Object.entries(parsed.data.decisions)),
  };
};

const writePersistedSnapshot = (snapshot: GrantStoreSnapshot): void => {
  const persistentOverrides = [...snapshot.overrides].filter(
    ([key]) => snapshot.decisions.get(key) === 'always',
  );
  const persistentDecisions = [...snapshot.decisions].filter(
    ([, decision]) => decision === 'always' || decision === 'denied',
  );
  void fromThrowable(() => {
    if (globalThis.localStorage !== undefined) {
      localStorage.setItem(
        STORAGE_KEY,
        JSON.stringify({
          overrides: Object.fromEntries(persistentOverrides),
          decisions: Object.fromEntries(persistentDecisions),
        }),
      );
    }
    return undefined;
  });
};

interface GrantStore {
  readonly getSnapshot: () => GrantStoreSnapshot;
  readonly subscribe: (listener: () => void) => () => void;
  readonly update: (
    updater: (previous: GrantStoreSnapshot) => GrantStoreSnapshot,
    persist: boolean,
  ) => void;
  readonly reset: () => void;
}

const createGrantStore = (): GrantStore => {
  const snapshotCell: React.RefObject<GrantStoreSnapshot> = {
    current: readPersistedSnapshot(),
  };
  const listenersCell: React.RefObject<ReadonlySet<() => void>> = {
    current: new Set(),
  };

  const notify = (): void => {
    const notified = [...listenersCell.current].map((listener) => {
      listener();
      return undefined;
    });
    void notified;
  };

  return {
    getSnapshot: () => snapshotCell.current,
    subscribe: (listener) => {
      listenersCell.current = new Set([...listenersCell.current, listener]);
      return () => {
        listenersCell.current = new Set(
          [...listenersCell.current].filter((existing) => existing !== listener),
        );
      };
    },
    update: (updater, persist) => {
      const next = updater(snapshotCell.current);
      snapshotCell.current = next;
      if (persist) {
        writePersistedSnapshot(next);
      }
      notify();
    },
    reset: () => {
      snapshotCell.current = { overrides: new Map(), decisions: new Map() };
      notify();
    },
  };
};

const grantStore = createGrantStore();
const updateSnapshot = grantStore.update;
const subscribe = grantStore.subscribe;
const getSnapshot = grantStore.getSnapshot;

const scopedGrantKey = (pluginNodeId: string, graphId?: string): string =>
  graphId ? `${graphId}::${pluginNodeId}` : pluginNodeId;

// Registers (or clears) the host grant for a specific plugin node id. Used by tests
// and harnesses to authorize a plugin without persisting to localStorage.
export const setRenderGrantForPlugin = (pluginNodeId: string, grant: string | undefined): void => {
  updateSnapshot((previous) => {
    const nextOverrides = new Map(previous.overrides);
    const filteredEntries = [...nextOverrides].filter(([key]) => key !== pluginNodeId);
    const updatedOverrides = new Map(
      grant === undefined ? filteredEntries : [...filteredEntries, [pluginNodeId, grant]],
    );
    return { ...previous, overrides: updatedOverrides };
  }, false);
};

export const allowOnceForPlugin = (pluginNodeId: string, grant: string, graphId?: string): void => {
  const key = scopedGrantKey(pluginNodeId, graphId);
  updateSnapshot(
    (previous) => ({
      overrides: new Map([...previous.overrides, [key, grant]]),
      decisions: new Map([...previous.decisions, [key, 'once']]),
    }),
    false,
  );
};

export const allowAlwaysForGraph = (pluginNodeId: string, grant: string, graphId: string): void => {
  const key = scopedGrantKey(pluginNodeId, graphId);
  updateSnapshot(
    (previous) => ({
      overrides: new Map([...previous.overrides, [key, grant]]),
      decisions: new Map([...previous.decisions, [key, 'always']]),
    }),
    true,
  );
};

export const denyForGraph = (pluginNodeId: string, graphId: string): void => {
  const key = scopedGrantKey(pluginNodeId, graphId);
  updateSnapshot((previous) => {
    const remainingOverrides = [...previous.overrides].filter(([k]) => k !== key);
    return {
      overrides: new Map(remainingOverrides),
      decisions: new Map([...previous.decisions, [key, 'denied']]),
    };
  }, true);
};

export const clearRenderGrantsForTest = (): void => {
  grantStore.reset();
  void fromThrowable(() => {
    if (globalThis.localStorage !== undefined) {
      localStorage.removeItem(STORAGE_KEY);
    }
    return undefined;
  });
};

export const getRenderGrantDecision = (
  pluginNodeId: string,
  graphId?: string,
): RenderGrantDecision | undefined => {
  const { decisions } = getSnapshot();
  if (graphId) {
    const scoped = decisions.get(scopedGrantKey(pluginNodeId, graphId));
    if (scoped !== undefined) return scoped;
  }
  return decisions.get(pluginNodeId);
};

// Resolves the effective host grant for a plugin node. Defaults to the
// first-party static grant, so an unregistered plugin never routes to Tier-2.
export const resolveRenderGrant = (pluginNode: Node, graphId?: string): string => {
  const { overrides, decisions } = getSnapshot();
  if (graphId) {
    const key = scopedGrantKey(pluginNode.id, graphId);
    const scopedOverride = overrides.get(key);
    if (scopedOverride !== undefined) return scopedOverride;
    if (decisions.get(key) === 'denied') return '';
  }
  const directOverride = overrides.get(pluginNode.id);
  if (directOverride !== undefined) return directOverride;
  if (decisions.get(pluginNode.id) === 'denied') return '';
  return SYSTEM_RENDER_GRANT;
};

// Resolves the render-worker guest id for a plugin node.
export const resolveGuestId = (pluginNode: Node): string | undefined => {
  const value = pluginNode.properties.get('workerGuestId');
  return typeof value === 'string' && value.length > 0 ? value : undefined;
};

interface RenderGrantsContextValue {
  readonly snapshot: GrantStoreSnapshot;
  readonly allowOnce: typeof allowOnceForPlugin;
  readonly allowAlwaysForGraph: typeof allowAlwaysForGraph;
  readonly denyForGraph: typeof denyForGraph;
  readonly getDecision: typeof getRenderGrantDecision;
}

const RenderGrantsContext = createContext<RenderGrantsContextValue | null>(null);

export const RenderGrantsProvider: React.FC<Readonly<{ children: React.ReactNode }>> = ({
  children,
}) => {
  const snapshot = useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
  return React.createElement(
    RenderGrantsContext.Provider,
    {
      value: {
        snapshot,
        allowOnce: allowOnceForPlugin,
        allowAlwaysForGraph,
        denyForGraph,
        getDecision: getRenderGrantDecision,
      },
    },
    children,
  );
};

export const useRenderGrants = (): RenderGrantsContextValue => {
  const context = useContext(RenderGrantsContext);
  const snapshot = useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
  if (context) return context;
  return {
    snapshot,
    allowOnce: allowOnceForPlugin,
    allowAlwaysForGraph,
    denyForGraph,
    getDecision: getRenderGrantDecision,
  };
};

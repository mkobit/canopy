import type React from 'react';
import { createContext, useContext, useEffect, useState } from 'react';
import type { DeviceId, PrincipalId } from '@canopy/graph';
import {
  asGraphId,
  asPrincipalId,
  createGraph,
  createGraphSession,
  err,
  fromAsyncThrowable,
  ok,
} from '@canopy/graph';
import type { CanopyV0Client, CanopyV0InitialGraph } from '@canopy/graph-access';
import {
  createCanopyV0Client,
  createCanopyV0InProcessHandlers,
  createCanopyV0ServerRouter,
  createFetchCanopyV0Transport,
  createGraphAccessContext,
  createGraphAccessError,
  createInProcessCanopyV0Transport,
} from '@canopy/graph-access';
import { createGraphRegistry, createIndexedDBEventLog } from '@canopy/storage-indexeddb';
import { getOrCreateDeviceId } from '../utils/device-id';
import { seedVaultStore } from '../test/seed-vault';

interface StorageContextType {
  readonly client: CanopyV0Client | null;
  readonly deviceId: DeviceId;
  readonly principalId: PrincipalId;
  readonly isLoading: boolean;
  readonly error: Error | null;
}

const getServerUrl = (): string | undefined => {
  const viteUrl: unknown = import.meta.env.VITE_CANOPY_SERVER_URL;
  if (typeof viteUrl === 'string' && viteUrl.trim().length > 0) {
    return viteUrl.trim();
  }
  const procUrl = typeof process === 'undefined' ? undefined : process.env?.VITE_CANOPY_SERVER_URL;
  return typeof procUrl === 'string' && procUrl.trim().length > 0 ? procUrl.trim() : undefined;
};

const getDefaultPrincipalId = (): PrincipalId => {
  const vitePrincipal: unknown = import.meta.env.VITE_CANOPY_PRINCIPAL_ID;
  return asPrincipalId(
    typeof vitePrincipal === 'string' && vitePrincipal.trim().length > 0
      ? vitePrincipal.trim()
      : 'principal:local',
  );
};

const createLocalPlaygroundClient = async (deviceId: DeviceId): Promise<CanopyV0Client> => {
  const log = createIndexedDBEventLog();
  const logInit = await log.init();
  if (!logInit.ok) throw logInit.error;

  const reg = createGraphRegistry();
  const regInit = await reg.init();
  if (!regInit.ok) throw regInit.error;

  const isDemoSeedEnabled =
    import.meta.env.VITE_CANOPY_DEMO_SEED === 'true' ||
    import.meta.env.CANOPY_DEMO_SEED === 'true' ||
    (typeof process !== 'undefined' && process.env?.CANOPY_DEMO_SEED === 'true');

  if (isDemoSeedEnabled) {
    const seedResult = await seedVaultStore(log, { registry: reg });
    if (!seedResult.ok) {
      console.error('Failed to seed demo vault:', seedResult.error);
    }
  }

  const listResult = await reg.list();
  if (!listResult.ok) throw listResult.error;

  const initialGraphs: readonly CanopyV0InitialGraph[] = await Promise.all(
    listResult.value.map(async (entry) => {
      const graphId = asGraphId(entry.id);
      const session = createGraphSession(log, graphId, deviceId);
      const loadResult = await session.load();
      if (!loadResult.ok) throw loadResult.error;
      const eventsResult = await log.getEvents(graphId);
      const headCommitSeq = eventsResult.ok ? eventsResult.value.length : 0;
      return {
        graphId: entry.id,
        name: entry.name,
        graph: loadResult.value,
        session,
        eventLogStore: log,
        createdAt: entry.createdAt,
        updatedAt: entry.updatedAt,
        headCommitSeq,
      };
    }),
  );

  const baselineResult = createGraph(asGraphId('baseline'), 'Baseline');
  if (!baselineResult.ok) throw new Error(baselineResult.error.message);

  const accessContext = createGraphAccessContext({ graph: baselineResult.value });
  const handlers = createCanopyV0InProcessHandlers(accessContext, {
    initialGraphs,
    createEventLogStore: () => log,
    onGraphCreated: async (summary) => {
      const upsertResult = await reg.upsert({
        id: summary.graphId,
        name: summary.name,
        createdAt: summary.createdAt,
        updatedAt: summary.updatedAt,
      });
      return upsertResult.ok
        ? ok(undefined)
        : err(createGraphAccessError('INTERNAL_ERROR', upsertResult.error.message));
    },
    onGraphDeleted: async (graphId) => {
      const deleteResult = await reg.delete(graphId);
      return deleteResult.ok
        ? ok(undefined)
        : err(createGraphAccessError('INTERNAL_ERROR', deleteResult.error.message));
    },
  });

  const router = createCanopyV0ServerRouter(handlers);
  return createCanopyV0Client(createInProcessCanopyV0Transport(router));
};

const StorageContext = createContext<StorageContextType>({
  client: null,
  deviceId: getOrCreateDeviceId(),
  principalId: getDefaultPrincipalId(),
  isLoading: true,
  error: null,
});

export const StorageProvider: React.FC<Readonly<{ children: React.ReactNode }>> = ({
  children,
}) => {
  const [client, setClient] = useState<CanopyV0Client | null>(null);
  const [deviceId] = useState<DeviceId>(getOrCreateDeviceId);
  const [principalId] = useState<PrincipalId>(getDefaultPrincipalId);
  const [isLoading, setIsLoading] = useState(true);
  const [error, setError] = useState<Error | null>(null);

  useEffect(() => {
    const initStorage = async () => {
      const result = await fromAsyncThrowable(async () => {
        const serverUrl = getServerUrl();
        const nextClient =
          serverUrl === undefined
            ? await createLocalPlaygroundClient(deviceId)
            : createCanopyV0Client(createFetchCanopyV0Transport({ baseUrl: serverUrl }));
        setClient(nextClient);
        return undefined;
      });

      if (!result.ok) {
        console.error('Failed to initialize storage:', result.error);
        setError(result.error);
      }
      setIsLoading(false);
      return undefined;
    };

    void initStorage();
    return undefined;
  }, [deviceId]);

  return (
    <StorageContext.Provider value={{ client, deviceId, principalId, isLoading, error }}>
      {children}
    </StorageContext.Provider>
  );
};

export const useStorage = () => useContext(StorageContext);

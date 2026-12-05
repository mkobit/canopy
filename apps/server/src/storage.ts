import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import type { DeviceId, EventLogStore, Result } from '@canopy/graph';
import {
  asDeviceId,
  createDeviceId,
  err,
  fromAsyncThrowable,
  fromThrowable,
  ok,
} from '@canopy/graph';
import { createInMemoryEventStore } from '@canopy/storage';
import { createFileEventLog, type FileEventLog } from '@canopy/storage-file';
import {
  createSQLiteEventLog,
  type SQLiteEventLog,
  type SQLitePersistence,
} from '@canopy/storage-sqlite';

export type StorageBackendKind = 'memory' | 'file' | 'sqlite';

export interface ServerStorageConfig {
  readonly backend: StorageBackendKind;
  readonly dataDir?: string | undefined;
  readonly deviceId?: DeviceId | undefined;
}

export interface StorageFactory {
  readonly createEventLogStore: (graphId: string) => Promise<Result<EventLogStore, Error>>;
  readonly closeEventLogStore: (graphId: string, store: EventLogStore) => Promise<boolean>;
  readonly closeAll: () => Promise<number>;
}

const encodeGraphSegment = (graphId: string): string => encodeURIComponent(graphId);

const createFileSqlitePersistence = (databasePath: string): SQLitePersistence => ({
  read: async () => {
    const readResult = await fromAsyncThrowable(() => readFile(databasePath));
    return readResult.ok ? new Uint8Array(readResult.value) : null;
  },
  write: async (data: Uint8Array) => {
    mkdirSync(path.dirname(databasePath), { recursive: true });
    await writeFile(databasePath, data);
  },
});

const isClosableStore = (store: EventLogStore): store is FileEventLog | SQLiteEventLog =>
  'close' in store && typeof (store as Readonly<{ close?: unknown }>).close === 'function';

const resolvePersistentDeviceId = (
  backend: StorageBackendKind,
  dataDirectory: string,
  explicitDeviceId?: DeviceId,
): DeviceId => {
  if (explicitDeviceId !== undefined) return explicitDeviceId;
  if (backend === 'memory') return createDeviceId();
  const deviceFile = path.join(dataDirectory, 'device-id');
  if (existsSync(deviceFile)) {
    const existing = readFileSync(deviceFile, 'utf8').trim();
    if (existing.length > 0) return asDeviceId(existing);
  }
  const generated = createDeviceId();
  mkdirSync(dataDirectory, { recursive: true });
  writeFileSync(deviceFile, generated, 'utf8');
  return generated;
};

export const createStorageFactory = (config: ServerStorageConfig): StorageFactory => {
  const dataDirectory = config.dataDir ?? path.resolve(process.cwd(), '.canopy-data');
  const deviceId = resolvePersistentDeviceId(config.backend, dataDirectory, config.deviceId);
  const openStoresCell = {
    current: new Map<string, EventLogStore>() as ReadonlyMap<string, EventLogStore>,
  };

  const createEventLogStore = async (graphId: string): Promise<Result<EventLogStore, Error>> => {
    const existing = openStoresCell.current.get(graphId);
    if (existing !== undefined) {
      return ok(existing);
    }

    if (config.backend === 'memory') {
      const store = createInMemoryEventStore();
      openStoresCell.current = new Map(openStoresCell.current).set(graphId, store);
      return ok(store);
    }

    if (config.backend === 'file') {
      const rootDirectory = path.join(dataDirectory, 'graphs', encodeGraphSegment(graphId));
      const mkdirResult = fromThrowable(() => {
        mkdirSync(rootDirectory, { recursive: true });
        return true;
      });
      if (!mkdirResult.ok) {
        return err(
          mkdirResult.error instanceof Error
            ? mkdirResult.error
            : new Error(String(mkdirResult.error)),
        );
      }
      const fileLog = createFileEventLog({ rootDir: rootDirectory, deviceId });
      const initResult = await fileLog.init();
      if (!initResult.ok) return initResult;
      openStoresCell.current = new Map(openStoresCell.current).set(graphId, fileLog);
      return ok(fileLog);
    }

    const databasePath = path.join(
      dataDirectory,
      'sqlite',
      `${encodeGraphSegment(graphId)}.sqlite`,
    );
    const sqliteLog = createSQLiteEventLog(createFileSqlitePersistence(databasePath));
    const initResult = await sqliteLog.init();
    if (!initResult.ok) return initResult;
    openStoresCell.current = new Map(openStoresCell.current).set(graphId, sqliteLog);
    return ok(sqliteLog);
  };

  const closeEventLogStore = async (graphId: string, store: EventLogStore): Promise<boolean> => {
    const hadStore = openStoresCell.current.has(graphId);
    if (hadStore) {
      openStoresCell.current = new Map(
        [...openStoresCell.current].filter(([id]) => id !== graphId),
      );
    }
    if (isClosableStore(store)) {
      await store.close();
    }
    return hadStore;
  };

  const closeAll = async (): Promise<number> => {
    const entries = [...openStoresCell.current];
    openStoresCell.current = new Map();
    await Promise.all(
      entries.map(([, store]) => (isClosableStore(store) ? store.close() : undefined)),
    );
    return entries.length;
  };

  return {
    createEventLogStore,
    closeEventLogStore,
    closeAll,
  };
};

import type { Database, SqlJsStatic, Statement } from 'sql.js';
import initSqlJs from 'sql.js';
import type { Result, GraphEvent, EventLogStore, EventLogQueryOptions } from '@canopy/graph';
import { decodeStoredEvent, ok, err, fromAsyncThrowable, fromThrowable } from '@canopy/graph';

export interface SQLitePersistence {
  readonly read: () => Promise<Uint8Array | null>;
  readonly write: (data: Uint8Array) => Promise<void>;
}

export interface SQLiteEventLog extends EventLogStore {
  readonly init: () => Promise<Result<void, Error>>;
  readonly close: () => Promise<Result<void, Error>>;
}

const serializeEvent = (event: GraphEvent): unknown => {
  switch (event.type) {
    case 'NodeCreated':
    case 'EdgeCreated': {
      return {
        ...event,
        properties: Object.fromEntries(event.properties),
      };
    }
    case 'NodePropertiesUpdated':
    case 'EdgePropertiesUpdated': {
      return {
        ...event,
        changes: Object.fromEntries(event.changes),
      };
    }
    case 'NodeDeleted':
    case 'EdgeDeleted': {
      return event;
    }
    case 'WorkflowStarted':
    case 'WorkflowCompleted':
    case 'ShapeMigrationRegistered': {
      return event;
    }
    case 'ShapeMigrationSwapped': {
      return {
        ...event,
        migratedNodes: event.migratedNodes.map((patch) => ({
          ...patch,
          properties: Object.fromEntries(patch.properties),
        })),
        migratedEdges: event.migratedEdges.map((patch) => ({
          ...patch,
          properties: Object.fromEntries(patch.properties),
        })),
      };
    }
  }
};

const deserializeEvent = (storable: unknown): Result<GraphEvent | null, Error> => {
  const decoded = decodeStoredEvent(storable);
  return decoded.ok ? ok(decoded.value) : err(new Error(decoded.error.message));
};

interface QueryPlan {
  readonly query: string;
  readonly parameters: readonly (string | number | null)[];
}

const buildSelectQuery = (graphId: string, options: EventLogQueryOptions): QueryPlan => {
  const afterClause = options.after ? ' AND event_id > ?' : '';
  const beforeClause = options.before ? ' AND event_id < ?' : '';
  const orderClause = options.reverse ? ' ORDER BY event_id DESC' : ' ORDER BY event_id ASC';
  const limitClause = options.limit ? ' LIMIT ?' : '';

  const query = `SELECT payload FROM events WHERE graph_id = ?${afterClause}${beforeClause}${orderClause}${limitClause}`;

  const parameters = [
    graphId,
    ...(options.after ? [options.after] : []),
    ...(options.before ? [options.before] : []),
    ...(options.limit ? [options.limit] : []),
  ];

  return { query, parameters };
};

const initSchema = (database: Database): void => {
  database.run(`
    CREATE TABLE IF NOT EXISTS events (
      graph_id TEXT NOT NULL,
      event_id TEXT NOT NULL,
      timestamp TEXT NOT NULL,
      type TEXT NOT NULL,
      payload TEXT NOT NULL,
      PRIMARY KEY (graph_id, event_id)
    );
  `);
};

const insertBatch = (
  statement: Statement,
  graphId: string,
  events: readonly GraphEvent[],
): readonly undefined[] =>
  events.map((event) => {
    const storable = serializeEvent(event);
    const payload = JSON.stringify(storable);
    statement.run([graphId, event.eventId, event.timestamp, event.type, payload]);
    return undefined;
  });

const INSERT_EVENT_SQL = `
  INSERT OR IGNORE INTO events (graph_id, event_id, timestamp, type, payload)
  VALUES (?, ?, ?, ?, ?)
`;

const rollbackSafely = (databaseInstance: Database): void => {
  fromThrowable(() => {
    databaseInstance.run('ROLLBACK');
  });
};

const applyEventsInTransaction = (
  databaseInstance: Database,
  graphId: string,
  events: readonly GraphEvent[],
): Result<void, Error> => {
  const beginResult = fromThrowable(() => {
    databaseInstance.run('BEGIN TRANSACTION');
  });
  if (!beginResult.ok) {
    return beginResult;
  }

  const prepareResult = fromThrowable(() => databaseInstance.prepare(INSERT_EVENT_SQL));
  if (!prepareResult.ok) {
    rollbackSafely(databaseInstance);
    return prepareResult;
  }

  const statement = prepareResult.value;
  const batchResult = fromThrowable(() => insertBatch(statement, graphId, events));
  fromThrowable(() => statement.free());
  if (!batchResult.ok) {
    rollbackSafely(databaseInstance);
    return batchResult;
  }

  const commitResult = fromThrowable(() => {
    databaseInstance.run('COMMIT');
  });
  if (!commitResult.ok) {
    rollbackSafely(databaseInstance);
    return commitResult;
  }

  return ok(undefined);
};

interface StagedAppendResult {
  readonly nextDatabase: Database;
  readonly nextData: Uint8Array;
}

const executeStagedAppendEvents = async (
  stagingDatabase: Database,
  persistence: SQLitePersistence,
  graphId: string,
  events: readonly GraphEvent[],
): Promise<Result<StagedAppendResult, Error>> => {
  const txResult = applyEventsInTransaction(stagingDatabase, graphId, events);
  if (!txResult.ok) {
    fromThrowable(() => {
      stagingDatabase.close();
    });
    return txResult;
  }

  const exportResult = fromThrowable(() => stagingDatabase.export());
  if (!exportResult.ok) {
    fromThrowable(() => {
      stagingDatabase.close();
    });
    return exportResult;
  }
  const nextData = exportResult.value;

  const writeResult = await fromAsyncThrowable(async () => {
    await persistence.write(nextData);
    return;
  });
  if (!writeResult.ok) {
    fromThrowable(() => {
      stagingDatabase.close();
    });
    return writeResult;
  }

  return ok({ nextDatabase: stagingDatabase, nextData });
};

const executeGetEvents = (
  databaseInstance: Database,
  graphId: string,
  options: EventLogQueryOptions,
): Result<readonly GraphEvent[], Error> => {
  const rawResult = fromThrowable(() => {
    const { query, parameters } = buildSelectQuery(graphId, options);
    return databaseInstance.exec(query, parameters as (string | number | null)[]);
  });

  if (!rawResult.ok) {
    return rawResult;
  }

  const firstResult = rawResult.value[0];
  if (!firstResult) {
    return ok([]);
  }

  const eventResults = firstResult.values.map(([payload]) => {
    const jsonResult = fromThrowable(() => JSON.parse(payload as string) as unknown);
    return jsonResult.ok ? deserializeEvent(jsonResult.value) : jsonResult;
  });

  const firstError = eventResults.find((r) => !r.ok);
  return firstError && !firstError.ok
    ? firstError
    : ok(
        eventResults
          .map((r) => (r as { ok: true; value: GraphEvent | null }).value)
          .filter((event_): event_ is GraphEvent => event_ !== null),
      );
};

export const createSQLiteEventLog = (persistence?: SQLitePersistence): SQLiteEventLog => {
  let database = null as Database | null;
  let SQL = null as SqlJsStatic | null;
  let lastPersistedData = null as Uint8Array | null;
  let writeQueue: Promise<void> = Promise.resolve();

  const enqueueWrite = <T>(operation: () => Promise<T>): Promise<T> => {
    const next = writeQueue.then(operation);
    writeQueue = next.then(() => undefined).catch(() => undefined);
    return next;
  };

  return {
    init: async (): Promise<Result<void, Error>> =>
      enqueueWrite(async () => {
        if (database) return ok(undefined);

        return fromAsyncThrowable(async () => {
          SQL = await initSqlJs();
          const data = persistence ? await persistence.read() : null;

          if (data) {
            database = new SQL.Database(data);
            lastPersistedData = data;
          } else {
            database = new SQL.Database();
            initSchema(database);
            lastPersistedData = persistence ? database.export() : null;
          }
          return;
        });
      }),

    close: async (): Promise<Result<void, Error>> =>
      enqueueWrite(async () =>
        fromAsyncThrowable(async () => {
          if (database) {
            database.close();
            database = null;
          }
          lastPersistedData = null;
          return;
        }),
      ),

    appendEvents: async (
      graphId: string,
      events: readonly GraphEvent[],
    ): Promise<Result<void, Error>> =>
      enqueueWrite(async () => {
        if (!database || !SQL) {
          return err(new Error('Database not initialized'));
        }
        if (!persistence) {
          return applyEventsInTransaction(database, graphId, events);
        }

        const sqlStatic = SQL;
        const baseData = lastPersistedData ?? database.export();
        const stagingResult = fromThrowable(() => new sqlStatic.Database(baseData));
        if (!stagingResult.ok) {
          return stagingResult;
        }
        const stagedResult = await executeStagedAppendEvents(
          stagingResult.value,
          persistence,
          graphId,
          events,
        );
        if (!stagedResult.ok) {
          return stagedResult;
        }

        const previousDatabase = database;
        database = stagedResult.value.nextDatabase;
        lastPersistedData = stagedResult.value.nextData;
        fromThrowable(() => {
          previousDatabase.close();
        });
        return ok(undefined);
      }),

    getEvents: async (
      graphId: string,
      options: EventLogQueryOptions = {},
    ): Promise<Result<readonly GraphEvent[], Error>> => {
      return database
        ? executeGetEvents(database, graphId, options)
        : err(new Error('Database not initialized'));
    },
  };
};

import type {
  DeviceId,
  EventLogStore,
  Graph,
  GraphEvent,
  GraphSession,
  Result,
} from '@canopy/graph';
import {
  asBatchId,
  asGraphId,
  createDeviceId,
  createGraph,
  createGraphSession,
  createInstant,
  createMergeState,
  err,
  fromAsyncThrowable,
  fromThrowable,
  mergeEvents,
  ok,
} from '@canopy/graph';
import type {
  CanopyV0GraphId,
  CanopyV0HttpMethod,
  CanopyV0InitialCommitRecord,
  CanopyV0InitialGraph,
  CanopyV0ServerRouter,
  CanopyV0ServiceHandlers,
  GraphAccessError,
} from '@canopy/graph-access';
import {
  createCanopyV0InProcessHandlers,
  createCanopyV0ServerRouter,
  createGraphAccessContext,
  createGraphAccessError,
} from '@canopy/graph-access';
import type { WasmHostBindings, WasmHostBindingsOptions } from '@canopy/plugin-host';
import { createWasmHostBindings } from '@canopy/plugin-host';
import type { ServerWebSocket } from 'bun';
import type { AuthorizationPort, Principal } from './auth';
import { createSysGraphAuthorizationPort, extractPrincipalFromRequest } from './auth';
import type { ServerStorageConfig, StorageFactory } from './storage';
import { createStorageFactory } from './storage';
import type { StreamHub, StreamSocketData, StreamSocketHandle } from './stream-hub';
import { createStreamHub, DEFAULT_WS_BUFFER_CAPACITY } from './stream-hub';
import type { CatalogedGraphEntry, PolicyRule, SysGraphManager } from './sysgraph';
import { initializeSysGraph, SYSGRAPH_ID } from './sysgraph';

export type CanopyServerOptions = Readonly<{
  port?: number | undefined;
  hostname?: string | undefined;
  storage?: ServerStorageConfig | undefined;
  deviceId?: DeviceId | undefined;
  initialPolicies?: readonly PolicyRule[] | undefined;
}> &
  Readonly<{
    resolvePrincipal?: (request: Request) => Promise<Principal | undefined> | Principal | undefined;
    authorizationPort?: AuthorizationPort | undefined;
  }>;

export type CanopyServer = Readonly<{
  url: string;
  port: number;
  sysGraph: SysGraphManager;
  handlers: CanopyV0ServiceHandlers;
  router: CanopyV0ServerRouter;
}> &
  Readonly<{
    authorizationPort: AuthorizationPort;
    createPluginHostBindings: (
      principal: Principal,
      graphId: CanopyV0GraphId,
      options?: Omit<WasmHostBindingsOptions, 'authorizationPort'>,
    ) => Promise<Result<WasmHostBindings, GraphAccessError>>;
    close: () => Promise<boolean>;
  }>;

const buildCommitRecordsStep = (
  seqIndex: number,
  sortedSeqs: readonly number[],
  grouped: ReadonlyMap<number, readonly GraphEvent[]>,
  graph: Graph,
  mergeState: ReturnType<typeof createMergeState>,
  records: readonly CanopyV0InitialCommitRecord[],
): readonly CanopyV0InitialCommitRecord[] => {
  const commitSeq = sortedSeqs[seqIndex];
  if (commitSeq === undefined) return records;
  const batchEvents = grouped.get(commitSeq) ?? [];
  const merged = mergeEvents(mergeState, graph, batchEvents);
  const firstEvent = batchEvents[0];
  const record: CanopyV0InitialCommitRecord = {
    commitSeq,
    batchId: firstEvent?.batchId ?? asBatchId(`batch:replayed:${commitSeq}`),
    hlcTimestamp: firstEvent?.hlcTimestamp ?? createInstant(),
    eventIds: batchEvents.map((event) => event.eventId),
    events: batchEvents,
    snapshotGraph: merged.graph,
  };
  return buildCommitRecordsStep(seqIndex + 1, sortedSeqs, grouped, merged.graph, merged.state, [
    ...records,
    record,
  ]);
};

const reconstructCommitLog = (
  graphId: CanopyV0GraphId,
  name: string,
  events: readonly GraphEvent[],
): readonly CanopyV0InitialCommitRecord[] => {
  if (events.length === 0) return [];
  const baseGraphResult = createGraph(asGraphId(graphId), name);
  if (!baseGraphResult.ok) return [];

  const groupedByKey = Object.groupBy(events, (event) => String(event.commitSeq ?? 1));
  const grouped = new Map<number, readonly GraphEvent[]>(
    Object.entries(groupedByKey).flatMap(([seqKey, list]) =>
      list === undefined ? [] : ([[Number(seqKey), list]] as const),
    ),
  );
  const sortedSeqs = [...grouped.keys()].toSorted((a, b) => a - b);
  return buildCommitRecordsStep(
    0,
    sortedSeqs,
    grouped,
    baseGraphResult.value,
    createMergeState(),
    [],
  );
};

const hydrateSingleCatalogEntry = async (
  entry: CatalogedGraphEntry,
  storageFactory: StorageFactory,
  deviceId: DeviceId,
): Promise<Result<CanopyV0InitialGraph, Error>> => {
  const storeResult = await storageFactory.createEventLogStore(entry.graphId);
  if (!storeResult.ok) return storeResult;
  const store = storeResult.value;
  const session: GraphSession = createGraphSession(store, entry.graphId, deviceId);
  const loadResult = await session.load();
  if (!loadResult.ok) return err(new Error(loadResult.error.message));
  const eventsResult = await store.getEvents(entry.graphId);
  if (!eventsResult.ok) return eventsResult;

  const commitLog = reconstructCommitLog(entry.graphId, entry.name, eventsResult.value);
  const lastRecord = commitLog.at(-1);
  return ok({
    graphId: entry.graphId,
    name: entry.name,
    graph: session.graph(),
    session,
    eventLogStore: store,
    createdAt: entry.createdAt,
    updatedAt: lastRecord?.hlcTimestamp ?? entry.createdAt,
    headCommitSeq: lastRecord?.commitSeq ?? 0,
    entitySeqs: session.entitySeqs(),
    commitLog,
  });
};

const hydrateCatalogedGraphs = async (
  sysGraph: SysGraphManager,
  storageFactory: StorageFactory,
  deviceId: DeviceId,
): Promise<Result<readonly CanopyV0InitialGraph[], Error>> => {
  const entries = sysGraph.listCatalogedGraphs().filter((entry) => entry.graphId !== SYSGRAPH_ID);
  const results = await Promise.all(
    entries.map((entry) => hydrateSingleCatalogEntry(entry, storageFactory, deviceId)),
  );
  const failed = results.find((item) => !item.ok);
  return failed && !failed.ok
    ? failed
    : ok(results.flatMap((item) => (item.ok ? [item.value] : [])));
};

interface RouteAuthDescriptor {
  readonly action: string;
  readonly resource: string;
}

const READ_SUB_RESOURCES = new Set(['queries', 'history', 'views', 'settings', 'schema']);
const SUPPORTED_METHODS = new Set<string>(['GET', 'POST', 'PUT', 'PATCH', 'DELETE']);

const resolveRouteAuthDescriptor = (
  method: string,
  pathname: string,
  body: unknown,
): RouteAuthDescriptor => {
  const segments = pathname
    .split('/')
    .map((segment) => segment.trim())
    .filter((segment) => segment.length > 0);

  if (segments[0] === 'v0' && segments[1] === 'graphs') {
    if (segments.length === 2) {
      if (method === 'GET') return { action: 'graph:list', resource: '*' };
      if (method === 'POST') {
        const requestedId =
          typeof body === 'object' &&
          body !== null &&
          'graphId' in body &&
          typeof (body as Readonly<{ graphId?: unknown }>).graphId === 'string'
            ? (body as Readonly<{ graphId: string }>).graphId
            : '*';
        return { action: 'graph:create', resource: requestedId };
      }
    }
    const rawGraphId = segments[2];
    if (rawGraphId !== undefined) {
      const graphId = decodeURIComponent(rawGraphId);
      if (segments.length === 3) {
        if (method === 'GET') return { action: 'graph:read', resource: graphId };
        if (method === 'DELETE') return { action: 'graph:delete', resource: graphId };
      }
      const subResource = segments[3];
      if (subResource === 'streams') return { action: 'stream:subscribe', resource: graphId };
      if (subResource === 'transactions' || subResource === 'drafts') {
        return { action: 'graph:write', resource: graphId };
      }
      if (subResource === 'bundles' || subResource === 'migrations') {
        return { action: method === 'GET' ? 'graph:read' : 'graph:write', resource: graphId };
      }
      if (subResource !== undefined && READ_SUB_RESOURCES.has(subResource)) {
        return { action: 'graph:read', resource: graphId };
      }
    }
  }

  return { action: `http:${method.toLowerCase()}`, resource: pathname };
};

const isSupportedMethod = (method: string): method is CanopyV0HttpMethod =>
  SUPPORTED_METHODS.has(method);

const parseRequestBody = async (
  method: string,
  readText: () => Promise<string>,
): Promise<Result<unknown, GraphAccessError>> => {
  if (['GET', 'HEAD', 'DELETE'].includes(method)) {
    return ok(undefined);
  }
  const textResult = await fromAsyncThrowable(readText);
  if (!textResult.ok) {
    return err(createGraphAccessError('VALIDATION_ERROR', 'Failed to read request body'));
  }
  if (textResult.value.trim().length === 0) {
    return ok(undefined);
  }
  const jsonResult = fromThrowable(() => JSON.parse(textResult.value) as unknown);
  return jsonResult.ok
    ? ok(jsonResult.value)
    : err(createGraphAccessError('VALIDATION_ERROR', 'Invalid JSON request body'));
};

const matchWebSocketStreamPath = (pathname: string): string | undefined => {
  const segments = pathname
    .split('/')
    .map((segment) => segment.trim())
    .filter((segment) => segment.length > 0);
  const isStreamPath =
    segments.length === 5 &&
    segments[0] === 'v0' &&
    segments[1] === 'graphs' &&
    segments[3] === 'streams' &&
    segments[4] === 'ws' &&
    segments[2] !== undefined;
  return isStreamPath && segments[2] !== undefined ? decodeURIComponent(segments[2]) : undefined;
};

const handleWebSocketUpgrade = async (
  parameters: Readonly<{
    upgrade: (data: StreamSocketData) => boolean;
    url: URL;
    wsGraphId: string;
    principal: Principal;
    handlers: CanopyV0ServiceHandlers;
    authorizationPort: AuthorizationPort;
  }>,
): Promise<Response | undefined> => {
  const { upgrade, url, wsGraphId, principal, handlers, authorizationPort } = parameters;
  const authResult = await authorizationPort(principal, 'stream:subscribe', wsGraphId);
  if (!authResult.ok) return Response.json(authResult, { status: 500 });
  if (authResult.value.decision !== 'permit') {
    return Response.json(
      err(
        createGraphAccessError(
          'FORBIDDEN',
          authResult.value.reason ?? 'Stream subscription denied',
        ),
      ),
      { status: 403 },
    );
  }

  const afterCommitSeqRaw = url.searchParams.get('afterCommitSeq');
  const bufferCapacityRaw = url.searchParams.get('bufferCapacity');
  const afterCommitSeq = afterCommitSeqRaw ? Number(afterCommitSeqRaw) : 0;
  const bufferCapacity = bufferCapacityRaw
    ? Math.max(1, Number(bufferCapacityRaw))
    : DEFAULT_WS_BUFFER_CAPACITY;

  const replayResult = await handlers.streams.replayEvents({
    graphId: asGraphId(wsGraphId),
    afterCommitSeq,
    maxReplayCount: bufferCapacity,
  });
  if (!replayResult.ok) {
    const status = replayResult.error.category === 'NOT_FOUND' ? 404 : 400;
    return Response.json(replayResult, { status });
  }

  const upgraded = upgrade({
    graphId: wsGraphId,
    principal,
    afterCommitSeq,
    bufferCapacity,
    initialEnvelopes: replayResult.value.envelopes,
  });
  return upgraded
    ? undefined
    : Response.json(err(createGraphAccessError('VALIDATION_ERROR', 'WebSocket upgrade failed')), {
        status: 400,
      });
};

const handleHttpRequest = async (
  parameters: Readonly<{
    method: string;
    readText: () => Promise<string>;
    signal: AbortSignal;
    url: URL;
    principal: Principal;
    router: CanopyV0ServerRouter;
    authorizationPort: AuthorizationPort;
  }>,
): Promise<Response> => {
  const { method, readText, signal, url, principal, router, authorizationPort } = parameters;
  if (!isSupportedMethod(method)) {
    return Response.json(
      err(createGraphAccessError('VALIDATION_ERROR', `Unsupported method ${method}`)),
      { status: 405 },
    );
  }

  const bodyResult = await parseRequestBody(method, readText);
  if (!bodyResult.ok) {
    return Response.json(bodyResult, { status: 400 });
  }

  const authDescriptor = resolveRouteAuthDescriptor(method, url.pathname, bodyResult.value);
  if (
    (authDescriptor.action === 'graph:create' || authDescriptor.action === 'graph:delete') &&
    authDescriptor.resource === SYSGRAPH_ID
  ) {
    return Response.json(
      err(createGraphAccessError('FORBIDDEN', `Graph ID '${SYSGRAPH_ID}' is reserved`)),
      { status: 403 },
    );
  }

  const authResult = await authorizationPort(
    principal,
    authDescriptor.action,
    authDescriptor.resource,
  );
  if (!authResult.ok) return Response.json(authResult, { status: 500 });
  if (authResult.value.decision !== 'permit') {
    return Response.json(
      err(
        createGraphAccessError(
          'FORBIDDEN',
          authResult.value.reason ??
            `Forbidden: ${authDescriptor.action} on ${authDescriptor.resource}`,
        ),
      ),
      { status: 403 },
    );
  }

  const routeResponse = await router.dispatch({
    method,
    path: `${url.pathname}${url.search}`,
    body: bodyResult.value,
    signal,
  });
  return Response.json(routeResponse.body, { status: routeResponse.status });
};

const buildServerHandlers = (
  rootGraph: Graph,
  initialGraphs: readonly CanopyV0InitialGraph[],
  storageFactory: StorageFactory,
  sysGraphStore: EventLogStore,
  sysGraph: SysGraphManager,
  streamHub: StreamHub,
): CanopyV0ServiceHandlers => {
  const rootContext = createGraphAccessContext({ graph: rootGraph });
  return createCanopyV0InProcessHandlers(rootContext, {
    initialGraphs,
    createEventLogStore: async (graphId) => {
      const created = await storageFactory.createEventLogStore(graphId);
      return created.ok ? created.value : sysGraphStore;
    },
    closeEventLogStore: async (graphId, store) => {
      await storageFactory.closeEventLogStore(graphId, store);
    },
    onGraphCreated: async (summary) => {
      if (summary.graphId === SYSGRAPH_ID) {
        return err(createGraphAccessError('FORBIDDEN', `Graph ID '${SYSGRAPH_ID}' is reserved`));
      }
      const cataloged = await sysGraph.recordGraphCreated(summary);
      return cataloged.ok
        ? ok(undefined)
        : err(createGraphAccessError('INTERNAL_ERROR', cataloged.error.message));
    },
    onGraphDeleted: async (graphId) => {
      if (graphId === SYSGRAPH_ID) {
        return err(
          createGraphAccessError('FORBIDDEN', `Graph ID '${SYSGRAPH_ID}' cannot be deleted`),
        );
      }
      const removed = await sysGraph.recordGraphDeleted(graphId);
      return removed.ok
        ? ok(undefined)
        : err(createGraphAccessError('INTERNAL_ERROR', removed.error.message));
    },
    onCommit: (notification) => {
      streamHub.publishCommit(notification);
      return undefined;
    },
  });
};

const createBindingsFactory =
  (
    handlers: CanopyV0ServiceHandlers,
    storageFactory: StorageFactory,
    authorizationPort: AuthorizationPort,
    deviceId: DeviceId,
  ): CanopyServer['createPluginHostBindings'] =>
  async (principal, graphId, bindingsOptions = {}) => {
    const graphResult = await handlers.graphs.getGraph({ graphId });
    if (!graphResult.ok) return graphResult;
    const storeResult = await storageFactory.createEventLogStore(graphId);
    if (!storeResult.ok) {
      return err(createGraphAccessError('INTERNAL_ERROR', storeResult.error.message));
    }
    const session = createGraphSession(storeResult.value, asGraphId(graphId), deviceId);
    const loadResult = await session.load();
    if (!loadResult.ok) {
      return err(createGraphAccessError('INTERNAL_ERROR', loadResult.error.message));
    }
    const context = createGraphAccessContext({
      graph: session.graph(),
      session,
      eventLogStore: storeResult.value,
      authContext: { userId: principal.principalId, roles: principal.roles },
    });
    return ok(
      createWasmHostBindings(context, {
        ...bindingsOptions,
        authorizationPort: async ({ capability, resource, condition }) => {
          const decisionResult = await authorizationPort(
            principal,
            capability,
            resource,
            condition,
          );
          if (!decisionResult.ok) return decisionResult;
          return ok({
            decision: decisionResult.value.decision,
            ...(decisionResult.value.reason !== undefined && {
              reason: decisionResult.value.reason,
            }),
          });
        },
      }),
    );
  };

const startBunServer = (
  options: CanopyServerOptions,
  handlers: CanopyV0ServiceHandlers,
  router: CanopyV0ServerRouter,
  authorizationPort: AuthorizationPort,
  streamHub: StreamHub,
) => {
  const socketIds = new WeakMap<ServerWebSocket<StreamSocketData>, string>();
  return Bun.serve<StreamSocketData>({
    port: options.port ?? 0,
    hostname: options.hostname ?? '127.0.0.1',
    fetch: async (request, bunServer) => {
      const url = new URL(request.url);
      const principal = await extractPrincipalFromRequest(request, options.resolvePrincipal);
      const wsGraphId =
        request.method === 'GET' ? matchWebSocketStreamPath(url.pathname) : undefined;
      return wsGraphId === undefined
        ? handleHttpRequest({
            method: request.method,
            readText: () => request.text(),
            signal: request.signal,
            url,
            principal,
            router,
            authorizationPort,
          })
        : handleWebSocketUpgrade({
            upgrade: (data) => bunServer.upgrade(request, { data }),
            url,
            wsGraphId,
            principal,
            handlers,
            authorizationPort,
          });
    },
    websocket: {
      open: (ws) => {
        const id = socketIds.get(ws) ?? `ws-${crypto.randomUUID()}`;
        socketIds.set(ws, id);
        const handle: StreamSocketHandle = {
          id,
          data: ws.data,
          sendText: (payload) => ws.send(payload),
          closeSocket: (code, reason) => {
            ws.close(code, reason);
            return true;
          },
        };
        streamHub.registerSocket(handle);
        return undefined;
      },
      message: () => undefined,
      close: (ws) => {
        const socketId = socketIds.get(ws);
        if (socketId !== undefined) {
          streamHub.unregisterSocket(socketId);
        }
        return undefined;
      },
    },
  });
};

export const createCanopyServer = async (
  options: CanopyServerOptions = {},
): Promise<Result<CanopyServer, Error>> => {
  const deviceId = options.deviceId ?? createDeviceId();
  const storageFactory = createStorageFactory(options.storage ?? { backend: 'memory', deviceId });

  const sysGraphStoreResult = await storageFactory.createEventLogStore(SYSGRAPH_ID);
  if (!sysGraphStoreResult.ok) {
    await storageFactory.closeAll();
    return sysGraphStoreResult;
  }

  const sysGraphResult = await initializeSysGraph(
    sysGraphStoreResult.value,
    deviceId,
    options.initialPolicies ?? [],
  );
  if (!sysGraphResult.ok) {
    await storageFactory.closeAll();
    return sysGraphResult;
  }
  const sysGraph = sysGraphResult.value;

  const hydratedResult = await hydrateCatalogedGraphs(sysGraph, storageFactory, deviceId);
  if (!hydratedResult.ok) {
    await storageFactory.closeAll();
    return hydratedResult;
  }

  const dummyGraphResult = createGraph(asGraphId('canopy:server:root'), 'ServerRoot');
  if (!dummyGraphResult.ok) {
    await storageFactory.closeAll();
    return dummyGraphResult;
  }

  const authorizationPort: AuthorizationPort =
    options.authorizationPort ?? createSysGraphAuthorizationPort(sysGraph);
  const streamHub = createStreamHub();
  const handlers = buildServerHandlers(
    dummyGraphResult.value,
    hydratedResult.value,
    storageFactory,
    sysGraphStoreResult.value,
    sysGraph,
    streamHub,
  );
  const router = createCanopyV0ServerRouter(handlers);
  const server = startBunServer(options, handlers, router, authorizationPort, streamHub);

  const close = async (): Promise<boolean> => {
    streamHub.closeAll();
    await server.stop(true);
    await storageFactory.closeAll();
    return true;
  };

  return ok({
    url: server.url.href.replace(/\/$/, ''),
    port: server.port ?? options.port ?? 0,
    sysGraph,
    handlers,
    router,
    authorizationPort,
    createPluginHostBindings: createBindingsFactory(
      handlers,
      storageFactory,
      authorizationPort,
      deviceId,
    ),
    close,
  });
};

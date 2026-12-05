import { afterAll, afterEach, beforeAll, describe, expect, it } from 'bun:test';
import { GlobalRegistrator } from '@happy-dom/global-registrator';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { asActorId, asGraphId, asPrincipalId, ok } from '@canopy/graph';
import type { CanopyV0StreamEnvelope } from '@canopy/graph-access';
import { createCanopyV0Client, createFetchCanopyV0Transport } from '@canopy/graph-access';
import type { CanopyServer } from '../src';
import { createCanopyServer, SYSGRAPH_ID } from '../src';

const temporaryDirectories: string[] = [];
const servers: CanopyServer[] = [];

beforeAll(() => {
  if (GlobalRegistrator.isRegistered) {
    GlobalRegistrator.unregister();
  }
});

afterAll(() => {
  if (!GlobalRegistrator.isRegistered) {
    GlobalRegistrator.register();
  }
});

const createTemporaryDirectory = (): string => {
  const directory = mkdtempSync(path.join(tmpdir(), 'canopy-server-test-'));
  temporaryDirectories.push(directory);
  return directory;
};

const aliceFetch = (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
  const headers = new Headers(init?.headers);
  headers.set('x-canopy-principal', 'principal:alice');
  return fetch(input, { ...init, headers });
};

afterEach(async () => {
  while (servers.length > 0) {
    const server = servers.pop();
    if (server) await server.close();
  }
  while (temporaryDirectories.length > 0) {
    const directory = temporaryDirectories.pop();
    if (directory) rmSync(directory, { recursive: true, force: true });
  }
});

describe('@canopy/server', () => {
  it('enforces default-deny authorization and isolates SysGraph', async () => {
    const serverResult = await createCanopyServer({
      port: 0,
      initialPolicies: [
        {
          ruleId: 'allow-alice-all',
          effect: 'permit',
          principal: 'principal:alice',
          action: '*',
          resource: '*',
        },
        {
          ruleId: 'forbid-alice-delete-protected',
          effect: 'forbid',
          principal: 'principal:alice',
          action: 'graph:delete',
          resource: 'graph:protected',
        },
      ],
    });
    expect(serverResult.ok).toBe(true);
    if (!serverResult.ok) return;
    const server = serverResult.value;
    servers.push(server);

    const anonResponse = await fetch(`${server.url}/v0/graphs`);
    expect(anonResponse.status).toBe(403);

    const client = createCanopyV0Client(
      createFetchCanopyV0Transport({ baseUrl: server.url, fetch: aliceFetch }),
    );

    const listResult = await client.graphs.listGraphs({});
    expect(listResult.ok).toBe(true);
    if (listResult.ok) {
      expect(listResult.value.graphs).toEqual([]);
    }

    const createSysResult = await client.graphs.createGraph({
      graphId: asGraphId(SYSGRAPH_ID),
      name: 'Attempt',
    });
    expect(createSysResult.ok).toBe(false);
    if (!createSysResult.ok) {
      expect(createSysResult.error.category).toBe('FORBIDDEN');
    }

    const deleteSysResult = await client.graphs.deleteGraph({
      graphId: asGraphId(SYSGRAPH_ID),
    });
    expect(deleteSysResult.ok).toBe(false);
    if (!deleteSysResult.ok) {
      expect(deleteSysResult.error.category).toBe('FORBIDDEN');
    }

    const createProtected = await client.graphs.createGraph({
      graphId: asGraphId('graph:protected'),
      name: 'Protected',
    });
    expect(createProtected.ok).toBe(true);

    const deleteProtected = await client.graphs.deleteGraph({
      graphId: asGraphId('graph:protected'),
    });
    expect(deleteProtected.ok).toBe(false);
    if (!deleteProtected.ok) {
      expect(deleteProtected.error.category).toBe('FORBIDDEN');
    }
  });

  it('persists graphs and events across restarts for file and sqlite backends', async () => {
    for (const backend of ['file', 'sqlite'] as const) {
      const dataDirectory = createTemporaryDirectory();
      const firstResult = await createCanopyServer({
        port: 0,
        storage: { backend, dataDir: dataDirectory },
        initialPolicies: [
          {
            ruleId: 'allow-all',
            effect: 'permit',
            principal: '*',
            action: '*',
            resource: '*',
          },
        ],
      });
      expect(firstResult.ok).toBe(true);
      if (!firstResult.ok) continue;
      const firstServer = firstResult.value;

      const client1 = createCanopyV0Client(
        createFetchCanopyV0Transport({ baseUrl: firstServer.url }),
      );
      const graphId = asGraphId(`graph:${backend}:1`);
      const created = await client1.graphs.createGraph({ graphId, name: `${backend} graph` });
      expect(created.ok).toBe(true);

      const committed = await client1.transactions.commitTransaction({
        graphId,
        precondition: { mode: 'unconditional' },
        provenance: {
          principalId: 'principal:test',
          actorId: 'actor:test',
          actorKind: 'user',
          deviceId: '00000000-0000-4000-8000-0000000000a1',
          hlcTimestamp: '1700000000000:0:actor:test',
        },
        operations: [
          {
            kind: 'create-node',
            properties: [{ key: 'title', valueJson: JSON.stringify('Persisted Title') }],
          },
        ],
      });
      expect(committed.ok).toBe(true);
      if (!committed.ok) continue;
      const createdNodeId = committed.value.affectedEntitySeqs[0]?.entityId;
      expect(createdNodeId).toBeDefined();

      await firstServer.close();

      const secondResult = await createCanopyServer({
        port: 0,
        storage: { backend, dataDir: dataDirectory },
      });
      expect(secondResult.ok).toBe(true);
      if (!secondResult.ok) continue;
      const secondServer = secondResult.value;
      servers.push(secondServer);

      const client2 = createCanopyV0Client(
        createFetchCanopyV0Transport({ baseUrl: secondServer.url }),
      );
      const listed = await client2.graphs.listGraphs({});
      expect(listed.ok).toBe(true);
      if (listed.ok) {
        expect(listed.value.graphs.map((g) => g.graphId)).toEqual([graphId]);
      }

      const queried = await client2.queries.queryNodes({
        graphId,
        nodeId: createdNodeId,
      });
      expect(queried.ok).toBe(true);
      if (!queried.ok) {
        continue;
      }

      expect(queried.value.nodes.length).toBe(1);
      expect(queried.value.nodes[0]?.nodeId).toBe(createdNodeId);
    }
  });

  it('streams replayed and live commits over WebSocket and rejects unauthorized upgrades', async () => {
    const serverResult = await createCanopyServer({
      port: 0,
      initialPolicies: [
        {
          ruleId: 'allow-alice',
          effect: 'permit',
          principal: 'principal:alice',
          action: '*',
          resource: '*',
        },
      ],
    });
    expect(serverResult.ok).toBe(true);
    if (!serverResult.ok) return;
    const server = serverResult.value;
    servers.push(server);

    const client = createCanopyV0Client(
      createFetchCanopyV0Transport({ baseUrl: server.url, fetch: aliceFetch }),
    );
    const graphId = asGraphId('graph:ws:1');
    const provenance = {
      principalId: 'principal:alice',
      actorId: 'actor:alice',
      actorKind: 'user' as const,
      deviceId: '00000000-0000-4000-8000-0000000000a1',
      hlcTimestamp: '1700000000000:0:actor:alice',
    };
    await client.graphs.createGraph({ graphId, name: 'WS Graph' });
    await client.transactions.commitTransaction({
      graphId,
      precondition: { mode: 'unconditional' },
      provenance,
      operations: [{ kind: 'create-node', properties: [] }],
    });

    const wsUrl = server.url.replace(/^http/, 'ws');
    const unauthorizedResponse = await fetch(
      `${server.url}/v0/graphs/${encodeURIComponent(graphId)}/streams/ws`,
    );
    expect(unauthorizedResponse.status).toBe(403);

    const received: CanopyV0StreamEnvelope[] = [];
    const ws = new WebSocket(
      `${wsUrl}/v0/graphs/${encodeURIComponent(graphId)}/streams/ws?afterCommitSeq=0`,
      { headers: { 'x-canopy-principal': 'principal:alice' } } as never,
    );
    ws.addEventListener('message', (event) => {
      received.push(JSON.parse(String(event.data)) as CanopyV0StreamEnvelope);
    });

    await new Promise<void>((resolve, reject) => {
      ws.addEventListener('open', () => resolve());
      ws.addEventListener('error', () => reject(new Error('WebSocket failed to open')));
    });

    await new Promise((resolve) => setTimeout(resolve, 30));
    const commit2 = await client.transactions.commitTransaction({
      graphId,
      precondition: { mode: 'unconditional' },
      provenance: {
        ...provenance,
        hlcTimestamp: '1700000000001:0:actor:alice',
      },
      operations: [{ kind: 'create-node', properties: [] }],
    });
    expect(commit2.ok).toBe(true);
    await new Promise((resolve) => setTimeout(resolve, 50));
    ws.close();

    expect(received.length).toBeGreaterThanOrEqual(2);
    expect(received[0]?.kind).toBe('event');
    expect(received[1]?.kind).toBe('event');
  });

  it('wires SysGraph authorizationPort into plugin-host non-hermetic bindings', async () => {
    const serverResult = await createCanopyServer({
      port: 0,
      initialPolicies: [
        {
          ruleId: 'allow-plugin-admin',
          effect: 'permit',
          principal: 'principal:plugin-user',
          action: '*',
          resource: '*',
        },
        {
          ruleId: 'allow-clock',
          effect: 'permit',
          principal: 'principal:plugin-user',
          action: 'clock:now',
          resource: '*',
        },
        {
          ruleId: 'forbid-etc',
          effect: 'forbid',
          principal: 'principal:plugin-user',
          action: 'fs:read',
          resource: '/etc/*',
        },
      ],
    });
    expect(serverResult.ok).toBe(true);
    if (!serverResult.ok) return;
    const server = serverResult.value;
    servers.push(server);

    const principal = {
      principalId: asPrincipalId('principal:plugin-user'),
      actorId: asActorId('actor:plugin-user'),
      actorKind: 'plugin' as const,
      roles: [],
    };
    const graphId = asGraphId('graph:plugin:1');
    await server.handlers.graphs.createGraph({ graphId, name: 'Plugin Graph' });

    const bindingsResult = await server.createPluginHostBindings(principal, graphId, {
      boundToken: 'fs:read clock:now',
      filesystemHandler: {
        read: async ({ path: filePath }) => ok({ path: filePath }),
        write: async () => ok({}),
        list: async () => ok({}),
      },
      clockHandler: {
        now: async () => ok({ ok: true }),
        schedule: async () => ok({}),
      },
    });
    expect(bindingsResult.ok).toBe(true);
    if (!bindingsResult.ok) return;

    const clockOk = await bindingsResult.value.clock.now('ignored', '{}');
    expect(clockOk.ok).toBe(true);

    const fsDenied = await bindingsResult.value.filesystem.read(
      'ignored',
      JSON.stringify({ path: '/etc/shadow' }),
    );
    expect(fsDenied.ok).toBe(false);
    if (!fsDenied.ok) {
      expect(fsDenied.error.code).toBe('PermissionDenied');
    }
  });
});

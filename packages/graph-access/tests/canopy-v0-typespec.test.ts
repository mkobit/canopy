import { describe, expect, test } from 'bun:test';
import {
  SYSTEM_IDS,
  asDeviceId,
  asEdgeId,
  asGraphId,
  asNodeId,
  asShapeId,
  createEdgeId,
  createEventId,
  createGraphSession,
  createInstant,
  err,
  ok,
  type GraphEvent,
} from '@canopy/graph';
import { createInMemoryEventStore } from '@canopy/storage';
import {
  CANOPY_V0_ROUTES,
  createCanopyV0Client,
  createCanopyV0InProcessHandlers,
  createCanopyV0ServerRouter,
  createFetchCanopyV0Transport,
  createGraphAccessContext,
  createInProcessCanopyV0Transport,
  type CanopyV0ActorProvenance,
} from '../src';

const provenance: CanopyV0ActorProvenance = {
  principalId: 'principal-alice',
  actorId: 'alice',
  actorKind: 'user',
  deviceId: '00000000-0000-4000-8000-0000000000a1',
  hlcTimestamp: '1700000000000:0:alice',
};

const setupSdk = async () => {
  const store = createInMemoryEventStore();
  const graphId = asGraphId('00000000-0000-7000-8000-000000000101');
  const deviceId = asDeviceId('00000000-0000-4000-8000-0000000000a1');
  const session = createGraphSession(store, graphId, deviceId);
  await session.load();

  const context = createGraphAccessContext({
    graph: session.graph(),
    session,
    eventLogStore: store,
  });
  const handlers = createCanopyV0InProcessHandlers(context);
  const router = createCanopyV0ServerRouter(handlers);
  const client = createCanopyV0Client(createInProcessCanopyV0Transport(router));

  return { graphId, session, router, client };
};

describe('TypeSpec canopy.v0 server router and client SDK', () => {
  test('exposes routes for all 6 TypeSpec namespaces', () => {
    const namespaces = new Set(CANOPY_V0_ROUTES.map((route) => route.namespace));
    expect([...namespaces]).toEqual([
      'Graphs',
      'Transactions',
      'Queries',
      'Views',
      'Bundles',
      'Streams',
    ]);
  });

  test('supports Graphs CRUD, Graph CAS, and Fetch transport bridging', async () => {
    const { graphId, router, client } = await setupSdk();

    const listResult = await client.graphs.listGraphs();
    expect(listResult.ok).toBe(true);
    if (!listResult.ok) return;
    expect(listResult.value.graphs.map((g) => g.graphId)).toContain(graphId);

    const created = await client.graphs.createGraph({ name: 'Secondary Graph', provenance });
    expect(created.ok).toBe(true);
    if (!created.ok) return;
    const secondGraphId = created.value.graphId;

    // Exercise createFetchCanopyV0Transport against the same server router.
    const fetchClient = createCanopyV0Client(
      createFetchCanopyV0Transport({
        baseUrl: 'https://canopy.local',
        fetch: async (input, init) => {
          const url = new URL(input);
          const body =
            typeof init?.body === 'string' ? (JSON.parse(init.body) as unknown) : undefined;
          const routed = await router.dispatch({
            method: (init?.method ?? 'GET') as 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE',
            path: `${url.pathname}${url.search}`,
            body,
          });
          return Response.json(routed.body, {
            status: routed.status,
          });
        },
      }),
    );

    const fetched = await fetchClient.graphs.getGraph({
      graphId: secondGraphId,
      consistency: { minCommitSeq: 0 },
    });
    expect(fetched.ok).toBe(true);
    if (!fetched.ok) return;
    expect(fetched.value.name).toBe('Secondary Graph');

    const conflictDelete = await fetchClient.graphs.deleteGraph({
      graphId: secondGraphId,
      expectedGraphSeq: 99,
    });
    expect(conflictDelete.ok).toBe(false);
    if (!conflictDelete.ok) {
      expect(conflictDelete.error.category).toBe('CONCURRENCY_CONFLICT');
    }

    const okDelete = await fetchClient.graphs.deleteGraph({
      graphId: secondGraphId,
      expectedGraphSeq: 0,
    });
    expect(okDelete.ok).toBe(true);
  });

  test('supports atomic multi-entity batch commits, Entity/Graph CAS, drafts, and minCommitSeq reads', async () => {
    const { graphId, client } = await setupSdk();

    const batch1 = await client.transactions.commitTransaction({
      graphId,
      provenance,
      precondition: { mode: 'unconditional' },
      operations: [
        {
          kind: 'create-node',
          entityId: 'node-raw-1',
          properties: [{ key: 'title', valueJson: JSON.stringify('Raw capture') }],
        },
        {
          kind: 'create-node',
          entityId: 'node-proxy-wiki',
          shapeId: SYSTEM_IDS.PROXY,
          properties: [
            {
              key: 'uri',
              valueJson: JSON.stringify('https://en.wikipedia.org/wiki/Graph'),
            },
          ],
        },
        {
          kind: 'create-edge',
          entityId: 'edge-ref-1',
          shapeId: SYSTEM_IDS.EDGE_REFERENCES,
          sourceNodeId: 'node-raw-1',
          targetNodeId: 'node-proxy-wiki',
        },
      ],
    });
    expect(batch1.ok).toBe(true);
    if (!batch1.ok) return;
    expect(batch1.value.commitSeq).toBe(1);

    // minCommitSeq read-your-writes succeeds for 1, conflicts for 2
    const proxyLookup = await client.queries.queryNodes({
      graphId,
      canonicalUri: 'https://en.wikipedia.org/wiki/Graph',
      consistency: { minCommitSeq: 1 },
    });
    expect(proxyLookup.ok).toBe(true);
    if (proxyLookup.ok) {
      expect(proxyLookup.value.nodes.map((n) => n.nodeId)).toEqual(['node-proxy-wiki']);
      expect(proxyLookup.value.nodes[0]?.shapeId).toBe(SYSTEM_IDS.PROXY);
    }

    const allNodes = await client.queries.queryNodes({
      graphId,
      consistency: { minCommitSeq: 1 },
    });
    expect(allNodes.ok).toBe(true);
    if (allNodes.ok) {
      const rawNode = allNodes.value.nodes.find((n) => n.nodeId === 'node-raw-1');
      expect(rawNode?.shapeId).toBeUndefined();
    }

    const aheadRead = await client.queries.queryNodes({
      graphId,
      consistency: { minCommitSeq: 2, timeoutMs: 0 },
    });
    expect(aheadRead.ok).toBe(false);
    if (!aheadRead.ok) {
      expect(aheadRead.error.category).toBe('CONCURRENCY_CONFLICT');
    }

    // Entity CAS: stale expectedSeq fails, current expectedSeq succeeds
    const staleCas = await client.transactions.commitTransaction({
      graphId,
      provenance,
      precondition: {
        mode: 'entity-cas',
        expectedEntitySeq: [{ entityId: 'node-raw-1', expectedSeq: 0 }],
      },
      operations: [
        {
          kind: 'update-node-properties',
          entityId: 'node-raw-1',
          properties: [{ key: 'title', valueJson: JSON.stringify('Stale edit') }],
        },
      ],
    });
    expect(staleCas.ok).toBe(false);
    if (!staleCas.ok) {
      expect(staleCas.error.category).toBe('CONCURRENCY_CONFLICT');
    }

    const validCas = await client.transactions.commitTransaction({
      graphId,
      provenance,
      precondition: {
        mode: 'entity-cas',
        expectedEntitySeq: [{ entityId: 'node-raw-1', expectedSeq: 1 }],
      },
      operations: [
        {
          kind: 'update-node-properties',
          entityId: 'node-raw-1',
          properties: [{ key: 'title', valueJson: JSON.stringify('Claimed edit') }],
        },
      ],
    });
    expect(validCas.ok).toBe(true);
    if (!validCas.ok) return;
    expect(validCas.value.commitSeq).toBe(2);

    // Point-in-time snapshot at commitSeq 1 shows original title before commit 2
    const snap1 = await client.queries.getHistorySnapshot({ graphId, atCommitSeq: 1 });
    expect(snap1.ok).toBe(true);
    if (snap1.ok) {
      const nodeAt1 = snap1.value.nodes.find((n) => n.nodeId === 'node-raw-1');
      expect(nodeAt1?.shapeId).toBeUndefined();
      expect(nodeAt1?.properties.find((p) => p.key === 'title')?.valueJson).toBe('"Raw capture"');
    }

    // Draft lifecycle: create -> stage -> commit, plus discard
    const draft = await client.transactions.createDraft({ graphId, provenance });
    expect(draft.ok).toBe(true);
    if (!draft.ok) return;
    const staged = await client.transactions.stageDraftOperations({
      graphId,
      draftId: draft.value.draftId,
      operations: [{ kind: 'create-node', entityId: 'node-from-draft' }],
    });
    expect(staged.ok).toBe(true);
    if (staged.ok) {
      expect(staged.value.stagedOperationCount).toBe(1);
    }
    const committedDraft = await client.transactions.commitDraft({
      graphId,
      draftId: draft.value.draftId,
      provenance,
    });
    expect(committedDraft.ok).toBe(true);
    if (committedDraft.ok) {
      expect(committedDraft.value.commitSeq).toBe(3);
    }

    const draft2 = await client.transactions.createDraft({ graphId, provenance });
    expect(draft2.ok).toBe(true);
    if (!draft2.ok) return;
    const discarded = await client.transactions.discardDraft({
      graphId,
      draftId: draft2.value.draftId,
    });
    expect(discarded.ok).toBe(true);
    if (discarded.ok) {
      expect(discarded.value.status).toBe('discarded');
    }
  });

  test('supports decoupled Views with RenderSelector cycles, settings cascade, bundles, migrations, and streams', async () => {
    const { graphId, session, client } = await setupSdk();

    const deviceId = asDeviceId('00000000-0000-4000-8000-0000000000a1');
    const setupEvents: readonly GraphEvent[] = [
      {
        type: 'NodeCreated',
        eventId: createEventId(),
        id: asNodeId('view:standalone'),
        shapeId: SYSTEM_IDS.VIEW_DEFINITION,
        properties: new Map([
          ['name', 'Scratchpad'],
          ['layout', 'layout-stack'],
          ['bindingKind', 'standalone'],
          ['rendererPluginRef', 'system:markdown'],
        ]),
        timestamp: createInstant(),
        deviceId,
      },
      {
        type: 'NodeCreated',
        eventId: createEventId(),
        id: asNodeId('view:cycle-a'),
        shapeId: SYSTEM_IDS.VIEW_DEFINITION,
        properties: new Map([
          ['name', 'Cycle A'],
          ['layout', 'layout-stack'],
        ]),
        timestamp: createInstant(),
        deviceId,
      },
      {
        type: 'EdgeCreated',
        eventId: createEventId(),
        id: createEdgeId(),
        shapeId: asShapeId('system:edgetype:render-selector'),
        source: asNodeId('view:cycle-a'),
        target: asNodeId('view:cycle-a'),
        properties: new Map<string, string | number>([
          ['context', 'default'],
          ['priority', 10],
        ]),
        timestamp: createInstant(),
        deviceId,
      },
      {
        type: 'NodeCreated',
        eventId: createEventId(),
        id: asNodeId('setting:shape-density'),
        shapeId: SYSTEM_IDS.USER_SETTING,
        properties: new Map([
          ['schemaId', SYSTEM_IDS.SETTING_DISPLAY_DENSITY],
          ['scopeType', 'type'],
          ['scopeTarget', 'shape:task'],
          ['value', JSON.stringify('compact')],
        ]),
        timestamp: createInstant(),
        deviceId,
      },
    ];
    const directCommit = await session.commit(setupEvents);
    expect(directCommit.ok).toBe(true);

    // Standalone view resolution without any Query
    const standaloneView = await client.views.resolveView({
      graphId,
      viewNodeId: 'view:standalone',
    });
    expect(standaloneView.ok).toBe(true);
    if (standaloneView.ok) {
      expect(standaloneView.value.view.bindingKind).toBe('standalone');
      expect(standaloneView.value.cycleDetected).toBe(false);
      expect(standaloneView.value.leafRenderer).toBe('system:markdown');
    }

    // Cycle detection on looping RenderSelector
    const cycledView = await client.views.resolveView({
      graphId,
      viewNodeId: 'view:cycle-a',
    });
    expect(cycledView.ok).toBe(true);
    if (cycledView.ok) {
      expect(cycledView.value.cycleDetected).toBe(true);
    }

    // Missing or non-ViewDefinition viewNodeId returns NOT_FOUND
    const missingView = await client.views.resolveView({
      graphId,
      viewNodeId: 'view:does-not-exist',
    });
    expect(missingView.ok).toBe(false);
    if (!missingView.ok) {
      expect(missingView.error.category).toBe('NOT_FOUND');
    }

    const nonViewTarget = await client.views.resolveView({
      graphId,
      viewNodeId: 'setting:shape-density',
    });
    expect(nonViewTarget.ok).toBe(false);
    if (!nonViewTarget.ok) {
      expect(nonViewTarget.error.category).toBe('NOT_FOUND');
    }

    // Multi-hop RenderSelector chain with context, USES_RENDERER leaf termination, and maxDepth
    const chainSetupEvents: readonly GraphEvent[] = [
      {
        type: 'NodeCreated',
        eventId: createEventId(),
        id: asNodeId('renderer:custom-card'),
        properties: new Map([['name', 'Custom Card Renderer']]),
        timestamp: createInstant(),
        deviceId,
      },
      {
        type: 'NodeCreated',
        eventId: createEventId(),
        id: asNodeId('view:chain-root'),
        shapeId: SYSTEM_IDS.VIEW_DEFINITION,
        properties: new Map([
          ['name', 'Chain Root'],
          ['layout', 'layout-stack'],
        ]),
        timestamp: createInstant(),
        deviceId,
      },
      {
        type: 'NodeCreated',
        eventId: createEventId(),
        id: asNodeId('view:chain-leaf'),
        shapeId: SYSTEM_IDS.VIEW_DEFINITION,
        properties: new Map([
          ['name', 'Chain Leaf'],
          ['layout', 'layout-card'],
        ]),
        timestamp: createInstant(),
        deviceId,
      },
      {
        type: 'EdgeCreated',
        eventId: createEventId(),
        id: createEdgeId(),
        shapeId: asShapeId('system:edgetype:render-selector'),
        source: asNodeId('view:chain-root'),
        target: asNodeId('view:chain-leaf'),
        properties: new Map<string, string | number>([
          ['context', 'compact'],
          ['priority', 5],
        ]),
        timestamp: createInstant(),
        deviceId,
      },
      {
        type: 'EdgeCreated',
        eventId: createEventId(),
        id: createEdgeId(),
        shapeId: asShapeId('system:edgetype:uses-renderer'),
        source: asNodeId('view:chain-leaf'),
        target: asNodeId('renderer:custom-card'),
        properties: new Map(),
        timestamp: createInstant(),
        deviceId,
      },
    ];
    const chainCommit = await session.commit(chainSetupEvents);
    expect(chainCommit.ok).toBe(true);

    const chainedView = await client.views.resolveView({
      graphId,
      viewNodeId: 'view:chain-root',
      context: 'compact',
    });
    expect(chainedView.ok).toBe(true);
    if (chainedView.ok) {
      expect(chainedView.value.cycleDetected).toBe(false);
      expect(chainedView.value.view.viewNodeId).toBe('view:chain-leaf');
      expect(chainedView.value.resolvedPathViewIds).toEqual(['view:chain-root', 'view:chain-leaf']);
      expect(chainedView.value.leafRenderer).toBe('layout-card');
    }

    const depthLimitedView = await client.views.resolveView({
      graphId,
      viewNodeId: 'view:chain-root',
      context: 'compact',
      maxDepth: 0,
    });
    expect(depthLimitedView.ok).toBe(true);
    if (depthLimitedView.ok) {
      expect(depthLimitedView.value.cycleDetected).toBe(true);
      expect(depthLimitedView.value.resolvedPathViewIds).toEqual(['view:chain-root']);
    }

    // Setting resolution cascade (shape override + schema default fallback)
    const setting = await client.views.resolveSetting({
      graphId,
      key: 'display-density',
      shapeId: 'shape:task',
    });
    expect(setting.ok).toBe(true);
    if (setting.ok) {
      expect(setting.value.found).toBe(true);
      expect(setting.value.resolvedScope).toBe('shape');
      expect(setting.value.valueJson).toBe('"compact"');
    }

    const defaultSetting = await client.views.resolveSetting({
      graphId,
      key: 'display-density',
    });
    expect(defaultSetting.ok).toBe(true);
    if (defaultSetting.ok) {
      expect(defaultSetting.value.found).toBe(true);
      expect(defaultSetting.value.resolvedScope).toBe('default');
      expect(defaultSetting.value.valueJson).toBe('"comfortable"');
    }

    // Bundles & Schema & Migrations
    const blockedInstall = await client.bundles.installBundle({
      graphId,
      bundle: {
        bundleId: 'bundle.beads.pro',
        name: 'Beads Pro',
        version: '1.0.0',
        shapeIds: [],
        queryNodeIds: [],
        viewNodeIds: [],
        pluginIds: [],
        activationKeyRequired: true,
      },
      provenance,
    });
    expect(blockedInstall.ok).toBe(false);
    if (!blockedInstall.ok) {
      expect(blockedInstall.error.category).toBe('FORBIDDEN');
    }

    const okInstall = await client.bundles.installBundle({
      graphId,
      bundle: {
        bundleId: 'bundle.beads',
        name: 'Beads',
        version: '1.0.0',
        shapeIds: [],
        queryNodeIds: [],
        viewNodeIds: [],
        pluginIds: [],
        activationKeyRequired: false,
      },
      provenance,
    });
    expect(okInstall.ok).toBe(true);

    const migration = await client.bundles.registerShapeMigration({
      graphId,
      fromShapeId: 'shape:task@1',
      toShapeId: 'shape:task@2',
      transformWasmRef: 'sha256:abc',
      provenance,
    });
    expect(migration.ok).toBe(true);

    const schema = await client.bundles.getSchema({ graphId });
    expect(schema.ok).toBe(true);
    if (schema.ok) {
      expect(schema.value.migrations.length).toBe(1);
    }

    // Streams replay and gap/overflow checks
    const replay = await client.streams.replayEvents({ graphId, afterCommitSeq: 0 });
    expect(replay.ok).toBe(true);
    if (replay.ok) {
      expect(replay.value.envelopes.length).toBeGreaterThanOrEqual(2);
    }

    const replayGap = await client.streams.replayEvents({
      graphId,
      afterCommitSeq: 0,
      maxReplayCount: 1,
    });
    expect(replayGap.ok).toBe(true);
    if (replayGap.ok) {
      expect(replayGap.value.envelopes[0]?.kind).toBe('gap');
    }

    const overflow = await client.streams.subscribeEvents({
      graphId,
      afterCommitSeq: 0,
      bufferCapacity: 1,
    });
    expect(overflow.ok).toBe(true);
    if (overflow.ok) {
      expect(overflow.value.envelopes[0]?.kind).toBe('overflow_disconnect');
    }
  });

  test('serializes concurrent commits, drafts, and deleteGraph, and validates batchId', async () => {
    const { client } = await setupSdk();
    const graphId = 'concurrent-v0-g1';

    const created = await client.graphs.createGraph({ graphId, name: 'Concurrent Test' });
    expect(created.ok).toBe(true);

    const emptyBatchIdResult = await client.transactions.commitTransaction({
      graphId,
      operations: [],
      provenance,
      precondition: { mode: 'unconditional' },
      batchId: '',
    });
    expect(emptyBatchIdResult.ok).toBe(false);
    if (!emptyBatchIdResult.ok) {
      expect(emptyBatchIdResult.error.category).toBe('VALIDATION_ERROR');
    }

    const echoBatchIdResult = await client.transactions.commitTransaction({
      graphId,
      operations: [],
      provenance,
      precondition: { mode: 'unconditional' },
      batchId: 'batch:caller-echo',
    });
    expect(echoBatchIdResult.ok).toBe(true);
    if (echoBatchIdResult.ok) {
      expect(echoBatchIdResult.value.batchId).toBe('batch:caller-echo');
    }

    const draft = await client.transactions.createDraft({ graphId, draftId: 'draft:concurrent' });
    expect(draft.ok).toBe(true);
    await client.transactions.stageDraftOperations({
      graphId,
      draftId: 'draft:concurrent',
      operations: [
        {
          kind: 'create-node',
          entityId: 'node:drafted',
          properties: [{ key: 'label', valueJson: '"from-draft"' }],
        },
      ],
    });

    const [commit1, commit2, draftCommit] = await Promise.all([
      client.transactions.commitTransaction({
        graphId,
        operations: [
          {
            kind: 'create-node',
            entityId: 'node:c1',
            properties: [{ key: 'label', valueJson: '"c1"' }],
          },
        ],
        provenance,
        precondition: { mode: 'unconditional' },
      }),
      client.transactions.commitTransaction({
        graphId,
        operations: [
          {
            kind: 'create-node',
            entityId: 'node:c2',
            properties: [{ key: 'label', valueJson: '"c2"' }],
          },
        ],
        provenance,
        precondition: { mode: 'unconditional' },
      }),
      client.transactions.commitDraft({
        graphId,
        draftId: 'draft:concurrent',
        provenance,
      }),
    ]);

    expect(commit1.ok).toBe(true);
    expect(commit2.ok).toBe(true);
    // Draft had baseCommitSeq=1 (after echoBatchIdRes); commit1/commit2 ran before it under the lock
    expect(draftCommit.ok).toBe(false);
    if (!draftCommit.ok) {
      expect(draftCommit.error.category).toBe('CONCURRENCY_CONFLICT');
    }

    const [lateCommit, deleted] = await Promise.all([
      client.transactions.commitTransaction({
        graphId,
        operations: [
          {
            kind: 'create-node',
            entityId: 'node:c3',
            properties: [{ key: 'label', valueJson: '"c3"' }],
          },
        ],
        provenance,
        precondition: { mode: 'unconditional' },
      }),
      client.graphs.deleteGraph({ graphId }),
    ]);

    expect(lateCommit.ok).toBe(true);
    expect(deleted.ok).toBe(true);

    const afterDelete = await client.graphs.getGraph({ graphId });
    expect(afterDelete.ok).toBe(false);
    if (!afterDelete.ok) {
      expect(afterDelete.error.category).toBe('NOT_FOUND');
    }
  });

  test('supports open edges, commit warnings/error details, canonicalUri validation, and schema constraints', async () => {
    const { client } = await setupSdk();
    const created = await client.graphs.createGraph({
      graphId: asGraphId('22222222-2222-4222-8222-222222222222'),
      name: 'Bead D Test Graph',
    });
    expect(created.ok).toBe(true);
    if (!created.ok) return;
    const graphId = created.value.graphId;

    // 1. Open edge creation and query (shapeId omitted)
    const openCommit = await client.transactions.commitTransaction({
      graphId,
      provenance,
      precondition: { mode: 'unconditional' },
      operations: [
        {
          kind: 'create-node',
          entityId: 'node:open-a',
          properties: [{ key: 'title', valueJson: JSON.stringify('A') }],
        },
        {
          kind: 'create-node',
          entityId: 'node:open-b',
          properties: [{ key: 'title', valueJson: JSON.stringify('B') }],
        },
        {
          kind: 'create-edge',
          entityId: 'edge:open-1',
          sourceNodeId: 'node:open-a',
          targetNodeId: 'node:open-b',
          properties: [{ key: 'note', valueJson: JSON.stringify('open edge') }],
        },
      ],
    });
    expect(openCommit.ok).toBe(true);
    if (!openCommit.ok) return;
    expect(openCommit.value.warnings).toEqual([]);

    const queriedEdges = await client.queries.queryEdges({
      graphId,
      edgeId: asEdgeId('edge:open-1'),
    });
    expect(queriedEdges.ok).toBe(true);
    if (queriedEdges.ok) {
      expect(queriedEdges.value.edges).toHaveLength(1);
      expect(queriedEdges.value.edges[0]?.shapeId).toBeUndefined();
    }

    // 2. Validation error returns GraphAccessError.details with batchId + errors
    const invalidCommit = await client.transactions.commitTransaction({
      graphId,
      batchId: 'batch:invalid-1',
      provenance,
      precondition: { mode: 'unconditional' },
      operations: [
        {
          kind: 'create-node',
          entityId: 'node:missing-shape',
          shapeId: asShapeId('shape:does-not-exist'),
          properties: [],
        },
      ],
    });
    expect(invalidCommit.ok).toBe(false);
    if (!invalidCommit.ok) {
      expect(invalidCommit.error.category).toBe('VALIDATION_ERROR');
      expect(invalidCommit.error.details).toEqual({
        batchId: 'batch:invalid-1',
        errors: [
          expect.objectContaining({
            code: 'SHAPE_NOT_FOUND',
            severity: 'error',
            entityKind: 'node',
            entityId: 'node:missing-shape',
          }),
        ],
      });
    }

    // 3. Invalid canonicalUri returns VALIDATION_ERROR
    const invalidUriQuery = await client.queries.queryNodes({
      graphId,
      canonicalUri: 'javascript:alert(1)',
    });
    expect(invalidUriQuery.ok).toBe(false);
    if (!invalidUriQuery.ok) {
      expect(invalidUriQuery.error.category).toBe('VALIDATION_ERROR');
    }

    // 4. Schema includes valueKind, constraints, inline specs, and maps legacy 'list' to text/many
    const legacyPtCommit = await client.transactions.commitTransaction({
      graphId,
      provenance,
      precondition: { mode: 'unconditional' },
      operations: [
        {
          kind: 'create-node',
          entityId: 'pt:legacy-list',
          shapeId: SYSTEM_IDS.PROPERTY_TYPE,
          properties: [
            { key: 'name', valueJson: JSON.stringify('tags') },
            { key: 'namespace', valueJson: JSON.stringify('user') },
            { key: 'valueKind', valueJson: JSON.stringify('list') },
          ],
        },
        {
          kind: 'create-node',
          entityId: 'shape:inline-legacy',
          shapeId: SYSTEM_IDS.SHAPE,
          properties: [
            { key: 'name', valueJson: JSON.stringify('LegacyShape') },
            { key: 'namespace', valueJson: JSON.stringify('user') },
            { key: 'entityKind', valueJson: JSON.stringify('node') },
            { key: 'closed', valueJson: JSON.stringify(false) },
            {
              key: 'properties',
              valueJson: JSON.stringify([
                {
                  kind: 'inline',
                  definition: {
                    name: 'items',
                    valueKind: 'list',
                    required: false,
                    min: 1,
                  },
                },
              ]),
            },
          ],
        },
      ],
    });
    expect(legacyPtCommit.ok).toBe(true);

    const schema = await client.bundles.getSchema({ graphId });
    expect(schema.ok).toBe(true);
    if (!schema.ok) return;
    const legacyPt = schema.value.propertyTypes.find(
      (pt) => pt.propertyTypeId === 'pt:legacy-list',
    );
    expect(legacyPt).toEqual({
      propertyTypeId: 'pt:legacy-list',
      name: 'tags',
      valueKind: 'text',
      cardinality: 'many',
    });

    const inlineShape = schema.value.shapes.find(
      (shape) => shape.shapeId === 'shape:inline-legacy',
    );
    expect(inlineShape?.properties[0]).toEqual({
      key: 'items',
      required: false,
      cardinality: 'many',
      inline: {
        valueKind: 'text',
        constraints: { min: 1 },
      },
    });
  });

  test('returns accurate historical snapshotCommitSeq and entitySeq across atEventId, atCommitSeq, atTimestamp, and consistency reads', async () => {
    const { graphId, client } = await setupSdk();

    // Commit 1: create nodes, edge, and a stored query
    const commit1 = await client.transactions.commitTransaction({
      graphId,
      provenance,
      precondition: { mode: 'unconditional' },
      operations: [
        {
          kind: 'create-node',
          entityId: 'hist-node-1',
          properties: [{ key: 'title', valueJson: JSON.stringify('Revision 1') }],
        },
        {
          kind: 'create-node',
          entityId: 'hist-node-2',
          properties: [{ key: 'title', valueJson: JSON.stringify('Target') }],
        },
        {
          kind: 'create-edge',
          entityId: 'hist-edge-1',
          sourceNodeId: 'hist-node-1',
          targetNodeId: 'hist-node-2',
          properties: [{ key: 'weight', valueJson: JSON.stringify(1) }],
        },
      ],
    });
    expect(commit1.ok).toBe(true);
    if (!commit1.ok) return;
    expect(commit1.value.commitSeq).toBe(1);

    await new Promise((resolve) => setTimeout(resolve, 10));
    const timestampBetweenCommits = createInstant();
    await new Promise((resolve) => setTimeout(resolve, 10));

    // Commit 2: update node and delete edge
    const commit2 = await client.transactions.commitTransaction({
      graphId,
      provenance,
      precondition: { mode: 'unconditional' },
      operations: [
        {
          kind: 'update-node-properties',
          entityId: 'hist-node-1',
          properties: [{ key: 'title', valueJson: JSON.stringify('Revision 2') }],
        },
        {
          kind: 'delete-edge',
          entityId: 'hist-edge-1',
        },
      ],
    });
    expect(commit2.ok).toBe(true);
    if (!commit2.ok) return;
    expect(commit2.value.commitSeq).toBe(2);

    const lastEventIdOfCommit1 = commit1.value.committedEventIds.at(-1);
    expect(lastEventIdOfCommit1).toBeDefined();
    if (lastEventIdOfCommit1 === undefined) return;

    // 1. Historical snapshots across atCommitSeq, atEventId, and atTimestamp
    const snapByCommit = await client.queries.getHistorySnapshot({ graphId, atCommitSeq: 1 });
    const snapByEvent = await client.queries.getHistorySnapshot({
      graphId,
      atEventId: lastEventIdOfCommit1,
    });
    const snapByTimestamp = await client.queries.getHistorySnapshot({
      graphId,
      atTimestamp: timestampBetweenCommits,
    });

    for (const snap of [snapByCommit, snapByEvent, snapByTimestamp]) {
      expect(snap.ok).toBe(true);
      if (!snap.ok) continue;
      expect(snap.value.snapshotCommitSeq).toBe(1);
      const node1 = snap.value.nodes.find((n) => n.nodeId === 'hist-node-1');
      const edge1 = snap.value.edges.find((edge) => edge.edgeId === 'hist-edge-1');
      expect(node1?.entitySeq).toBe(1);
      expect(node1?.properties.find((p) => p.key === 'title')?.valueJson).toBe('"Revision 1"');
      expect(edge1?.entitySeq).toBe(1);
      expect(edge1?.properties.find((p) => p.key === 'weight')?.valueJson).toBe('1');
    }

    // 2. Historical consistency reads in queryNodes, queryEdges, traverseGraph, executeStoredQuery, resolveView
    for (const consistency of [
      { atCommitSeq: 1 },
      { atTimestamp: timestampBetweenCommits },
    ] as const) {
      const qNodes = await client.queries.queryNodes({
        graphId,
        nodeId: 'hist-node-1',
        consistency,
      });
      expect(qNodes.ok).toBe(true);
      if (qNodes.ok) {
        expect(qNodes.value.appliedCommitSeq).toBe(1);
        expect(qNodes.value.nodes[0]?.entitySeq).toBe(1);
        expect(qNodes.value.nodes[0]?.properties.find((p) => p.key === 'title')?.valueJson).toBe(
          '"Revision 1"',
        );
      }

      const qEdges = await client.queries.queryEdges({
        graphId,
        edgeId: 'hist-edge-1',
        consistency,
      });
      expect(qEdges.ok).toBe(true);
      if (qEdges.ok) {
        expect(qEdges.value.appliedCommitSeq).toBe(1);
        expect(qEdges.value.edges[0]?.entitySeq).toBe(1);
        expect(qEdges.value.edges[0]?.properties.find((p) => p.key === 'weight')?.valueJson).toBe(
          '1',
        );
      }

      const traversal = await client.queries.traverseGraph({
        graphId,
        startNodeIds: ['hist-node-1'],
        direction: 'out',
        consistency,
      });
      expect(traversal.ok).toBe(true);
      if (traversal.ok) {
        expect(traversal.value.appliedCommitSeq).toBe(1);
        expect(traversal.value.nodes.find((n) => n.nodeId === 'hist-node-1')?.entitySeq).toBe(1);
        expect(traversal.value.edges.find((edge) => edge.edgeId === 'hist-edge-1')?.entitySeq).toBe(
          1,
        );
      }

      const storedQuery = await client.queries.executeStoredQuery({
        graphId,
        queryNodeId: SYSTEM_IDS.QUERY_ALL_NODES,
        consistency,
      });
      expect(storedQuery.ok).toBe(true);
      if (storedQuery.ok) {
        expect(storedQuery.value.appliedCommitSeq).toBe(1);
        expect(storedQuery.value.nodes.find((n) => n.nodeId === 'hist-node-1')?.entitySeq).toBe(1);
      }

      const resolvedView = await client.views.resolveView({
        graphId,
        viewNodeId: SYSTEM_IDS.VIEW_ALL_NODES,
        consistency,
      });
      expect(resolvedView.ok).toBe(true);
      if (!resolvedView.ok) continue;
      expect(resolvedView.value.appliedCommitSeq).toBe(1);
      expect(resolvedView.value.nodes.find((n) => n.nodeId === 'hist-node-1')?.entitySeq).toBe(1);
    }

    // 3. Validation errors for mutually exclusive snapshot selectors and malformed atTimestamp
    const multiSelector = await client.queries.getHistorySnapshot({
      graphId,
      atCommitSeq: 1,
      atEventId: lastEventIdOfCommit1,
    });
    expect(multiSelector.ok).toBe(false);
    if (!multiSelector.ok) {
      expect(multiSelector.error.category).toBe('VALIDATION_ERROR');
    }

    const malformedTimestampSnap = await client.queries.getHistorySnapshot({
      graphId,
      atTimestamp: 'not-a-timestamp',
    });
    expect(malformedTimestampSnap.ok).toBe(false);
    if (!malformedTimestampSnap.ok) {
      expect(malformedTimestampSnap.error.category).toBe('VALIDATION_ERROR');
    }

    const malformedTimestampQuery = await client.queries.queryNodes({
      graphId,
      nodeId: 'hist-node-1',
      consistency: { atTimestamp: 'not-a-timestamp' },
    });
    expect(malformedTimestampQuery.ok).toBe(false);
    if (!malformedTimestampQuery.ok) {
      expect(malformedTimestampQuery.error.category).toBe('VALIDATION_ERROR');
    }

    // 4. Stale historical entitySeq (1) is rejected with CONCURRENCY_CONFLICT on entity-cas write
    const staleCasWrite = await client.transactions.commitTransaction({
      graphId,
      provenance,
      precondition: {
        mode: 'entity-cas',
        expectedEntitySeq: [{ entityId: 'hist-node-1', expectedSeq: 1 }],
      },
      operations: [
        {
          kind: 'update-node-properties',
          entityId: 'hist-node-1',
          properties: [{ key: 'title', valueJson: JSON.stringify('Should fail') }],
        },
      ],
    });
    expect(staleCasWrite.ok).toBe(false);
    if (!staleCasWrite.ok) {
      expect(staleCasWrite.error.category).toBe('CONCURRENCY_CONFLICT');
    }
  });

  test('supports bounded wait, timeout, and AbortSignal cancellation for minCommitSeq reads', async () => {
    const { graphId, client } = await setupSdk();

    // (a) Read behind minCommitSeq awaits a concurrent commit and succeeds
    const awaitedReadPromise = client.queries.queryNodes({
      graphId,
      consistency: { minCommitSeq: 1, timeoutMs: 2000 },
    });
    const concurrentCommit = await client.transactions.commitTransaction({
      graphId,
      provenance,
      precondition: { mode: 'unconditional' },
      operations: [
        {
          kind: 'create-node',
          entityId: 'node-awaited-1',
          properties: [{ key: 'title', valueJson: JSON.stringify('Awaited') }],
        },
      ],
    });
    expect(concurrentCommit.ok).toBe(true);
    const awaitedRead = await awaitedReadPromise;
    expect(awaitedRead.ok).toBe(true);
    if (awaitedRead.ok) {
      expect(awaitedRead.value.appliedCommitSeq).toBe(1);
      expect(awaitedRead.value.nodes.some((n) => n.nodeId === 'node-awaited-1')).toBe(true);
    }

    // (b) Read behind minCommitSeq times out after bounded timeoutMs
    const timedOutRead = await client.queries.queryNodes({
      graphId,
      consistency: { minCommitSeq: 99, timeoutMs: 20 },
    });
    expect(timedOutRead.ok).toBe(false);
    if (!timedOutRead.ok) {
      expect(timedOutRead.error.category).toBe('CONCURRENCY_CONFLICT');
      expect(timedOutRead.error.message).toContain('Timed out waiting for commitSeq 99');
    }

    // (c) Read behind minCommitSeq cancelled via AbortSignal before timeout
    const abortController = new AbortController();
    const abortedReadPromise = client.queries.queryNodes(
      {
        graphId,
        consistency: { minCommitSeq: 99, timeoutMs: 5000 },
      },
      { signal: abortController.signal },
    );
    abortController.abort();
    const abortedRead = await abortedReadPromise;
    expect(abortedRead.ok).toBe(false);
    if (abortedRead.ok) return;
    expect(abortedRead.error.category).toBe('CONCURRENCY_CONFLICT');
    expect(abortedRead.error.message).toContain('Aborted waiting for commitSeq 99');
  });

  test('executes background Blue-Green shadow shape migration, serializes ShapeMigrationSwapped in streams, and aborts invalid transforms', async () => {
    const store = createInMemoryEventStore();
    const graphId = asGraphId('00000000-0000-7000-8000-000000000202');
    const deviceId = asDeviceId('00000000-0000-4000-8000-0000000000a1');
    const session = createGraphSession(store, graphId, deviceId);
    await session.load();

    const context = createGraphAccessContext({
      graph: session.graph(),
      session,
      eventLogStore: store,
    });
    const handlers = createCanopyV0InProcessHandlers(context, {
      resolveMigrationTransform: (transformWasmReference) => {
        if (transformWasmReference === 'wasm:task-v1-to-v2') {
          return ok((entity) =>
            ok({
              ...entity,
              properties: new Map([
                ['summary', `migrated:${String(entity.properties.get('title') ?? '')}`],
              ]),
            }),
          );
        }
        return err(`Unknown transform reference: ${transformWasmReference}`);
      },
    });
    const client = createCanopyV0Client(
      createInProcessCanopyV0Transport(createCanopyV0ServerRouter(handlers)),
    );

    const v1Shape = asShapeId('shape:task@1');
    const v2Shape = asShapeId('shape:task@2');
    const createShapesAndNode = await client.transactions.commitTransaction({
      graphId,
      provenance,
      precondition: { mode: 'unconditional' },
      operations: [
        {
          kind: 'create-node',
          entityId: v1Shape,
          shapeId: SYSTEM_IDS.SHAPE,
          properties: [
            { key: 'name', valueJson: JSON.stringify(v1Shape) },
            { key: 'namespace', valueJson: JSON.stringify('user') },
            { key: 'entityKind', valueJson: JSON.stringify('node') },
            { key: 'closed', valueJson: JSON.stringify(false) },
            {
              key: 'properties',
              valueJson: JSON.stringify(
                JSON.stringify([
                  {
                    kind: 'inline',
                    definition: {
                      id: 'prop:task@1:title',
                      name: 'title',
                      valueKind: 'text',
                      required: true,
                      cardinality: 'one',
                    },
                  },
                ]),
              ),
            },
          ],
        },
        {
          kind: 'create-node',
          entityId: v2Shape,
          shapeId: SYSTEM_IDS.SHAPE,
          properties: [
            { key: 'name', valueJson: JSON.stringify(v2Shape) },
            { key: 'namespace', valueJson: JSON.stringify('user') },
            { key: 'entityKind', valueJson: JSON.stringify('node') },
            { key: 'closed', valueJson: JSON.stringify(false) },
            {
              key: 'properties',
              valueJson: JSON.stringify(
                JSON.stringify([
                  {
                    kind: 'inline',
                    definition: {
                      id: 'prop:task@2:summary',
                      name: 'summary',
                      valueKind: 'text',
                      required: true,
                      cardinality: 'one',
                    },
                  },
                ]),
              ),
            },
          ],
        },
        {
          kind: 'create-node',
          entityId: 'task-node-1',
          shapeId: v1Shape,
          properties: [{ key: 'title', valueJson: JSON.stringify('First') }],
        },
      ],
    });
    expect(createShapesAndNode.ok).toBe(true);

    const registerResult = await client.bundles.registerShapeMigration({
      graphId,
      migrationId: 'mig-success',
      fromShapeId: v1Shape,
      toShapeId: v2Shape,
      transformWasmRef: 'wasm:task-v1-to-v2',
      provenance,
    });
    expect(registerResult.ok).toBe(true);

    // Wait briefly for background shadow runner to complete swap
    await Bun.sleep(50);

    const schemaAfter = await client.bundles.getSchema({ graphId });
    expect(schemaAfter.ok).toBe(true);
    if (schemaAfter.ok) {
      const mig = schemaAfter.value.migrations.find((m) => m.migrationId === 'mig-success');
      expect(mig?.status).toBe('swapped');
    }

    const queriedV2 = await client.queries.queryNodes({
      graphId,
      shapeId: v2Shape,
    });
    expect(queriedV2.ok).toBe(true);
    if (queriedV2.ok) {
      expect(queriedV2.value.nodes.some((n) => n.nodeId === 'task-node-1')).toBe(true);
      const migratedNode = queriedV2.value.nodes.find((n) => n.nodeId === 'task-node-1');
      expect(migratedNode?.properties.find((p) => p.key === 'summary')?.valueJson).toBe(
        JSON.stringify('migrated:First'),
      );
    }

    // Verify Streams.replayEvents serializes ShapeMigrationSwapped.migratedNodes properties cleanly
    const replay = await client.streams.replayEvents({ graphId, afterCommitSeq: 0 });
    expect(replay.ok).toBe(true);
    if (replay.ok) {
      const swappedEnvelope = replay.value.envelopes.find((envelope) => {
        if (envelope.kind !== 'event' || envelope.eventJson === undefined) return false;
        const parsed = JSON.parse(envelope.eventJson) as { type?: string };
        return parsed.type === 'ShapeMigrationSwapped';
      });
      expect(swappedEnvelope).toBeDefined();
      if (
        swappedEnvelope &&
        swappedEnvelope.kind === 'event' &&
        swappedEnvelope.eventJson !== undefined
      ) {
        const parsed = JSON.parse(swappedEnvelope.eventJson) as {
          migratedNodes: { id: string; properties: Record<string, unknown> }[];
        };
        expect(parsed.migratedNodes[0]?.properties.summary).toBe('migrated:First');
      }
    }

    // Failing transform ref aborts cleanly
    const badReg = await client.bundles.registerShapeMigration({
      graphId,
      migrationId: 'mig-abort',
      fromShapeId: v2Shape,
      toShapeId: v1Shape,
      transformWasmRef: 'wasm:missing',
      provenance,
    });
    expect(badReg.ok).toBe(true);
    await Bun.sleep(50);

    const schemaAborted = await client.bundles.getSchema({ graphId });
    expect(schemaAborted.ok).toBe(true);
    if (!schemaAborted.ok) return;
    const aborted = schemaAborted.value.migrations.find((m) => m.migrationId === 'mig-abort');
    expect(aborted?.status).toBe('aborted');
  });
});

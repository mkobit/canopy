import { afterEach, describe, expect, it } from 'bun:test';
import { asActorId, createHlcClock } from '@canopy/graph';
import {
  BEADS_BUNDLE_ID,
  BEADS_IDS,
  claimBeadsIssueCas,
  createCanopyV0Client,
  createFetchCanopyV0Transport,
  instantiateBeadsFormulaToMolecule,
  queryBeadsBlocked,
  queryBeadsReady,
  readStringProperty,
  type CanopyV0CommitTransactionResponse,
  type CanopyV0ExecuteStoredQueryResponse,
  type CanopyV0GraphSummary,
  type CanopyV0InstallBundleResponse,
  type CanopyV0ResolveViewResponse,
} from '@canopy/graph-access';
import type { CanopyServer } from '@canopy/server';
import { createCanopyServer } from '@canopy/server';
import { NodeServices } from '@effect/platform-node';
import { Console, Effect } from 'effect';
import { runCli, runMcpServer, type McpLineStream } from '../src/index';

const servers: CanopyServer[] = [];

afterEach(async () => {
  while (servers.length > 0) {
    const server = servers.pop();
    if (server) {
      await server.close();
    }
  }
});

const startBeadsTestServer = async (): Promise<CanopyServer> => {
  const result = await createCanopyServer({
    port: 0,
    storage: { backend: 'memory' },
    initialPolicies: [
      {
        ruleId: 'allow-all-test-principals',
        effect: 'permit',
        principal: '*',
        action: '*',
        resource: '*',
      },
    ],
  });
  if (!result.ok) {
    throw new Error(`Failed to start server: ${result.error.message}`);
  }
  servers.push(result.value);
  return result.value;
};

const runCliJson = async <T>(argv: readonly string[]): Promise<T> => {
  const stdout: string[] = [];
  const stderr: string[] = [];
  const captureConsole: Console.Console = {
    log: (...arguments_: readonly unknown[]) => {
      stdout.push(arguments_.map(String).join(' '));
    },
    error: (...arguments_: readonly unknown[]) => {
      stderr.push(arguments_.map(String).join(' '));
    },
    warn: (...arguments_: readonly unknown[]) => {
      stderr.push(arguments_.map(String).join(' '));
    },
    info: (...arguments_: readonly unknown[]) => {
      stdout.push(arguments_.map(String).join(' '));
    },
    debug: () => undefined,
    trace: () => undefined,
    assert: () => undefined,
    clear: () => undefined,
    count: () => undefined,
    countReset: () => undefined,
    dir: () => undefined,
    dirxml: () => undefined,
    group: () => undefined,
    groupCollapsed: () => undefined,
    groupEnd: () => undefined,
    table: () => undefined,
    time: () => undefined,
    timeEnd: () => undefined,
    timeLog: () => undefined,
  };

  await Effect.runPromise(
    runCli(argv, []).pipe(
      Effect.provideService(Console.Console, captureConsole),
      Effect.provide(NodeServices.layer),
    ),
  );
  if (stderr.length > 0 && stdout.length === 0) {
    throw new Error(stderr.join('\n'));
  }
  return JSON.parse(stdout.join('\n')) as T;
};

const callMcpTools = async (
  baseUrl: string,
  graphId: string,
  actorId: string,
  calls: readonly Readonly<{ name: string; arguments: Record<string, unknown> }>[],
): Promise<readonly Readonly<{ isError: boolean; payload: unknown }>[]> => {
  const client = createCanopyV0Client(createFetchCanopyV0Transport({ baseUrl }));
  const output: string[] = [];
  const frames = [
    JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} }),
    JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized', params: {} }),
    ...calls.map((call, index) =>
      JSON.stringify({
        jsonrpc: '2.0',
        id: index + 2,
        method: 'tools/call',
        params: { name: call.name, arguments: call.arguments },
      }),
    ),
  ];

  const stream: McpLineStream = {
    readLines: (async function* () {
      await Promise.resolve();
      for (const frame of frames) {
        yield frame;
      }
    })(),
    writeLine: (line) => {
      output.push(line);
      return undefined;
    },
  };

  await runMcpServer(client, stream, {
    graphId,
    principalId: `principal:${actorId}`,
    actorId,
  });

  return output.slice(1).map((raw) => {
    const parsed = JSON.parse(raw) as {
      readonly result: {
        readonly isError: boolean;
        readonly content: readonly Readonly<{ text: string }>[];
      };
    };
    return {
      isError: parsed.result.isError,
      payload: JSON.parse(parsed.result.content[0]?.text ?? '{}') as unknown,
    };
  });
};

describe('Beads cross-surface parity (CLI + MCP + Web client SDK)', () => {
  it('installs bundle.beads, runs transitive ready queries, pours formulas, enforces Entity CAS --claim, and resolves Kanban/Dependency views consistently', async () => {
    const server = await startBeadsTestServer();
    const graphId = 'graph:beads-parity';
    const webClient = createCanopyV0Client(
      createFetchCanopyV0Transport({
        baseUrl: server.url,
        headers: {
          'x-canopy-principal': 'principal:web',
          'x-canopy-actor': 'agent-web',
        },
      }),
    );

    // 1. CLI creates graph and installs bundle.beads
    const createdGraph = await runCliJson<CanopyV0GraphSummary>([
      '--url',
      server.url,
      '--principal',
      'principal:cli',
      '--actor',
      'agent-cli',
      '--json',
      'graph',
      'create',
      '--id',
      graphId,
      '--name',
      'Beads Parity Graph',
    ]);
    expect(createdGraph.graphId).toBe(graphId);

    const installed = await runCliJson<CanopyV0InstallBundleResponse>([
      '--url',
      server.url,
      '--graph',
      graphId,
      '--principal',
      'principal:cli',
      '--actor',
      'agent-cli',
      '--json',
      'beads',
      'install',
    ]);
    expect(installed.bundleId).toBe(BEADS_BUNDLE_ID);
    expect(installed.installedNodeIds).toContain(BEADS_IDS.SHAPE_ISSUE);
    expect(installed.installedNodeIds).toContain(BEADS_IDS.VIEW_KANBAN);
    expect(installed.installedNodeIds).toContain(BEADS_IDS.VIEW_DEPENDENCIES);
    expect(installed.installedNodeIds).toContain(BEADS_IDS.PLUGIN_WORKFLOW);

    // 2. CLI dynamic shape creation creates blocker, epic, child task, and decision
    const cliEpic = await runCliJson<CanopyV0CommitTransactionResponse>([
      '--url',
      server.url,
      '--graph',
      graphId,
      '--principal',
      'principal:cli',
      '--actor',
      'agent-cli',
      '--json',
      'node',
      'Issue',
      'create',
      '--id',
      'issue:epic-auth',
      '--title',
      'Auth Epic',
      '--issueType',
      'epic',
      '--status',
      'open',
      '--priority',
      '1',
    ]);
    expect(cliEpic.commitSeq).toBeGreaterThan(0);

    await runCliJson<CanopyV0CommitTransactionResponse>([
      '--url',
      server.url,
      '--graph',
      graphId,
      '--principal',
      'principal:cli',
      '--actor',
      'agent-cli',
      '--json',
      'node',
      'Issue',
      'create',
      '--id',
      'issue:blocker-root',
      '--title',
      'Provision Key Store',
      '--issueType',
      'bug',
      '--status',
      'open',
      '--priority',
      '0',
    ]);

    await runCliJson<CanopyV0CommitTransactionResponse>([
      '--url',
      server.url,
      '--graph',
      graphId,
      '--principal',
      'principal:cli',
      '--actor',
      'agent-cli',
      '--json',
      'node',
      'Issue',
      'create',
      '--id',
      'issue:epic-child',
      '--title',
      'Implement JWT Verifier',
      '--issueType',
      'task',
      '--status',
      'open',
      '--priority',
      '1',
    ]);

    await runCliJson<CanopyV0CommitTransactionResponse>([
      '--url',
      server.url,
      '--graph',
      graphId,
      '--principal',
      'principal:cli',
      '--actor',
      'agent-cli',
      '--json',
      'edge',
      'create',
      '--shape-id',
      BEADS_IDS.EDGE_BLOCKS,
      '--source',
      'issue:blocker-root',
      '--target',
      'issue:epic-auth',
    ]);

    await runCliJson<CanopyV0CommitTransactionResponse>([
      '--url',
      server.url,
      '--graph',
      graphId,
      '--principal',
      'principal:cli',
      '--actor',
      'agent-cli',
      '--json',
      'edge',
      'create',
      '--shape-id',
      BEADS_IDS.EDGE_PARENT,
      '--source',
      'issue:epic-child',
      '--target',
      'issue:epic-auth',
    ]);

    // 3. Transitive ready parity across CLI, MCP, and Web client SDK
    const cliReady = await runCliJson<CanopyV0ExecuteStoredQueryResponse>([
      '--url',
      server.url,
      '--graph',
      graphId,
      '--json',
      'beads',
      'ready',
    ]);
    const webReady = await queryBeadsReady(webClient, { graphId });
    const mcpReadyReplies = await callMcpTools(server.url, graphId, 'agent-mcp', [
      {
        name: 'canopy_execute_query',
        arguments: { graphId, queryNodeId: BEADS_IDS.QUERY_READY },
      },
    ]);
    expect(webReady.ok).toBe(true);
    expect(mcpReadyReplies[0]?.isError).toBe(false);
    const mcpReady = mcpReadyReplies[0]?.payload as CanopyV0ExecuteStoredQueryResponse;

    expect(cliReady.nodes.map((n) => n.nodeId)).toEqual(['issue:blocker-root']);
    expect(webReady.ok && webReady.value.nodes.map((n) => n.nodeId)).toEqual([
      'issue:blocker-root',
    ]);
    expect(mcpReady.nodes.map((n) => n.nodeId)).toEqual(['issue:blocker-root']);

    const webBlocked = await queryBeadsBlocked(webClient, { graphId });
    expect(webBlocked.ok).toBe(true);
    if (webBlocked.ok) {
      expect(webBlocked.value.nodes.map((n) => n.nodeId)).toEqual(
        expect.arrayContaining(['issue:epic-auth', 'issue:epic-child']),
      );
    }

    // 4. Formula-to-Molecule pour via MCP, read parity via CLI & Web SDK
    const pourReplies = await callMcpTools(server.url, graphId, 'agent-mcp', [
      {
        name: 'canopy_beads_pour',
        arguments: {
          graphId,
          formulaNodeId: BEADS_IDS.FORMULA_FEATURE,
          variables: { feature: 'Token Rotation' },
          moleculeId: 'beads:mol:token-rotation',
        },
      },
    ]);
    expect(pourReplies[0]?.isError).toBe(false);

    // Also test Web SDK formula instantiation into another molecule
    const webPour = await instantiateBeadsFormulaToMolecule(webClient, {
      graphId,
      formulaNodeId: BEADS_IDS.FORMULA_BUGFIX,
      variables: { bug: 'Clock Skew' },
      moleculeId: 'beads:mol:clock-skew',
      provenance: {
        principalId: 'principal:web',
        actorId: 'agent-web',
        actorKind: 'agent',
        deviceId: 'device:web',
        hlcTimestamp: createHlcClock(asActorId('agent-web')).tick(),
      },
    });
    expect(webPour.ok).toBe(true);

    const readyAfterPourCli = await runCliJson<CanopyV0ExecuteStoredQueryResponse>([
      '--url',
      server.url,
      '--graph',
      graphId,
      '--json',
      'beads',
      'ready',
    ]);
    const readyAfterPourIds = readyAfterPourCli.nodes.map((n) => n.nodeId);
    expect(readyAfterPourIds).toEqual(
      expect.arrayContaining([
        'issue:blocker-root',
        'beads:mol:token-rotation:step:design',
        'beads:mol:clock-skew:step:repro',
      ]),
    );
    expect(readyAfterPourIds).not.toContain('beads:mol:token-rotation:step:implement');
    expect(readyAfterPourIds).not.toContain('beads:mol:clock-skew:step:fix');

    // 5. Entity CAS --claim parity: CLI claims via `node update --claim`, then MCP & Web conflict!
    const claimedViaCli = await runCliJson<{
      readonly entitySeq: number;
      readonly issue: {
        readonly nodeId: string;
        readonly properties: readonly { key: string; valueJson: string }[];
      };
    }>([
      '--url',
      server.url,
      '--graph',
      graphId,
      '--principal',
      'principal:cli',
      '--actor',
      'agent-cli',
      '--json',
      'node',
      'update',
      '--id',
      'beads:mol:token-rotation:step:design',
      '--claim',
    ]);
    expect(claimedViaCli.issue.nodeId).toBe('beads:mol:token-rotation:step:design');
    expect(readStringProperty(claimedViaCli.issue.properties, 'status')).toBe('in_progress');
    expect(readStringProperty(claimedViaCli.issue.properties, 'assignee')).toBe('agent-cli');

    const mcpConflict = await callMcpTools(server.url, graphId, 'agent-mcp', [
      {
        name: 'canopy_beads_claim',
        arguments: {
          graphId,
          issueNodeId: 'beads:mol:token-rotation:step:design',
        },
      },
    ]);
    expect(mcpConflict[0]?.isError).toBe(true);
    expect(
      (mcpConflict[0]?.payload as { readonly error?: { readonly category?: string } }).error
        ?.category,
    ).toBe('CONCURRENCY_CONFLICT');

    const webConflict = await claimBeadsIssueCas(webClient, {
      graphId,
      issueNodeId: 'beads:mol:token-rotation:step:design',
      provenance: {
        principalId: 'principal:web',
        actorId: 'agent-web',
        actorKind: 'agent',
        deviceId: 'device:web',
        hlcTimestamp: createHlcClock(asActorId('agent-web')).tick(),
      },
    });
    expect(webConflict.ok).toBe(false);
    if (!webConflict.ok) {
      expect(webConflict.error.category).toBe('CONCURRENCY_CONFLICT');
    }

    // 5b. Idempotent re-claim by agent-cli via MCP succeeds too!
    const mcpIdempotentReclaim = await callMcpTools(server.url, graphId, 'agent-cli', [
      {
        name: 'canopy_beads_claim',
        arguments: {
          graphId,
          issueNodeId: 'beads:mol:token-rotation:step:design',
        },
      },
    ]);
    expect(mcpIdempotentReclaim[0]?.isError).toBe(false);
    expect((mcpIdempotentReclaim[0]?.payload as { readonly idempotent?: boolean }).idempotent).toBe(
      true,
    );

    // 6. RenderSelector Kanban & Dependency view parity across CLI and MCP
    const cliBlocked = await runCliJson<CanopyV0ExecuteStoredQueryResponse>([
      '--url',
      server.url,
      '--graph',
      graphId,
      '--json',
      'beads',
      'blocked',
    ]);
    expect(cliBlocked.nodes.map((n) => n.nodeId)).toEqual(
      expect.arrayContaining(['issue:epic-auth', 'issue:epic-child']),
    );

    const cliKanban = await runCliJson<CanopyV0ResolveViewResponse>([
      '--url',
      server.url,
      '--graph',
      graphId,
      '--json',
      'view',
      'resolve',
      '--shape-id',
      BEADS_IDS.SHAPE_ISSUE,
      '--context',
      'kanban',
    ]);
    const mcpDependencies = await callMcpTools(server.url, graphId, 'agent-mcp', [
      {
        name: 'canopy_resolve_view',
        arguments: {
          graphId,
          targetShapeId: BEADS_IDS.SHAPE_ISSUE,
          context: 'dependency',
        },
      },
    ]);
    expect(cliKanban.view.layout).toBe('kanban');
    expect(cliKanban.view.groupBy).toBe('status');
    expect(mcpDependencies[0]?.isError).toBe(false);
    const dependencyPayload = mcpDependencies[0]?.payload as CanopyV0ResolveViewResponse;
    expect(dependencyPayload.view.layout).toBe('dependency');
    expect(dependencyPayload.edges?.some((edge) => edge.shapeId === BEADS_IDS.EDGE_BLOCKS)).toBe(
      true,
    );
    expect(dependencyPayload.edges?.some((edge) => edge.shapeId === BEADS_IDS.EDGE_PARENT)).toBe(
      true,
    );
  });
});

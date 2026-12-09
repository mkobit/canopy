import { afterEach, describe, expect, it } from 'bun:test';
import { SYSTEM_IDS } from '@canopy/graph';
import {
  createCanopyV0Client,
  createFetchCanopyV0Transport,
  type CanopyV0CommitTransactionResponse,
  type CanopyV0GraphSummary,
  type CanopyV0ListGraphsResponse,
  type CanopyV0QueryNodesResponse,
  type CanopyV0ResolveViewResponse,
} from '@canopy/graph-access';
import type { CanopyServer } from '@canopy/server';
import { createCanopyServer } from '@canopy/server';
import { NodeServices } from '@effect/platform-node';
import { Console, Effect } from 'effect';
import { Command } from 'effect/cli';
import {
  createCliProgram,
  runCli,
  runMcpServer,
  type CanopyCliPlugin,
  type McpLineStream,
} from '../src/index';

const servers: CanopyServer[] = [];

afterEach(async () => {
  while (servers.length > 0) {
    const server = servers.pop();
    if (server) {
      await server.close();
    }
  }
});

const startTestServer = async (): Promise<CanopyServer> => {
  const result = await createCanopyServer({
    port: 0,
    storage: { backend: 'memory' },
    initialPolicies: [
      {
        ruleId: 'allow-alice-all',
        effect: 'permit',
        principal: 'principal:alice',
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

const runCliCaptured = async (
  argv: readonly string[],
  plugins: readonly CanopyCliPlugin[] = [],
): Promise<Readonly<{ stdout: readonly string[]; stderr: readonly string[] }>> => {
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
    runCli(argv, plugins).pipe(
      Effect.provideService(Console.Console, captureConsole),
      Effect.provide(NodeServices.layer),
    ),
  );
  return { stdout, stderr };
};

const createTestLineStream = (
  inputLines: readonly string[],
): Readonly<{ stream: McpLineStream; output: readonly string[] }> => {
  const output: string[] = [];
  const stream: McpLineStream = {
    readLines: {
      async *[Symbol.asyncIterator]() {
        for (const line of inputLines) {
          yield line;
        }
      },
    },
    writeLine: (line) => {
      output.push(line);
      return undefined;
    },
  };
  return { stream, output };
};

describe('@canopy/cli e2e over canopy.v0 server', () => {
  it('supports graph lifecycle, bundle install, dynamic shape create, CAS, query, view, and plugins', async () => {
    const server = await startTestServer();
    const baseFlags = ['--url', server.url, '--principal', 'principal:alice', '--json'];

    // 1. Create & list graph
    const createGraphOut = await runCliCaptured([
      ...baseFlags,
      'graph',
      'create',
      '--id',
      'graph:e2e',
      '--name',
      'E2E Graph',
    ]);
    const createdGraph = JSON.parse(createGraphOut.stdout[0] ?? '{}') as CanopyV0GraphSummary;
    expect(createdGraph.graphId).toBe('graph:e2e');
    expect(createdGraph.name).toBe('E2E Graph');

    const listGraphOut = await runCliCaptured([...baseFlags, 'graph', 'list']);
    const listedGraphs = JSON.parse(listGraphOut.stdout[0] ?? '{}') as CanopyV0ListGraphsResponse;
    expect(listedGraphs.graphs.some((graph) => graph.graphId === 'graph:e2e')).toBe(true);

    // 2. Install bundle + register Person shape + stored query + view definition
    const graphFlags = [...baseFlags, '--graph', 'graph:e2e'];
    const bundleOut = await runCliCaptured([
      ...graphFlags,
      'bundle',
      'install',
      '--bundle-id',
      'bundle:people',
      '--name',
      'People Bundle',
      '--shape-id',
      'shape:person',
    ]);
    expect(JSON.parse(bundleOut.stdout[0] ?? '{}').bundleId).toBe('bundle:people');

    const personProperties = JSON.stringify([
      {
        kind: 'inline',
        definition: {
          id: 'prop:person:fullName',
          name: 'fullName',
          valueKind: 'text',
          cardinality: 'one',
          required: true,
        },
      },
      {
        kind: 'inline',
        definition: {
          id: 'prop:person:age',
          name: 'age',
          valueKind: 'integer',
          cardinality: 'one',
          required: false,
        },
      },
    ]);

    await runCliCaptured([
      ...graphFlags,
      'node',
      'create',
      '--id',
      'shape:person',
      '--shape-id',
      SYSTEM_IDS.SHAPE,
      '--prop',
      'name=Person',
      '--prop',
      'namespace=user',
      '--prop',
      'entityKind=node',
      '--prop',
      'closed=false',
      '--prop',
      `properties=${JSON.stringify(personProperties)}`,
    ]);

    // 3. Dynamic shape help and creation
    const helpOut = await runCliCaptured([...graphFlags, 'node', 'Person', 'create', '--help']);
    expect(helpOut.stdout.join('\n')).toContain('--fullName <text> (required)');
    expect(helpOut.stdout.join('\n')).toContain('--age <integer>');

    const hookCalls: string[] = [];
    const testPlugin: CanopyCliPlugin = {
      id: 'test-plugin',
      registerCommands: () => [
        Command.make('ping-plugin' as string, {}, () => Console.log('pong-plugin')),
      ],
      beforeCommit: ({ request }) => {
        hookCalls.push(`before:${request.graphId}`);
        return request;
      },
      afterResponse: ({ command }) => {
        hookCalls.push(`after:${command}`);
      },
    };

    const dynamicCreateOut = await runCliCaptured(
      [
        ...graphFlags,
        'node',
        'Person',
        'create',
        '--id',
        'person:ada',
        '--fullName',
        'Ada Lovelace',
        '--age',
        '36',
      ],
      [testPlugin],
    );
    const dynamicCommit = JSON.parse(
      dynamicCreateOut.stdout[0] ?? '{}',
    ) as CanopyV0CommitTransactionResponse;
    expect(dynamicCommit.commitSeq).toBeGreaterThan(0);
    expect(hookCalls).toContain('before:graph:e2e');
    expect(hookCalls).toContain('after:node Person create');

    // Verify plugin registered subcommand works
    const programWithPlugin = createCliProgram([testPlugin]);
    expect(programWithPlugin).toBeDefined();
    const pluginOut = await runCliCaptured(['ping-plugin'], [testPlugin]);
    expect(pluginOut.stdout[0]).toBe('pong-plugin');

    // Verify invalid integer fails validation
    await expect(
      runCliCaptured([
        ...graphFlags,
        'node',
        'Person',
        'create',
        '--fullName',
        'Bad Age',
        '--age',
        'not-an-int',
      ]),
    ).rejects.toThrow();

    // 4. Query node & Entity CAS update
    const getNodeOut = await runCliCaptured([...graphFlags, 'node', 'get', '--id', 'person:ada']);
    const queriedNodes = JSON.parse(getNodeOut.stdout[0] ?? '{}') as CanopyV0QueryNodesResponse;
    expect(queriedNodes.nodes).toHaveLength(1);
    const adaSeq = queriedNodes.nodes[0]?.entitySeq ?? 0;

    // Stale CAS must fail
    await expect(
      runCliCaptured([
        ...graphFlags,
        'node',
        'update',
        '--id',
        'person:ada',
        '--prop',
        'age=37',
        '--consistency',
        'entity-cas',
        '--expected-seq',
        String(adaSeq + 999),
      ]),
    ).rejects.toThrow();

    // Fresh CAS succeeds
    const casUpdateOut = await runCliCaptured([
      ...graphFlags,
      'node',
      'update',
      '--id',
      'person:ada',
      '--prop',
      'age=37',
      '--consistency',
      'entity-cas',
      '--expected-seq',
      String(adaSeq),
    ]);
    const casCommit = JSON.parse(
      casUpdateOut.stdout[0] ?? '{}',
    ) as CanopyV0CommitTransactionResponse;
    expect(casCommit.commitSeq).toBeGreaterThan(adaSeq);

    // 5. Edge create & delete
    await runCliCaptured([
      ...graphFlags,
      'node',
      'create',
      '--id',
      'person:charles',
      '--shape-id',
      'shape:person',
      '--prop',
      'fullName=Charles Babbage',
    ]);
    const edgeOut = await runCliCaptured([
      ...graphFlags,
      'edge',
      'create',
      '--id',
      'edge:knows-1',
      '--source',
      'person:ada',
      '--target',
      'person:charles',
    ]);
    expect(JSON.parse(edgeOut.stdout[0] ?? '{}').commitSeq).toBeGreaterThan(0);

    // 6. Stored query & view resolve
    const queryRunOut = await runCliCaptured([
      ...graphFlags,
      'query',
      'run',
      '--query-id',
      SYSTEM_IDS.QUERY_ALL_NODES,
    ]);
    expect(JSON.parse(queryRunOut.stdout[0] ?? '{}').nodes.length).toBeGreaterThanOrEqual(2);

    const viewOut = await runCliCaptured([
      ...graphFlags,
      'view',
      'resolve',
      '--view-id',
      SYSTEM_IDS.VIEW_ALL_NODES,
    ]);
    const resolvedView = JSON.parse(viewOut.stdout[0] ?? '{}') as CanopyV0ResolveViewResponse;
    expect(resolvedView.view.viewNodeId).toBe(SYSTEM_IDS.VIEW_ALL_NODES);
    expect(resolvedView.nodes.length).toBeGreaterThanOrEqual(2);

    // 7. Delete graph
    const deleteGraphOut = await runCliCaptured([
      ...baseFlags,
      'graph',
      'delete',
      '--id',
      'graph:e2e',
    ]);
    expect(JSON.parse(deleteGraphOut.stdout[0] ?? '{}').deleted).toBe(true);
  });

  it('serves MCP JSON-RPC 2.0 tools over stdio and preserves CONCURRENCY_CONFLICT', async () => {
    const server = await startTestServer();
    const client = createCanopyV0Client(
      createFetchCanopyV0Transport({
        baseUrl: server.url,
        headers: { 'x-canopy-principal': 'principal:alice' },
      }),
    );

    const created = await client.graphs.createGraph({
      graphId: 'graph:mcp',
      name: 'MCP Graph',
    });
    expect(created.ok).toBe(true);

    const { stream, output } = createTestLineStream([
      JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize' }),
      JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }),
      JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list' }),
      JSON.stringify({
        jsonrpc: '2.0',
        id: 3,
        method: 'tools/call',
        params: {
          name: 'canopy_commit_transaction',
          arguments: {
            graphId: 'graph:mcp',
            consistencyMode: 'unconditional',
            operations: [
              {
                kind: 'create-node',
                entityId: 'node:mcp-1',
                properties: [{ key: 'title', valueJson: '"Hello MCP"' }],
              },
            ],
          },
        },
      }),
      JSON.stringify({
        jsonrpc: '2.0',
        id: 4,
        method: 'tools/call',
        params: {
          name: 'canopy_read_graph',
          arguments: { graphId: 'graph:mcp', nodeId: 'node:mcp-1' },
        },
      }),
      JSON.stringify({
        jsonrpc: '2.0',
        id: 5,
        method: 'tools/call',
        params: {
          name: 'canopy_get_schema',
          arguments: { graphId: 'graph:mcp' },
        },
      }),
      JSON.stringify({
        jsonrpc: '2.0',
        id: 6,
        method: 'tools/call',
        params: {
          name: 'canopy_commit_transaction',
          arguments: {
            graphId: 'graph:mcp',
            consistencyMode: 'entity-cas',
            expectedEntitySeq: [{ entityId: 'node:mcp-1', expectedSeq: 999 }],
            operations: [
              {
                kind: 'update-node-properties',
                entityId: 'node:mcp-1',
                properties: [{ key: 'title', valueJson: '"Conflict"' }],
              },
            ],
          },
        },
      }),
    ]);

    await runMcpServer(client, stream, { graphId: 'graph:mcp', principalId: 'principal:alice' });

    // Notification produces no reply -> 6 replies total
    expect(output).toHaveLength(6);

    const initReply = JSON.parse(output[0] ?? '{}');
    expect(initReply.result.serverInfo.name).toBe('canopy-mcp');

    const listReply = JSON.parse(output[1] ?? '{}');
    expect(listReply.result.tools.map((tool: { name: string }) => tool.name)).toEqual([
      'canopy_read_graph',
      'canopy_execute_query',
      'canopy_commit_transaction',
      'canopy_get_schema',
      'canopy_install_bundle',
      'canopy_resolve_view',
      'canopy_beads_pour',
      'canopy_beads_claim',
    ]);

    const commitReply = JSON.parse(output[2] ?? '{}');
    expect(commitReply.result.isError).toBe(false);

    const readReply = JSON.parse(output[3] ?? '{}');
    expect(readReply.result.isError).toBe(false);
    expect(JSON.parse(readReply.result.content[0].text).nodes).toHaveLength(1);

    const schemaReply = JSON.parse(output[4] ?? '{}');
    expect(schemaReply.result.isError).toBe(false);

    const conflictReply = JSON.parse(output[5] ?? '{}');
    expect(conflictReply.result.isError).toBe(true);
    expect(JSON.parse(conflictReply.result.content[0].text).error.category).toBe(
      'CONCURRENCY_CONFLICT',
    );
  });
});

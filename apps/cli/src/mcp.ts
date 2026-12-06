import { createInterface } from 'node:readline';
import type { Result } from '@canopy/graph';
import { asActorId, createHlcClock, err, fromThrowable, ok } from '@canopy/graph';
import type {
  CanopyV0ActorProvenance,
  CanopyV0BatchOperation,
  CanopyV0BatchOperationKind,
  CanopyV0BundleManifestRecord,
  CanopyV0Client,
  CanopyV0EntityCasPrecondition,
  CanopyV0PropertyEntry,
  CanopyV0WriteConsistencyMode,
  CanopyV0WritePrecondition,
  GraphAccessResponse,
} from '@canopy/graph-access';
import {
  BEADS_BUNDLE_MANIFEST,
  CANOPY_V0_BATCH_OPERATION_KIND_VALUES,
  CANOPY_V0_WRITE_CONSISTENCY_MODE_VALUES,
  claimBeadsIssueCas,
  createGraphAccessError,
  instantiateBeadsFormulaToMolecule,
  isBeadsBundleId,
} from '@canopy/graph-access';

export type McpLineStream = Readonly<{
  readLines: AsyncIterable<string>;
}> &
  Readonly<{
    writeLine: (line: string) => Promise<void> | undefined;
  }>;

export interface McpServerDefaults {
  readonly graphId?: string | undefined;
  readonly principalId?: string | undefined;
  readonly actorId?: string | undefined;
  readonly deviceId?: string | undefined;
}

type JsonRpcId = string | number | null;

interface JsonRpcRequest {
  readonly id?: JsonRpcId | undefined;
  readonly method: string;
  readonly params?: unknown;
}

interface McpToolCallResult {
  readonly content: readonly Readonly<{ type: 'text'; text: string }>[];
  readonly isError: boolean;
}

const isObject = (value: unknown): value is object =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

const getProperty = (value: object, key: string): unknown =>
  Object.hasOwn(value, key) ? Reflect.get(value, key) : undefined;

const getStringProperty = (value: object, key: string): string | undefined => {
  const field = getProperty(value, key);
  return typeof field === 'string' && field.length > 0 ? field : undefined;
};

const getNumberProperty = (value: object, key: string): number | undefined => {
  const field = getProperty(value, key);
  return typeof field === 'number' && Number.isFinite(field) ? field : undefined;
};

const getBooleanProperty = (value: object, key: string): boolean | undefined => {
  const field = getProperty(value, key);
  return typeof field === 'boolean' ? field : undefined;
};

const parseStringMapProperty = (
  value: object,
  key: string,
): Readonly<Record<string, string>> | undefined => {
  const field = getProperty(value, key);
  if (!isObject(field)) return undefined;
  const entries = Object.entries(field)
    .filter((entry) => typeof entry[1] === 'string')
    .map(([entryKey, entryValue]) => [entryKey, entryValue as string] as const);
  return Object.fromEntries(entries) as Readonly<Record<string, string>>;
};

const parseStringArrayProperty = (value: object, key: string): readonly string[] => {
  const field = getProperty(value, key);
  return Array.isArray(field)
    ? field.filter((item): item is string => typeof item === 'string')
    : [];
};

const isJsonRpcId = (value: unknown): value is JsonRpcId =>
  typeof value === 'string' || typeof value === 'number' || value === null;

const parseJsonRpcRequest = (line: string): Result<JsonRpcRequest, number> => {
  const parsed = fromThrowable(() => JSON.parse(line) as unknown);
  if (!parsed.ok) return err(-32_700);
  if (!isObject(parsed.value)) return err(-32_600);
  const method = getProperty(parsed.value, 'method');
  if (typeof method !== 'string' || method.length === 0) return err(-32_600);
  const rawId = getProperty(parsed.value, 'id');
  const id = rawId !== undefined && isJsonRpcId(rawId) ? rawId : undefined;
  const parameters = getProperty(parsed.value, 'params');
  return ok({
    ...(id !== undefined && { id }),
    method,
    ...(parameters !== undefined && { params: parameters }),
  });
};

const jsonRpcSuccess = (id: JsonRpcId, result: unknown): string =>
  JSON.stringify({ jsonrpc: '2.0', id, result });

const jsonRpcError = (id: JsonRpcId, code: number, message: string): string =>
  JSON.stringify({ jsonrpc: '2.0', id, error: { code, message } });

const MCP_TOOLS = [
  {
    name: 'canopy_read_graph',
    description: 'Query nodes in a Canopy graph',
    inputSchema: {
      type: 'object',
      properties: {
        graphId: { type: 'string' },
        nodeId: { type: 'string' },
        shapeId: { type: 'string' },
        canonicalUri: { type: 'string' },
        limit: { type: 'integer' },
      },
      required: ['graphId'],
    },
  },
  {
    name: 'canopy_execute_query',
    description: 'Execute a stored query in a Canopy graph',
    inputSchema: {
      type: 'object',
      properties: {
        graphId: { type: 'string' },
        queryNodeId: { type: 'string' },
        parametersJson: { type: 'string' },
      },
      required: ['graphId', 'queryNodeId'],
    },
  },
  {
    name: 'canopy_commit_transaction',
    description: 'Commit a transaction with unconditional, entity-cas, or graph-cas precondition',
    inputSchema: {
      type: 'object',
      properties: {
        graphId: { type: 'string' },
        operations: { type: 'array' },
        consistencyMode: { type: 'string', enum: ['unconditional', 'entity-cas', 'graph-cas'] },
        expectedEntitySeq: { type: 'array' },
        expectedGraphSeq: { type: 'integer' },
        principalId: { type: 'string' },
        actorId: { type: 'string' },
        deviceId: { type: 'string' },
      },
      required: ['graphId', 'operations'],
    },
  },
  {
    name: 'canopy_get_schema',
    description: 'Read property types, shapes, and migrations for a Canopy graph',
    inputSchema: {
      type: 'object',
      properties: {
        graphId: { type: 'string' },
      },
      required: ['graphId'],
    },
  },
  {
    name: 'canopy_install_bundle',
    description: 'Install a graph bundle (such as bundle.beads) into a Canopy graph',
    inputSchema: {
      type: 'object',
      properties: {
        graphId: { type: 'string' },
        bundleId: { type: 'string' },
        name: { type: 'string' },
        version: { type: 'string' },
        activationKey: { type: 'string' },
        principalId: { type: 'string' },
        actorId: { type: 'string' },
        deviceId: { type: 'string' },
      },
      required: ['graphId', 'bundleId'],
    },
  },
  {
    name: 'canopy_resolve_view',
    description: 'Resolve a ViewDefinition or RenderSelector view with nodes and edges',
    inputSchema: {
      type: 'object',
      properties: {
        graphId: { type: 'string' },
        viewNodeId: { type: 'string' },
        targetNodeId: { type: 'string' },
        targetShapeId: { type: 'string' },
        queryNodeId: { type: 'string' },
        context: { type: 'string' },
        maxDepth: { type: 'integer' },
      },
      required: ['graphId'],
    },
  },
  {
    name: 'canopy_beads_pour',
    description: 'Instantiate a Beads Formula node into an atomic Molecule subgraph',
    inputSchema: {
      type: 'object',
      properties: {
        graphId: { type: 'string' },
        formulaNodeId: { type: 'string' },
        variables: { type: 'object' },
        title: { type: 'string' },
        assignee: { type: 'string' },
        moleculeId: { type: 'string' },
        ephemeral: { type: 'boolean' },
        principalId: { type: 'string' },
        actorId: { type: 'string' },
        deviceId: { type: 'string' },
      },
      required: ['graphId', 'formulaNodeId'],
    },
  },
  {
    name: 'canopy_beads_claim',
    description: 'Atomically claim a Beads Issue node using Entity CAS precondition',
    inputSchema: {
      type: 'object',
      properties: {
        graphId: { type: 'string' },
        issueNodeId: { type: 'string' },
        expectedEntitySeq: { type: 'integer' },
        force: { type: 'boolean' },
        principalId: { type: 'string' },
        actorId: { type: 'string' },
        deviceId: { type: 'string' },
      },
      required: ['graphId', 'issueNodeId'],
    },
  },
] as const;

const isBatchOperationKind = (value: unknown): value is CanopyV0BatchOperationKind =>
  typeof value === 'string' &&
  (CANOPY_V0_BATCH_OPERATION_KIND_VALUES as readonly string[]).includes(value);

const isConsistencyMode = (value: unknown): value is CanopyV0WriteConsistencyMode =>
  typeof value === 'string' &&
  (CANOPY_V0_WRITE_CONSISTENCY_MODE_VALUES as readonly string[]).includes(value);

const parsePropertyEntries = (value: unknown): readonly CanopyV0PropertyEntry[] | undefined => {
  if (!Array.isArray(value)) return undefined;
  return value.flatMap((entry): readonly CanopyV0PropertyEntry[] => {
    if (!isObject(entry)) return [];
    const key = getStringProperty(entry, 'key');
    const valueJson = getProperty(entry, 'valueJson');
    return key !== undefined && typeof valueJson === 'string' ? [{ key, valueJson }] : [];
  });
};

const parseOperations = (raw: unknown): Result<readonly CanopyV0BatchOperation[], string> => {
  if (!Array.isArray(raw)) {
    return err('operations must be an array');
  }
  const parsed = raw.map((item): Result<CanopyV0BatchOperation, string> => {
    if (!isObject(item)) return err('Each operation must be an object');
    const kind = getProperty(item, 'kind');
    if (!isBatchOperationKind(kind)) return err('Operation has invalid kind');
    const entityId = getStringProperty(item, 'entityId');
    const shapeId = getStringProperty(item, 'shapeId');
    const sourceNodeId = getStringProperty(item, 'sourceNodeId');
    const targetNodeId = getStringProperty(item, 'targetNodeId');
    const properties = parsePropertyEntries(getProperty(item, 'properties'));
    const migrationId = getStringProperty(item, 'migrationId');
    const fromShapeId = getStringProperty(item, 'fromShapeId');
    const toShapeId = getStringProperty(item, 'toShapeId');
    const transformWasmReference = getStringProperty(item, 'transformWasmRef');
    return ok({
      kind,
      ...(entityId !== undefined && { entityId }),
      ...(shapeId !== undefined && { shapeId }),
      ...(sourceNodeId !== undefined && { sourceNodeId }),
      ...(targetNodeId !== undefined && { targetNodeId }),
      ...(properties !== undefined && { properties }),
      ...(migrationId !== undefined && { migrationId }),
      ...(fromShapeId !== undefined && { fromShapeId }),
      ...(toShapeId !== undefined && { toShapeId }),
      ...(transformWasmReference !== undefined && { transformWasmRef: transformWasmReference }),
    });
  });
  const failed = parsed.find((item) => !item.ok);
  return failed && !failed.ok
    ? failed
    : ok(parsed.flatMap((item) => (item.ok ? [item.value] : [])));
};

const parseEntityCasList = (raw: unknown): readonly CanopyV0EntityCasPrecondition[] =>
  Array.isArray(raw)
    ? raw.flatMap((item): readonly CanopyV0EntityCasPrecondition[] => {
        if (!isObject(item)) return [];
        const entityId = getStringProperty(item, 'entityId');
        const expectedSeq = getNumberProperty(item, 'expectedSeq');
        return entityId === undefined || expectedSeq === undefined
          ? []
          : [{ entityId, expectedSeq }];
      })
    : [];

const toToolResult = <T>(response: GraphAccessResponse<T>): McpToolCallResult =>
  response.ok
    ? {
        content: [{ type: 'text', text: JSON.stringify(response.value) }],
        isError: false,
      }
    : {
        content: [{ type: 'text', text: JSON.stringify({ error: response.error }) }],
        isError: true,
      };

const toValidationToolError = (message: string): McpToolCallResult => ({
  content: [
    {
      type: 'text',
      text: JSON.stringify({
        error: createGraphAccessError('VALIDATION_ERROR', message),
      }),
    },
  ],
  isError: true,
});

const buildMcpProvenance = (
  arguments_: object,
  defaults: McpServerDefaults,
): CanopyV0ActorProvenance => {
  const principalId =
    getStringProperty(arguments_, 'principalId') ?? defaults.principalId ?? 'principal:mcp';
  const actorId = getStringProperty(arguments_, 'actorId') ?? defaults.actorId ?? principalId;
  const deviceId = getStringProperty(arguments_, 'deviceId') ?? defaults.deviceId ?? 'device:mcp';
  return {
    principalId,
    actorId,
    actorKind: 'agent',
    deviceId,
    hlcTimestamp: createHlcClock(asActorId(actorId)).tick(),
  };
};

const executeInstallBundleTool = async (
  client: CanopyV0Client,
  graphId: string,
  arguments_: object,
  defaults: McpServerDefaults,
): Promise<McpToolCallResult> => {
  const bundleId = getStringProperty(arguments_, 'bundleId');
  if (bundleId === undefined) {
    return toValidationToolError('bundleId is required');
  }
  const activationKey = getStringProperty(arguments_, 'activationKey');
  const bundle: CanopyV0BundleManifestRecord = isBeadsBundleId(bundleId)
    ? {
        ...BEADS_BUNDLE_MANIFEST,
        bundleId,
        name: getStringProperty(arguments_, 'name') ?? BEADS_BUNDLE_MANIFEST.name,
        version: getStringProperty(arguments_, 'version') ?? BEADS_BUNDLE_MANIFEST.version,
      }
    : {
        bundleId,
        name: getStringProperty(arguments_, 'name') ?? bundleId,
        version: getStringProperty(arguments_, 'version') ?? '1.0.0',
        shapeIds: parseStringArrayProperty(arguments_, 'shapeIds'),
        queryNodeIds: parseStringArrayProperty(arguments_, 'queryNodeIds'),
        viewNodeIds: parseStringArrayProperty(arguments_, 'viewNodeIds'),
        pluginIds: parseStringArrayProperty(arguments_, 'pluginIds'),
        activationKeyRequired: getBooleanProperty(arguments_, 'activationKeyRequired') ?? false,
      };
  return toToolResult(
    await client.bundles.installBundle({
      graphId,
      bundle,
      ...(activationKey !== undefined && { activationKey }),
      provenance: buildMcpProvenance(arguments_, defaults),
    }),
  );
};

const executeResolveViewTool = async (
  client: CanopyV0Client,
  graphId: string,
  arguments_: object,
): Promise<McpToolCallResult> => {
  const viewNodeId = getStringProperty(arguments_, 'viewNodeId');
  const targetNodeId = getStringProperty(arguments_, 'targetNodeId');
  const targetShapeId = getStringProperty(arguments_, 'targetShapeId');
  const queryNodeId = getStringProperty(arguments_, 'queryNodeId');
  const context = getStringProperty(arguments_, 'context');
  const maxDepth = getNumberProperty(arguments_, 'maxDepth');
  return toToolResult(
    await client.views.resolveView({
      graphId,
      ...(viewNodeId !== undefined && { viewNodeId }),
      ...(targetNodeId !== undefined && { targetNodeId }),
      ...(targetShapeId !== undefined && { targetShapeId }),
      ...(queryNodeId !== undefined && { queryNodeId }),
      ...(context !== undefined && { context }),
      ...(maxDepth !== undefined && { maxDepth }),
    }),
  );
};

const executeBeadsPourTool = async (
  client: CanopyV0Client,
  graphId: string,
  arguments_: object,
  defaults: McpServerDefaults,
): Promise<McpToolCallResult> => {
  const formulaNodeId = getStringProperty(arguments_, 'formulaNodeId');
  if (formulaNodeId === undefined) {
    return toValidationToolError('formulaNodeId is required');
  }
  const variables = parseStringMapProperty(arguments_, 'variables');
  const title = getStringProperty(arguments_, 'title');
  const assignee = getStringProperty(arguments_, 'assignee');
  const moleculeId = getStringProperty(arguments_, 'moleculeId');
  const ephemeral = getBooleanProperty(arguments_, 'ephemeral');
  return toToolResult(
    await instantiateBeadsFormulaToMolecule(client, {
      graphId,
      formulaNodeId,
      provenance: buildMcpProvenance(arguments_, defaults),
      ...(variables !== undefined && { variables }),
      ...(title !== undefined && { title }),
      ...(assignee !== undefined && { assignee }),
      ...(moleculeId !== undefined && { moleculeId }),
      ...(ephemeral !== undefined && { ephemeral }),
    }),
  );
};

const executeBeadsClaimTool = async (
  client: CanopyV0Client,
  graphId: string,
  arguments_: object,
  defaults: McpServerDefaults,
): Promise<McpToolCallResult> => {
  const issueNodeId = getStringProperty(arguments_, 'issueNodeId');
  if (issueNodeId === undefined) {
    return toValidationToolError('issueNodeId is required');
  }
  const expectedEntitySeq = getNumberProperty(arguments_, 'expectedEntitySeq');
  const force = getBooleanProperty(arguments_, 'force');
  return toToolResult(
    await claimBeadsIssueCas(client, {
      graphId,
      issueNodeId,
      provenance: buildMcpProvenance(arguments_, defaults),
      ...(expectedEntitySeq !== undefined && { expectedEntitySeq }),
      ...(force !== undefined && { force }),
    }),
  );
};

const executeToolCall = async (
  client: CanopyV0Client,
  defaults: McpServerDefaults,
  name: string,
  arguments_: object,
): Promise<McpToolCallResult> => {
  const graphId = getStringProperty(arguments_, 'graphId') ?? defaults.graphId;
  if (graphId === undefined) {
    return toValidationToolError('graphId is required');
  }

  switch (name) {
    case 'canopy_read_graph': {
      const nodeId = getStringProperty(arguments_, 'nodeId');
      const shapeId = getStringProperty(arguments_, 'shapeId');
      const canonicalUri = getStringProperty(arguments_, 'canonicalUri');
      const limit = getNumberProperty(arguments_, 'limit');
      return toToolResult(
        await client.queries.queryNodes({
          graphId,
          ...(nodeId !== undefined && { nodeId }),
          ...(shapeId !== undefined && { shapeId }),
          ...(canonicalUri !== undefined && { canonicalUri }),
          ...(limit !== undefined && { limit }),
        }),
      );
    }
    case 'canopy_execute_query': {
      const queryNodeId = getStringProperty(arguments_, 'queryNodeId');
      if (queryNodeId === undefined) {
        return toValidationToolError('queryNodeId is required');
      }
      const parametersJson = getStringProperty(arguments_, 'parametersJson');
      return toToolResult(
        await client.queries.executeStoredQuery({
          graphId,
          queryNodeId,
          ...(parametersJson !== undefined && { parametersJson }),
        }),
      );
    }
    case 'canopy_commit_transaction': {
      const operationsResult = parseOperations(getProperty(arguments_, 'operations'));
      if (!operationsResult.ok) {
        return toValidationToolError(operationsResult.error);
      }
      const rawMode = getProperty(arguments_, 'consistencyMode');
      const mode: CanopyV0WriteConsistencyMode = isConsistencyMode(rawMode)
        ? rawMode
        : 'unconditional';
      const expectedEntitySeq = parseEntityCasList(getProperty(arguments_, 'expectedEntitySeq'));
      const expectedGraphSeq = getNumberProperty(arguments_, 'expectedGraphSeq');
      const precondition: CanopyV0WritePrecondition =
        mode === 'entity-cas'
          ? { mode: 'entity-cas', expectedEntitySeq }
          : mode === 'graph-cas'
            ? { mode: 'graph-cas', ...(expectedGraphSeq !== undefined && { expectedGraphSeq }) }
            : { mode: 'unconditional' };
      return toToolResult(
        await client.transactions.commitTransaction({
          graphId,
          provenance: buildMcpProvenance(arguments_, defaults),
          precondition,
          operations: operationsResult.value,
        }),
      );
    }
    case 'canopy_get_schema': {
      return toToolResult(await client.bundles.getSchema({ graphId }));
    }
    case 'canopy_install_bundle': {
      return executeInstallBundleTool(client, graphId, arguments_, defaults);
    }
    case 'canopy_resolve_view': {
      return executeResolveViewTool(client, graphId, arguments_);
    }
    case 'canopy_beads_pour': {
      return executeBeadsPourTool(client, graphId, arguments_, defaults);
    }
    case 'canopy_beads_claim': {
      return executeBeadsClaimTool(client, graphId, arguments_, defaults);
    }
    default: {
      return toValidationToolError(`Unknown tool: ${name}`);
    }
  }
};

const handleRpcRequest = async (
  client: CanopyV0Client,
  defaults: McpServerDefaults,
  request: JsonRpcRequest,
): Promise<string | undefined> => {
  if (request.id === undefined) {
    return undefined;
  }
  switch (request.method) {
    case 'initialize': {
      return jsonRpcSuccess(request.id, {
        protocolVersion: '2024-11-05',
        capabilities: { tools: {} },
        serverInfo: { name: 'canopy-mcp', version: '0.1.0' },
      });
    }
    case 'ping': {
      return jsonRpcSuccess(request.id, {});
    }
    case 'tools/list': {
      return jsonRpcSuccess(request.id, { tools: MCP_TOOLS });
    }
    case 'tools/call': {
      if (!isObject(request.params)) {
        return jsonRpcError(request.id, -32_602, 'Invalid params');
      }
      const toolName = getStringProperty(request.params, 'name');
      if (toolName === undefined) {
        return jsonRpcError(request.id, -32_602, 'Tool name is required');
      }
      const rawArguments = getProperty(request.params, 'arguments');
      const arguments_ = isObject(rawArguments) ? rawArguments : {};
      const result = await executeToolCall(client, defaults, toolName, arguments_);
      return jsonRpcSuccess(request.id, result);
    }
    default: {
      return jsonRpcError(request.id, -32_601, `Method not found: ${request.method}`);
    }
  }
};

export const createProcessStdioLineStream = (): McpLineStream => ({
  readLines: createInterface({
    input: process.stdin,
    crlfDelay: Infinity,
  }),
  writeLine: (line) => {
    process.stdout.write(`${line}\n`);
    return undefined;
  },
});

export const runMcpServer = async (
  client: CanopyV0Client,
  stream: McpLineStream,
  defaults: McpServerDefaults = {},
): Promise<undefined> => {
  const iterator = stream.readLines[Symbol.asyncIterator]();

  const step = async (): Promise<undefined> => {
    const next = await iterator.next();
    if (next.done) return undefined;
    const trimmed = next.value.trim();
    if (trimmed.length > 0) {
      const parsed = parseJsonRpcRequest(trimmed);
      if (parsed.ok) {
        const reply = await handleRpcRequest(client, defaults, parsed.value);
        if (reply !== undefined) {
          await stream.writeLine(reply);
        }
      } else {
        await stream.writeLine(jsonRpcError(null, parsed.error, 'Invalid JSON-RPC request'));
      }
    }
    return step();
  };

  return step();
};

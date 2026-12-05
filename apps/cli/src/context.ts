import type { Result } from '@canopy/graph';
import { asActorId, createHlcClock, err, fromThrowable, ok } from '@canopy/graph';
import type {
  CanopyV0ActorProvenance,
  CanopyV0Client,
  CanopyV0CommitTransactionRequest,
  CanopyV0CommitTransactionResponse,
  CanopyV0GraphId,
  CanopyV0PropertyEntry,
  CanopyV0WriteConsistencyMode,
  CanopyV0WritePrecondition,
  GraphAccessError,
  GraphAccessResponse,
} from '@canopy/graph-access';
import { createCanopyV0Client, createFetchCanopyV0Transport } from '@canopy/graph-access';
import { Console, Effect, Option } from 'effect';
import { CliError, Command, Flag } from 'effect/cli';
import type { CanopyCliPlugin } from './plugin-hooks';
import { runAfterResponseHooks, runBeforeCommitHooks } from './plugin-hooks';

export const DEFAULT_CLI_URL = 'http://127.0.0.1:3000';
export const CLI_VERSION = '0.1.0';

export interface RawCliFlags {
  readonly url: Option.Option<string>;
  readonly graph: Option.Option<string>;
  readonly principal: Option.Option<string>;
  readonly actor: Option.Option<string>;
  readonly deviceId: Option.Option<string>;
  readonly json: boolean;
}

export interface ResolvedCliConfig {
  readonly url: string;
  readonly graph: string | undefined;
  readonly principal: string | undefined;
  readonly actor: string | undefined;
  readonly deviceId: string;
  readonly json: boolean;
}

export const rootBaseCommand = Command.make('canopy').pipe(
  Command.withDescription('Canopy CLI for canopy.v0 graph operations'),
  Command.withSharedFlags({
    url: Flag.optional(Flag.String('url')).pipe(
      Flag.withDescription('Canopy server base URL (or CANOPY_URL)'),
    ),
    graph: Flag.optional(Flag.String('graph')).pipe(
      Flag.withDescription('Target graph ID (or CANOPY_GRAPH)'),
    ),
    principal: Flag.optional(Flag.String('principal')).pipe(
      Flag.withDescription('Principal ID header x-canopy-principal (or CANOPY_PRINCIPAL)'),
    ),
    actor: Flag.optional(Flag.String('actor')).pipe(
      Flag.withDescription('Actor ID header x-canopy-actor (or CANOPY_ACTOR)'),
    ),
    deviceId: Flag.optional(Flag.String('device-id')).pipe(
      Flag.withDescription('Device ID for provenance (or CANOPY_DEVICE_ID)'),
    ),
    json: Flag.Boolean('json').pipe(
      Flag.withDefault(false),
      Flag.withDescription('Output machine-readable JSON'),
    ),
  }),
);

export const resolveCliConfig = (flags: RawCliFlags): ResolvedCliConfig => ({
  url: Option.getOrUndefined(flags.url) ?? process.env['CANOPY_URL'] ?? DEFAULT_CLI_URL,
  graph: Option.getOrUndefined(flags.graph) ?? process.env['CANOPY_GRAPH'],
  principal: Option.getOrUndefined(flags.principal) ?? process.env['CANOPY_PRINCIPAL'],
  actor: Option.getOrUndefined(flags.actor) ?? process.env['CANOPY_ACTOR'],
  deviceId:
    Option.getOrUndefined(flags.deviceId) ?? process.env['CANOPY_DEVICE_ID'] ?? 'device:cli',
  json: flags.json,
});

export const createCliClient = (config: ResolvedCliConfig): CanopyV0Client => {
  const headers: Readonly<Record<string, string>> = {
    ...(config.principal !== undefined && { 'x-canopy-principal': config.principal }),
    ...(config.actor !== undefined && { 'x-canopy-actor': config.actor }),
  };
  return createCanopyV0Client(
    createFetchCanopyV0Transport({
      baseUrl: config.url,
      headers,
    }),
  );
};

export const userError = (message: string): Readonly<CliError.UserError> =>
  new CliError.UserError({ cause: undefined, userMessage: message });

export const requireGraphId = (
  config: ResolvedCliConfig,
  explicitGraphId?: string,
): Effect.Effect<CanopyV0GraphId, CliError.UserError> => {
  const resolved = explicitGraphId ?? config.graph;
  return resolved !== undefined && resolved.length > 0
    ? Effect.succeed(resolved)
    : Effect.fail(userError('Graph ID is required via --graph or CANOPY_GRAPH'));
};

export const buildProvenance = (config: ResolvedCliConfig): CanopyV0ActorProvenance => {
  const principalId = config.principal ?? 'principal:cli';
  const actorId = config.actor ?? principalId;
  return {
    principalId,
    actorId,
    actorKind: 'user',
    deviceId: config.deviceId,
    hlcTimestamp: createHlcClock(asActorId(actorId)).tick(),
  };
};

export const encodePropertyValueJson = (rawValue: string): string => {
  const parsed = fromThrowable(() => JSON.parse(rawValue) as unknown);
  return JSON.stringify(parsed.ok ? parsed.value : rawValue);
};

export const parsePropertyEntry = (rawEntry: string): Result<CanopyV0PropertyEntry, string> => {
  const separatorIndex = rawEntry.indexOf('=');
  if (separatorIndex <= 0) {
    return err(`Invalid property '${rawEntry}'. Expected key=value.`);
  }
  const key = rawEntry.slice(0, separatorIndex).trim();
  if (key.length === 0) {
    return err(`Invalid property '${rawEntry}'. Property key must not be empty.`);
  }
  const rawValue = rawEntry.slice(separatorIndex + 1);
  return ok({
    key,
    valueJson: encodePropertyValueJson(rawValue),
  });
};

export const parsePropertyEntries = (
  rawEntries: readonly string[],
): Result<readonly CanopyV0PropertyEntry[], string> => {
  const results = rawEntries.map(parsePropertyEntry);
  const failure = results.find((result) => !result.ok);
  return failure && !failure.ok
    ? failure
    : ok(results.flatMap((result) => (result.ok ? [result.value] : [])));
};

export const buildWritePrecondition = (
  mode: CanopyV0WriteConsistencyMode,
  entityId?: string,
  expectedSeq?: number,
  expectedGraphSeq?: number,
): Result<CanopyV0WritePrecondition, string> => {
  if (mode === 'entity-cas') {
    if (entityId === undefined || expectedSeq === undefined) {
      return err('entity-cas consistency requires --id and --expected-seq');
    }
    return ok({
      mode: 'entity-cas',
      expectedEntitySeq: [{ entityId, expectedSeq }],
    });
  }
  if (mode === 'graph-cas') {
    if (expectedGraphSeq === undefined) {
      return err('graph-cas consistency requires --expected-graph-seq');
    }
    return ok({
      mode: 'graph-cas',
      expectedGraphSeq,
    });
  }
  return ok({ mode: 'unconditional' });
};

export const formatGraphAccessError = (error: GraphAccessError): string =>
  `[${error.category}:${error.code}] ${error.message}`;

export const unwrapAccessResponse = <T>(
  promise: Promise<GraphAccessResponse<T>>,
): Effect.Effect<T, CliError.UserError> =>
  Effect.tryPromise({
    try: () => promise,
    catch: (cause) => userError(cause instanceof Error ? cause.message : String(cause)),
  }).pipe(
    Effect.flatMap((response) =>
      response.ok
        ? Effect.succeed(response.value)
        : Effect.fail(userError(formatGraphAccessError(response.error))),
    ),
  );

export const emitOutput = (
  json: boolean,
  value: unknown,
  humanText?: string,
): Effect.Effect<void> =>
  Console.log(
    json ? JSON.stringify(value, null, 2) : (humanText ?? JSON.stringify(value, null, 2)),
  );

export const invokeWithHooks = <T>(
  plugins: readonly CanopyCliPlugin[],
  commandName: string,
  effect: Effect.Effect<T, CliError.UserError>,
): Effect.Effect<T, CliError.UserError> =>
  effect.pipe(
    Effect.tap((response) =>
      Effect.tryPromise({
        try: () => runAfterResponseHooks(plugins, { command: commandName, response }),
        catch: (cause) => userError(cause instanceof Error ? cause.message : String(cause)),
      }),
    ),
  );

export const commitWithHooks = (
  client: CanopyV0Client,
  plugins: readonly CanopyCliPlugin[],
  graphId: CanopyV0GraphId,
  request: CanopyV0CommitTransactionRequest,
  commandName: string,
): Effect.Effect<CanopyV0CommitTransactionResponse, CliError.UserError> =>
  Effect.tryPromise({
    try: () => runBeforeCommitHooks(plugins, { graphId, request }),
    catch: (cause) => userError(cause instanceof Error ? cause.message : String(cause)),
  }).pipe(
    Effect.flatMap((preparedRequest) =>
      unwrapAccessResponse(client.transactions.commitTransaction(preparedRequest)),
    ),
    Effect.tap((response) =>
      Effect.tryPromise({
        try: () => runAfterResponseHooks(plugins, { command: commandName, response }),
        catch: (cause) => userError(cause instanceof Error ? cause.message : String(cause)),
      }),
    ),
  );

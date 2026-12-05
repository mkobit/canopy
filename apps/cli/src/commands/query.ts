import { Effect, Option } from 'effect';
import { Command, Flag } from 'effect/cli';
import {
  createCliClient,
  emitOutput,
  invokeWithHooks,
  requireGraphId,
  resolveCliConfig,
  rootBaseCommand,
  unwrapAccessResponse,
} from '../context';
import type { CanopyCliPlugin } from '../plugin-hooks';

export const makeQueryCommand = (plugins: readonly CanopyCliPlugin[]) => {
  const runCommand = Command.make(
    'run',
    {
      queryId: Flag.String('query-id').pipe(Flag.withDescription('Stored query node ID')),
      params: Flag.optional(Flag.String('params')).pipe(
        Flag.withDescription('Query parameters as JSON string'),
      ),
    },
    (config) =>
      Effect.gen(function* () {
        const globals = resolveCliConfig(yield* rootBaseCommand);
        const client = createCliClient(globals);
        const graphId = yield* requireGraphId(globals);
        const parametersJson = Option.getOrUndefined(config.params);
        const result = yield* invokeWithHooks(
          plugins,
          'query run',
          unwrapAccessResponse(
            client.queries.executeStoredQuery({
              graphId,
              queryNodeId: config.queryId,
              ...(parametersJson !== undefined && { parametersJson }),
            }),
          ),
        );
        yield* emitOutput(
          globals.json,
          result,
          `Query ${result.queryNodeId} returned ${result.nodes.length} node(s), ${result.edges.length} edge(s)`,
        );
      }),
  ).pipe(Command.withDescription('Execute a stored query'));

  return Command.make('query').pipe(
    Command.withDescription('Run graph queries'),
    Command.withSubcommands([runCommand]),
  );
};

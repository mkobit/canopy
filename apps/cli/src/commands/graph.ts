import { Effect, Option } from 'effect';
import { Command, Flag } from 'effect/cli';
import {
  buildProvenance,
  createCliClient,
  emitOutput,
  invokeWithHooks,
  requireGraphId,
  resolveCliConfig,
  rootBaseCommand,
  unwrapAccessResponse,
} from '../context';
import type { CanopyCliPlugin } from '../plugin-hooks';

export const makeGraphCommand = (plugins: readonly CanopyCliPlugin[]) => {
  const listCommand = Command.make(
    'list',
    {
      limit: Flag.optional(Flag.Int('limit')).pipe(
        Flag.withDescription('Maximum number of graphs to return'),
      ),
    },
    (config) =>
      Effect.gen(function* () {
        const globals = resolveCliConfig(yield* rootBaseCommand);
        const client = createCliClient(globals);
        const limit = Option.getOrUndefined(config.limit);
        const result = yield* invokeWithHooks(
          plugins,
          'graph list',
          unwrapAccessResponse(client.graphs.listGraphs(limit === undefined ? {} : { limit })),
        );
        const summary =
          result.graphs.length === 0
            ? 'No graphs found.'
            : result.graphs
                .map((graph) => `${graph.graphId}\t${graph.name}\tseq=${graph.headCommitSeq}`)
                .join('\n');
        yield* emitOutput(globals.json, result, summary);
      }),
  ).pipe(Command.withDescription('List graphs'));

  const createCommand = Command.make(
    'create',
    {
      name: Flag.String('name').pipe(Flag.withDescription('Graph display name')),
      id: Flag.optional(Flag.String('id')).pipe(Flag.withDescription('Optional graph ID')),
    },
    (config) =>
      Effect.gen(function* () {
        const globals = resolveCliConfig(yield* rootBaseCommand);
        const client = createCliClient(globals);
        const graphId = Option.getOrUndefined(config.id) ?? globals.graph;
        const result = yield* invokeWithHooks(
          plugins,
          'graph create',
          unwrapAccessResponse(
            client.graphs.createGraph({
              ...(graphId !== undefined && { graphId }),
              name: config.name,
              provenance: buildProvenance(globals),
            }),
          ),
        );
        yield* emitOutput(globals.json, result, `Created graph ${result.graphId} (${result.name})`);
      }),
  ).pipe(Command.withDescription('Create a graph'));

  const deleteCommand = Command.make(
    'delete',
    {
      id: Flag.optional(Flag.String('id')).pipe(
        Flag.withDescription('Graph ID to delete (defaults to --graph)'),
      ),
      expectedGraphSeq: Flag.optional(Flag.Int('expected-graph-seq')).pipe(
        Flag.withDescription('Expected graph commit sequence for CAS'),
      ),
    },
    (config) =>
      Effect.gen(function* () {
        const globals = resolveCliConfig(yield* rootBaseCommand);
        const client = createCliClient(globals);
        const graphId = yield* requireGraphId(globals, Option.getOrUndefined(config.id));
        const expectedGraphSeq = Option.getOrUndefined(config.expectedGraphSeq);
        const result = yield* invokeWithHooks(
          plugins,
          'graph delete',
          unwrapAccessResponse(
            client.graphs.deleteGraph({
              graphId,
              ...(expectedGraphSeq !== undefined && { expectedGraphSeq }),
            }),
          ),
        );
        yield* emitOutput(globals.json, result, `Deleted graph ${result.graphId}`);
      }),
  ).pipe(Command.withDescription('Delete a graph'));

  return Command.make('graph').pipe(
    Command.withDescription('Manage graphs'),
    Command.withSubcommands([listCommand, createCommand, deleteCommand]),
  );
};

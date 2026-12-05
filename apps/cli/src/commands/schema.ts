import { Effect } from 'effect';
import { Command } from 'effect/cli';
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

export const makeSchemaCommand = (plugins: readonly CanopyCliPlugin[]) => {
  const getCommand = Command.make('get', {}, () =>
    Effect.gen(function* () {
      const globals = resolveCliConfig(yield* rootBaseCommand);
      const client = createCliClient(globals);
      const graphId = yield* requireGraphId(globals);
      const result = yield* invokeWithHooks(
        plugins,
        'schema get',
        unwrapAccessResponse(client.bundles.getSchema({ graphId })),
      );
      yield* emitOutput(
        globals.json,
        result,
        `Schema seq=${result.appliedCommitSeq}: ${result.shapes.length} shape(s), ${result.propertyTypes.length} propertyType(s)`,
      );
    }),
  ).pipe(Command.withDescription('Fetch graph schema'));

  return Command.make('schema').pipe(
    Command.withDescription('Inspect graph schema'),
    Command.withSubcommands([getCommand]),
  );
};

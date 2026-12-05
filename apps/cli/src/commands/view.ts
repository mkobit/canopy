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

export const makeViewCommand = (plugins: readonly CanopyCliPlugin[]) => {
  const resolveCommand = Command.make(
    'resolve',
    {
      viewId: Flag.optional(Flag.String('view-id')).pipe(
        Flag.withDescription('Explicit view definition node ID'),
      ),
      nodeId: Flag.optional(Flag.String('node-id')).pipe(Flag.withDescription('Target node ID')),
      shapeId: Flag.optional(Flag.String('shape-id')).pipe(Flag.withDescription('Target shape ID')),
      queryId: Flag.optional(Flag.String('query-id')).pipe(
        Flag.withDescription('Target query node ID'),
      ),
      context: Flag.optional(Flag.String('context')).pipe(
        Flag.withDescription('Render selector context'),
      ),
      maxDepth: Flag.optional(Flag.Int('max-depth')).pipe(
        Flag.withDescription('Maximum view composition depth'),
      ),
    },
    (config) =>
      Effect.gen(function* () {
        const globals = resolveCliConfig(yield* rootBaseCommand);
        const client = createCliClient(globals);
        const graphId = yield* requireGraphId(globals);
        const viewNodeId = Option.getOrUndefined(config.viewId);
        const targetNodeId = Option.getOrUndefined(config.nodeId);
        const targetShapeId = Option.getOrUndefined(config.shapeId);
        const queryNodeId = Option.getOrUndefined(config.queryId);
        const context = Option.getOrUndefined(config.context);
        const maxDepth = Option.getOrUndefined(config.maxDepth);
        const result = yield* invokeWithHooks(
          plugins,
          'view resolve',
          unwrapAccessResponse(
            client.views.resolveView({
              graphId,
              ...(viewNodeId !== undefined && { viewNodeId }),
              ...(targetNodeId !== undefined && { targetNodeId }),
              ...(targetShapeId !== undefined && { targetShapeId }),
              ...(queryNodeId !== undefined && { queryNodeId }),
              ...(context !== undefined && { context }),
              ...(maxDepth !== undefined && { maxDepth }),
            }),
          ),
        );
        yield* emitOutput(
          globals.json,
          result,
          `Resolved view ${result.view.viewNodeId} (leaf=${result.leafRenderer}, nodes=${result.nodes.length})`,
        );
      }),
  ).pipe(Command.withDescription('Resolve a view definition'));

  return Command.make('view').pipe(
    Command.withDescription('Resolve views'),
    Command.withSubcommands([resolveCommand]),
  );
};

import { CANOPY_V0_WRITE_CONSISTENCY_MODE_VALUES } from '@canopy/graph-access';
import { Effect, Option } from 'effect';
import { Command, Flag } from 'effect/cli';
import {
  buildProvenance,
  buildWritePrecondition,
  commitWithHooks,
  createCliClient,
  emitOutput,
  parsePropertyEntries,
  requireGraphId,
  resolveCliConfig,
  rootBaseCommand,
  userError,
} from '../context';
import type { CanopyCliPlugin } from '../plugin-hooks';

const makeEdgeCreateCommand = (plugins: readonly CanopyCliPlugin[]) =>
  Command.make(
    'create',
    {
      id: Flag.optional(Flag.String('id')).pipe(Flag.withDescription('Edge ID')),
      shapeId: Flag.optional(Flag.String('shape-id')).pipe(Flag.withDescription('Edge shape ID')),
      source: Flag.String('source').pipe(Flag.withDescription('Source node ID')),
      target: Flag.String('target').pipe(Flag.withDescription('Target node ID')),
      prop: Flag.String('prop').pipe(
        Flag.atLeast(0),
        Flag.withDescription('Edge property as key=value'),
      ),
      consistency: Flag.Literals('consistency', CANOPY_V0_WRITE_CONSISTENCY_MODE_VALUES).pipe(
        Flag.withDefault('unconditional'),
        Flag.withDescription('Write consistency mode'),
      ),
      expectedGraphSeq: Flag.optional(Flag.Int('expected-graph-seq')).pipe(
        Flag.withDescription('Expected graph commit sequence for graph-cas'),
      ),
    },
    (config) =>
      Effect.gen(function* () {
        const globals = resolveCliConfig(yield* rootBaseCommand);
        const client = createCliClient(globals);
        const graphId = yield* requireGraphId(globals);
        const parsedProperties = parsePropertyEntries(config.prop);
        if (!parsedProperties.ok) {
          return yield* Effect.fail(userError(parsedProperties.error));
        }
        const precondition = buildWritePrecondition(
          config.consistency,
          Option.getOrUndefined(config.id),
          undefined,
          Option.getOrUndefined(config.expectedGraphSeq),
        );
        if (!precondition.ok) {
          return yield* Effect.fail(userError(precondition.error));
        }
        const edgeId = Option.getOrUndefined(config.id);
        const shapeId = Option.getOrUndefined(config.shapeId);
        const result = yield* commitWithHooks(
          client,
          plugins,
          graphId,
          {
            graphId,
            provenance: buildProvenance(globals),
            precondition: precondition.value,
            operations: [
              {
                kind: 'create-edge',
                ...(edgeId !== undefined && { entityId: edgeId }),
                ...(shapeId !== undefined && { shapeId }),
                sourceNodeId: config.source,
                targetNodeId: config.target,
                properties: parsedProperties.value,
              },
            ],
          },
          'edge create',
        );
        yield* emitOutput(globals.json, result, `Committed create-edge at seq=${result.commitSeq}`);
      }),
  ).pipe(Command.withDescription('Create an edge'));

const makeEdgeDeleteCommand = (plugins: readonly CanopyCliPlugin[]) =>
  Command.make(
    'delete',
    {
      id: Flag.String('id').pipe(Flag.withDescription('Edge ID to delete')),
      consistency: Flag.Literals('consistency', CANOPY_V0_WRITE_CONSISTENCY_MODE_VALUES).pipe(
        Flag.withDefault('unconditional'),
        Flag.withDescription('Write consistency mode'),
      ),
      expectedSeq: Flag.optional(Flag.Int('expected-seq')).pipe(
        Flag.withDescription('Expected entity commit sequence for entity-cas'),
      ),
      expectedGraphSeq: Flag.optional(Flag.Int('expected-graph-seq')).pipe(
        Flag.withDescription('Expected graph commit sequence for graph-cas'),
      ),
    },
    (config) =>
      Effect.gen(function* () {
        const globals = resolveCliConfig(yield* rootBaseCommand);
        const client = createCliClient(globals);
        const graphId = yield* requireGraphId(globals);
        const precondition = buildWritePrecondition(
          config.consistency,
          config.id,
          Option.getOrUndefined(config.expectedSeq),
          Option.getOrUndefined(config.expectedGraphSeq),
        );
        if (!precondition.ok) {
          return yield* Effect.fail(userError(precondition.error));
        }
        const result = yield* commitWithHooks(
          client,
          plugins,
          graphId,
          {
            graphId,
            provenance: buildProvenance(globals),
            precondition: precondition.value,
            operations: [{ kind: 'delete-edge', entityId: config.id }],
          },
          'edge delete',
        );
        yield* emitOutput(
          globals.json,
          result,
          `Deleted edge ${config.id} at seq=${result.commitSeq}`,
        );
      }),
  ).pipe(Command.withDescription('Delete an edge'));

export const makeEdgeCommand = (plugins: readonly CanopyCliPlugin[]) =>
  Command.make('edge').pipe(
    Command.withDescription('Manage edges'),
    Command.withSubcommands([makeEdgeCreateCommand(plugins), makeEdgeDeleteCommand(plugins)]),
  );

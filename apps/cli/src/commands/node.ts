import { CANOPY_V0_WRITE_CONSISTENCY_MODE_VALUES, claimBeadsIssueCas } from '@canopy/graph-access';
import { Effect, Option } from 'effect';
import { Command, Flag } from 'effect/cli';
import {
  buildProvenance,
  buildWritePrecondition,
  commitWithHooks,
  createCliClient,
  emitOutput,
  invokeWithHooks,
  parsePropertyEntries,
  requireGraphId,
  resolveCliConfig,
  rootBaseCommand,
  unwrapAccessResponse,
  userError,
} from '../context';
import type { CanopyCliPlugin } from '../plugin-hooks';

export const STATIC_NODE_SUBCOMMANDS = ['get', 'create', 'update', 'delete'] as const;

const makeNodeGetCommand = (plugins: readonly CanopyCliPlugin[]) =>
  Command.make(
    'get',
    {
      id: Flag.optional(Flag.String('id')).pipe(Flag.withDescription('Filter by node ID')),
      shapeId: Flag.optional(Flag.String('shape-id')).pipe(
        Flag.withDescription('Filter by shape ID'),
      ),
      canonicalUri: Flag.optional(Flag.String('canonical-uri')).pipe(
        Flag.withDescription('Filter by canonical URI'),
      ),
      limit: Flag.optional(Flag.Int('limit')).pipe(Flag.withDescription('Maximum number of nodes')),
    },
    (config) =>
      Effect.gen(function* () {
        const globals = resolveCliConfig(yield* rootBaseCommand);
        const client = createCliClient(globals);
        const graphId = yield* requireGraphId(globals);
        const nodeId = Option.getOrUndefined(config.id);
        const shapeId = Option.getOrUndefined(config.shapeId);
        const canonicalUri = Option.getOrUndefined(config.canonicalUri);
        const limit = Option.getOrUndefined(config.limit);
        const result = yield* invokeWithHooks(
          plugins,
          'node get',
          unwrapAccessResponse(
            client.queries.queryNodes({
              graphId,
              ...(nodeId !== undefined && { nodeId }),
              ...(shapeId !== undefined && { shapeId }),
              ...(canonicalUri !== undefined && { canonicalUri }),
              ...(limit !== undefined && { limit }),
            }),
          ),
        );
        const summary =
          result.nodes.length === 0
            ? 'No nodes found.'
            : result.nodes
                .map(
                  (node) => `${node.nodeId}\tshape=${node.shapeId ?? '-'}\tseq=${node.entitySeq}`,
                )
                .join('\n');
        yield* emitOutput(globals.json, result, summary);
      }),
  ).pipe(Command.withDescription('Query or fetch nodes'));

const makeNodeCreateCommand = (plugins: readonly CanopyCliPlugin[]) =>
  Command.make(
    'create',
    {
      id: Flag.optional(Flag.String('id')).pipe(Flag.withDescription('Node ID')),
      shapeId: Flag.optional(Flag.String('shape-id')).pipe(Flag.withDescription('Shape ID')),
      prop: Flag.String('prop').pipe(
        Flag.atLeast(0),
        Flag.withDescription('Node property as key=value'),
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
        const nodeId = Option.getOrUndefined(config.id);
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
                kind: 'create-node',
                ...(nodeId !== undefined && { entityId: nodeId }),
                ...(shapeId !== undefined && { shapeId }),
                properties: parsedProperties.value,
              },
            ],
          },
          'node create',
        );
        yield* emitOutput(globals.json, result, `Committed create-node at seq=${result.commitSeq}`);
      }),
  ).pipe(Command.withDescription('Create a node'));

const makeNodeUpdateCommand = (plugins: readonly CanopyCliPlugin[]) =>
  Command.make(
    'update',
    {
      id: Flag.String('id').pipe(Flag.withDescription('Node ID to update')),
      prop: Flag.String('prop').pipe(
        Flag.atLeast(0),
        Flag.withDescription('Node property as key=value'),
      ),
      claim: Flag.Boolean('claim').pipe(
        Flag.withDefault(false),
        Flag.withDescription('Atomically claim a Beads issue via Entity CAS (--claim)'),
      ),
      force: Flag.Boolean('force').pipe(
        Flag.withDefault(false),
        Flag.withDescription('Override an existing claim held by another actor'),
      ),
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
        if (config.claim && config.prop.length > 0) {
          return yield* Effect.fail(userError('Cannot combine --claim with --prop updates.'));
        }
        if (config.claim) {
          const expectedEntitySeq = Option.getOrUndefined(config.expectedSeq);
          const claimed = yield* invokeWithHooks(
            plugins,
            'node update',
            unwrapAccessResponse(
              claimBeadsIssueCas(client, {
                graphId,
                issueNodeId: config.id,
                provenance: buildProvenance(globals),
                ...(expectedEntitySeq !== undefined && { expectedEntitySeq }),
                force: config.force,
              }),
            ),
          );
          yield* emitOutput(
            globals.json,
            claimed,
            `Claimed ${claimed.issue.nodeId} (seq=${claimed.entitySeq}, idempotent=${claimed.idempotent})`,
          );
          return;
        }
        if (config.prop.length === 0) {
          return yield* Effect.fail(userError('Provide at least one --prop key=value or --claim.'));
        }
        const parsedProperties = parsePropertyEntries(config.prop);
        if (!parsedProperties.ok) {
          return yield* Effect.fail(userError(parsedProperties.error));
        }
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
            operations: [
              {
                kind: 'update-node-properties',
                entityId: config.id,
                properties: parsedProperties.value,
              },
            ],
          },
          'node update',
        );
        yield* emitOutput(
          globals.json,
          result,
          `Updated node ${config.id} at seq=${result.commitSeq}`,
        );
      }),
  ).pipe(Command.withDescription('Update node properties'));

const makeNodeDeleteCommand = (plugins: readonly CanopyCliPlugin[]) =>
  Command.make(
    'delete',
    {
      id: Flag.String('id').pipe(Flag.withDescription('Node ID to delete')),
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
            operations: [{ kind: 'delete-node', entityId: config.id }],
          },
          'node delete',
        );
        yield* emitOutput(
          globals.json,
          result,
          `Deleted node ${config.id} at seq=${result.commitSeq}`,
        );
      }),
  ).pipe(Command.withDescription('Delete a node'));

export const makeNodeCommand = (plugins: readonly CanopyCliPlugin[]) =>
  Command.make('node').pipe(
    Command.withDescription('Manage nodes and dynamic shape commands'),
    Command.withSubcommands([
      makeNodeGetCommand(plugins),
      makeNodeCreateCommand(plugins),
      makeNodeUpdateCommand(plugins),
      makeNodeDeleteCommand(plugins),
    ]),
  );

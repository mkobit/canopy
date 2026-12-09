import type { Result } from '@canopy/graph';
import { err, ok } from '@canopy/graph';
import {
  claimBeadsIssueCas,
  installBeadsBundle,
  instantiateBeadsFormulaToMolecule,
  queryBeadsBlocked,
  queryBeadsReady,
  queryBeadsTransitiveBlockers,
  readNumberProperty,
  readStringProperty,
} from '@canopy/graph-access';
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
  userError,
} from '../context';
import type { CanopyCliPlugin } from '../plugin-hooks';

const parseVariables = (
  entries: readonly string[],
): Result<Readonly<Record<string, string>>, string> => {
  const pairResults = entries.map((entry): Result<readonly [string, string], string> => {
    const equalsIndex = entry.indexOf('=');
    return equalsIndex <= 0
      ? err(`Invalid --var '${entry}': expected key=value.`)
      : ok([entry.slice(0, equalsIndex), entry.slice(equalsIndex + 1)]);
  });
  const firstFailure = pairResults.find((result) => !result.ok);
  if (firstFailure && !firstFailure.ok) {
    return err(firstFailure.error);
  }
  const entriesList = pairResults.flatMap((result) => (result.ok ? [result.value] : []));
  return ok(Object.fromEntries(entriesList) as Readonly<Record<string, string>>);
};

const formatIssueLine = (
  node: Readonly<{
    nodeId: string;
    properties: readonly Readonly<{ key: string; valueJson: string }>[];
  }>,
): string => {
  const title = readStringProperty(node.properties, 'title') ?? node.nodeId;
  const issueType = readStringProperty(node.properties, 'issueType') ?? 'task';
  const priority = readNumberProperty(node.properties, 'priority') ?? 2;
  const status = readStringProperty(node.properties, 'status') ?? 'open';
  return `${node.nodeId}\t[P${priority}][${issueType}][${status}] ${title}`;
};

const makeInstallCommand = (plugins: readonly CanopyCliPlugin[]) =>
  Command.make('install', {}, () =>
    Effect.gen(function* () {
      const globals = resolveCliConfig(yield* rootBaseCommand);
      const client = createCliClient(globals);
      const graphId = yield* requireGraphId(globals);
      const result = yield* invokeWithHooks(
        plugins,
        'beads install',
        unwrapAccessResponse(
          installBeadsBundle(client, {
            graphId,
            provenance: buildProvenance(globals),
          }),
        ),
      );
      yield* emitOutput(
        globals.json,
        result,
        `Installed ${result.bundleId} (${result.installedNodeIds.length} nodes) at seq=${result.commitSeq}`,
      );
    }),
  ).pipe(Command.withDescription('Install the Beads issue tracker bundle'));

const makeReadyCommand = (plugins: readonly CanopyCliPlugin[]) =>
  Command.make('ready', {}, () =>
    Effect.gen(function* () {
      const globals = resolveCliConfig(yield* rootBaseCommand);
      const client = createCliClient(globals);
      const graphId = yield* requireGraphId(globals);
      const result = yield* invokeWithHooks(
        plugins,
        'beads ready',
        unwrapAccessResponse(queryBeadsReady(client, { graphId })),
      );
      const summary =
        result.nodes.length === 0
          ? 'No ready Beads issues.'
          : result.nodes.map(formatIssueLine).join('\n');
      yield* emitOutput(globals.json, result, summary);
    }),
  ).pipe(Command.withDescription('List ready Beads issues with no active transitive blockers'));

const makeBlockedCommand = (plugins: readonly CanopyCliPlugin[]) =>
  Command.make('blocked', {}, () =>
    Effect.gen(function* () {
      const globals = resolveCliConfig(yield* rootBaseCommand);
      const client = createCliClient(globals);
      const graphId = yield* requireGraphId(globals);
      const result = yield* invokeWithHooks(
        plugins,
        'beads blocked',
        unwrapAccessResponse(queryBeadsBlocked(client, { graphId })),
      );
      const summary =
        result.nodes.length === 0
          ? 'No blocked Beads issues.'
          : result.nodes.map(formatIssueLine).join('\n');
      yield* emitOutput(globals.json, result, summary);
    }),
  ).pipe(Command.withDescription('List blocked Beads issues including transitive blockers'));

const makeBlockersCommand = (plugins: readonly CanopyCliPlugin[]) =>
  Command.make(
    'blockers',
    {
      id: Flag.String('id').pipe(Flag.withDescription('Issue node ID')),
    },
    (config) =>
      Effect.gen(function* () {
        const globals = resolveCliConfig(yield* rootBaseCommand);
        const client = createCliClient(globals);
        const graphId = yield* requireGraphId(globals);
        const result = yield* invokeWithHooks(
          plugins,
          'beads blockers',
          unwrapAccessResponse(
            queryBeadsTransitiveBlockers(client, { graphId, issueNodeId: config.id }),
          ),
        );
        const summary =
          result.nodes.length === 0
            ? `No transitive blockers for ${config.id}.`
            : result.nodes.map(formatIssueLine).join('\n');
        yield* emitOutput(globals.json, result, summary);
      }),
  ).pipe(Command.withDescription('List transitive upstream blockers for an issue'));

const makeClaimCommand = (plugins: readonly CanopyCliPlugin[]) =>
  Command.make(
    'claim',
    {
      id: Flag.String('id').pipe(Flag.withDescription('Issue node ID to claim')),
      expectedSeq: Flag.optional(Flag.Int('expected-seq')).pipe(
        Flag.withDescription('Expected entitySeq for optimistic CAS claim'),
      ),
      force: Flag.Boolean('force').pipe(
        Flag.withDefault(false),
        Flag.withDescription('Override an existing claim held by another actor'),
      ),
    },
    (config) =>
      Effect.gen(function* () {
        const globals = resolveCliConfig(yield* rootBaseCommand);
        const client = createCliClient(globals);
        const graphId = yield* requireGraphId(globals);
        const expectedEntitySeq = Option.getOrUndefined(config.expectedSeq);
        const result = yield* invokeWithHooks(
          plugins,
          'beads claim',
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
          result,
          `Claimed ${result.issue.nodeId} (seq=${result.entitySeq}, idempotent=${result.idempotent})`,
        );
      }),
  ).pipe(Command.withDescription('Atomically claim a Beads issue using Entity CAS'));

const makePourCommand = (plugins: readonly CanopyCliPlugin[]) =>
  Command.make(
    'pour',
    {
      formula: Flag.String('formula').pipe(Flag.withDescription('Formula node ID to instantiate')),
      variable: Flag.String('var').pipe(
        Flag.atLeast(0),
        Flag.withDescription('Formula template variable binding as key=value'),
      ),
      title: Flag.optional(Flag.String('title')).pipe(
        Flag.withDescription('Custom molecule root title'),
      ),
      assignee: Flag.optional(Flag.String('assignee')).pipe(
        Flag.withDescription('Default assignee for instantiated step issues'),
      ),
      moleculeId: Flag.optional(Flag.String('molecule-id')).pipe(
        Flag.withDescription('Explicit node ID for the created molecule'),
      ),
      ephemeral: Flag.Boolean('ephemeral').pipe(
        Flag.withDefault(false),
        Flag.withDescription('Create as an ephemeral vapor-phase wisp molecule'),
      ),
    },
    (config) =>
      Effect.gen(function* () {
        const globals = resolveCliConfig(yield* rootBaseCommand);
        const client = createCliClient(globals);
        const graphId = yield* requireGraphId(globals);
        const parsedVariables = parseVariables(config.variable);
        if (!parsedVariables.ok) {
          return yield* Effect.fail(userError(parsedVariables.error));
        }
        const title = Option.getOrUndefined(config.title);
        const assignee = Option.getOrUndefined(config.assignee);
        const moleculeId = Option.getOrUndefined(config.moleculeId);
        const result = yield* invokeWithHooks(
          plugins,
          'beads pour',
          unwrapAccessResponse(
            instantiateBeadsFormulaToMolecule(client, {
              graphId,
              formulaNodeId: config.formula,
              variables: parsedVariables.value,
              provenance: buildProvenance(globals),
              ...(title !== undefined && { title }),
              ...(assignee !== undefined && { assignee }),
              ...(moleculeId !== undefined && { moleculeId }),
              ephemeral: config.ephemeral,
            }),
          ),
        );
        yield* emitOutput(
          globals.json,
          result,
          `Poured molecule ${result.molecule.nodeId} (${result.steps.length} steps) at seq=${result.commitSeq}`,
        );
      }),
  ).pipe(Command.withDescription('Instantiate a Formula node into a Molecule subgraph'));

export const makeBeadsCommand = (plugins: readonly CanopyCliPlugin[]) =>
  Command.make('beads').pipe(
    Command.withDescription('Beads issue tracker, dependencies, molecules, and CAS workflows'),
    Command.withSubcommands([
      makeInstallCommand(plugins),
      makeReadyCommand(plugins),
      makeBlockedCommand(plugins),
      makeBlockersCommand(plugins),
      makeClaimCommand(plugins),
      makePourCommand(plugins),
    ]),
  );

import type { Result } from '@canopy/graph';
import { err, fromThrowable, ok } from '@canopy/graph';
import type { CanopyV0BundleManifestRecord } from '@canopy/graph-access';
import { BEADS_BUNDLE_MANIFEST, isBeadsBundleId } from '@canopy/graph-access';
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

const isStringArray = (value: unknown): value is readonly string[] =>
  Array.isArray(value) && value.every((item) => typeof item === 'string');

const parseBundleManifestJson = (rawJson: string): Result<CanopyV0BundleManifestRecord, string> => {
  const parsed = fromThrowable(() => JSON.parse(rawJson) as unknown);
  if (!parsed.ok) {
    return err(`Invalid --bundle-json: ${parsed.error.message}`);
  }
  const value = parsed.value;
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return err('Bundle manifest JSON must be an object.');
  }
  const bundleId = 'bundleId' in value ? value.bundleId : undefined;
  const name = 'name' in value ? value.name : undefined;
  const version = 'version' in value ? value.version : undefined;
  if (typeof bundleId !== 'string' || typeof name !== 'string' || typeof version !== 'string') {
    return err('Bundle manifest requires string fields: bundleId, name, version.');
  }
  const shapeIds = 'shapeIds' in value && isStringArray(value.shapeIds) ? value.shapeIds : [];
  const queryNodeIds =
    'queryNodeIds' in value && isStringArray(value.queryNodeIds) ? value.queryNodeIds : [];
  const viewNodeIds =
    'viewNodeIds' in value && isStringArray(value.viewNodeIds) ? value.viewNodeIds : [];
  const pluginIds = 'pluginIds' in value && isStringArray(value.pluginIds) ? value.pluginIds : [];
  const activationKeyRequired =
    'activationKeyRequired' in value &&
    typeof value.activationKeyRequired === 'boolean' &&
    value.activationKeyRequired;

  return ok({
    bundleId,
    name,
    version,
    shapeIds,
    queryNodeIds,
    viewNodeIds,
    pluginIds,
    activationKeyRequired,
  });
};

const makeBundleInstallCommand = (plugins: readonly CanopyCliPlugin[]) =>
  Command.make(
    'install',
    {
      bundleJson: Flag.optional(Flag.String('bundle-json')).pipe(
        Flag.withDescription('Bundle manifest JSON string'),
      ),
      bundleId: Flag.optional(Flag.String('bundle-id')).pipe(
        Flag.withDescription('Bundle ID (when not using --bundle-json)'),
      ),
      name: Flag.optional(Flag.String('name')).pipe(
        Flag.withDescription('Bundle name (when not using --bundle-json)'),
      ),
      version: Flag.String('version').pipe(
        Flag.withDefault('1.0.0'),
        Flag.withDescription('Bundle version'),
      ),
      shapeId: Flag.String('shape-id').pipe(
        Flag.atLeast(0),
        Flag.withDescription('Included shape ID'),
      ),
      activationKey: Flag.optional(Flag.String('activation-key')).pipe(
        Flag.withDescription('Activation key when required by bundle'),
      ),
    },
    (config) =>
      Effect.gen(function* () {
        const globals = resolveCliConfig(yield* rootBaseCommand);
        const client = createCliClient(globals);
        const graphId = yield* requireGraphId(globals);
        const rawBundleJson = Option.getOrUndefined(config.bundleJson);
        const bundleId = Option.getOrUndefined(config.bundleId);
        const name = Option.getOrUndefined(config.name);

        const bundleResult: Result<CanopyV0BundleManifestRecord, string> =
          rawBundleJson === undefined
            ? bundleId === undefined
              ? err('Provide --bundle-json or --bundle-id.')
              : name === undefined && isBeadsBundleId(bundleId)
                ? ok({
                    ...BEADS_BUNDLE_MANIFEST,
                    bundleId,
                  })
                : name === undefined
                  ? err(
                      'Provide --name when --bundle-json is omitted (unless --bundle-id bundle.beads).',
                    )
                  : ok({
                      bundleId,
                      name,
                      version: config.version,
                      shapeIds: config.shapeId,
                      queryNodeIds: [],
                      viewNodeIds: [],
                      pluginIds: [],
                      activationKeyRequired: false,
                    })
            : parseBundleManifestJson(rawBundleJson);

        if (!bundleResult.ok) {
          return yield* Effect.fail(userError(bundleResult.error));
        }

        const activationKey = Option.getOrUndefined(config.activationKey);
        const result = yield* invokeWithHooks(
          plugins,
          'bundle install',
          unwrapAccessResponse(
            client.bundles.installBundle({
              graphId,
              bundle: bundleResult.value,
              ...(activationKey !== undefined && { activationKey }),
              provenance: buildProvenance(globals),
            }),
          ),
        );
        yield* emitOutput(
          globals.json,
          result,
          `Installed bundle ${result.bundleId} at seq=${result.commitSeq}`,
        );
      }),
  ).pipe(Command.withDescription('Install a bundle into a graph'));

const makeBundleListCommand = (plugins: readonly CanopyCliPlugin[]) =>
  Command.make('list', {}, () =>
    Effect.gen(function* () {
      const globals = resolveCliConfig(yield* rootBaseCommand);
      const client = createCliClient(globals);
      const graphId = yield* requireGraphId(globals);
      const result = yield* invokeWithHooks(
        plugins,
        'bundle list',
        unwrapAccessResponse(client.bundles.listBundles({ graphId })),
      );
      const summary =
        result.bundles.length === 0
          ? 'No bundles installed.'
          : result.bundles
              .map((bundle) => `${bundle.bundleId} (${bundle.name} v${bundle.version})`)
              .join('\n');
      yield* emitOutput(globals.json, result, summary);
    }),
  ).pipe(Command.withDescription('List installed bundles in a graph'));

export const makeBundleCommand = (plugins: readonly CanopyCliPlugin[]) =>
  Command.make('bundle').pipe(
    Command.withDescription('Manage bundles'),
    Command.withSubcommands([makeBundleInstallCommand(plugins), makeBundleListCommand(plugins)]),
  );

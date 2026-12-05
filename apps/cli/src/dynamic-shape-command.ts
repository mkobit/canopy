import type { Result } from '@canopy/graph';
import { err, fromThrowable, ok } from '@canopy/graph';
import type {
  CanopyV0GraphSchemaResponse,
  CanopyV0PropertyCardinality,
  CanopyV0PropertyEntry,
  CanopyV0PropertyTypeRecord,
  CanopyV0PropertyValueKind,
  CanopyV0ShapePropertyBinding,
  CanopyV0ShapeRecord,
  CanopyV0WriteConsistencyMode,
} from '@canopy/graph-access';
import { CANOPY_V0_WRITE_CONSISTENCY_MODE_VALUES } from '@canopy/graph-access';
import { Console, Effect } from 'effect';
import type { CliError } from 'effect/cli';
import { STATIC_NODE_SUBCOMMANDS } from './commands/node';
import type { ResolvedCliConfig } from './context';
import {
  buildProvenance,
  buildWritePrecondition,
  commitWithHooks,
  createCliClient,
  DEFAULT_CLI_URL,
  emitOutput,
  parsePropertyEntry,
  requireGraphId,
  unwrapAccessResponse,
  userError,
} from './context';
import type { CanopyCliPlugin } from './plugin-hooks';

interface ScannedArguments {
  readonly url: string | undefined;
  readonly graph: string | undefined;
  readonly principal: string | undefined;
  readonly actor: string | undefined;
  readonly deviceId: string | undefined;
  readonly json: boolean;
  readonly positional: readonly string[];
  readonly remainingTokens: readonly string[];
}

interface DynamicMatch {
  readonly config: ResolvedCliConfig;
  readonly shapeName: string;
  readonly restArgs: readonly string[];
}

const VALUE_GLOBAL_FLAGS = new Set(['--url', '--graph', '--principal', '--actor', '--device-id']);

const scanGlobalFlags = (argv: readonly string[]): ScannedArguments => {
  const step = (index: number, accumulator: ScannedArguments): ScannedArguments => {
    const token = argv[index];
    if (token === undefined) return accumulator;

    if (token === '--json') {
      return step(index + 1, { ...accumulator, json: true });
    }
    if (token === '--no-json') {
      return step(index + 1, { ...accumulator, json: false });
    }

    const eqIndex = token.indexOf('=');
    if (eqIndex > 0) {
      const flagName = token.slice(0, eqIndex);
      const flagValue = token.slice(eqIndex + 1);
      if (VALUE_GLOBAL_FLAGS.has(flagName)) {
        return step(index + 1, applyGlobalFlag(accumulator, flagName, flagValue));
      }
    }

    if (VALUE_GLOBAL_FLAGS.has(token)) {
      const nextValue = argv[index + 1];
      if (nextValue !== undefined) {
        return step(index + 2, applyGlobalFlag(accumulator, token, nextValue));
      }
    }

    return step(index + 1, {
      ...accumulator,
      positional: token.startsWith('-')
        ? accumulator.positional
        : [...accumulator.positional, token],
      remainingTokens: [...accumulator.remainingTokens, token],
    });
  };

  return step(0, {
    url: undefined,
    graph: undefined,
    principal: undefined,
    actor: undefined,
    deviceId: undefined,
    json: false,
    positional: [],
    remainingTokens: [],
  });
};

const applyGlobalFlag = (
  accumulator: ScannedArguments,
  flagName: string,
  value: string,
): ScannedArguments => {
  switch (flagName) {
    case '--url': {
      return { ...accumulator, url: value };
    }
    case '--graph': {
      return { ...accumulator, graph: value };
    }
    case '--principal': {
      return { ...accumulator, principal: value };
    }
    case '--actor': {
      return { ...accumulator, actor: value };
    }
    case '--device-id': {
      return { ...accumulator, deviceId: value };
    }
    default: {
      return accumulator;
    }
  }
};

export const matchDynamicShapeCreate = (argv: readonly string[]): DynamicMatch | undefined => {
  const scanned = scanGlobalFlags(argv);
  const [command, shapeName, action] = scanned.positional;
  if (
    command !== 'node' ||
    shapeName === undefined ||
    action !== 'create' ||
    shapeName.startsWith('-') ||
    STATIC_NODE_SUBCOMMANDS.some((staticName) => staticName === shapeName)
  ) {
    return undefined;
  }

  const nodeIndex = scanned.remainingTokens.indexOf('node');
  const createIndex = scanned.remainingTokens.indexOf('create', nodeIndex + 2);
  const restArguments = createIndex === -1 ? [] : scanned.remainingTokens.slice(createIndex + 1);

  return {
    config: {
      url: scanned.url ?? process.env['CANOPY_URL'] ?? DEFAULT_CLI_URL,
      graph: scanned.graph ?? process.env['CANOPY_GRAPH'],
      principal: scanned.principal ?? process.env['CANOPY_PRINCIPAL'],
      actor: scanned.actor ?? process.env['CANOPY_ACTOR'],
      deviceId: scanned.deviceId ?? process.env['CANOPY_DEVICE_ID'] ?? 'device:cli',
      json: scanned.json,
    },
    shapeName,
    restArgs: restArguments,
  };
};

interface ResolvedPropertySpec {
  readonly key: string;
  readonly required: boolean;
  readonly valueKind: CanopyV0PropertyValueKind;
  readonly cardinality: CanopyV0PropertyCardinality;
}

const resolvePropertySpec = (
  binding: CanopyV0ShapePropertyBinding,
  propertyTypesById: ReadonlyMap<string, CanopyV0PropertyTypeRecord>,
): ResolvedPropertySpec => {
  const referenced =
    binding.propertyTypeId === undefined
      ? undefined
      : propertyTypesById.get(binding.propertyTypeId);
  return {
    key: binding.key,
    required: binding.required,
    valueKind: binding.inline?.valueKind ?? referenced?.valueKind ?? 'text',
    cardinality: binding.cardinality ?? referenced?.cardinality ?? 'one',
  };
};

const renderDynamicShapeHelp = (
  shape: CanopyV0ShapeRecord,
  specs: readonly ResolvedPropertySpec[],
): string => {
  const header = `USAGE\n\n$ canopy node ${shape.name} create [--id <text>] [--prop key=value ...]`;
  const propertyLines =
    specs.length === 0
      ? '  (no declared properties)'
      : specs
          .map(
            (spec) =>
              `  --${spec.key} <${spec.valueKind}>${spec.required ? ' (required)' : ''} [cardinality=${spec.cardinality}]`,
          )
          .join('\n');
  return `${header}\n\nSHAPE\n\n  ${shape.name} (${shape.shapeId})\n\nPROPERTIES\n\n${propertyLines}\n`;
};

const coerceScalarValue = (
  key: string,
  rawValue: string,
  valueKind: CanopyV0PropertyValueKind,
): Result<unknown, string> => {
  switch (valueKind) {
    case 'integer': {
      const number_ = Number(rawValue);
      return rawValue.trim().length > 0 && Number.isSafeInteger(number_)
        ? ok(number_)
        : err(`Property '${key}' must be an integer (received '${rawValue}').`);
    }
    case 'number': {
      const number_ = Number(rawValue);
      return rawValue.trim().length > 0 && Number.isFinite(number_)
        ? ok(number_)
        : err(`Property '${key}' must be a finite number (received '${rawValue}').`);
    }
    case 'boolean': {
      if (rawValue === 'true') return ok(true);
      if (rawValue === 'false') return ok(false);
      return err(`Property '${key}' must be 'true' or 'false' (received '${rawValue}').`);
    }
    case 'text':
    case 'instant':
    case 'plain-date':
    case 'url':
    case 'reference':
    case 'external-reference': {
      return ok(rawValue);
    }
  }
};

const coercePropertyEntry = (
  spec: ResolvedPropertySpec,
  rawValue: string,
): Result<CanopyV0PropertyEntry, string> => {
  if (spec.cardinality === 'many') {
    const parsedJson = fromThrowable(() => JSON.parse(rawValue) as unknown);
    const items =
      parsedJson.ok && Array.isArray(parsedJson.value)
        ? parsedJson.value.map(String)
        : rawValue
            .split(',')
            .map((part) => part.trim())
            .filter((part) => part.length > 0);
    const coerced = items.map((item) => coerceScalarValue(spec.key, item, spec.valueKind));
    const failed = coerced.find((item) => !item.ok);
    if (failed && !failed.ok) return failed;
    return ok({
      key: spec.key,
      valueJson: JSON.stringify(coerced.flatMap((item) => (item.ok ? [item.value] : []))),
    });
  }

  const scalar = coerceScalarValue(spec.key, rawValue, spec.valueKind);
  return scalar.ok ? ok({ key: spec.key, valueJson: JSON.stringify(scalar.value) }) : scalar;
};

interface ParsedDynamicArguments {
  readonly nodeId: string | undefined;
  readonly consistency: CanopyV0WriteConsistencyMode;
  readonly expectedGraphSeq: number | undefined;
  readonly rawPropEntries: readonly string[];
  readonly namedProps: ReadonlyMap<string, string>;
}

const parseDynamicArguments = (
  arguments_: readonly string[],
  specByKey: ReadonlyMap<string, ResolvedPropertySpec>,
): Result<ParsedDynamicArguments, string> => {
  const step = (
    index: number,
    accumulator: ParsedDynamicArguments,
  ): Result<ParsedDynamicArguments, string> => {
    const token = arguments_[index];
    if (token === undefined) return ok(accumulator);

    const eqIndex = token.indexOf('=');
    const flagName = eqIndex > 0 ? token.slice(0, eqIndex) : token;
    const inlineValue = eqIndex > 0 ? token.slice(eqIndex + 1) : undefined;
    const nextToken = inlineValue ?? arguments_[index + 1];
    const advance = index + (inlineValue === undefined ? 2 : 1);

    if (flagName === '--id') {
      return nextToken === undefined
        ? err('Missing value for --id')
        : step(advance, { ...accumulator, nodeId: nextToken });
    }
    if (flagName === '--consistency') {
      if (
        nextToken === undefined ||
        CANOPY_V0_WRITE_CONSISTENCY_MODE_VALUES.every((mode) => mode !== nextToken)
      ) {
        return err(`Invalid --consistency mode '${nextToken ?? ''}'`);
      }
      return step(advance, {
        ...accumulator,
        consistency: nextToken as CanopyV0WriteConsistencyMode,
      });
    }
    if (flagName === '--expected-graph-seq') {
      const seq = nextToken === undefined ? NaN : Number(nextToken);
      return Number.isSafeInteger(seq)
        ? step(advance, { ...accumulator, expectedGraphSeq: seq })
        : err('Invalid integer for --expected-graph-seq');
    }
    if (flagName === '--prop') {
      return nextToken === undefined
        ? err('Missing value for --prop')
        : step(advance, {
            ...accumulator,
            rawPropEntries: [...accumulator.rawPropEntries, nextToken],
          });
    }

    if (flagName.startsWith('--')) {
      const key = flagName.slice(2);
      if (specByKey.has(key)) {
        if (nextToken === undefined) return err(`Missing value for --${key}`);
        const updated = new Map([...accumulator.namedProps, [key, nextToken]]);
        return step(advance, { ...accumulator, namedProps: updated });
      }
    }

    return err(`Unknown option '${token}' for dynamic shape create`);
  };

  return step(0, {
    nodeId: undefined,
    consistency: 'unconditional',
    expectedGraphSeq: undefined,
    rawPropEntries: [],
    namedProps: new Map(),
  });
};

const resolveShape = (
  schema: CanopyV0GraphSchemaResponse,
  shapeName: string,
): Result<CanopyV0ShapeRecord, string> => {
  const found = schema.shapes.find(
    (shape) => shape.name === shapeName || shape.shapeId === shapeName,
  );
  return found === undefined
    ? err(`Shape '${shapeName}' not found in graph '${schema.graphId}'`)
    : ok(found);
};

const buildDynamicShapeProperties = (
  shape: CanopyV0ShapeRecord,
  specs: readonly ResolvedPropertySpec[],
  specByKey: ReadonlyMap<string, ResolvedPropertySpec>,
  parsedArguments: ParsedDynamicArguments,
): Result<readonly CanopyV0PropertyEntry[], string> => {
  const rawPropertyResults = parsedArguments.rawPropEntries.map((raw) => {
    const parsed = parsePropertyEntry(raw);
    if (!parsed.ok) return parsed;
    const spec = specByKey.get(parsed.value.key);
    if (spec === undefined) {
      return ok(parsed.value);
    }
    const rawText = raw.slice(raw.indexOf('=') + 1);
    return coercePropertyEntry(spec, rawText);
  });
  const failedProperty = rawPropertyResults.find((result) => !result.ok);
  if (failedProperty && !failedProperty.ok) return failedProperty;

  const propertyEntries = rawPropertyResults.flatMap((result) =>
    result.ok ? ([[result.value.key, result.value]] as const) : [],
  );

  const namedResults = [...parsedArguments.namedProps].map(([key, rawValue]) => {
    const spec = specByKey.get(key);
    return spec === undefined
      ? err(`Unknown property '${key}' for shape '${shape.name}'`)
      : coercePropertyEntry(spec, rawValue);
  });
  const failedNamed = namedResults.find((result) => !result.ok);
  if (failedNamed && !failedNamed.ok) return failedNamed;

  const namedEntries = namedResults.flatMap((result) =>
    result.ok ? ([[result.value.key, result.value]] as const) : [],
  );
  const finalPropertyMap = new Map<string, CanopyV0PropertyEntry>([
    ...propertyEntries,
    ...namedEntries,
  ]);
  const missingRequired = specs.find((spec) => spec.required && !finalPropertyMap.has(spec.key));
  return missingRequired === undefined
    ? ok([...finalPropertyMap.values()])
    : err(`Missing required property '${missingRequired.key}' for shape '${shape.name}'`);
};

export const runDynamicShapeCreate = (
  match: DynamicMatch,
  plugins: readonly CanopyCliPlugin[],
): Effect.Effect<void, CliError.UserError> =>
  Effect.gen(function* () {
    const client = createCliClient(match.config);
    const graphId = yield* requireGraphId(match.config);
    const schema = yield* unwrapAccessResponse(client.bundles.getSchema({ graphId }));
    const shapeResult = resolveShape(schema, match.shapeName);
    if (!shapeResult.ok) {
      return yield* Effect.fail(userError(shapeResult.error));
    }
    const shape = shapeResult.value;
    const propertyTypesById = new Map<string, CanopyV0PropertyTypeRecord>(
      schema.propertyTypes.map((propertyType) => [propertyType.propertyTypeId, propertyType]),
    );
    const specs = shape.properties.map((binding) =>
      resolvePropertySpec(binding, propertyTypesById),
    );
    const specByKey = new Map<string, ResolvedPropertySpec>(specs.map((spec) => [spec.key, spec]));

    if (match.restArgs.includes('--help') || match.restArgs.includes('-h')) {
      yield* Console.log(renderDynamicShapeHelp(shape, specs));
      return;
    }

    const parsedArgumentsResult = parseDynamicArguments(match.restArgs, specByKey);
    if (!parsedArgumentsResult.ok) {
      return yield* Effect.fail(userError(parsedArgumentsResult.error));
    }
    const parsedArguments = parsedArgumentsResult.value;

    const propertiesResult = buildDynamicShapeProperties(shape, specs, specByKey, parsedArguments);
    if (!propertiesResult.ok) {
      return yield* Effect.fail(userError(propertiesResult.error));
    }

    const precondition = buildWritePrecondition(
      parsedArguments.consistency,
      parsedArguments.nodeId,
      undefined,
      parsedArguments.expectedGraphSeq,
    );
    if (!precondition.ok) {
      return yield* Effect.fail(userError(precondition.error));
    }

    const response = yield* commitWithHooks(
      client,
      plugins,
      graphId,
      {
        graphId,
        provenance: buildProvenance(match.config),
        precondition: precondition.value,
        operations: [
          {
            kind: 'create-node',
            ...(parsedArguments.nodeId !== undefined && { entityId: parsedArguments.nodeId }),
            shapeId: shape.shapeId,
            properties: propertiesResult.value,
          },
        ],
      },
      `node ${shape.name} create`,
    );

    yield* emitOutput(
      match.config.json,
      response,
      `Created ${shape.name} node at seq=${response.commitSeq}`,
    );
  });

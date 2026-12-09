import { NodeRuntime, NodeServices } from '@effect/platform-node';
import { Cause, Effect, Exit, Runtime } from 'effect';
import { Command } from 'effect/cli';
import { cliOutputLayer, runWithCliOutput, withExecutableErrorReporting } from './cli-output';
import { makeBeadsCommand } from './commands/beads';
import { makeBundleCommand } from './commands/bundle';
import { makeEdgeCommand } from './commands/edge';
import { makeGraphCommand } from './commands/graph';
import { makeMcpCommand } from './commands/mcp';
import { makeNodeCommand } from './commands/node';
import { makeQueryCommand } from './commands/query';
import { makeSchemaCommand } from './commands/schema';
import { makeViewCommand } from './commands/view';
import { CLI_VERSION, rootBaseCommand } from './context';
import { matchDynamicShapeCreate, runDynamicShapeCreate } from './dynamic-shape-command';
import type { CanopyCliPlugin } from './plugin-hooks';

export type {
  CanopyCliCommitHookInput,
  CanopyCliPlugin,
  CanopyCliPluginContext,
  CanopyCliResponseHookInput,
} from './plugin-hooks';
export type { McpLineStream, McpServerDefaults } from './mcp';
export { createProcessStdioLineStream, runMcpServer } from './mcp';

const makeCoreSubcommands = (plugins: readonly CanopyCliPlugin[]) =>
  [
    makeGraphCommand(plugins),
    makeNodeCommand(plugins),
    makeEdgeCommand(plugins),
    makeQueryCommand(plugins),
    makeViewCommand(plugins),
    makeSchemaCommand(plugins),
    makeBundleCommand(plugins),
    makeBeadsCommand(plugins),
    makeMcpCommand(),
  ] as const;

export const createCliProgram = (plugins: readonly CanopyCliPlugin[] = []) => {
  const pluginCommands = plugins.flatMap((plugin) =>
    plugin.registerCommands ? plugin.registerCommands({ version: CLI_VERSION }) : [],
  );
  return rootBaseCommand.pipe(
    Command.withSubcommands([...makeCoreSubcommands(plugins), ...pluginCommands]),
  );
};

export const rootCommand = rootBaseCommand.pipe(Command.withSubcommands(makeCoreSubcommands([])));

export const run = Command.run(rootCommand, {
  version: CLI_VERSION,
  renderErrors: false,
});

const runProgramWithArgv = <Name extends string, Input, ContextInput, E, R>(
  argv: readonly string[],
  plugins: readonly CanopyCliPlugin[],
  program: Readonly<Command.Command<Name, Input, ContextInput, E, R>>,
) => {
  const dynamicMatch = matchDynamicShapeCreate(argv);
  const execution = dynamicMatch
    ? runDynamicShapeCreate(dynamicMatch, plugins)
    : Command.runWith(program, {
        version: CLI_VERSION,
        renderErrors: false,
      })(argv);

  return runWithCliOutput(
    execution,
    cliOutputLayer(program, 'canopy', 'Canopy CLI', CLI_VERSION),
    program,
  ).pipe(withExecutableErrorReporting);
};

export const runCli = (argv: readonly string[], plugins: readonly CanopyCliPlugin[] = []) =>
  runProgramWithArgv(argv, plugins, createCliProgram(plugins));

const teardown: Runtime.Teardown = (exit, onExit) => {
  if (Exit.isFailure(exit) && Cause.hasInterruptsOnly(exit.cause)) {
    onExit(0);
  } else {
    Runtime.defaultTeardown(exit, onExit);
  }
  return undefined;
};

if (process.argv[1]?.endsWith('index.ts') || process.argv[1]?.endsWith('index.js')) {
  runProgramWithArgv(process.argv.slice(2), [], rootCommand).pipe(
    Effect.provide(NodeServices.layer),
    NodeRuntime.runMain({ teardown, disableErrorReporting: true }),
  );
}

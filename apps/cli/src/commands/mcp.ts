import { Effect } from 'effect';
import { Command } from 'effect/cli';
import { createCliClient, resolveCliConfig, rootBaseCommand } from '../context';
import { createProcessStdioLineStream, runMcpServer } from '../mcp';

export const makeMcpCommand = () =>
  Command.make('mcp', {}, () =>
    Effect.gen(function* () {
      const globals = resolveCliConfig(yield* rootBaseCommand);
      const client = createCliClient(globals);
      yield* Effect.promise(() =>
        runMcpServer(client, createProcessStdioLineStream(), {
          graphId: globals.graph,
          principalId: globals.principal,
          actorId: globals.actor,
          deviceId: globals.deviceId,
        }),
      );
    }),
  ).pipe(Command.withDescription('Run MCP JSON-RPC 2.0 server over stdio'));

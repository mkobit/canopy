import type { CanopyV0CommitTransactionRequest, CanopyV0GraphId } from '@canopy/graph-access';
import type { CliError, Command } from 'effect/cli';

export type CanopyCliSubcommand = Command.Command<
  string,
  never,
  object,
  CliError.CliError,
  Command.Environment
>;

export interface CanopyCliCommitHookInput {
  readonly graphId: CanopyV0GraphId;
  readonly request: CanopyV0CommitTransactionRequest;
}

export interface CanopyCliResponseHookInput {
  readonly command: string;
  readonly response: unknown;
}

export interface CanopyCliPluginContext {
  readonly version: string;
}

export type CanopyCliPlugin = Readonly<{
  id: string;
}> &
  Readonly<{
    registerCommands?: (context: CanopyCliPluginContext) => readonly CanopyCliSubcommand[];
    beforeCommit?: (
      input: CanopyCliCommitHookInput,
    ) => Promise<CanopyV0CommitTransactionRequest> | CanopyV0CommitTransactionRequest;
    afterResponse?: (input: CanopyCliResponseHookInput) => Promise<void> | void;
  }>;

export const runBeforeCommitHooks = async (
  plugins: readonly CanopyCliPlugin[],
  input: CanopyCliCommitHookInput,
): Promise<CanopyV0CommitTransactionRequest> => {
  const step = async (
    index: number,
    currentRequest: CanopyV0CommitTransactionRequest,
  ): Promise<CanopyV0CommitTransactionRequest> => {
    const plugin = plugins[index];
    if (plugin === undefined) return currentRequest;
    const nextRequest = plugin.beforeCommit
      ? await plugin.beforeCommit({ graphId: input.graphId, request: currentRequest })
      : currentRequest;
    return step(index + 1, nextRequest);
  };
  return step(0, input.request);
};

export const runAfterResponseHooks = async (
  plugins: readonly CanopyCliPlugin[],
  input: CanopyCliResponseHookInput,
): Promise<undefined> => {
  const step = async (index: number): Promise<undefined> => {
    const plugin = plugins[index];
    if (plugin === undefined) return undefined;
    if (plugin.afterResponse) {
      await plugin.afterResponse(input);
    }
    return step(index + 1);
  };
  return step(0);
};

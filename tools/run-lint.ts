import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDirectory = path.resolve(__dirname, '..');

interface CheckCommand {
  readonly label: string;
  readonly command: readonly string[];
}

interface CheckResult {
  readonly check: CheckCommand;
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
  readonly durationMs: number;
}

const FAST_CHECKS: readonly CheckCommand[] = [
  { label: 'check:commands', command: ['bun', 'tools/check-commands.ts'] },
  { label: 'check:versions', command: ['bun', 'run', 'check:versions'] },
  { label: 'check:typespec-codegen', command: ['bun', 'run', 'check:typespec-codegen'] },
  { label: 'check:api-compatibility', command: ['bun', 'run', 'check:api-compatibility'] },
  { label: 'check:unused', command: ['bun', 'run', 'check:unused'] },
  {
    label: 'check:eslint-disable-ceiling',
    command: ['bun', 'run', 'check:eslint-disable-ceiling'],
  },
  { label: 'check:dependency-graph', command: ['bun', 'run', 'check:dependency-graph'] },
  { label: 'check:plugin-artifacts', command: ['bun', 'run', 'check:plugin-artifacts'] },
  { label: 'check:preview2-shim-leak', command: ['bun', 'run', 'check:preview2-shim-leak'] },
  { label: 'check:built-package-exports', command: ['bun', 'run', 'check:built-package-exports'] },
  { label: 'check:ci-tooling', command: ['bun', 'run', 'check:ci-tooling'] },
];

const runBufferedCommand = async (check: CheckCommand): Promise<CheckResult> => {
  const startedAt = performance.now();
  const proc = Bun.spawn([...check.command], {
    cwd: rootDirectory,
    stdout: 'pipe',
    stderr: 'pipe',
    env:
      process.stdout.isTTY && process.env.FORCE_COLOR === undefined
        ? { ...process.env, FORCE_COLOR: '1' }
        : process.env,
  });
  const [exitCode, stdout, stderr] = await Promise.all([
    proc.exited,
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
  ]);
  return {
    check,
    exitCode,
    stdout,
    stderr,
    durationMs: performance.now() - startedAt,
  };
};

const runStreamingCommand = async (command: readonly string[]): Promise<number> => {
  const proc = Bun.spawn([...command], {
    cwd: rootDirectory,
    stdout: 'inherit',
    stderr: 'inherit',
    env:
      process.stdout.isTTY && process.env.FORCE_COLOR === undefined
        ? { ...process.env, FORCE_COLOR: '1' }
        : process.env,
  });
  return proc.exited;
};

const main = async (): Promise<number> => {
  const startedAt = performance.now();
  const [fastResults, eslintExitCode] = await Promise.all([
    Promise.all(FAST_CHECKS.map(runBufferedCommand)),
    runStreamingCommand(['bun', 'tools/lint-workspaces.ts']),
  ]);

  const outputLines = fastResults.flatMap(({ check, exitCode, stdout, stderr, durationMs }) => {
    const status = exitCode === 0 ? 'ok' : 'FAILED';
    const header = `▶ ${check.label} (${status}, ${(durationMs / 1000).toFixed(2)}s)`;
    return [
      header,
      ...(stdout.trim().length > 0 ? [stdout.trimEnd()] : []),
      ...(stderr.trim().length > 0 ? [stderr.trimEnd()] : []),
    ];
  });

  const totalDurationMs = performance.now() - startedAt;
  process.stdout.write(
    `\n${outputLines.join('\n')}\n\nAll lint gates completed in ${(totalDurationMs / 1000).toFixed(1)}s.\n`,
  );

  const hasFastFailure = fastResults.some((result) => result.exitCode !== 0);
  return hasFastFailure || eslintExitCode !== 0 ? 1 : 0;
};

if (import.meta.main) {
  const exitCode = await main();
  if (exitCode !== 0) {
    process.exit(exitCode);
  }
}

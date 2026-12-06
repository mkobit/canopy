import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  findWorkspaceDirectories,
  resolveConcurrency,
  runWithConcurrency,
} from './lint-workspaces';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDirectory = path.resolve(__dirname, '..');

interface TypecheckTarget {
  readonly label: string;
  readonly directory: string;
}

interface TypecheckResult {
  readonly target: TypecheckTarget;
  readonly exitCode: number;
  readonly durationMs: number;
}

const hasTypecheckScript = (relativeDirectory: string): boolean => {
  const packageJsonPath = path.join(rootDirectory, relativeDirectory, 'package.json');
  if (!fs.existsSync(packageJsonPath)) {
    return false;
  }
  const parsed: unknown = JSON.parse(fs.readFileSync(packageJsonPath, 'utf8'));
  if (typeof parsed !== 'object' || parsed === null || !('scripts' in parsed)) {
    return false;
  }
  const scripts = parsed.scripts;
  return (
    typeof scripts === 'object' &&
    scripts !== null &&
    'typecheck' in scripts &&
    typeof scripts.typecheck === 'string'
  );
};

const buildTargets = (): readonly TypecheckTarget[] =>
  [...findWorkspaceDirectories('packages'), ...findWorkspaceDirectories('apps')]
    .filter(hasTypecheckScript)
    .map((relativeDirectory) => ({
      label: relativeDirectory,
      directory: path.join(rootDirectory, relativeDirectory),
    }));

const runTarget = async (target: TypecheckTarget): Promise<TypecheckResult> => {
  const startedAt = performance.now();
  const proc = Bun.spawn(['bun', 'run', 'typecheck'], {
    cwd: target.directory,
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
  const durationMs = performance.now() - startedAt;

  if (exitCode !== 0 || stdout.trim().length > 0 || stderr.trim().length > 0) {
    process.stdout.write(`\n▶ typecheck ${target.label}\n`);
    if (stdout.length > 0) {
      process.stdout.write(stdout.endsWith('\n') ? stdout : `${stdout}\n`);
    }
    if (stderr.length > 0) {
      process.stderr.write(stderr.endsWith('\n') ? stderr : `${stderr}\n`);
    }
  }
  return { target, exitCode, durationMs };
};

const main = async (): Promise<number> => {
  const startedAt = performance.now();
  const targets = buildTargets();
  const concurrency = resolveConcurrency(
    process.env.CANOPY_TYPECHECK_CONCURRENCY,
    targets.length,
    os.availableParallelism(),
  );
  const results = await runWithConcurrency(targets, concurrency, runTarget);
  const totalDurationMs = performance.now() - startedAt;

  const summaryLines = results.map(({ target, exitCode, durationMs }) => {
    const status = exitCode === 0 ? 'ok' : 'FAILED';
    return `  ${status.padEnd(6)} ${target.label} (${(durationMs / 1000).toFixed(1)}s)`;
  });
  process.stdout.write(
    `\nTypecheck summary (concurrency=${concurrency}, total=${(totalDurationMs / 1000).toFixed(1)}s):\n${summaryLines.join('\n')}\n`,
  );

  const failed = results.filter((result) => result.exitCode !== 0);
  return failed.length > 0 ? 1 : 0;
};

if (import.meta.main) {
  const exitCode = await main();
  if (exitCode !== 0) {
    process.exit(exitCode);
  }
}

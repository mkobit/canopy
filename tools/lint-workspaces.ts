import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDirectory = path.resolve(__dirname, '..');
const eslintBinary = path.join(rootDirectory, 'node_modules', '.bin', 'eslint');
const eslintCacheDirectory = path.join(rootDirectory, 'node_modules', '.cache', 'eslint');
const DEFAULT_MAX_CONCURRENCY = 4;

// typescript-eslint's `projectService` builds one type-aware TypeScript program per
// package tsconfig.json it discovers (each workspace's tsconfig.json aliases
// `@canopy/*` imports to sibling packages' `src/index.ts`, so each program pulls in
// the full transitive source of its dependencies, not just their public types).
// A single `eslint .` invocation holds every workspace's program in one process at
// once, which peaks around 3GB RSS on this monorepo -- comfortably past V8's
// default old-space heap on GitHub's macos-14 runners (see canopy-9ec). Splitting
// into one `eslint` process per workspace bounds peak RSS to the single largest
// workspace's program (~1.1GB for apps/web, measured 2026-08) instead of the sum of
// all of them, at the cost of re-parsing shared upstream package sources once per
// workspace instead of once overall.
//
// If this OOMs again in the future, the growth is most likely a single workspace's
// dependency graph (not the monorepo total) -- check which group in the summary
// below is the slow/heavy one before reaching for a NODE_OPTIONS bump.

interface LintGroup {
  readonly label: string;
  readonly targets: readonly string[];
}

export const findWorkspaceDirectories = (parentDirectoryName: string): readonly string[] => {
  const parentDirectory = path.join(rootDirectory, parentDirectoryName);
  return fs.existsSync(parentDirectory)
    ? fs
        .readdirSync(parentDirectory, { withFileTypes: true })
        .filter((entry) => entry.isDirectory())
        .map((entry) => path.join(parentDirectoryName, entry.name))
        .filter((relativePath) =>
          fs.existsSync(path.join(rootDirectory, relativePath, 'package.json')),
        )
        .toSorted((a, b) => a.localeCompare(b))
    : [];
};

const buildGroups = (): readonly LintGroup[] => {
  const workspaceGroups: readonly LintGroup[] = [
    ...findWorkspaceDirectories('packages'),
    ...findWorkspaceDirectories('apps'),
  ].map((target) => ({ label: target, targets: [target] }));

  return [
    ...workspaceGroups,
    {
      label: 'tools + scripts + eslint.config.mjs',
      targets: ['tools', 'scripts', 'eslint.config.mjs'],
    },
  ];
};

interface GroupResult {
  readonly group: LintGroup;
  readonly exitCode: number;
  readonly durationMs: number;
}

// Resolves the worker concurrency bounded to [1, max(1, groupCount)].
export const resolveConcurrency = (
  rawValue: string | undefined,
  groupCount: number,
  availableParallelism: number,
): number => {
  const upperBound = Math.max(1, groupCount);
  const parsed = rawValue === undefined ? NaN : Number(rawValue.trim());
  return Number.isSafeInteger(parsed) && parsed > 0
    ? Math.min(parsed, upperBound)
    : Math.min(DEFAULT_MAX_CONCURRENCY, Math.max(1, availableParallelism), upperBound);
};

// Runs an async worker over items with bounded concurrency, preserving input order.
export const runWithConcurrency = async <T, R>(
  items: readonly T[],
  concurrency: number,
  worker: (item: T) => Promise<R>,
): Promise<readonly R[]> => {
  const workerCount = Math.min(Math.max(1, concurrency), items.length);
  if (workerCount === 0) {
    return [];
  }
  const iterator = items.entries();
  const runWorker = async (
    accumulated: readonly (readonly [number, R])[],
  ): Promise<readonly (readonly [number, R])[]> => {
    const next = iterator.next();
    if (next.done) {
      return accumulated;
    }
    const [index, item] = next.value;
    const result = await worker(item);
    return runWorker([...accumulated, [index, result]]);
  };
  const workerResults = await Promise.all(Array.from({ length: workerCount }, () => runWorker([])));
  return workerResults
    .flat()
    .toSorted(([a], [b]) => a - b)
    .map(([, result]) => result);
};

const getCacheLocation = (label: string): string =>
  path.join(eslintCacheDirectory, `${label.replaceAll(/[^a-zA-Z0-9._-]+/g, '_')}.eslintcache`);

const runGroup = async (group: LintGroup): Promise<GroupResult> => {
  const startedAt = performance.now();
  const proc = Bun.spawn(
    [eslintBinary, ...group.targets, '--cache', '--cache-location', getCacheLocation(group.label)],
    {
      cwd: rootDirectory,
      stdout: 'pipe',
      stderr: 'pipe',
      env:
        process.stdout.isTTY && process.env.FORCE_COLOR === undefined
          ? { ...process.env, FORCE_COLOR: '1' }
          : process.env,
    },
  );
  const [exitCode, stdout, stderr] = await Promise.all([
    proc.exited,
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
  ]);
  const durationMs = performance.now() - startedAt;

  process.stdout.write(`\n▶ eslint ${group.targets.join(' ')}\n`);
  if (stdout.length > 0) {
    process.stdout.write(stdout.endsWith('\n') ? stdout : `${stdout}\n`);
  }
  if (stderr.length > 0) {
    process.stderr.write(stderr.endsWith('\n') ? stderr : `${stderr}\n`);
  }
  return { group, exitCode, durationMs };
};

const main = async (): Promise<number> => {
  const startedAt = performance.now();
  fs.mkdirSync(eslintCacheDirectory, { recursive: true });
  const groups = buildGroups();
  const concurrency = resolveConcurrency(
    process.env.CANOPY_LINT_CONCURRENCY,
    groups.length,
    os.availableParallelism(),
  );
  const results = await runWithConcurrency(groups, concurrency, runGroup);
  const totalDurationMs = performance.now() - startedAt;

  const summaryLines = results.map(({ group, exitCode, durationMs }) => {
    const status = exitCode === 0 ? 'ok' : 'FAILED';
    return `  ${status.padEnd(6)} ${group.label} (${(durationMs / 1000).toFixed(1)}s)`;
  });
  process.stdout.write(
    `\nLint summary (concurrency=${concurrency}, total=${(totalDurationMs / 1000).toFixed(1)}s):\n${summaryLines.join('\n')}\n`,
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

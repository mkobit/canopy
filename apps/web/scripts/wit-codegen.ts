import { spawn, build } from 'bun';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { dirname, relative, resolve } from 'node:path';

import { type ConfigSchema, type PluginConfig } from './plugin-config.js';

interface CodegenCache {
  readonly version: 1;
  readonly hash: string;
}

export interface WitCodegenOptions {
  readonly cwd?: string;
  readonly witPath?: string;
  readonly force?: boolean;
  readonly runCommandFn?: (cmd: readonly string[]) => Promise<void>;
  readonly bundleFn?: (
    plugin: PluginConfig,
    entrypointPath: string,
    outDir: string,
  ) => Promise<void>;
}

const CACHE_VERSION = 1;
const CACHE_RELATIVE_PATH = 'src/plugin/types/.wit-codegen-cache.json';

export function isForceBypassRequested(
  argv: readonly string[] = process.argv,
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  const forceEnv = env.CANOPY_FORCE_WIT_CODEGEN;
  return argv.includes('--force') || forceEnv === '1' || forceEnv === 'true';
}

function normalizePath(pathValue: string): string {
  return pathValue.replaceAll('\\', '/');
}

function collectFilesRecursively(dirPath: string): readonly string[] {
  if (!existsSync(dirPath)) {
    return [];
  }
  const entries = readdirSync(dirPath, { withFileTypes: true });
  const files: string[] = [];
  for (const entry of entries) {
    const fullPath = resolve(dirPath, entry.name);
    if (entry.isDirectory()) {
      files.push(...collectFilesRecursively(fullPath));
    } else if (entry.isFile()) {
      files.push(fullPath);
    }
  }
  return files;
}

export function getBundledJsName(entrypoint: string): string {
  const entrypointBasename = entrypoint.split('/').pop() ?? 'guest.ts';
  return entrypointBasename.replace(/\.ts$/, '.js');
}

export function getWorldSlug(world: string): string {
  return world.split('/').pop() ?? world;
}

function buildExcludedOutputPaths(cwd: string, config: ConfigSchema): ReadonlySet<string> {
  const excluded = new Set<string>();
  for (const plugin of config.plugins) {
    const outDir = resolve(cwd, plugin.outDir);
    const bundledJsName = getBundledJsName(plugin.entrypoint);
    excluded.add(normalizePath(resolve(outDir, bundledJsName)));
    excluded.add(normalizePath(resolve(outDir, 'plugin.wasm')));
    excluded.add(normalizePath(resolve(outDir, 'plugin-node.json')));
  }
  return excluded;
}

function buildExcludedOutputPrefixes(cwd: string, config: ConfigSchema): readonly string[] {
  const prefixes = [normalizePath(resolve(cwd, 'src/plugin/types')) + '/'];
  for (const plugin of config.plugins) {
    const outDir = resolve(cwd, plugin.outDir);
    prefixes.push(normalizePath(resolve(outDir, 'transpiled')) + '/');
  }
  return prefixes;
}

export function collectWitCodegenInputFiles(
  cwd: string,
  witPath: string,
  config: ConfigSchema,
): readonly string[] {
  const excludedFiles = buildExcludedOutputPaths(cwd, config);
  const excludedPrefixes = buildExcludedOutputPrefixes(cwd, config);

  const pluginDir = resolve(cwd, 'src/plugin');
  const pluginFiles = collectFilesRecursively(pluginDir).filter((absPath) => {
    const normalized = normalizePath(absPath);
    if (excludedFiles.has(normalized)) {
      return false;
    }
    return !excludedPrefixes.some((prefix) => normalized.startsWith(prefix));
  });

  const staticInputs = [
    witPath,
    resolve(cwd, 'package.json'),
    resolve(cwd, 'plugins.config.json'),
    resolve(cwd, 'scripts/plugin-config.ts'),
    resolve(cwd, 'scripts/wit-codegen.ts'),
    ...config.plugins.map((plugin) => resolve(cwd, plugin.entrypoint)),
  ].filter((absPath) => existsSync(absPath));

  const allInputs = [...new Set([...staticInputs, ...pluginFiles])];
  allInputs.sort((a, b) =>
    normalizePath(relative(cwd, a)).localeCompare(normalizePath(relative(cwd, b))),
  );
  return allInputs;
}

function readPackageVersion(packageJsonPath: string): string | undefined {
  if (!existsSync(packageJsonPath)) {
    return undefined;
  }
  try {
    const parsed: unknown = JSON.parse(readFileSync(packageJsonPath, 'utf8'));
    if (
      typeof parsed === 'object' &&
      parsed !== null &&
      'version' in parsed &&
      typeof parsed.version === 'string'
    ) {
      return parsed.version;
    }
    return undefined;
  } catch {
    return undefined;
  }
}

export function getToolVersionTokens(cwd: string): readonly string[] {
  const tokens = [`bun:${Bun.version}`];
  const jcoCandidates = [
    resolve(cwd, 'node_modules/@bytecodealliance/jco/package.json'),
    resolve(cwd, '../../node_modules/@bytecodealliance/jco/package.json'),
  ];
  for (const candidate of jcoCandidates) {
    const version = readPackageVersion(candidate);
    if (version !== undefined) {
      tokens.push(`jco:${version}`);
      break;
    }
  }
  return tokens;
}

export function computeFilesHash(
  cwd: string,
  filePaths: readonly string[],
  extraTokens: readonly string[] = [],
): string {
  const hash = createHash('sha256');
  const sorted = [...filePaths].sort((a, b) =>
    normalizePath(relative(cwd, a)).localeCompare(normalizePath(relative(cwd, b))),
  );
  for (const absPath of sorted) {
    const relPath = normalizePath(relative(cwd, absPath));
    hash.update(relPath);
    hash.update('\0');
    hash.update(readFileSync(absPath));
    hash.update('\0');
  }
  for (const token of extraTokens) {
    hash.update(token);
    hash.update('\0');
  }
  return hash.digest('hex');
}

export function hasAllWitCodegenOutputs(cwd: string, config: ConfigSchema): boolean {
  for (const plugin of config.plugins) {
    const worldSlug = getWorldSlug(plugin.world);
    const typesDir = resolve(cwd, 'src/plugin/types', worldSlug);
    if (
      !existsSync(typesDir) ||
      !statSync(typesDir).isDirectory() ||
      readdirSync(typesDir).length === 0
    ) {
      return false;
    }

    const outDir = resolve(cwd, plugin.outDir);
    const bundledJsPath = resolve(outDir, getBundledJsName(plugin.entrypoint));
    const wasmPath = resolve(outDir, 'plugin.wasm');
    const transpiledEntryPath = resolve(outDir, 'transpiled/plugin.js');

    if (!existsSync(bundledJsPath) || !existsSync(wasmPath) || !existsSync(transpiledEntryPath)) {
      return false;
    }
  }
  return true;
}

export function readCachedHash(cachePath: string, expectedVersion: number = CACHE_VERSION): string | undefined {
  if (!existsSync(cachePath)) {
    return undefined;
  }
  try {
    const raw = readFileSync(cachePath, 'utf8');
    const parsed: unknown = JSON.parse(raw);
    if (
      typeof parsed === 'object' &&
      parsed !== null &&
      'version' in parsed &&
      'hash' in parsed &&
      parsed.version === expectedVersion &&
      typeof parsed.hash === 'string'
    ) {
      return parsed.hash;
    }
    return undefined;
  } catch {
    return undefined;
  }
}

export function writeCachedHash(cachePath: string, hash: string): void {
  mkdirSync(dirname(cachePath), { recursive: true });
  const payload: CodegenCache = {
    version: CACHE_VERSION,
    hash,
  };
  writeFileSync(cachePath, JSON.stringify(payload, null, 2) + '\n', 'utf8');
}

async function runCommand(cmd: readonly string[]): Promise<void> {
  console.log(`Running: ${cmd.join(' ')}`);
  const proc = spawn(cmd, {
    stdout: 'inherit',
    stderr: 'inherit',
  });
  const exitCode = await proc.exited;
  if (exitCode !== 0) {
    throw new Error(`Command failed with exit code ${exitCode}: ${cmd.join(' ')}`);
  }
}

async function defaultBundlePlugin(
  plugin: PluginConfig,
  entrypointPath: string,
  outDir: string,
): Promise<void> {
  const bundledJsPath = resolve(outDir, getBundledJsName(plugin.entrypoint));
  console.log(`Bundling guest TypeScript plugin ${plugin.name} into ${bundledJsPath}...`);
  const buildResult = await build({
    entrypoints: [entrypointPath],
    outdir: outDir,
    target: 'browser',
    format: 'esm',
    external: [
      'canopy:graph/draft-session',
      'canopy:graph/plugin-manifest',
      'canopy:graph/plugin-lifecycle',
      'canopy:graph/wizard-execution',
      'canopy:graph/plugin',
    ],
  });

  if (!buildResult.success) {
    console.error(buildResult.logs);
    throw new Error(`Failed to bundle guest TypeScript plugin: ${plugin.name}`);
  }
}

export async function runWitCodegen(options: WitCodegenOptions = {}): Promise<boolean> {
  const cwd = options.cwd ?? process.cwd();
  const configPath = resolve(cwd, 'plugins.config.json');
  console.log(`Reading plugins config from: ${configPath}`);
  const configContent = readFileSync(configPath, 'utf8');
  const config = JSON.parse(configContent) as ConfigSchema;

  const unifiedWitPath =
    options.witPath ?? resolve(cwd, '../../packages/plugin-host/schema-baselines/plugin.wit');
  const cachePath = resolve(cwd, CACHE_RELATIVE_PATH);

  const force = options.force ?? isForceBypassRequested();
  const inputFiles = collectWitCodegenInputFiles(cwd, unifiedWitPath, config);
  const currentHash = computeFilesHash(cwd, inputFiles, getToolVersionTokens(cwd));
  const cachedHash = readCachedHash(cachePath, CACHE_VERSION);

  if (!force && cachedHash === currentHash && hasAllWitCodegenOutputs(cwd, config)) {
    console.log(`WIT codegen cache hit (${currentHash.slice(0, 12)}); skipping jco codegen.`);
    return false;
  }
  if (force) {
    console.log('WIT codegen forced; bypassing cache.');
  }

  const execCommand = options.runCommandFn ?? runCommand;
  const bundlePlugin = options.bundleFn ?? defaultBundlePlugin;

  await Promise.all(
    config.plugins.map(async (plugin) => {
      console.log(`\n--- Compiling Plugin: ${plugin.name} ---`);

      const worldSlug = getWorldSlug(plugin.world);
      const entrypointPath = resolve(cwd, plugin.entrypoint);
      const outDir = resolve(cwd, plugin.outDir);

      const bundledJsName = getBundledJsName(plugin.entrypoint);
      const bundledJsPath = resolve(outDir, bundledJsName);
      const wasmPath = resolve(outDir, 'plugin.wasm');
      const transpiledDir = resolve(outDir, 'transpiled');

      // 1 & 2. Generate world types and bundle guest TS in parallel
      await Promise.all([
        execCommand([
          'bunx',
          'jco',
          'types',
          unifiedWitPath,
          '-n',
          plugin.world,
          '-o',
          resolve(cwd, `src/plugin/types/${worldSlug}`),
        ]),
        bundlePlugin(plugin, entrypointPath, outDir),
      ]);

      // 3. Compile the bundled JS into a WASM Component
      await execCommand([
        'bunx',
        'jco',
        'componentize',
        bundledJsPath,
        '--wit',
        unifiedWitPath,
        '-n',
        plugin.world,
        '-o',
        wasmPath,
      ]);

      // 4. Transpile the WASM Component using custom instantiation
      await execCommand([
        'bunx',
        'jco',
        'transpile',
        wasmPath,
        '--instantiation',
        '-o',
        transpiledDir,
      ]);

      console.log(`Successfully completed compilation for ${plugin.name}.`);
    }),
  );

  writeCachedHash(cachePath, currentHash);
  console.log('\nWIT codegen and all plugin transpilation completed successfully.');
  return true;
}

if (import.meta.main) {
  runWitCodegen().catch((error: unknown) => {
    console.error('Error running WIT codegen build pipeline:', error);
    process.exit(1);
  });
}

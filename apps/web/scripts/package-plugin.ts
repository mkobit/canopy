import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { brotliCompressSync } from 'node:zlib';

import { type ConfigSchema } from './plugin-config.js';
import { computeFilesHash } from './wit-codegen.js';

interface PluginManifest {
  readonly name: string;
  readonly version: string;
  readonly description?: string;
  readonly capabilities: readonly string[];
  readonly menuItems: readonly unknown[];
  readonly commands: readonly unknown[];
}

interface GraphNode {
  readonly id: string;
  readonly shape: string;
  readonly properties: {
    readonly wasm_binary: string;
    readonly manifest: string;
    readonly version: string;
  };
  readonly metadata: {
    readonly created: string;
    readonly modified: string;
    readonly modifiedBy: string;
  };
}

interface PackageCache {
  readonly version: 1;
  readonly hash: string;
}

export interface PackagePluginOptions {
  readonly cwd?: string;
}

const CACHE_VERSION = 1;
const CACHE_RELATIVE_PATH = 'src/plugin/types/.package-plugin-cache.json';

// Extract manifest from guest.ts using regex and Function evaluation
function extractManifest(filePath: string): PluginManifest {
  const content = readFileSync(filePath, 'utf8');
  // Look for getManifest() { return { ... } } or similar
  const match = content.match(/getManifest\(\)\s*\{\s*return\s*([\s\S]*?);\s*\n\s*\}/);
  if (!match) {
    throw new Error(`Failed to find getManifest return block in ${filePath}`);
  }
  const manifestObjStr = match[1];
  // evaluate it safely to get the JS object
  // eslint-disable-next-line @typescript-eslint/no-implied-eval, no-new-func
  const manifest = new Function(`return ${manifestObjStr}`)() as PluginManifest;
  return manifest;
}

function collectPackageInputFiles(cwd: string, config: ConfigSchema): readonly string[] {
  const inputs: string[] = [
    resolve(cwd, 'plugins.config.json'),
    resolve(cwd, 'scripts/plugin-config.ts'),
    resolve(cwd, 'scripts/package-plugin.ts'),
  ];

  for (const plugin of config.plugins) {
    inputs.push(resolve(cwd, plugin.outDir, 'plugin.wasm'));
    inputs.push(resolve(cwd, plugin.entrypoint));
  }

  return inputs.filter((absPath) => existsSync(absPath));
}

function hasAllPackageOutputs(cwd: string, config: ConfigSchema): boolean {
  for (const plugin of config.plugins) {
    const outputPath = resolve(cwd, plugin.outDir, 'plugin-node.json');
    if (!existsSync(outputPath)) {
      return false;
    }
  }
  return true;
}

function readCachedHash(cachePath: string): string | undefined {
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
      parsed.version === CACHE_VERSION &&
      typeof parsed.hash === 'string'
    ) {
      return parsed.hash;
    }
    return undefined;
  } catch {
    return undefined;
  }
}

function writeCachedHash(cachePath: string, hash: string): void {
  mkdirSync(dirname(cachePath), { recursive: true });
  const payload: PackageCache = {
    version: CACHE_VERSION,
    hash,
  };
  writeFileSync(cachePath, JSON.stringify(payload, null, 2) + '\n', 'utf8');
}

export function runPackagePlugin(options: PackagePluginOptions = {}): boolean {
  const cwd = options.cwd ?? process.cwd();
  const configPath = resolve(cwd, 'plugins.config.json');
  console.log(`Reading plugins config for packaging from: ${configPath}`);
  const configContent = readFileSync(configPath, 'utf8');
  const config = JSON.parse(configContent) as ConfigSchema;

  const cachePath = resolve(cwd, CACHE_RELATIVE_PATH);
  const inputFiles = collectPackageInputFiles(cwd, config);
  const currentHash = computeFilesHash(cwd, inputFiles);
  const cachedHash = readCachedHash(cachePath);

  if (cachedHash === currentHash && hasAllPackageOutputs(cwd, config)) {
    console.log(`Plugin packaging cache hit (${currentHash.slice(0, 12)}); skipping packaging.`);
    return false;
  }

  for (const plugin of config.plugins) {
    console.log(`\n--- Packaging Plugin: ${plugin.name} ---`);
    const outDir = resolve(cwd, plugin.outDir);
    const wasmPath = resolve(outDir, 'plugin.wasm');
    const guestPath = resolve(cwd, plugin.entrypoint);
    const outputPath = resolve(outDir, 'plugin-node.json');

    console.log(`Reading WASM binary from: ${wasmPath}`);
    const wasmBinary = readFileSync(wasmPath);

    console.log('Compressing WASM binary using Brotli...');
    const compressed = brotliCompressSync(wasmBinary);
    const wasmBase64 = compressed.toString('base64');
    console.log(
      `Original size: ${wasmBinary.length} bytes, Brotli compressed: ${compressed.length} bytes`,
    );

    console.log(`Extracting manifest from: ${guestPath}`);
    const manifest = extractManifest(guestPath);
    const manifestJson = JSON.stringify(manifest);

    // Slugify the manifest name to create a stable node ID
    const nameSlug = manifest.name.toLowerCase().replace(/[^a-z0-9]+/g, '-');
    const nodeId = `system:node:plugin-${nameSlug}`;

    const timestamp = new Date().toISOString();

    const node: GraphNode = {
      id: nodeId,
      shape: 'system:nodetype:plugin',
      properties: {
        wasm_binary: wasmBase64,
        manifest: manifestJson,
        version: manifest.version,
      },
      metadata: {
        created: timestamp,
        modified: timestamp,
        modifiedBy: '00000000-0000-0000-0000-000000000000',
      },
    };

    console.log(`Writing graph-ready plugin node JSON to: ${outputPath}`);
    writeFileSync(outputPath, JSON.stringify(node, null, 2), 'utf8');
    console.log(`Plugin ${plugin.name} packaging completed successfully.`);
  }

  writeCachedHash(cachePath, currentHash);
  return true;
}

if (import.meta.main) {
  try {
    runPackagePlugin();
  } catch (error) {
    console.error('Error packaging plugin:', error);
    process.exit(1);
  }
}

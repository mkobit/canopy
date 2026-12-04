import { existsSync, readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { z } from 'zod';

const pluginConfigSchema = z.object({
  plugins: z
    .array(
      z.object({
        name: z.string(),
        outDir: z.string(),
      }),
    )
    .min(1),
});

const metadataSchema = z.object({
  target: z.enum(['main', 'worker']),
  chunks: z.array(
    z.object({
      fileName: z.string(),
      modules: z.array(z.string()),
    }),
  ),
});

const TRANSPILER_FORBIDDEN_FRAGMENTS = [
  'preview2-shim@0.17.9',
  '0.17.9',
  '@bytecodealliance/preview2-shim',
  'preview2-shim',
] as const;

const SHIPPED_JS_FORBIDDEN_FRAGMENTS = ['preview2-shim@0.17.9', '0.17.9'] as const;

const METADATA_FORBIDDEN_FRAGMENTS = [
  'preview2-shim@0.17.9',
  '0.17.9',
  'jco-transpile',
  '@bytecodealliance/jco/',
] as const;

const TEXT_EXTENSIONS = new Set(['.js', '.mjs', '.cjs', '.ts', '.d.ts', '.json']);

export type Preview2ShimLeakCheckResult = Readonly<{
  ok: boolean;
  errors: readonly string[];
}>;

const isTextArtifact = (fileName: string): boolean =>
  [...TEXT_EXTENSIONS].some((extension) => fileName.endsWith(extension));

const collectFilesRecursively = (directory: string): readonly string[] => {
  if (!existsSync(directory)) {
    return [];
  }
  const entries = readdirSync(directory, { withFileTypes: true });
  const files = entries
    .filter((entry) => entry.isFile())
    .map((entry) => path.join(directory, entry.name));
  const nested = entries
    .filter((entry) => entry.isDirectory())
    .flatMap((entry) => collectFilesRecursively(path.join(directory, entry.name)));
  return [...files, ...nested];
};

const findForbiddenFragments = (content: string, fragments: readonly string[]): readonly string[] =>
  fragments.filter((fragment) => content.includes(fragment));

const checkTranspiledPlugins = (webDirectory: string): readonly string[] => {
  const configPath = path.join(webDirectory, 'plugins.config.json');
  if (!existsSync(configPath)) {
    return [`Missing plugins config: ${configPath}`];
  }
  const parsedConfig = pluginConfigSchema.safeParse(
    JSON.parse(readFileSync(configPath, 'utf8')) as unknown,
  );
  if (!parsedConfig.success) {
    return [`Invalid plugins config: ${configPath}`];
  }

  return parsedConfig.data.plugins.flatMap((plugin): readonly string[] => {
    const transpiledDirectory = path.join(webDirectory, plugin.outDir, 'transpiled');
    const entryPath = path.join(transpiledDirectory, 'plugin.js');
    if (!existsSync(entryPath)) {
      return [`Missing transpiled guest plugin entry for ${plugin.name}: ${entryPath}`];
    }

    const textFiles = collectFilesRecursively(transpiledDirectory).filter(isTextArtifact);
    return textFiles.flatMap((filePath) => {
      const content = readFileSync(filePath, 'utf8');
      return findForbiddenFragments(content, TRANSPILER_FORBIDDEN_FRAGMENTS).map(
        (fragment) =>
          `Transpiled guest plugin ${plugin.name} (${filePath}) contains forbidden reference "${fragment}"`,
      );
    });
  });
};

const checkShippedDistribution = (webDirectory: string): readonly string[] => {
  const distributionDirectory = path.join(webDirectory, 'dist');
  const targets = ['main', 'worker'] as const;

  const metadataErrors = targets.flatMap((target): readonly string[] => {
    const metadataPath = path.join(distributionDirectory, `canopy-${target}-module-metadata.json`);
    if (!existsSync(metadataPath)) {
      return [`Missing ${target} production module metadata: ${metadataPath}`];
    }
    const parsedMetadata = metadataSchema.safeParse(
      JSON.parse(readFileSync(metadataPath, 'utf8')) as unknown,
    );
    if (!parsedMetadata.success) {
      return [`Invalid ${target} production module metadata: ${metadataPath}`];
    }

    const modules = parsedMetadata.data.chunks.flatMap((chunk) => chunk.modules);
    return modules.flatMap((moduleId) => {
      const normalizedModuleId = moduleId.replaceAll('\\', '/');
      return findForbiddenFragments(normalizedModuleId, METADATA_FORBIDDEN_FRAGMENTS).map(
        (fragment) =>
          `${target} production metadata (${metadataPath}) references forbidden module "${fragment}": ${moduleId}`,
      );
    });
  });

  const assetsDirectory = path.join(distributionDirectory, 'assets');
  const assetJsFiles = collectFilesRecursively(assetsDirectory).filter((filePath) =>
    filePath.endsWith('.js'),
  );
  if (assetJsFiles.length === 0) {
    return [...metadataErrors, `Missing shipped JS bundles in ${assetsDirectory}`];
  }

  const assetErrors = assetJsFiles.flatMap((filePath) => {
    const content = readFileSync(filePath, 'utf8');
    return findForbiddenFragments(content, SHIPPED_JS_FORBIDDEN_FRAGMENTS).map(
      (fragment) => `Shipped JS bundle (${filePath}) contains forbidden reference "${fragment}"`,
    );
  });

  return [...metadataErrors, ...assetErrors];
};

export const checkPreview2ShimLeak = (webDirectory: string): Preview2ShimLeakCheckResult => {
  const errors = [
    ...checkTranspiledPlugins(webDirectory),
    ...checkShippedDistribution(webDirectory),
  ];
  return { ok: errors.length === 0, errors };
};

if (import.meta.main) {
  const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
  const result = checkPreview2ShimLeak(path.join(root, 'apps/web'));
  if (!result.ok) {
    process.stderr.write(`${result.errors.join('\n')}\n`);
    process.exit(1);
  }
  process.stdout.write(
    'Preview2-shim leak check passed: no 0.17.9 or jco-internal shim references in transpiled or shipped guest output.\n',
  );
}

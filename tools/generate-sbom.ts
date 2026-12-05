import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDirectory = path.resolve(__dirname, '..');
const defaultOutputPath = path.join(rootDirectory, 'apps/web/dist/sbom.cdx.json');

interface PackageManifest {
  readonly name: string;
  readonly version: string;
  readonly dependencies?: ReadonlyMap<string, string>;
}

interface LockfileWorkspace {
  readonly name?: string;
  readonly version?: string;
  readonly dependencies?: ReadonlyMap<string, string>;
}

interface LockfilePackageMetadata {
  readonly dependencies?: ReadonlyMap<string, string>;
  readonly optionalDependencies?: ReadonlyMap<string, string>;
}

interface LockfileNpmEntry {
  readonly kind: 'npm';
  readonly key: string;
  readonly name: string;
  readonly version: string;
  readonly integrity: string;
  readonly dependencies: readonly string[];
}

interface LockfileWorkspaceEntry {
  readonly kind: 'workspace';
  readonly name: string;
  readonly version: string;
  readonly dependencies: readonly string[];
}

type ResolvedPackage = LockfileNpmEntry | LockfileWorkspaceEntry;

export interface CycloneDxHash {
  readonly alg: string;
  readonly content: string;
}

export interface CycloneDxComponent {
  readonly type: 'application' | 'library';
  readonly 'bom-ref': string;
  readonly name: string;
  readonly version: string;
  readonly purl: string;
  readonly scope?: 'required' | 'optional' | 'excluded';
  readonly hashes?: readonly CycloneDxHash[];
}

export interface CycloneDxDependency {
  readonly ref: string;
  readonly dependsOn: readonly string[];
}

export interface CycloneDxBom {
  readonly $schema: string;
  readonly bomFormat: 'CycloneDX';
  readonly specVersion: '1.6';
  readonly serialNumber: string;
  readonly version: number;
  readonly metadata: Readonly<{
    timestamp: string;
    tools: {
      components: Readonly<
        [
          Readonly<{
            type: 'application';
            name: string;
            version: string;
          }>,
        ]
      >;
    };
    component: CycloneDxComponent;
  }>;
  readonly components: readonly CycloneDxComponent[];
  readonly dependencies: readonly CycloneDxDependency[];
}

function isPlainObject(value: unknown): value is object {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function toStringMap(value: unknown): ReadonlyMap<string, string> {
  if (!isPlainObject(value)) return new Map();
  const entries = Object.entries(value).filter(
    (entry): entry is [string, string] => typeof entry[1] === 'string',
  );
  return new Map(entries);
}

function readProperty(targetObject: object, key: string): unknown {
  return Object.hasOwn(targetObject, key) ? Reflect.get(targetObject, key) : undefined;
}

function parseManifest(jsonText: string, fallbackName: string): PackageManifest {
  const parsed: unknown = JSON.parse(jsonText);
  if (!isPlainObject(parsed)) {
    return { name: fallbackName, version: '0.0.0' };
  }
  const rawName = readProperty(parsed, 'name');
  const rawVersion = readProperty(parsed, 'version');
  const rawDependencies = readProperty(parsed, 'dependencies');
  return {
    name: typeof rawName === 'string' ? rawName : fallbackName,
    version: typeof rawVersion === 'string' ? rawVersion : '0.0.0',
    dependencies: toStringMap(rawDependencies),
  };
}

function parseResolvedId(resolvedId: string): Readonly<{ name: string; version: string }> {
  const separatorIndex = resolvedId.lastIndexOf('@');
  if (separatorIndex <= 0) {
    return { name: resolvedId, version: '0.0.0' };
  }
  return {
    name: resolvedId.slice(0, separatorIndex),
    version: resolvedId.slice(separatorIndex + 1),
  };
}

function parsePackageMetadata(value: unknown): LockfilePackageMetadata {
  if (!isPlainObject(value)) return {};
  return {
    dependencies: toStringMap(readProperty(value, 'dependencies')),
    optionalDependencies: toStringMap(readProperty(value, 'optionalDependencies')),
  };
}

function parseNpmTuple(key: string, entry: unknown): LockfileNpmEntry | undefined {
  if (!Array.isArray(entry) || entry.length < 4) return undefined;
  const resolvedId = entry[0];
  const metadataRaw = entry[2];
  const integrity = entry[3];
  if (typeof resolvedId !== 'string' || typeof integrity !== 'string') return undefined;

  const { name, version } = parseResolvedId(resolvedId);
  const metadata = parsePackageMetadata(metadataRaw);
  const dependencies = [...(metadata.dependencies?.keys() ?? [])];

  return {
    kind: 'npm',
    key,
    name,
    version,
    integrity,
    dependencies,
  };
}

interface ParsedLockfile {
  readonly workspacesByName: ReadonlyMap<string, LockfileWorkspaceEntry>;
  readonly npmPackagesByKey: ReadonlyMap<string, LockfileNpmEntry>;
}

function parseLockfile(lockfileText: string): ParsedLockfile {
  const parsed: unknown = Bun.JSONC.parse(lockfileText);
  if (!isPlainObject(parsed)) {
    return { workspacesByName: new Map(), npmPackagesByKey: new Map() };
  }

  const rawWorkspaces = readProperty(parsed, 'workspaces');
  const workspaceEntries: readonly (readonly [string, LockfileWorkspaceEntry])[] = isPlainObject(
    rawWorkspaces,
  )
    ? Object.values(rawWorkspaces).flatMap(
        (rawWorkspace): readonly [string, LockfileWorkspaceEntry][] => {
          if (!isPlainObject(rawWorkspace)) return [];
          const rawName = readProperty(rawWorkspace, 'name');
          if (typeof rawName !== 'string') return [];
          const rawVersion = readProperty(rawWorkspace, 'version');
          const version = typeof rawVersion === 'string' ? rawVersion : '0.0.0';
          const dependencies = [...toStringMap(readProperty(rawWorkspace, 'dependencies')).keys()];
          const ws: LockfileWorkspace = { name: rawName, version };
          return [
            [rawName, { kind: 'workspace', name: ws.name ?? rawName, version, dependencies }],
          ];
        },
      )
    : [];

  const rawPackages = readProperty(parsed, 'packages');
  const npmEntries: readonly (readonly [string, LockfileNpmEntry])[] = isPlainObject(rawPackages)
    ? Object.entries(rawPackages).flatMap(([key, value]): readonly [string, LockfileNpmEntry][] => {
        const parsedEntry = parseNpmTuple(key, value);
        return parsedEntry === undefined ? [] : [[key, parsedEntry]];
      })
    : [];

  return {
    workspacesByName: new Map(workspaceEntries),
    npmPackagesByKey: new Map(npmEntries),
  };
}

function encodePurl(name: string, version: string): string {
  const encodedName = name.startsWith('@') ? `%40${name.slice(1)}` : name;
  return `pkg:npm/${encodedName}@${version}`;
}

const SRI_ALGORITHM_MAP: ReadonlyMap<string, string> = new Map([
  ['sha512', 'SHA-512'],
  ['sha384', 'SHA-384'],
  ['sha256', 'SHA-256'],
  ['sha1', 'SHA-1'],
]);

function parseSriHashes(integrity: string): readonly CycloneDxHash[] {
  const dashIndex = integrity.indexOf('-');
  if (dashIndex <= 0) return [];
  const rawAlg = integrity.slice(0, dashIndex).toLowerCase();
  const base64Digest = integrity.slice(dashIndex + 1);
  const alg = SRI_ALGORITHM_MAP.get(rawAlg);
  if (alg === undefined || base64Digest.length === 0) return [];
  return [
    {
      alg,
      content: Buffer.from(base64Digest, 'base64').toString('hex'),
    },
  ];
}

function resolveDependencyKey(
  dependencyName: string,
  parentKey: string | undefined,
  lockfile: ParsedLockfile,
): ResolvedPackage | undefined {
  const workspaceMatch = lockfile.workspacesByName.get(dependencyName);
  if (workspaceMatch !== undefined) return workspaceMatch;

  if (parentKey !== undefined) {
    const nested = lockfile.npmPackagesByKey.get(`${parentKey}/${dependencyName}`);
    if (nested !== undefined) return nested;
  }

  return lockfile.npmPackagesByKey.get(dependencyName);
}

interface TraversalTarget {
  readonly name: string;
  readonly parentKey: string | undefined;
}

function collectRuntimePackages(
  queue: readonly TraversalTarget[],
  lockfile: ParsedLockfile,
  visited: ReadonlyMap<string, ResolvedPackage>,
): ReadonlyMap<string, ResolvedPackage> {
  if (queue.length === 0) return visited;

  const [head, ...tail] = queue;
  if (head === undefined) return visited;

  const resolved = resolveDependencyKey(head.name, head.parentKey, lockfile);
  if (resolved === undefined) {
    return collectRuntimePackages(tail, lockfile, visited);
  }

  const bomReference = encodePurl(resolved.name, resolved.version);
  if (visited.has(bomReference)) {
    return collectRuntimePackages(tail, lockfile, visited);
  }

  const nextVisited = new Map(visited).set(bomReference, resolved);
  const nextParentKey = resolved.kind === 'npm' ? resolved.key : undefined;
  const childTargets: readonly TraversalTarget[] = resolved.dependencies.map((dependencyName) => ({
    name: dependencyName,
    parentKey: nextParentKey,
  }));

  return collectRuntimePackages([...tail, ...childTargets], lockfile, nextVisited);
}

function toCycloneDxComponent(packageEntry: ResolvedPackage): CycloneDxComponent {
  const purl = encodePurl(packageEntry.name, packageEntry.version);
  if (packageEntry.kind === 'workspace') {
    return {
      type: 'library',
      'bom-ref': purl,
      name: packageEntry.name,
      version: packageEntry.version,
      purl,
      scope: 'required',
    };
  }

  const hashes = parseSriHashes(packageEntry.integrity);
  return {
    type: 'library',
    'bom-ref': purl,
    name: packageEntry.name,
    version: packageEntry.version,
    purl,
    scope: 'required',
    ...(hashes.length > 0 && { hashes }),
  };
}

function resolveChildReferences(
  dependencyNames: readonly string[],
  parentKey: string | undefined,
  lockfile: ParsedLockfile,
): readonly string[] {
  const references = dependencyNames
    .map((dependencyName) => resolveDependencyKey(dependencyName, parentKey, lockfile))
    .filter((resolved): resolved is ResolvedPackage => resolved !== undefined)
    .map((resolved) => encodePurl(resolved.name, resolved.version));
  return [...new Set(references)].toSorted((a, b) => a.localeCompare(b));
}

export function generateSbom(
  rootManifestText: string,
  webManifestText: string,
  lockfileText: string,
  timestamp = Temporal.Now.instant().toString({ smallestUnit: 'millisecond' }),
  serialNumber = `urn:uuid:${crypto.randomUUID()}`,
): CycloneDxBom {
  const rootManifest = parseManifest(rootManifestText, 'canopy-graph');
  const webManifest = parseManifest(webManifestText, '@canopy/web');
  const lockfile = parseLockfile(lockfileText);

  const rootBomReference = encodePurl(webManifest.name, webManifest.version);
  const initialTargets: readonly TraversalTarget[] = [
    ...[...(webManifest.dependencies?.keys() ?? [])].map((name) => ({
      name,
      parentKey: undefined,
    })),
    ...[...(rootManifest.dependencies?.keys() ?? [])].map((name) => ({
      name,
      parentKey: undefined,
    })),
  ];

  const resolvedMap = collectRuntimePackages(initialTargets, lockfile, new Map());

  const components = [...resolvedMap.values()]
    .map(toCycloneDxComponent)
    .toSorted((a, b) => a['bom-ref'].localeCompare(b['bom-ref']));

  const rootDependsOn = resolveChildReferences(
    initialTargets.map((target) => target.name),
    undefined,
    lockfile,
  );

  const componentDependencies: readonly CycloneDxDependency[] = [...resolvedMap]
    .map(([bomReference, packageEntry]): CycloneDxDependency => {
      const parentKey = packageEntry.kind === 'npm' ? packageEntry.key : undefined;
      return {
        ref: bomReference,
        dependsOn: resolveChildReferences(packageEntry.dependencies, parentKey, lockfile),
      };
    })
    .toSorted((a, b) => a.ref.localeCompare(b.ref));

  return {
    $schema: 'https://cyclonedx.org/schema/bom-1.6.schema.json',
    bomFormat: 'CycloneDX',
    specVersion: '1.6',
    serialNumber,
    version: 1,
    metadata: {
      timestamp,
      tools: {
        components: [
          {
            type: 'application',
            name: 'canopy-sbom-generator',
            version: '1.0.0',
          },
        ],
      },
      component: {
        type: 'application',
        'bom-ref': rootBomReference,
        name: webManifest.name,
        version: webManifest.version,
        purl: rootBomReference,
      },
    },
    components,
    dependencies: [{ ref: rootBomReference, dependsOn: rootDependsOn }, ...componentDependencies],
  };
}

function resolveOutputPath(argv: readonly string[]): string {
  const outputFlagIndex = argv.findIndex(
    (argument) => argument === '--output' || argument === '-o',
  );
  const rawPath = outputFlagIndex === -1 ? undefined : argv[outputFlagIndex + 1];
  if (rawPath === undefined || rawPath.length === 0) return defaultOutputPath;
  return path.isAbsolute(rawPath) ? rawPath : path.resolve(process.cwd(), rawPath);
}

function main(): undefined {
  const rootManifestText = readFileSync(path.join(rootDirectory, 'package.json'), 'utf8');
  const webManifestText = readFileSync(path.join(rootDirectory, 'apps/web/package.json'), 'utf8');
  const lockfileText = readFileSync(path.join(rootDirectory, 'bun.lock'), 'utf8');

  const bom = generateSbom(rootManifestText, webManifestText, lockfileText);
  const outputPath = resolveOutputPath(process.argv.slice(2));

  mkdirSync(path.dirname(outputPath), { recursive: true });
  writeFileSync(outputPath, `${JSON.stringify(bom, undefined, 2)}\n`, 'utf8');

  process.stdout.write(
    `Generated CycloneDX ${bom.specVersion} SBOM (${bom.components.length} components) at ${outputPath}\n`,
  );
  return undefined;
}

if (import.meta.main) {
  main();
}

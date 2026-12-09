import { afterEach, describe, expect, test } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';

import { type PluginConfig } from './plugin-config.js';
import { runPackagePlugin } from './package-plugin.js';
import {
  collectWitCodegenInputFiles,
  computeFilesHash,
  isForceBypassRequested,
  runWitCodegen,
} from './wit-codegen.js';

interface TestFixture {
  readonly rootDir: string;
  readonly witPath: string;
}

const tempDirs: string[] = [];

function createFixture(): TestFixture {
  const rootDir = mkdtempSync(join(tmpdir(), 'canopy-codegen-cache-'));
  tempDirs.push(rootDir);

  const witPath = resolve(rootDir, 'plugin.wit');
  writeFileSync(witPath, 'package canopy:graph;\nworld mock-plugin {}\n', 'utf8');

  writeFileSync(
    resolve(rootDir, 'plugins.config.json'),
    JSON.stringify(
      {
        plugins: [
          {
            name: 'Mock Plugin',
            entrypoint: 'src/plugin/mock/guest.ts',
            world: 'mock-plugin',
            outDir: 'src/plugin/mock',
          },
        ],
      },
      null,
      2,
    ),
    'utf8',
  );

  mkdirSync(resolve(rootDir, 'scripts'), { recursive: true });
  writeFileSync(resolve(rootDir, 'scripts/plugin-config.ts'), 'export interface X {}\n', 'utf8');
  writeFileSync(resolve(rootDir, 'scripts/wit-codegen.ts'), '// wit-codegen\n', 'utf8');
  writeFileSync(resolve(rootDir, 'scripts/package-plugin.ts'), '// package-plugin\n', 'utf8');

  mkdirSync(resolve(rootDir, 'src/plugin/mock'), { recursive: true });
  writeFileSync(
    resolve(rootDir, 'src/plugin/mock/guest.ts'),
    `export const plugin = {
  getManifest() {
    return {
      name: 'Mock Plugin',
      version: '1.0.0',
      capabilities: [],
      menuItems: [],
      commands: [],
    };
  },
};
`,
    'utf8',
  );

  return { rootDir, witPath };
}

function createFakeCodegenCallbacks(rootDir: string, executedCommands: string[][]) {
  return {
    runCommandFn: async (cmd: readonly string[]): Promise<void> => {
      executedCommands.push([...cmd]);
      const subcommand = cmd[2];
      if (subcommand === 'types') {
        const outIndex = cmd.indexOf('-o');
        const outDir = cmd[outIndex + 1];
        if (outDir) {
          mkdirSync(outDir, { recursive: true });
          writeFileSync(resolve(outDir, 'mock-plugin.d.ts'), 'export {};\n', 'utf8');
        }
      } else if (subcommand === 'componentize') {
        const outIndex = cmd.indexOf('-o');
        const outFile = cmd[outIndex + 1];
        if (outFile) {
          mkdirSync(dirname(outFile), { recursive: true });
          writeFileSync(outFile, Buffer.from('fake-wasm-binary'));
        }
      } else if (subcommand === 'transpile') {
        const outIndex = cmd.indexOf('-o');
        const outDir = cmd[outIndex + 1];
        if (outDir) {
          mkdirSync(outDir, { recursive: true });
          writeFileSync(resolve(outDir, 'plugin.js'), 'export const transpiled = true;\n', 'utf8');
        }
      }
    },
    bundleFn: async (_plugin: PluginConfig, _entrypoint: string, outDir: string): Promise<void> => {
      mkdirSync(outDir, { recursive: true });
      writeFileSync(resolve(outDir, 'guest.js'), 'export const bundled = true;\n', 'utf8');
    },
  };
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe('codegen:wit content-hash caching', () => {
  test('generates outputs on clean run and skips on second run when unchanged', async () => {
    const { rootDir, witPath } = createFixture();
    const executedCommands: string[][] = [];
    const callbacks = createFakeCodegenCallbacks(rootDir, executedCommands);

    const firstRan = await runWitCodegen({ cwd: rootDir, witPath, ...callbacks });
    expect(firstRan).toBe(true);
    expect(executedCommands.length).toBe(3);
    expect(existsSync(resolve(rootDir, 'src/plugin/types/.wit-codegen-cache.json'))).toBe(true);

    const firstPackageRan = runPackagePlugin({ cwd: rootDir });
    expect(firstPackageRan).toBe(true);
    expect(existsSync(resolve(rootDir, 'src/plugin/mock/plugin-node.json'))).toBe(true);
    expect(existsSync(resolve(rootDir, 'src/plugin/types/.package-plugin-cache.json'))).toBe(true);

    executedCommands.length = 0;
    const secondRan = await runWitCodegen({ cwd: rootDir, witPath, ...callbacks });
    expect(secondRan).toBe(false);
    expect(executedCommands.length).toBe(0);

    const secondPackageRan = runPackagePlugin({ cwd: rootDir });
    expect(secondPackageRan).toBe(false);
  });

  test('rebuilds when an expected generated output is missing', async () => {
    const { rootDir, witPath } = createFixture();
    const executedCommands: string[][] = [];
    const callbacks = createFakeCodegenCallbacks(rootDir, executedCommands);

    await runWitCodegen({ cwd: rootDir, witPath, ...callbacks });
    runPackagePlugin({ cwd: rootDir });

    rmSync(resolve(rootDir, 'src/plugin/mock/plugin.wasm'));
    executedCommands.length = 0;

    const rebuiltCodegen = await runWitCodegen({ cwd: rootDir, witPath, ...callbacks });
    expect(rebuiltCodegen).toBe(true);
    expect(executedCommands.length).toBe(3);

    rmSync(resolve(rootDir, 'src/plugin/mock/plugin-node.json'));
    const rebuiltPackage = runPackagePlugin({ cwd: rootDir });
    expect(rebuiltPackage).toBe(true);
    expect(existsSync(resolve(rootDir, 'src/plugin/mock/plugin-node.json'))).toBe(true);
  });

  test('rebuilds when cache file is missing or corrupted', async () => {
    const { rootDir, witPath } = createFixture();
    const executedCommands: string[][] = [];
    const callbacks = createFakeCodegenCallbacks(rootDir, executedCommands);

    await runWitCodegen({ cwd: rootDir, witPath, ...callbacks });
    writeFileSync(resolve(rootDir, 'src/plugin/types/.wit-codegen-cache.json'), '{invalid', 'utf8');

    executedCommands.length = 0;
    const rebuilt = await runWitCodegen({ cwd: rootDir, witPath, ...callbacks });
    expect(rebuilt).toBe(true);
    expect(executedCommands.length).toBe(3);
  });

  test('invalidates cache when wit or plugin source input changes', async () => {
    const { rootDir, witPath } = createFixture();
    const executedCommands: string[][] = [];
    const callbacks = createFakeCodegenCallbacks(rootDir, executedCommands);

    await runWitCodegen({ cwd: rootDir, witPath, ...callbacks });
    const cacheBefore = readFileSync(
      resolve(rootDir, 'src/plugin/types/.wit-codegen-cache.json'),
      'utf8',
    );

    writeFileSync(witPath, 'package canopy:graph;\nworld mock-plugin { export run: func(); }\n', 'utf8');
    executedCommands.length = 0;

    const rebuiltAfterWit = await runWitCodegen({ cwd: rootDir, witPath, ...callbacks });
    expect(rebuiltAfterWit).toBe(true);
    expect(executedCommands.length).toBe(3);

    const cacheAfter = readFileSync(
      resolve(rootDir, 'src/plugin/types/.wit-codegen-cache.json'),
      'utf8',
    );
    expect(cacheAfter).not.toBe(cacheBefore);
  });

  test('excludes generated outputs from input hash computation', async () => {
    const { rootDir, witPath } = createFixture();
    const callbacks = createFakeCodegenCallbacks(rootDir, []);
    const config = JSON.parse(readFileSync(resolve(rootDir, 'plugins.config.json'), 'utf8'));

    const filesBefore = collectWitCodegenInputFiles(rootDir, witPath, config);
    const hashBefore = computeFilesHash(rootDir, filesBefore);

    await runWitCodegen({ cwd: rootDir, witPath, ...callbacks });
    runPackagePlugin({ cwd: rootDir });

    const filesAfter = collectWitCodegenInputFiles(rootDir, witPath, config);
    const hashAfter = computeFilesHash(rootDir, filesAfter);

    expect(filesAfter).toEqual(filesBefore);
    expect(hashAfter).toBe(hashBefore);
  });

  test('bypasses cache when force is true for codegen and packaging', async () => {
    const { rootDir, witPath } = createFixture();
    const executedCommands: string[][] = [];
    const callbacks = createFakeCodegenCallbacks(rootDir, executedCommands);

    await runWitCodegen({ cwd: rootDir, witPath, ...callbacks });
    runPackagePlugin({ cwd: rootDir });

    executedCommands.length = 0;
    const forcedCodegen = await runWitCodegen({ cwd: rootDir, witPath, force: true, ...callbacks });
    expect(forcedCodegen).toBe(true);
    expect(executedCommands.length).toBe(3);

    const forcedPackage = runPackagePlugin({ cwd: rootDir, force: true });
    expect(forcedPackage).toBe(true);
  });

  test('detects --force CLI flag and CANOPY_FORCE_WIT_CODEGEN env var', () => {
    expect(isForceBypassRequested(['bun', 'wit-codegen.ts'], {})).toBe(false);
    expect(isForceBypassRequested(['bun', 'wit-codegen.ts', '--force'], {})).toBe(true);
    expect(isForceBypassRequested(['bun', 'wit-codegen.ts'], { CANOPY_FORCE_WIT_CODEGEN: '1' })).toBe(
      true,
    );
    expect(
      isForceBypassRequested(['bun', 'wit-codegen.ts'], { CANOPY_FORCE_WIT_CODEGEN: 'true' }),
    ).toBe(true);
    expect(
      isForceBypassRequested(['bun', 'wit-codegen.ts'], { CANOPY_FORCE_WIT_CODEGEN: '0' }),
    ).toBe(false);
  });

  test('invalidates cache when package.json or tool version inputs change', async () => {
    const { rootDir, witPath } = createFixture();
    writeFileSync(
      resolve(rootDir, 'package.json'),
      JSON.stringify({ name: 'web-test', devDependencies: { '@bytecodealliance/jco': '^1.42.0' } }),
      'utf8',
    );
    const executedCommands: string[][] = [];
    const callbacks = createFakeCodegenCallbacks(rootDir, executedCommands);

    await runWitCodegen({ cwd: rootDir, witPath, ...callbacks });
    executedCommands.length = 0;

    writeFileSync(
      resolve(rootDir, 'package.json'),
      JSON.stringify({ name: 'web-test', devDependencies: { '@bytecodealliance/jco': '^1.43.0' } }),
      'utf8',
    );

    const rebuilt = await runWitCodegen({ cwd: rootDir, witPath, ...callbacks });
    expect(rebuilt).toBe(true);
    expect(executedCommands.length).toBe(3);
  });
});

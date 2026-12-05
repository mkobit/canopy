export {
  createSysGraphAuthorizationPort,
  evaluatePolicyRules,
  extractPrincipalFromRequest,
  type AuthorizationPort,
  type PolicyDecision,
  type Principal,
} from './auth';
export { createCanopyServer, type CanopyServer, type CanopyServerOptions } from './server';
export {
  createStorageFactory,
  type ServerStorageConfig,
  type StorageBackendKind,
  type StorageFactory,
} from './storage';
export {
  createStreamHub,
  DEFAULT_WS_BUFFER_CAPACITY,
  type StreamHub,
  type StreamSocketData,
  type StreamSocketHandle,
} from './stream-hub';
export {
  initializeSysGraph,
  SYSGRAPH_ID,
  type CatalogedGraphEntry,
  type PolicyRule,
  type SysGraphManager,
} from './sysgraph';

import { createCanopyServer } from './server';
import type { StorageBackendKind } from './storage';

const parseBackend = (raw: string | undefined): StorageBackendKind =>
  raw === 'file' || raw === 'sqlite' || raw === 'memory' ? raw : 'memory';

const runCli = async (): Promise<boolean> => {
  const port = process.env.PORT ? Number(process.env.PORT) : 3000;
  const hostname = process.env.HOST ?? '127.0.0.1';
  const backend = parseBackend(process.env.CANOPY_STORAGE_BACKEND);
  const dataDirectory = process.env.CANOPY_DATA_DIR;

  const result = await createCanopyServer({
    port,
    hostname,
    storage: {
      backend,
      ...(dataDirectory !== undefined && { dataDir: dataDirectory }),
    },
  });

  if (result.ok) {
    process.stdout.write(`canopy-server listening on ${result.value.url}\n`);
    return true;
  }
  process.stderr.write(`Failed to start canopy-server: ${result.error.message}\n`);
  return false;
};

if (import.meta.main) {
  void runCli();
}

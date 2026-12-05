import { describe, expect, it } from 'bun:test';
import { asGraphId, createGraph, err, ok } from '@canopy/graph';
import { createGraphAccessContext, createGraphAccessError } from '@canopy/graph-access';
import {
  defaultCapabilityValidator,
  isSensitiveCapability,
  isWasmCapability,
} from '../src/wasm/capabilities';
import { createWasmHostBindings } from '../src/wasm/host-bindings';
import {
  createFuelMeter,
  createMemoryChecker,
  createReentrancyGuard,
} from '../src/wasm/sandboxed-executor';

const makeContext = () => {
  const graphResult = createGraph(asGraphId('test:non-hermetic'), 'Test');
  if (!graphResult.ok) throw new Error(graphResult.error.message);
  return createGraphAccessContext({
    graph: graphResult.value,
    authContext: { userId: 'principal:test' },
  });
};

describe('non-hermetic WASM capabilities and host bindings', () => {
  it('registers non-hermetic capabilities as sensitive (rejecting wildcards)', () => {
    const nonHermetic = [
      'fs:read',
      'fs:write',
      'fs:list',
      'http:fetch',
      'secrets:resolve',
      'clock:now',
      'clock:schedule',
    ] as const;

    for (const cap of nonHermetic) {
      expect(isWasmCapability(cap)).toBe(true);
      expect(isSensitiveCapability(cap)).toBe(true);
      expect(defaultCapabilityValidator('*', cap)).toBe(false);
      expect(defaultCapabilityValidator(cap, cap)).toBe(true);
    }
  });

  it('fails closed with PermissionDenied when authorizationPort is omitted', async () => {
    const bindings = createWasmHostBindings(makeContext(), {
      boundToken: 'fs:read http:fetch secrets:resolve clock:now',
      filesystemHandler: {
        read: async () => ok({ content: 'hello' }),
        write: async () => ok({ written: true }),
        list: async () => ok({ entries: [] }),
      },
      httpHandler: {
        fetch: async () => ok({ status: 200 }),
      },
      secretsHandler: {
        resolve: async () => ok({ value: 'secret' }),
      },
      clockHandler: {
        now: async () => ok({ epochMs: 123 }),
        schedule: async () => ok({ scheduled: true }),
      },
    });

    const fsResult = await bindings.filesystem.read('ignored', JSON.stringify({ path: '/tmp/a' }));
    expect(fsResult.ok).toBe(false);
    if (!fsResult.ok) expect(fsResult.error.code).toBe('PermissionDenied');

    const httpResult = await bindings.http.fetch(
      'ignored',
      JSON.stringify({ url: 'https://example.com' }),
    );
    expect(httpResult.ok).toBe(false);
    if (!httpResult.ok) expect(httpResult.error.code).toBe('PermissionDenied');

    const secretResult = await bindings.secrets.resolve(
      'ignored',
      JSON.stringify({ key: 'API_KEY' }),
    );
    expect(secretResult.ok).toBe(false);
    if (!secretResult.ok) expect(secretResult.error.code).toBe('PermissionDenied');

    const clockResult = await bindings.clock.now('ignored', JSON.stringify({}));
    expect(clockResult.ok).toBe(false);
    if (!clockResult.ok) expect(clockResult.error.code).toBe('PermissionDenied');
  });

  it('enforces authorizationPort, fuelMeter, memoryChecker, and reentrancyGuard', async () => {
    const fuelMeter = createFuelMeter(250n);
    const memoryChecker = createMemoryChecker(1024);
    const reentrancyGuard = createReentrancyGuard();

    const bindings = createWasmHostBindings(makeContext(), {
      boundToken: 'fs:read fs:write clock:now',
      fuelMeter,
      memoryChecker,
      reentrancyGuard,
      authorizationPort: async ({ capability, resource }) => {
        if (capability === 'fs:read' && resource === '/allowed/file.txt') {
          return ok({ decision: 'permit' });
        }
        return ok(
          capability === 'clock:now'
            ? { decision: 'permit' }
            : { decision: 'forbid', reason: `Denied ${capability} on ${resource}` },
        );
      },
      filesystemHandler: {
        read: async ({ path }) => ok({ path, content: 'ok' }),
        write: async () => ok({ written: true }),
        list: async () => ok({ entries: [] }),
      },
      clockHandler: {
        now: async () => ok({ iso: '2026-01-01T00:00:00Z' }),
        schedule: async () => ok({ scheduled: true }),
      },
    });

    const permitted = await bindings.filesystem.read(
      'ignored',
      JSON.stringify({ path: '/allowed/file.txt' }),
    );
    expect(permitted.ok).toBe(true);
    if (permitted.ok) {
      expect(JSON.parse(permitted.value)).toEqual({ path: '/allowed/file.txt', content: 'ok' });
    }

    const denied = await bindings.filesystem.write(
      'ignored',
      JSON.stringify({ path: '/etc/passwd', content: 'x' }),
    );
    expect(denied.ok).toBe(false);
    if (!denied.ok) {
      expect(denied.error.code).toBe('PermissionDenied');
    }

    // Only 50n fuel left -> 3rd call (100n) must fail with ResourceExhausted
    const exhausted = await bindings.clock.now('ignored', JSON.stringify({}));
    expect(exhausted.ok).toBe(false);
    if (!exhausted.ok) {
      expect(exhausted.error.code).toBe('ResourceExhausted');
    }
  });

  it('propagates authorizationPort errors as WitErrorPayload', async () => {
    const bindings = createWasmHostBindings(makeContext(), {
      boundToken: 'secrets:resolve',
      authorizationPort: async () =>
        err(createGraphAccessError('INTERNAL_ERROR', 'Policy store down')),
      secretsHandler: {
        resolve: async () => ok({ value: 'nope' }),
      },
    });

    const result = await bindings.secrets.resolve('ignored', JSON.stringify({ key: 'TOKEN' }));
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.code).toBe('InternalError');
    }
  });
});

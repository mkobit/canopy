import 'fake-indexeddb/auto';
import { GlobalRegistrator } from '@happy-dom/global-registrator';
import { mock } from 'bun:test';

const nativeWebApis = {
  Response,
  Request,
  Headers,
  fetch: globalThis.fetch,
  WebSocket,
};

GlobalRegistrator.register();
Object.assign(globalThis, nativeWebApis);

// eslint-disable-next-line unicorn/no-global-object-property-assignment -- Happy-dom global test mock
globalThis.matchMedia = mock((query: string): MediaQueryList => ({
  matches: false,
  media: query,
  onchange: null,
  addListener: mock(), // deprecated
  removeListener: mock(), // deprecated
  addEventListener: mock(),
  removeEventListener: mock(),
  dispatchEvent: mock(() => false),
}));

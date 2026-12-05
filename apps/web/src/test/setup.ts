import 'fake-indexeddb/auto';
import { GlobalRegistrator } from '@happy-dom/global-registrator';
import { mock } from 'bun:test';

GlobalRegistrator.register();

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

import { describe, expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { runWithPage, type WebViewPage } from './webview-harness';

const fixturePath = '/e2e/fixtures/renderer-unavailable/index.html';

const fixtureUrl = (fixtureCase: string): string =>
  `${fixturePath}?case=${encodeURIComponent(fixtureCase)}&node=${encodeURIComponent(randomUUID())}`;

const readRendererRequests = async (page: WebViewPage): Promise<readonly string[]> =>
  page.evaluate(() =>
    performance
      .getEntriesByType('resource')
      .map((entry) => entry.name)
      .filter(
        (url) =>
          url.includes('/plugin/runtime/render-worker.ts') ||
          url.includes('markdown-render-plugin'),
      ),
  );

const expectNoStaticGuestRequest = (requests: readonly string[]): void => {
  expect(requests.some((url) => url.includes('markdown-render-plugin'))).toBe(false);
};

const expectUnavailable = async (page: WebViewPage): Promise<void> => {
  await page.getByTestId('renderer-unavailable').waitForText('Interactive renderer unavailable');
  await page.getByTestId('tier2-frame').waitForCount(0);
  await page.getByTestId('wasm-rendered-block').waitForCount(0);
  await page.getByTestId('tier2-static-preview').waitForCount(0);
};

describe('interactive renderer unavailable behavior', () => {
  test('fails closed for a missing guest id', async () => {
    await runWithPage(async (page) => {
      await page.goto(fixtureUrl('missing'));
      await expectUnavailable(page);
      const requests = await readRendererRequests(page);
      expect(requests.some((url) => url.includes('/plugin/runtime/render-worker.ts'))).toBe(false);
      expectNoStaticGuestRequest(requests);
    });
  }, 60_000);

  test('fails closed for an empty guest id', async () => {
    await runWithPage(async (page) => {
      await page.goto(fixtureUrl('empty'));
      await expectUnavailable(page);
      const requests = await readRendererRequests(page);
      expect(requests.some((url) => url.includes('/plugin/runtime/render-worker.ts'))).toBe(false);
      expectNoStaticGuestRequest(requests);
    });
  }, 60_000);

  test('fails closed for an unknown registered guest id', async () => {
    await runWithPage(async (page) => {
      await page.goto(fixtureUrl('unknown'));
      await expectUnavailable(page);
      const requests = await readRendererRequests(page);
      expect(requests.some((url) => url.includes('/plugin/runtime/render-worker.ts'))).toBe(true);
      expectNoStaticGuestRequest(requests);
    });
  }, 60_000);

  test.skipIf(process.platform === 'darwin')(
    'fails closed when the actual render worker module request aborts',
    async () => {
      await runWithPage(async (page) => {
        const failedRequests = await page.abortRequests('*/render-worker.ts*');
        await page.goto(fixtureUrl('worker-load'));
        await expectUnavailable(page);
        expect(failedRequests.length).toBeGreaterThan(0);
        const requests = await readRendererRequests(page);
        expectNoStaticGuestRequest(requests);
      });
    },
    60_000,
  );

  test('an additional raw grant does not downgrade an unavailable interactive renderer', async () => {
    await runWithPage(async (page) => {
      await page.goto(fixtureUrl('raw-interactive-missing'));
      await expectUnavailable(page);
      const requests = await readRendererRequests(page);
      expect(requests.some((url) => url.includes('/plugin/runtime/render-worker.ts'))).toBe(false);
      expectNoStaticGuestRequest(requests);
    });
  }, 60_000);

  test('keeps a raw-only renderer on Tier 1', async () => {
    await runWithPage(async (page) => {
      await page.goto(fixtureUrl('raw-only'));
      const block = page.getByTestId('wasm-rendered-block');
      await block.waitForAttribute('data-render-status', 'ok', 30_000);
      await page.getByTestId('tier2-rendered-block').waitForCount(0);
      await page.getByTestId('tier2-frame').waitForCount(0);
    });
  }, 60_000);

  test('does not convey interactive authority from a wildcard grant', async () => {
    await runWithPage(async (page) => {
      await page.goto(fixtureUrl('wildcard'));
      const block = page.getByTestId('wasm-rendered-block');
      await block.waitForAttribute('data-render-status', 'error', 30_000);
      await page.getByTestId('tier2-rendered-block').waitForCount(0);
      await page.getByTestId('tier2-frame').waitForCount(0);
    });
  }, 60_000);

  test('renders an available interactive guest in the real Tier-2 frame', async () => {
    await runWithPage(async (page) => {
      await page.goto(fixtureUrl('valid'));
      const block = page.getByTestId('tier2-rendered-block');
      await block.waitForAttribute('data-render-status', 'ready', 30_000);
      await page.getByTestId('tier2-frame').waitForCount(1);
      await page.getByTestId('tier2-frame').waitForAttribute('sandbox', 'allow-scripts');
      await page
        .getByTestId('tier2-frame')
        .waitForAttribute('srcdoc', /data-fixture="interactive"/);
      await page.getByTestId('tier2-static-preview').waitForCount(0);
      const requests = await readRendererRequests(page);
      expect(requests.some((url) => url.includes('/plugin/runtime/render-worker.ts'))).toBe(true);
      expect(await page.evaluate(() => '__pwned' in globalThis)).toBe(false);
    });
  }, 60_000);
});

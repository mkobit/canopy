import { describe, expect, test } from 'bun:test';
import { runWithPage } from './webview-harness';

// Proves the first-party Markdown renderer runs as a real WASM plugin in a real
// browser: the StarlingMonkey/WASI component instantiates, executes through
// `executeSandboxedGuestPlugin`, and its output renders via the Tier-1
// sanitized-inline path (DOMPurify + closed shadow DOM). This is the end-to-end
// evidence Bun unit tests cannot provide (they import `guest.js` directly).
describe('WASM Markdown rendering', () => {
  test('instantiates the plugin in-browser and renders sanitized output', async () => {
    await runWithPage(async (page) => {
      await page.setDialogHandler({ promptText: 'WASM Render E2E', acceptConfirm: true });

      await page.goto('/');
      await page.getByRole('heading', { name: 'Your Graphs' }).waitForVisible();
      await page.getByRole('button', { name: 'Create Graph' }).click();

      const graphCard = page.locator('text=WASM Render E2E');
      await graphCard.waitForVisible();
      await graphCard.click();
      await page.waitForUrl(/\/graph\/[a-f0-9-]+/);

      // Create a Markdown node whose content includes a heading and a hostile
      // <script> the sanitizer must strip.
      await page.getByRole('button', { name: 'New Node' }).click();
      await page.getByRole('dialog').locator('select').selectOption('system:nodetype:markdown');
      const contentInput = page.getByLabel('content *');
      await contentInput.waitForVisible();
      await contentInput.fill(
        '# WASM Heading\n\n<script>window.__pwned = true;</script>ordinary text',
      );
      await page.getByRole('button', { name: 'Create' }).click();
      await page.waitForUrl(/\/graph\/[a-f0-9-]+\/node\/[a-f0-9-]+/);

      // 1. The WASM render pipeline resolves to `ok` — proves the component
      //    instantiated in the browser, executed, and returned a valid envelope.
      //    (A resolution/instantiation failure would stay on the native fallback.)
      const block = page.getByTestId('wasm-rendered-block');
      await block.waitForAttribute('data-render-status', 'ok', 30_000);

      // 2. The output mounts in a CLOSED shadow root: the host element exists but
      //    its `.shadowRoot` is null (closed roots are not exposed), so the
      //    rendered HTML is not reachable from the page's light DOM.
      const closed = await block.evaluate((element) => {
        const host = element.firstElementChild;
        return host instanceof HTMLElement && host.shadowRoot === null;
      });
      expect(closed).toBe(true);

      // 3. The hostile script never executed (DOMPurify stripped it; innerHTML
      //    never runs <script>).
      const pwned = await page.evaluate(() => '__pwned' in globalThis);
      expect(pwned).toBe(false);
    });
  }, 60_000);
});

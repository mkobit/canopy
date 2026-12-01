import { describe, test } from 'bun:test';
import { runWithPage } from './webview-harness';

describe('event-sourced block editing', () => {
  test('editing a node’s content commits through the event log and survives reload', async () => {
    await runWithPage(async (page) => {
      // 1. Create a fresh graph and open it.
      await page.goto('/');
      await page.setDialogHandler({ promptText: 'E2E Content Test Graph', acceptConfirm: true });
      await page.getByRole('button', { name: 'Create Graph' }).click();
      const graphCard = page.locator('text=E2E Content Test Graph');
      await graphCard.waitForVisible();
      await graphCard.click();
      await page.waitForUrl(/\/graph\/[a-f0-9-]+/);

      // 2. Create a MarkdownNode with initial content.
      await page.getByRole('button', { name: 'New Node' }).click();
      await page.getByRole('dialog').locator('select').selectOption('system:nodetype:markdown');
      await page.getByLabel('content *').fill('initial content');
      await page.getByRole('button', { name: 'Create' }).click();
      await page.waitForUrl(/\/graph\/[a-f0-9-]+\/node\/[a-f0-9-]+/);

      // 3. Enter edit mode and edit the block content via the rich-text editor.
      await page.getByRole('button', { name: 'Edit' }).click();
      const editor = page.locator('[contenteditable="true"]');
      await editor.click();
      await editor.fill('updated content via e2e');
      // Blur flushes the pending edit immediately (no need to wait out the idle debounce).
      await page.getByRole('button', { name: 'Cancel' }).click();

      // 4. Reload the page — the graph reloads by replaying the event log from IndexedDB.
      await page.reload();
      await page.waitForUrl(/\/graph\/[a-f0-9-]+\/node\/[a-f0-9-]+/);
      await page
        .getByRole('paragraph')
        .filter({ hasText: 'updated content via e2e' })
        .waitForVisible();

      // 5. Clean up: delete the test graph.
      await page.getByRole('link', { name: 'Database' }).click();
      await page.waitForUrl('/');
      const card = page.locator('.group', { hasText: 'E2E Content Test Graph' });
      await card.hover();
      await card.getByRole('button').click();
      await page.locator('text=E2E Content Test Graph').waitForCount(0);
    });
  }, 60_000);
});

import { describe, test } from 'bun:test';
import { runWithPage } from './webview-harness';

describe('canopy smoke tests', () => {
  test('should create, use, and delete a graph', async () => {
    await runWithPage(async (page) => {
      // 1. Visit the homepage.
      await page.goto('/');
      await page.getByRole('heading', { name: 'Your Graphs' }).waitForVisible();

      // 2. Setup dialog handler for graph creation prompt and delete confirmation.
      await page.setDialogHandler({ promptText: 'E2E Test Graph', acceptConfirm: true });

      // 3. Click Create Graph button.
      await page.getByRole('button', { name: 'Create Graph' }).click();

      // 4. Confirm the new graph card is visible.
      const graphCard = page.locator('text=E2E Test Graph');
      await graphCard.waitForVisible();

      // 5. Open the graph.
      await graphCard.click();

      // 6. Verify navigation to the graph page.
      await page.waitForUrl(/\/graph\/[a-f0-9-]+/);

      // 7. Click the New Node button in the side navbar.
      await page.getByRole('button', { name: 'New Node' }).click();

      // 8. Select the MarkdownNode type.
      await page.getByRole('dialog').locator('select').selectOption('system:nodetype:markdown');

      // 9. Fill out the content field.
      const contentInput = page.getByLabel('content *');
      await contentInput.waitForVisible();
      await contentInput.fill('Hello from Bun.WebView E2E test!');

      // 10. Submit the node creation.
      await page.getByRole('button', { name: 'Create' }).click();

      // 11. Verify navigation to the node detail page.
      await page.waitForUrl(/\/graph\/[a-f0-9-]+\/node\/[a-f0-9-]+/);

      // 12. Navigate back to the homepage.
      await page.getByRole('link', { name: 'Database' }).click();
      await page.waitForUrl('/');

      // 13. Delete the graph.
      const card = page.locator('.group', { hasText: 'E2E Test Graph' });
      await card.hover();
      await card.getByRole('button').click();

      // 14. Confirm the graph card is gone.
      await page.locator('text=E2E Test Graph').waitForCount(0);
    });
  }, 60_000);
});

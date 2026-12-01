import { describe, test } from 'bun:test';
import { runWithPage } from './webview-harness';

describe('User Journeys E2E', () => {
  test('navigates command palette and inspects seeded nodes', async () => {
    await runWithPage(async (page) => {
      await page.goto('/');

      // 1. Verify seeded demo graph is visible on the home page.
      const demoGraphCard = page.locator('text=Demo Graph');
      await demoGraphCard.waitForVisible();

      // 2. Open the demo graph.
      await demoGraphCard.click();
      await page.waitForUrl(/\/graph\/demo-graph/);

      // 3. Open command palette using Ctrl+P shortcut.
      await page.press('p', { modifiers: ['Control'] });
      const dialog = page.locator('[role="dialog"]');
      await dialog.waitForVisible();

      // 4. Verify search input inside command palette.
      const searchInput = dialog.locator('input[type="text"]');
      await searchInput.waitForVisible();
      await searchInput.waitForAttribute('placeholder', 'Search nodes...');

      // 5. Dismiss command palette using Escape key.
      await page.press('Escape');
      await dialog.waitForHidden();
    });
  }, 60_000);

  test('navigates graph views and schema via side navigation', async () => {
    await runWithPage(async (page) => {
      await page.goto('/graph/demo-graph');

      // 1. Verify canvas container is visible on graph page.
      await page.locator('.h-full.flex.flex-col.w-full').waitForVisible();

      // 2. Navigate to Schema section via side nav link.
      const schemaLink = page.getByRole('link', { name: 'Schema' });
      await schemaLink.waitForVisible();
      await schemaLink.click();
      await page.waitForUrl(/\/graph\/demo-graph\/schema/);

      // 3. Navigate back to Database / Home.
      const databaseLink = page.getByRole('link', { name: 'Database' });
      await databaseLink.waitForVisible();
      await databaseLink.click();
      await page.waitForUrl('/');
    });
  }, 60_000);
});

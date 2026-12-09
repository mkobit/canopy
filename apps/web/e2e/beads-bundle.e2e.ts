import { describe, expect, test } from 'bun:test';
import { BEADS_IDS } from '@canopy/graph-access';
import { runWithPage, type WebViewPage } from './webview-harness';

async function createAndOpenGraph(page: WebViewPage, graphName: string): Promise<string> {
  await page.goto('/');
  await page.getByRole('heading', { name: 'Your Graphs' }).waitForVisible();
  await page.setDialogHandler({ promptText: graphName, acceptConfirm: true });
  await page.getByRole('button', { name: 'Create Graph' }).click();

  const card = page.locator('text=' + graphName);
  await card.waitForVisible();
  await card.click();
  await page.waitForUrl(/\/graph\/[a-f0-9-]+/);

  const match = /\/graph\/([a-f0-9-]+)/.exec(page.url());
  if (!match?.[1]) throw new Error(`Expected graph ID in URL: ${page.url()}`);
  return match[1];
}

describe('Beads bundle UI end-to-end journey', () => {
  test('installs Beads bundle, pours molecule, claims on Kanban, and renders dependency graph', async () => {
    await runWithPage(async (page) => {
      const graphId = await createAndOpenGraph(page, 'Beads WebView E2E');

      // 1. Navigate to Schema and install Beads bundle
      await page.getByRole('link', { name: 'Schema' }).click();
      await page.waitForUrl(`/graph/${graphId}/schema`);
      const installButton = page.getByTestId('install-beads-bundle-btn');
      await installButton.waitForVisible();
      await installButton.click();
      await page.getByTestId('beads-bundle-installed').waitForVisible();

      // 2. Open Kanban view and pour feature formula
      await page.getByTestId('beads-kanban-link').click();
      await page.waitForUrl(`/graph/${graphId}/view/${BEADS_IDS.VIEW_KANBAN}`);
      await page.getByTestId('beads-formula-var-input').fill('Release Train');
      await page.getByTestId('beads-pour-btn').click();
      await page.locator('text=Design Release Train').waitForVisible();

      // 3. Claim first step on Kanban board
      const openColumn = page.getByTestId('kanban-column-open');
      await openColumn.getByRole('button', { name: 'Claim' }).first().click();
      const inProgressColumn = page.getByTestId('kanban-column-in_progress');
      await inProgressColumn.locator('text=Design Release Train').waitForVisible();

      // 4. Open Dependency view and verify SVG graph + edge nodes render
      await page.getByRole('link', { name: 'Beads Dependencies' }).click();
      await page.waitForUrl(`/graph/${graphId}/view/${BEADS_IDS.VIEW_DEPENDENCIES}`);
      await page.getByTestId('dependency-graph-svg').waitForVisible();
      await page.locator('text=Design Release Train').waitForVisible();
      expect(true).toBe(true);
    });
  }, 60_000);
});

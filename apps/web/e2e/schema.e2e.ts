import { describe, test } from 'bun:test';
import { runWithPage } from './webview-harness';

describe('schema authoring', () => {
  test('creates a namespace, NodeType, and PropertyType, references it, and blocks restricted-namespace writes', async () => {
    await runWithPage(async (page) => {
      // 1. Create a fresh graph and open it.
      await page.goto('/');
      await page.setDialogHandler({ promptText: 'E2E Schema Test Graph', acceptConfirm: true });
      await page.getByRole('button', { name: 'Create Graph' }).click();
      const graphCard = page.locator('text=E2E Schema Test Graph');
      await graphCard.waitForVisible();
      await graphCard.click();
      await page.waitForUrl(/\/graph\/[a-f0-9-]+/);

      // 2. Navigate to the Schema section.
      await page.getByRole('link', { name: 'Schema' }).click();
      await page.waitForUrl(/\/graph\/[a-f0-9-]+\/schema$/);
      await page.getByRole('heading', { name: 'Schema' }).waitForVisible();
      await page.locator('a', { hasText: 'system' }).waitForVisible();

      // 3. Create a namespace with a custom kind.
      await page.getByLabel('Name').fill('e2e-schema');
      await page.getByLabel('Kind').selectOption({ label: 'Custom…' });
      await page.getByPlaceholder('kind value').fill('e2e-kind');
      await page.getByRole('button', { name: 'Create namespace' }).click();
      const namespaceLink = page.locator('a').filter({ hasText: 'e2e-schema' });
      await namespaceLink.waitForVisible();

      // 4. Open the new namespace.
      await namespaceLink.click();
      await page.waitForUrl(/\/graph\/[a-f0-9-]+\/schema\/e2e-schema$/);
      await page.getByRole('heading', { name: 'e2e-schema' }).waitForVisible();

      // 5. Create a NodeType with no properties yet.
      const nodeTypeForm = page.locator('form', {
        has: page.getByRole('heading', { name: 'New NodeType' }),
      });
      await nodeTypeForm.getByLabel('Name').fill('Task');
      await nodeTypeForm.getByRole('button', { name: 'Create NodeType' }).click();
      await page.locator('li', { hasText: 'Task' }).waitForVisible();

      // 6. Create a PropertyType.
      const propertyTypeForm = page.locator('form', {
        has: page.getByRole('heading', { name: 'New PropertyType' }),
      });
      await propertyTypeForm.getByLabel('Name').fill('priority');
      await propertyTypeForm.getByLabel('Value kind').selectOption('number');
      await propertyTypeForm.getByRole('button', { name: 'Create PropertyType' }).click();
      await page.locator('li', { hasText: 'priority' }).waitForVisible();

      // 7. Create a second NodeType that references the new PropertyType.
      await nodeTypeForm.getByLabel('Name').fill('Project');
      await nodeTypeForm.getByRole('button', { name: 'Reference PropertyType' }).click();
      await nodeTypeForm
        .locator('option', { hasText: 'e2e-schema/priority (number)' })
        .waitForAttached();
      await nodeTypeForm.getByRole('button', { name: 'Create NodeType' }).click();
      const projectItem = page.locator('li', { hasText: 'Project' });
      await projectItem.waitForVisible();
      await projectItem.waitForText('1 property');

      // 8. Navigate to the restricted `system` namespace and confirm writes are blocked.
      await page.getByRole('button', { name: 'Namespaces' }).click();
      await page.waitForUrl(/\/graph\/[a-f0-9-]+\/schema$/);
      await page.locator('a', { hasText: 'system' }).click();
      await page.waitForUrl(/\/graph\/[a-f0-9-]+\/schema\/system$/);
      await page.getByText("new definitions can't be created here").waitForVisible();

      const restrictedNodeTypeForm = page.locator('form', {
        has: page.getByRole('heading', { name: 'New NodeType' }),
      });
      await restrictedNodeTypeForm.getByLabel('Name').fill('ShouldNotExist');
      await restrictedNodeTypeForm.getByRole('button', { name: 'Create NodeType' }).click();
      await restrictedNodeTypeForm.getByText(/restricted/i).waitForVisible();
      await page.locator('li', { hasText: 'ShouldNotExist' }).waitForCount(0);

      // 9. Clean up: delete the test graph.
      await page.getByRole('link', { name: 'Database' }).click();
      await page.waitForUrl('/');
      const card = page.locator('.group', { hasText: 'E2E Schema Test Graph' });
      await card.hover();
      await card.getByRole('button').click();
      await page.locator('text=E2E Schema Test Graph').waitForCount(0);
    });
  }, 60_000);
});

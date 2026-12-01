import { describe, expect, test } from 'bun:test';
import { type InlinePropertyOptions } from './test-helpers';
import { runWithPage, type WebViewLocator, type WebViewPage } from './webview-harness';

async function createAndOpenGraph(page: WebViewPage): Promise<void> {
  // 1. Create a fresh graph and open it.
  await page.goto('/');
  await page.setDialogHandler({
    promptText: 'Domain Content Types E2E Graph',
    acceptConfirm: true,
  });
  await page.getByRole('button', { name: 'Create Graph' }).click();
  const graphCard = page.locator('text=Domain Content Types E2E Graph');
  await graphCard.waitForVisible();
  await graphCard.click();
  await page.waitForUrl(/\/graph\/[a-f0-9-]+/);
}

async function createNamespacesAndStatusPropertyType(page: WebViewPage): Promise<void> {
  // 2. Navigate to the Schema section and create the `tasks` and `contacts` namespaces.
  await page.getByRole('link', { name: 'Schema' }).click();
  await page.waitForUrl(/\/graph\/[a-f0-9-]+\/schema$/);

  // Create the tasks namespace
  await page.getByLabel('Name').fill('tasks');
  await page.getByLabel('Kind').selectOption('user');
  await page.getByRole('button', { name: 'Create namespace' }).click();

  const tasksLink = page
    .locator('a')
    .filter({ has: page.getByRole('heading', { name: 'tasks', exact: true }) });
  await tasksLink.waitForVisible();

  // Create the contacts namespace
  await page.getByLabel('Name').fill('contacts');
  await page.getByLabel('Kind').selectOption('user');
  await page.getByRole('button', { name: 'Create namespace' }).click();

  const contactsLink = page
    .locator('a')
    .filter({ has: page.getByRole('heading', { name: 'contacts', exact: true }) });
  await contactsLink.waitForVisible();

  // 3. Open the `tasks` namespace.
  await tasksLink.click();
  await page.waitForUrl(/\/graph\/[a-f0-9-]+\/schema\/tasks$/);
  await page.getByRole('heading', { name: 'tasks' }).waitForVisible();

  // 4. Create the shared `status` PropertyType.
  const propertyTypeForm = page.locator('form', {
    has: page.getByRole('heading', { name: 'New PropertyType' }),
  });
  await propertyTypeForm.getByLabel('Name').fill('status');
  await propertyTypeForm.getByLabel('Value kind').selectOption('text');
  await propertyTypeForm.getByRole('button', { name: 'Create PropertyType' }).click();
  await page.locator('li', { hasText: 'status' }).waitForVisible();
}

async function addInlineProperty(
  form: WebViewLocator,
  name: string,
  options: InlinePropertyOptions = {},
): Promise<void> {
  await form.getByRole('button', { name: 'Inline property' }).click();
  const row = form.locator('div.border.rounded-md.bg-gray-50').last();
  await row.getByPlaceholder('Property name').fill(name);
  if (options.required) {
    await row.getByLabel('Required').check();
  }
  if (options.valueKind) {
    await row.locator('select').selectOption(options.valueKind);
  }
}

async function addStatusPropertyReference(form: WebViewLocator): Promise<void> {
  const label = 'tasks/status (text)';
  await form.getByRole('button', { name: 'Reference PropertyType' }).click();
  await form.locator('option', { hasText: label }).waitForAttached();
  await form
    .locator('div.border.rounded-md.bg-gray-50')
    .last()
    .locator('select')
    .selectOption({ label });
}

async function createNodeTypes(page: WebViewPage): Promise<void> {
  // 5. Create the Project and Task NodeTypes inside the tasks namespace.
  const nodeTypeForm = page.locator('form', {
    has: page.getByRole('heading', { name: 'New NodeType' }),
  });

  await nodeTypeForm.getByLabel('Name').fill('Project');
  await addInlineProperty(nodeTypeForm, 'name', { required: true });
  await addInlineProperty(nodeTypeForm, 'description');
  await addStatusPropertyReference(nodeTypeForm);
  await nodeTypeForm.getByRole('button', { name: 'Create NodeType' }).click();
  const projectItem = page.locator('li', { hasText: 'Project' });
  await projectItem.waitForVisible();
  await projectItem.waitForText('3 properties');

  await nodeTypeForm.getByLabel('Name').fill('Task');
  await addInlineProperty(nodeTypeForm, 'title', { required: true });
  await addInlineProperty(nodeTypeForm, 'priority', { valueKind: 'number' });
  await addInlineProperty(nodeTypeForm, 'dueDate', { valueKind: 'plain-date' });
  await addInlineProperty(nodeTypeForm, 'description');
  await addStatusPropertyReference(nodeTypeForm);
  await nodeTypeForm.getByRole('button', { name: 'Create NodeType' }).click();
  const taskItem = page.locator('li', { hasText: 'Task' });
  await taskItem.waitForVisible();
  await taskItem.waitForText('5 properties');

  // 6. Navigate to contacts namespace and create Person NodeType.
  await page.getByRole('link', { name: 'Schema' }).click();
  await page.waitForUrl(/\/graph\/[a-f0-9-]+\/schema$/);
  await page
    .locator('a')
    .filter({ has: page.getByRole('heading', { name: 'contacts', exact: true }) })
    .click();
  await page.waitForUrl(/\/graph\/[a-f0-9-]+\/schema\/contacts$/);

  await nodeTypeForm.getByLabel('Name').fill('Person');
  await addInlineProperty(nodeTypeForm, 'name', { required: true });
  await addInlineProperty(nodeTypeForm, 'email');
  await nodeTypeForm.getByRole('button', { name: 'Create NodeType' }).click();
  const personItem = page.locator('li', { hasText: 'Person' });
  await personItem.waitForVisible();
  await personItem.waitForText('2 properties');
}

async function createEdgeTypes(page: WebViewPage): Promise<void> {
  // 7. Navigate back to tasks namespace to create EdgeTypes.
  await page.getByRole('link', { name: 'Schema' }).click();
  await page.waitForUrl(/\/graph\/[a-f0-9-]+\/schema$/);
  await page
    .locator('a')
    .filter({ has: page.getByRole('heading', { name: 'tasks', exact: true }) })
    .click();
  await page.waitForUrl(/\/graph\/[a-f0-9-]+\/schema\/tasks$/);

  const edgeTypeForm = page.locator('form', {
    has: page.getByRole('heading', { name: 'New EdgeType' }),
  });
  const sourceTypesBox = edgeTypeForm.locator('div.max-h-32').first();
  const targetTypesBox = edgeTypeForm.locator('div.max-h-32').nth(1);

  // 8. Create the belongs_to EdgeType: tasks/Task -> tasks/Project.
  await edgeTypeForm.getByLabel('Name', { exact: true }).fill('belongs_to');
  await sourceTypesBox.getByLabel('tasks/Task').check();
  await targetTypesBox.getByLabel('tasks/Project').check();
  await edgeTypeForm.getByRole('button', { name: 'Create EdgeType' }).click();
  const belongsToItem = page.locator('li', { hasText: 'belongs_to' });
  await belongsToItem.waitForVisible();
  const monoText = await belongsToItem.locator('p.font-mono').textContent();
  expect(monoText ?? '').not.toContain('any -> any');

  // 9. Create the assigned_to EdgeType: tasks/Task -> any (loose coupling).
  await edgeTypeForm.getByLabel('Name', { exact: true }).fill('assigned_to');
  await sourceTypesBox.getByLabel('tasks/Task').check();
  await edgeTypeForm.getByRole('button', { name: 'Create EdgeType' }).click();
  await page.locator('li', { hasText: 'assigned_to' }).waitForVisible();
}

async function instantiateTaskNode(page: WebViewPage): Promise<void> {
  // 10. Instantiate a real Task node via the New Node dialog.
  await page.getByRole('button', { name: 'New Node' }).click();
  const newNodeDialog = page.getByRole('dialog');
  await newNodeDialog.locator('select').selectOption({ label: 'Task' });
  await newNodeDialog.getByLabel('title *').fill('Write the domain content types e2e test');
  await newNodeDialog.getByLabel('status').waitForVisible();
  await newNodeDialog.getByLabel('priority').waitForVisible();
  await newNodeDialog.getByLabel('dueDate').waitForVisible();
  await newNodeDialog.getByLabel('description').waitForVisible();
  await newNodeDialog.getByRole('button', { name: 'Create' }).click();
  await page.waitForUrl(/\/graph\/[a-f0-9-]+\/node\/[a-f0-9-]+/);
}

async function cleanUpGraph(page: WebViewPage): Promise<void> {
  // 11. Clean up: delete the test graph.
  await page.getByRole('link', { name: 'Database' }).click();
  await page.waitForUrl('/');
  const card = page.locator('.group', { hasText: 'Domain Content Types E2E Graph' });
  await card.hover();
  await card.getByRole('button').click();
  await page.locator('text=Domain Content Types E2E Graph').waitForCount(0);
}

describe('domain content types (canopy-goi)', () => {
  test('dogfoods the Schema UI to author Task/Project/Person and instantiate a Task', async () => {
    await runWithPage(async (page) => {
      await createAndOpenGraph(page);
      await createNamespacesAndStatusPropertyType(page);
      await createNodeTypes(page);
      await createEdgeTypes(page);
      await instantiateTaskNode(page);
      await cleanUpGraph(page);
    });
  }, 60_000);
});

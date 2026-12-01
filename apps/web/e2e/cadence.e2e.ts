import { describe, expect, test } from 'bun:test';
import { type InlinePropertyOptions } from './test-helpers';
import { runWithPage, type WebViewLocator, type WebViewPage } from './webview-harness';

async function createAndOpenGraph(page: WebViewPage): Promise<void> {
  // 1. Create a fresh graph and open it.
  await page.goto('/');
  await page.setDialogHandler({ promptText: 'Cadence E2E Graph', acceptConfirm: true });
  await page.getByRole('button', { name: 'Create Graph' }).click();
  const graphCard = page.locator('text=Cadence E2E Graph');
  await graphCard.waitForVisible();
  await graphCard.click();
  await page.waitForUrl(/\/graph\/[a-f0-9-]+/);
}

async function createCadenceNamespace(page: WebViewPage): Promise<void> {
  // 2. Navigate to the Schema section and create the `cadence` namespace.
  await page.getByRole('link', { name: 'Schema' }).click();
  await page.waitForUrl(/\/graph\/[a-f0-9-]+\/schema$/);
  await page.getByLabel('Name').fill('cadence');
  await page.getByLabel('Kind').selectOption('user');
  await page.getByRole('button', { name: 'Create namespace' }).click();
  // Scoped to the exact "cadence" heading rather than a substring match on the
  // whole card -- domain-content-types.e2e.ts needed this fix for "content"
  // since bootstrap's default namespace descriptions ("Default namespace for
  // user-created content.", "Namespace for content imported from external
  // sources.") both contain that substring.
  const namespaceLink = page
    .locator('a')
    .filter({ has: page.getByRole('heading', { name: 'cadence', exact: true }) });
  await namespaceLink.waitForVisible();

  // 3. Open the `cadence` namespace.
  await namespaceLink.click();
  await page.waitForUrl(/\/graph\/[a-f0-9-]+\/schema\/cadence$/);
  await page.getByRole('heading', { name: 'cadence' }).waitForVisible();
}

// Shared by createNodeTypes below: each NodeType form submission adds one or more
// inline property rows, each requiring the same click-then-fill sequence.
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

async function createNodeTypes(page: WebViewPage): Promise<void> {
  const nodeTypeForm = page.locator('form', {
    has: page.getByRole('heading', { name: 'New NodeType' }),
  });

  // 4. Create the Cadence NodeType: name, rrule, phases (all required, inline
  //    text -- rrule is an RRULE string, phases a JSON-encoded {name,minutes}[]).
  await nodeTypeForm.getByLabel('Name').fill('Cadence');
  await addInlineProperty(nodeTypeForm, 'name', { required: true });
  await addInlineProperty(nodeTypeForm, 'rrule', { required: true });
  await addInlineProperty(nodeTypeForm, 'phases', { required: true });
  await nodeTypeForm.getByRole('button', { name: 'Create NodeType' }).click();
  const cadenceItem = page.locator('li', { hasText: 'Cadence' });
  await cadenceItem.waitForVisible();
  await cadenceItem.waitForText('3 properties');

  // 5. Create the CadenceAction NodeType: actionKind (required, free-form
  //    text), target (optional, reference), description (optional, text).
  await nodeTypeForm.getByLabel('Name').fill('CadenceAction');
  await addInlineProperty(nodeTypeForm, 'actionKind', { required: true });
  await addInlineProperty(nodeTypeForm, 'target', { valueKind: 'reference' });
  await addInlineProperty(nodeTypeForm, 'description');
  await nodeTypeForm.getByRole('button', { name: 'Create NodeType' }).click();
  const cadenceActionItem = page.locator('li', { hasText: 'CadenceAction' });
  await cadenceActionItem.waitForVisible();
  await cadenceActionItem.waitForText('3 properties');
}

async function createTriggersEdgeType(page: WebViewPage): Promise<void> {
  const edgeTypeForm = page.locator('form', {
    has: page.getByRole('heading', { name: 'New EdgeType' }),
  });
  const sourceTypesBox = edgeTypeForm.locator('div.max-h-32').first();
  const targetTypesBox = edgeTypeForm.locator('div.max-h-32').nth(1);

  // 6. Create the triggers EdgeType: Cadence -> CadenceAction.
  await edgeTypeForm.getByLabel('Name', { exact: true }).fill('triggers');
  await sourceTypesBox.getByLabel('cadence/Cadence', { exact: true }).check();
  await targetTypesBox.getByLabel('cadence/CadenceAction', { exact: true }).check();
  await edgeTypeForm.getByRole('button', { name: 'Create EdgeType' }).click();
  const triggersItem = page.locator('li', { hasText: 'triggers' });
  await triggersItem.waitForVisible();
  const monoText = await triggersItem.locator('p.font-mono').textContent();
  expect(monoText ?? '').not.toContain('any -> any');
}

async function instantiateCadenceNodes(page: WebViewPage): Promise<void> {
  // 7. Instantiate a real Cadence node via the New Node dialog.
  await page.getByRole('button', { name: 'New Node' }).click();
  const newCadenceDialog = page.getByRole('dialog');
  await newCadenceDialog.locator('select').selectOption({ label: 'Cadence' });
  await newCadenceDialog.getByLabel('name *').fill('Pomodoro');
  await newCadenceDialog.getByLabel('rrule *').fill('FREQ=DAILY;COUNT=4');
  await newCadenceDialog
    .getByLabel('phases *')
    .fill('[{"name":"work","minutes":25},{"name":"break","minutes":5}]');
  await newCadenceDialog.getByRole('button', { name: 'Create' }).click();
  await page.waitForUrl(/\/graph\/[a-f0-9-]+\/node\/[a-f0-9-]+/);

  const currentUrl = await page.currentUrl();
  const cadenceNodeUrlMatch = /\/node\/([a-f0-9-]+)$/.exec(currentUrl);
  if (!cadenceNodeUrlMatch) {
    throw new Error(`Could not extract Cadence node ID from URL: ${currentUrl}`);
  }
  const cadenceNodeId = cadenceNodeUrlMatch[1];
  if (cadenceNodeId === undefined) {
    throw new Error('Cadence node ID match group was undefined');
  }

  // 8. Instantiate a real CadenceAction node whose `target` points at the
  //    Cadence node above.
  await page.getByRole('button', { name: 'New Node' }).click();
  const newActionDialog = page.getByRole('dialog');
  await newActionDialog.locator('select').selectOption({ label: 'CadenceAction' });
  await newActionDialog.getByLabel('actionKind *').fill('rerun-query');
  await newActionDialog.getByLabel('target').waitForVisible();
  await newActionDialog.getByLabel('target').fill(cadenceNodeId);
  await newActionDialog.getByLabel('description').waitForVisible();
  await newActionDialog.getByRole('button', { name: 'Create' }).click();
  await page.waitForUrl(/\/graph\/[a-f0-9-]+\/node\/[a-f0-9-]+/);

  await page.locator('[data-node-id]').waitForText(cadenceNodeId);
}

async function cleanUpGraph(page: WebViewPage): Promise<void> {
  // 9. Clean up: delete the test graph.
  await page.getByRole('link', { name: 'Database' }).click();
  await page.waitForUrl('/');
  const card = page.locator('.group', { hasText: 'Cadence E2E Graph' });
  await card.hover();
  await card.getByRole('button').click();
  await page.locator('text=Cadence E2E Graph').waitForCount(0);
}

describe('cadence domain content type (canopy-ayv)', () => {
  test('dogfoods the Schema UI to author Cadence/CadenceAction and instantiate them', async () => {
    await runWithPage(async (page) => {
      await createAndOpenGraph(page);
      await createCadenceNamespace(page);
      await createNodeTypes(page);
      await createTriggersEdgeType(page);
      await instantiateCadenceNodes(page);
      await cleanUpGraph(page);
    });
  }, 60_000);
});

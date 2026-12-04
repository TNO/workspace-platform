import { test, expect } from './fixtures.js';

test('independent editing sessions protect a document until each is explicitly released', async ({ workspace }) => {
  const first = await workspace.openEditor('editor');
  const second = await workspace.openEditor('editor');
  await expect(first.getByText('This editing session protects the server document', { exact: false })).toBeVisible();
  await expect(second.getByRole('button', { name: 'Release this protection' })).toHaveCount(0);
  await first.getByRole('button', { name: 'Refresh workspace', exact: true }).click();
  await expect(first.locator('#document-json')).toBeEditable();
  const screenshot = test.info().outputPath('editing-protection.png');
  await second.locator('.editor').screenshot({ path: screenshot });
  await test.info().attach('Editing protection', { path: screenshot, contentType: 'image/png' });
  const privacy = `/admin/workspaces/${workspace.workspaceId}/privacy`;
  await workspace.request(privacy, 'owner', 'PUT', {
    version: 0, retentionDays: 30, purgeAfterDays: 1, legalHold: false,
  });
  workspace.advanceServerTime(31 * 86_400_000);
  const run = () => workspace.request<{ candidates: unknown[] }>(`${privacy}/retention`, 'owner', 'POST', {
    policyVersion: 1, confirmWorkspaceId: workspace.workspaceId,
  });
  expect((await run()).candidates).toEqual([]);
  await first.getByRole('button', { name: 'Finish editing and release protection' }).click();
  await expect(first.locator('#document-json')).not.toBeEditable();
  expect((await run()).candidates).toEqual([]);
  await second.getByRole('button', { name: 'Finish editing and release protection' }).click();
  expect((await run()).candidates).toHaveLength(1);
});

test('an operator clearing a hold preserves unsaved text and stops editing when detected', async ({ workspace }) => {
  const page = await workspace.openEditor('editor');
  await page.locator('#document-json').fill('{"unsaved": true}');
  const holds = await workspace.request<Array<{ id: string }>>(
    `/admin/workspaces/${workspace.workspaceId}/privacy/editing-holds`);
  await workspace.request(`/admin/workspaces/${workspace.workspaceId}/privacy/editing-holds/${holds[0].id}`, 'owner', 'DELETE');
  const check = page.waitForResponse(response => response.url().includes('/editing-holds') && response.request().method() === 'GET');
  await page.clock.runFor(20_000);
  await check;
  await expect(page.getByText('Your editing protection was removed.', { exact: false })).toBeVisible();
  await expect(page.locator('#document-json')).toHaveValue('{"unsaved": true}');
  await expect(page.locator('#document-json')).not.toBeEditable();
  await page.getByRole('button', { name: 'Start editing', exact: true }).click();
  await expect(page.locator('#document-json')).toBeEditable();
  await expect(page.locator('#document-json')).toHaveValue('{"unsaved": true}');
});

test('editing protection survives closing the browser', async ({ workspace }) => {
  const page = await workspace.openEditor('editor');
  await page.context().close();
  const privacy = `/admin/workspaces/${workspace.workspaceId}/privacy`;
  await workspace.request(privacy, 'owner', 'PUT', {
    version: 0, retentionDays: 30, purgeAfterDays: 1, legalHold: false,
  });
  workspace.advanceServerTime(31 * 86_400_000);
  const run = () => workspace.request<{ candidates: unknown[] }>(`${privacy}/retention`, 'owner', 'POST', {
    policyVersion: 1, confirmWorkspaceId: workspace.workspaceId,
  });
  expect((await run()).candidates).toEqual([]);
  const holds = await workspace.request<Array<{ id: string }>>(`${privacy}/editing-holds`);
  expect(holds).toHaveLength(1);
  await workspace.request(`${privacy}/editing-holds/${holds[0].id}`, 'owner', 'DELETE');
  expect((await run()).candidates).toHaveLength(1);
});

test('a privacy operator can identify and clear an abandoned protection', async ({ workspace }) => {
  await workspace.openEditor('editor');
  const page = await workspace.openEditor('owner');
  await page.locator('nav.actions').getByRole('link', { name: 'Administration', exact: true }).click();
  await page.getByRole('button', { name: 'Manage members', exact: true }).click();
  await page.getByRole('tab', { name: 'Privacy and retention', exact: true }).click();
  await page.getByRole('button', { name: 'Load editing protections' }).click();
  const hold = page.getByRole('listitem').filter({ has: page.getByText('editor', { exact: true }) });
  const identities = page.getByText('Editor identity', { exact: true });
  await expect(identities).toHaveCount(2);
  for (const identity of await identities.all()) await identity.click();
  await expect(hold).toHaveCount(1);
  page.once('dialog', dialog => dialog.accept());
  await hold.getByRole('button', { name: 'Clear editing protection' }).click();
  await expect(hold).toHaveCount(0);
});

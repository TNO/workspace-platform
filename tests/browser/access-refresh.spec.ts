import { test, expect } from './fixtures.js';

test('edits started during an in-flight refresh are not replaced by its snapshot', async ({ workspace }) => {
  const page = await workspace.openEditor('editor');
  const local = JSON.stringify({ title: 'Shared draft', notes: 'typed during refresh' });
  let release!: () => void;
  const held = new Promise<void>(resolve => { release = resolve; });
  await page.route(`**/api/v1${workspace.workspacePath}/documents`, async route => {
    await held;
    await route.fallback();
  });
  const loading = page.waitForRequest(`**/api/v1${workspace.workspacePath}/documents`);
  try {
    await page.getByRole('button', { name: 'Refresh workspace', exact: true }).click();
    await loading;
    await page.locator('#document-json').fill(local);
  } finally {
    release();
  }
  await expect(page.getByRole('status')).toContainText('Workspace access and roles refreshed.');
  await expect(page.locator('#document-json')).toHaveValue(local);
  await expect(page.getByRole('button', { name: 'Save draft', exact: true })).toBeEnabled();
  expect(await workspace.read()).toMatchObject({ revision: 1, content: { notes: 'original' } });
});

test('a denied save marks the snapshot stale immediately and preserves the local draft', async ({ workspace }) => {
  const page = await workspace.openEditor('editor');
  const local = JSON.stringify({ title: 'Shared draft', notes: 'local work' });
  await page.locator('#document-json').fill(local);
  await workspace.grant('edit', false);
  await page.getByRole('button', { name: 'Save draft', exact: true }).click();
  await expect(page.getByText('This workspace snapshot is stale.', { exact: false })).toBeVisible();
  await expect(page.locator('#document-json')).toHaveValue(local);
  await expect(page.getByRole('button', { name: 'Save draft', exact: true })).toBeDisabled();
  expect(await workspace.read()).toMatchObject({ revision: 1, content: { notes: 'original' } });
  await workspace.grant('edit', true);
  await page.getByRole('button', { name: 'Refresh workspace', exact: true }).click();
  await expect(page.getByText('This workspace snapshot is stale.', { exact: false })).not.toBeVisible();
  await expect(page.locator('#document-json')).toHaveValue(local);
  await page.getByRole('button', { name: 'Save draft', exact: true }).click();
  await expect(page.getByText('No unsaved edits', { exact: true })).toBeVisible();
  expect(await workspace.read()).toMatchObject({ revision: 2, content: { notes: 'local work' } });
});

test('access lost while fetching a conflicting revision cannot leave saving enabled', async ({ workspace }) => {
  const page = await workspace.openEditor('editor');
  const local = JSON.stringify({ title: 'Shared draft', notes: 'local work' });
  await page.locator('#document-json').fill(local);
  await workspace.save(1, 'server second');
  await page.route(`**/api/v1${workspace.documentPath}?visibility=draft`, async route => {
    await workspace.grant('edit', false);
    await route.fallback();
  });
  await page.getByRole('button', { name: 'Save draft', exact: true }).click();
  await expect(page.getByText('This workspace snapshot is stale.', { exact: false })).toBeVisible();
  await expect(page.locator('#document-json')).toHaveValue(local);
  await expect(page.getByRole('button', { name: 'Save draft', exact: true })).toBeDisabled();
  await expect(page.getByRole('alert').filter({ hasText: 'Could not load the newer revision.' })).toContainText('Refresh workspace access');
  expect(await workspace.read()).toMatchObject({ revision: 2, content: { notes: 'server second' } });
});

test('polling marks a changed grant stale and refresh preserves edits in read-only mode with current roles', async ({ workspace }) => {
  const page = await workspace.openEditor('editor');
  const local = JSON.stringify({ title: 'Shared draft', notes: 'local work' });
  await page.locator('#document-json').fill(local);
  await workspace.grant('edit', false);
  await workspace.grant('read', true);
  await workspace.request(`${workspace.workspacePath}/members/editor`, 'owner', 'PUT', {
    issuer: 'https://identity.example.test/', role: 'member',
  });
  const poll = page.waitForResponse(response => response.url().includes('/sync?cursor='));
  await page.clock.runFor(20_000);
  await poll;
  await expect(page.getByText('This workspace snapshot is stale.', { exact: false })).toBeVisible();
  await expect(page.locator('#document-json')).toHaveValue(local);
  await expect(page.getByRole('button', { name: 'Save draft', exact: true })).toBeDisabled();
  await page.getByRole('button', { name: 'Refresh workspace', exact: true }).click();
  await expect(page.getByText('This workspace snapshot is stale.', { exact: false })).not.toBeVisible();
  await expect(page.locator('.workspace-list')).toContainText('member');
  await expect(page.locator('.document-list')).toContainText('Draft (read-only)');
  await expect(page.locator('#document-json')).toHaveValue(local);
  await expect(page.locator('#document-json')).not.toBeEditable();
  await expect(page.getByRole('button', { name: 'Save draft', exact: true })).toHaveCount(0);
  expect(await workspace.read()).toMatchObject({ revision: 1, content: { notes: 'original' } });
});

for (const dirty of [false, true]) {
  test(`membership removal ${dirty ? 'preserves unsaved edits for copying' : 'clears a clean private snapshot'}`, async ({ workspace }) => {
    const page = await workspace.openEditor('editor');
    const local = JSON.stringify({ title: 'Shared draft', notes: 'local work' });
    if (dirty) await page.locator('#document-json').fill(local);
    await workspace.request(`${workspace.workspacePath}/members/editor`, 'owner', 'PUT', {
      issuer: 'https://identity.example.test/', role: null,
    });
    const poll = page.waitForResponse(response => response.url().includes('/sync?cursor='));
    await page.clock.runFor(20_000);
    await poll;
    await expect(page.getByText('This workspace snapshot is stale.', { exact: false })).toBeVisible();
    await expect(page.locator('.document-list')).toHaveCount(0);
    await page.getByRole('button', { name: 'Refresh workspace', exact: true }).click();
    await expect(page.getByRole('alert').filter({ hasText: 'Workspace access was removed.' })).toBeVisible();
    await expect(page.getByRole('heading', { name: 'Your workspace roles', exact: true })
      .locator('..').getByRole('button', { name: 'Concurrent editing', exact: true })).toHaveCount(0);
    if (dirty) {
      await expect(page.locator('#document-json')).toHaveValue(local);
      await expect(page.getByRole('button', { name: 'Save draft', exact: true })).toBeDisabled();
    } else {
      await expect(page.locator('.editor')).toHaveCount(0);
    }
    expect(await workspace.read()).toMatchObject({ revision: 1, content: { notes: 'original' } });
  });
}

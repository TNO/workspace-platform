import { test, expect } from './fixtures.js';
import { readFile } from 'node:fs/promises';
import type { PersonalDataExport } from '../../packages/storage-contract/src/index.js';

test('workspace managers create and revoke invitations without retaining the one-time token', async ({ workspace }) => {
  const page = await workspace.openEditor('owner');
  await page.locator('nav.actions').getByRole('link', { name: 'Administration', exact: true }).click();
  await page.getByRole('button', { name: 'Manage members', exact: true }).click();
  await page.getByRole('textbox', { name: 'Invitation email', exact: true }).fill('new-member@example.test');
  await page.getByRole('button', { name: 'Create invitation', exact: true }).click();
  const token = page.getByLabel('One-time invitation token', { exact: true });
  await expect(token).toBeVisible();
  expect((await token.textContent())?.length).toBeGreaterThan(32);
  await page.getByRole('button', { name: 'Dismiss invitation token', exact: true }).click();
  await expect(token).toHaveCount(0);
  await page.getByRole('button', { name: 'Revoke invitation', exact: true }).click();
  await expect(page.getByText('Expired / revoked', { exact: true })).toBeVisible();
  await page.getByRole('textbox', { name: 'Invitation email', exact: true }).fill('another-member@example.test');
  await page.getByRole('button', { name: 'Create invitation', exact: true }).click();
  await expect(token).toBeVisible();
  await page.getByRole('tab', { name: 'Invitations', exact: true }).focus();
  await page.keyboard.press('ArrowRight');
  await expect(page.getByRole('tab', { name: 'Directory and sharing', exact: true })).toBeFocused();
  await page.keyboard.press('Home');
  await expect(page.getByRole('tab', { name: 'Invitations', exact: true })).toBeFocused();
  await expect(token).toHaveCount(0);
});

test('configured privacy operators preview and explicitly confirm a bounded retention batch', async ({ workspace }, testInfo) => {
  const page = await workspace.openEditor('owner');
  await page.getByRole('button', { name: 'Finish editing and release protection' }).click();
  await page.locator('nav.actions').getByRole('link', { name: 'Administration', exact: true }).click();
  await page.getByRole('button', { name: 'Manage members', exact: true }).click();
  await page.getByRole('tab', { name: 'Privacy and retention', exact: true }).click();
  await page.getByRole('textbox', { name: 'Retention period (days)', exact: true }).fill('1');
  await page.getByRole('textbox', { name: 'Purge grace (days)', exact: true }).fill('7');
  await page.getByRole('button', { name: 'Save privacy policy', exact: true }).click();
  await expect(page.getByRole('status')).toContainText('No retention operation has run');
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth)).toBe(true);
  await page.locator('.workspace-tools').screenshot({ path: testInfo.outputPath('workspace-privacy.png'), animations: 'disabled' });
  workspace.advanceServerTime(2 * 86_400_000);
  await page.getByRole('button', { name: 'Preview retention batch', exact: true }).click();
  const execute = page.getByRole('button', { name: 'Run one retention batch', exact: true });
  await expect(execute).toBeDisabled();
  await page.getByRole('textbox', { name: 'Workspace ID confirmation', exact: true }).fill(workspace.workspaceId);
  await expect(execute).toBeEnabled();
  await execute.click();
  await expect(page.getByRole('status')).toContainText('Retention batch completed');
  await expect(workspace.read()).rejects.toThrow('404');
});

test('directory opt-in, share acceptance, independent forks and revocation work through administration', async ({ workspace }) => {
  const target = await workspace.request<{ id: string }>('/workspaces', 'owner', 'POST', { name: 'Recipient workspace' });
  await workspace.request(`/workspaces/${target.id}/directory`, 'owner', 'PUT', { listed: true });
  await workspace.request(`${workspace.documentPath}/publication`, 'owner', 'PUT', { revision: 1 });
  const page = await workspace.openEditor('owner');
  await page.locator('nav.actions').getByRole('link', { name: 'Administration', exact: true }).click();
  await page.getByRole('row').filter({ hasText: 'Concurrent editing' }).getByRole('button', { name: 'Manage members' }).click();
  await page.getByRole('tab', { name: 'Directory and sharing', exact: true }).click();
  await page.getByRole('button', { name: 'List workspace in directory', exact: true }).click();
  await expect(page.getByRole('status')).toContainText('Directory preference saved');
  await page.getByRole('combobox', { name: 'Partner workspace', exact: true }).click();
  await page.getByRole('combobox', { name: 'Partner workspace', exact: true }).press('ArrowDown');
  await page.getByRole('combobox', { name: 'Partner workspace', exact: true }).press('ArrowDown');
  await page.getByRole('combobox', { name: 'Partner workspace', exact: true }).press('Enter');
  await page.getByRole('textbox', { name: 'Published document ID', exact: true }).fill(workspace.documentPath.split('/').at(-1)!);
  await page.getByRole('combobox', { name: 'Fork permission', exact: true }).click();
  await page.getByRole('combobox', { name: 'Fork permission', exact: true }).press('ArrowDown');
  await page.getByRole('combobox', { name: 'Fork permission', exact: true }).press('ArrowDown');
  await page.getByRole('combobox', { name: 'Fork permission', exact: true }).press('Enter');
  await page.getByRole('button', { name: 'Offer published document', exact: true }).click();
  await expect(page.getByRole('status')).toContainText('Share offer created');
  await page.getByRole('row').filter({ hasText: 'Recipient workspace' }).getByRole('button', { name: 'Manage members' }).click();
  await page.getByRole('tab', { name: 'Directory and sharing', exact: true }).click();
  await page.getByRole('button', { name: 'Accept share', exact: true }).click();
  await page.getByRole('button', { name: 'Fork received document', exact: true }).click();
  await expect(page.getByRole('status')).toContainText('Independent draft created');
  await page.getByRole('button', { name: 'Revoke share', exact: true }).click();
  expect(await workspace.request(`/workspaces/${target.id}/received`)).toEqual([]);
  expect(await workspace.request<unknown[]>(`/workspaces/${target.id}/documents`)).toHaveLength(1);
});

test('accounts accept verified-email invitations and export only their own profile and membership metadata', async ({ workspace }) => {
  const target = await workspace.request<{ id: string }>('/workspaces', 'editor', 'POST', { name: 'Invited workspace' });
  const invitation = await workspace.request<{ id: string; token: string }>(`/workspaces/${target.id}/invitations`, 'editor', 'POST', {
    email: 'owner@example.test', role: 'member',
  });
  const page = await workspace.openEditor('owner');
  await page.locator('.account-menu summary').click();
  await page.getByRole('link', { name: 'Account details', exact: true }).click();
  await page.getByRole('textbox', { name: 'Invitation ID', exact: true }).fill(invitation.id);
  await page.getByLabel('Invitation token').fill(invitation.token);
  await page.getByRole('button', { name: 'Accept invitation', exact: true }).click();
  await expect(page.getByRole('link', { name: 'Invited workspace', exact: true })).toBeVisible();
  await expect(page.getByLabel('Invitation token')).toHaveValue('');
  const pending = page.waitForEvent('download');
  await page.getByRole('button', { name: 'Export my account metadata', exact: true }).click();
  const download = await pending;
  expect(download.suggestedFilename()).toBe('workspace-account.json');
  const file = await download.path();
  if (!file) throw new Error('Account export was not downloaded.');
  const contents = await readFile(file, 'utf8');
  const data = JSON.parse(contents) as PersonalDataExport;
  expect(data.account.verifiedEmail).toBe('owner@example.test');
  expect(data.workspaces).toHaveLength(2);
  expect(contents).not.toContain('editor@example.test');
  expect(contents).not.toContain('Shared draft');
});

test('operator-provided translations update shared labels and the document language', async ({ workspace }) => {
  workspace.configureUi('nl', { Administration: 'Beheer', 'Workspace settings': 'Werkruimte-instellingen', Invitations: 'Uitnodigingen' });
  const page = await workspace.openEditor('owner');
  await expect(page.locator('html')).toHaveAttribute('lang', 'nl');
  await page.locator('nav.actions').getByRole('link', { name: 'Beheer', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Beheer', exact: true, level: 2 })).toBeVisible();
  await page.getByRole('button', { name: 'Manage members', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Werkruimte-instellingen', exact: true })).toBeVisible();
  await expect(page.getByRole('heading', { name: 'Uitnodigingen', exact: true })).toBeVisible();
});

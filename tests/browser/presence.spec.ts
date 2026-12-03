import { test, expect } from './fixtures.js';

test('active-editor counts are advisory and do not lock saves or bypass conflicts', async ({ workspace }) => {
  const owner = await workspace.openEditor('owner');
  const editor = await workspace.openEditor('editor');
  const editorPresence = editor.waitForResponse(response => response.url().endsWith('/presence') && response.request().method() === 'GET');
  await editor.clock.runFor(20_000);
  await editorPresence;
  const ownerPresence = owner.waitForResponse(response => response.url().endsWith('/presence') && response.request().method() === 'GET');
  await owner.clock.runFor(20_000);
  await ownerPresence;
  await expect(owner.getByText('1 other active editor(s).', { exact: false })).toBeVisible();
  await expect(owner.getByText('Presence is advisory, expires after a minute, and never locks a document.', { exact: false })).toBeVisible();

  await owner.locator('#document-json').fill(JSON.stringify({ title: 'Shared draft', notes: 'owner save' }));
  await owner.getByRole('button', { name: 'Save draft', exact: true }).click();
  await expect(owner.getByText('No unsaved edits', { exact: true })).toBeVisible();
  expect(await workspace.read()).toMatchObject({ revision: 2, content: { notes: 'owner save' } });

  const local = JSON.stringify({ title: 'Shared draft', notes: 'editor save' });
  await editor.locator('#document-json').fill(local);
  await editor.getByRole('button', { name: 'Save draft', exact: true }).click();
  await expect(editor.getByRole('heading', { name: 'Newer server revision 2', exact: true })).toBeVisible();
  await expect(editor.locator('#document-json')).toHaveValue(local);
  expect(await workspace.read()).toMatchObject({ revision: 2, content: { notes: 'owner save' } });
});

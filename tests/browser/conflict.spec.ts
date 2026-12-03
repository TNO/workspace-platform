import { test, expect } from './fixtures.js';

test('keeping edits compares against the new server version even when local changes were undone during review', async ({ workspace }) => {
  const page = await workspace.openEditor('editor');
  const editor = page.locator('#document-json');
  const original = await editor.inputValue();
  await editor.fill(JSON.stringify({ title: 'Shared draft', notes: 'local work' }));
  await workspace.save(1, 'server second');
  const save = page.getByRole('button', { name: 'Save draft', exact: true });
  await save.click();
  await expect(page.getByRole('heading', { name: 'Newer server revision 2', exact: true })).toBeVisible();
  await editor.fill(original);
  await page.getByRole('button', { name: 'Keep my edits against this revision', exact: true }).click();
  await expect(save).toBeEnabled();
  expect((await workspace.read()).revision).toBe(2);
  await save.click();
  await expect(page.getByText('No unsaved edits', { exact: true })).toBeVisible();
  expect(await workspace.read()).toMatchObject({ revision: 3, content: { notes: 'original' } });
});

test('conflicts preserve local edits and both explicit resolutions retain revision checks', async ({ workspace }) => {
  const page = await workspace.openEditor('editor');
  const editor = page.locator('#document-json');
  const save = page.getByRole('button', { name: 'Save draft', exact: true });
  const local = JSON.stringify({ title: 'Shared draft', notes: 'local work' });
  await editor.fill(local);
  await workspace.save(1, 'server second');
  await save.click();
  await expect(page.getByRole('heading', { name: 'Newer server revision 2', exact: true })).toBeVisible();
  await expect(page.locator('.conflict pre')).toContainText('server second');
  await expect(editor).toHaveValue(local);
  await expect(save).toBeDisabled();
  expect((await workspace.read()).revision).toBe(2);
  const screenshot = test.info().outputPath('conflict.png');
  await page.locator('.editor').screenshot({ path: screenshot });
  await test.info().attach('Conflict comparison', { path: screenshot, contentType: 'image/png' });

  await page.getByRole('button', { name: 'Keep my edits against this revision', exact: true }).click();
  await expect(editor).toHaveValue(local);
  await expect(save).toBeEnabled();
  expect((await workspace.read()).revision).toBe(2);
  await workspace.save(2, 'server third');
  await save.click();
  await expect(page.getByRole('heading', { name: 'Newer server revision 3', exact: true })).toBeVisible();
  await expect(editor).toHaveValue(local);
  expect(await workspace.read()).toMatchObject({ revision: 3, content: { notes: 'server third' } });

  page.once('dialog', dialog => dialog.dismiss());
  await page.getByRole('button', { name: 'Discard my edits and use server version', exact: true }).click();
  await expect(editor).toHaveValue(local);
  await expect(page.locator('.conflict')).toBeVisible();
  page.once('dialog', dialog => dialog.accept());
  await page.getByRole('button', { name: 'Discard my edits and use server version', exact: true }).click();
  await expect(page.locator('.conflict')).not.toBeVisible();
  await expect.poll(async () => JSON.parse(await editor.inputValue())).toEqual({ title: 'Shared draft', notes: 'server third' });
  await expect(save).toBeDisabled();
  expect((await workspace.read()).revision).toBe(3);

  await editor.fill(local);
  await save.click();
  await expect(page.getByText('No unsaved edits', { exact: true })).toBeVisible();
  expect(await workspace.read()).toMatchObject({ revision: 4, content: { notes: 'local work' } });
});

test('edits typed while a save is in flight remain unsaved after that save finishes', async ({ workspace }) => {
  const page = await workspace.openEditor('editor');
  const editor = page.locator('#document-json');
  const submitted = JSON.stringify({ title: 'Shared draft', notes: 'submitted' });
  const continued = JSON.stringify({ title: 'Shared draft', notes: 'still typing' });
  await editor.fill(submitted);
  let release!: () => void;
  const held = new Promise<void>(resolve => { release = resolve; });
  let started!: () => void;
  const saving = new Promise<void>(resolve => { started = resolve; });
  await page.route(`**/api/v1${workspace.documentPath}`, async route => {
    if (route.request().method() !== 'PUT') return route.fallback();
    started();
    await held;
    await route.fallback();
  });
  try {
    await page.getByRole('button', { name: 'Save draft', exact: true }).click();
    await saving;
    await editor.fill(continued);
  } finally {
    release();
  }
  await expect(page.getByRole('status')).toHaveText('Draft saved.');
  await expect(editor).toHaveValue(continued);
  await expect(page.getByText('Unsaved edits', { exact: true })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Save draft', exact: true })).toBeEnabled();
  expect((await workspace.read()).content).toEqual({ title: 'Shared draft', notes: 'submitted' });
  await page.getByRole('button', { name: 'Save draft', exact: true }).click();
  await expect(page.getByText('No unsaved edits', { exact: true })).toBeVisible();
  expect(await workspace.read()).toMatchObject({ revision: 3, content: { notes: 'still typing' } });
});

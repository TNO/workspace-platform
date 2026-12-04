import { test, expect } from './fixtures.js';

test('comments are shown on the selected revision and cleared after access changes', async ({ workspace }) => {
  const page = await workspace.openEditor('editor');
  await expect(page.getByText('No comments on this page.')).toBeVisible();
  await page.getByLabel('Item reference (optional)').fill('item-1');
  await page.getByLabel('Comment', { exact: true }).fill('Please check this item.');
  await page.getByRole('button', { name: 'Add comment', exact: true }).click();
  await expect(page.locator('.comment-list')).toContainText('Please check this item.');
  await expect(page.locator('.comment-list')).toContainText('item-1');
  const screenshot = test.info().outputPath('comments.png');
  await page.locator('.comments').screenshot({ path: screenshot });
  await test.info().attach('Revision comments', { path: screenshot, contentType: 'image/png' });

  await workspace.grant('edit', false);
  const poll = page.waitForResponse(response => response.url().includes('/sync?cursor='));
  await page.clock.runFor(20_000);
  await poll;
  await expect(page.getByText('This workspace snapshot is stale.', { exact: false })).toBeVisible();
  await expect(page.locator('.comment-list')).toHaveCount(0);
});

test('saving a new revision does not show comments from the previous revision', async ({ workspace }) => {
  const page = await workspace.openEditor('editor');
  await page.getByLabel('Comment', { exact: true }).fill('Earlier revision.');
  await page.getByRole('button', { name: 'Add comment', exact: true }).click();
  await expect(page.locator('.comment-list')).toContainText('Earlier revision.');
  await page.locator('#document-json').fill(JSON.stringify({ title: 'Shared draft', notes: 'updated' }));
  await page.getByRole('button', { name: 'Save draft', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Comments on revision 2' })).toBeVisible();
  await expect(page.locator('.comment-list')).toHaveCount(0);
  await page.getByRole('button', { name: 'Refresh comments', exact: true }).click();
  await expect(page.getByText('No comments on this page.')).toBeVisible();
});

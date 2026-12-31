import { expect, test, type Page } from '@playwright/test';

const open = async (page: Page, notice: RegExp) => {
  await page.getByRole('list', { name: 'Notices' }).getByRole('link', { name: notice }).click();
  await expect(page.getByRole('heading', { level: 1, name: notice })).toBeVisible();
};

let problems: string[];
test.beforeEach(async ({ page }) => {
  problems = [];
  page.on('console', (m) => { if (m.type() === 'error') problems.push(m.text()); });
  page.on('pageerror', (e) => problems.push(e.message));
  await page.goto('/');
  await expect(page.getByRole('list', { name: 'Notices' }).getByRole('listitem')).toHaveCount(7);
});
test.afterEach(() => expect(problems, 'browser console errors (including blocked content)').toEqual([]));

test('opens without sign-in, says it is a demo, and shows the system status', async ({ page }) => {
  await expect(page.getByText('Interactive Demo Mode: pre-seeded notices, simulated Calendar sync, resets automatically')).toBeVisible();
  await page.getByText('Worker simulated').click();
  await expect(page.getByRole('row', { name: /Notice extraction/ })).toBeVisible();
});

test('shows the original next to grounded records and flags an ambiguous date', async ({ page }) => {
  await open(page, /OS assignment 3/);
  await expect(page.locator('iframe.viewer-frame')).toHaveAttribute('src', '/api/demo/files/ambiguous');
  await expect(page.getByRole('list', { name: 'Things to check' })).toContainText("could also be read as MM/DD");
  await page.getByText(/Where this came from/).click();
  await expect(page.getByText('Last date of submission: 04/05/2027 by 5:00 PM')).toBeVisible();

  await page.getByRole('main').getByRole('link', { name: 'Inbox' }).click();
  await open(page, /Assignment 2 notice/);
  const image = page.locator('img.viewer-img');
  await expect(image).toBeVisible();
  expect(await image.evaluate((i: HTMLImageElement) => i.naturalWidth)).toBeGreaterThan(300);
});

test('retries the failed notice once, however often the button is clicked', async ({ page }) => {
  const retries: string[] = [];
  page.on('request', (r) => { if (r.url().endsWith('/retry')) retries.push(r.url()); });
  await page.getByRole('link', { name: 'Failed / Needs Retry (1)' }).click();
  const row = page.getByRole('list', { name: 'Failed jobs' }).getByRole('listitem');
  await expect(row).toContainText('3 of 3 tries used');
  await row.getByRole('button', { name: 'Retry' }).dblclick();
  await expect(page.getByText('Nothing needs a retry.')).toBeVisible();
  expect(retries).toHaveLength(1);

  await page.getByRole('link', { name: 'All', exact: true }).click();
  const notice = page.getByRole('list', { name: 'Notices' }).getByRole('listitem').filter({ hasText: 'revised timetable' });
  await expect(notice).toContainText('4 to review');
});

test('says why a retry was refused, in the inbox and on the notice', async ({ page }) => {
  await page.route('**/api/jobs/*/retry', (r) => r.fulfill({ status: 409, json: { error: 'This job is already queued or running.' } }));
  const row = page.getByRole('list', { name: 'Notices' }).getByRole('listitem').filter({ hasText: 'revised timetable' });
  await row.getByRole('button', { name: 'Retry' }).click();
  await expect(row.getByRole('alert')).toHaveText('This job is already queued or running.');
  await expect(row.getByRole('button', { name: 'Retry' })).toBeEnabled();
  await page.reload();
  await open(page, /revised timetable/);
  await page.getByRole('button', { name: 'Retry this notice' }).click();
  await expect(page.getByText('This job is already queued or running.')).toBeVisible();
  problems = problems.filter((p) => !p.includes('409')); // the browser logs the refused request itself
});

test('shows the retry count while a job backs off', async ({ page }) => {
  await page.getByRole('button', { name: /first try times out/ }).click();
  const notice = page.getByRole('list', { name: 'Notices' }).getByRole('listitem').filter({ hasText: 'Two-page timetable' });
  await expect(notice.getByText('Retrying 2/3')).toBeVisible();
  await expect(notice).toContainText('6 to review');
});

test('approving a record and adding it to the calendar are two decisions; an outside edit becomes a conflict', async ({ page }) => {
  await open(page, /Lab viva/);
  const card = page.getByRole('article', { name: /Computer Networks lab viva/ });
  await expect(card.getByRole('button', { name: 'Add to Google Calendar' })).toHaveCount(0);
  await card.getByRole('button', { name: 'Approve', exact: true }).click();
  await card.getByRole('button', { name: 'Add to Google Calendar' }).click();
  await expect(card).toContainText('On your calendar');

  await card.getByRole('button', { name: /Simulate a change/ }).click();
  await expect(card).toContainText('was changed in the simulated calendar');
  await card.getByLabel('Location').fill('Room 310');
  await card.getByRole('button', { name: 'Save changes' }).click();
  await card.getByRole('button', { name: 'Update the calendar event' }).click();
  await expect(card).toContainText('Which version should win?');
  await card.getByRole('button', { name: 'Overwrite with this record' }).click();
  await expect(card).toContainText('On your calendar.');
});

test('starts a fresh workspace when the old one is gone', async ({ page }) => {
  await page.evaluate(() => sessionStorage.setItem('noticeflow-demo-session', 'expired'));
  await page.reload();
  await expect(page.getByRole('list', { name: 'Notices' }).getByRole('listitem')).toHaveCount(7);
  problems = problems.filter((p) => !p.includes('401')); // the browser logs the refused request itself
});

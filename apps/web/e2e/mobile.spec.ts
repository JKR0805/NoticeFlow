import { expect, test, type Page } from '@playwright/test';

const notices = (page: Page) => page.getByRole('list', { name: 'Notices' });
const open = async (page: Page, notice: RegExp) => {
  await notices(page).getByRole('link', { name: notice }).click();
  await expect(page.getByRole('heading', { level: 1, name: notice })).toBeVisible();
  await expect(page.getByRole('article').first()).toBeVisible();
};
/** Compared with the configured width: a mobile viewport grows to fit content that is too wide, which hides the overflow. */
const expectFits = async (page: Page, width: number) =>
  expect(await page.evaluate(() => document.documentElement.scrollWidth), `page width at ${width}px`).toBeLessThanOrEqual(width);

test.beforeEach(async ({ page }) => {
  await page.goto('/');
  await expect(notices(page).getByRole('listitem')).toHaveCount(7);
});

test('no page scrolls sideways, even with a long file name', async ({ page }) => {
  await page.route(/\/api\/sources(\/[^/]+)?$/, async (route) => {
    const res = await route.fetch();
    await route.fulfill({ response: res, body: (await res.text()).replaceAll('End semester timetable.pdf', `End semester ${'III_YEAR_BTECH_REVISED_TIMETABLE_'.repeat(3)}.pdf`) });
  });
  for (const width of [320, 360, 430]) {
    await page.setViewportSize({ width, height: 800 });
    await page.goto('/#/');
    await page.reload();
    await expect(notices(page).getByRole('listitem')).toHaveCount(7);
    await expectFits(page, width);
    await page.getByText('Worker simulated').click();
    await expectFits(page, width);
    await open(page, /End semester/);
    await expectFits(page, width);
    await page.goto('/#/settings');
    await expect(page.getByLabel('Branch')).toBeVisible();
    await expectFits(page, width);
  }
});

test('controls are finger-sized and inputs do not trigger the iOS zoom', async ({ page }) => {
  await open(page, /End semester/);
  const small = await page.locator('main button:visible, main select:visible, main input:visible:not([type=checkbox]), main .check').evaluateAll((els) =>
    els.filter((e) => e.getBoundingClientRect().height < 43.5).map((e) => e.outerHTML.slice(0, 80)));
  expect(small).toEqual([]);
  expect(await page.getByLabel('Location').first().evaluate((e) => parseFloat(getComputedStyle(e).fontSize))).toBeGreaterThanOrEqual(16);
});

test('a PDF opens in its own tab, and bulk decisions stay reachable while scrolling', async ({ page }) => {
  await open(page, /End semester/);
  await expect(page.getByRole('heading', { level: 1 })).toBeInViewport(); // opened from the bottom of the list, shown from the top
  await expect(page.locator('iframe')).toHaveCount(0);
  await expect(page.getByRole('link', { name: 'Open original in a new tab' })).toHaveAttribute('href', /\/api\/demo\/files\//);

  await page.getByRole('article').nth(2).scrollIntoViewIfNeeded();
  const approve = page.getByRole('button', { name: 'Approve selected (3)' });
  await expect(approve).toBeInViewport({ ratio: 1 });
  await approve.click(); // fails if anything covers it
  await expect(page.getByText('3 records approved.')).toBeInViewport();
});

test('says why approval is blocked, and keeps approval and the calendar apart', async ({ page }) => {
  await open(page, /Lab viva/);
  const card = page.getByRole('article', { name: /Computer Networks lab viva/ });
  await card.getByLabel('Location').fill('Room 310');
  await expect(card.getByRole('button', { name: 'Approve', exact: true })).toBeDisabled();
  await expect(card.getByText('Save your changes first, then approve.')).toBeVisible();
  await card.getByRole('button', { name: 'Save changes' }).tap();
  await card.getByRole('button', { name: 'Approve', exact: true }).tap();
  await expect(page.getByText('1 record approved.')).toBeInViewport();
  await expect(card).not.toContainText('On your calendar');
  await card.getByRole('button', { name: 'Add to Google Calendar' }).tap();
  await expect(card).toContainText('On your calendar.');
});

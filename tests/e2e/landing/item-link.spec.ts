import { test, expect, type Page } from '@playwright/test';
import { portBase } from '../../../scripts/landing/e2e-ports.cjs';
import { landingTenantConfig } from '../../../config/tenant/landing';
import { itemOrderUrl } from '../../../lib/landing/item-order-url-shared';
import { answerConsent, revealPill } from './helpers/sticky';

const { stores, deliveryUrl } = landingTenantConfig;
/** Not the sub the lineup, crave and guide start on, so a wrongly routed button cannot pass. */
const ITEM = 'frex';
const routed = stores.map(store => itemOrderUrl(store, ITEM)), menus = stores.map(store => store.pickupUrl);
const hrefs = (page: Page, selector: string) => page.locator(selector).evaluateAll(links => links.map(link => link.getAttribute('href')));
const heroPickup = '[data-hero-actions] a[data-landing-mode="pickup"]';
test.use({ viewport: { width: 375, height: 812 } });

/** Never a real provider or ordering request: the Pixel stub records what the real SDK could read. */
async function isolate(page: Page) {
  const events: Record<string, unknown>[] = [], counters: Record<string, unknown>[] = [], meta: string[] = [];
  await page.route('https://connect.facebook.net/**', route => { meta.push(route.request().url()); return route.fulfill({ contentType: 'application/javascript', body: 'window.__sdkSaw={href:location.href,referrer:document.referrer};' }); });
  await page.route('https://www.facebook.com/**', route => { meta.push(route.request().url()); return route.fulfill({ status: 204 }); });
  await page.route('https://order.complimentsonlysubs.com/**', route => route.fulfill({ contentType: 'text/html', body: '<h1>Ordering destination fixture</h1>' }));
  await page.route('**/api/landing/events', route => { events.push(route.request().postDataJSON()); return route.fulfill({ status: 204 }); });
  await page.route('**/api/landing/order-click', route => { counters.push(route.request().postDataJSON()); return route.fulfill({ status: 204 }); });
  await page.route('**/api/landing/ad-code', route => route.fulfill({ json: { ad: route.request().postDataJSON().candidate } }));
  return { events, counters, meta };
}
const sdkSaw = (page: Page) => page.evaluate(() => (window as unknown as { __sdkSaw?: { href: string; referrer: string } }).__sdkSaw);
async function expectSdkBlind(page: Page) {
  await expect.poll(() => sdkSaw(page)).toBeTruthy();
  const saw = (await sdkSaw(page))!;
  expect(saw.href).not.toContain(ITEM); expect(saw.referrer).not.toContain(ITEM); expect(saw.referrer).not.toContain('item=');
}

for (const lang of ['en', 'es']) for (const choice of ['accepted', 'rejected'] as const) test(`item link: hero and Order pill open the sub at both shops (${lang}, ${choice})`, async ({ page }) => {
  await isolate(page);
  await page.goto(`/?lang=${lang}&ad=campaign-new&item=${ITEM}`);
  expect(await hrefs(page, heroPickup)).toEqual(routed); // notice unanswered
  await answerConsent(page, choice);
  expect(await hrefs(page, heroPickup)).toEqual(routed);
  expect(await hrefs(page, '[data-hero-actions] a[data-landing-mode="delivery"]')).toEqual([deliveryUrl]);
  for (const scope of ['#shops', 'footer']) expect(await hrefs(page, `${scope} a[data-landing-mode="pickup"]`), scope).toEqual(routed);
  await (await revealPill(page)).click();
  const sheet = page.locator('[data-sticky-order] dialog');
  await expect(sheet).toBeVisible();
  expect(await sheet.locator('a[data-landing-mode="pickup"]').evaluateAll(links => links.map(link => link.getAttribute('href')))).toEqual(routed);
  await expect(sheet.locator('a[data-landing-mode="delivery"]')).toHaveAttribute('href', deliveryUrl);
  await sheet.locator('a[data-landing-mode="pickup"]').first().click();
  await expect(page).toHaveURL(routed[0]!);
});

test('controls already about a sub keep their own; without an item the general buttons open the menu', async ({ page }) => {
  await isolate(page); await page.emulateMedia({ reducedMotion: 'reduce' });
  await page.goto(`/?item=${ITEM}`);
  await expect(page.locator('[data-landing-placement="guide"]').first()).toBeAttached();
  const own = stores.map(store => itemOrderUrl(store, 'crunchy-boi'));
  for (const placement of ['lineup', 'crave', 'guide']) expect(await hrefs(page, `a[data-landing-placement="${placement}"][data-landing-mode="pickup"]`), placement).toEqual(own);
  await page.locator('[data-lineup] button', { hasText: 'Hot Pants' }).click();
  await expect.poll(() => hrefs(page, 'a[data-landing-placement="lineup"][data-landing-mode="pickup"]')).toEqual(stores.map(store => itemOrderUrl(store, 'hot-pants')));
  for (const query of ['', '?item=pizza', `?item=${ITEM}&item=${ITEM}`]) {
    await page.goto(`/${query}`);
    for (const scope of [heroPickup, '#shops a[data-landing-mode="pickup"]', 'footer a[data-landing-mode="pickup"]', '[data-sticky-order] a[data-landing-mode="pickup"]']) expect(await hrefs(page, scope), query + scope).toEqual(menus);
    await expect(page.locator('meta[name="referrer"]')).toHaveCount(0);
  }
});

test('the hero opens the sub with JavaScript disabled', async ({ browser, baseURL }) => {
  const context = await browser.newContext({ javaScriptEnabled: false }), page = await context.newPage();
  await page.route('https://order.complimentsonlysubs.com/**', route => route.fulfill({ contentType: 'text/html', body: '<h1>Ordering destination fixture</h1>' }));
  await page.goto(`${baseURL}/?ad=subsim-photo&item=${ITEM}&fbclid=Valid_123`);
  await page.locator(heroPickup).nth(1).click();
  await expect(page).toHaveURL(routed[1]!);
  await context.close();
});

test('switching language keeps the sub and the ad; Meta sees neither the item in the URL, the referrer nor the events', async ({ page }) => {
  const { events, counters } = await isolate(page);
  await page.goto(`/?lang=en&ad=campaign-new&item=${ITEM}`);
  const navigation = page.waitForRequest(request => request.isNavigationRequest() && request.url().includes('lang=es'));
  await page.locator('header').getByRole('link', { name: 'ES', exact: true }).click();
  expect((await (await navigation).allHeaders()).referer ?? '').not.toContain('item');
  await expect(page).toHaveURL(`/?lang=es&ad=campaign-new&item=${ITEM}`);
  expect(await hrefs(page, heroPickup)).toEqual(routed);
  await answerConsent(page, 'accepted');
  await expectSdkBlind(page);
  const hero = page.locator(heroPickup).first();
  await hero.evaluate(link => link.addEventListener('click', event => event.preventDefault()));
  await hero.click();
  await expect.poll(() => events.length).toBe(1); await expect.poll(() => counters.length).toBe(1);
  expect(counters[0]).toEqual({ store: stores[0]!.key, ad: 'campaign-new', intent: 'pickup' });
  expect(events[0]).toMatchObject({ event_name: 'OrderClick', mode: 'pickup', placement: 'hero', store: stores[0]!.key, ad: 'campaign-new' });
  expect(events[0]).not.toHaveProperty('item');
  expect(JSON.stringify(await page.evaluate(() => window.fbq?.queue))).not.toContain(ITEM);
});

test('leaving before the address bar is cleaned (privacy page; saved acceptance with the ad lookup pending) leaks no item', async ({ page, context }) => {
  await isolate(page);
  await page.goto(`/?ad=campaign-new&item=${ITEM}`);
  await page.locator('[data-landing-consent] a').click();
  await expect(page).toHaveURL(/\/privacy\?lang=en$/);
  await page.locator('[data-landing-consent] button').first().click();
  await expectSdkBlind(page);

  await context.addCookies([{ name: 'landing_consent', value: 'accepted', url: `http://localhost:${portBase}` }]);
  let held = 0, release: () => void = () => {}; const gate = new Promise<void>(resolve => { release = resolve; });
  await page.route('**/api/landing/ad-code', async route => { if (held++ === 0) await gate; await route.fulfill({ json: { ad: 'campaign-new' } }).catch(() => {}); });
  await page.goto(`/?lang=en&ad=campaign-new&item=${ITEM}`);
  await expect.poll(() => held).toBe(1);
  expect(page.url()).toContain(`item=${ITEM}`);
  await page.locator('header').getByRole('link', { name: 'ES', exact: true }).click();
  await expect(page.locator('html, .landing-v2-page').last()).toHaveAttribute('lang', 'es');
  release();
  await expectSdkBlind(page);
  expect(await hrefs(page, heroPickup)).toEqual(routed);
});

test('a refusal sends nothing and stores no item', async ({ page }) => {
  const { events, counters, meta } = await isolate(page);
  await page.goto(`/?ad=campaign-new&item=${ITEM}`);
  await answerConsent(page, 'rejected');
  const hero = page.locator(heroPickup).first();
  await hero.evaluate(link => link.addEventListener('click', event => event.preventDefault()));
  await hero.click(); await page.waitForTimeout(500);
  expect([events, counters, meta]).toEqual([[], [], []]);
  expect(await page.evaluate(() => document.cookie + JSON.stringify({ ...localStorage }) + JSON.stringify({ ...sessionStorage }))).not.toContain(ITEM);
});

test('an item link is not a new indexable page: same canonical, hreflang and robots as an ad link', async ({ request }) => {
  const head = (html: string) => html.match(/<link rel="(?:canonical|alternate)"[^>]*>|<meta name="robots"[^>]*>|<meta property="og:url"[^>]*>/g);
  for (const port of [portBase, portBase + 3]) for (const lang of ['en', 'es']) {
    const read = async (extra: string) => { const response = await request.get(`http://localhost:${port}/?lang=${lang}${extra}`); return { robots: response.headers()['x-robots-tag'], tags: head(await response.text()) }; };
    const ad = await read('&ad=campaign-new'), item = await read(`&ad=campaign-new&item=${ITEM}`);
    expect(ad.tags!.length).toBeGreaterThanOrEqual(5);
    expect(item).toEqual(ad);
    expect(JSON.stringify(item.tags)).not.toContain('item=');
  }
});

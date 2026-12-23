// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import { cleanup, fireEvent, render } from '@testing-library/react';
const { dispatch } = vi.hoisted(() => ({ dispatch: vi.fn() }));
vi.mock('next/headers', () => ({ headers: async () => new Headers({ host: 'eat.example.test' }) }));
// Shops come from tenant config when the database is unavailable; no ad code is accepted.
vi.mock('@/lib/supabase-server', () => ({ getServiceRoleClient: () => { throw new Error('offline'); } }));
vi.mock('@/components/landing/TrackingProvider', async original => ({ ...await original<object>(), useLandingTracking: () => ({ dispatch, sectionView() {}, allowed: false }) }));
import LandingPage from '@/app/eat/page';
import { landingTenantConfig } from '@/config/tenant/landing';
import { products } from '@/lib/landing/products';
import { itemOrderUrl, queryItem, withItemPickup } from '@/lib/landing/item-order-url-shared';
import { landingLanguageHref } from '@/lib/landing/language-shared';
import { validActionDetails } from '@/lib/landing/tracking-schema-shared';
import mainHrefs from './item-link-main-hrefs.fixture.json';

const { stores, deliveryUrl } = landingTenantConfig;
/** The buttons that are not about one sub. */
const GENERAL = ['hero', 'sticky', 'shops', 'footer'];
type Query = Record<string, string | string[] | undefined>;
const page = (query: Query) => LandingPage({ searchParams: Promise.resolve(query) });
const html = async (query: Query) => renderToStaticMarkup(await page(query));
const parse = (markup: string) => new DOMParser().parseFromString(markup, 'text/html');
const hrefs = (root: ParentNode, selector: string) => [...root.querySelectorAll(selector)].map(link => link.getAttribute('href'));
const pickup = (placement: string) => `a[data-landing-placement="${placement}"][data-landing-mode="pickup"]`;

beforeEach(() => {
  vi.useFakeTimers({ now: new Date('2026-12-23T17:00:00Z'), toFake: ['Date'] });
  vi.spyOn(console, 'error').mockImplementation(() => {});
  vi.stubEnv('LANDING_HOSTS', 'eat.example.test'); vi.stubEnv('SITE_ORIGIN', 'https://eat.example.test'); vi.stubEnv('STAFF_ORIGIN', 'https://staff.example.test');
  vi.stubGlobal('matchMedia', () => ({ matches: true, addEventListener() {}, removeEventListener() {} }));
  vi.stubGlobal('CSS', { supports: () => true });
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} });
  HTMLElement.prototype.scrollTo = vi.fn();
  HTMLDialogElement.prototype.showModal = function () { this.open = true; };
  dispatch.mockClear();
});
afterEach(() => { cleanup(); vi.useRealTimers(); vi.unstubAllEnvs(); vi.unstubAllGlobals(); vi.restoreAllMocks(); });

const REFUSED: [string, string][] = [
  ['missing', 'ad=subsim-photo'], ['empty', 'item='], ['unknown', 'item=pizza'], ['upper case', 'item=Crunchy-Boi'],
  ['repeated', 'item=crunchy-boi&item=crunchy-boi'], ['two subs', 'item=crunchy-boi&item=frex'], ['empty then valid', 'item=&item=crunchy-boi'],
  ['encoded duplicate key', 'item=crunchy-boi&%69tem=frex'], ['space', 'item=crunchy-boi%20'], ['newline', 'item=crunchy-boi%0A'], ['null byte', 'item=crunchy-boi%00'],
  ['double encoded', 'item=crunchy%252Dboi'], ['prototype', 'item=__proto__'], ['constructor', 'item=constructor'], ['path', 'item=../../crunchy-boi'],
  ['markup', 'item=%3Cscript%3E'], ['array syntax', 'item[]=crunchy-boi'], ['display name', 'item=Crunchy+Boi'], ['order item id', `item=${products[0]!.orderItems!.dupont}`],
];
describe('queryItem', () => {
  it('accepts every roster id, also in its ordinary encoded spelling', () => {
    for (const { id } of products) expect(queryItem(`ad=x&item=${id}`)).toBe(id);
    expect(queryItem('item=crunchy%2Dboi')).toBe('crunchy-boi');
  });
  it.each(REFUSED)('refuses %s', (_name, query) => { expect(queryItem(query)).toBeUndefined(); });
});
describe('withItemPickup', () => {
  it('swaps only the pickup link, per shop, and hands back the same shops without an item', () => {
    const list = [...stores];
    expect(withItemPickup(list, undefined)).toBe(list);
    expect(withItemPickup(list, 'crunchy-boi')).toEqual(stores.map(store => ({ ...store, pickupUrl: itemOrderUrl(store, 'crunchy-boi') })));
  });
  it('a shop with no id for the sub keeps its menu; the other shop still opens the sub', () => {
    // An unmapped shop key stands in for a roster row without that shop's id.
    const [first, second] = [{ ...stores[0]! }, { key: 'new-shop', pickupUrl: stores[1]!.pickupUrl }];
    expect(withItemPickup<{ key: string; pickupUrl: string }>([first, second], 'crunchy-boi').map(store => store.pickupUrl)).toEqual([itemOrderUrl(first, 'crunchy-boi'), second.pickupUrl]);
  });
});
it('the language link keeps a valid item after today\'s parameters and is unchanged without one', () => {
  const query = new URLSearchParams('ad=campaign&item=frex'), policy = { ads: ['campaign'] };
  expect(landingLanguageHref('es', query, policy)).toBe('/?lang=es&ad=campaign');
  expect(landingLanguageHref('es', query, policy, '/', 'frex')).toBe('/?lang=es&ad=campaign&item=frex');
});

describe('the rendered page', () => {
  it.each(['en', 'es'] as const)('without an item every link is exactly main\'s (%s)', async lang => {
    expect(hrefs(parse(await html({ lang })), '[href]')).toEqual(mainHrefs[lang]);
  });
  // `frex` differs from the sub the lineup, crave and guide controls start on.
  it.each([['frex', 'en'], ['frex', 'es'], ['crunchy-boi', 'en'], ['crunchy-boi', 'es']])('item=%s: general pickup buttons open it at both shops, nothing else moves (%s)', async (item, lang) => {
    const plain = parse(await html({ lang })), routed = parse(await html({ lang, item }));
    for (const placement of GENERAL) {
      expect(hrefs(plain, pickup(placement)), placement).toEqual(stores.map(store => store.pickupUrl));
      expect(hrefs(routed, pickup(placement)), placement).toEqual(stores.map(store => itemOrderUrl(store, item)));
    }
    for (const placement of ['lineup', 'crave']) expect(hrefs(routed, pickup(placement)), placement).toEqual(stores.map(store => itemOrderUrl(store, 'crunchy-boi')));
    const delivery = hrefs(routed, '[data-landing-mode="delivery"]');
    expect(delivery.length).toBeGreaterThanOrEqual(6);
    expect(new Set(delivery)).toEqual(new Set([deliveryUrl]));
    // Put the general buttons and the two language links back: the whole document is the ordinary page again.
    for (const placement of GENERAL) routed.querySelectorAll(pickup(placement)).forEach((link, index) => link.setAttribute('href', stores[index]!.pickupUrl));
    for (const link of routed.querySelectorAll('header nav a')) link.setAttribute('href', link.getAttribute('href')!.replace(`&item=${item}`, ''));
    const referrer = routed.querySelectorAll('meta[name="referrer"]');
    expect([...referrer].map(meta => meta.getAttribute('content'))).toEqual(['strict-origin']);
    referrer[0]!.remove();
    expect(routed.documentElement.outerHTML).toBe(plain.documentElement.outerHTML);
  });
  it('an unknown, repeated or malformed item is byte for byte the page without one', async () => {
    const plain = await html({});
    for (const item of ['', 'pizza', 'Crunchy-Boi', 'crunchy-boi ', '__proto__', '<script>', ['crunchy-boi', 'crunchy-boi'], ['crunchy-boi', 'frex'], []]) expect(await html({ item }), JSON.stringify(item)).toBe(plain);
  });
  it('taps on the routed buttons report exactly what they report today, and the event contract accepts them', async () => {
    const taps = async (query: Query) => {
      dispatch.mockClear();
      const { container } = render(await page(query));
      fireEvent.click(container.querySelector('[data-sticky-order] .landing-v42-pill')!);
      const opened: (string | null)[] = [];
      for (const placement of GENERAL) for (const link of container.querySelectorAll(`a[data-landing-placement="${placement}"][data-landing-mode]`)) {
        link.addEventListener('click', event => event.preventDefault(), { once: true });
        fireEvent.click(link); opened.push(link.getAttribute('href'));
      }
      const calls = [...dispatch.mock.calls]; cleanup();
      return { calls, opened };
    };
    const plain = await taps({}), routed = await taps({ item: 'frex' });
    expect(routed.calls).toHaveLength(12); // 4 placements × (2 shops + delivery)
    expect(routed.calls).toEqual(plain.calls);
    for (const [name, details] of routed.calls) { expect(details).not.toHaveProperty('item'); expect(validActionDetails(name, details)).toBe(true); }
    expect(routed.opened.filter(href => href?.includes('/order/items/'))).toHaveLength(8);
    expect(plain.opened.filter(href => href?.includes('/order/items/'))).toHaveLength(0);
  });
});

import roster from '@/config/tenant/landing-products.json';
import type { LandingProduct } from './products';

/** Use the chosen shop's origin and branch; Appfront item IDs are shop-specific. */
export function itemOrderUrl(
  store: {key: string; pickupUrl: string},
  item?: string,
  products: readonly Pick<LandingProduct, 'id' | 'orderItems'>[] = roster,
): string {
  const orderItems = products.find(product => product.id === item)?.orderItems;
  const id = orderItems && Object.hasOwn(orderItems, store.key)
    ? orderItems[store.key as keyof typeof orderItems] : undefined;
  if (!id || !/^[a-f0-9]{24}$/i.test(id)) return store.pickupUrl;
  const menu = new URL(store.pickupUrl);
  const branchId = menu.searchParams.get('branchId');
  if (!branchId) return store.pickupUrl;
  const url = new URL(`/order/items/${id}/`, menu.origin);
  url.searchParams.set('branchId', branchId);
  url.searchParams.set('servingOptionType', 'pickup');
  return url.href;
}

/** The sub a landing link names (`?item=<roster id>`): exactly one value that is a roster id.
 * Anything else is no item, so the page is the ordinary one. Routing only: never stored or tracked. */
export function queryItem(query: string): string | undefined {
  const values = new URLSearchParams(query).getAll('item');
  return values.length === 1 ? roster.find(product => product.id === values[0])?.id : undefined;
}
/** The same shops with their general pickup link opening `item` (the menu where a shop has no id for it).
 * Swaps the destination only: item CONTEXT on an event belongs to the item placements, and the event
 * contract drops a hero/shops/footer/sticky tap that carries one. */
export function withItemPickup<T extends {key: string; pickupUrl: string}>(stores: T[], item: string | undefined): T[] {
  return item ? stores.map(store => ({...store, pickupUrl: itemOrderUrl(store, item)})) : stores;
}

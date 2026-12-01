// ============================================================
// Customer address update (server-only).
//
// A template button opens /a/<token>, a public page where the
// customer corrects their shipping address. As with COD confirmation,
// the unguessable `shopify_orders.confirm_token` is the authorization.
//
// Shopify is the system of record: the address is read live and written
// back with orderUpdate, never copied here (it is PII). We keep only a
// counter and a timestamp. Shopify itself still lets you edit the
// address of a fulfilled order, so the dispatch lock is ours: any
// fulfilment (local row or live Shopify status), a cancellation, or the
// per-order cap refuses the change.
// ============================================================

import type { SupabaseClient } from '@supabase/supabase-js';
import { z } from 'zod';

import {
  addOrderTags,
  fetchOrderShipping,
  updateOrderShippingAddress,
  type OrderShipping,
  type ShippingAddress,
} from './admin-api';
import { getShopifyConfigByAccount } from './config';

export const MAX_ADDRESS_UPDATES = 2;
export const ADDRESS_TAG = 'ADDRESS UPDATED';

export type AddressLock = 'dispatched' | 'cancelled' | 'limit_reached' | 'not_connected';

export interface AddressOrder {
  accountId: string;
  orderId: string;
  orderName: string | null;
  cancelledAt: string | null;
  codDecision: string | null;
  updateCount: number;
}

interface OrderRow {
  account_id: string;
  shopify_order_id: string;
  order_name: string | null;
  cancelled_at: string | null;
  cod_decision: string | null;
  address_update_count: number | null;
}

const COLUMNS =
  'account_id, shopify_order_id, order_name, cancelled_at, cod_decision, address_update_count';

function isToken(token: string): boolean {
  return /^[A-Za-z0-9_-]{16,64}$/.test(token);
}

export async function loadAddressOrder(
  db: SupabaseClient,
  token: string
): Promise<AddressOrder | null> {
  if (!isToken(token)) return null;
  const { data, error } = await db
    .from('shopify_orders')
    .select(COLUMNS)
    .eq('confirm_token', token)
    .maybeSingle();
  if (error) {
    console.error('[shopify] address lookup failed:', error.message);
    return null;
  }
  if (!data) return null;
  const row = data as OrderRow;
  return {
    accountId: row.account_id,
    orderId: row.shopify_order_id,
    orderName: row.order_name,
    cancelledAt: row.cancelled_at,
    codDecision: row.cod_decision,
    updateCount: row.address_update_count ?? 0,
  };
}

/** True when the order already has a fulfilment recorded here. */
export async function hasFulfilment(
  db: SupabaseClient,
  order: AddressOrder
): Promise<boolean> {
  const { data, error } = await db
    .from('shopify_fulfillments')
    .select('id')
    .eq('account_id', order.accountId)
    .eq('shopify_order_id', order.orderId)
    .limit(1);
  if (error) {
    // Unknown is not "safe to edit": refuse rather than guess.
    console.error('[shopify] fulfilment lookup failed:', error.message);
    return true;
  }
  return (data?.length ?? 0) > 0;
}

/**
 * Why the address can't be changed, or null when it can. `live` is
 * Shopify's current view when we have it: it wins over our webhooks,
 * which can lag behind a fulfilment.
 */
export function addressLockReason(
  order: AddressOrder,
  fulfilled: boolean,
  live: OrderShipping | null
): AddressLock | null {
  if (order.cancelledAt || order.codDecision === 'cancelled' || live?.cancelledAt) {
    return 'cancelled';
  }
  if (fulfilled || (live?.fulfillmentStatus && live.fulfillmentStatus !== 'UNFULFILLED')) {
    return 'dispatched';
  }
  if (order.updateCount >= MAX_ADDRESS_UPDATES) return 'limit_reached';
  return null;
}

const text = (max: number) => z.string().trim().max(max);

export const addressSchema = z.object({
  name: text(100).min(1, 'required'),
  address1: text(200).min(5, 'required'),
  address2: text(200).optional().default(''),
  city: text(80).min(2, 'required'),
  province: text(80).min(2, 'required'),
  zip: z.string().trim().regex(/^[1-9]\d{5}$/, 'invalid_pin'),
  phone: z
    .string()
    .trim()
    .transform((v) => v.replace(/[\s-]/g, '').replace(/^(\+91|91|0)(?=\d{10}$)/, ''))
    .pipe(z.string().regex(/^[6-9]\d{9}$/, 'invalid_phone')),
});
export type AddressInput = z.infer<typeof addressSchema>;

export type AddressErrors = Partial<Record<keyof AddressInput, string>>;

export function validateAddress(
  raw: unknown
): { ok: true; value: AddressInput } | { ok: false; errors: AddressErrors } {
  const parsed = addressSchema.safeParse(raw);
  if (parsed.success) return { ok: true, value: parsed.data };
  const errors: AddressErrors = {};
  for (const issue of parsed.error.issues) {
    const key = issue.path[0] as keyof AddressInput;
    if (key && !errors[key]) errors[key] = issue.message;
  }
  return { ok: false, errors };
}

function toShopify(input: AddressInput): ShippingAddress {
  const [first, ...rest] = input.name.split(/\s+/);
  return {
    firstName: first,
    lastName: rest.join(' '),
    address1: input.address1,
    address2: input.address2,
    city: input.city,
    province: input.province,
    zip: input.zip,
    phone: input.phone.startsWith('+') ? input.phone : `+91${input.phone}`,
  };
}

const line = (a: ShippingAddress | null) =>
  a
    ? [`${a.firstName} ${a.lastName}`.trim(), a.address1, a.address2, a.city, a.province, a.zip, a.phone]
        .filter(Boolean)
        .join(', ')
    : '(none)';

export type UpdateResult =
  | { status: 'updated' }
  | { status: 'invalid'; errors: AddressErrors }
  | { status: 'locked'; reason: AddressLock }
  | { status: 'not_found' }
  | { status: 'error' };

/**
 * Change the address. Order of work: validate, check the lock against
 * our data and Shopify's, claim one of the per-order slots (a
 * compare-and-swap, so two simultaneous submits can't exceed the cap),
 * write to Shopify, tag. A Shopify failure gives the slot back.
 */
export async function updateAddress(
  db: SupabaseClient,
  token: string,
  raw: unknown,
  now: Date = new Date()
): Promise<UpdateResult> {
  const order = await loadAddressOrder(db, token);
  if (!order) return { status: 'not_found' };

  const valid = validateAddress(raw);
  if (!valid.ok) return { status: 'invalid', errors: valid.errors };

  const config = await getShopifyConfigByAccount(db, order.accountId);
  if (!config) return { status: 'locked', reason: 'not_connected' };

  const live = await fetchOrderShipping(db, config, order.orderId);
  const fulfilled = await hasFulfilment(db, order);
  const reason = addressLockReason(order, fulfilled, live.ok ? live.shipping : null);
  if (reason) return { status: 'locked', reason };

  const { data: claimed, error: claimError } = await db
    .from('shopify_orders')
    .update({ address_update_count: order.updateCount + 1 })
    .eq('confirm_token', token)
    .eq('address_update_count', order.updateCount)
    .select('id');
  if (claimError) {
    console.error('[shopify] address slot claim failed:', claimError.message);
    return { status: 'error' };
  }
  if (!claimed || claimed.length === 0) return { status: 'locked', reason: 'limit_reached' };

  const previous = live.ok ? live.shipping.address : null;
  const next = toShopify(valid.value);
  const note = [
    live.ok ? live.shipping.note : null,
    `Address updated by customer on ${now.toISOString()}.\nWas: ${line(previous)}\nNow: ${line(next)}`,
  ]
    .filter(Boolean)
    .join('\n\n');

  const written = await updateOrderShippingAddress(db, config, order.orderId, next, note);
  if (!written.ok) {
    console.error('[shopify] address update failed:', written.error);
    await db
      .from('shopify_orders')
      .update({ address_update_count: order.updateCount })
      .eq('confirm_token', token)
      .eq('address_update_count', order.updateCount + 1);
    return { status: 'error' };
  }

  await db
    .from('shopify_orders')
    .update({ address_updated_at: now.toISOString() })
    .eq('confirm_token', token);
  // Best effort: the address is already changed, the tag is a signal.
  const tagged = await addOrderTags(db, config, order.orderId, [ADDRESS_TAG]);
  if (!tagged.ok) console.error('[shopify] address tag failed:', tagged.error);
  return { status: 'updated' };
}

/** The live address for the form, or null when Shopify can't be read. */
export async function loadCurrentAddress(
  db: SupabaseClient,
  order: AddressOrder
): Promise<OrderShipping | null> {
  const config = await getShopifyConfigByAccount(db, order.accountId);
  if (!config) return null;
  const result = await fetchOrderShipping(db, config, order.orderId);
  return result.ok ? result.shipping : null;
}

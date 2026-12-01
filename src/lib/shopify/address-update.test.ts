import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { SupabaseClient } from '@supabase/supabase-js';

const mocks = vi.hoisted(() => ({
  fetchOrderShipping: vi.fn(),
  updateOrderShippingAddress: vi.fn(),
  addOrderTags: vi.fn(),
  getShopifyConfigByAccount: vi.fn(),
}));
vi.mock('./admin-api', () => ({
  fetchOrderShipping: mocks.fetchOrderShipping,
  updateOrderShippingAddress: mocks.updateOrderShippingAddress,
  addOrderTags: mocks.addOrderTags,
}));
vi.mock('./config', () => ({ getShopifyConfigByAccount: mocks.getShopifyConfigByAccount }));

import {
  addressLockReason,
  updateAddress,
  validateAddress,
  type AddressOrder,
} from './address-update';

const TOKEN = 'abcdefghijklmnop1234';
const ORDER: AddressOrder = {
  accountId: 'acc',
  orderId: '1001',
  orderName: '#EL2204',
  cancelledAt: null,
  codDecision: null,
  updateCount: 0,
};
const INPUT = {
  name: 'Asha Rao',
  address1: '12 MG Road',
  address2: '',
  city: 'Pune',
  province: 'Maharashtra',
  zip: '411001',
  phone: '98765 43210',
};
const LIVE = (status = 'UNFULFILLED') => ({
  ok: true,
  shipping: {
    address: {
      firstName: 'Asha', lastName: 'Rao', address1: 'Old St', address2: '',
      city: 'Pune', province: 'Maharashtra', zip: '411002', phone: '+919876543210',
    },
    note: 'gift',
    fulfillmentStatus: status,
    cancelledAt: null,
  },
});

/** Just enough of the query builder for address-update.ts. */
function fakeDb(opts: { count?: number; fulfilled?: boolean; claimWins?: boolean }) {
  const updates: { patch: Record<string, unknown>; eqs: Record<string, unknown> }[] = [];
  const db = {
    from: (table: string) => {
      const eqs: Record<string, unknown> = {};
      let patch: Record<string, unknown> | null = null;
      const q: Record<string, unknown> = {};
      q.select = () => q;
      q.eq = (k: string, v: unknown) => {
        eqs[k] = v;
        return q;
      };
      q.limit = async () => ({
        data: table === 'shopify_fulfillments' && opts.fulfilled ? [{ id: 'f1' }] : [],
        error: null,
      });
      q.maybeSingle = async () => ({
        data: {
          account_id: 'acc', shopify_order_id: '1001', order_name: '#EL2204',
          cancelled_at: null, cod_decision: null, address_update_count: opts.count ?? 0,
        },
        error: null,
      });
      q.update = (p: Record<string, unknown>) => {
        patch = p;
        return q;
      };
      // update(...).eq().eq().select() resolves the claim; a bare
      // update(...).eq() is awaited directly.
      q.then = (resolve: (v: unknown) => void) => {
        if (patch) updates.push({ patch, eqs: { ...eqs } });
        resolve({ data: opts.claimWins === false ? [] : [{ id: 'o1' }], error: null });
      };
      const select = q.select as () => unknown;
      q.select = () => {
        select();
        return q;
      };
      return q;
    },
  } as unknown as SupabaseClient;
  return { db, updates };
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.getShopifyConfigByAccount.mockResolvedValue({ shop_domain: 'x.myshopify.com' });
  mocks.fetchOrderShipping.mockResolvedValue(LIVE());
  mocks.updateOrderShippingAddress.mockResolvedValue({ ok: true });
  mocks.addOrderTags.mockResolvedValue({ ok: true });
});

describe('validateAddress', () => {
  it('accepts a good address and normalises the phone', () => {
    const r = validateAddress(INPUT);
    expect(r).toMatchObject({ ok: true, value: { phone: '9876543210', zip: '411001' } });
  });
  it('flags a bad PIN and phone', () => {
    const r = validateAddress({ ...INPUT, zip: '41100', phone: '12345' });
    expect(r).toMatchObject({ ok: false, errors: { zip: 'invalid_pin', phone: 'invalid_phone' } });
  });
  it('requires the main fields', () => {
    const r = validateAddress({ ...INPUT, name: '', city: '' });
    expect(r.ok).toBe(false);
  });
});

describe('addressLockReason', () => {
  it('allows an unfulfilled order', () => {
    expect(addressLockReason(ORDER, false, null)).toBeNull();
  });
  it('locks once a fulfilment row exists', () => {
    expect(addressLockReason(ORDER, true, null)).toBe('dispatched');
  });
  it("trusts Shopify's live status over a lagging webhook", () => {
    expect(addressLockReason(ORDER, false, LIVE('FULFILLED').shipping)).toBe('dispatched');
  });
  it('locks cancelled orders, including a COD cancel', () => {
    expect(addressLockReason({ ...ORDER, cancelledAt: 'x' }, false, null)).toBe('cancelled');
    expect(addressLockReason({ ...ORDER, codDecision: 'cancelled' }, false, null)).toBe('cancelled');
  });
  it('stops at the cap', () => {
    expect(addressLockReason({ ...ORDER, updateCount: 2 }, false, null)).toBe('limit_reached');
  });
});

describe('updateAddress', () => {
  it('writes to Shopify, tags the order and never passes tags to orderUpdate', async () => {
    const { db, updates } = fakeDb({});
    expect(await updateAddress(db, TOKEN, INPUT)).toEqual({ status: 'updated' });
    const [, , , address, note] = mocks.updateOrderShippingAddress.mock.calls[0];
    expect(address).toMatchObject({ firstName: 'Asha', zip: '411001', phone: '+919876543210' });
    expect(note).toContain('gift');
    expect(note).toContain('Was:');
    expect(mocks.addOrderTags).toHaveBeenCalledWith(db, expect.anything(), '1001', ['ADDRESS UPDATED']);
    expect(updates[0].patch).toEqual({ address_update_count: 1 });
    expect(updates.some((u) => 'address_updated_at' in u.patch)).toBe(true);
  });

  it('refuses a dispatched order without touching Shopify', async () => {
    const { db } = fakeDb({ fulfilled: true });
    expect(await updateAddress(db, TOKEN, INPUT)).toEqual({ status: 'locked', reason: 'dispatched' });
    expect(mocks.updateOrderShippingAddress).not.toHaveBeenCalled();
  });

  it('refuses when Shopify says it is fulfilled', async () => {
    mocks.fetchOrderShipping.mockResolvedValue(LIVE('FULFILLED'));
    const { db } = fakeDb({});
    expect(await updateAddress(db, TOKEN, INPUT)).toMatchObject({ status: 'locked', reason: 'dispatched' });
  });

  it('loses the race for the last slot', async () => {
    const { db } = fakeDb({ count: 1, claimWins: false });
    expect(await updateAddress(db, TOKEN, INPUT)).toEqual({ status: 'locked', reason: 'limit_reached' });
    expect(mocks.updateOrderShippingAddress).not.toHaveBeenCalled();
  });

  it('gives the slot back when Shopify fails', async () => {
    mocks.updateOrderShippingAddress.mockResolvedValue({ ok: false, error: 'boom' });
    const { db, updates } = fakeDb({});
    expect(await updateAddress(db, TOKEN, INPUT)).toEqual({ status: 'error' });
    expect(updates[1]).toMatchObject({
      patch: { address_update_count: 0 },
      eqs: { address_update_count: 1 },
    });
    expect(mocks.addOrderTags).not.toHaveBeenCalled();
  });

  it('rejects invalid input before any lock check or write', async () => {
    const { db } = fakeDb({});
    const r = await updateAddress(db, TOKEN, { ...INPUT, zip: 'abc' });
    expect(r).toMatchObject({ status: 'invalid' });
    expect(mocks.fetchOrderShipping).not.toHaveBeenCalled();
  });

  it('still works when the live address cannot be read', async () => {
    mocks.fetchOrderShipping.mockResolvedValue({ ok: false, error: 'missing_orders_scope' });
    const { db } = fakeDb({});
    expect(await updateAddress(db, TOKEN, INPUT)).toEqual({ status: 'updated' });
  });

  it('is not_found for a malformed token', async () => {
    const { db } = fakeDb({});
    expect(await updateAddress(db, 'short', INPUT)).toEqual({ status: 'not_found' });
  });
});

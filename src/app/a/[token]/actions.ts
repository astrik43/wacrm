'use server';

// ============================================================
// Server Action behind the form on /a/[token].
//
// Reachable by a direct POST from anyone, so it trusts nothing but
// the token: `updateAddress` validates the fields, re-checks the
// dispatch lock against Shopify and enforces the per-order cap.
// Rate-limited per token and per IP.
// ============================================================

import { headers } from 'next/headers';

import { supabaseAdmin } from '@/lib/flows/admin-client';
import { checkRateLimit, RATE_LIMITS } from '@/lib/rate-limit';
import {
  updateAddress,
  type AddressErrors,
  type AddressLock,
} from '@/lib/shopify/address-update';

export type AddressFormState =
  | { status: 'idle' }
  | { status: 'updated' }
  | { status: 'invalid'; errors: AddressErrors }
  | { status: 'locked'; reason: AddressLock }
  | { status: 'error' };

const FIELDS = ['name', 'address1', 'address2', 'city', 'province', 'zip', 'phone'] as const;

export async function submitAddress(
  token: string,
  _prev: AddressFormState,
  formData: FormData
): Promise<AddressFormState> {
  if (typeof token !== 'string') return { status: 'error' };

  const h = await headers();
  const ip =
    h.get('x-forwarded-for')?.split(',')[0]?.trim() || h.get('x-real-ip') || 'unknown';
  if (
    !checkRateLimit(`shopify:address:${token}`, RATE_LIMITS.invitationRedeem).success ||
    !checkRateLimit(`shopify:address:ip:${ip}`, RATE_LIMITS.publicLink).success
  ) {
    return { status: 'error' };
  }

  const raw: Record<string, string> = {};
  for (const key of FIELDS) {
    const value = formData.get(key);
    raw[key] = typeof value === 'string' ? value : '';
  }

  const result = await updateAddress(supabaseAdmin(), token, raw);
  switch (result.status) {
    case 'updated':
      return { status: 'updated' };
    case 'invalid':
      return { status: 'invalid', errors: result.errors };
    case 'locked':
      return { status: 'locked', reason: result.reason };
    default:
      return { status: 'error' };
  }
}

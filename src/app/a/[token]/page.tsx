// ============================================================
// /a/[token] — a customer corrects the delivery address.
//
// Server-rendered from the order the token points at. Unknown token →
// 404. Once the order is dispatched or cancelled (or the cap is used)
// the form is replaced by the reason. The address is read live from
// Shopify; when that read is refused the form is simply empty.
// ============================================================

import Link from 'next/link';
import { notFound } from 'next/navigation';
import { getTranslations } from 'next-intl/server';

import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from '@/components/ui/card';
import { supabaseAdmin } from '@/lib/flows/admin-client';
import {
  addressLockReason,
  hasFulfilment,
  loadAddressOrder,
  loadCurrentAddress,
  MAX_ADDRESS_UPDATES,
} from '@/lib/shopify/address-update';
import { AddressForm } from './address-form';

export default async function UpdateAddressPage({
  params,
}: {
  params: Promise<{ token: string }>;
}) {
  const { token } = await params;
  const db = supabaseAdmin();
  const order = await loadAddressOrder(db, token);
  if (!order) notFound();

  const t = await getTranslations('OrderAddress');
  const [live, fulfilled] = await Promise.all([
    loadCurrentAddress(db, order),
    hasFulfilment(db, order),
  ]);
  const lock = addressLockReason(order, fulfilled, live);
  const a = live?.address;

  return (
    <Card className="w-full max-w-md">
      <CardHeader>
        <CardTitle className="text-xl">{t('title')}</CardTitle>
        {order.orderName && (
          <CardDescription>{t('forOrder', { order: order.orderName })}</CardDescription>
        )}
      </CardHeader>
      <CardContent className="flex flex-col gap-5">
        {lock ? (
          <p className="rounded-lg border p-4 text-sm font-medium">
            {t(
              lock === 'dispatched'
                ? 'dispatched'
                : lock === 'cancelled'
                  ? 'cancelled'
                  : lock === 'limit_reached'
                    ? 'limit'
                    : 'unavailable'
            )}
          </p>
        ) : (
          <>
            <p className="text-sm text-muted-foreground">{t('intro')}</p>
            <AddressForm
              token={token}
              changesLeft={MAX_ADDRESS_UPDATES - order.updateCount}
              defaults={{
                name: a ? `${a.firstName} ${a.lastName}`.trim() : '',
                address1: a?.address1 ?? '',
                address2: a?.address2 ?? '',
                city: a?.city ?? '',
                province: a?.province ?? '',
                zip: a?.zip ?? '',
                phone: (a?.phone ?? '').replace(/^\+?91/, ''),
              }}
            />
          </>
        )}
        <Link
          href={`/o/${token}`}
          className="text-center text-sm text-muted-foreground underline"
        >
          {t('back')}
        </Link>
      </CardContent>
    </Card>
  );
}

'use client';

import { useActionState } from 'react';
import { CheckCircle, Loader2 } from 'lucide-react';
import { useTranslations } from 'next-intl';

import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import type { AddressLock } from '@/lib/shopify/address-update';
import { submitAddress, type AddressFormState } from './actions';

export interface AddressDefaults {
  name: string;
  address1: string;
  address2: string;
  city: string;
  province: string;
  zip: string;
  phone: string;
}

const LOCK_KEY: Record<AddressLock, 'dispatched' | 'cancelled' | 'limit' | 'unavailable'> = {
  dispatched: 'dispatched',
  cancelled: 'cancelled',
  limit_reached: 'limit',
  not_connected: 'unavailable',
};

export function AddressForm({
  token,
  defaults,
  changesLeft,
}: {
  token: string;
  defaults: AddressDefaults;
  changesLeft: number;
}) {
  const t = useTranslations('OrderAddress');
  const [state, action, pending] = useActionState<AddressFormState, FormData>(
    submitAddress.bind(null, token),
    { status: 'idle' }
  );

  if (state.status === 'updated') {
    return (
      <p className="flex items-center gap-2 rounded-lg border p-4 text-sm font-medium">
        <CheckCircle className="size-5 shrink-0 text-primary" />
        {t('success')}
      </p>
    );
  }
  if (state.status === 'locked') {
    return (
      <p className="rounded-lg border p-4 text-sm font-medium">
        {t(LOCK_KEY[state.reason])}
      </p>
    );
  }

  const errors = state.status === 'invalid' ? state.errors : {};
  const errorText = (code: string | undefined) =>
    code === 'invalid_pin'
      ? t('errPin')
      : code === 'invalid_phone'
        ? t('errPhone')
        : code
          ? t('errRequired')
          : null;

  const field = (
    name: keyof AddressDefaults,
    label: string,
    extra: { inputMode?: 'numeric' | 'tel'; autoComplete?: string; maxLength?: number } = {}
  ) => (
    <div className="flex flex-col gap-1.5">
      <Label htmlFor={name}>{label}</Label>
      <Input
        id={name}
        name={name}
        defaultValue={defaults[name]}
        aria-invalid={errors[name] ? true : undefined}
        className="h-11 text-base"
        {...extra}
      />
      {errors[name] && (
        <p className="text-xs text-destructive">{errorText(errors[name])}</p>
      )}
    </div>
  );

  return (
    <form action={action} className="flex flex-col gap-4">
      {field('name', t('name'), { autoComplete: 'name' })}
      {field('address1', t('address1'), { autoComplete: 'address-line1' })}
      {field('address2', t('address2'), { autoComplete: 'address-line2' })}
      {field('city', t('city'), { autoComplete: 'address-level2' })}
      {field('province', t('state'), { autoComplete: 'address-level1' })}
      {field('zip', t('pin'), { inputMode: 'numeric', autoComplete: 'postal-code', maxLength: 6 })}
      {field('phone', t('phone'), { inputMode: 'tel', autoComplete: 'tel' })}
      {state.status === 'error' && (
        <p className="text-sm text-destructive">{t('errGeneric')}</p>
      )}
      <p className="text-xs text-muted-foreground">{t('left', { count: changesLeft })}</p>
      <Button type="submit" size="lg" disabled={pending} className="h-12 w-full text-base">
        {pending ? (
          <>
            <Loader2 className="size-4 animate-spin" /> {t('saving')}
          </>
        ) : (
          t('save')
        )}
      </Button>
    </form>
  );
}

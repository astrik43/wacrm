-- Customer "Update address" page (/a/<token>).
--
-- The address itself stays in Shopify (it is PII); we keep only how
-- many times the customer changed it (capped) and when last.

ALTER TABLE shopify_orders
  ADD COLUMN IF NOT EXISTS address_update_count integer NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS address_updated_at timestamptz;

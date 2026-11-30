CREATE TABLE public.vendor_delivery_batches (
  id text PRIMARY KEY,
  vendor_id uuid NOT NULL REFERENCES public.vendors(user_id) ON DELETE CASCADE,
  reference text NOT NULL UNIQUE,
  idempotency_key text NOT NULL,
  delivery_count integer NOT NULL CHECK(delivery_count BETWEEN 1 AND 50),
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE(vendor_id,idempotency_key)
);
ALTER TABLE public.deliveries ADD COLUMN vendor_batch_id text REFERENCES public.vendor_delivery_batches(id);
CREATE INDEX deliveries_vendor_batch_idx ON public.deliveries(vendor_batch_id) WHERE vendor_batch_id IS NOT NULL;
ALTER TABLE public.vendor_delivery_batches ENABLE ROW LEVEL SECURITY;
CREATE POLICY vendor_delivery_batches_scoped_read ON public.vendor_delivery_batches FOR SELECT TO authenticated USING(vendor_id=auth.uid() OR public.app_user_has_permission('deliveries.read'));
REVOKE INSERT,UPDATE,DELETE ON TABLE public.vendor_delivery_batches FROM anon,authenticated;
GRANT SELECT,INSERT,UPDATE,DELETE ON TABLE public.vendor_delivery_batches TO service_role;

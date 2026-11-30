CREATE TABLE public.rider_mutation_receipts (
  rider_id uuid NOT NULL REFERENCES public.riders(user_id) ON DELETE CASCADE,
  idempotency_key text NOT NULL,
  delivery_id text NOT NULL REFERENCES public.deliveries(id) ON DELETE CASCADE,
  mutation_type text NOT NULL,
  result_status text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY(rider_id,idempotency_key)
);
CREATE INDEX rider_mutation_receipts_created_idx ON public.rider_mutation_receipts(created_at);
ALTER TABLE public.rider_mutation_receipts ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.rider_mutation_receipts FROM anon,authenticated;
GRANT SELECT,INSERT ON TABLE public.rider_mutation_receipts TO service_role;

-- Customers can respond to a Market Run estimate with a change request and an
-- optional proposed total (Kobo). Operations then accepts the proposal or sends
-- a revised estimate. Additive only: existing rows and code are unaffected.
ALTER TABLE public.market_runs ADD COLUMN IF NOT EXISTS customer_counter_amount bigint;
ALTER TABLE public.market_runs ADD COLUMN IF NOT EXISTS customer_counter_reason text;
ALTER TABLE public.market_runs ADD COLUMN IF NOT EXISTS customer_counter_at timestamptz;

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'market_runs_counter_amount_positive') THEN
    ALTER TABLE public.market_runs ADD CONSTRAINT market_runs_counter_amount_positive
      CHECK (customer_counter_amount IS NULL OR customer_counter_amount > 0);
  END IF;
END $$;

-- Private bucket for profile photos. Read only through the API, which redirects
-- the signed-in owner to a short-lived signed link.
INSERT INTO storage.buckets (id,name,public,file_size_limit,allowed_mime_types) VALUES
 ('profile-photos','profile-photos',false,5242880,ARRAY['image/jpeg','image/png','image/webp'])
ON CONFLICT (id) DO NOTHING;

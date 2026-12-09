-- Closes PRD gaps: Market Run reconciliation, pickup proof, OTP proof of delivery,
-- cash-on-delivery reconciliation against rider earnings, and support escalation.
-- Additive only: new columns, tables and checks.

-- Market Run reconciliation (PRD 6.4): actual spend is locked once, overages above
-- 5% need the customer's approval, and the difference against the paid estimate is kept.
ALTER TABLE public.market_runs ADD COLUMN IF NOT EXISTS actual_shopping_total bigint;
ALTER TABLE public.market_runs ADD COLUMN IF NOT EXISTS actual_locked_at timestamptz;
ALTER TABLE public.market_runs ADD COLUMN IF NOT EXISTS overage_amount bigint;
ALTER TABLE public.market_runs ADD COLUMN IF NOT EXISTS overage_status text;
ALTER TABLE public.market_runs ADD COLUMN IF NOT EXISTS overage_reason text;
ALTER TABLE public.market_runs ADD COLUMN IF NOT EXISTS balance_due bigint;
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname='market_runs_overage_status_check') THEN
    ALTER TABLE public.market_runs ADD CONSTRAINT market_runs_overage_status_check
      CHECK (overage_status IS NULL OR overage_status IN ('pending','approved','declined'));
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname='market_runs_actual_total_nonnegative') THEN
    ALTER TABLE public.market_runs ADD CONSTRAINT market_runs_actual_total_nonnegative
      CHECK (actual_shopping_total IS NULL OR actual_shopping_total >= 0);
  END IF;
END $$;

-- Pickup proof photo (PRD 9.2 step 3) and the customer's delivery code (PRD 9.2 step 5).
ALTER TABLE public.deliveries ADD COLUMN IF NOT EXISTS pickup_proof_path text;
ALTER TABLE public.deliveries ADD COLUMN IF NOT EXISTS pickup_proof_at timestamptz;
ALTER TABLE public.deliveries ADD COLUMN IF NOT EXISTS delivery_code text;
ALTER TABLE public.deliveries ADD COLUMN IF NOT EXISTS delivery_code_attempts smallint NOT NULL DEFAULT 0;
ALTER TABLE public.deliveries ADD COLUMN IF NOT EXISTS payment_method text;
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname='deliveries_delivery_code_format') THEN
    ALTER TABLE public.deliveries ADD CONSTRAINT deliveries_delivery_code_format
      CHECK (delivery_code IS NULL OR delivery_code ~ '^[0-9]{4}$');
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname='deliveries_payment_method_check') THEN
    ALTER TABLE public.deliveries ADD CONSTRAINT deliveries_payment_method_check
      CHECK (payment_method IS NULL OR payment_method IN ('online','cash'));
  END IF;
END $$;
UPDATE public.deliveries SET delivery_code=lpad((floor(random()*10000))::int::text,4,'0')
  WHERE delivery_code IS NULL AND status NOT IN ('delivered','cancelled','delivery_failed','returned');

ALTER TABLE public.delivery_proof ADD COLUMN IF NOT EXISTS method text;
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname='delivery_proof_method_check') THEN
    ALTER TABLE public.delivery_proof ADD CONSTRAINT delivery_proof_method_check
      CHECK (method IS NULL OR method IN ('photo','otp'));
  END IF;
END $$;

-- Cash on delivery (PRD 15.2): cash a rider collects is DigiTrans money; it is offset
-- against the rider's unpaid earnings and any remainder is remitted at the office.
CREATE TABLE IF NOT EXISTS public.rider_cash_collections (
  id text PRIMARY KEY,
  reference text UNIQUE NOT NULL,
  rider_id uuid NOT NULL REFERENCES public.riders(user_id),
  delivery_id text NOT NULL UNIQUE REFERENCES public.deliveries(id),
  amount bigint NOT NULL CHECK (amount > 0),
  recorded_by uuid REFERENCES public.users(id),
  remitted_amount bigint NOT NULL DEFAULT 0 CHECK (remitted_amount >= 0),
  remittance_reference text,
  remitted_at timestamptz,
  remitted_by uuid REFERENCES public.users(id),
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_rider_cash_collections_rider ON public.rider_cash_collections(rider_id,created_at);

CREATE TABLE IF NOT EXISTS public.rider_cash_offsets (
  cash_collection_id text NOT NULL REFERENCES public.rider_cash_collections(id),
  earnings_id text NOT NULL REFERENCES public.rider_earnings(id),
  amount bigint NOT NULL CHECK (amount > 0),
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (cash_collection_id, earnings_id)
);
CREATE INDEX IF NOT EXISTS idx_rider_cash_offsets_earnings ON public.rider_cash_offsets(earnings_id);

ALTER TABLE public.rider_cash_collections ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.rider_cash_offsets ENABLE ROW LEVEL SECURITY;
REVOKE ALL PRIVILEGES ON TABLE public.rider_cash_collections,public.rider_cash_offsets FROM anon,authenticated;
GRANT SELECT,INSERT,UPDATE ON TABLE public.rider_cash_collections,public.rider_cash_offsets TO service_role;

-- Rider payout account verified against the bank via Paystack (PRD 8.1).
ALTER TABLE public.riders ADD COLUMN IF NOT EXISTS bank_code text;
ALTER TABLE public.riders ADD COLUMN IF NOT EXISTS bank_verified_at timestamptz;

-- Support escalation (PRD 17): an escalation flag keeps the ticket's working status.
ALTER TABLE public.support_tickets ADD COLUMN IF NOT EXISTS escalated_at timestamptz;
ALTER TABLE public.support_tickets ADD COLUMN IF NOT EXISTS escalated_by uuid REFERENCES public.users(id);
ALTER TABLE public.support_tickets ADD COLUMN IF NOT EXISTS escalation_reason text;

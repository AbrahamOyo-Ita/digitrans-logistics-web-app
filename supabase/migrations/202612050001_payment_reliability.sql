-- Amounts have been stored in Kobo since 202611300001. The original RPCs
-- still expected whole Naira. Replace those comparisons in place.
DO $migration$
DECLARE definition text;
BEGIN
  SELECT pg_get_functiondef('public.apply_verified_paystack_payment(text,text,bigint,text,text,text,uuid,text)'::regprocedure) INTO definition;
  IF position('v_payment.amount * 100' in definition) = 0 THEN
    RAISE EXCEPTION 'Unexpected verified-payment RPC definition';
  END IF;
  definition := replace(definition, 'v_payment.amount * 100', 'v_payment.amount');
  definition := replace(definition, 'v_payment.status NOT IN (''pending'',''initiated'')', 'v_payment.status NOT IN (''pending'',''initiated'',''failed'')');
  EXECUTE definition;

  SELECT pg_get_functiondef('public.apply_failed_paystack_payment(text,text,bigint,text,text,text)'::regprocedure) INTO definition;
  IF position('v_payment.amount*100' in definition) = 0 THEN
    RAISE EXCEPTION 'Unexpected failed-payment RPC definition';
  END IF;
  definition := replace(definition, 'v_payment.amount*100', 'v_payment.amount');
  EXECUTE definition;
END;
$migration$;

ALTER TABLE public.refunds ADD COLUMN IF NOT EXISTS provider_id bigint;
CREATE UNIQUE INDEX IF NOT EXISTS refunds_provider_id_uq ON public.refunds(provider_id) WHERE provider_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS refunds_payment_status_idx ON public.refunds(payment_id,status);

-- The service role alone writes payments and refunds; authenticated clients
-- retain their existing scoped read policies.
REVOKE INSERT, UPDATE, DELETE ON public.payments, public.refunds FROM anon, authenticated;

CREATE OR REPLACE FUNCTION public.guard_payment_transition()
RETURNS trigger LANGUAGE plpgsql AS $guard$
BEGIN
  IF NEW.amount <> OLD.amount OR NEW.reference <> OLD.reference OR NEW.user_id IS DISTINCT FROM OLD.user_id
     OR NEW.delivery_id IS DISTINCT FROM OLD.delivery_id OR NEW.waybill_id IS DISTINCT FROM OLD.waybill_id
     OR NEW.market_run_id IS DISTINCT FROM OLD.market_run_id
     OR NEW.investment_application_id IS DISTINCT FROM OLD.investment_application_id THEN
    RAISE EXCEPTION 'Payment identity and amount are immutable';
  END IF;
  IF NEW.status <> OLD.status AND NOT (
    (OLD.status='pending' AND NEW.status IN ('initiated','successful','failed','cancelled','under_review')) OR
    (OLD.status='initiated' AND NEW.status IN ('successful','failed','cancelled','under_review')) OR
    (OLD.status='failed' AND NEW.status='successful') OR
    (OLD.status='successful' AND NEW.status IN ('under_review','refunded','reversed')) OR
    (OLD.status='under_review' AND NEW.status IN ('successful','refunded'))
  ) THEN RAISE EXCEPTION 'Invalid payment status transition'; END IF;
  RETURN NEW;
END;
$guard$;
CREATE TRIGGER payments_transition_guard BEFORE UPDATE ON public.payments
FOR EACH ROW EXECUTE FUNCTION public.guard_payment_transition();
REVOKE ALL ON FUNCTION public.guard_payment_transition() FROM PUBLIC, anon, authenticated;

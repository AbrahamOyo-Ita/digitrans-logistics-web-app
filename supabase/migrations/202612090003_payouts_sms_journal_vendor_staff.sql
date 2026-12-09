-- Paystack rider payouts, SMS delivery, 15-minute password resets, a double-entry
-- journal over the financial ledger, and vendor staff sub-accounts. Additive only.

-- 1. Paystack Transfers for rider withdrawals (PRD 10.4).
ALTER TABLE public.withdrawal_requests ADD COLUMN IF NOT EXISTS transfer_reference text;
ALTER TABLE public.withdrawal_requests ADD COLUMN IF NOT EXISTS transfer_code text;
ALTER TABLE public.withdrawal_requests ADD COLUMN IF NOT EXISTS transfer_status text;
ALTER TABLE public.withdrawal_requests ADD COLUMN IF NOT EXISTS failure_reason text;
CREATE UNIQUE INDEX IF NOT EXISTS withdrawal_requests_transfer_reference_key ON public.withdrawal_requests(transfer_reference) WHERE transfer_reference IS NOT NULL;
ALTER TABLE public.riders ADD COLUMN IF NOT EXISTS paystack_recipient_code text;
ALTER TABLE public.riders ADD COLUMN IF NOT EXISTS paystack_recipient_account text;

-- 2. SMS / WhatsApp delivery queue (PRD 16).
CREATE TABLE IF NOT EXISTS public.sms_outbox (
  id uuid PRIMARY KEY,
  user_id uuid REFERENCES public.users(id) ON DELETE CASCADE,
  notification_id text REFERENCES public.notifications(id) ON DELETE CASCADE,
  phone text NOT NULL,
  message text NOT NULL CHECK (char_length(message) BETWEEN 1 AND 480),
  status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','processing','sent','failed','abandoned')),
  attempts integer NOT NULL DEFAULT 0,
  next_attempt_at timestamptz NOT NULL DEFAULT now(),
  provider_reference text,
  last_error text,
  created_at timestamptz NOT NULL DEFAULT now(),
  sent_at timestamptz
);
CREATE INDEX IF NOT EXISTS sms_outbox_pending_idx ON public.sms_outbox(next_attempt_at) WHERE status IN ('pending','failed');
CREATE UNIQUE INDEX IF NOT EXISTS sms_outbox_notification_key ON public.sms_outbox(notification_id) WHERE notification_id IS NOT NULL;

-- 3. Password reset links expire after 15 minutes and work once (PRD 4.4).
CREATE TABLE IF NOT EXISTS public.password_reset_requests (
  token_digest text PRIMARY KEY CHECK (token_digest ~ '^[0-9a-f]{64}$'),
  user_id uuid NOT NULL REFERENCES public.users(id) ON DELETE CASCADE,
  expires_at timestamptz NOT NULL,
  used_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS password_reset_requests_user_idx ON public.password_reset_requests(user_id,created_at DESC);

-- 4. Double-entry journal (PRD 10.1, 23.3): every ledger entry posts one debit and
-- one equal credit, so the books always balance to the kobo.
CREATE TABLE IF NOT EXISTS public.financial_journal (
  id bigserial PRIMARY KEY,
  ledger_id text NOT NULL REFERENCES public.financial_ledger(id),
  account text NOT NULL,
  debit bigint NOT NULL DEFAULT 0 CHECK (debit >= 0),
  credit bigint NOT NULL DEFAULT 0 CHECK (credit >= 0),
  created_at timestamptz NOT NULL DEFAULT now(),
  CHECK ((debit = 0) <> (credit = 0))
);
CREATE INDEX IF NOT EXISTS financial_journal_ledger_idx ON public.financial_journal(ledger_id);
CREATE INDEX IF NOT EXISTS financial_journal_account_idx ON public.financial_journal(account);

CREATE OR REPLACE FUNCTION public.ledger_journal_accounts(p_type text, p_amount bigint, OUT debit_account text, OUT credit_account text)
LANGUAGE plpgsql IMMUTABLE AS $$
BEGIN
  CASE p_type
    WHEN 'customer_payment' THEN debit_account:='cash_paystack'; credit_account:='customer_receipts';
    WHEN 'customer_refund' THEN debit_account:='customer_receipts'; credit_account:='cash_paystack';
    WHEN 'investment_funding_review' THEN debit_account:='cash_paystack'; credit_account:='investor_funds_pending';
    WHEN 'investment_funding' THEN debit_account:='cash_paystack'; credit_account:='investor_capital';
    WHEN 'investment_earning' THEN debit_account:='investor_returns_expense'; credit_account:='investor_payable';
    WHEN 'investment_withdrawal' THEN debit_account:='investor_payable'; credit_account:='cash_bank';
    WHEN 'rider_earning' THEN debit_account:='customer_receipts'; credit_account:='rider_payable';
    WHEN 'digitrans_share' THEN debit_account:='customer_receipts'; credit_account:='delivery_revenue';
    WHEN 'cash_collected_by_rider' THEN debit_account:='rider_cash_held'; credit_account:='customer_receipts';
    WHEN 'rider_cash_offset' THEN debit_account:='rider_payable'; credit_account:='rider_cash_held';
    WHEN 'rider_cash_remitted' THEN debit_account:='cash_office'; credit_account:='rider_cash_held';
    WHEN 'rider_payout' THEN debit_account:='rider_payable'; credit_account:='cash_bank';
    WHEN 'rider_withdrawal' THEN debit_account:='rider_payable'; credit_account:='cash_bank';
    WHEN 'rider_withdrawal_transfer' THEN debit_account:='rider_payable'; credit_account:='cash_paystack';
    WHEN 'rider_withdrawal_reversed' THEN debit_account:='cash_paystack'; credit_account:='rider_payable';
    ELSE
      IF p_amount >= 0 THEN debit_account:='unclassified_debits'; credit_account:='unclassified_credits';
      ELSE debit_account:='unclassified_credits'; credit_account:='unclassified_debits'; END IF;
  END CASE;
END;
$$;

CREATE OR REPLACE FUNCTION public.post_ledger_to_journal()
RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE accounts record; v_amount bigint := abs(NEW.amount);
BEGIN
  IF v_amount = 0 THEN RETURN NEW; END IF;
  SELECT * INTO accounts FROM public.ledger_journal_accounts(NEW.type, NEW.amount);
  INSERT INTO public.financial_journal(ledger_id,account,debit,credit,created_at) VALUES
    (NEW.id,accounts.debit_account,v_amount,0,COALESCE(NEW.created_at,now())),
    (NEW.id,accounts.credit_account,0,v_amount,COALESCE(NEW.created_at,now()));
  RETURN NEW;
END;
$$;
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_trigger WHERE tgname='financial_ledger_post_journal') THEN
    CREATE TRIGGER financial_ledger_post_journal AFTER INSERT ON public.financial_ledger
      FOR EACH ROW EXECUTE FUNCTION public.post_ledger_to_journal();
  END IF;
END $$;

CREATE OR REPLACE FUNCTION public.reject_journal_mutation()
RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN RAISE EXCEPTION 'Journal entries are append-only.' USING ERRCODE = '55000'; END;
$$;
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_trigger WHERE tgname='financial_journal_append_only') THEN
    CREATE TRIGGER financial_journal_append_only BEFORE UPDATE OR DELETE ON public.financial_journal
      FOR EACH ROW EXECUTE FUNCTION public.reject_journal_mutation();
  END IF;
END $$;

-- Post every existing ledger entry once.
INSERT INTO public.financial_journal(ledger_id,account,debit,credit,created_at)
SELECT l.id,x.account,x.debit,x.credit,COALESCE(l.created_at,now())
FROM public.financial_ledger l
CROSS JOIN LATERAL public.ledger_journal_accounts(l.type,l.amount) a
CROSS JOIN LATERAL (VALUES (a.debit_account,abs(l.amount),0::bigint),(a.credit_account,0::bigint,abs(l.amount))) x(account,debit,credit)
WHERE l.amount <> 0 AND NOT EXISTS (SELECT 1 FROM public.financial_journal j WHERE j.ledger_id=l.id);

-- 5. Vendor staff sub-accounts with roles (PRD 11).
CREATE TABLE IF NOT EXISTS public.vendor_members (
  id uuid PRIMARY KEY,
  vendor_id uuid NOT NULL REFERENCES public.vendors(user_id) ON DELETE CASCADE,
  user_id uuid NOT NULL UNIQUE REFERENCES public.users(id) ON DELETE CASCADE,
  email text NOT NULL CHECK (email = lower(email)),
  full_name text NOT NULL,
  role text NOT NULL CHECK (role IN ('manager','dispatcher','viewer')),
  status text NOT NULL DEFAULT 'invited' CHECK (status IN ('invited','active','revoked')),
  token_digest text CHECK (token_digest IS NULL OR token_digest ~ '^[0-9a-f]{64}$'),
  token_expires_at timestamptz,
  invited_by uuid REFERENCES public.users(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  accepted_at timestamptz
);
CREATE INDEX IF NOT EXISTS vendor_members_vendor_idx ON public.vendor_members(vendor_id,created_at DESC);

ALTER TABLE public.sms_outbox ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.password_reset_requests ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.financial_journal ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.vendor_members ENABLE ROW LEVEL SECURITY;
REVOKE ALL PRIVILEGES ON TABLE public.sms_outbox,public.password_reset_requests,public.financial_journal,public.vendor_members FROM anon,authenticated;
GRANT SELECT,INSERT,UPDATE ON TABLE public.sms_outbox,public.password_reset_requests,public.vendor_members TO service_role;
GRANT SELECT,INSERT ON TABLE public.financial_journal TO service_role;
GRANT USAGE,SELECT ON SEQUENCE public.financial_journal_id_seq TO service_role;

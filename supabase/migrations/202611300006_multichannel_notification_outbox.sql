CREATE TABLE public.multichannel_notification_outbox (
  id uuid PRIMARY KEY,
  user_id uuid NOT NULL REFERENCES public.users(id) ON DELETE CASCADE,
  notification_id text NOT NULL REFERENCES public.notifications(id) ON DELETE CASCADE,
  channels text[] NOT NULL DEFAULT ARRAY['push','sms','whatsapp'],
  payload jsonb NOT NULL,
  status text NOT NULL DEFAULT 'pending' CHECK(status IN ('pending','processing','delivered','failed')),
  attempts integer NOT NULL DEFAULT 0,
  next_attempt_at timestamptz NOT NULL DEFAULT now(),
  provider_reference text,
  last_error text,
  created_at timestamptz NOT NULL DEFAULT now(),
  delivered_at timestamptz
);
CREATE INDEX multichannel_outbox_pending_idx ON public.multichannel_notification_outbox(next_attempt_at,created_at) WHERE status IN ('pending','failed');
ALTER TABLE public.multichannel_notification_outbox ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.multichannel_notification_outbox FROM anon,authenticated;
GRANT SELECT,INSERT,UPDATE ON TABLE public.multichannel_notification_outbox TO service_role;

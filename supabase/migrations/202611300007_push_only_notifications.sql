ALTER TABLE public.multichannel_notification_outbox
  ALTER COLUMN channels SET DEFAULT ARRAY['push']::text[];

UPDATE public.multichannel_notification_outbox
SET channels=ARRAY['push']::text[]
WHERE status IN ('pending','failed','processing');

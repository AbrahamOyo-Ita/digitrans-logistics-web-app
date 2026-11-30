CREATE TABLE public.request_rate_limits (
  key_hash text NOT NULL,
  window_start timestamptz NOT NULL,
  hits integer NOT NULL DEFAULT 1 CHECK(hits>0),
  expires_at timestamptz NOT NULL,
  PRIMARY KEY(key_hash,window_start)
);
CREATE INDEX request_rate_limits_expiry_idx ON public.request_rate_limits(expires_at);
ALTER TABLE public.request_rate_limits ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.request_rate_limits FROM anon,authenticated;
GRANT SELECT,INSERT,UPDATE,DELETE ON TABLE public.request_rate_limits TO service_role;

CREATE OR REPLACE FUNCTION public.consume_request_rate_limit(
  p_key_hash text,
  p_window_seconds integer,
  p_limit integer
) RETURNS TABLE(allowed boolean,remaining integer,reset_at timestamptz)
LANGUAGE plpgsql SECURITY DEFINER SET search_path=public AS $$
DECLARE
  v_window timestamptz;
  v_hits integer;
BEGIN
  IF length(p_key_hash)<>64 OR p_window_seconds<1 OR p_window_seconds>86400 OR p_limit<1 OR p_limit>10000 THEN
    RAISE EXCEPTION 'invalid rate limit parameters';
  END IF;
  v_window=to_timestamp(floor(extract(epoch FROM clock_timestamp())/p_window_seconds)*p_window_seconds);
  INSERT INTO public.request_rate_limits(key_hash,window_start,hits,expires_at)
  VALUES(p_key_hash,v_window,1,v_window+make_interval(secs=>p_window_seconds))
  ON CONFLICT(key_hash,window_start) DO UPDATE SET hits=public.request_rate_limits.hits+1
  RETURNING hits INTO v_hits;
  RETURN QUERY SELECT v_hits<=p_limit,greatest(0,p_limit-v_hits),v_window+make_interval(secs=>p_window_seconds);
END $$;
REVOKE ALL ON FUNCTION public.consume_request_rate_limit(text,integer,integer) FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION public.consume_request_rate_limit(text,integer,integer) TO service_role;

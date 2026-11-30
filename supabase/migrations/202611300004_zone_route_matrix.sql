CREATE TABLE public.zone_route_rates (
  id text PRIMARY KEY,
  origin_zone_id text NOT NULL REFERENCES public.service_zones(id),
  destination_zone_id text NOT NULL REFERENCES public.service_zones(id),
  distance_km numeric(8,2) NOT NULL CHECK(distance_km>0 AND distance_km<=250),
  active smallint NOT NULL DEFAULT 1 CHECK(active IN (0,1)),
  created_by uuid REFERENCES public.users(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE(origin_zone_id,destination_zone_id)
);
CREATE INDEX zone_route_rates_lookup_idx ON public.zone_route_rates(origin_zone_id,destination_zone_id) WHERE active=1;
ALTER TABLE public.zone_route_rates ENABLE ROW LEVEL SECURITY;
CREATE POLICY zone_route_rates_public_read ON public.zone_route_rates FOR SELECT TO anon,authenticated USING(active=1);
REVOKE INSERT,UPDATE,DELETE ON TABLE public.zone_route_rates FROM anon,authenticated;
GRANT SELECT,INSERT,UPDATE,DELETE ON TABLE public.zone_route_rates TO service_role;

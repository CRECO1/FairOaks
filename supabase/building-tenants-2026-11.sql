-- Property map: hand edits to a building's tenant list. Additive and safe to run twice.
-- Server-only: row level security on, no browser grants; the API uses the service key.
create table if not exists public.crm_building_tenants (
  business_unit text not null,
  building_key  text not null,
  name          text not null,
  suite         text not null default '',
  hidden        boolean not null default false,  -- true = "this business is not there any more"
  updated_by    uuid,
  updated_at    timestamptz not null default now(),
  primary key (business_unit, building_key, name, suite)
);
alter table public.crm_building_tenants enable row level security;
revoke all on public.crm_building_tenants from anon, authenticated;

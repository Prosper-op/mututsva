create table if not exists public.companies (
  id text primary key,
  name text not null unique,
  base_currency text not null default 'USD' check (base_currency ~ '^[A-Z]{3}$'),
  tax_jurisdiction text not null default 'ZW',
  active boolean not null default true,
  created_at timestamptz not null default now()
);

insert into public.companies(id, name, base_currency, tax_jurisdiction)
values ('COMP-DEFAULT', 'Mututsva Group', 'USD', 'ZW')
on conflict (id) do nothing;

create table if not exists public.stations (
  id text primary key,
  name text not null unique,
  currency text not null default 'USD' check (currency ~ '^[A-Z]{3}$'),
  tolerance double precision not null default 150 check (tolerance >= 0),
  company_id text references public.companies(id) on delete restrict,
  active boolean not null default true,
  created_at timestamptz not null default now()
);

alter table public.stations add column if not exists company_id text references public.companies(id) on delete restrict;
update public.stations set company_id = 'COMP-DEFAULT' where company_id is null;
alter table public.stations alter column company_id set not null;

create table if not exists public.profiles (
  id uuid primary key references auth.users(id) on delete cascade,
  name text not null,
  email text not null unique,
  role text not null check (role in (
    'System Administrator',
    'Station Manager',
    'Supervisor',
    'Cashier',
    'Fuel Attendant',
    'Accountant'
  )),
  active boolean not null default true,
  company_id text references public.companies(id) on delete restrict,
  station_id text references public.stations(id) on delete restrict,
  created_at timestamptz not null default now(),
  check (
    (role = 'System Administrator' and station_id is null)
    or (role <> 'System Administrator' and station_id is not null)
  )
);

alter table public.profiles add column if not exists company_id text references public.companies(id) on delete restrict;
update public.profiles p set company_id = s.company_id
from public.stations s
where p.station_id = s.id and p.company_id is null;

alter table public.profiles drop constraint if exists profiles_role_check;
alter table public.profiles add constraint profiles_role_check check (role in (
  'System Administrator',
  'Company Manager',
  'Station Manager',
  'Supervisor',
  'Cashier',
  'Fuel Attendant',
  'Accountant'
));

create index if not exists profiles_station_id_idx on public.profiles(station_id);
create index if not exists profiles_company_id_idx on public.profiles(company_id);

create table if not exists public.profile_stations (
  profile_id uuid not null references public.profiles(id) on delete cascade,
  station_id text not null references public.stations(id) on delete cascade,
  created_at timestamptz not null default now(),
  primary key (profile_id, station_id)
);

insert into public.profile_stations(profile_id, station_id)
select id, station_id from public.profiles
where station_id is not null and role <> 'System Administrator'
on conflict do nothing;

create index if not exists profile_stations_station_id_idx on public.profile_stations(station_id);

create table if not exists public.station_data (
  station_id text primary key references public.stations(id) on delete cascade,
  version bigint not null default 1 check (version > 0),
  data jsonb not null default '{}'::jsonb,
  updated_at timestamptz not null default now()
);

create table if not exists public.platform_audit (
  id bigint generated always as identity primary key,
  user_id uuid references auth.users(id) on delete set null,
  user_name text not null,
  event text not null,
  created_at timestamptz not null default now()
);

create table if not exists public.legacy_imports (
  source text primary key,
  status text not null check (status in ('running', 'complete')),
  started_at timestamptz not null default now(),
  completed_at timestamptz
);

alter table public.stations enable row level security;
alter table public.companies enable row level security;
alter table public.profiles enable row level security;
alter table public.profile_stations enable row level security;
alter table public.station_data enable row level security;
alter table public.platform_audit enable row level security;
alter table public.legacy_imports enable row level security;

revoke all on public.companies, public.stations, public.profiles, public.profile_stations, public.station_data, public.platform_audit
  from anon, authenticated;
revoke all on public.legacy_imports from anon, authenticated;
grant all on public.companies, public.stations, public.profiles, public.profile_stations, public.station_data, public.platform_audit
  to service_role;
grant all on public.legacy_imports to service_role;
grant usage, select on sequence public.platform_audit_id_seq to service_role;

create or replace function public.bootstrap_first_admin(
  p_user_id uuid,
  p_name text,
  p_email text,
  p_station_id text,
  p_station_name text,
  p_station_data jsonb
)
returns boolean
language plpgsql
security definer
set search_path = ''
as $$
begin
  if auth.role() <> 'service_role' then
    raise exception 'service role required' using errcode = '42501';
  end if;

  perform pg_advisory_xact_lock(hashtext('mututsva-bootstrap-first-admin'));
  if exists (select 1 from public.profiles) then
    return false;
  end if;

  insert into public.stations(id, name, company_id) values (p_station_id, p_station_name, 'COMP-DEFAULT');
  insert into public.profiles(id, name, email, role, station_id)
    values (p_user_id, p_name, lower(p_email), 'System Administrator', null);
  insert into public.station_data(station_id, version, data)
    values (p_station_id, 1, p_station_data);
  return true;
end;
$$;

create or replace function public.save_station_data(
  p_station_id text,
  p_expected_version bigint,
  p_data jsonb
)
returns boolean
language plpgsql
security definer
set search_path = ''
as $$
declare
  affected integer;
begin
  if auth.role() <> 'service_role' then
    raise exception 'service role required' using errcode = '42501';
  end if;

  insert into public.station_data(station_id, version, data, updated_at)
    values (p_station_id, 1, p_data, now())
    on conflict (station_id) do update
      set version = public.station_data.version + 1,
          data = excluded.data,
          updated_at = now()
      where public.station_data.version = p_expected_version;

  get diagnostics affected = row_count;
  return affected = 1;
end;
$$;

revoke all on function public.bootstrap_first_admin(uuid, text, text, text, text, jsonb)
  from public, anon, authenticated;
revoke all on function public.save_station_data(text, bigint, jsonb)
  from public, anon, authenticated;
grant execute on function public.bootstrap_first_admin(uuid, text, text, text, text, jsonb)
  to service_role;
grant execute on function public.save_station_data(text, bigint, jsonb)
  to service_role;

create or replace function public.save_station_data_with_settings(
  p_station_id text,
  p_expected_version bigint,
  p_data jsonb,
  p_station_name text,
  p_currency text,
  p_tolerance double precision
)
returns boolean
language plpgsql
security definer
set search_path = ''
as $$
declare
  affected integer;
begin
  if auth.role() <> 'service_role' then
    raise exception 'service role required' using errcode = '42501';
  end if;

  update public.station_data
    set version = version + 1, data = p_data, updated_at = now()
    where station_id = p_station_id and version = p_expected_version;

  get diagnostics affected = row_count;
  if affected <> 1 then
    return false;
  end if;

  update public.stations
    set name = p_station_name, currency = p_currency, tolerance = p_tolerance
    where id = p_station_id;
  return true;
end;
$$;

revoke all on function public.save_station_data_with_settings(text, bigint, jsonb, text, text, double precision)
  from public, anon, authenticated;
grant execute on function public.save_station_data_with_settings(text, bigint, jsonb, text, text, double precision)
  to service_role;

create or replace function public.set_profile_access(
  p_profile_id uuid,
  p_role text,
  p_company_id text,
  p_station_ids text[]
)
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  first_station_id text;
begin
  if auth.role() <> 'service_role' then
    raise exception 'service role required' using errcode = '42501';
  end if;

  if p_role = 'System Administrator' then
    p_company_id := null;
    p_station_ids := array[]::text[];
    first_station_id := null;
  else
    if p_company_id is null or coalesce(array_length(p_station_ids, 1), 0) = 0 then
      raise exception 'company and station access required' using errcode = '22023';
    end if;
    if exists (
      select 1
      from unnest(p_station_ids) assigned(station_id)
      left join public.stations s on s.id = assigned.station_id
      where s.id is null or not s.active or s.company_id <> p_company_id
    ) then
      raise exception 'station access must be active and within the assigned company' using errcode = '22023';
    end if;
    first_station_id := p_station_ids[1];
  end if;

  update public.profiles
    set role = p_role, company_id = p_company_id, station_id = first_station_id
    where id = p_profile_id;
  if not found then
    raise exception 'profile not found' using errcode = 'P0002';
  end if;

  delete from public.profile_stations where profile_id = p_profile_id;
  insert into public.profile_stations(profile_id, station_id)
    select p_profile_id, assigned.station_id
    from (select distinct unnest(p_station_ids) as station_id) assigned;
end;
$$;

revoke all on function public.set_profile_access(uuid, text, text, text[])
  from public, anon, authenticated;
grant execute on function public.set_profile_access(uuid, text, text, text[])
  to service_role;

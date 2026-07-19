-- ============================================================
-- Energy Monitor MVP — Supabase schema
-- Run this once in: Supabase Dashboard -> SQL Editor -> New query
-- ============================================================

create extension if not exists pgcrypto;

-- ------------------------------------------------------------
-- Core tables
-- ------------------------------------------------------------

-- A site = one building / installation (House A, Shop B, ...)
create table if not exists sites (
  id         uuid primary key default gen_random_uuid(),
  name       text not null,
  location   text,
  created_at timestamptz not null default now()
);

-- A device = one ESP32 energy node installed at a site.
-- device_key is the secret the device uses to authenticate uploads.
create table if not exists devices (
  id         uuid primary key default gen_random_uuid(),
  site_id    uuid not null references sites(id) on delete cascade,
  device_key text not null unique,
  name       text not null default 'Energy Node',
  last_seen  timestamptz,
  created_at timestamptz not null default now()
);

-- A source = one energy input at a site, wired to one CT channel
-- on the device (one clamp per incoming cable at the changeover switch).
create table if not exists sources (
  id      uuid primary key default gen_random_uuid(),
  site_id uuid not null references sites(id) on delete cascade,
  channel smallint not null,           -- CT channel index on the device: 0, 1, 2
  kind    text not null check (kind in ('grid','generator','solar','battery','load')),
  name    text not null,
  unique (site_id, channel)
);

-- One row per source per report interval (~1 minute).
-- power_w is real power if the voltage sensor is fitted,
-- otherwise an estimate (Irms x assumed mains voltage).
create table if not exists readings (
  id          bigint generated always as identity primary key,
  device_id   uuid not null references devices(id) on delete cascade,
  channel     smallint not null,
  ts          timestamptz not null,
  irms        numeric(10,3) not null,  -- amps RMS, averaged over the interval
  power_w     numeric(10,1) not null,  -- watts
  voltage     numeric(6,1),            -- volts RMS; null when no voltage sensor
  inserted_at timestamptz not null default now()
);

create index if not exists readings_device_ts on readings (device_id, ts desc);
create index if not exists readings_ts        on readings (ts desc);

-- ------------------------------------------------------------
-- Ingest function (the ONLY write path for devices)
-- Devices call POST /rest/v1/rpc/ingest_readings with the anon key.
-- The device_key is validated here, server-side, so the anon key
-- alone cannot write data for a device it doesn't own.
-- ------------------------------------------------------------

create or replace function ingest_readings(p_device_key text, p_readings jsonb)
returns integer
language plpgsql
security definer
set search_path = public
as $$
declare
  v_device devices%rowtype;
  v_count  integer;
begin
  select * into v_device from devices where device_key = p_device_key;
  if not found then
    raise exception 'invalid device key';
  end if;

  insert into readings (device_id, channel, ts, irms, power_w, voltage)
  select
    v_device.id,
    (r->>'ch')::smallint,
    to_timestamp((r->>'ts')::bigint),
    (r->>'i')::numeric,
    (r->>'p')::numeric,
    nullif(r->>'v','')::numeric
  from jsonb_array_elements(p_readings) as r
  where (r->>'ts')::bigint > 1000000000     -- drop rows with an unsynced clock
    and (r->>'ts')::bigint < extract(epoch from now())::bigint + 300;

  get diagnostics v_count = row_count;

  update devices set last_seen = now() where id = v_device.id;
  return v_count;
end;
$$;

revoke all on function ingest_readings(text, jsonb) from public;
grant execute on function ingest_readings(text, jsonb) to anon;

-- ------------------------------------------------------------
-- Read views for the dashboard
-- ------------------------------------------------------------

-- Latest reading per device+channel (live values).
create or replace view latest_readings
with (security_invoker = true) as
select distinct on (device_id, channel)
  device_id, channel, ts, irms, power_w, voltage
from readings
order by device_id, channel, ts desc;

-- 5-minute averages for charts (keeps dashboard queries small).
create or replace view readings_5min
with (security_invoker = true) as
select
  device_id,
  channel,
  date_bin('5 minutes', ts, timestamptz '2000-01-01') as bucket,
  round(avg(power_w), 1) as power_w,
  round(avg(irms), 3)    as irms,
  round(avg(voltage), 1) as voltage,
  count(*)               as n
from readings
where ts > now() - interval '7 days'
group by 1, 2, 3;

-- Daily kWh per site/channel (assumes ~1 reading per minute).
create or replace view daily_usage
with (security_invoker = true) as
select
  d.site_id,
  r.device_id,
  r.channel,
  (r.ts at time zone 'Africa/Lagos')::date as day,
  round(sum(r.power_w) / 60.0 / 1000.0, 3) as kwh
from readings r
join devices d on d.id = r.device_id
group by 1, 2, 3, 4;

-- ------------------------------------------------------------
-- Row Level Security
-- MVP: anonymous READ everywhere, no direct writes (writes only
-- go through ingest_readings above). Before onboarding real
-- customers, replace the read policies with per-user auth.
-- ------------------------------------------------------------

alter table sites    enable row level security;
alter table devices  enable row level security;
alter table sources  enable row level security;
alter table readings enable row level security;

drop policy if exists "anon read sites"    on sites;
drop policy if exists "anon read devices"  on devices;
drop policy if exists "anon read sources"  on sources;
drop policy if exists "anon read readings" on readings;

create policy "anon read sites"    on sites    for select to anon using (true);
create policy "anon read devices"  on devices  for select to anon using (true);
create policy "anon read sources"  on sources  for select to anon using (true);
create policy "anon read readings" on readings for select to anon using (true);

-- ------------------------------------------------------------
-- Demo seed data (safe to keep; delete when you go live)
-- The simulator and default firmware config use these keys.
-- ------------------------------------------------------------

insert into sites (id, name, location) values
  ('a0000000-0000-4000-8000-000000000001', 'Demo House A', 'Lagos'),
  ('a0000000-0000-4000-8000-000000000002', 'Demo Shop B',  'Enugu')
on conflict (id) do nothing;

insert into devices (id, site_id, device_key, name) values
  ('d0000000-0000-4000-8000-000000000001', 'a0000000-0000-4000-8000-000000000001', 'demo-key-house-a', 'Node - House A'),
  ('d0000000-0000-4000-8000-000000000002', 'a0000000-0000-4000-8000-000000000002', 'demo-key-shop-b',  'Node - Shop B')
on conflict (id) do nothing;

insert into sources (site_id, channel, kind, name) values
  ('a0000000-0000-4000-8000-000000000001', 0, 'grid',      'NEPA'),
  ('a0000000-0000-4000-8000-000000000001', 1, 'generator', 'Generator'),
  ('a0000000-0000-4000-8000-000000000002', 0, 'grid',      'NEPA'),
  ('a0000000-0000-4000-8000-000000000002', 1, 'solar',     'Solar + Inverter')
on conflict (site_id, channel) do nothing;
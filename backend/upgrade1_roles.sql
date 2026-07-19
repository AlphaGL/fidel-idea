-- ============================================================
-- UPGRADE 1 — Solar on House A + user accounts with roles
-- Run this in Supabase SQL Editor AFTER schema.sql.
-- Safe to run more than once.
-- ============================================================

-- ------------------------------------------------------------
-- 1) Add solar to Demo House A (CT channel 2)
-- ------------------------------------------------------------
insert into sources (site_id, channel, kind, name) values
  ('a0000000-0000-4000-8000-000000000001', 2, 'solar', 'Solar')
on conflict (site_id, channel) do nothing;

-- ------------------------------------------------------------
-- 2) User profiles: every account is 'installer' or 'customer'.
-- The role is chosen at sign-up and stored automatically by the
-- trigger below.
-- ------------------------------------------------------------
create table if not exists profiles (
  id         uuid primary key references auth.users(id) on delete cascade,
  role       text not null default 'customer' check (role in ('installer','customer')),
  full_name  text,
  created_at timestamptz not null default now()
);

alter table profiles enable row level security;

drop policy if exists "read own profile" on profiles;
create policy "read own profile" on profiles
  for select to authenticated using (id = auth.uid());

create or replace function handle_new_user()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
begin
  insert into profiles (id, role, full_name)
  values (
    new.id,
    case when new.raw_user_meta_data->>'role' in ('installer','customer')
         then new.raw_user_meta_data->>'role'
         else 'customer' end,
    coalesce(new.raw_user_meta_data->>'full_name', '')
  )
  on conflict (id) do nothing;
  return new;
end;
$$;

drop trigger if exists on_auth_user_created on auth.users;
create trigger on_auth_user_created
  after insert on auth.users
  for each row execute function handle_new_user();

-- ------------------------------------------------------------
-- 3) Site ownership: which installer manages it, which customer
-- lives/works there.
-- ------------------------------------------------------------
alter table sites
  add column if not exists installer_id uuid references auth.users(id),
  add column if not exists customer_id  uuid references auth.users(id);

-- ------------------------------------------------------------
-- 4) Demo convenience: on first login, an installer claims all
-- unassigned sites; a customer claims one unclaimed site.
-- (In the real product, installers will create sites and invite
-- their customers instead.)
-- ------------------------------------------------------------
create or replace function claim_demo_access()
returns integer
language plpgsql
security definer
set search_path = public
as $$
declare
  v_role  text;
  v_count integer := 0;
begin
  select role into v_role from profiles where id = auth.uid();

  if v_role = 'installer' then
    update sites set installer_id = auth.uid() where installer_id is null;
    get diagnostics v_count = row_count;
  elsif v_role = 'customer' then
    update sites set customer_id = auth.uid()
    where id = (select id from sites where customer_id is null order by name limit 1);
    get diagnostics v_count = row_count;
  end if;

  return v_count;
end;
$$;

revoke all on function claim_demo_access() from public;
grant execute on function claim_demo_access() to authenticated;

-- ------------------------------------------------------------
-- 5) Lock the data down: replace open anonymous reading with
-- per-account access. You now MUST be signed in to see data,
-- and you only see sites linked to your account.
-- ------------------------------------------------------------
drop policy if exists "anon read sites"    on sites;
drop policy if exists "anon read devices"  on devices;
drop policy if exists "anon read sources"  on sources;
drop policy if exists "anon read readings" on readings;

drop policy if exists "own sites"    on sites;
drop policy if exists "own devices"  on devices;
drop policy if exists "own sources"  on sources;
drop policy if exists "own readings" on readings;

create policy "own sites" on sites
  for select to authenticated
  using (installer_id = auth.uid() or customer_id = auth.uid());

create policy "own devices" on devices
  for select to authenticated
  using (exists (
    select 1 from sites s
    where s.id = devices.site_id
      and (s.installer_id = auth.uid() or s.customer_id = auth.uid())
  ));

create policy "own sources" on sources
  for select to authenticated
  using (exists (
    select 1 from sites s
    where s.id = sources.site_id
      and (s.installer_id = auth.uid() or s.customer_id = auth.uid())
  ));

create policy "own readings" on readings
  for select to authenticated
  using (exists (
    select 1 from devices d
    join sites s on s.id = d.site_id
    where d.id = readings.device_id
      and (s.installer_id = auth.uid() or s.customer_id = auth.uid())
  ));

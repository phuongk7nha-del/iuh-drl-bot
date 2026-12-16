-- IUH DRL Bot: Supabase schema & RLS (Free Tier)

create table if not exists public.bot_state (
  id text primary key,
  snapshot jsonb not null,
  updated_at timestamptz not null default now()
);

create table if not exists public.device_tokens (
  token text primary key,
  user_id uuid not null references auth.users(id) on delete cascade,
  platform text not null default 'android',
  updated_at timestamptz not null default now()
);

alter table public.bot_state enable row level security;
alter table public.device_tokens enable row level security;

drop policy if exists "bot_state_authenticated_select" on public.bot_state;
create policy "bot_state_authenticated_select"
  on public.bot_state
  for select
  to authenticated
  using (true);

drop policy if exists "device_tokens_owner_all" on public.device_tokens;
create policy "device_tokens_owner_all"
  on public.device_tokens
  for all
  to authenticated
  using (auth.uid() = user_id)
  with check (auth.uid() = user_id);

create table if not exists public.user_config (
  user_id uuid primary key references auth.users(id) on delete cascade,
  auto_register_enabled boolean not null default false,
  auto_register_days int[] not null default '{}',
  buffer_minutes int not null default 30,
  updated_at timestamptz not null default now()
);

alter table public.user_config enable row level security;

drop policy if exists "user_config_owner_all" on public.user_config;
create policy "user_config_owner_all"
  on public.user_config
  for all
  to authenticated
  using (auth.uid() = user_id)
  with check (auth.uid() = user_id);

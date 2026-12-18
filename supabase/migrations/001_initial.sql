-- Acquire Supabase schema: auth profiles, lobbies, authoritative state, moves, and push subscriptions.

create extension if not exists citext;

create table if not exists public.profiles (
  id uuid primary key references auth.users(id) on delete cascade,
  username citext not null unique,
  display_name text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create table if not exists public.games (
  id uuid primary key default gen_random_uuid(),
  code text not null unique,
  host_id uuid not null references public.profiles(id) on delete cascade,
  status text not null default 'lobby' check (status in ('lobby', 'active', 'finished')),
  max_players integer not null default 6 check (max_players between 2 and 6),
  current_player_index integer,
  version integer not null default 0,
  created_at timestamptz not null default now(),
  started_at timestamptz,
  ended_at timestamptz,
  updated_at timestamptz not null default now()
);

create table if not exists public.game_players (
  game_id uuid not null references public.games(id) on delete cascade,
  user_id uuid not null references public.profiles(id) on delete cascade,
  seat_index integer not null check (seat_index between 0 and 5),
  joined_at timestamptz not null default now(),
  primary key (game_id, user_id),
  unique (game_id, seat_index)
);

create table if not exists public.game_states (
  game_id uuid primary key references public.games(id) on delete cascade,
  state jsonb not null,
  version integer not null,
  updated_by uuid references public.profiles(id),
  updated_at timestamptz not null default now()
);

create table if not exists public.game_moves (
  id uuid primary key default gen_random_uuid(),
  game_id uuid not null references public.games(id) on delete cascade,
  user_id uuid not null references public.profiles(id),
  version integer not null,
  action_type text not null,
  payload jsonb not null default '{}'::jsonb,
  created_at timestamptz not null default now()
);

create table if not exists public.push_subscriptions (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references public.profiles(id) on delete cascade,
  endpoint text not null unique,
  keys jsonb not null,
  user_agent text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create index if not exists idx_games_host on public.games(host_id);
create index if not exists idx_games_status_updated on public.games(status, updated_at desc);
create index if not exists idx_game_players_user on public.game_players(user_id);
create index if not exists idx_game_moves_game_version on public.game_moves(game_id, version);
create index if not exists idx_push_subscriptions_user on public.push_subscriptions(user_id);

create or replace function public.is_game_member(p_game_id uuid, p_user_id uuid)
returns boolean
language sql
stable
security definer
set search_path = public
as $$
  select exists (
    select 1 from public.game_players gp
    where gp.game_id = p_game_id and gp.user_id = p_user_id
  );
$$;

alter table public.profiles enable row level security;
alter table public.games enable row level security;
alter table public.game_players enable row level security;
alter table public.game_states enable row level security;
alter table public.game_moves enable row level security;
alter table public.push_subscriptions enable row level security;

-- Profiles are visible to signed-in users so the lobby can show/invite players.
drop policy if exists profiles_select_authenticated on public.profiles;
create policy profiles_select_authenticated
  on public.profiles for select to authenticated
  using (true);

drop policy if exists profiles_insert_own on public.profiles;
create policy profiles_insert_own
  on public.profiles for insert to authenticated
  with check (id = auth.uid());

drop policy if exists profiles_update_own on public.profiles;
create policy profiles_update_own
  on public.profiles for update to authenticated
  using (id = auth.uid())
  with check (id = auth.uid());

-- Lobby metadata is readable by members. Writes are intentionally service-role/backend-only.
drop policy if exists games_select_members on public.games;
create policy games_select_members
  on public.games for select to authenticated
  using (public.is_game_member(id, auth.uid()));

drop policy if exists game_players_select_members on public.game_players;
create policy game_players_select_members
  on public.game_players for select to authenticated
  using (public.is_game_member(game_id, auth.uid()));

-- Authoritative state and move history are backend-only. Clients fetch filtered views through the API.
-- No select/insert/update/delete policies are created for game_states or game_moves.

drop policy if exists push_subscriptions_owner_select on public.push_subscriptions;
create policy push_subscriptions_owner_select
  on public.push_subscriptions for select to authenticated
  using (user_id = auth.uid());

drop policy if exists push_subscriptions_owner_insert on public.push_subscriptions;
create policy push_subscriptions_owner_insert
  on public.push_subscriptions for insert to authenticated
  with check (user_id = auth.uid());

drop policy if exists push_subscriptions_owner_update on public.push_subscriptions;
create policy push_subscriptions_owner_update
  on public.push_subscriptions for update to authenticated
  using (user_id = auth.uid())
  with check (user_id = auth.uid());

drop policy if exists push_subscriptions_owner_delete on public.push_subscriptions;
create policy push_subscriptions_owner_delete
  on public.push_subscriptions for delete to authenticated
  using (user_id = auth.uid());

-- API role privileges. RLS still restricts authenticated access; service_role is backend-only.
grant usage on schema public to authenticated, service_role;
grant select on table public.profiles to authenticated;
grant select on table public.games to authenticated;
grant select on table public.game_players to authenticated;
grant select, insert, update, delete on table public.push_subscriptions to authenticated;
grant select, insert, update, delete on table public.profiles to service_role;
grant select, insert, update, delete on table public.games to service_role;
grant select, insert, update, delete on table public.game_players to service_role;
grant select, insert, update, delete on table public.game_states to service_role;
grant select, insert, update, delete on table public.game_moves to service_role;
grant select, insert, update, delete on table public.push_subscriptions to service_role;

-- Realtime notifications are metadata-only. The client reacts by fetching its filtered view from the API.
do $$
begin
  alter publication supabase_realtime add table public.games;
exception when duplicate_object then null;
end $$;

do $$
begin
  alter publication supabase_realtime add table public.game_players;
exception when duplicate_object then null;
end $$;

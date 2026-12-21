-- SE Budget — in-account backups
-- Run once in Supabase → SQL Editor.
--
-- A snapshot of everything (entries, categories, recurring rules, targets,
-- theme) at a point in time, so a mistake or a lost phone isn't the end of
-- someone's records. Protected the same way entries are: a user can only
-- ever read, write or delete their own rows, enforced by the database
-- itself via row-level security — never trusted to the app alone.

create table if not exists public.backups (
  id          bigint generated always as identity primary key,
  user_id     uuid not null references auth.users(id) on delete cascade,
  label       text not null,
  entry_count integer not null default 0,
  created_at  timestamptz not null default now(),
  data        jsonb not null
);

create index if not exists backups_user_created_idx
  on public.backups (user_id, created_at desc);

alter table public.backups enable row level security;

drop policy if exists "own backups" on public.backups;
create policy "own backups" on public.backups
  for all using (auth.uid() = user_id) with check (auth.uid() = user_id);

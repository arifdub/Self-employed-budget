-- SE Budget — Google Sheets sync
-- Run once in Supabase → SQL Editor.
--
-- Two places this lives:
--
-- 1. public.settings gets two plain columns — the sheet's own URL and when
--    it was connected. Neither is a secret, so the app's existing settings
--    sync (already RLS'd to the signed-in user) can read them directly,
--    the same way it already reads targets and categories.
--
-- 2. public.sheets_links holds the one genuinely sensitive thing: the
--    refresh token that lets the sync keep working after the first hour.
--    This table has RLS enabled but NO policies at all, so nobody can read
--    or write it through the anon key from the browser — only the edge
--    functions can, using the service role key, which bypasses RLS by
--    design. The browser never sees a refresh token.

alter table public.settings
  add column if not exists sheets_spreadsheet_url text,
  add column if not exists sheets_connected_at timestamptz;

create table if not exists public.sheets_links (
  user_id        uuid primary key references auth.users(id) on delete cascade,
  spreadsheet_id text not null,
  refresh_token  text not null,
  created_at     timestamptz not null default now(),
  last_synced_at timestamptz,
  -- A short-lived lease: non-null and in the future means a sync is
  -- currently running for this account. sheets-sync only proceeds if it
  -- can claim this (it's null or already expired), and always clears it
  -- when done -- so two syncs triggered close together (the automatic
  -- background one and a manual "Sync now", say) can't both run at once
  -- and interleave their writes, which is what produces duplicated,
  -- inflated totals.
  syncing_until  timestamptz
);
alter table public.sheets_links
  add column if not exists syncing_until timestamptz;

alter table public.sheets_links enable row level security;
-- Deliberately no policies: this table is reachable only from the edge
-- functions (service role), never directly from the app.

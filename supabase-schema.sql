-- HumKeys tables (already applied to the quiz game Supabase project, kept here for reference).
-- Each browser sends an x-device-id header and only sees its own rows.

create table if not exists public.hk_projects (
  id uuid primary key default gen_random_uuid(),
  device_id text not null,
  title text not null default 'Untitled hum',
  musical_key text not null default 'C major',
  tempo integer not null default 90 check (tempo between 40 and 240),
  instrument text not null default 'keyboard',
  accompaniment jsonb not null default '{}'::jsonb,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create table if not exists public.hk_notes (
  id uuid primary key default gen_random_uuid(),
  project_id uuid not null references public.hk_projects(id) on delete cascade,
  track text not null default 'melody' check (track in ('melody','chords','bass')),
  midi_note integer not null check (midi_note between 0 and 127),
  start_beat numeric not null check (start_beat >= 0),
  duration_beats numeric not null check (duration_beats > 0),
  velocity integer not null default 90 check (velocity between 1 and 127)
);

create index if not exists hk_projects_device_idx on public.hk_projects(device_id);
create index if not exists hk_notes_project_idx on public.hk_notes(project_id);

alter table public.hk_projects enable row level security;
alter table public.hk_notes enable row level security;

create or replace function public.hk_device_id() returns text
language sql stable set search_path = '' as $$
  select coalesce((current_setting('request.headers', true)::json ->> 'x-device-id'), '')
$$;

create policy "hk_projects_own_rows" on public.hk_projects
  for all to anon, authenticated
  using (device_id = public.hk_device_id() and device_id <> '')
  with check (device_id = public.hk_device_id() and device_id <> '');

create policy "hk_notes_own_rows" on public.hk_notes
  for all to anon, authenticated
  using (exists (select 1 from public.hk_projects p where p.id = project_id and p.device_id = public.hk_device_id() and p.device_id <> ''))
  with check (exists (select 1 from public.hk_projects p where p.id = project_id and p.device_id = public.hk_device_id() and p.device_id <> ''));

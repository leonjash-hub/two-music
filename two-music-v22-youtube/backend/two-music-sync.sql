-- Two Music: sincronización de metadatos y señalización WebRTC.
-- No crea buckets ni guarda archivos de audio en Supabase Storage.

create table if not exists public.tm_library_state (
  user_id uuid primary key references auth.users(id) on delete cascade,
  device_id text,
  playlists jsonb not null default '[]'::jsonb,
  favorites jsonb not null default '[]'::jsonb,
  track_metadata jsonb not null default '[]'::jsonb,
  updated_at timestamptz not null default now()
);

alter table public.tm_library_state
  add column if not exists device_id text,
  add column if not exists playlists jsonb not null default '[]'::jsonb,
  add column if not exists favorites jsonb not null default '[]'::jsonb,
  add column if not exists track_metadata jsonb not null default '[]'::jsonb,
  add column if not exists updated_at timestamptz not null default now();

alter table public.tm_library_state enable row level security;

drop policy if exists "tm_library_select_own" on public.tm_library_state;
create policy "tm_library_select_own"
  on public.tm_library_state for select
  to authenticated
  using (auth.uid() = user_id);

drop policy if exists "tm_library_insert_own" on public.tm_library_state;
create policy "tm_library_insert_own"
  on public.tm_library_state for insert
  to authenticated
  with check (auth.uid() = user_id);

drop policy if exists "tm_library_update_own" on public.tm_library_state;
create policy "tm_library_update_own"
  on public.tm_library_state for update
  to authenticated
  using (auth.uid() = user_id)
  with check (auth.uid() = user_id);

grant select, insert, update on public.tm_library_state to authenticated;

-- Publicación Realtime para que los otros dispositivos reciban cambios de metadatos.
do $$
begin
  if not exists (
    select 1 from pg_publication_tables
    where pubname = 'supabase_realtime'
      and schemaname = 'public'
      and tablename = 'tm_library_state'
  ) then
    alter publication supabase_realtime add table public.tm_library_state;
  end if;
end $$;

-- Canales privados de señalización: solo el usuario dueño puede enviar/recibir
-- mensajes en el topic tm-p2p-<su-UUID>. El audio NO pasa por estos mensajes.
alter table realtime.messages enable row level security;

drop policy if exists "tm_p2p_receive_own_topic" on realtime.messages;
create policy "tm_p2p_receive_own_topic"
  on realtime.messages for select
  to authenticated
  using (realtime.topic() = 'tm-p2p-' || auth.uid()::text);

drop policy if exists "tm_p2p_send_own_topic" on realtime.messages;
create policy "tm_p2p_send_own_topic"
  on realtime.messages for insert
  to authenticated
  with check (realtime.topic() = 'tm-p2p-' || auth.uid()::text);

grant select, insert on realtime.messages to authenticated;

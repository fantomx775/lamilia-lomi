alter table public.community_profile_avatars
  add column storage_provider text not null default 'supabase'
  check (storage_provider in ('supabase', 'r2'));

alter table public.community_account_media_cleanup_jobs
  drop constraint community_account_media_cleanup_jobs_storage_path_check,
  add constraint community_account_media_cleanup_jobs_storage_path_check check (
    storage_path ~ '^community/[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}/[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$'
    or (storage_provider in ('supabase', 'r2') and storage_path ~ '^avatars/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$')
  );

create or replace function private.community_queue_avatar_cleanup()
returns trigger language plpgsql security definer set search_path = '' as $$
begin
  if old.status <> 'rejected' then
    insert into public.community_account_media_cleanup_jobs (storage_provider, storage_path, not_before)
    values (old.storage_provider, 'avatars/' || old.id,
      case when old.status = 'uploading' then greatest(now(), old.created_at + interval '5 minutes') else now() end)
    on conflict (storage_provider, storage_path) do nothing;
  end if;
  return null;
end;
$$;

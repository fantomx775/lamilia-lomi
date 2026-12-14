alter table public.product_assets
  drop constraint product_assets_storage_provider_check;

alter table public.product_assets
  add constraint product_assets_storage_provider_check
  check (
    storage_provider = 'supabase'
    or (
      storage_provider in ('r2_private', 'r2_public_pending', 'r2_public_revoking', 'r2_public')
      and kind in ('cover', 'gallery')
      and is_public
    )
    or (storage_provider = 'r2_private' and kind in ('video', 'premium_download'))
  );

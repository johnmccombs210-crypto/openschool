create table if not exists public.linked_accounts (
  user_id uuid primary key references auth.users (id) on delete cascade,
  kdf_salt text not null,
  vault_iv text not null,
  vault_ciphertext text not null,
  active_provider_idp_id text not null default '',
  updated_at timestamptz not null default now()
);

alter table public.linked_accounts
  add column if not exists active_provider_idp_id text not null default '';

alter table public.linked_accounts enable row level security;

revoke all on public.linked_accounts from anon;
grant select, insert, update, delete on public.linked_accounts to authenticated;

drop policy if exists "Users can read their own linked accounts" on public.linked_accounts;
create policy "Users can read their own linked accounts"
  on public.linked_accounts for select
  to authenticated
  using ((select auth.uid()) = user_id);

drop policy if exists "Users can create their own linked accounts" on public.linked_accounts;
create policy "Users can create their own linked accounts"
  on public.linked_accounts for insert
  to authenticated
  with check ((select auth.uid()) = user_id);

drop policy if exists "Users can update their own linked accounts" on public.linked_accounts;
create policy "Users can update their own linked accounts"
  on public.linked_accounts for update
  to authenticated
  using ((select auth.uid()) = user_id)
  with check ((select auth.uid()) = user_id);

drop policy if exists "Users can delete their own linked accounts" on public.linked_accounts;
create policy "Users can delete their own linked accounts"
  on public.linked_accounts for delete
  to authenticated
  using ((select auth.uid()) = user_id);

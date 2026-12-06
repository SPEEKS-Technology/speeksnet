-- 0230_auth_failures.sql — wrong-PIN attempts, for the auth function's limit.
--
-- WHY (2026-12-05 security review): until now the `auth` function answered a
-- plain GET with every person's name AND PIN, and the browser checked the PIN
-- itself — so the whole roster's PINs sat in localStorage on every store PC,
-- and the repo (public) told anyone where to ask for them. The function now
-- checks a PIN on the server and returns only that one person. With PINs four
-- digits long, a server-side check is only worth having if it can't be asked
-- 10,000 times, so each wrong PIN leaves a row here and the function refuses
-- an address that has too many in the last 15 minutes (see LIMIT in the fn).
--
-- One row per failure, keyed by the caller's address (x-forwarded-for). A
-- store's PCs share one address, so the limit is generous enough that staff
-- mistyping can't lock a store out. Rows older than a day are pruned by the
-- function itself on each failure — no cron.
--
-- RLS on, no policy: only the service role (the function) reads or writes it,
-- the same pattern as every other table here.

create table if not exists public.auth_failures (
  id         bigserial primary key,
  ip         text        not null,
  at         timestamptz not null default now()
);

create index if not exists auth_failures_ip_at on public.auth_failures (ip, at desc);

alter table public.auth_failures enable row level security;
revoke all on public.auth_failures from anon, authenticated;

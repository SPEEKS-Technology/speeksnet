-- 0231_close_anon_storage_and_view.sql — the last things the public anon key
-- could reach (2026-12-05 security review).
--
-- The anon key is in speeks.js, and the repo was public, so anything `anon`
-- may do, anyone may do. Every table is RLS-on/no-policy already; this closes
-- the two exceptions the review found.
--
-- 1. listing_title_queue was a SECURITY DEFINER view with SELECT granted to
--    anon/authenticated, so it read through RLS as its owner: anyone could page
--    through every store's flagged listings. Only edge functions read it, with
--    the service role, so it becomes security_invoker and loses the grants.
--
-- 2. Storage. ann-docs and audit-photos let anon INSERT, picture-guide let
--    anyone INSERT and UPDATE — i.e. overwrite a Picture Guide photo with
--    anything, or put any file on our storage domain. All three also had a
--    SELECT policy, which is what lets the API LIST a bucket (every
--    announcement document and audit photo, enumerable). Uploads now go
--    through the file-upload edge function, which checks the PIN and writes
--    with the service role.
--
--    The buckets STAY public: a public bucket serves
--    /storage/v1/object/public/<bucket>/<file> without any policy, so every
--    link already saved in an announcement, audit or guide keeps working. What
--    goes is listing and writing.
--
-- APPLY ONLY AFTER the front end that uploads through file-upload is live
-- (and file-upload is deployed) — before that, uploads from the live site
-- would fail. Same window as the auth function change.

-- 1. the view
alter view public.listing_title_queue set (security_invoker = true);
revoke all on public.listing_title_queue from anon, authenticated;

-- 2. storage
drop policy if exists "Anon upload ann-docs"                   on storage.objects;
drop policy if exists "Anon upload audit-photos"               on storage.objects;
drop policy if exists "picture guide writable by the app"      on storage.objects;
drop policy if exists "picture guide replaceable by the app"   on storage.objects;
drop policy if exists "Public read ann-docs"                   on storage.objects;
drop policy if exists "Public read audit-photos"               on storage.objects;
drop policy if exists "picture guide readable by anyone"       on storage.objects;

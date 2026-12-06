-- 0236_listing_facts — one shared record of what the SPEEKS Connect tools have
-- established about a listing. Design: docs/plans/listing-facts.md (2026-12-05).
--
-- SLICE 1: Functionality facts only. A fact is read out of the listing's own
-- Functionality condition text by CODE (no model, no cost): "battery is bad",
-- "no power", "iCloud locked". Each row says what was read, where, and the exact
-- words — a reviewer is always one look from what settled it.
--
--   fact         battery | power | locked
--   value        bad | ok            ('ok' only for explicit "good battery" wording)
--   source       functionality-text  (later slices add photo:<n>, label:<n>)
--   evidence     the literal words the fact was read from
--   confidence   stated   the listing says it in so many words
--                inferred worked out from knowledge (never written by slice 1)
--   content_hash hash of the text it was read from; a changed text drops the fact
--
-- Nothing here writes to Shopify. It is evidence. Two functions write it
-- (listing-details when it reads a listing, listing-titles in its sweep) with the
-- SAME extractor; one row per (store, product, fact, source), so they overwrite
-- each other rather than pile up.
--
-- Migration number: the database's highest applied file on 2026-12-05 was 0234;
-- 0230/0231 sit on an unmerged branch and 0235 (bonus calculator) on another, so
-- this took 0236. Check list_migrations before renumbering anything.

create table if not exists public.listing_facts (
  store_code    text        not null,
  product_id    text        not null,
  fact          text        not null check (fact in ('battery', 'power', 'locked')),
  source        text        not null,
  value         text        not null check (value in ('bad', 'ok')),
  evidence      text        not null,
  confidence    text        not null default 'stated' check (confidence in ('stated', 'inferred')),
  content_hash  text        not null,
  seen_at       timestamptz not null default now(),
  primary key (store_code, product_id, fact, source)
);

create index if not exists listing_facts_product_idx
  on public.listing_facts (store_code, product_id);

-- Service-role only: RLS on, no policy. The edge functions come in on the service
-- key. (anon holds default grants on every public table; RLS is the barrier.)
alter table public.listing_facts enable row level security;

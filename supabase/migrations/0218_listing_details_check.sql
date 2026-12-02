-- 0218 — THE DETAILS CHECK (Ethan, 2026-11-30)
-- ============================================================================
-- One Sonnet photo call per NEW listing (listing-details edge function) that
-- reads the title, the photos, the description's spec table and PayMore's
-- attribute lists, and says:
--   - which title / spec values the photos prove WRONG (and in which places)
--   - what a BLANK spec row should hold (read off a label, or N/A by his rules)
--   - What's Included items to ADD or REMOVE
--   - whether the listing sits in the wrong PayMore COLLECTION (a re-list)
-- The label check and photo tiebreak in listing-titles fold into it (they ask
-- the photos about the title only); the picture check stays separate.
--
-- His rules, decided 2026-11-30:
--   - a card goes to the store's MANAGER and ASM only — never assigned to the
--     lister, never in My Listing Corrections — and a fixed one counts as a flag
--   - every change waits for the store's Save; the system then writes it
--     everywhere the listing says it. An unticked row is a Not Wrong with a
--     required note (Listing Health Notes). Rows are decided ONE BY ONE, so a
--     card that is only partly wrong is partly fixed.
--   - blank Warranty / second drive / UPC / FCC ID -> N/A with no card; blank
--     Serial / IMEI / Password must be filled (read, or the store finds it)
--   - old or short collection names count as matching their list name
--   - runs with the title tool's name check, 3am and 4am CT, on listings made
--     after go-live only (Ethan backfills each store himself)
--
-- ONE ROW PER LISTING. `findings` is the check's answer after the code guards;
-- `decisions` is what the store did with each row (applied / not_wrong + note).
--   open      on the store's Fix Queue
--   waiting   re-list card: the store said it re-listed; settle closes it once
--             the old listing is out of stock / gone
--   done      saved (some rows may be Not Wrong — see decisions)
--   dismissed the whole card was marked Not Wrong (note)
--   clean     checked, nothing to fix (kept so a listing is checked once)
-- `test` rows are the examples seeded for Ethan to try one store before launch:
-- their Save is a DRY RUN (returns the exact writes, changes nothing), and
-- `delete from listing_details where test` clears them.
create table if not exists public.listing_details (
  store_code    text not null,
  product_id    text not null,
  sku           text,
  title         text,
  price         numeric,
  kind          text not null default 'details' check (kind in ('details', 'relist', 'clean')),
  status        text not null default 'open' check (status in ('open', 'waiting', 'done', 'dismissed', 'clean')),
  findings      jsonb not null default '{}'::jsonb,
  decisions     jsonb,
  note          text,                       -- the whole-card Not Wrong note
  lister_tag    text,
  test          boolean not null default false,
  stamp         text,                       -- photos + title the check saw
  model         text,
  cost_usd      numeric,
  checked_at    timestamptz not null default now(),
  decided_by    text,
  decided_at    timestamptz,
  triaged_at    timestamptz,                -- Listing Health Notes: cleared
  triaged_by    text,
  primary key (store_code, product_id)
);
create index if not exists listing_details_open_idx on public.listing_details (store_code) where status in ('open', 'waiting');
alter table public.listing_details enable row level security;   -- house pattern: edge function only

-- The flag ledger learns the two new sources.
alter table public.listing_flags drop constraint if exists listing_flags_source_check;
alter table public.listing_flags add constraint listing_flags_source_check
  check (source in ('photos', 'title', 'label', 'category', 'ethan', 'details', 'relist'));

-- The schedule. The run is OFF until the DETAILS_ON=1 secret is set (the
-- function answers {off:true}); settle is free (no model call).
select cron.schedule('listing-details-run', '30 9,10 * * *', $cron$
  select net.http_get(
    url := 'https://ejzaqmyxxrkmxvzbjeuo.supabase.co/functions/v1/listing-details?run=1&store=' || s || '&secret=sp33ks-sync-k3y-2026-x9mq',
    timeout_milliseconds := 145000)
  from unnest(array['OVL','LEE','WSP','MPL','BAL']) s;
$cron$);
select cron.schedule('listing-details-settle', '50 * * * *', $cron$
  select net.http_get(
    url := 'https://ejzaqmyxxrkmxvzbjeuo.supabase.co/functions/v1/listing-details?settle=1&secret=sp33ks-sync-k3y-2026-x9mq',
    timeout_milliseconds := 60000)
  where extract(hour from (now() at time zone 'America/Chicago')) in (7, 13, 19);
$cron$);

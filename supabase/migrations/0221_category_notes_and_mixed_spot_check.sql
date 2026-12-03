-- 0221 — two asks from Ethan, 2026-12-01.
--
-- 1. CATEGORY "NOT WRONG" NOTES REACH LISTING HEALTH NOTES. "All not wrong
--    dismissals for all the tools on SPEEKS Connect." A category Not Wrong is
--    a skip with a reason (collection_skips.reason) and nothing ever read the
--    reason back. shopify-recat's ?view=feedback reads it now, and Clear needs
--    somewhere to stamp — the same pair every other notes source has
--    (listing_title_reviews.feedback_triaged_*, picture_quality_reviews.
--    feedback_triaged_*, listing_details.triaged_*).
--    `said` keeps what the check proposed at the moment it was refused: the
--    collection_* views drop a skipped product, so it cannot be read back later,
--    and a note with no "we said" is half an argument.
alter table public.collection_skips
  add column if not exists triaged_at timestamptz,
  add column if not exists triaged_by text,
  add column if not exists said text;

-- 2. THE SPOT CHECK IS BACK, MIXED (Ethan: "turn spot check back on for DM and
--    have to be a spot check of maybe 10 total passed listings every day but
--    mix and match the passes (title passes, details passes, photos, etc.)").
--    It retired 2026-11-30 as ten photo passes per store. Now it is ten a day in
--    all, across stores, each row saying WHICH check passed it. Existing rows are
--    all photo-check passes, hence the default.
--    The unique (store_code, product_id) stays: one spot check per listing ever,
--    whichever check it audits — the full review's photo-check verdict relies on
--    that upsert key.
alter table public.listing_spot_checks
  add column if not exists kind text not null default 'photos',
  add column if not exists said text;
alter table public.listing_spot_checks drop constraint if exists listing_spot_checks_kind_check;
alter table public.listing_spot_checks add constraint listing_spot_checks_kind_check
  check (kind in ('photos', 'title', 'details', 'category'));

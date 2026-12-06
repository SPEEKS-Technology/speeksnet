-- 0237_listing_facts_photo_reads — slice 2 of Listing Facts (docs/plans/listing-facts.md).
--
-- Slice 1 (0236) held Functionality facts: fact in battery/power/locked, value
-- bad/ok. Slice 2 adds PHOTO READS: when the Details check looks at a listing's
-- photos (it pays for that look anyway) and a photo clearly shows a value that
-- differs from what the listing says, that read is written down so the title tool
-- can use it instead of paying for a second look — or, when the photo agrees with
-- the title, instead of recommending a change the photo contradicts.
--
--   fact         read:<Field>        read:Title, read:MPN, read:Model …
--   value        what the photo shows ("TB334FU", "Watch SE 1st Gen")
--   source       photo:<n>           which photo
--   evidence     what was read and where, in the checker's own words
--   content_hash the listing's TITLE when it was read; the title tool ignores a
--                read whose hash no longer matches the live title (a fixed
--                title makes an old read about the old title)
--
-- Nothing else changes: same key, same RLS (on, no policy), still evidence only.
-- Numbering: 0236 was this table; the database's highest applied was 0235 and no
-- open branch carried 0237 on 2026-12-05.

alter table public.listing_facts drop constraint if exists listing_facts_fact_check;
alter table public.listing_facts drop constraint if exists listing_facts_value_check;

alter table public.listing_facts
  add constraint listing_facts_fact_check
  check (fact in ('battery', 'power', 'locked') or fact like 'read:%');

alter table public.listing_facts
  add constraint listing_facts_value_check
  check (value in ('bad', 'ok') or (fact like 'read:%' and length(btrim(value)) > 0));

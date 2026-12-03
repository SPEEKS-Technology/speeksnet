-- 0226 — THE BACKFILL: old listings' findings go to Ethan, not the stores
-- ============================================================================
-- Ethan, 2026-12-02: with SPEEKS Connect live he spends December grading and
-- fixing every live listing the tools never looked at (photos excluded — those
-- need the store). His rules for what that turns up:
--   - "Only go to me in place of the full listing review section … present
--     these listings to me in the way that a store would see it".
--   - "no flags on these since these are way in the past".
--
-- So a `backfill` row is a finding on an OLD listing that only the DM's Full
-- Listing Review shows. Every store-facing read filters it out (listing-review
-- titleLines/detailLines, listing-titles counts and review, shopify-recat's
-- feed count); the DM's Full Listing Review reads only these. A backfill row
-- is never a lister flag: listing-details skips the flag write, and the daily
-- title ledger only looks at listings made in the last 21 days anyway.
--
-- listing_title_queue keeps the rows (with the new column) on purpose: the
-- title tool's approve reads the view to find the row it may act on, so taking
-- them out would make the DM's Use This Title refuse every backfill row.

alter table public.listing_title_reviews add column if not exists backfill boolean not null default false;
alter table public.listing_details       add column if not exists backfill boolean not null default false;

create or replace view public.listing_title_queue as
 SELECT r.store_code, r.product_id, r.sku, r.product_handle, r.current_title, r.suggested_title, r.findings,
    r.basis, r.confidence, r.comps, r.category_id, r.category_name, r.ebay_title, r.severity, r.status,
    r.decided_by, r.decided_at, r.decided_note, r.swept_at, c.price, c.quantity, c.online_published,
    r.lister_tag, r.returned_note, r.returned_by, r.returned_at, r.backfill
   FROM listing_title_reviews r
     JOIN ebay_catalog c ON c.store_code = r.store_code AND c.sku = r.sku AND c.product_id = r.product_id
  WHERE r.status = 'open'::text AND c.title = r.current_title AND c.quantity > 0 AND (c.online_published OR (EXISTS ( SELECT 1
           FROM ebay_live el
             JOIN ebay_catalog c2 ON c2.store_code = el.store_code AND c2.sku = el.sku
          WHERE el.store_code = r.store_code AND c2.product_id = r.product_id)));

-- The first backfill: the title rows the 2026-12-03 00:4x UTC sweep raised
-- (the title tool's first pass over eBay-only listings, and the name check's
-- catch-up) on listings made before the Details Check went live (2026-12-02).
-- Rows the normal crons raised earlier stay with the stores.
update public.listing_title_reviews r set backfill = true
 where r.created_at >= '2026-12-03 00:40:00+00'
   and r.status <> 'clean'
   and exists (select 1 from public.ebay_catalog c
                where c.store_code = r.store_code and c.product_id = r.product_id
                  and c.product_created_at < '2026-12-02 06:00:00+00');

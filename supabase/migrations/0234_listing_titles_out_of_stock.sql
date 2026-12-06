-- Out-of-stock restricted words (Ethan, 2026-12-05).
--
-- PayMore/eBay pull a listing with a restricted word in its title (Genuine,
-- Cracked, GameStop, AT&T, ...) down to zero stock without a sale. The title
-- check only ever read in-stock listings, so a pulled one was invisible to it.
-- listing-titles `?oos=1` (oosSweep) finds them in Shopify and saves a review
-- row flagged out_of_stock; this adds the flag and lets the queue view show
-- those rows, which have no in-stock ebay_catalog row to join to.
--
-- The view's first branch is the one live since 0189, unchanged. The second is
-- new: open out_of_stock rows whose SKU has no in-stock catalog row (if the
-- listing came back in stock the first branch owns it). price is not kept on a
-- review row, so it reads null; quantity is 0 and online_published true so the
-- stores' and the DM's lists don't filter the row out.

alter table listing_title_reviews
  add column if not exists out_of_stock boolean not null default false;

create or replace view listing_title_queue with (security_invoker = on) as
 SELECT r.store_code, r.product_id, r.sku, r.product_handle, r.current_title,
        r.suggested_title, r.findings, r.basis, r.confidence, r.comps,
        r.category_id, r.category_name, r.ebay_title, r.severity, r.status,
        r.decided_by, r.decided_at, r.decided_note, r.swept_at,
        c.price, c.quantity, c.online_published, r.lister_tag,
        r.returned_note, r.returned_by, r.returned_at, r.backfill,
        r.out_of_stock
   FROM listing_title_reviews r
     JOIN ebay_catalog c ON c.store_code = r.store_code AND c.sku = r.sku AND c.product_id = r.product_id
  WHERE r.status = 'open'::text AND c.title = r.current_title AND c.quantity > 0
    AND (c.online_published OR (EXISTS ( SELECT 1
           FROM ebay_live el
             JOIN ebay_catalog c2 ON c2.store_code = el.store_code AND c2.sku = el.sku
          WHERE el.store_code = r.store_code AND c2.product_id = r.product_id)))
UNION ALL
 SELECT r.store_code, r.product_id, r.sku, r.product_handle, r.current_title,
        r.suggested_title, r.findings, r.basis, r.confidence, r.comps,
        r.category_id, r.category_name, r.ebay_title, r.severity, r.status,
        r.decided_by, r.decided_at, r.decided_note, r.swept_at,
        NULL::numeric, 0, true, r.lister_tag,
        r.returned_note, r.returned_by, r.returned_at, r.backfill,
        r.out_of_stock
   FROM listing_title_reviews r
  WHERE r.status = 'open'::text AND r.out_of_stock
    AND NOT EXISTS (SELECT 1 FROM ebay_catalog c
          WHERE c.store_code = r.store_code AND c.sku = r.sku AND c.quantity > 0);

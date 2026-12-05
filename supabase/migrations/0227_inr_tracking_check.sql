-- 0227 — does eBay show the same tracking as Shopify on an open INR?
-- (2026-12-04, Ethan.)
--
-- When a label is printed, voided and printed again, eBay keeps the FIRST
-- (voided) tracking number. The buyer then sees a parcel that was never
-- shipped and opens an item-not-received request — on an item that is in fact
-- on its way under the second label. The fix is quick (give eBay the live
-- tracking on the request) but only if someone knows to do it the day it opens.
--
-- claims-disputes now reads the Shopify order's live (not cancelled)
-- fulfillment tracking for every OPEN INR and compares it with the tracking on
-- eBay's request (shipmentTrackingDetails, already stored as tracking_number):
--   tracking_check        'match' | 'mismatch' | 'unknown' (couldn't compare:
--                         no Shopify order found, no tracking in Shopify, a read
--                         that failed). NULL = not checked yet.
--   tracking_check_detail what each side shows, in words for the card
--   shopify_tracking      Shopify's live tracking, "Carrier number, …"
--   tracking_checked_at   when it was last compared
-- A mismatch makes the INR due today, every day, until the next read matches
-- (the manager fixed eBay's tracking) or eBay closes it. It does NOT close the
-- INR — eBay does that.
alter table public.ebay_cases
  add column if not exists tracking_check text,
  add column if not exists tracking_check_detail text,
  add column if not exists shopify_tracking text,
  add column if not exists tracking_checked_at timestamptz;

alter table public.ebay_cases drop constraint if exists ebay_cases_tracking_check_check;
alter table public.ebay_cases add constraint ebay_cases_tracking_check_check
  check (tracking_check is null or tracking_check in ('match', 'mismatch', 'unknown'));

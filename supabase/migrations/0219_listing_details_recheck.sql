-- 0219 — THE DETAILS CHECK: MANUAL FIXES ARE RE-GRADED (Ethan, 2026-11-30)
-- ============================================================================
-- "All manual fixes need to be sent in for re-grade like the photo fixes." A
-- missing Cosmetic / Functionality condition is fixed in PayMore's POS (its
-- built-in wording), never typed in SPEEKSNET — so a card with one waits after
-- Save as status 'fixed' (Being Rechecked) until listing-details ?recheck=1
-- reads the listing again and sees it. Free: code only, no model call.
-- Every 15 minutes, 8am-9pm CT only (the disk IO budget — see memory).
alter table public.listing_details drop constraint if exists listing_details_status_check;
alter table public.listing_details add constraint listing_details_status_check
  check (status in ('open', 'waiting', 'fixed', 'done', 'dismissed', 'clean'));

select cron.schedule('listing-details-recheck', '*/15 * * * *', $cron$
  select net.http_get(
    url := 'https://ejzaqmyxxrkmxvzbjeuo.supabase.co/functions/v1/listing-details?recheck=1&secret=sp33ks-sync-k3y-2026-x9mq',
    timeout_milliseconds := 60000)
  where extract(hour from (now() at time zone 'America/Chicago')) between 8 and 21;
$cron$);

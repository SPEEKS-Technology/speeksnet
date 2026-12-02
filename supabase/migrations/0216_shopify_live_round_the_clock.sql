-- 0216 — Shopify live refresh back to round-the-clock; undoes 0208
-- (Ethan, 2026-11-30, Paul OK'd the cost).
--
-- WHY: 0208 cut shopify-live-refresh to store hours to get under the Disk IO
-- budget on Micro compute. Ethan wants the Live Dashboard back to how it ran
-- before, with no knock-on for anything else. The other half of this change
-- is the compute size: the project was on NANO (not Micro, as 0208 assumed)
-- and goes Nano -> Micro, which the Pro plan's $10 compute credit covers and
-- which roughly doubles the baseline Disk IO budget. The ~870 extra firings a
-- day this restores are well inside that, so every other job keeps the
-- headroom 0208 bought it. If the Disk IO warning still comes back, Small is
-- the next step (~$5/mo more, Paul approved 11-30). APPLY THIS ONLY AFTER THE
-- COMPUTE UPGRADE — on Nano this puts back the load behind the 11-24 warning.
--
-- WHAT "AS BEFORE" MEANS: the cron fires every minute, 24/7, and shopify-live
-- does its own gating (see its REFRESH WINDOW header): a real refresh every
-- minute 08:00–21:00 Central every day, Sundays included, and outside that only
-- when the cache has gone stale (CLOSED_STALE_MS). That was an hour before
-- 0208; the same day as this migration Ethan asked for every 5 minutes
-- overnight, so shopify-live now refreshes then every 5th firing and the rest
-- are cheap no-ops. Change the overnight cadence there, not in this schedule.
--
-- shopify-live-morning goes: the every-minute job already covers 7am.
--
-- To go back to store hours: re-apply 0208's two cron.schedule calls.

select cron.unschedule('shopify-live-refresh') where exists (select 1 from cron.job where jobname = 'shopify-live-refresh');
select cron.schedule('shopify-live-refresh', '* * * * *', $$
  select net.http_post(
    url := 'https://ejzaqmyxxrkmxvzbjeuo.supabase.co/functions/v1/shopify-live?secret=sp33ks-sync-k3y-2026-x9mq',
    headers := '{"Content-Type":"application/json"}'::jsonb,
    timeout_milliseconds := 25000);
$$);

select cron.unschedule('shopify-live-morning') where exists (select 1 from cron.job where jobname = 'shopify-live-morning');

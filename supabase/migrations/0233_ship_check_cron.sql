-- 0233 — Shipping Check: a daily email to Ethan and Paul, only when a store missed (2026-12-05).
--
-- ship-check reads each store's Shopify orders and mails ship_check_CORP when an
-- order that was due to ship the day before was not shipped, or went out late.
-- The rule (3:00am cutoffs, Sunday skipped) is in the function's header.
--
-- Fires hourly at :20 and lets the Chicago hour pick 8, so DST never moves the
-- send. Not on Mondays: Sunday has no ship day, so there is nothing to check
-- (the function skips it too). :20 so it doesn't share a minute with the
-- Facebook Boosts mail (8:30) or Returns By Lister (8:45) on Mondays.
--
-- Number: the DB's highest was 0232 and no open branch carries 0233 (2026-12-05).

select cron.unschedule('ship-check-daily-820am') where exists (select 1 from cron.job where jobname = 'ship-check-daily-820am');
select cron.schedule('ship-check-daily-820am', '20 * * * *', $job$
  select net.http_get(
    url := 'https://ejzaqmyxxrkmxvzbjeuo.supabase.co/functions/v1/ship-check?secret=sp33ks-sync-k3y-2026-x9mq',
    timeout_milliseconds := 140000)
  where extract(hour from (now() at time zone 'America/Chicago')) = 8
    and extract(isodow from (now() at time zone 'America/Chicago')) <> 1;
$job$);

-- Ethan + Paul, same as lister_returns_CORP. Only seeds an empty list.
insert into public.email_recipients (list_key, email)
select 'ship_check_CORP', e from unnest(array[
  'ethan.kushnir@speekstechnology.com',
  'paul.kushnir@pikinvestments.com']) as e
where not exists (select 1 from public.email_recipients where list_key = 'ship_check_CORP');

-- Daily, but a quiet day is a normal day: it only mails when something was missed,
-- so staleness here is about the cron firing, not mail. Allow a day + 2h.
insert into public.cron_expectations (jobname, stale_after_min, note)
values ('ship-check-daily-820am', 1560, 'Fires 8:20am Central except Mondays; sends only when a store missed shipping — allow 26h.')
on conflict (jobname) do update set stale_after_min = excluded.stale_after_min, note = excluded.note;

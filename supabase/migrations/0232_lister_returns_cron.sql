-- 0232 — Returns By Lister: the weekly email, Mondays 8:45am Central (2026-12-05).
--
-- lister-returns mails eBay returns by who listed the item — the rate over the
-- last 30 days, plus the returns opened in the past week. The rules and the
-- reasons for them are in the function's header.
--
--   lister_returns_CORP     the district email (all five stores)
--   lister_returns_<STORE>  that store's own copy, for its manager
--
-- No fallback on any list: an empty list gets nothing. The store lists start
-- empty — managers are added in the Email Recipients tool.
--
-- Number: the DB held 0229 and open branches carried 0230/0231 (2026-12-05).
--
-- Same pattern as 0184: fire hourly at :45 and let the Chicago hour + weekday
-- guards pick Monday 8, so DST never moves the send. 8:45, not 8:30, so it
-- doesn't share a minute with the Facebook Boosts mail.

select cron.unschedule('lister-returns-mon-845am') where exists (select 1 from cron.job where jobname = 'lister-returns-mon-845am');
select cron.schedule('lister-returns-mon-845am', '45 * * * *', $job$
  select net.http_get(
    url := 'https://ejzaqmyxxrkmxvzbjeuo.supabase.co/functions/v1/lister-returns?secret=sp33ks-sync-k3y-2026-x9mq',
    timeout_milliseconds := 140000)
  where extract(hour from (now() at time zone 'America/Chicago')) = 8
    and extract(isodow from (now() at time zone 'America/Chicago')) = 1;
$job$);

-- CORP: Ethan + Paul, the same people as record_watch_CORP. Only seeds an
-- empty list; edits after that belong to the Email Recipients tool.
insert into public.email_recipients (list_key, email)
select 'lister_returns_CORP', e from unnest(array[
  'ethan.kushnir@speekstechnology.com',
  'paul.kushnir@pikinvestments.com']) as e
where not exists (select 1 from public.email_recipients where list_key = 'lister_returns_CORP');

-- Once a week: allow 7 days + 2h.
insert into public.cron_expectations (jobname, stale_after_min, note)
values ('lister-returns-mon-845am', 10200, 'Fires Mondays 8:45am Central once a week — allow 7d+2h.')
on conflict (jobname) do update set stale_after_min = excluded.stale_after_min, note = excluded.note;

-- 0212 — Alerts Hub mail reader: sort by what the email asks of Ethan, not by who sent it
--
-- Ethan, 2026-11-26, after a week of it: "I haven't really looked at the
-- notifications. I feel like I get too many." The week of 11-19 → 11-26 sent
-- ~60 alerts: 43 the moment a Paul / PayMore / manager email landed (one of
-- them urgent), 13 two-hour counts mostly of applicants, 5 morning ones.
-- He wants the top senders judged too — is it urgent, is there a deadline, or
-- is it just information — information spaced out to a couple of times a day
-- plus the morning, applicants never, shorter wording, and a tap that opens
-- the email.
--
-- So every email now lands in one bucket (the model decides; why is kept so
-- the call can be checked and tuned):
--   now    due today / tomorrow, money at risk, a store can't run   → buzz at once (7am–9pm CT)
--   needs  a question, decision or task for Ethan, no deadline today → listed at 12:00 and 4:00
--   later  information, nothing to do                               → 8:30 morning summary only
--   skip   reactions, greetings, shipping, calendar replies, forwards
--          of automated mail, applicants, newsletters               → never
-- short  = the few words a batch line shows ("OK recycling rates")
-- detail = one line with the what and by-when (the list page, the "now" body)
-- batched_at = included in a 12:00 / 4:00 push, so it isn't listed twice
--
-- grp (0199) is kept for the non-top mail as a record of what kind it was.

alter table public.m365_mail_seen add column if not exists bucket text
  check (bucket is null or bucket in ('now', 'needs', 'later', 'skip'));
alter table public.m365_mail_seen add column if not exists short text;
alter table public.m365_mail_seen add column if not exists detail text;
alter table public.m365_mail_seen add column if not exists why text;
alter table public.m365_mail_seen add column if not exists web_link text;
alter table public.m365_mail_seen add column if not exists batched_at timestamptz;

create index if not exists m365_mail_seen_bucket_idx on public.m365_mail_seen (bucket, received_at desc);

-- Mail SPEEKSNET sends Ethan through his Gmail relay (its own reports, "Due
-- today" claim mail) is already in his hands; on 11-22 one was escalated as
-- URGENT. Rules are DB rows — flip active to false to undo.
insert into public.m365_mail_rules (match, tier, label, active)
select 'ethan.kushnir@gmail.com', 'ignore', 'SPEEKSNET reports (Gmail relay)', true
where not exists (select 1 from public.m365_mail_rules where match = 'ethan.kushnir@gmail.com');

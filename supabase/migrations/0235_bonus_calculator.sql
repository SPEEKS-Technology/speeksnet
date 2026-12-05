-- 0235 — Bonus Calculator (SPEEKS Tool, 2026-12).
--
-- Paul built the new monthly store bonus (Monthly Bonus Workspace.xlsx); Ethan
-- turned it into a one-page calculator and asked for it inside SPEEKSNET:
-- managers see their own store, the DM and CEO see every store plus a Settings
-- tab. Three small tables, all read and written ONLY by the `bonus-calculator`
-- edge function (service role) — RLS on, no policy, the pattern every new table
-- here follows.
--
-- Number picked from list_migrations (highest applied 0234) AND the open
-- branches' file lists, not from this checkout (CLAUDE.md, "five things").
--
-- 1. bonus_settings — ONE row (id = 1) holding every rate, gate and tier cutoff
--    as jsonb. One row, not a column per knob, because Paul will add rules and
--    the function validates the shape anyway. The DEFAULTS below are Paul's
--    rules with Ethan's two changes (2026-12-05): unlisted scored in dollars
--    against a flat $20K, and NP gate 28% -> 30%; plus the goal gate — hit 100%
--    of goal or nobody is paid (Ethan, same day; it replaces Paul's 95-99.9%
--    "half pay" band). The same defaults live in the function and in speeks.js
--    (BONUS_DEFAULTS) — change one, change all three.
--
-- 2. bonus_settings_log — who changed what, when. before/after are the whole
--    settings object so a change can be rolled back by hand.
--
-- 3. bonus_inputs — the three numbers no feed carries, typed by the manager and
--    kept per store per month: Google rating, % of stock over 30 days, and
--    unlisted value on the last day. (The Day End report's available_value is
--    the resale value of ALL stock in stock, not the unlisted pile, so it is NOT
--    used as unlisted — it would put MPL at $130K.) Attribution is the free-text
--    name plus users.id, like Projects; no FK (the Manage Users save re-inserts).

create table if not exists public.bonus_settings (
  id          int primary key default 1 check (id = 1),
  settings    jsonb       not null,
  updated_by  text,
  updated_at  timestamptz not null default now()
);

insert into public.bonus_settings (id, settings, updated_by)
values (1, '{
  "mgr": 0.75, "asm": 0.5, "buy": 0.3, "ptShare": 50,
  "over": 2, "goalGate": 100,
  "rev": 40, "rat": 4.7, "mar": 30,
  "scMin": 0, "scMax": 125,
  "unl":  [[15000, 10], [20000, 0], [30000, -10], [40000, -25]], "unlTop": -50,
  "aged": [[40, 10], [50, 0], [60, -25]], "agedTop": -50,
  "rec":  [[0.25, 5], [0.5, 0], [1, -15]], "recTop": -30
}'::jsonb, 'seed (Paul + Ethan, 2026-12-05)')
on conflict (id) do nothing;

create table if not exists public.bonus_settings_log (
  id          bigserial primary key,
  changed_at  timestamptz not null default now(),
  changed_by  text,
  changed_by_id text,
  summary     text        not null,
  before      jsonb,
  after       jsonb
);
create index if not exists bonus_settings_log_at_idx on public.bonus_settings_log (changed_at desc);

create table if not exists public.bonus_inputs (
  store          text        not null,        -- OVL LEE WSP MPL BAL
  ym             text        not null,        -- 'YYYY-MM'
  google_rating  numeric,
  aged_pct       numeric,
  unlisted_value numeric,
  updated_by     text,
  updated_by_id  text,
  updated_at     timestamptz not null default now(),
  primary key (store, ym)
);

alter table public.bonus_settings     enable row level security;
alter table public.bonus_settings_log enable row level security;
alter table public.bonus_inputs       enable row level security;

comment on table public.bonus_settings is 'Bonus Calculator rates, gates and tier cutoffs (one row). Edited by the DM/CEO in the tool.';
comment on table public.bonus_inputs is 'Bonus Calculator numbers a manager types: Google rating, % of stock over 30 days, unlisted value (per store per month).';

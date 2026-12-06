-- ============================================================================
-- 0217 — Staff Schedule: the week a store manager builds and publishes
--
-- WHY
-- Gusto's schedule builder is what the stores use today, and Ethan wants it
-- replaced (2026-11-30): it can't reuse last week, a drag only ever moves the
-- one shift, and nothing checks a week against how a store has to be staffed.
-- NOT connected to Gusto — "We don't need this to talk to Gusto." Gusto keeps
-- payroll and clock-in.
--
-- FIRST CUT: a builder with no rules ("just build a schedule tool where the
-- manager can build a schedule and then after we can add in rules"). The rules
-- Ethan has given (40h / 45h managers, closed Sunday, 30-min unpaid break, two
-- openers + two closers, keyholders, one weekday off) are in
-- docs/plans/staff-scheduling.md and land later, as data.
--
-- SHAPE
--   schedule_weeks      one row per store per week (week_start = the Monday).
--                       draft until the manager publishes; published_at is what
--                       staff see and what the feed card keys off. Editing a
--                       published week keeps it published (changes show at once)
--                       but stamps changed_since_publish so the manager knows to
--                       re-send.
--   schedule_shifts     one row per person per day: a shift (start/end/break) or
--                       a marked day off / PTO. user_id is users.id — the stable
--                       id since 2026-11-17 (see CLAUDE.md, Identity). No FK on
--                       purpose: the Manage Users save deletes and re-inserts
--                       every users row, so an FK would block it or cascade the
--                       schedules away. name is kept beside the id so a week
--                       still reads after someone leaves.
--   schedule_templates  named week patterns per store ("4 Person Week",
--                       "Holiday Week"). shifts is [{slot, weekday, start, end,
--                       break_min, kind, user_id?}] — weekday 1=Mon..6=Sat. A slot
--                       is a row of the template; applying it maps slots onto
--                       people (user_id when the template remembers one, else in
--                       order), so a 4-person template works after someone new
--                       is hired.
--
-- Everything goes through the `schedule` edge function (x-user-pin → users.id
-- on the server), so RLS is on with no policy, the usual pattern here.
-- ============================================================================

create table if not exists public.schedule_weeks (
    id                     bigint generated always as identity primary key,
    store                  text        not null,
    week_start             date        not null,           -- a Monday
    status                 text        not null default 'draft' check (status in ('draft', 'published')),
    published_at           timestamptz,
    published_by_id        text,
    published_by           text,
    changed_since_publish  boolean     not null default false,
    publish_count          integer     not null default 0,  -- >1 = the feed card says "changed", not "posted"
    note                   text,
    created_at             timestamptz not null default now(),
    updated_at             timestamptz not null default now(),
    updated_by             text,
    unique (store, week_start),
    check (extract(isodow from week_start) = 1)
);

create table if not exists public.schedule_shifts (
    id          bigint generated always as identity primary key,
    week_id     bigint      not null references public.schedule_weeks(id) on delete cascade,
    user_id     text        not null,
    name        text        not null default '',
    day         date        not null,
    kind        text        not null default 'shift' check (kind in ('shift', 'off', 'pto')),
    start_min   integer,                                  -- minutes after midnight, Central
    end_min     integer,
    break_min   integer     not null default 30,
    note        text,
    check (kind <> 'shift' or (start_min is not null and end_min is not null and end_min > start_min)),
    check (start_min is null or (start_min >= 0 and start_min < 1440)),
    check (end_min   is null or (end_min   > 0  and end_min  <= 1440)),
    check (break_min >= 0 and break_min <= 240),
    unique (week_id, user_id, day)
);
create index if not exists schedule_shifts_week_idx on public.schedule_shifts (week_id);

create table if not exists public.schedule_templates (
    id          bigint generated always as identity primary key,
    store       text        not null,                     -- 'ALL' = offered to every store
    name        text        not null,
    shifts      jsonb       not null default '[]'::jsonb,
    created_by  text,
    created_at  timestamptz not null default now(),
    updated_at  timestamptz not null default now(),
    unique (store, name)
);

alter table public.schedule_weeks     enable row level security;
alter table public.schedule_shifts    enable row level security;
alter table public.schedule_templates enable row level security;

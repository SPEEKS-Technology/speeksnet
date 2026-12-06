# Staff Scheduling — design plan

Status: **first cut built 2026-11-30, rules not yet.** Ethan (2026-11-30): "just build a schedule tool where the manager can build a schedule and then after we can add in rules". Built: migration `0217_staff_schedule.sql`, edge function `schedule`, Operations → Schedule tab (`speeks.js` "24c. MODULE: STAFF SCHEDULE"), checks `scripts/schedule-check.js` + `schedule-layout-check.js`. Ethan will add a 4-person and a 3-person template in the tool; those show what a normal week looks like, so read them before writing rules.

Replaces Gusto's schedule builder for the five stores. **Not connected to Gusto**
(Ethan, 2026-11-30: "We don't need this to talk to Gusto"). Gusto keeps payroll
and clock-in. Gusto's public API has no schedule/shift endpoints anyway, so a
two-way sync was never on the table.

## Why build it

Ethan's complaints about Gusto's builder:

1. You can't reuse last week's schedule as a template.
2. Drag-and-drop moves a single shift with no awareness of anyone else's.
3. Nothing checks a schedule against how the stores actually have to be staffed.

Item 3 is the point of building our own: **the schedule is checked against the
store rules while the manager builds it.**

## Decided (Ethan, 2026-11-30)

| Question | Answer |
|---|---|
| Who builds | **The store manager builds and publishes** their own store's week. The DM can see and edit every store. |
| On publish | A **SPEEKSNET feed notification** goes to each team member at that store. The manager also gets a **printable copy** to post in the store or send as a picture. |
| Staff side | **View only** in SPEEKSNET. Change requests go to the manager by text or in person, so v1 has no swap or request workflow. |
| Reuse | **Copy last week**, plus **saved named templates** ("Normal week", "Holiday week"…). |
| Gusto | No connection. |
| Listing goals | Eventually the real schedule should drive daily listing goals and "Staffed For", replacing the `weekly_hours / days_per_week` guess from 0091. **Later phase. Remind Ethan.** |
| Drag-and-drop semantics | **Deferred.** Ethan will decide once the rules are in place, because the rules determine what a drag should do. |

## The rules (Ethan's words, 2026-11-30)

- **Hours:** exactly **40 paid hours** per person; **managers 45**.
- **Closed Sunday.**
- **Break:** every shift carries a **30-minute unpaid break**, every day.
- **Openers:** **two openers at 9:30**. A manager opening comes in at **9:15**.
- **Closers:** **two closers until 7:15** (**4:15 on Saturday**).
- **Keyholders:** the **Manager and/or ASM must open and close every day**.
- **Day off:** each person gets **one day off Mon–Sat**, plus Sunday when the store is closed.

Rules are stored as data (per store, with defaults) rather than hard-coded, so the
numbers can change without a deploy.

### Enforcement (recommendation; Ethan deferred to it)

PTO will sometimes force overtime or a short-handed day, so a broken rule usually
should **not** block publishing. Two tiers:

- **Hard stop: can't publish.** Only for things that are always a mistake, never a
  staffing choice:
  - a shift on Sunday;
  - one person with overlapping shifts, or scheduled at two stores at once;
  - a shift ending before it starts, or a shift with no person.
- **Flag and give a reason.** Everything else:
  - hours off target, whether overtime or short;
  - a missing keyholder at open or close;
  - fewer than two openers or closers;
  - no day off, or two days off;
  - an opener starting at the wrong time.

  The grid shows each flag in red while the manager builds. To publish, the manager
  picks a reason for each flag that remains ("PTO cover", "Holiday", other + note).
  The DM sees the reasons on the published week. Mistakes get caught, and real
  exceptions are still possible.

## What the roster says about these rules (live `users`, 2026-11-30)

Each store has exactly **one Manager and one ASM** (WSP's manager is "Owner
(Manager)"). Headcount, not counting the `Store` login rows or CORP:

| Store | Mgr | ASM | Employees | People |
|---|---|---|---|---|
| BAL | 1 | 1 | 1 | **3** |
| WSP | 1 | 1 | 2 | **4** |
| LEE | 1 | 1 | 3 + 1 part-time | 6 |
| MPL | 1 | 1 | 3 | 5 |
| OVL | 1 | 1 | 3 + 1 part-time | 6 |

These rules can't all hold at once. Open questions for Ethan:

1. **Keyholder on the other one's day off.** With one manager and one ASM, each
   with a day off, whoever is working on the other's day off has to open *and*
   close (9:15–7:15, 9.5 paid hours). Is that the expected pattern, or should
   someone else hold a key?
2. **Two openers + two closers at BAL and WSP.** Six open days × 4 slots = 24
   slots a week. With five shifts per person, BAL has 15 shifts and WSP has 20.
   Unless people work open-to-close, these stores can't meet the rule. Does the
   rule differ for small stores (e.g. one opener + one closer), or does an
   open-to-close shift count as both?
3. **Part-timers** (LEE, OVL). The rule says 40. Should they use their own target
   (`weekly_hours`)?
4. **Saturday hours vs exactly 40.** A Saturday closes at 4:15, so a Saturday
   shift is at most 6.25 paid hours. Anyone working Saturday then needs about 8.4
   paid hours on each other day to reach 40. Is that right, or is "40" really
   "40 give or take a Saturday"?
5. **PTO.** Does a PTO day count toward the 40? If so, how many hours: 8, or
   that person's normal shift?
6. **ASM hours.** 40 like staff, or 45 like the manager?

## Shape of the build

- **Where:** a new **Schedule** sub-tab on `operations.html` for the builder.
  Staff see a **My Shifts** QuickPortal widget plus the whole-store week (read
  only). Feature Access keys: `nav-schedule`, `schedule-edit` and
  `schedule-view`, with defaults in both `FEATURE_CATALOG` and the function's
  `DEFAULTS`.
- **Identity:** follow the Projects pattern. Resolve the person from `x-user-pin`
  on the server and store `users.id`, never a display name.
- **Edge function `schedule`:** loads the week, saves the draft, applies a
  template, publishes (validation runs server-side too, so the same rules apply on
  both ends), and pushes the feed notification.
- **Tables** (number picked at build time from `list_migrations` plus the other
  branches; never by incrementing):
  - `schedule_weeks`: store, week_start (Monday), status draft|published,
    published_at, published_by, flag reasons (jsonb).
  - `schedule_shifts`: week, user_id, date, start, end, break_min (30), kind
    shift|pto|off, note.
  - `schedule_templates`: store, name, shifts by weekday + user_id.
  - `schedule_rules`: store (null = all), key, value, tier (stop|flag).
  - RLS on with no policy, per the usual pattern.
- **Builder:**
  - a people × Mon–Sat grid;
  - shift presets per store (Manager Open 9:15, Open 9:30, Close →7:15, Sat
    Close →4:15, Open-to-Close);
  - click to add, drag to move;
  - paid-hours total per person against their target;
  - an opener/closer/keyholder strip per day;
  - a live rule panel;
  - draft autosave.
- **Print:** a print stylesheet for one store's week on one landscape page, with
  "Save as picture" for texting.

## Phases

1. **Builder + rules:** grid, presets, copy last week, templates, live checks,
   drafts.
2. **Publish:** reasons for flags, feed notification to the team, staff views,
   print/picture.
3. **Rule tuning:** the DM edits rule numbers and tiers per store.
4. **Later, remind Ethan:** daily listing goals and "Staffed For" read the
   published schedule, falling back to the 0091 guess for unscheduled weeks.

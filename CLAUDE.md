# SPEEKSNET — working notes for Claude

Internal ops site for SPEEKS Technology (PayMore franchisee, Kansas City & St.
Louis). Static front end on GitHub Pages + Supabase (Postgres, Deno edge
functions). Live at speeksnet.com (see `CNAME`).

**Read `docs/modules/README.md` for the line-range map of `speeks.js`, and load
only the area you're working in.** That file exists because `speeks.js` is 54k
lines in one file — reading it whole wastes most of a context window.

⚠️ **Its line numbers are stale by roughly 1,900 lines** (checked 2026-09-17: it
puts `20. LISTING GOALS ENGINE` at 13667, the banner is at 15628). Use it to find
*which* section you want, then `grep -n` for that section's banner text to get
the real line. Don't shift the numbers by a diff's delta to "fix" it — that just
makes a stale map wrong in a new way; it needs regenerating from the banners.

---

## The five things that will bite you

1. **`speeks.js` is hand-written, monolithic, and NOT generated.** ~47,200 lines,
   ~2.5 MB, non-minified. There is no build step, no bundler, no `package.json`,
   no lockfile. Nothing produces this file and nothing consumes it but the
   browser. Edit it in place.

2. **Everything is a global, and handlers are inline HTML attributes.** Functions
   are called from `onclick="..."` in the `.html` files *and* from `${...}`
   template strings inside `speeks.js` itself. **Do not convert to ES modules** —
   `import`/`export` puts everything in module scope and silently breaks every
   inline handler. If you split the file, it has to be ordered classic
   `<script>` tags or explicit `window.*` exports.

3. **Ship a JS/CSS change → bump the cache-buster in every HTML page.** Assets
   are served raw with a hand-maintained query string, e.g.
   `<script src="speeks.js?v=20260903k" defer>` (`index.html:28`). The six pages
   that carry it: `index.html`, `operations.html`, `b2b.html`, `workspace.html`, `stats.html`,
   `docs.html`. Forget this and users keep the old file.
   `grep -ho "speeks.js?v=[0-9a-z]*" *.html | sort | uniq -c` should print one line.
   **`dev.html` is the exception:** it loads `dev.js` + `dev.css` (its own `?v=`),
   never `speeks.js` — bump those when they change.

4. **Migration numbers are already duplicated.** Two parallel work streams both
   numbered from the same base, so there are two each of `0004`–`0009` and
   `0044`–`0054`. **The current max is `0186`** (2026-11-17, `0186_projects.sql`,
   applied). It shows the trap below twice over: that day pre-release's highest
   file was `0180`, `0181`–`0184` existed only on `Main-December-Update-2---Ethan`,
   and the database held a `0185` (`ebay_deletion_notices_retention`) that no
   branch here had at all — the Projects file was written as 0185 and caught
   only by `list_migrations`. Again 2026-11-19: the database held `0189` and
   `0190` that no branch, local or pushed, carried, so the dev tracker's
   attachments file became `0191`, then the GitHub sync `0192` (the max as of that day).
   **The checkout is not the authority any more — the database is.** Unmerged
   branches apply migrations too: on 2026-10-16 pre-release's highest file was
   `0140` while Ethan's `Main-November-Update-2` had already applied `0141`–`0147`,
   so two new files went in as 0141/0142 and had to be renamed to 0148/0149. Check
   `list_migrations` (Supabase MCP) *and* `git ls-tree` on the other open branches
   before picking a number. Never derive the next number by incrementing what you
   happen to be looking at.

5. **Migrations are applied through the Supabase MCP `apply_migration`,** not a
   CLI runner. The files in `supabase/migrations/` are the provenance record. The
   MCP server needs authorizing in an interactive session before any schema work.

---

## Layout

| Path | What it is |
|---|---|
| `index.html` | Dashboard / home. Every other page bounces here without a session. |
| `operations.html` | Sub-tab shell for operational tools (SPEEKS Connect, Margin Guide, Picture Guide, Call Backs). |
| `b2b.html` | **B2B lives here** since 2026-10: its own nav tab, full screen. The pane keeps id `#ops-pane-b2b`; `operations.html#b2b` forwards here. |
| `workspace.html` | Analytics workspace — Monthly Brief, Store KPIs, Variance, Claims, and **Projects** (`#projects`, 2026-11): approval and tracking for work *next to* SPEEKSNET — Claude-built tools, extensions, scripts; nothing starts until the DM approves it. `speeks.js` "24b. MODULE: PROJECTS", the `projects` edge function, migration `0186`. Three Feature Access keys (`nav-projects`, `projects-request`, `projects-approve`) whose defaults live in **both** `FEATURE_CATALOG` and the function's `DEFAULTS`. The DM, CEO and MOCD always see every project — by role (`SEES_ALL_ROLES` in the function), deliberately *not* a Feature Access switch — as does anyone holding `projects-approve`; everyone else is sent just the ones they asked for or are listed on. Filtered in the function, not the browser. Plan for what comes next: `docs/plans/projects-and-dev-tracker.md`. |
| `stats.html` | Stats/reporting page. |
| `dev.html` | **The Development tracker** (2026-11): tickets for SPEEKSNET itself, imported from GitHub Issues and replacing them. Only `dev-tracker` holders (Nick, Ethan — a per-person Feature Access grant, off for every role) see its green header button right of Settings, and the page and the `dev-tickets` function gate it too. **Its own app** (2026-11-19, Nick: "PERFECT. Polished, snappy, fluid"): `dev.js` + `dev.css`, dark, full screen, keyboard-driven — **no `speeks.js`, no `styles.css`, no SPEEKSNET header** on this page. Functions `dev-tickets`, `github-webhook` (GitHub sync + branch actions), `idea-submit` (Submit a Ticket); migrations `0188`, `0191`–`0193`. Plan and phase log: `docs/plans/dev-tracker-HANDOFF.md`. |
| `docs.html` | *Not* developer docs — the in-app Processes & Policies library (CMS-driven). |
| `tv.html` | Retired. A redirect stub to `index.html`, kept only for the five wall TVs still bookmarked to it. The shop-floor board is now the Command Center card on the QuickPortal — see `STORE_BOARD_FEATURES`. |
| `speeks.js` | The entire front end. See `docs/modules/README.md`. |
| `styles.css` | ~970 KB, same monolithic story. |
| `xlsx.full.min.js` | Vendored SheetJS. Third-party — don't edit. |
| `supabase/functions/` | 63 Deno edge functions. |
| `supabase/migrations/` | 86 SQL files. Read the header comments — they explain *why*. |
| `tools/b2b-capture/` | Standalone PowerShell bench hardware-capture toolchain. Zipped and distributed **through the app** (Operations → B2B Deals → SPEEKS Capture), not from the repo. Has its own README. |
| `scripts/` | ~33 headless Puppeteer verification harnesses (`*-check.js`). |
| `prototypes/` | Throwaway sandboxes, not linked from the app. |
| `google-apps-scripts/` | `.gs` files for Sheets/Gmail-side imports. |
| `docs/modules/` | The context maps. Start here. |

## Conventions worth matching

- **Comment headers carry the reasoning.** Both `// --- section ---` and
  `// ====` banner blocks. They routinely explain *why* a thing is deliberately
  odd — read the banner before changing code under it, and when you make a
  non-obvious call, add to it in the same voice.
- **Store codes:** `['OVL','LEE','WSP','MPL','BAL']` (`speeks.js:118`), `CORP`
  added for tints and for B2B pricing locations. There is no Multi-Store
  Manager role any more (removed from the front end 2026-11-08): one store per
  manager. Some edge functions still carry dead MSM branches.
- **Edge function URLs** are all declared together at `speeks.js:63-113`.
- **Roles:** CEO / MOCD / DM / manager / store. `0028_tom_to_mocd_cutover.sql`
  records the TOM→MOCD rename.
- Feature visibility is DB-driven (`feature-access` function, `FEATURE_CATALOG`
  around `speeks.js:33979`). A parked feature is hidden by commenting out its
  catalog entry, which makes `_featureEffectiveVisible` false.

## Security rules (2026-12-05 review)

- **The anon key is public** (it's in `speeks.js`). Anything `anon` can do,
  anyone can. New tables: RLS on, no policy. New views: `security_invoker`.
  No storage policy for `anon`/`public` — uploads go through `file-upload`.
- **PINs never leave the server.** `auth` checks a PIN (`login`) and returns
  the roster without pins (`roster`); only User Permissions holders get pins,
  for that modal, in memory. `speeksAuthCache` must never hold a pin.
- **Hosting moves to Cloudflare Pages** (`tools/cloudflare/README.md`). Its
  build is an allow-list (`tools/cloudflare/build.sh`): a new page, folder or
  download the browser loads must be added there or it 404s live.
- Business data exports (`.xlsx`/`.csv`) stay out of the repo — the root
  is git-ignored for them.

## Identity — important limitation

There is **no FK to `users` anywhere** in the app schema, and almost everything
attributes by a free-text display name read from the browser: `_b2bUser()`
(`speeks.js:15783`) returns `sessionStorage.getItem('speeksUserName') || 'Unknown'`,
passed in the request body. So most "who did this" data is spoofable by editing
sessionStorage and breaks on a name change.

**The first step past that (2026-11-17):** `users.id` is now *stable*. The Manage
Users save (`auth` function) deletes and re-inserts every row, which used to hand
everyone a new id on every save; it now carries each person's id across, matched
by PIN. Projects (migration `0186`) is the first thing to store it — the
requester and the people involved are `users.id` values, resolved server-side
from the PIN / checked against the roster. Still **no FK**, deliberately: the
delete-all save would either be blocked by one or cascade everything away. An id
changes only when a person's PIN does. Any feature that needs trustworthy
per-person attribution should follow the Projects pattern: resolve the person
from `x-user-pin` on the server and store their `users.id`.

## Verifying a change

**Start here — this one actually runs today:**

```
powershell -File scripts/browser-check.ps1 b2b-check.js         # behaviour
powershell -File scripts/browser-check.ps1 b2b-layout-check.js  # rendering
powershell -File scripts/browser-check.ps1 b2b-header-check.js -Html b2b.html
```

Projects has the same three (`projects-check.js`, `projects-layout-check.js`,
`projects-page-check.js -Html workspace.html`). Run its layout suite twice — once
plain, once with `-WindowSize 1440,900`: anything driven by a media query reads
the *window*, not the stage a check builds, so a 1440px stage in headless
Chrome's ~800px window is measured with phone CSS.

The Development suite (`dev.html`) isn't `speeks.js`, so its checks load its
own files with **`-Js dev.js -Css dev.css`** (runner options, opt-in):
`dev-tracker-check.js`, `dev-tracker-layout-check.js` (twice, as above),
`dev-tracker-page-check.js -Html dev.html`; plus `dev-header-check.js -Html
b2b.html` for its door in the other pages' header. A check sets
`window.DEV_NO_BOOT = true` so dev.js doesn't boot (and leave for index.html),
and swaps the network once with `Dev.stub(fn)`. How GitHub sync moves tickets
(`github-webhook`, Deno) has its own Node test: `node --experimental-strip-types
scripts/github-webhook-sim.mjs` — run it, and add a scenario, when you change that.

A `-Html` check that changes `sessionStorage` must put it back before the file
ends: the page's own init runs after the check script, and a page gate reading a
role the check left behind will redirect the harness away and lose the report
("Could not read the harness result").

Three suites, because they catch different things. `b2b-check.js` asserts about
the HTML a renderer returns — it cannot see a row overflowing its grid or a
control rendered at zero size. `b2b-layout-check.js` loads the real
`styles.css`, puts markup in the DOM at 390 / 820 / 1440px and **measures**.
It found a bug no string assertion could: the Overview cards set
`overflow: hidden` for their radius, which clipped five-column tables on a
phone so the right-hand columns were unreachable with no scrollbar to say so.
Add to the layout suite whenever you add markup that can wrap, scroll or clip.

**`-Html <page>` inlines that page's real markup** (scripts stripped) so a check
can assert about the DOM as the `.html` file actually declares it — ids, role
classes, `data-feature`, which element sits inside which. That matters because
visibility here is driven by attributes on the real elements: `applyRoleBasedUI`
sweeps `.dynamic-module-flex` and writes `display` onto each one, so a control
moved between containers keeps its gate only if the attributes moved with it.
`b2b-header-check.js` is the suite that needs it. Building the markup inside a
check instead proves only that the copy agrees with itself.

The flag is opt-in and the other two suites run unchanged without it — keep
DOM-dependent checks in their own file so the main suite never needs a flag.

`scripts/browser-check.ps1` drives headless Chrome directly, so it needs **no
Node and no npm**. It loads `speeks.js`, parse-checks the whole file (a syntax
error anywhere means no function gets hoisted, which the probe catches), then
runs the assertions in the named `scripts/*-check.js` file. Write checks as
`t('name', function () { return true; /* or a string explaining the failure */ })`.
Exit code is non-zero if anything fails. Add `-Keep` to keep the generated
harness page for debugging.

Traps the runner documents and works around — don't "simplify" any of them:

- **Blocking dialogs are fatal.** `alert`/`confirm`/`prompt` never return in
  headless, so one call hangs the run with no output and no error. `speeks.js`
  reaches for `alert()` readily (`_b2bSay` falls back to it whenever its footer
  element is absent, which it always is in a harness). The runner replaces all
  three with recorders and reports what was suppressed.
- **The network is blocked** and reported, because a file:// request fails
  slowly and lands in a `.catch()` long after the test that caused it finished.
- Chrome's `--dump-dom` output only arrives on the merged `2>&1` stream here.
- Merging a native command's stderr in PS 5.1 wraps each line in an ErrorRecord
  that aborts the script under `$ErrorActionPreference = 'Stop'`.
- Passing `--user-data-dir` makes headless Chrome die with "Multiple targets are
  not supported in headless mode".

Writing checks: stub `_b2bSend` **once at the top of the file**, not per-test.
Saves go through `_b2bEnqueue`, which sends in a promise callback — a per-test
stub restored in a `finally` is already gone by the time the send runs, and the
real one then hits the network. For the same reason, assert on synchronous state
(a cleared pending set) rather than on a payload having been posted.

A run takes 60–120s. Start it in the background rather than assuming a hang. If
you must clean up Chrome, filter on `--headless` in the command line
(`Get-CimInstance Win32_Process`) — the user's own browser runs on this machine.

- **`node scripts/<name>-check.js`** — the older Puppeteer harnesses. They need
  `npm i puppeteer-core` once, anywhere on the path (no repo `package.json`), and
  Chrome at `C:/Program Files/Google/Chrome/Application/chrome.exe`.
  Node **is** installed now (v24, as of 2026-09-17 — this note previously said it
  wasn't), so these can run again, but `puppeteer-core` still needs installing
  once before any of them will. They resolve the repo root from `__dirname`, so
  they work from any checkout location.
- Two traps `scripts/mobile-check.js` documents and exists to avoid: a narrow
  desktop window is not a phone (needs real mobile emulation), and every non-index
  page redirects to `index.html` without a seeded session — so measuring
  `operations.html` without `--fake=role-manager` silently measures `index.html`.
- There is **no test suite** and no CI build. `.github/workflows/main.yml` is only
  a branch-policy check: `main` may only be merged into from `pre-release`.

## Branches, merges and tickets — read `docs/DEVELOPMENT-WORKFLOW.md` first

Both developers do most of their branching and merging through Claude, so the
rules are written for you. The short version:

- **`pre-release` is the next update.** Whatever is on it ships with the next
  Go live. **Merging into `pre-release` is the decision to ship**, so never
  merge without the user saying so. Ask, naming the tickets and the version.
- **Branches come from `pre-release`** and are named `feat/` / `fix/` / `chore/`
  plus what the work does. A branch can carry several tickets. Create branches
  through the `speeksnet-dev` connector (`start_branch`) when it's available.
- **Every change belongs to a ticket.** Put `SN-n` in commit messages and
  `Closes SN-n` (one per line) in the PR body. Ticket titles become the patch
  notes word for word.
- **Never touch `main`.** No push, no PR, no merge, no tags, no GitHub
  releases, no `APP_VERSION` bump. The suite's Go live button does all of
  that.
- **Migrations and edge functions go live when applied or deployed**, not when
  merged. Ask first, and note it on the ticket.

## Git flow

`main` ← `pre-release` ← feature branches. Version constant `APP_VERSION` at `speeks.js:42`
(`0. APP VERSION`) — bump it with the release. Patch notes are a DB-backed
in-app feature (`patch-notes` function, editor around `speeks.js:31582-31909`).

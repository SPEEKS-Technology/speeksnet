# Listing Facts — one shared record the SPEEKS Connect tools read and write

**Status (2026-12-05): slice 1 BUILT and deployed** — migration `0236_listing_facts` applied; `listing-details` and `listing-titles` deployed with the shared extractor (`scripts/listing-facts-check.js` asserts the two copies match). Rules: `condition-missing` (stated bad battery / no power → "Broken" at the front, one click) and `condition-conflict` (reported, never rewritten); findings on listings made before the deploy go to the DM backfill (`FACTS_BACKFILL_BEFORE`). The button rename (Not Wrong → System Is Wrong) is done in the front end, uncommitted, cache-buster `20261205q`. Not built: photo facts (slice 2), the one-view conflicts list, categories reading facts.
Ethan asked for the design to be written up before any build, and for the first
slice to be **Functionality facts**.

## Why

Ethan, 2026-12-05: *"the idea for SPEEKS Connect is that all of the tools will feed
off one another … it has the potential to be extremely powerful if it all works
hand in hand."*

Today every tool reads the listing by itself:

| Tool | What it reads | What it knows that the others don't |
|---|---|---|
| Listing Titles (`listing-titles`) | the title + the **spec table** (two-cell `<tr>` rows: Brand, Model, MPN, RAM …) | title rules, restricted words, name checks |
| Listing Details (`listing-details`) | the description's **prose condition sections** (`condText`: "Cosmetic condition:", "Functionality condition:") | whether a section is *missing or too short* — it never reads what it *says* |
| Picture Quality / Full Listing Review | the photos | which unit is shown, what the label reads |
| Categories (`collection_rules`) | the title | where it should be filed |

The case that exposed it: OVL `KS01-KS01-5457B-E3`, an iPhone XS Max whose title
carried `BATT` and whose Functionality section says the battery is bad. The
restricted-word rule stripped `AT&T` and `Bad IMEI`, leaving a bare `BATT` and no
word saying the phone is broken. The title tool could not know the battery was
bad from the listing, because the Functionality text is in a place it does not
read. The 2026-12-05 patch (`withBrokenForBattery`) keys off the *title token*
`BATT` — the cheapest signal and the weakest one.

The same shape is behind several recent denials: the PS4 whose photos show a Pro
while the MPN and 500GB say an original, the Watch whose Model and MPN disagree,
the Steam Deck whose system screen reports usable memory. In each, two tools (or
two parts of one listing) held different facts and nothing compared them.

## The idea

A **facts record per listing**: each tool writes down what it *established*, with
where it came from, and every tool can read the record. Disagreement between
sources becomes a finding instead of a thing a reviewer spots by eye.

```
listing_facts
  store_code, product_id, sku
  fact          text   -- a closed vocabulary, e.g. 'battery', 'power', 'locked'
  value         text   -- 'bad', 'ok', 'unknown' …  (closed per fact)
  source        text   -- 'functionality-text' | 'title' | 'spec:<Field>' | 'photo:<n>' | 'label:<n>'
  evidence      text   -- the exact words / what the photo showed, quoted
  confidence    text   -- 'stated' (the listing says so in words) | 'inferred'
  seen_at       timestamptz
  content_hash  text   -- hash of the text it was read from; a change invalidates it
```

Rules of the road (these are the lessons already written into `listing-titles`):

1. **A fact is quoted, not asserted.** `evidence` holds the literal words or the
   photo number. A reviewer is always one click from the thing that settled it.
2. **A fact says what it was read from.** "Stated in the Functionality text" and
   "inferred from a part number" are not the same strength, and the SanDisk
   microSD denial is what happens when they are mixed up.
3. **Reading is free; extraction that costs money is run once.** Photo reads
   cost money (see "No spend without confirming"). The record exists so the
   title tool can *look* at a photo result without re-running it.
4. **A change in the source text drops the fact.** `content_hash` is compared on
   read; a stale fact is ignored, never trusted.
5. **Nothing here writes to Shopify.** The record is read-only evidence; the
   existing approve/fix paths stay the only things that change a listing.

## Slice 1 — Functionality facts only

Smallest thing that proves the pattern on one real case.

**Extract** from the Functionality condition text, by *code, no model* (same as
`listing-details` — `condText` already isolates the section):

| fact | `bad` when the text says … | must NOT fire on |
|---|---|---|
| `battery` | "bad battery", "battery needs replac…", "battery service", "bad batt", "won't hold a charge" | "battery health 82%", "battery 100%", "good battery" |
| `power` | "no power", "won't turn on", "doesn't power on", "dead" | "power button works" |
| `locked` | "icloud locked", "activation lock", "FRP", "passcode locked" | "unlocked" |

A percentage is **not** a fact. Battery health is a number a buyer wants in the
title (`(Bad Battery 77%)` appears in real titles); it is never what makes a phone
"broken". If the wording is ambiguous the extractor writes **nothing** — null is
always safe, the rule `listing-titles` already follows (`modelReal`).

**Write**: the details tool writes facts whenever it reads a listing (it already
fetches the description). One more pass of `condText` it already does.

**Read**: the title tool, in the restricted-word / condition area:

- `battery = bad` (stated) and the title has no Broken / For Parts / Damaged →
  suggest `Broken …` (what `withBrokenForBattery` does today, now driven by the
  listing instead of a title token). The `BATT` token stays as a **second**
  trigger, not the only one.
- `battery = ok` (stated) and the title says `BATT` / `Bad Battery` → a finding:
  *the title and the Functionality text disagree* (two sources, say which).
- Same for `power` and `locked` once the first one is proven.

**Backfill**: facts accrue as the details tool re-reads listings; the title tool
treats "no fact" as "don't know", never as "ok". Findings raised on listings
made before the ship date go to the DM backfill (Decision 3).

## What this deliberately does NOT do yet

- No photo facts (slice 2 — and only from results already paid for).
- No spec-table facts. The title tool already reads those directly.
- No auto-fix on a disagreement. Two tools disagreeing is a **finding**, sent to a
  person, until we have seen enough of them to trust a rule.
- No category facts. `collection_rules` stays as it is.

## Slice 2 — photo reads (built 2026-12-05; migration 0237 applied, functions NOT yet deployed)

The title tool's own photo tiebreak is switched off while the Details check has
taken over (`DETAILS_ON`), which left name verdicts with no photo evidence. The
Details check already pays to look at every photo, so slice 2 keeps what it saw:

- **Written by `listing-details`**: each `wrong` row it accepts (a loaded photo, a
  quoted reading) becomes `read:<Field>` / `photo:<n>` — value = what the photo
  shows, evidence = what was read and where, `content_hash` = the title it was read
  against. Replaced on every check, so a re-read drops the old ones. No new paid call.
- **Read by `listing-titles`**, before its (disabled) paid tiebreak: a stored read
  that equals OUR correction becomes a photo answer "ours" (so the existing photo
  guards still apply: 6/9, usable memory); one that equals the TITLE's text becomes
  "listing" (the title is right, our knowledge was not; nothing is reported). Both
  or neither: nothing. A read whose hash no longer matches the live title is ignored.
- Longer match wins ("PlayStation 4 Pro" beats "PlayStation 4"); a read never matches
  a target by being *inside* it.
- Limits: only mismatches are recorded (a photo that agrees writes nothing), and a
  photo change without a title change is not noticed until Details re-checks.

## Slice 3 — one view of everything a listing contradicts (DESIGN ONLY, 2026-12-05, not built)

**What already exists.** The Fix Queue (`listing-review` `?view=queue`, `linesFor`)
already shows ONE card per listing, with a line per tool: `photos`, `title` /
`label`, `category`, `details`, `relist`. So "one place per listing" is solved.
What is not solved is that each line is that tool's own opinion. A contradiction
BETWEEN sources is only visible if one tool happens to turn it into its own
finding, and then it reads as that tool's complaint:

| Contradiction | Where it surfaces today |
|---|---|
| title vs Functionality text (BATT vs battery ok) | a `condition-conflict` title finding (slice 1), nowhere else |
| photo read vs title / spec (PS4 Pro photos, MPN CUH-1115A) | read inside `listing-titles` only (slice 2), shown as that tool's finding |
| Model vs MPN vs Type (Watch A1859 vs Series 11) | `CONFLICTS` in `listing-titles`, report-only |
| Details says Color Black, title says Silver | two lines on the card, never connected |

**The proposal: a derived `conflict` line, not a new table.** The conflicts are
computed when the queue is read, from things already stored (`listing_facts`,
the title and spec values each tool kept on its own row) and nothing new is
written. One new line on the existing card:

- **Heading:** "This Listing Disagrees With Itself" (Title Case, house rule).
- **One row per contradiction**, two sources side by side, each quoted:
  `Title says: Series 11` | `Part number A1859 is a Series 3`. Strength shown
  (stated vs inferred, Decision 2) so a reviewer weighs it.
- **Who owns the fix** is named on the row (Title, Details, or "retake photos"),
  and the row points at that tool's own line on the card. The conflict line has
  NO button of its own: it is evidence, and fixing still goes through the existing
  approve paths, which keeps "nothing here writes to Shopify".
- **No double reporting.** If a tool already raised a finding for the same pair
  (a `condition-conflict`, a `name-wrong`), the conflict row collapses into that
  line instead of showing twice. Conflicts nobody has turned into a finding
  are the new information.

**Sources compared (first cut):** title vs Functionality facts; photo reads vs
title and spec; spec vs spec (the `CONFLICTS` table, lifted so Details and
Categories can use it); Details findings vs Title findings about the same field.

**Where it shows first (recommendation): the DM's backfill view only.** Same
reasoning as every earlier slice: we have not seen these on real listings yet.
Stores get it from a cutoff date on, the same `goesToBackfill` pattern. The
conflict line is read-only, so there is nothing to approve or deny until the
first real list has been looked at.

**Build, when approved:** (1) lift `CONFLICTS` and the fact comparisons into a
shared block next to the facts extractor, byte-identical across functions, with
the offline check pattern from `scripts/listing-facts-check.js`; (2) `listing-review`
reads `listing_facts` for the ids in the queue and adds the line in `linesFor`;
(3) one renderer in `speeks.js` and a cache-buster bump. No migration expected,
no spend. Edge function goes live on deploy, so only with Ethan's OK.

**Questions for Ethan:**
1. DM backfill view first, stores later (recommended), or both at once?
2. Should a conflict with nobody's finding behind it ever raise a store task by
   itself, or stay a line the DM can read until we trust it?

## Later slices (not designed in detail)

2. **Photo facts** — `unit shown` (PS4 vs PS4 Pro), `model label reads`, from the
   Picture Quality / label-check results that already exist. This is the PS4
   Maplewood case: the title tool would see the photos disagree with the MPN
   *without* asking the model again.
3. **Spec ↔ spec ↔ text conflicts as one view** — DESIGNED above (Slice 3).
4. **Categories reading facts** — a `battery=bad` phone is never filed in a
   Clean-IMEI / Checkout collection.

## Decisions (Ethan, 2026-12-05)

1. **Titles keeps writing back to the listing.** Not just reading. When the
   photos show a different model number than the title and details, the title
   tool corrects the listing the way it does today (approve = title plus the
   field that repeats the wrong value). The facts record is what lets it do that
   with *evidence*: it can see "photo 2 reads A2352" next to "Model says 2nd Gen"
   without asking a model again. So ownership is **one writer per kind of fact,
   not per tool**: `listing-details` writes text facts (Functionality),
   `listing-titles` writes the photo / label facts it establishes; every tool
   reads all of them. Writing to *Shopify* stays the existing approve/fix paths
   only; the facts table itself is evidence, never a listing change.
2. **Both get the normal button; the difference is how it is worded.** Ethan,
   2026-12-05 (revising his first answer): an inferred finding still carries the
   usual one-click button, because if the system is wrong the person can say so
   instead of being stuck with a recommendation they cannot act on.
   - **Stated** (the listing says it in so many words, see below) is a confident
     change: the finding says what the listing says and quotes it.
   - **Inferred** shows the same button, but the finding says plainly that it is
     our reading and shows the evidence, so a reviewer weighs it.
   - **The way out is the denial.** Rename the **Not Wrong** button to
     **System Is Wrong** (Ethan: "maybe"). It is the same action; the label says
     what the person is claiming, and every note is the feedback this whole
     design is fed by. NOT DONE: the label appears in about a dozen files
     (`speeks.js` 43 places, `listing-details`, `listing-review`,
     `shopify-recat`, the check scripts), and it is shared with the details
     and categories tools, so rename it once across all of them when it is
     decided, not just on the title page.
   - Only the phrases in the slice 1 table count as stated; anything else writes
     no fact. "Battery service" stays out until a denial argues for it.
   - ⚠️ This reverses `name-disputed`'s deliberate "NEVER FIXABLE" for the
     findings this design adds. It is safe only because a button now has a
     visible denial path and a quoted reason. Existing `name-disputed` rows
     (outside knowledge alone, no listing evidence) are NOT changed by this
     decision; that is a separate call.
3. **Backfill, title tool only for now.** Backfill the listings this change newly
   flags or re-flags; stores get everything from the ship date on. Ethan,
   2026-12-05 (correcting his first answer): the tools keep operating and
   flagging for stores, and the goal is better fixes and recommendations. Same
   day: this is the **title backfill** step; the details and categories tools
   come later. A finding this change raises on a listing made **before it ships** goes to the DM's backfill, not the store's
   list, so a pile of old listings does not land on the stores at once. A listing
   made after ships normally, to the store. It is the same pattern the
   restricted-word rule used (`goesToBackfill`, `RESTRICTED_BACKFILL_CODES`,
   `RESTRICTED_BACKFILL_BEFORE`): add the new finding code(s) to that set and
   set a cutoff at the moment it deploys. Like that rule, it only ever *sets*
   backfill, never clears it, and it leaves alone a row that is already an open
   store-facing finding about something else.
4. **Retention: keep a fact until its source text changes** (the `content_hash`
   check). No separate cleanup job.

**What "stated" means.** Two strengths of fact. Both get the normal button (Decision 2);
they differ in how confidently the finding is worded:

- **stated** — the listing's own words say it. The Functionality text reads
  "bad battery"; the photo label reads `A2352`. Quotable, checkable by a person.
- **inferred** — we worked it out from knowledge: "A1859 is a Series 3 number",
  "TN433 is Brother toner". That is what overruled SanDisk's microSD and the
  Lenovo, so inferred facts stay recommendations unless they sit in the
  literal `KNOWN_FAMILIES` table (already live).

## Build notes (for when this is approved)

- **Migration number is not known today.** On 2026-12-05 the database's highest
  applied migration is `0234_listing_titles_out_of_stock`; `0230` and `0231` are
  absent from it (unapplied or on another branch). Per `CLAUDE.md`: check
  `list_migrations` **and** `git ls-tree` on every open branch the day it is
  written, never increment from here.
- New table → RLS on, no policy (the pattern in `supabase-rls-new-tables`); if a
  view is added it needs `security_invoker`. Run `ai_reader_refresh_grants()` if
  the Claude connector should see it.
- Extractor goes in `supabase/functions/listing-details/index.ts` next to
  `condText`, with an offline check in `scripts/` that lifts it whole (the
  pattern the `listing-titles-*-check.js` harnesses use) — with a "must NOT fire"
  case for every row of the table above.
- Title-tool read goes next to `withBrokenForBattery`
  (`supabase/functions/listing-titles/index.ts`); keep the token trigger.
- Edge functions go live when deployed, so both are deployed only with Ethan's OK,
  and the ticket is told.

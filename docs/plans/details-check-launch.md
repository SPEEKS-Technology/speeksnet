# Details Check — launch runbook

Built and tested 2026-11-30 with Ethan. **Everything is deployed and switched
off.** Nothing runs on real listings until the steps under *Launch* are done.

## What is in place

| Piece | State |
|---|---|
| `listing-details` edge function | Deployed. Check, Save, Not Wrong, re-list, recheck, settle, notes. Off until `DETAILS_ON=1` |
| Migrations 0218, 0219 | Applied. `listing_details` table, flag sources `details` / `relist`, crons |
| Crons | `listing-details-run` 3:30 + 4:30am CT · `listing-details-recheck` every 15 min 8am–9pm CT · `listing-details-settle` 7am / 1pm / 7pm CT |
| `listing-review` | Deployed. Details / Re-List cards in the Fix Queue; Full Listing Review paused (`FULL_REVIEW_ON=1` brings it back) |
| `listing-titles` | Deployed. Label check + photo tiebreak stop when `DETAILS_ON=1` |
| Front end (`speeks.js`, `styles.css`) | Committed on `Main-December-Update-3---Ethan`; **not on main yet**, so speeksnet.com does not show it |
| Checks | `scripts/listing-details-check.js`, `scripts/fix-queue-check.js` |

## A test run (before launch, any time)

Paid, about $0.03 a listing. Test rows show only to DM / CEO logins (chip
"Test Run"); Save on one is a dry run that writes nothing to Shopify.

```
GET /functions/v1/listing-details?check=1&test=1&store=WSP&ids=<product ids, comma separated, up to 12>&secret=…
```

Listings with no photos or no PayMore spec table (CheckOut Program POS items)
are reported as skipped and never saved.

## Launch

1. **Clear every test row** (the SQL editor; the tool's delete prompt is declined):
   `delete from listing_details where test;`
2. **Merge the front end to main** through the usual flow
   (`release/…` → `pre-release` → `main`), so the live site has the boxes.
3. **Switch it on** (Supabase → Edge Functions → Secrets):
   - `DETAILS_SINCE` = the launch date, `YYYY-MM-DD` — only listings made from
     that day are checked (forward only; backfill is a separate decision)
   - `DETAILS_ON=1` — starts the nightly check and retires the title tool's
     label check and photo tiebreak
   - `DETAILS_AUTOFILL_ON=1` — writes the automatic N/As (warranty, second
     drive, UPC / FCC ID when the photos show none)
4. Next morning: check `ai_usage_log` (tool `listing-details`) and the stores'
   Fix Queues.

## Turning it off again

Unset `DETAILS_ON`. The label check and tiebreak come back on their own; open
cards stay on the Fix Queue until they are answered.

## Cost

About $0.03 a listing live (~$67/month at ~2,300 listings). Moving the nightly
run to the Batch API would halve it — a later change.

# Bonus Calculator (SPEEKS Tool)

Paul's monthly store bonus model as a Tools-menu panel. Built 2026-12-05 on `feat/bonus-calculator`.
Nothing here is live until migration `0235` is applied and the `bonus-calculator` function deployed.

## Who sees it
- CEO and DM: every store (dropdown) plus a **Settings** tab.
- Manager: their own store only, no Settings.
- Nobody else. Hidden in the Tools menu by role classes and `tool-bonus-calculator` (Feature Access, default those three roles). The function enforces it by role from `x-user-pin`, not by Feature Access. Test accounts can read, never save.

## Rules
- Gates, all required: >= 40 new 5-star reviews, Google rating >= 4.7, NP >= 30% of net sales, **NP >= 100% of goal** (hard gate; replaces Paul's 95-99.9% half-pay band: nobody is paid below goal).
- Base = goal + 2 x (NP over goal), no cap.
- Scorecard = 100% + points, clamped to a minimum (default 0%) and maximum (default 125%).
  - Unlisted dollars: <= $15K +10, <= $20K 0, <= $30K -10, <= $40K -25, over -50
  - Stock over 30 days: <= 40% +10, <= 50% 0, <= 60% -25, over -50
  - Recycled cost / net sales: <= 0.25% +5, <= 0.5% 0, <= 1% -15, over -30
- Payout = rate x base x scorecard, rounded. Manager 0.75%, ASM 0.50%, Buyer 0.30% of NP. Part-time gets half.
- Roster (who is Manager / ASM / Buyer, full or part time) comes from `users`.

## Data
| Input | Source |
|---|---|
| Goal, NP, net sales | `monthly_np_goals`, `daily_np` (shipping cost lags ~1 day, so NP runs slightly high mid-month) |
| 5-star reviews | `day_end_facts.five_star_mtd` (a row dated the 1st is the prior month's close) |
| Recycled cost | `recycle_requests` (unreviewed lines counted and reported) |
| Google rating, % over 30 days, unlisted $ | **typed** by the manager, stored in `bonus_inputs` |

Unlisted dollars cannot come from Day End: `available_value` is ALL in-stock resale value, not the unlisted pile. Open question: is there a real unlisted feed?

## Behaviour
Every field starts at the live number and stays editable (number box and slider). Per-field Reset, and **Back To Live** reverts unsaved edits. Typed fields have a Save link; the rest are what-ifs only. Header reads "if the month ended today" until edited, then "at these numbers" with the change vs. live.

## Open
- Scorecard floor value (OVL October case reaches -130 points = 0% even at 115% of goal). Settings has a minimum, default 0.
- Per-store unlisted target for higher-volume stores.
- Frozen payout snapshot after the 7th; month picker (v1 is current month).

## Files
`supabase/migrations/0235_bonus_calculator.sql`, `supabase/functions/bonus-calculator/index.ts`, `speeks.js` "24d. MODULE: BONUS CALCULATOR", `styles.css` (`#bonusModal`), Tools item + modal in all six pages, checks `scripts/bonus-check.js`, `bonus-page-check.js`, `bonus-layout-check.js`.

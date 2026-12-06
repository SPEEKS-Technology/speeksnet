-- 0229 — the Not Scanned tab: shipping labels the carrier never scanned.
-- (2026-12-05, Ethan.)
--
-- OVL shipped an order, USPS never scanned it, and the buyer — seeing a label
-- with no movement — decided we never sent it and left bad reviews. If we had
-- known a day in, a call to USPS (or UPS) would have found it before the buyer
-- did. "Lets us know sooner when we need to reach out to USPS and UPS."
--
-- WHAT SHOPIFY ALREADY KNOWS. Every Shopify Shipping label is a fulfillment,
-- and Shopify follows the carrier's tracking on it: `inTransitAt` is stamped at
-- the carrier's first scan, `deliveredAt` at delivery. A label with neither is
-- one the carrier has never touched. Read across all five stores on 2026-12-05:
-- ~1,050 labels in the last one to two weeks, exactly ONE past 24 hours with no
-- scan — OVL #KS01-17040, USPS, label made Nov 30, still LABEL_PRINTED five days
-- later. So this list is meant to be short, and every row on it real.
--
-- THE CLOCK: 24 hours from the label, NOT COUNTING SUNDAYS (Ethan's pick) —
-- USPS does not collect on Sunday, so a Saturday label is late Monday afternoon,
-- not Sunday. Worked out in claims-disputes (scanDueAt) and stored as due_at.
--
-- HOW ONE LEAVES (Ethan): the carrier scanning it clears it by itself on the
-- next read. A manager who has called the carrier presses "Called the carrier"
-- (a check-in, note required) and it goes quiet for CHECKIN_DAYS.label, then
-- comes back if there is still no scan. "Mark resolved" (found it in the store,
-- re-shipped on a new label) is recorded but, with no scan to back it, goes to
-- the DM to confirm — the 0164 rule, like everything else in the tool.
--
-- Read-only against Shopify, like the rest of this feature.
create table if not exists public.unscanned_labels (
  label_key        text        primary key,      -- '<store>:<Shopify fulfillment legacy id>'
  store_code       text        not null,
  order_id         text        not null,         -- Shopify legacy order id, for the admin link
  order_name       text,                         -- #KS01-17040
  fulfillment_id   text        not null,         -- gid://shopify/Fulfillment/…, re-read by id
  item_title       text,
  amount           numeric,                      -- the order total — what the buyer is waiting on
  currency         text,
  carrier          text,                         -- USPS / UPS / FedEx / DHL, as Shopify spells it
  tracking_number  text,
  tracking_url     text,
  label_at         timestamptz not null,         -- the fulfillment (label) was created
  due_at           timestamptz,                  -- 24h after label_at, Sundays not counted
  display_status   text,                         -- Shopify's: LABEL_PRINTED / LABEL_PURCHASED / CONFIRMED …
  first_scan_at    timestamptz,                  -- inTransitAt, once the carrier scans it
  delivered_at     timestamptz,

  is_open          boolean     not null default true,
  closed_at        timestamptz,
  -- Why it left: scanned / delivered / voided (fulfillment cancelled — a new
  -- label replaced it) / gone (Shopify no longer has the fulfillment).
  outcome          text,

  first_seen       timestamptz not null default now(),
  last_synced      timestamptz not null default now()
);

create index if not exists unscanned_labels_store_idx
  on public.unscanned_labels (store_code, is_open, label_at);

-- Its own clock per store, like unpaid_order_sync: a Shopify-only read must not
-- be dragged into re-reading by an eBay sweep that keeps failing, or the other
-- way round.
create table if not exists public.unscanned_label_sync (
  store_code  text        primary key,
  synced_at   timestamptz not null default now(),
  ok          boolean     not null default true,
  detail      text
);

-- hold_reviews is constrained on item_type — 0112 shipped without widening it
-- and "Mark resolved" threw for a day (see 0119). So 'label' goes in now,
-- before the function that writes it is deployed.
-- hold_claim_links is NOT widened: nobody owes us money on a label that hasn't
-- moved yet. If it turns into a lost parcel, the INR it becomes has the claim.
alter table public.hold_reviews drop constraint if exists hold_reviews_item_type_check;
alter table public.hold_reviews add constraint hold_reviews_item_type_check
  check (item_type = any (array['mismatch', 'ebay_case', 'dispute', 'payment', 'label']));

-- Service-role only: RLS on, no policy. Everything reaches these through the
-- claims-disputes edge function.
alter table public.unscanned_labels     enable row level security;
alter table public.unscanned_label_sync enable row level security;

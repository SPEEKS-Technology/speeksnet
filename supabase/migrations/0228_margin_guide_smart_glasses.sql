-- ============================================================================
-- 0228 — Margin Guide: Smart Glasses (SN-1023).
-- ----------------------------------------------------------------------------
-- A new category with one device, "Any Brand Smart Glasses", shaped like the
-- Smart Watch / VR entries. Data only: the Margin Guide reads these tables
-- through the `margin-guide` edge fn, so no front-end change and no
-- cache-buster bump.
--
-- Bands sit higher than Smart Watch ($150 / $300, not $100 / $200): on
-- 2026-12-04 the 24 smart glasses in ebay_catalog were priced $70–$580 and
-- nearly all of them $160 or more, so a $100 split would have put almost
-- everything in the top two bands.
--
-- NO BROKEN ROW, deliberately (Ethan, 2026-12-04: "we won't buy broken").
-- A missing band x condition row means we do not buy it, and the tool strikes
-- it through. The gate below says so out loud, as Headphones does.
--
-- Wording is kept generic on purpose — no models or brands — so it holds for
-- whatever glasses walk in, matching the rest of the guide. A missing case is
-- a gate, not a rebuttal: we do not buy without it, so there is nothing to
-- negotiate. `say` is null like the other seeded rebuttals; the tool falls
-- back to `why`.
-- ============================================================================

do $$
declare
  v_dev  smallint;
  v_hi   integer;
  v_mid  integer;
  v_lo   integer;
begin
  if exists (select 1 from public.mg_devices where category = 'Smart Glasses') then
    raise notice 'Smart Glasses already present, skipping';
    return;
  end if;

  insert into public.mg_devices (category, device, help_key, sort_order)
  values ('Smart Glasses', 'Any Brand Smart Glasses', 'Smart Glasses', 345)
  returning id into v_dev;

  insert into public.mg_bands (device_id, label, price_min, price_max, sort_order)
  values (v_dev, '$300+', 300, null, 10) returning id into v_hi;
  insert into public.mg_bands (device_id, label, price_min, price_max, sort_order)
  values (v_dev, '$150 – $300', 150, 300, 20) returning id into v_mid;
  insert into public.mg_bands (device_id, label, price_min, price_max, sort_order)
  values (v_dev, 'Under $150', 0, 150, 30) returning id into v_lo;

  insert into public.mg_band_conditions (band_id, condition, tier_id)
  select b, c, (select id from public.mg_tiers where slug = s)
    from (values
      (v_hi,  'NEW',           'premium'),
      (v_hi,  'Used-A/Mint',   'high'),
      (v_hi,  'Used-B/Used-C', 'strong'),
      (v_mid, 'NEW',           'high'),
      (v_mid, 'Used-A/Mint',   'strong'),
      (v_mid, 'Used-B/Used-C', 'moderate'),
      (v_lo,  'NEW',           'standard'),
      (v_lo,  'Used-A/Mint',   'value'),
      (v_lo,  'Used-B/Used-C', 'salvage')
    ) as g(b, c, s);
end $$;

insert into public.mg_help_items (help_key, kind, body, is_gate, is_must, sort_order) values
  ('Smart Glasses', 'reminder',  'Broken Smart Glasses Should Not Be Purchased', true, false, 10),
  ('Smart Glasses', 'reminder',  'Smart Glasses That Charge Through A Case MUST Come With The Case. Do Not Buy Without It', true, false, 20),
  ('Smart Glasses', 'reminder',  'Take The Generation Into Account. Newer Releases Drive Down The Value Of Older Models', false, false, 30),
  ('Smart Glasses', 'reminder',  'Prescription Lenses Lower Resale Value. Price As If The Lenses Need Replacing', false, false, 40),
  ('Smart Glasses', 'reminder',  'Start Your Offer Based On Your Customer Interaction', false, false, 50),
  ('Smart Glasses', 'reminder',  'Try To Find Best Listing & Price That Matches Yours', false, false, 60),
  ('Smart Glasses', 'reminder',  'ANYTHING That Needs Repair Must Be Considered Broken', false, true, 70),
  ('Smart Glasses', 'condition', 'USED-A: No Scratches On The Lenses Or Frame, Fully Functional, AND COMPLETE WITH EVERYTHING', false, false, 10),
  ('Smart Glasses', 'condition', 'USED-B/C: Some/A Lot Of Small-Deep Scratches On The Lenses Or Frame, Loose Hinges, And/Or NOT COMPLETE WITH EVERYTHING', false, false, 20),
  ('Smart Glasses', 'testing',   'ALWAYS REMOVE ANY ACCOUNT AND WIPE DEVICE', false, true, 10),
  ('Smart Glasses', 'testing',   'Pair With A Test Phone And Test Every Feature (Camera, Speakers, Microphones, Display)', false, false, 20),
  ('Smart Glasses', 'testing',   'Check That The Case Charges The Glasses (If Applicable)', false, false, 30),
  ('Smart Glasses', 'testing',   'Check Any Display For Dead Pixels Or Discoloration (If Applicable)', false, false, 40),
  ('Smart Glasses', 'testing',   'Check The Hinges And Frame For Looseness Or Bends', false, false, 50),
  ('Smart Glasses', 'testing',   'ALWAYS Take Cosmetic Condition Into Account', false, false, 60);

insert into public.mg_rebuttals (help_key, name, say, why, conditions, sort_order) values
  ('Smart Glasses', 'Lens Scratches', null,
   'Lenses cannot be polished or easily replaced; even minor scratches are the first thing a buyer notices and drop the grade to ''Fair''.',
   '{Used-B/Used-C}', 10),
  ('Smart Glasses', 'Prescription Lenses', null,
   'Custom prescription lenses only fit the original owner, so the next buyer has to pay to replace them, which lowers the offer.',
   '{}', 20),
  ('Smart Glasses', 'Fast Depreciation', null,
   'Frequent new generations and retail discounts drive down the cash value of older models.',
   '{}', 30),
  ('Smart Glasses', 'Battery Wear', null,
   'Smart glasses use small batteries that cannot be replaced and degrade fast; we have to price in the risk of shorter battery life.',
   '{Used-A/Mint,Used-B/Used-C}', 40),
  ('Smart Glasses', 'Hygiene Wear', null,
   'Nose pads and frames are worn on the face and must be cleaned or replaced before we can sell them, which adjusts the final offer.',
   '{Used-A/Mint,Used-B/Used-C}', 50),
  ('Smart Glasses', 'Hinge & Frame Wear', null,
   'Loose hinges or bent frames affect the fit and the electronics running through the arms, which lowers resale value.',
   '{Used-B/Used-C}', 60);

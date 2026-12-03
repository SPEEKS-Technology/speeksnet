-- ============================================================================
-- 0215 — CLEAR MISSED full listing reviews (Ethan, 2026-11-30).
--
-- "Can I have a clear button to clear old listings if I miss a couple of
-- days?" The Full Listing Review list keeps every older daily-ten pick he has
-- not reviewed (0202), and Today counts them as ready. Clear Missed writes a
-- listing_full_reviews row with result 'cleared' for each — a record that he
-- passed over it, NOT a review: no card, no flag, nothing counted against the
-- lister or the photo check. Only older days are cleared; the newest day's ten
-- stay. A row rather than deleting the pick, so what was skipped stays visible.
-- ============================================================================

alter table public.listing_full_reviews drop constraint if exists listing_full_reviews_result_check;
alter table public.listing_full_reviews add constraint listing_full_reviews_result_check
  check (result in ('good', 'back', 'notes', 'cleared'));

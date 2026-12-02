-- 0223 — Photo notes get a Send Back (Ethan, 2026-12-01, bucket C of the 32
-- Picture Quality notes: "the manager was mistaken — the flag was right").
--
-- From a photo note in Listing Health Notes the DM sends the listing back to its
-- store (listing-review action "photo-back"): a card on the store's Fix Queue
-- headed "Photo Note Not Accepted" with his note on top, I Fixed It → his
-- Confirm Fixes by eye. Unlike Needs New Photos ('retake', 0222) this one DOES
-- count against the lister: the photo flag was right, so the store's Not Wrong
-- is overruled — the photo row's note is re-written "overruled: …", which the
-- morning flag ledger no longer reads as a dismissal.
-- Same list as 0222 plus 'photo-back', on the real cards and the test copy.
alter table public.listing_review_cards drop constraint if exists listing_review_cards_returned_kind_check;
alter table public.listing_review_cards add constraint listing_review_cards_returned_kind_check
  check (returned_kind in ('spot','regrade','confirm','full','notes','retake','photo-back'));

alter table public.listing_review_cards_test drop constraint if exists listing_review_cards_returned_kind_check;
alter table public.listing_review_cards_test add constraint listing_review_cards_returned_kind_check
  check (returned_kind in ('spot','regrade','confirm','full','notes','retake','photo-back'));

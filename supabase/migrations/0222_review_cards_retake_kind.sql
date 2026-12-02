-- 0222 — Needs New Photos cards (Ethan, 2026-12-01).
--
-- From a title note in Listing Health Notes the DM can send a listing back to
-- its store as "Retake The Photos" (listing-review action "retake"): the title
-- is right, the photos mislead — MPL's Origin Audio LS44 speakers photographed
-- in LS64 boxes. The card's returned_kind is 'retake', which the check from 0203
-- did not allow, so the first send was refused ("violates check constraint
-- listing_review_cards_returned_kind_check"). Same list plus 'retake', on the
-- real cards and the test accounts' copy. It is never a flag: nothing here, or
-- in the action, writes listing_flags.
alter table public.listing_review_cards drop constraint if exists listing_review_cards_returned_kind_check;
alter table public.listing_review_cards add constraint listing_review_cards_returned_kind_check
  check (returned_kind in ('spot','regrade','confirm','full','notes','retake'));

alter table public.listing_review_cards_test drop constraint if exists listing_review_cards_returned_kind_check;
alter table public.listing_review_cards_test add constraint listing_review_cards_returned_kind_check
  check (returned_kind in ('spot','regrade','confirm','full','notes','retake'));

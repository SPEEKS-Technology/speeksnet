-- ============================================================================
-- 0225 — Recycle requests: edit a line, with an approval gate after month end.
--
-- Ethan, 2026-12-02: every line in the recycle tool can now be edited (SKU,
-- reason, description, quantity, unit cost, value), in any month. While the
-- line's month is still open the change goes straight in. Once that month has
-- ended its totals have been reported, so a change from anyone but the DM is
-- held as a REQUEST — same model as the delete request
-- (delete_requested_at/_by) — and nothing moves until the DM approves it. The
-- DM's own edits always go straight in: they are the one who would approve
-- them anyway.
--
--   edit_request        the proposed values, only the fields that change:
--                       {"quantity": 2, "cost": 14.5}. Null = nothing pending.
--   edit_requested_at/_by    who asked and when, for the approval panel.
--   edit_requested_by_id     users.id of the asker, resolved server-side from
--                            x-user-pin (the Projects pattern) — the name above
--                            is for display only.
--   edit_history        every edit that actually landed, oldest first:
--                       [{at, by, approved_by?, changes: {field: [old, new]}}].
--                       Never rewritten, so a closed month's numbers can always
--                       be traced back to what was first filed.
--   last_edited_at/_by  mirror of the newest history entry, so the NEW dots
--                       and alerts can compare one timestamp like every other
--                       signal on this table does.
--
-- Month boundaries are Central time (America/Chicago), decided in the edge
-- function, never trusted from the browser.
-- ============================================================================

alter table public.recycle_requests add column if not exists edit_request jsonb;
alter table public.recycle_requests add column if not exists edit_requested_at timestamptz;
alter table public.recycle_requests add column if not exists edit_requested_by text;
alter table public.recycle_requests add column if not exists edit_requested_by_id text;
alter table public.recycle_requests add column if not exists edit_history jsonb not null default '[]'::jsonb;
alter table public.recycle_requests add column if not exists last_edited_at timestamptz;
alter table public.recycle_requests add column if not exists last_edited_by text;

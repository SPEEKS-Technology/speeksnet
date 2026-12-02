-- ============================================================================
-- 0214 — DEVELOPMENT TRACKER: which tool a submitted ticket is about
-- (2026-11-29).
--
-- Ethan, 2026-11-25, on the old Submit an Idea form: an MPL idea about the
-- Picture Guide arrived with nothing to say which tool it was about, so he
-- added a "Which Tool?" picker listing only the tools that person's role has
-- in Feature Access. The dev tracker's ticket form replaced that form, and
-- asked "Which part of SPEEKSNET?" (the eight broad dev_ticket_areas) instead.
--
-- Nick, 2026-11-29: the tool picker REPLACES the area question on the store
-- form. Store staff know the tool they were in ("Picture Guide"), not which of
-- eight buckets it sits in. The area stays a dev's field, set in triage.
--
-- So `tool` is the tool's name as the submitter saw it: free text (the list is
-- built in the browser from JUMP_PLACES and the Tools panel, filtered by the
-- person's Feature Access, so a new tool appears without a table to keep),
-- capped at 80 characters by idea-submit. Null = "Not sure" or a ticket a dev
-- made. Not a lookup: tool names change with the site, and a renamed tool
-- should not make an old ticket wrong.
--
-- NUMBER: checked 2026-11-29 against every branch on origin — the highest file
-- was 0213_pq_mark_sold, and 0212 is on no branch (the database may hold it).
-- The Supabase connector wasn't authorised in that session, so the DATABASE
-- wasn't checked. Run list_migrations before applying; if 0214 is taken,
-- rename this file to the next free number (CLAUDE.md, trap #4).
--
-- ORDER: apply this BEFORE deploying the idea-submit that writes `tool`.
-- ============================================================================

alter table public.dev_tickets add column if not exists tool text;

comment on column public.dev_tickets.tool is
  'The SPEEKSNET tool a Submit a Ticket submission is about, as the submitter picked it (Feature Access-filtered list built in the browser). Free text, max 80. Null = not sure, or made by a dev.';

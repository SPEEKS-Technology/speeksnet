import "jsr:@supabase/functions-js/edge-runtime.d.ts";
import { createClient } from "jsr:@supabase/supabase-js@2";

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
};

// B2B deal tracker. A business sells us bulk electronics; we collect them,
// itemize and price them, quote the client, and once they accept, the goods
// become our inventory and get listed for resale.
//
// Pipeline (each stage has exactly one owner, so "needs you" is derivable from
// the stage alone):
//   pickup            corp    typed-name sign-off + pickup date
//                     store   ...unless the store raised the deal itself, in
//                             which case it owns its own sign-off — see
//                             "store-origin deals" below
//   pricing_location  corp    route to OVL/LEE/WSP/MPL/BAL/CORP. SKIPPED for a
//                             store-origin deal: the store that took the goods
//                             in is already holding them
//   pricing           store   itemize and price: type, specs, one serial per
//                             unit, a disposition, and whether it needs a
//                             certified data wipe
//   review            corp    priced and waiting on a CEO/MOCD/DM: they either
//                             send it (which approves it) or send it back to
//                             pricing with a note. The approver is emailed the
//                             moment it lands here
//   quote             corp    emailed to the client, waiting on their answer.
//                             Goes out from the quoter's own mailbox as a mailto
//                             draft so replies reach them. Both stages stay
//                             editable, and only a CEO/MOCD/DM may send, accept
//                             or send back
//
//                             These were one stage until 0018, told apart by
//                             quote_send_count. One counter standing in for two
//                             states was read in five places in the UI, made the
//                             Overview contradict its own table, and meant a
//                             send-back had to remember to reset it
//   listing_location  corp    ONLY when pricing happened at CORP
//   listing           store   two scans per unit -- our label says which unit,
//                             the Shopify barcode records what it became; a
//                             line quoted for a certified wipe must be ticked
//                             wiped before its units can go up; bad units get
//                             recycled out instead
//   completed         —       terminal, the deal ran its course
//   declined          —       terminal, the deal died; reachable any time
//                             before listing, since once a quote is accepted
//                             the goods are already ours
//
// STORE-ORIGIN DEALS
// ------------------
// A business can walk into a store as easily as it can call corp. When a store
// manager raises the deal, `create` stamps pricing_store with their own store
// straight away, which does two things: the deal is in that store's scope from
// the moment it exists (every scope test in the app keys off pricing_store /
// listing_store, so a deal with neither is invisible to everyone but corp), and
// sign_pickup can route it directly to `pricing` — there is no routing decision
// left for corp to make, the goods are already in the building.
//
// Corp is not cut out of it: transfer_location moves a store-origin deal to any
// other store or to CORP, including while it is still at `pickup`, and that is
// the ONLY way its store changes. Nothing a store sends can retarget another
// store's board.
//
// intake_kind (0038) is a separate axis and stays separate on purpose. It says
// whether the goods were collected on a run or carried to a counter, which is
// what decides whether `pickup` still has to ask for a date and a hand-off. It
// does NOT decide where the deal holds, and where it holds does not decide it:
// a store can raise a collection it is about to drive out on, and corp can take
// a drop-off at CORP. Deriving either from the other misreports both.
//
// Reads come from the b2b_deal_list / b2b_client_list views, which roll the
// line items up in Postgres. Summing them here meant transferring every item
// on every board draw, which does not survive thousands of them.
//
// Authorization is client-side (PIN trust model, matching the rest of the app);
// what THIS function enforces is legal state transitions and input validity,
// so a stale tab or a hand-rolled request can't corrupt a pipeline.
// Tables: b2b_clients + b2b_deals + b2b_deal_items + b2b_item_listings.

// Shared with the other B2B functions and the cron jobs. Same value as
// b2b-outreach's, which is what lets this function ask it to send a mail.
const SECRET = "sp33ks-sync-k3y-2026-x9mq";

const STORES = ["OVL", "LEE", "WSP", "MPL", "BAL"];
const PRICING_LOCATIONS = [...STORES, "CORP"];
// How the goods arrived. `pickup` is a collection run; `walkin` is a business
// that carried them to a counter. See 0038 -- the pipeline is identical, the
// difference is only which intake questions still have answers worth asking for.
const INTAKE_KINDS = ["pickup", "walkin"];
// Pre-evaluation lifecycle. See 0039 -- an evaluation is the pricing half on its
// own, before there are any goods to sign for.
const PREVAL_STATUSES = ["draft", "sent", "accepted", "converted", "declined"];
// The only statuses whose lines may still be edited. Once a client has accepted
// a figure, changing it and then converting would produce a deal built on
// numbers they never agreed to -- the same reason a deal freezes at acceptance.
const PREVAL_OPEN = ["draft", "sent"];
// Reachable by hand. "converted" is not: b2b_preval_to_deal sets it and only
// ever it, because that half of the row has to agree with a deal that now
// exists.
const PREVAL_SETTABLE = ["draft", "sent", "accepted", "declined"];

// What a piece of approval evidence can be. A plain note is the odd one out and is
// deliberately allowed: a typed account of a phone call is weak evidence, but it
// is evidence, and forcing it to masquerade as an email would be worse.
// One creatable kind as of 2026-09-08. Nick: "You can actually get rid of all of
// the other ways to save proof of acceptance, this is the only way we want for
// him going forward" -- the client's actual email, dragged out of Outlook.
//
// The CHECK constraint on b2b_approval_proofs still permits all four, and
// deliberately so: rows already on the record say `screenshot` or `note`, and an
// evidence log that fails to load its own history is worse than one with mixed
// kinds in it. This list governs what can be CREATED.
const PROOF_KINDS = ["email"];
// Mirrors the b2b-proofs bucket's allowlist. Refused here as well as there so a
// bad upload gets a sentence instead of a storage error.
//
// Narrowed to mail files with the same change. A dropped .msg frequently arrives
// with an empty or octet-stream type depending on whether Outlook is registered
// for the extension, so the client sends file_mime derived from the filename and
// that is what is checked -- see _b2bMailMime in speeks.js.
const PROOF_MIMES: Record<string, string> = {
  "message/rfc822": "eml",
  "application/vnd.ms-outlook": "msg",
};
// The bucket caps at 10MB. This is the decoded ceiling, lower because the base64
// has to survive a JSON request body on the way in.
const PROOF_MAX_BYTES = 6_000_000;
const PROOF_COLS = "id,deal_id,preval_id,kind,label,from_addr,sent_on,body_text," +
  "file_path,mime,bytes,added_by,added_at,removed_at,removed_by,removed_reason";
const ACCEPT_ROLES = ["ceo", "mocd", "tom", "district manager"];

// May this caller send, accept or send back a quote?
//
// Widened on 2026-09-08 to include a lent corp hat. Every B2B approval in the
// company was effectively queueing behind one person, and a pipeline that stops
// when one named individual is unavailable is a worse problem than a delegation
// being used to accept. Nick: "The B2B Approvals are limited to just paul...
// (FOR ALL CORP NOW)".
//
// The guard that matters is untouched: acceptance still requires the client's
// approval on record (b2b_approval_proofs, or a recorded waiver reason). This
// only decides WHO may click, not whether the evidence rule applies.
//
// corp_delegated comes from the browser, like `role` has since this function
// was written -- see the authorization note in the header. Read through one
// helper so the three gates that use it cannot drift apart.
const mayApprove = (body: any) =>
  ACCEPT_ROLES.includes(String(body?.role || "").toLowerCase().trim()) ||
  body?.corp_delegated === true;
// 'For Parts' was renamed to 'Broken' -- same meaning, plainer word. The old
// spelling stays recognised here: existing rows were migrated, but a row saved
// between this deploying and that running would otherwise stop being asked for
// a reason, and it would stop silently. Must match B2B_REASON_CONDITIONS in
// speeks.js -- if these two disagree, the gate passes on one side and fails on
// the other.
// Fair no longer requires a reason -- only Broken (and its legacy 'For Parts'
// spelling). Must match B2B_REASON_CONDITIONS in speeks.js.
const REASON_CONDITIONS = ["Broken", "For Parts"];
const DECLINE_CATEGORIES = ["client_declined", "client_unresponsive", "withdrawn", "not_viable", "other"];
const TERMINAL = ["completed", "declined"];

// How many finished deals ride along with the open ones. The board only ever
// shows the recent tail; the full history is paged for explicitly.
const ARCHIVE_DEFAULT = 40;
const ARCHIVE_MAX = 500;

// Must stay in step with the b2b_stage_rank() SQL function, which three CHECK
// constraints use to decide what a row at a given stage is required to have.
const STAGE_RANK: Record<string, number> = {
  declined: 0, pickup: 1, pricing_location: 2, pricing: 3,
  review: 4, quote: 5, listing_location: 6, listing: 7, completed: 8,
};
// The two stages where line items stay editable alongside pricing: a quote is
// negotiable right up until someone accepts it.
const OPEN_STAGES = ["pricing", "review", "quote"];

// The column list the board needs. Selecting * from a view with rollups drags
// along everything; naming them keeps the payload predictable.
const DEAL_COLS = [
  "id", "client_id", "deal_no", "ref", "stage", "stage_rank", "is_terminal",
  "intake_kind", "pickup_desc", "signed_by", "signed_at", "pickup_date",
  "pricing_store", "listing_store", "delivered_by", "received_by",
  "priced_by", "quote_sent_at", "quote_send_count", "accepted_at", "accepted_by",
  "declined_at", "declined_by", "declined_reason", "declined_category",
  "sendback_note", "sendback_by", "sendback_at",
  "signature_path", "signature_at", "signature_by",
  "signature_skipped_by", "signature_skipped_reason",
  "created_by", "created_at", "updated_at", "stage_changed_at",
  "company", "acronym", "contact", "contact_email", "contact_phone",
  "line_count", "total_units", "listed_units", "recycled_units", "outstanding_units",
  "wiped_units", "total_value", "total_offer", "total_cost", "total_wipe_fee", "net_offer",
  "total_shipping", "wipe_units",
  // Where this deal came from, when it came from an evaluation. Carried on
  // the board so a pricer can see the figures were quoted in advance without
  // a second fetch per row.
  "preval_id", "preval_ref",
  // Whether the client's approval is on record, and if it is not, the reason
  // somebody gave for accepting anyway.
  "approval_waived_by", "approval_waived_reason", "proof_count",
  // A pending deletion request waiting on CORP -- carried on the board so the
  // client paints the pending badge, the red dots and the Delete Requests modal
  // from one board draw. Not a contact field, so it survives into
  // SCOPED_DEAL_COLS and a store sees the flag on its own deals too.
  "delete_requested_at", "delete_requested_by",
  // The quote's custom line and the approver's private note; when the client was
  // paid; and whether anyone has actually started pricing (which tells "actively
  // pricing" from "awaiting pricing" without a second stage). internal_note is
  // NOT a contact field -- it is ours about our own deal -- so a store sees it,
  // which is the point: it is where "Paul needs to know X before he sends this"
  // gets written by whoever priced it.
  "quote_note", "internal_note",
  "pricing_started_at", "pricing_started_by",
  // THE SPLIT (0081). listing_stores is the roll-up of the per-item assignments
  // and listing_parts each store's own counts and completion.
  //
  // Both belong here and the omission was the whole of the first split bug:
  // this list is what the board actually ships, so without them the client saw
  // `listing_stores` as undefined on every row. _b2bListsHere then failed for
  // every store (hiding split deals from the people working them), the store
  // column fell back to `listing_store || pricing_store` -- null, then CORP --
  // and there were no per-store numbers to draw a progress bar from. One
  // missing column, three symptoms, and nothing threw.
  //
  // paid_at / paid_by / paid_amount left with the mark-paid feature on
  // 2026-09-10; the columns still exist on the deal but nothing reads them.
  "listing_stores", "listing_parts",
  // The pickup custody form and the optional scanned list (0150). The manifest
  // is carried so the phone and the desktop draw the same list mid-pickup; the
  // custody columns so every later stage can offer the signed PDF.
  "pickup_manifest", "custody_path", "custody_at", "custody_by",
].join(",");

// Who to ring at the client. Corp business: a store prices and lists the goods,
// it never contacts the client, and every screen that shows these is already
// gated on _b2bIsCorp(). Hiding them in the UI while still shipping them to the
// browser only hides them from the person, not from the page -- so a request
// scoped to one store gets the board without them.
const CONTACT_COLS = ["contact", "contact_email", "contact_phone"];
const SCOPED_DEAL_COLS = DEAL_COLS.split(",")
  .filter((c) => !CONTACT_COLS.includes(c)).join(",");

// The client directory as a store may see it: enough to find the business you
// are raising a deal for and nothing else. b2b_client_list is `c.*` plus
// rollups, so it carries contact details, internal notes and the whole outreach
// cadence -- selecting * for a store would hand over the CRM. Named columns
// rather than a filter, so a column added to b2b_clients later is private by
// default instead of leaking the day it lands.
const CLIENT_PICK_COLS = "id,company,acronym,deal_count,open_count";

// The evaluation list. Same shape of decision DEAL_COLS makes: name the columns
// so the payload is predictable, and drop the client's contact details for a
// store-scoped request -- a store prices an enquiry, it does not ring the client.
const PREVAL_COLS = [
  "id", "client_id", "eval_no", "ref", "status", "is_terminal",
  "eval_date", "valid_until", "title", "summary", "notes", "store",
  "created_by", "evaluated_by", "sent_at", "sent_by",
  "accepted_at", "accepted_by", "declined_at", "declined_by", "declined_reason",
  "converted_at", "converted_by", "converted_deal_id", "deal_ref", "deal_stage",
  "created_at", "updated_at", "status_changed_at",
  "company", "acronym", "contact", "contact_email", "contact_phone",
  "line_count", "total_units", "total_value", "total_offer",
  "total_wipe_fee", "total_shipping", "net_offer",
  "approval_waived_by", "approval_waived_reason", "proof_count",
].join(",");
const SCOPED_PREVAL_COLS = PREVAL_COLS.split(",")
  .filter((c) => !CONTACT_COLS.includes(c)).join(",");

// A pre-evaluation line carries no sku, no serials, no cost and no progress
// counters: we have not seen these units. Everything else is a deal item.
const PREVAL_ITEM_COLS = [
  "id", "preval_id", "line_no", "sort_order", "make", "model", "condition",
  "staff_notes", "client_notes", "quantity", "value", "offer", "shipping_cost",
  "item_type", "cpu", "ram", "storage", "gpu", "battery_health",
  "disposition", "wipe_required", "wipe_fee", "created_at", "listing_info",
].join(",");

const ITEM_COLS = [
  "id", "deal_id", "line_no", "sku", "make", "model", "condition",
  "staff_notes", "client_notes", "quantity", "value", "offer", "cost",
  "disposition", "listed_qty", "recycled_qty", "created_at",
  "item_type", "cpu", "ram", "storage", "gpu", "battery_health", "serials",
  "wipe_required", "wipe_fee", "wiped_qty", "shipping_cost", "sort_order",
  // Written while pricing, read while listing -- see 0047. Deliberately not
  // folded into staff_notes: whoever is listing should not have to pan through
  // pricing chatter to find the one line addressed to them.
  "listing_info", "label_printed_at", "label_printed_by", "label_printed_qty",
  // Which store lists THIS line. The listing location moved from the deal to
  // the item in 0081 so a deal can be split across stores;
  // b2b_deals.listing_store is now the single-store convenience and
  // b2b_deals.listing_stores the trigger-maintained roll-up.
  "listing_store",
  // The line this one was split off (0117), so a split can be undone.
  "split_from",
].join(",");

// `computer` folds the old laptop/desktop split into one type; the legacy two
// stay accepted so a not-yet-migrated row can still save.
const ITEM_TYPES = ["computer", "laptop", "desktop", "other"];
const DISPOSITIONS = ["purchase", "no_residual", "recycle"];
// Which spec fields each type carries. `other` carries none -- a box of cables
// has no CPU, and the CHECK on the table refuses one.
const SPECS_FOR: Record<string, string[]> = {
  computer: ["cpu", "ram", "storage", "gpu", "battery_health"],
  laptop: ["cpu", "ram", "storage", "gpu", "battery_health"],
  desktop: ["cpu", "ram", "storage", "gpu"],
  other: [],
};
// The subset you cannot price without. GPU is optional (integrated graphics are
// the norm) and so is battery health (a dead battery reports nothing).
const SPECS_REQUIRED = ["cpu", "ram", "storage"];

function jsonResponse(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...corsHeaders, "Content-Type": "application/json" },
  });
}

// ------------------------------------------------------------- validation
// Every limit here mirrors a CHECK constraint on the table. The database is
// the backstop; this exists so a user gets "Model is too long" instead of a
// 500 with a constraint name in it.

class Invalid extends Error {}

function str(v: unknown, max: number, label: string, required = false): string | null {
  const s = String(v ?? "").trim();
  if (!s) {
    if (required) throw new Invalid(`${label} is required.`);
    return null;
  }
  if (s.length > max) throw new Invalid(`${label} is too long (max ${max} characters).`);
  return s;
}

// numeric(12,2) — round rather than reject, but refuse anything absurd so a
// slipped keypress can't poison every rollup that reads the column.
function money(v: unknown, label: string): number {
  const n = Number(v);
  if (!Number.isFinite(n)) return 0;
  if (n < 0) throw new Invalid(`${label} can't be negative.`);
  if (n > 9999999) throw new Invalid(`${label} is unrealistically large.`);
  return Math.round(n * 100) / 100;
}

function count(v: unknown, lo: number, hi: number, label: string, dflt: number): number {
  if (v === undefined || v === null || v === "") return dflt;
  const n = Math.trunc(Number(v));
  if (!Number.isFinite(n)) throw new Invalid(`${label} must be a number.`);
  if (n < lo || n > hi) throw new Invalid(`${label} must be between ${lo} and ${hi}.`);
  return n;
}

// Number(null) is 0, not NaN -- an absent query param would otherwise read as
// a deliberate zero and silently cap the archive to nothing.
function intOr(v: unknown, dflt: number): number {
  if (v === undefined || v === null || v === "") return dflt;
  const n = Math.trunc(Number(v));
  return Number.isFinite(n) ? n : dflt;
}

const EMAIL = /^[^@\s]+@[^@\s]+\.[^@\s]+$/;
function email(v: unknown, label: string): string | null {
  const s = str(v, 200, label);
  if (s && !EMAIL.test(s)) throw new Invalid(`${label} doesn't look like an email address.`);
  return s;
}

// A date column will happily take garbage and fail deep in Postgres; catching
// the shape here keeps the error readable.
function isoDate(v: unknown, label: string, required = false): string | null {
  const s = str(v, 10, label, required);
  if (!s) return null;
  if (!/^\d{4}-\d{2}-\d{2}$/.test(s) || Number.isNaN(Date.parse(s + "T00:00:00Z"))) {
    throw new Invalid(`${label} must be a real date.`);
  }
  return s;
}

// Today at the stores, not at the edge. A walk-in signed for at 7pm Central is
// that day's intake; a UTC "today" would file it as tomorrow's for five hours
// every evening, and pickup_date is what the whole deal is dated by.
function todayCentral(): string {
  return new Date().toLocaleDateString("en-CA", { timeZone: "America/Chicago" });
}

function oneOf(v: unknown, allowed: string[], label: string, required = true): string | null {
  const s = String(v ?? "").trim();
  if (!s) {
    if (required) throw new Invalid(`${label} is required.`);
    return null;
  }
  if (!allowed.includes(s)) throw new Invalid(`${label} isn't a valid option.`);
  return s;
}

// A Shopify listing barcode: exactly 8 digits, mirroring the CHECK on
// b2b_item_listings. Strictness is the feature -- it is what stops one of our
// own SKUs (ACM-001-0002), mis-scanned into the same field, being stored as a
// Shopify barcode and quietly marking a unit live that never went live.
function barcode8(v: unknown): string {
  const s = String(v ?? "").trim();
  if (!s) throw new Invalid("A Shopify barcode is required to list a unit.");
  if (!/^\d{8}$/.test(s)) {
    throw new Invalid(`"${s.slice(0, 24)}" isn't a Shopify barcode — it should be exactly 8 digits.`);
  }
  return s;
}

async function itemListings(supabase: any, itemId: string) {
  const { data } = await supabase.from("b2b_item_listings")
    .select("id,item_id,shopify_barcode,listed_by,listed_at,units").eq("item_id", itemId)
    .order("listed_at", { ascending: true }).limit(10000);
  return data || [];
}

const pad = (n: number, w: number) => String(n).padStart(w, "0");
const skuFor = (acronym: string, dealNo: number, lineNo: number) =>
  `${acronym}-${pad(dealNo, 3)}-${pad(lineNo, 4)}`;

// Realtime "ping": after a successful write, tell any signed-in client that this
// tool changed so it can re-run its check (which re-fetches through THIS function
// — no table data ever travels over realtime, so the RLS-locked tables stay
// closed to the anon client). The store is a hint for client-side filtering.
// Wrapped so a broadcast failure can never break the write it follows.
// `about` carries which deal moved and who moved it. Two people pricing one
// pallet both have the sheet open, and without it every write meant either
// refetching on any B2B change anywhere or -- what actually happened -- dropping
// the change entirely. Both fields are hints for the client and nothing more:
// no table data travels over realtime.
async function broadcastChange(
  tool: string,
  store: string | null,
  about?: { deal?: string | null; by?: string | null },
) {
  try {
    const url = Deno.env.get("SUPABASE_URL")!;
    const key = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;
    await fetch(`${url}/realtime/v1/api/broadcast`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        apikey: key,
        Authorization: `Bearer ${key}`,
      },
      body: JSON.stringify({
        messages: [{
          topic: "speeks-notify",
          event: "changed",
          payload: {
            tool,
            store: store ? String(store).toUpperCase() : null,
            deal: about?.deal || null,
            by: about?.by || null,
            ts: Date.now(),
          },
        }],
      }),
    });
  } catch (_) {
    // swallow — the write already succeeded; realtime is best-effort
  }
}

// ?store= as a vetted list: "OVL", "BAL,MPL". Anything not in `allowed` is
// dropped, so what comes back is safe to put into a PostgREST filter.
function storeList(raw: unknown, allowed: string[]): string[] {
  return [...new Set(String(raw ?? "").toUpperCase().split(",").map((s) => s.trim())
    .filter((s) => allowed.includes(s)))];
}

// A store's board row for a SPLIT deal describes the store's part, not the deal.
//
// The deal_id fetch already keeps other stores' LINES here rather than trusting
// the browser to hide them. The board row leaked the same thing a different
// way: the view's totals are deal-wide, and listing_parts carries every store's
// value and cost. So a store was sent the whole deal's money and units, and its
// queue card duly showed "7 of 12 units done" for a job that was five units.
//
// Recomputed from that store's own lines with the same formulas as
// b2b_deal_list, so every existing read site (cards, the quick Complete
// check, the Completed list) sees the store's part with no change of its own.
// listing_stores is left whole: a store still needs to know the deal IS split.
//
// `stores` is the caller's scope -- one store, or a comma list of
// several. A deal whose every store is in scope is left whole: nothing on it
// belongs to anyone else.
async function narrowSplitRows(sb: any, rows: any[], stores: string[]) {
  const split = rows.filter((r) => {
    const on: string[] = r.listing_stores || [];
    return on.length > 1 && on.some((s) => stores.includes(s)) && !on.every((s) => stores.includes(s));
  });
  if (!split.length) return;
  const { data: items } = await sb.from("b2b_deal_items")
    .select("deal_id, quantity, listed_qty, recycled_qty, wiped_qty, value, offer, cost, "
      + "disposition, wipe_required, wipe_fee, shipping_cost")
    .in("deal_id", split.map((r) => r.id)).in("listing_store", stores).limit(20000);
  const byDeal: Record<string, any[]> = {};
  for (const i of items || []) (byDeal[i.deal_id] ||= []).push(i);

  for (const r of split) {
    const mine = byDeal[r.id] || [];
    const sum = (f: (i: any) => number) => mine.reduce((n, i) => n + f(i), 0);
    const q = (i: any) => Number(i.quantity) || 0;
    const offer = sum((i) => (Number(i.offer) || 0) * q(i));
    const wipe = sum((i) => i.wipe_required ? (Number(i.wipe_fee) || 0) * q(i) : 0);
    Object.assign(r, {
      line_count: mine.length,
      total_units: sum(q),
      listed_units: sum((i) => Number(i.listed_qty) || 0),
      recycled_units: sum((i) => Number(i.recycled_qty) || 0),
      wiped_units: sum((i) => Number(i.wiped_qty) || 0),
      outstanding_units: sum((i) => Math.max(0, q(i) - (Number(i.listed_qty) || 0) - (Number(i.recycled_qty) || 0))),
      total_value: sum((i) => i.disposition === "recycle" ? 0 : (Number(i.value) || 0) * q(i)),
      total_offer: offer,
      total_cost: sum((i) => (Number(i.cost) || 0) * q(i)),
      total_wipe_fee: wipe,
      net_offer: Math.max(offer - wipe, 0),
      total_shipping: sum((i) => (Number(i.shipping_cost) || 0) * q(i)),
      wipe_units: sum((i) => i.wipe_required ? q(i) : 0),
      listing_parts: (r.listing_parts || []).filter((p: any) => p && stores.includes(p.store)),
    });
  }
}

// What we charge per device for a certified data wipe. Resolved here rather
// than taken from the request: the browser that flags a line may be a tab left
// open since before the fee changed, and the figure it snapshots onto the item
// is the one the client is quoted.
async function wipeFeeNow(sb: any): Promise<number> {
  try {
    const { data } = await sb.from("b2b_crm_settings").select("wipe_fee").eq("id", 1).maybeSingle();
    const n = Number(data?.wipe_fee);
    return Number.isFinite(n) && n >= 0 ? n : 8;
  } catch (_) {
    return 8;
  }
}

// Tell the approver a quote is waiting on them. The mail itself is built and
// sent by b2b-outreach, which already owns the settings row, the relay and the
// email styling -- duplicating any of that here would give us two versions of
// the same email to keep in step.
//
// Wrapped exactly like broadcastChange: the submit has already committed by the
// time this runs, so nothing it does may throw.
async function notifyQuoteReady(dealId: string) {
  try {
    const url = Deno.env.get("SUPABASE_URL")!;
    await fetch(`${url}/functions/v1/b2b-outreach`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ action: "notify_quote_ready", deal_id: dealId, secret: SECRET }),
    });
  } catch (_) {
    // swallow — the stage change already succeeded; the email is best-effort
  }
}

// Drop a row on notify_queue for the notify function to fan out. Same shape and
// best-effort contract as the recycle_requests / shopify-claims delete hooks --
// a queue failure must never break the write that triggered it.
async function queueNotification(n: {
  category: string; kind: string; title: string; body?: string; link?: string;
  store?: string | null; audienceStores?: string[] | null; audienceRoles?: string[] | null;
  audienceUser?: string | null; excludeUser?: string | null; priority?: "normal" | "high";
  audienceFeature?: string | null;
}) {
  try {
    const sb = createClient(
      Deno.env.get("SUPABASE_URL")!,
      Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!,
    );
    await sb.from("notify_queue").insert({
      category: n.category, kind: n.kind, title: n.title, body: n.body ?? null,
      link: n.link ?? null,
      store: n.store ? String(n.store).toUpperCase() : null,
      audience_stores: n.audienceStores ?? null,
      audience_roles: n.audienceRoles ?? null,
      audience_user: n.audienceUser ? String(n.audienceUser).trim().toLowerCase() : null,
      exclude_user: n.excludeUser ? String(n.excludeUser).trim().toLowerCase() : null,
      priority: n.priority ?? "normal",
      audience_feature: n.audienceFeature ?? null,
    });
  } catch (_) { /* best-effort */ }
}

// A deal has moved and is now somebody else's to act on -- tell them.
//
// WHY THIS EXISTS. Until now the whole module produced exactly one queue row
// (the delete request below) and one email (notifyQuoteReady). Paul, twice:
// "I'm not getting any notifications that something in B2B is waiting on me"
// (2026-08-29, 2026-09-03), and he was right -- there was nothing to get. The
// email covers one transition and depends on a mail relay nobody can see the
// far side of; this puts the same fact in the bell, where it is visible whether
// or not the mail lands.
//
// Category is `requests` -- "Requests Waiting On Me" -- which is where the
// comment in the notify function said to put B2B when the module landed. No new
// category, so no notify_queue CHECK constraint change and no new preference
// column: anyone already subscribed to requests gets these.
//
// AUDIENCE IS THE POINT. A notification that goes to everyone is noise, and
// noise is what gets muted. Each transition names only the people who can
// actually do the next thing: a store gets its own deals, corp gets the routing
// and approval steps. excludeUser keeps it out of the inbox of whoever caused
// it -- they already know.
async function notifyStage(n: {
  deal: any; kind: string; title: string; body: string;
  stores?: string[] | null; roles?: string[] | null; by?: string | null;
  priority?: "normal" | "high";
}) {
  await queueNotification({
    // Its own category since 0148 (Nick's notification rework, 2026-10-16).
    category: "b2b",
    kind: n.kind,
    title: n.title,
    body: n.body,
    link: "operations.html",
    store: n.stores && n.stores.length === 1 ? n.stores[0] : null,
    audienceStores: n.stores && n.stores.length ? n.stores : null,
    audienceRoles: n.roles && n.roles.length ? n.roles : null,
    // Corp-facing steps ride the same delegation flag the delete request uses,
    // so a manager lent the corp hat is told as well.
    audienceFeature: n.roles && n.roles.length ? "cap-b2b-corp" : null,
    excludeUser: n.by || null,
    priority: n.priority ?? "normal",
  });
}

// The client's name as the board shows it, for notification copy.
const dealRef = (deal: any) => `${deal.client?.acronym || "B2B"}-${pad(deal.deal_no, 3)}`;
const dealWho = (deal: any) => deal.client?.company ? ` (${deal.client.company})` : "";

// updated_at and stage_changed_at are maintained by the b2b_touch_row trigger,
// so no write here has to remember them.
async function getDeal(sb: any, id: string) {
  if (!id) throw new Invalid("A deal id is required.");
  const { data, error } = await sb
    .from("b2b_deals")
    .select("*, client:b2b_clients(id, company, acronym, contact, contact_email)")
    .eq("id", id)
    .maybeSingle();
  if (error) throw new Error(error.message);
  return data;
}

const dealStore = (d: any) => d?.listing_store || d?.pricing_store || null;

async function getPreval(sb: any, id: string) {
  if (!id) throw new Invalid("An evaluation id is required.");
  const { data, error } = await sb.from("b2b_prevals")
    .select("*, client:b2b_clients(id, company, acronym, contact, contact_email)")
    .eq("id", id).maybeSingle();
  if (error) throw new Error(error.message);
  return data;
}

// Is the client's approval on record for this thing? Either a live piece of
// evidence, or an attributed reason for going without -- exactly the shape the
// pickup signature already uses, because it is exactly the same question asked
// one stage earlier.
//
// Removed proofs do not count. They are kept as tombstones so the record shows
// something was withdrawn, but a deal whose only evidence was withdrawn is in
// the same position as one that never had any.
async function approvalOnRecord(sb: any, col: "deal_id" | "preval_id", id: string, row: any) {
  if (row?.approval_waived_by) return true;
  const { count } = await sb.from("b2b_approval_proofs")
    .select("id", { count: "exact", head: true })
    .eq(col, id).is("removed_at", null);
  return (count || 0) > 0;
}

const NEEDS_PROOF =
  "The client's approval isn't on record yet — attach the email or a screenshot of it, " +
  "or record why there isn't one. This is what answers them later if they say they never agreed.";

// The field set shared by adding and updating an evaluation line. Mirrors the
// deal-item builder exactly, minus the fields a pre-evaluation cannot have --
// which is why the two tables carry the same CHECK constraints: a line that is
// valid here must still be valid the moment it converts, or an accepted
// evaluation would strand with no way forward.
async function prevalItemFields(sb: any, body: any) {
  const itemType = oneOf(String(body.item_type ?? "other"), ITEM_TYPES, "Item type")!;
  const disposition = oneOf(String(body.disposition ?? "purchase"), DISPOSITIONS, "Disposition")!;
  const wipeRequired = body.wipe_required === true;
  const carries = SPECS_FOR[itemType] || [];
  const specs: Record<string, string | null> = {};
  for (const f of ["cpu", "ram", "storage", "gpu", "battery_health"]) {
    specs[f] = carries.includes(f) ? str(body[f], 60, f.toUpperCase()) : null;
  }
  return {
    make: str(body.make, 120, "Brand"),
    model: str(body.model, 200, "Model"),
    condition: str(body.condition, 40, "Condition"),
    staff_notes: str(body.staff_notes, 1000, "Staff notes"),
    client_notes: str(body.client_notes, 1000, "Client notes"),
    listing_info: str(body.listing_info, 2000, "Listing info"),
    quantity: count(body.quantity, 1, 100000, "Quantity", 1),
    item_type: itemType,
    ...specs,
    disposition,
    value: disposition === "recycle" ? 0 : money(body.value, "Unit value"),
    offer: disposition === "purchase" ? money(body.offer, "Unit offer") : 0,
    // Zero on recycle, matching value and offer: the three money columns on a
    // scrap line now agree that nothing is owed and nothing is spent. Mirrors
    // the CHECK on the table.
    shipping_cost: disposition === "recycle" ? 0 : money(body.shipping_cost, "Shipping cost"),
    wipe_required: wipeRequired,
    // Same snapshot rule as a deal line, and it matters more here: the figure
    // quoted on an evaluation is the one that converts into the deal months
    // later, so re-reading the global fee would reprice something the client
    // has already agreed to.
    wipe_fee: wipeRequired
      ? (Number(body.keep_wipe_fee) > 0 ? money(body.keep_wipe_fee, "Wipe fee") : await wipeFeeNow(sb))
      : 0,
  };
}

// Lines are editable while the evaluation is still a draft or out with the
// client, and frozen the moment it is accepted. One place, so the add, update
// and delete paths cannot disagree about it.
function prevalEditable(preval: any): string | null {
  if (!PREVAL_OPEN.includes(preval.status)) {
    return preval.status === "converted"
      ? "This evaluation has already become a deal — change the lines on the deal instead."
      : "This evaluation is " + preval.status + ", so its lines are locked. Reopen it as a draft to change them.";
  }
  return null;
}

const lineName = (it: any) =>
  [it.make, it.model].filter(Boolean).join(" ") || `Line ${it.line_no}`;
const namesOf = (bad: any[]) => bad.length ? bad.map(lineName).join(", ") : null;

// One entry per unit, comma separated. Deliberately NOT a row per unit: a qty-5
// line stays one row and carries "S1,S2,S3,S4,S5". Shared by the validator, the
// item read and the quote, so the three cannot disagree about what counts.
function serialList(v: unknown): string[] {
  return String(v ?? "").split(",").map((s) => s.trim()).filter(Boolean);
}

// THE ITEMIZED PICKUP (Nick, 2026-10-16): optional, for the more secure
// clients -- what was collected, scanned unit by unit at the client's door.
// "Becomes pricing lines and is put on the document for signing custody."
//
// One row per scan: { serial, desc, qty }. A row may have a serial and no
// description (scan first, say what it is later), a description and no serial
// (a box of cables), or both. Commas are stripped from serials because the
// line's serials column is comma-separated (serialList).
const MANIFEST_MAX = 2000;
function cleanManifest(v: unknown): { serial: string; desc: string; qty: number }[] {
  if (!Array.isArray(v)) throw new Invalid("The pickup list must be a list.");
  if (v.length > MANIFEST_MAX) throw new Invalid(`The pickup list is limited to ${MANIFEST_MAX} rows.`);
  return v.map((r: any) => ({
    serial: (str(r?.serial, 120, "Serial") || "").replace(/,/g, " ").trim(),
    desc: str(r?.desc, 200, "What it is") || "",
    qty: count(r?.qty, 1, 100000, "Quantity", 1),
  })).filter((r) => r.serial || r.desc);
}

// The scanned list as pricing lines: one line per distinct description, its
// serials joined, its quantity the sum. Grouping is what makes this useful --
// forty scans of the same laptop are one line of forty to price, not forty
// lines. A line's serials column caps at 4000 characters (b2b_deal_items_
// text_len), so a very long group spills into a second line of the same name
// rather than failing the sign-off.
const MANIFEST_NOTE = "From the itemized pickup";
function manifestLines(rows: { serial: string; desc: string; qty: number }[]) {
  const groups = new Map<string, { model: string; rows: typeof rows }>();
  for (const r of rows) {
    const k = r.desc.trim().toLowerCase();
    if (!groups.has(k)) groups.set(k, { model: r.desc.trim() || "Unidentified item", rows: [] });
    groups.get(k)!.rows.push(r);
  }
  const out: { model: string; quantity: number; serials: string | null }[] = [];
  for (const g of groups.values()) {
    let qty = 0, serials: string[] = [], len = 0;
    const flush = () => {
      if (qty) out.push({ model: g.model, quantity: qty, serials: serials.length ? serials.join(",") : null });
      qty = 0; serials = []; len = 0;
    };
    for (const r of g.rows) {
      if (r.serial && len + r.serial.length + 1 > 4000) flush();
      qty += r.qty;
      if (r.serial) { serials.push(r.serial); len += r.serial.length + 1; }
    }
    flush();
  }
  return out;
}

// A line downgraded to Fair or Broken must carry a client-facing reason --
// it prints on the quote and is what justifies the low offer.
function unreasonedNames(items: any[]): string | null {
  return namesOf(items.filter((it) =>
    REASON_CONDITIONS.includes(String(it.condition || "")) && !String(it.client_notes || "").trim()));
}

// Every unit needs a serial. "NO SERIAL" is a legitimate entry -- plenty of kit
// has no visible one -- so this counts entries, it does not judge them.
function unserialledNames(items: any[]): string | null {
  return namesOf(items.filter((it) => serialList(it.serials).length !== (Number(it.quantity) || 1)));
}

// You cannot price a machine you have no specs for.
function unspeccedNames(items: any[]): string | null {
  return namesOf(items.filter((it) =>
    SPECS_FOR[it.item_type]?.length &&
    SPECS_REQUIRED.some((f) => !String(it[f] ?? "").trim())));
}

// The one gate both submit_pricing and accept_quote run. Checked twice on
// purpose: the quote stays editable in between, so a field can be cleared after
// it first passed. Reports every problem at once rather than one per round trip.
function itemGaps(items: any[]): string | null {
  const parts: string[] = [];
  const reasons = unreasonedNames(items);
  const serials = unserialledNames(items);
  const specs = unspeccedNames(items);
  if (reasons) parts.push(`marked Fair or Broken and need a reason: ${reasons}`);
  if (specs) parts.push(`missing CPU, RAM or storage: ${specs}`);
  if (serials) parts.push(`need one serial per unit (use "No visible serial" where there isn't one): ${serials}`);
  if (!parts.length) return null;
  return `These lines aren't ready — ${parts.join(" · ")}`;
}

// ---------------------------------------------------------------------------

Deno.serve(async (req: Request) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: corsHeaders });

  const supabase = createClient(
    Deno.env.get("SUPABASE_URL")!,
    Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!,
  );

  if (req.method === "POST") {
    try {
      const body = JSON.parse(await req.text());
      const action = body.action;

      // ===================================================== client directory

      if (action === "create_client" || action === "update_client") {
        const row = {
          company: str(body.company, 160, "Company name", true),
          acronym: String(body.acronym ?? "").trim().toUpperCase(),
          contact: str(body.contact, 120, "Contact"),
          contact_email: email(body.contact_email, "Email"),
          contact_phone: str(body.contact_phone, 40, "Phone"),
          notes: str(body.notes, 2000, "Notes"),
        };
        if (!/^[A-Z0-9]{2,6}$/.test(row.acronym)) {
          throw new Invalid("Acronym must be 2-6 letters or digits (it leads every SKU).");
        }

        if (action === "create_client") {
          const { data, error } = await supabase.from("b2b_clients").insert(row).select("id").single();
          if (error) {
            const dupe = String(error.message).toLowerCase().includes("duplicate");
            return jsonResponse({ success: false, error: dupe ? "That company name or acronym is already taken." : error.message }, dupe ? 409 : 500);
          }
          await broadcastChange("b2b", null);
          return jsonResponse({ success: true, id: data.id });
        }

        const id = str(body.id, 64, "Client id", true)!;
        // The acronym is baked into every SKU already printed on a label, so it
        // can only change while the client has no deal past pricing.
        const { data: locked } = await supabase.from("b2b_deals")
          .select("id").eq("client_id", id)
          .in("stage", ["quote", "listing_location", "listing", "completed"]).limit(1);
        const { data: current } = await supabase.from("b2b_clients").select("acronym").eq("id", id).maybeSingle();
        if (!current) return jsonResponse({ success: false, error: "That client no longer exists." }, 404);
        if (locked?.length && current.acronym !== row.acronym) {
          return jsonResponse({ success: false, error: "This client already has quoted deals — the acronym is locked into their SKUs." }, 409);
        }
        const { error } = await supabase.from("b2b_clients").update(row).eq("id", id);
        if (error) {
          const dupe = String(error.message).toLowerCase().includes("duplicate");
          return jsonResponse({ success: false, error: dupe ? "That company name or acronym is already taken." : error.message }, dupe ? 409 : 500);
        }
        await broadcastChange("b2b", null);
        return jsonResponse({ success: true });
      }

      if (action === "delete_client") {
        const id = str(body.id, 64, "Client id", true)!;
        const { data: deals } = await supabase.from("b2b_deals").select("id").eq("client_id", id).limit(1);
        if (deals?.length) {
          return jsonResponse({ success: false, error: "This client has deals on record — they can't be deleted." }, 409);
        }
        const { error } = await supabase.from("b2b_clients").delete().eq("id", id);
        if (error) return jsonResponse({ success: false, error: error.message }, 500);
        await broadcastChange("b2b", null);
        return jsonResponse({ success: true });
      }

      // ============================================================ new deal

      if (action === "create") {
        const clientId = str(body.client_id, 64, "Client", true)!;
        const { data: client } = await supabase.from("b2b_clients")
          .select("id, acronym").eq("id", clientId).maybeSingle();
        if (!client) return jsonResponse({ success: false, error: "That client no longer exists." }, 404);

        // A store raising its own deal names itself here, and the deal is
        // holding at that store from this moment on. Only a real store: CORP is
        // not a place a walk-in gets left, and corp's own deals go the long way
        // round through pricing_location precisely because where they land is a
        // decision rather than a fact. Absent means the old flow, unchanged.
        //
        // No CHECK stops pricing_store being set this early --
        // b2b_deals_pricing_located only requires one from rank 3 (`pricing`)
        // onward, so filling it at rank 1 satisfies that constraint early rather
        // than conflicting with it.
        const originStore = oneOf(
          String(body.pricing_store ?? "").toUpperCase(), STORES, "Store", false);

        // Settled once, here, and never inferred later: it decides which
        // questions the intake screen asks, and a deal that changed its mind
        // about that halfway through would be asking for answers it had already
        // filled in. Absent means `pickup`, which is what every deal predating
        // 0038 is and what the column defaults to.
        const intakeKind = oneOf(
          String(body.intake_kind ?? "").toLowerCase(), INTAKE_KINDS, "Intake type", false)
          || "pickup";

        // Per-client counter. The unique index is the real guard; on a race we
        // recompute and retry, which is plenty for this volume.
        for (let attempt = 0; attempt < 3; attempt++) {
          const { data: last } = await supabase.from("b2b_deals")
            .select("deal_no").eq("client_id", clientId)
            .order("deal_no", { ascending: false }).limit(1).maybeSingle();
          const dealNo = (last?.deal_no || 0) + 1;
          const { data, error } = await supabase.from("b2b_deals").insert({
            client_id: clientId,
            deal_no: dealNo,
            stage: "pickup",
            pricing_store: originStore,
            intake_kind: intakeKind,
            pickup_desc: str(body.pickup_desc, 2000, "Pickup description"),
            created_by: str(body.created_by, 120, "Created by") || "Unknown",
          }).select("id").single();
          if (!error) {
            // Scoped to the origin store so its board notices the new deal
            // without every other store being pinged about it.
            await broadcastChange("b2b", originStore);
            return jsonResponse({
              success: true, id: data.id, deal_no: dealNo,
              ref: `${client.acronym}-${pad(dealNo, 3)}`,
              pricing_store: originStore, intake_kind: intakeKind,
            });
          }
          if (!String(error.message).toLowerCase().includes("duplicate")) {
            return jsonResponse({ success: false, error: error.message }, 500);
          }
        }
        return jsonResponse({ success: false, error: "Couldn't assign a deal number — try again." }, 409);
      }

      // ==================================================== stage transitions

      // The itemized pickup list, saved as it is built (see cleanManifest). Only
      // while the deal is still a pickup, and only until the custody form is
      // signed -- after that the list is part of a signed document, and changing
      // it means taking the signature again.
      if (action === "save_pickup_manifest") {
        const deal = await getDeal(supabase, String(body.id || ""));
        if (!deal) return jsonResponse({ success: false, error: "Deal not found." }, 404);
        if (deal.stage !== "pickup") return jsonResponse({ success: false, error: "This pickup has already been signed off." }, 409);
        if (deal.custody_path) {
          return jsonResponse({ success: false, error: "The custody form is already signed. Take the signature again to change the list." }, 409);
        }
        const manifest = cleanManifest(body.manifest);
        const { error } = await supabase.from("b2b_deals").update({ pickup_manifest: manifest }).eq("id", deal.id);
        if (error) return jsonResponse({ success: false, error: error.message }, 500);
        await broadcastChange("b2b", null, { deal: deal.id, by: str(body.user, 80, "User") });
        return jsonResponse({ success: true, rows: manifest.length });
      }

      // THE SIGNED CUSTODY FORM (Nick, 2026-10-16). The client reads a document
      // saying we are taking custody of the items, signs it, and the signature
      // is placed into the document, kept as a downloadable PDF. Built in the
      // browser from exactly what the client was shown (capture_signature has
      // already stored the signature image); this stores the PDF, and the facts
      // on it, so the pickup form and the document can never disagree -- and so
      // a pickup signed on a phone at the client's door can be finished at the
      // store without retyping anything.
      if (action === "save_custody") {
        const deal = await getDeal(supabase, String(body.id || ""));
        if (!deal) return jsonResponse({ success: false, error: "Deal not found." }, 404);
        if (deal.stage !== "pickup") return jsonResponse({ success: false, error: "This pickup has already been signed off." }, 409);
        if (!deal.signature_path) {
          return jsonResponse({ success: false, error: "Capture the client's signature before saving the custody form." }, 409);
        }
        const raw = String(body.pdf || "");
        const m = raw.match(/^data:application\/pdf;(?:[a-z]+=[^;]+;)*base64,([A-Za-z0-9+/=]+)$/);
        if (!m) return jsonResponse({ success: false, error: "That doesn't look like a PDF." }, 400);
        let bytes: Uint8Array;
        try {
          bytes = Uint8Array.from(atob(m[1]), (c) => c.charCodeAt(0));
        } catch (_) {
          return jsonResponse({ success: false, error: "The custody PDF was malformed." }, 400);
        }
        // %PDF magic, and the bucket's own 10MB ceiling, checked here so the
        // answer is a sentence rather than a storage error.
        if (bytes.length < 5 || bytes[0] !== 0x25 || bytes[1] !== 0x50 || bytes[2] !== 0x44 || bytes[3] !== 0x46) {
          return jsonResponse({ success: false, error: "That doesn't look like a PDF." }, 400);
        }
        if (bytes.length > 10_000_000) return jsonResponse({ success: false, error: "The custody PDF is too large." }, 400);

        const walkIn = deal.intake_kind === "walkin";
        const fields = {
          signed_by: str(body.signed_by, 120, "The client's name", true),
          pickup_desc: str(body.pickup_desc, 2000, "Pickup description"),
          pickup_date: isoDate(body.pickup_date, "Pickup date", !walkIn) || (walkIn ? todayCentral() : null),
          received_by: str(body.received_by, 120, "Received by"),
        };
        // Timestamped, never overwritten: a re-signed form keeps the earlier one
        // in the bucket, the same as the signature does.
        const path = `${deal.id}/${Date.now()}.pdf`;
        const up = await supabase.storage.from("b2b-custody")
          .upload(path, bytes, { contentType: "application/pdf", upsert: false });
        if (up.error) return jsonResponse({ success: false, error: up.error.message }, 500);
        const at = new Date().toISOString();
        const { error } = await supabase.from("b2b_deals").update({
          ...fields,
          custody_path: path, custody_at: at, custody_by: str(body.user, 120, "User"),
        }).eq("id", deal.id);
        if (error) return jsonResponse({ success: false, error: error.message }, 500);
        await broadcastChange("b2b", null, { deal: deal.id, by: str(body.user, 80, "User") });
        return jsonResponse({ success: true, custody_at: at });
      }

      // "Take it again": the signed form and its signature stop being current,
      // which unlocks the details and the scanned list. Both files stay in their
      // buckets -- nothing signed is ever deleted -- the deal just stops pointing
      // at them. The signature goes too, or sign_pickup would accept the old one
      // for a form that no longer exists.
      if (action === "reset_custody") {
        const deal = await getDeal(supabase, String(body.id || ""));
        if (!deal) return jsonResponse({ success: false, error: "Deal not found." }, 404);
        if (deal.stage !== "pickup") return jsonResponse({ success: false, error: "This pickup has already been signed off." }, 409);
        const { error } = await supabase.from("b2b_deals").update({
          custody_path: null, custody_at: null, custody_by: null,
          signature_path: null, signature_at: null, signature_by: null,
        }).eq("id", deal.id);
        if (error) return jsonResponse({ success: false, error: error.message }, 500);
        await broadcastChange("b2b", null, { deal: deal.id, by: str(body.user, 80, "User") });
        return jsonResponse({ success: true });
      }

      if (action === "sign_pickup") {
        const deal = await getDeal(supabase, String(body.id || ""));
        if (!deal) return jsonResponse({ success: false, error: "Deal not found." }, 404);
        if (deal.stage !== "pickup") return jsonResponse({ success: false, error: "This pickup has already been signed off." }, 409);
        // Either the client signed, or someone said in writing why they didn't.
        // Never silently neither -- that is the whole value of the signature, and
        // it is the one part of this a client-side role check cannot provide.
        // Enforced on the transition rather than as a CHECK on the table, because
        // deals predating 0022 have neither and must not be rewritten.
        if (!deal.signature_path && !deal.signature_skipped_by) {
          return jsonResponse({
            success: false,
            error: "This pickup needs the client's signature — or a recorded reason for going without one.",
          }, 409);
        }
        // A deal that already knows where it is holding has no routing decision
        // left, so it skips pricing_location entirely -- that stage exists to
        // ask "where do these goods go", and for a store-origin deal the answer
        // was settled when the store took them in. Read off the row rather than
        // from a flag in the request: corp may have moved it since it was
        // created, and the row is the only thing that knows where it ended up.
        const holding = deal.pricing_store;
        // A walk-in was carried to a counter, so two of the three intake facts
        // are already known and the screen doesn't ask for them: the date is the
        // day it is signed for, and the person who received it is the person
        // signing. Defaulted here rather than left to the browser so a tab left
        // open overnight still dates the deal correctly -- and still honouring
        // anything actually sent, since the fallback is a default, not an
        // override.
        const walkIn = deal.intake_kind === "walkin";
        // A signed custody form (save_custody) has already put these on the row,
        // and they are what the client signed -- so they win over anything sent,
        // and a pickup signed on a phone finishes at the store with no retyping.
        const custody = !!deal.custody_path;
        const signedBy = custody ? deal.signed_by : str(body.signed_by, 120, "The client's name", true);
        if (!signedBy) throw new Invalid("The client's name is required.");

        // The itemized pickup becomes pricing lines (cleanManifest /
        // manifestLines). Inserted BEFORE the stage moves, so a failure here
        // leaves the pickup unsigned and retryable rather than signed with half
        // its lines; and skipped if this deal already has lines from a previous
        // attempt, so a retry after a failed stage update cannot double them.
        const manifest = Array.isArray(deal.pickup_manifest) ? deal.pickup_manifest : [];
        let manifestAdded = 0;
        if (manifest.length) {
          const { data: already } = await supabase.from("b2b_deal_items")
            .select("id").eq("deal_id", deal.id).eq("staff_notes", MANIFEST_NOTE).limit(1);
          if (!already?.length) {
            const lines = manifestLines(cleanManifest(manifest));
            const { data: last } = await supabase.from("b2b_deal_items")
              .select("line_no").eq("deal_id", deal.id).order("line_no", { ascending: false }).limit(1).maybeSingle();
            const { data: lastSort } = await supabase.from("b2b_deal_items")
              .select("sort_order").eq("deal_id", deal.id).order("sort_order", { ascending: false }).limit(1).maybeSingle();
            let lineNo = Number(last?.line_no) || 0;
            let sortOrder = Number(lastSort?.sort_order) || 0;
            const rows = lines.map((l) => {
              lineNo += 1; sortOrder += 10;
              return {
                deal_id: deal.id, line_no: lineNo, sort_order: sortOrder,
                sku: skuFor(deal.client?.acronym || "B2B", deal.deal_no, lineNo),
                item_type: "other", model: l.model, quantity: l.quantity, serials: l.serials,
                disposition: "purchase", value: 0, offer: 0, staff_notes: MANIFEST_NOTE,
              };
            });
            if (rows.length) {
              const { error: insErr } = await supabase.from("b2b_deal_items").insert(rows);
              if (insErr) return jsonResponse({ success: false, error: `Couldn't add the scanned items as lines: ${insErr.message}` }, 500);
              manifestAdded = rows.length;
            }
          }
        }

        const { error } = await supabase.from("b2b_deals").update({
          stage: holding ? "pricing" : "pricing_location",
          pickup_desc: custody ? deal.pickup_desc : str(body.pickup_desc, 2000, "Pickup description"),
          signed_by: signedBy,
          signed_at: new Date().toISOString(),
          pickup_date: (custody ? deal.pickup_date : isoDate(body.pickup_date, "Pickup date", !walkIn))
            || (walkIn ? todayCentral() : null),
          // Whoever took the goods in. Corp-created pickups capture this at
          // assign_pricing instead; neither a store-origin deal nor a walk-in
          // ever visits that stage, so this is their only chance to record it.
          received_by: walkIn
            ? ((custody ? deal.received_by : str(body.received_by, 120, "Received by")) || str(body.user, 120, "User"))
            : holding
            ? (custody ? deal.received_by : str(body.received_by, 120, "Received by"))
            : deal.received_by,
        }).eq("id", deal.id);
        if (error) return jsonResponse({ success: false, error: error.message }, 500);
        await broadcastChange("b2b", holding);
        // Signed off. A deal already holding at a store drops straight into
        // pricing there; one corp collected still needs a location choosing.
        if (holding) {
          await notifyStage({
            deal, kind: "b2b_pricing", by: str(body.user, 120, "User"),
            stores: [holding],
            title: `Ready to price — ${dealRef(deal)}`,
            body: `${dealRef(deal)}${dealWho(deal)} has been signed off and is holding at ${holding}. It needs pricing before a quote can go out.`,
          });
        } else {
          await notifyStage({
            deal, kind: "b2b_pricing_location", by: str(body.user, 120, "User"),
            roles: ACCEPT_ROLES,
            title: `Needs a pricing location — ${dealRef(deal)}`,
            body: `${dealRef(deal)}${dealWho(deal)} has been collected and signed off. Choose which store prices it.`,
          });
        }
        return jsonResponse({ success: true, next_stage: holding ? "pricing" : "pricing_location", lines_added: manifestAdded });
      }

      // ========================================================== signature
      // Captured on the custody form, on whatever signed-in device the pickup is
      // open on -- the B2B module runs on phones since 2026-10-16, which retired
      // the old phone-only QR route. There is no public route here and no
      // anonymous write path.
      //
      // Stored in a PRIVATE bucket, so nothing hands back a URL: the path goes
      // on the deal and `signature=<id>` below streams the bytes back through
      // this function.
      if (action === "capture_signature") {
        const deal = await getDeal(supabase, String(body.id || ""));
        if (!deal) return jsonResponse({ success: false, error: "Deal not found." }, 404);
        if (deal.stage !== "pickup") {
          return jsonResponse({ success: false, error: "This pickup has already been signed off." }, 409);
        }

        // A data URI from a canvas. Refused rather than coerced if it is not a
        // PNG: the bucket only accepts image/png, and a mismatch there fails
        // late and unhelpfully.
        const raw = String(body.image || "");
        const m = raw.match(/^data:image\/png;base64,([A-Za-z0-9+/=]+)$/);
        if (!m) return jsonResponse({ success: false, error: "That doesn't look like a signature image." }, 400);
        let bytes: Uint8Array;
        try {
          bytes = Uint8Array.from(atob(m[1]), (c) => c.charCodeAt(0));
        } catch (_) {
          return jsonResponse({ success: false, error: "The signature image was malformed." }, 400);
        }
        // The bucket caps at 2MB; catching it here gives a sentence instead of a
        // storage error. A real signature is tens of kilobytes.
        if (!bytes.length || bytes.length > 2_000_000) {
          return jsonResponse({ success: false, error: "The signature image is the wrong size." }, 400);
        }

        // Timestamped rather than fixed at "<deal>.png": re-signing keeps the
        // earlier attempt in the bucket instead of overwriting evidence.
        const path = `${deal.id}/${Date.now()}.png`;
        const up = await supabase.storage.from("b2b-signatures")
          .upload(path, bytes, { contentType: "image/png", upsert: false });
        if (up.error) return jsonResponse({ success: false, error: up.error.message }, 500);

        const { error } = await supabase.from("b2b_deals").update({
          signature_path: path,
          signature_at: new Date().toISOString(),
          signature_by: str(body.user, 120, "User"),
          // Signing clears an earlier skip: the deal is no longer unsigned, and
          // leaving the bypass on the row would misreport it forever.
          signature_skipped_by: null,
          signature_skipped_reason: null,
        }).eq("id", deal.id);
        if (error) return jsonResponse({ success: false, error: error.message }, 500);
        // The deal id is what lets the desktop that is showing the QR notice.
        await broadcastChange("b2b", null, { deal: deal.id, by: str(body.user, 80, "User") });
        return jsonResponse({ success: true, signature_at: new Date().toISOString() });
      }

      // Sign off without a signature. Corp only, and the reason is mandatory --
      // a skip with no reason is indistinguishable from an oversight, which is
      // exactly the thing a signature exists to rule out.
      if (action === "skip_signature") {
        const deal = await getDeal(supabase, String(body.id || ""));
        if (!deal) return jsonResponse({ success: false, error: "Deal not found." }, 404);
        if (deal.stage !== "pickup") {
          return jsonResponse({ success: false, error: "This pickup has already been signed off." }, 409);
        }
        const role = String(body.role || "").toLowerCase().trim();
        if (!ACCEPT_ROLES.includes(role)) {
          return jsonResponse({ success: false, error: "Only a CEO, MOCD or District Manager can sign off without a signature." }, 403);
        }
        const { error } = await supabase.from("b2b_deals").update({
          signature_skipped_by: str(body.user, 120, "User") || "Unknown",
          signature_skipped_reason: str(body.reason, 1000, "A reason for skipping the signature", true),
        }).eq("id", deal.id);
        if (error) return jsonResponse({ success: false, error: error.message }, 500);
        await broadcastChange("b2b", null, { deal: deal.id, by: str(body.user, 80, "User") });
        return jsonResponse({ success: true });
      }

      if (action === "assign_pricing") {
        const deal = await getDeal(supabase, String(body.id || ""));
        if (!deal) return jsonResponse({ success: false, error: "Deal not found." }, 404);
        if (deal.stage !== "pricing_location") return jsonResponse({ success: false, error: "This deal isn't waiting for a pricing location." }, 409);
        const store = oneOf(String(body.pricing_store ?? "").toUpperCase(), PRICING_LOCATIONS, "Pricing location")!;
        const { error } = await supabase.from("b2b_deals").update({
          stage: "pricing",
          pricing_store: store,
          delivered_by: str(body.delivered_by, 120, "Delivered by"),
          received_by: str(body.received_by, 120, "Received by"),
        }).eq("id", deal.id);
        if (error) return jsonResponse({ success: false, error: error.message }, 500);
        await broadcastChange("b2b", store);
        await notifyStage({
          deal, kind: "b2b_pricing", by: str(body.user, 120, "User"),
          stores: [store],
          title: `Ready to price — ${dealRef(deal)}`,
          body: `${dealRef(deal)}${dealWho(deal)} has been routed to ${store} for pricing.`,
        });
        return jsonResponse({ success: true });
      }

      // ============================================================== items
      // Editable through pricing, review AND quote — see OPEN_STAGES. A quote
      // stays open while the client negotiates, right up until someone accepts.

      if (action === "add_item" || action === "update_item" || action === "delete_item") {
        const itemId = String(body.id || "");
        let deal: any;
        if (action === "add_item") {
          deal = await getDeal(supabase, String(body.deal_id || ""));
        } else {
          const { data: it } = await supabase.from("b2b_deal_items").select("deal_id").eq("id", itemId).maybeSingle();
          if (!it) return jsonResponse({ success: false, error: "Line item not found." }, 404);
          deal = await getDeal(supabase, it.deal_id);
        }
        if (!deal) return jsonResponse({ success: false, error: "Deal not found." }, 404);
        if (!OPEN_STAGES.includes(deal.stage)) {
          return jsonResponse({ success: false, error: "Line items can only be changed while pricing or quoting." }, 409);
        }

        if (action === "delete_item") {
          const { error } = await supabase.from("b2b_deal_items").delete().eq("id", itemId);
          if (error) return jsonResponse({ success: false, error: error.message }, 500);
          await broadcastChange("b2b", dealStore(deal), { deal: deal.id, by: str(body.user, 80, "User") });
          return jsonResponse({ success: true });
        }

        const itemType = oneOf(String(body.item_type ?? "other"), ITEM_TYPES, "Item type")!;
        const disposition = oneOf(String(body.disposition ?? "purchase"), DISPOSITIONS, "Disposition")!;
        const wipeRequired = body.wipe_required === true;

        // Specs are nulled for any field this type does not carry, so switching
        // a laptop to "other" can't leave a stale CPU behind. The table CHECKs
        // the same thing; this is what stops it ever getting that far.
        const carries = SPECS_FOR[itemType] || [];
        const specs: Record<string, string | null> = {};
        for (const f of ["cpu", "ram", "storage", "gpu", "battery_health"]) {
          specs[f] = carries.includes(f) ? str(body[f], 60, f.toUpperCase()) : null;
        }

        const fields = {
          make: str(body.make, 120, "Brand"),
          model: str(body.model, 200, "Model"),
          condition: str(body.condition, 40, "Condition"),
          staff_notes: str(body.staff_notes, 1000, "Staff notes"),
          client_notes: str(body.client_notes, 1000, "Client notes"),
          listing_info: str(body.listing_info, 2000, "Listing info"),
          quantity: count(body.quantity, 1, 100000, "Quantity", 1),
          item_type: itemType,
          ...specs,
          serials: str(body.serials, 4000, "Serial numbers"),
          disposition,
          // Only a purchase carries money to the client; recycle has no resale
          // value to us either. Mirrors the two disposition CHECKs exactly.
          value: disposition === "recycle" ? 0 : money(body.value, "Unit value"),
          offer: disposition === "purchase" ? money(body.offer, "Unit offer") : 0,
          // Zero on recycle, matching value and offer: we do not pay to ship
          // scrap, so there is no freight to record. This was unconditional until
          // testers pointed out the live money box on a line nobody pays freight
          // for, which read as a bug every time it was seen. Nothing is lost from
          // the margin -- zero was always the right number here.
          // Mirrors b2b_deal_items_recycle_no_freight.
          shipping_cost: disposition === "recycle" ? 0 : money(body.shipping_cost, "Shipping cost"),
          wipe_required: wipeRequired,
          // Snapshotted per line rather than read live at render time: changing
          // the global fee must not silently reprice a quote already sent. Kept
          // if the line already had one, so an edit to an unrelated field can't
          // move the price a client has been shown.
          wipe_fee: wipeRequired
            ? (Number(body.keep_wipe_fee) > 0 ? money(body.keep_wipe_fee, "Wipe fee") : await wipeFeeNow(supabase))
            : 0,
        };

        if (action === "update_item") {
          const { error } = await supabase.from("b2b_deal_items").update(fields).eq("id", itemId);
          if (error) return jsonResponse({ success: false, error: error.message }, 500);
          await broadcastChange("b2b", dealStore(deal), { deal: deal.id, by: str(body.user, 80, "User") });
          return jsonResponse({ success: true });
        }

        // add_item — the SKU is assigned here so a label can be printed the
        // moment the line exists. Line numbers are never reused, so deleting
        // and re-adding leaves a gap and mints a fresh SKU; nothing is frozen
        // until the quote is accepted.
        const { data: last } = await supabase.from("b2b_deal_items")
          .select("line_no").eq("deal_id", deal.id)
          .order("line_no", { ascending: false }).limit(1).maybeSingle();
        const lineNo = (last?.line_no || 0) + 1;
        // Its own query: after a reorder the highest sort_order is not on the
        // highest line_no. Without this the row takes the column default of 0
        // and sorts BEFORE everything -- it would look appended, then jump to the
        // top of the sheet the next time the deal was opened.
        const { data: lastSort } = await supabase.from("b2b_deal_items")
          .select("sort_order").eq("deal_id", deal.id)
          .order("sort_order", { ascending: false }).limit(1).maybeSingle();
        const sortOrder = (Number(lastSort?.sort_order) || 0) + 10;
        const { data, error } = await supabase.from("b2b_deal_items").insert({
          ...fields,
          deal_id: deal.id,
          line_no: lineNo,
          sort_order: sortOrder,
          sku: skuFor(deal.client?.acronym || "B2B", deal.deal_no, lineNo),
        }).select("id, line_no, sku, sort_order").single();
        if (error) return jsonResponse({ success: false, error: error.message }, 500);
        await broadcastChange("b2b", dealStore(deal), { deal: deal.id, by: str(body.user, 80, "User") });
        return jsonResponse({ success: true, id: data.id, line_no: data.line_no, sku: data.sku, sort_order: data.sort_order });
      }

      // Ethan asked for printing the barcode to be REQUIRED. A hard block was
      // rejected -- a printer that is down must never strand pricing -- so this
      // records the fact and submit_pricing warns about whatever is missing.
      //
      // Recorded on the row rather than in the tab, because pricing a pallet
      // spans refreshes, two people and sometimes two days, and a counter held
      // in one browser would quietly forget everything the other one printed.
      //
      // Idempotent by design: printing a label twice is a normal thing to do
      // (they peel, they tear), and the second print is not an error. The stamp
      // simply moves to the most recent one.
      if (action === "mark_label_printed") {
        // [{ id, qty }] -- how many labels came off the printer for each line,
        // not merely that some did. A quantity-3 line raised to 6 has been
        // printed and is still three tags short, and only a count can say so.
        const rows = Array.isArray(body.lines) ? body.lines : [];
        if (!rows.length) return jsonResponse({ success: false, error: "No lines were named." }, 400);
        if (rows.length > 5000) return jsonResponse({ success: false, error: "That is too many lines at once." }, 400);
        const now = new Date().toISOString();
        const who = str(body.user, 120, "User") || "Unknown";
        let marked = 0;
        for (const r of rows) {
          const id = String(r?.id || "");
          if (!id) continue;
          const add = count(r?.qty, 1, 100000, "Labels", 1);
          // Read-then-add rather than a bare increment: supabase-js has no
          // atomic += , and two people printing the same line at once is not a
          // thing that happens -- they are standing at one printer.
          const { data: cur } = await supabase.from("b2b_deal_items")
            .select("label_printed_qty").eq("id", id).maybeSingle();
          if (!cur) continue;
          const { error } = await supabase.from("b2b_deal_items").update({
            label_printed_qty: (Number(cur.label_printed_qty) || 0) + add,
            label_printed_at: now,
            label_printed_by: who,
          }).eq("id", id);
          if (error) return jsonResponse({ success: false, error: error.message }, 500);
          marked++;
        }
        return jsonResponse({ success: true, marked });
      }

      // Move a deal to another store mid-flight.
      //
      // Two different moves share this action because they are the same act at
      // different points: before the client accepts, the pricing store is who
      // holds the goods; after, the listing store is. Which one is editable is
      // decided by the stage, not by the caller -- a payload asking to change
      // the pricing store of a deal that is already listing is refused rather
      // than obeyed, because the goods are not there any more.
      //
      // Corp only, same roles that approve a quote: this decides which building
      // physical stock sits in.
      if (action === "transfer_location") {
        const deal = await getDeal(supabase, String(body.id || ""));
        if (!deal) return jsonResponse({ success: false, error: "Deal not found." }, 404);
        const role = String(body.role || "").toLowerCase().trim();
        if (!ACCEPT_ROLES.includes(role)) {
          return jsonResponse({ success: false, error: "Only a CEO, MOCD or District Manager can move a deal between stores." }, 403);
        }

        // pricing while it is being priced or quoted; listing once it is there.
        //
        // `pickup` counts as pricing too, but ONLY once the deal has a store to
        // move it off -- that is a store-origin deal, and reassigning it is the
        // one corrective corp has before it is signed off. A corp-created deal
        // at pickup has no pricing_store yet and is not being moved anywhere: it
        // is routed at pricing_location, by assign_pricing, which is a different
        // act with a different record.
        const kind = (OPEN_STAGES.includes(deal.stage)
                      || (deal.stage === "pickup" && deal.pricing_store)) ? "pricing"
          : (deal.stage === "listing_location" || deal.stage === "listing") ? "listing"
          : null;
        if (!kind) {
          return jsonResponse({
            success: false,
            error: "A deal can only be moved while it is being priced, quoted or listed.",
          }, 409);
        }

        // The listing store must be a real store; pricing may also sit at CORP.
        const to = oneOf(String(body.to_store ?? "").toUpperCase(),
          kind === "pricing" ? PRICING_LOCATIONS : STORES,
          "Store")!;
        // A split deal has no single listing store to move it off -- its stores
        // live on the lines. Moving it whole would stamp one store on the deal
        // while the lines stayed split, so it reads as both at once. Moving
        // lines is transfer_items' job.
        if (kind === "listing" && (deal.listing_stores || []).length > 1) {
          return jsonResponse({
            success: false,
            error: "This deal is split across stores. Use Move Lines to move items between them.",
          }, 409);
        }
        const from = kind === "pricing" ? deal.pricing_store : deal.listing_store;
        if (from === to) {
          return jsonResponse({ success: false, error: `This deal is already at ${to}.` }, 409);
        }

        // Once a deal is in listing its lines carry the store (0081), so moving
        // the deal has to move them too -- otherwise the new store is handed a
        // deal whose store-scoped fetch returns none of its lines, and the old
        // one keeps seeing them. Before that (listing_location) nothing is
        // assigned yet and assign_listing stamps them.
        if (kind === "listing" && deal.stage === "listing") {
          const { error: iErr } = await supabase.from("b2b_deal_items")
            .update({ listing_store: to }).eq("deal_id", deal.id);
          if (iErr) return jsonResponse({ success: false, error: iErr.message }, 500);
        }

        const patch: Record<string, unknown> = kind === "pricing"
          ? { pricing_store: to }
          : { listing_store: to };
        // Moving a CORP-priced deal to a store before acceptance also settles
        // where it will be listed, which is the whole reason it was going to
        // stop at listing_location. Leaving that stale would route it to a
        // store it is no longer at.
        if (kind === "pricing" && deal.stage !== "quote" && deal.listing_store) {
          patch.listing_store = to === "CORP" ? null : to;
        }
        const { error } = await supabase.from("b2b_deals").update(patch).eq("id", deal.id);
        if (error) return jsonResponse({ success: false, error: error.message }, 500);

        // Logged after the move, and a logging failure does not undo it: the
        // goods have physically moved either way, and a missing audit line is
        // better than a deal whose record disagrees with the building.
        await supabase.from("b2b_deal_transfers").insert({
          deal_id: deal.id, kind, from_store: from, to_store: to,
          moved_by: str(body.user, 120, "User"),
          note: str(body.note, 1000, "Note"),
        });
        await broadcastChange("b2b", to, { deal: deal.id, by: str(body.user, 80, "User") });
        return jsonResponse({ success: true, kind, from_store: from, to_store: to });
      }

      // Rewrite the display order of a deal's lines.
      //
      // Takes the full id list rather than "move X above Y": the client already
      // knows the order it is showing, and sending it whole means a reorder can
      // never half-apply and leave the sheet in a state nobody chose.
      //
      // Only ids belonging to THIS deal are written -- an id from somewhere else
      // in the payload is ignored rather than trusted, and the count check
      // afterwards catches a stale client that has lines we don't.
      if (action === "reorder_items") {
        const deal = await getDeal(supabase, String(body.deal_id || ""));
        if (!deal) return jsonResponse({ success: false, error: "Deal not found." }, 404);
        if (!OPEN_STAGES.includes(deal.stage)) {
          return jsonResponse({ success: false, error: "Line items can only be reordered while pricing or quoting." }, 409);
        }
        const order = Array.isArray(body.order) ? body.order.map((v: unknown) => String(v || "")) : [];
        if (!order.length) return jsonResponse({ success: false, error: "No order was sent." }, 400);
        if (order.length > 5000) return jsonResponse({ success: false, error: "That is too many lines to reorder." }, 400);

        const { data: mine } = await supabase.from("b2b_deal_items")
          .select("id").eq("deal_id", deal.id).limit(5000);
        const ours = new Set((mine || []).map((r: any) => r.id));
        const seen = new Set<string>();
        const clean = order.filter((id) => ours.has(id) && !seen.has(id) && seen.add(id));
        if (clean.length !== ours.size) {
          return jsonResponse({
            success: false,
            error: "That list is out of date — reopen the deal and try again.",
          }, 409);
        }
        for (let i = 0; i < clean.length; i++) {
          const { error } = await supabase.from("b2b_deal_items")
            .update({ sort_order: (i + 1) * 10 }).eq("id", clean[i]).eq("deal_id", deal.id);
          if (error) return jsonResponse({ success: false, error: error.message }, 500);
        }
        await broadcastChange("b2b", dealStore(deal), { deal: deal.id, by: str(body.user, 80, "User") });
        return jsonResponse({ success: true, ordered: clean.length });
      }

      // ============================================================== quoting

      if (action === "submit_pricing") {
        const deal = await getDeal(supabase, String(body.id || ""));
        if (!deal) return jsonResponse({ success: false, error: "Deal not found." }, 404);
        if (deal.stage !== "pricing") return jsonResponse({ success: false, error: "This deal isn't in pricing." }, 409);
        const { data: items } = await supabase.from("b2b_deal_items")
          .select("id, line_no, sku, make, model, condition, client_notes, quantity, serials, item_type, cpu, ram, storage")
          .eq("deal_id", deal.id).order("line_no", { ascending: true });
        if (!items?.length) return jsonResponse({ success: false, error: "Add at least one line item before submitting." }, 400);

        const bad = itemGaps(items);
        if (bad) return jsonResponse({ success: false, error: bad }, 400);

        // Backfill for any line created before SKUs were assigned on insert.
        const missing = items.filter((it: any) => !it.sku);
        for (const it of missing) {
          const { error } = await supabase.from("b2b_deal_items")
            .update({ sku: skuFor(deal.client?.acronym || "B2B", deal.deal_no, it.line_no) }).eq("id", it.id);
          if (error) return jsonResponse({ success: false, error: error.message }, 500);
        }

        const { error } = await supabase.from("b2b_deals").update({
          // `review`, not `quote`: pricing being finished means it is waiting on
          // an approver, and nothing has gone to the client yet. Sending is what
          // makes it a quote.
          stage: "review",
          priced_by: str(body.priced_by, 120, "Priced by"),
          // Clearing it here means a deal sent back for changes and re-submitted
          // doesn't keep showing the old note as if it were still outstanding.
          sendback_note: null, sendback_by: null, sendback_at: null,
        }).eq("id", deal.id);
        if (error) return jsonResponse({ success: false, error: error.message }, 500);
        await broadcastChange("b2b", dealStore(deal));
        // This is the moment the quote becomes someone else's problem, so it is
        // where the approver gets told. Both channels, deliberately:
        //
        //  - the email, which is what Paul asked for originally and which goes
        //    through a relay this function cannot see the far side of;
        //  - a bell entry, which does not depend on mail being deliverable.
        //
        // Paul reported getting neither on 2026-08-29 and again on 2026-09-03.
        // The email path was configured correctly the whole time, so whatever
        // failed was downstream and invisible; the queue row is the half that
        // can be checked afterwards by looking at the row.
        //
        // High priority: this is the only stage where the whole deal stops until
        // one specific person acts, and it is the one they chased twice.
        await notifyQuoteReady(deal.id);
        await notifyStage({
          deal, kind: "b2b_quote_ready", by: str(body.priced_by, 120, "Priced by"),
          roles: ACCEPT_ROLES, priority: "high",
          title: `Quote ready to approve — ${dealRef(deal)}`,
          body: `${str(body.priced_by, 120, "Priced by") || "Someone"} has finished pricing ${dealRef(deal)}${dealWho(deal)}. It needs approving and sending to the client.`,
        });
        return jsonResponse({ success: true });
      }

      // The quote goes out from the quoter's own mailbox via a mailto draft, so
      // the client's reply reaches the person who priced it. This records that
      // it went out, for the stage clock and the Overview.
      //
      // Sending from `review` IS the approval -- there is no separate approve
      // button, because approving a quote and not sending it would leave the
      // deal in exactly the state it was already in. So the same role gate as
      // accepting applies on that edge. Re-sending an already-sent quote is not
      // an approval and stays open to whoever has the deal in front of them.
      if (action === "send_quote") {
        const deal = await getDeal(supabase, String(body.id || ""));
        if (!deal) return jsonResponse({ success: false, error: "Deal not found." }, 404);
        if (deal.stage !== "review" && deal.stage !== "quote") {
          return jsonResponse({ success: false, error: "Only a deal awaiting approval or already quoted can be sent." }, 409);
        }
        if (deal.stage === "review") {
          if (!mayApprove(body)) {
            return jsonResponse({ success: false, error: "Only corp can send a quote to the client." }, 403);
          }
        }
        const { error } = await supabase.from("b2b_deals").update({
          stage: "quote",
          quote_sent_at: new Date().toISOString(),
          quote_send_count: Math.min(1000, (deal.quote_send_count || 0) + 1),
        }).eq("id", deal.id);
        if (error) return jsonResponse({ success: false, error: error.message }, 500);
        await broadcastChange("b2b", dealStore(deal));
        return jsonResponse({ success: true, to: str(body.to, 200, "Recipient") });
      }

      // The hinge: offers freeze into cost, SKUs freeze, and the deal routes on.
      if (action === "accept_quote") {
        const deal = await getDeal(supabase, String(body.id || ""));
        if (!deal) return jsonResponse({ success: false, error: "Deal not found." }, 404);
        // `quote` specifically, not `review`: a client cannot accept a quote
        // they were never sent. The UI has always hidden Accept on an unsent
        // quote; now the server agrees with it rather than trusting it.
        if (deal.stage !== "quote") {
          return jsonResponse({ success: false, error: "This quote hasn't been sent to the client yet." }, 409);
        }
        if (!mayApprove(body)) {
          return jsonResponse({ success: false, error: "Only corp can accept a quote." }, 403);
        }
        // Either the client's approval is on file, or somebody has said in
        // writing why it is not. Never silently neither -- this is the moment
        // the money is committed, and it is the moment a dispute will point at.
        //
        // Enforced on the transition rather than as a CHECK on the table, the
        // same way the pickup signature is: deals accepted before this shipped
        // have neither, and must not be rewritten or retroactively invalidated.
        if (!await approvalOnRecord(supabase, "deal_id", deal.id, deal)) {
          return jsonResponse({ success: false, error: NEEDS_PROOF }, 409);
        }

        const { data: items } = await supabase.from("b2b_deal_items")
          .select("id, line_no, sku, offer, make, model, condition, client_notes, quantity, serials, item_type, cpu, ram, storage")
          .eq("deal_id", deal.id).order("line_no", { ascending: true });
        if (!items?.length) return jsonResponse({ success: false, error: "This quote has no line items." }, 400);

        // Same gate as submit_pricing: the quote stays editable right up to
        // here, so a field could have been cleared after it was first checked.
        const bad = itemGaps(items);
        if (bad) return jsonResponse({ success: false, error: bad }, 400);

        const acronym = deal.client?.acronym || "B2B";
        for (const it of items) {
          const patch: Record<string, unknown> = { cost: it.offer };
          if (!it.sku) patch.sku = skuFor(acronym, deal.deal_no, it.line_no);
          const { error } = await supabase.from("b2b_deal_items").update(patch).eq("id", it.id);
          if (error) return jsonResponse({ success: false, error: error.message }, 500);
        }

        // CORP priced it, so someone still has to say which store lists it.
        const toCorp = deal.pricing_store === "CORP";
        // A store-priced deal goes straight to listing at that store, so its
        // lines have to carry that store too -- since 0081 the ITEM is what the
        // store-scoped fetch, per-store completion and the progress bars read.
        // Setting only the deal column is how WSP's deal (2026-09-18) reached
        // listing with three unassigned lines that nobody could complete.
        if (!toCorp) {
          const { error: iErr } = await supabase.from("b2b_deal_items")
            .update({ listing_store: deal.pricing_store }).eq("deal_id", deal.id);
          if (iErr) return jsonResponse({ success: false, error: iErr.message }, 500);
        }
        const { error } = await supabase.from("b2b_deals").update({
          stage: toCorp ? "listing_location" : "listing",
          listing_store: toCorp ? null : deal.pricing_store,
          accepted_at: new Date().toISOString(),
          accepted_by: str(body.accepted_by, 120, "Accepted by"),
        }).eq("id", deal.id);
        if (error) return jsonResponse({ success: false, error: error.message }, 500);
        await broadcastChange("b2b", toCorp ? null : deal.pricing_store);
        // The client said yes, so there are goods to get listed. A CORP-priced
        // deal has no store yet, so corp is told to choose one -- which is the
        // step that stranded Ascentist with nobody owning it.
        if (toCorp) {
          await notifyStage({
            deal, kind: "b2b_listing_location", by: str(body.accepted_by, 120, "Accepted by"),
            roles: ACCEPT_ROLES,
            title: `Needs a listing store — ${dealRef(deal)}`,
            body: `${dealRef(deal)}${dealWho(deal)} has been accepted. CORP priced it, so choose which store lists the items.`,
          });
        } else {
          await notifyStage({
            deal, kind: "b2b_listing", by: str(body.accepted_by, 120, "Accepted by"),
            stores: [deal.pricing_store],
            title: `Accepted — ready to list at ${deal.pricing_store}`,
            body: `${dealRef(deal)}${dealWho(deal)} has been accepted and is ready to list.`,
          });
        }
        return jsonResponse({ success: true, next_stage: toCorp ? "listing_location" : "listing" });
      }

      // assign_listing { id, listing_store }                    all of it, one store
      // assign_listing { id, assignments: [{item_id, store}] }  split it up
      //
      // Nick, 2026-09-10: "1 you select if you want to split up the deal, and 2
      // you select which items you want to go where."
      //
      // BOTH SHAPES WRITE THE SAME THING. Even the single-store case stamps
      // every item, because 0081 made the assignment live on the item and a
      // uniform model is worth more than a clever one -- per-store totals,
      // per-store progress and the store-scoped item fetch then work identically
      // whether a deal went to one store or five, with no "if split" branch in
      // any read path.
      //
      // b2b_deals.listing_store keeps its old meaning: the single store, or NULL
      // when there is more than one. Everything that reads it for an unsplit
      // deal carries on working untouched.
      if (action === "assign_listing") {
        const deal = await getDeal(supabase, String(body.id || ""));
        if (!deal) return jsonResponse({ success: false, error: "Deal not found." }, 404);
        if (deal.stage !== "listing_location") {
          return jsonResponse({ success: false, error: "This deal isn't waiting for a listing location." }, 409);
        }
        // Corp only, explicitly: "The transferring and the assigning pricing
        // locations should be just available by corp."
        if (!mayApprove(body)) {
          return jsonResponse({ success: false, error: "Only corp can assign listing locations." }, 403);
        }

        const raw = Array.isArray(body.assignments) ? body.assignments : null;
        const single = raw ? null : oneOf(String(body.listing_store ?? "").toUpperCase(), STORES, "Listing store")!;

        const { data: items } = await supabase.from("b2b_deal_items")
          .select("id").eq("deal_id", deal.id).limit(5000);
        const ids = new Set((items || []).map((i: any) => String(i.id)));
        if (!ids.size) return jsonResponse({ success: false, error: "This deal has no lines to assign." }, 409);

        // itemId -> store, validated before a single write. A half-assigned deal
        // is worse than a rejected one: some lines would be visible to a store
        // and the rest to nobody, and the stage would already have moved.
        const plan = new Map<string, string>();
        if (single) {
          for (const id of ids) plan.set(id, single);
        } else {
          for (const a of raw!) {
            const itemId = String(a?.item_id || "");
            if (!ids.has(itemId)) {
              return jsonResponse({ success: false, error: "One of those lines isn't on this deal." }, 400);
            }
            plan.set(itemId, oneOf(String(a?.store ?? "").toUpperCase(), STORES, "Listing store")!);
          }
          const missing = [...ids].filter((id) => !plan.has(id));
          if (missing.length) {
            return jsonResponse({
              success: false,
              error: `${missing.length} line${missing.length === 1 ? "" : "s"} ${
                missing.length === 1 ? "has" : "have"} no store yet. Every line has to go somewhere.`,
            }, 400);
          }
        }

        // Grouped so this is one UPDATE per store rather than one per line: a
        // 60-line pallet split two ways is two statements, not sixty.
        const byStore = new Map<string, string[]>();
        for (const [itemId, st] of plan) {
          if (!byStore.has(st)) byStore.set(st, []);
          byStore.get(st)!.push(itemId);
        }
        for (const [st, itemIds] of byStore) {
          const { error } = await supabase.from("b2b_deal_items")
            .update({ listing_store: st }).in("id", itemIds);
          if (error) return jsonResponse({ success: false, error: error.message }, 500);
        }

        const stores = [...byStore.keys()].sort();
        // The trigger has already filled listing_stores from the items above, so
        // this update only has to set the stage and the single-store column --
        // and clearing it is what makes the deal read as split.
        const { error } = await supabase.from("b2b_deals").update({
          stage: "listing",
          listing_store: stores.length === 1 ? stores[0] : null,
        }).eq("id", deal.id);
        if (error) return jsonResponse({ success: false, error: error.message }, 500);

        for (const st of stores) await broadcastChange("b2b", st);
        // One notification per store, each naming only that store's share --
        // a store being told about the other store's units is the same leak the
        // scoped item fetch exists to prevent.
        for (const st of stores) {
          const n = byStore.get(st)!.length;
          await notifyStage({
            deal, kind: "b2b_listing", by: str(body.user, 120, "User"),
            stores: [st],
            title: `Ready to list at ${st} — ${dealRef(deal)}`,
            body: stores.length === 1
              ? `${dealRef(deal)}${dealWho(deal)} has been accepted and routed to ${st} for listing.`
              : `${dealRef(deal)}${dealWho(deal)} has been accepted and split across ${
                  stores.length} stores. ${n} line${n === 1 ? "" : "s"} ${
                  n === 1 ? "is" : "are"} yours to list at ${st}.`,
          });
        }
        return jsonResponse({ success: true, stores, split: stores.length > 1 });
      }

      // transfer_items { id, item_ids: [...], to_store, note? }
      //
      // "I will also need the ability to make changes and transfer items between
      // listing locations in the listing stage (mostly in the event an item was
      // assigned wrong)."
      //
      // Corp only, same as assigning. Logged into b2b_deal_transfers with
      // kind 'item' rather than a new table: 0021 exists to answer "why is this
      // pallet at MPL when the paperwork says LEE", and one line moving is that
      // same question at finer grain.
      if (action === "transfer_items") {
        const deal = await getDeal(supabase, String(body.id || ""));
        if (!deal) return jsonResponse({ success: false, error: "Deal not found." }, 404);
        if (!mayApprove(body)) {
          return jsonResponse({ success: false, error: "Only corp can move items between stores." }, 403);
        }
        if (deal.stage !== "listing") {
          return jsonResponse({
            success: false,
            error: "Items can only be moved while the deal is being listed.",
          }, 409);
        }
        const to = oneOf(String(body.to_store ?? "").toUpperCase(), STORES, "Store")!;
        const wanted = (Array.isArray(body.item_ids) ? body.item_ids : []).map((x: any) => String(x || ""));
        if (!wanted.length) return jsonResponse({ success: false, error: "No lines picked to move." }, 400);

        const { data: items } = await supabase.from("b2b_deal_items")
          .select("id, line_no, sku, listing_store, listed_qty").eq("deal_id", deal.id).in("id", wanted);
        if (!items || items.length !== wanted.length) {
          return jsonResponse({ success: false, error: "One of those lines isn't on this deal." }, 400);
        }

        const moving = items.filter((i: any) => i.listing_store !== to);
        if (!moving.length) {
          return jsonResponse({ success: false, error: `Those lines are already at ${to}.` }, 409);
        }
        // Units already live on Shopify are the one thing a move cannot quietly
        // carry: the listing belongs to the store that made it, and moving the
        // line would put another store's listings under their name. Refused with
        // the line named rather than half-moved.
        const listed = moving.filter((i: any) => (Number(i.listed_qty) || 0) > 0);
        if (listed.length) {
          const names = listed.map((i: any) => i.sku || `line ${i.line_no}`).join(", ");
          return jsonResponse({
            success: false,
            error: `${names} already ${listed.length === 1 ? "has" : "have"} units listed on Shopify, `
              + "so they can't be moved whole. Split off the units still to list and move those.",
          }, 409);
        }

        const from = [...new Set(moving.map((i: any) => i.listing_store).filter(Boolean))];
        const { error } = await supabase.from("b2b_deal_items")
          .update({ listing_store: to }).in("id", moving.map((i: any) => i.id));
        if (error) return jsonResponse({ success: false, error: error.message }, 500);

        await supabase.from("b2b_deal_transfers").insert(moving.map((i: any) => ({
          deal_id: deal.id, kind: "item", item_id: i.id,
          from_store: i.listing_store, to_store: to,
          moved_by: str(body.user, 120, "User"),
          note: str(body.note, 1000, "Note"),
        })));

        // The trigger has refreshed listing_stores, so re-read it and keep
        // b2b_deals.listing_store honest: a deal that has collapsed back onto
        // one store must stop reading as split, and one that has just spread
        // must start.
        const { data: fresh } = await supabase.from("b2b_deals")
          .select("listing_stores").eq("id", deal.id).maybeSingle();
        const nowStores: string[] = fresh?.listing_stores || [];
        await supabase.from("b2b_deals").update({
          listing_store: nowStores.length === 1 ? nowStores[0] : null,
        }).eq("id", deal.id);

        // A store that had finished, and has just been handed more work, is no
        // longer finished. Dropping its part row is what reopens it. The deal
        // itself cannot have completed on the back of that row: moves are only
        // allowed in listing, checked above.
        await supabase.from("b2b_deal_listing_parts")
          .delete().eq("deal_id", deal.id).eq("store", to);

        for (const st of [...new Set([...from, to])]) await broadcastChange("b2b", st as string);
        const n = moving.length;
        await notifyStage({
          deal, kind: "b2b_listing", by: str(body.user, 120, "User"),
          stores: [to],
          title: `${n} line${n === 1 ? "" : "s"} moved to ${to} — ${dealRef(deal)}`,
          body: `${dealRef(deal)}${dealWho(deal)}: ${n} line${n === 1 ? "" : "s"} ${
            n === 1 ? "is" : "are"} now yours to list at ${to}.`,
        });
        return jsonResponse({ success: true, moved: n, stores: nowStores });
      }

      // split_item { id, qty, serials? }
      //
      // One line, two stores: ten laptops, six to LEE and four to OVL. The
      // assignment lives on the LINE (0081), so rather than teach every read
      // path about part-quantities, the line is divided into two ordinary lines
      // and each is then assigned or moved like any other. Every per-store
      // count, the scoped fetch and completion keep working untouched.
      //
      // The new line takes the next line number and its own SKU -- sku is
      // unique across the table and list_unit resolves a scan by it -- so any
      // label already on a moved unit is wrong and has to be reprinted; the
      // client says so. Only units nobody has accounted for can go: a listed
      // unit belongs to its store's Shopify listing, and a recycled one is
      // written off where it was.
      //
      // Corp only, in the two stages where lines are assigned or moved.
      if (action === "split_item") {
        const { data: it } = await supabase.from("b2b_deal_items")
          .select("*").eq("id", String(body.id || "")).maybeSingle();
        if (!it) return jsonResponse({ success: false, error: "Line item not found." }, 404);
        const deal = await getDeal(supabase, it.deal_id);
        if (!deal) return jsonResponse({ success: false, error: "Deal not found." }, 404);
        if (!mayApprove(body)) {
          return jsonResponse({ success: false, error: "Only corp can split a line between stores." }, 403);
        }
        if (!["listing_location", "listing"].includes(deal.stage)) {
          return jsonResponse({
            success: false,
            error: "A line can only be split while it is being assigned or listed.",
          }, 409);
        }

        const q = Number(it.quantity) || 0;
        const free = q - (Number(it.listed_qty) || 0) - (Number(it.recycled_qty) || 0);
        const qty = count(body.qty, 1, 100000, "Units", 1);
        if (qty >= q) return jsonResponse({ success: false, error: "Split off fewer units than the line has." }, 400);
        if (qty > free) {
          return jsonResponse({
            success: false,
            error: `Only ${free} unit${free === 1 ? " is" : "s are"} not yet listed or recycled, so that is the most that can be split off.`,
          }, 409);
        }

        // Serials follow the units. A line with a serial for every unit has to
        // say which ones are going -- guessing would put the paperwork for one
        // device on another store's shelf. A partly-serialled line may name
        // some or none.
        //
        // The serials are a LIST, not a set: "NO SERIAL" is a legitimate entry
        // and five monitors carry it five times. So each picked serial takes
        // one matching entry off the line, and "picked twice" means picked more
        // times than the line has it. This was a Set until 2026-10-05, which
        // refused any split of two or more NO SERIAL units, and filtered the
        // remainder by value -- so splitting ONE off stripped every NO SERIAL
        // from the line left behind, and Merge Back could not put them back.
        const have = serialList(it.serials);
        const going = (Array.isArray(body.serials) ? body.serials : []).map((s: any) => String(s || "").trim()).filter(Boolean);
        const staying = [...have];
        for (const s of going) {
          const at = staying.indexOf(s);
          if (at < 0) {
            return jsonResponse({
              success: false,
              error: have.includes(s)
                ? `"${s}" was picked more times than this line has it.`
                : "One of those serials isn't on this line.",
            }, 400);
          }
          staying.splice(at, 1);
        }
        if (have.length >= q && going.length !== qty) {
          return jsonResponse({
            success: false,
            error: `Every unit on this line has a serial, so pick the ${qty} going with the split.`,
          }, 400);
        }
        if (going.length > qty) {
          return jsonResponse({ success: false, error: "More serials picked than units being split off." }, 400);
        }

        // Certified wipes stay with the units most likely to have been done:
        // the split takes unwiped units first, and only carries wipe
        // certification when there are not enough unwiped units left to take.
        const wiped = Number(it.wiped_qty) || 0;
        const wipedFree = Math.max(0, Math.min(free, wiped - (Number(it.listed_qty) || 0)));
        const movedWiped = Math.max(0, qty - (free - wipedFree));

        // Never reuse a number. The highest line still on the deal is not
        // enough: Merge Back deletes the split line, so splitting again after
        // merging the top line away handed out its number -- and its SKU --
        // a second time, and a label still on a unit from the first split
        // scanned to the wrong line. b2b_deals.last_line_no (0140) remembers
        // the highest one this has ever handed out. If the column is missing
        // (function deployed ahead of the migration) the read errors, hw is
        // null and this falls back to the old max+1.
        const { data: last } = await supabase.from("b2b_deal_items")
          .select("line_no").eq("deal_id", it.deal_id).order("line_no", { ascending: false }).limit(1).maybeSingle();
        const { data: hw } = await supabase.from("b2b_deals")
          .select("last_line_no").eq("id", it.deal_id).maybeSingle();
        const lineNo = Math.max(Number(last?.line_no) || 0, Number(hw?.last_line_no) || 0) + 1;

        const copy: Record<string, unknown> = { ...it };
        for (const k of ["id", "created_at", "updated_at"]) delete copy[k];
        Object.assign(copy, {
          split_from: it.id,
          line_no: lineNo,
          sku: skuFor(deal.client?.acronym || "B2B", deal.deal_no, lineNo),
          quantity: qty,
          listed_qty: 0, recycled_qty: 0,
          wiped_qty: movedWiped,
          serials: going.join(", "),
          label_printed_qty: 0, label_printed_at: null, label_printed_by: null,
        });
        const { data: made, error: iErr } = await supabase.from("b2b_deal_items")
          .insert(copy).select("id, sku, line_no").single();
        if (iErr) return jsonResponse({ success: false, error: iErr.message }, 500);

        const left = q - qty;
        const { error: uErr } = await supabase.from("b2b_deal_items").update({
          quantity: left,
          wiped_qty: Math.min(wiped - movedWiped, left),
          serials: staying.join(", "),
          // Which units carry a printed label is not recorded, so the most the
          // original can claim is what it still has.
          label_printed_qty: Math.min(Number(it.label_printed_qty) || 0, left),
        }).eq("id", it.id);
        if (uErr) {
          // Undo the insert rather than leave the deal carrying the units twice.
          await supabase.from("b2b_deal_items").delete().eq("id", made.id);
          return jsonResponse({ success: false, error: uErr.message }, 500);
        }
        // Not fatal if it fails: the split itself is done and correct, and the
        // worst case is the old behaviour on the next split after a merge.
        await supabase.from("b2b_deals").update({ last_line_no: lineNo }).eq("id", it.deal_id);

        for (const st of (deal.listing_stores?.length ? deal.listing_stores : [dealStore(deal)])) {
          if (st) await broadcastChange("b2b", st, { deal: deal.id, by: str(body.user, 80, "User") });
        }
        return jsonResponse({
          success: true,
          id: made.id, sku: made.sku, line_no: made.line_no,
          qty, left, from_sku: it.sku,
          relabel: (Number(it.label_printed_qty) || 0) > 0,
        });
      }

      // merge_item { id }   -- undo a split: fold a split line back into the
      //                        line it came from (split_from, 0117).
      //
      // Only a line split off another can be merged, and only into that line:
      // two lines with the same make and model are not necessarily one line cut
      // in half, and the client may have quoted them separately.
      //
      // The units go back to the parent's store. A unit already listed under
      // the split line's SKU blocks it -- that Shopify listing points at a line
      // that would stop existing -- but recycled units and wipe certifications
      // simply come along. Labels printed with the split line's SKU are wrong
      // afterwards; the client says so.
      if (action === "merge_item") {
        const { data: child } = await supabase.from("b2b_deal_items")
          .select("*").eq("id", String(body.id || "")).maybeSingle();
        if (!child) return jsonResponse({ success: false, error: "Line item not found." }, 404);
        if (!child.split_from) {
          return jsonResponse({ success: false, error: "This line wasn't split off another, so there is nothing to merge it back into." }, 409);
        }
        const deal = await getDeal(supabase, child.deal_id);
        if (!deal) return jsonResponse({ success: false, error: "Deal not found." }, 404);
        if (!mayApprove(body)) {
          return jsonResponse({ success: false, error: "Only corp can merge lines." }, 403);
        }
        if (!["listing_location", "listing"].includes(deal.stage)) {
          return jsonResponse({
            success: false,
            error: "Lines can only be merged while they are being assigned or listed.",
          }, 409);
        }
        const { data: parent } = await supabase.from("b2b_deal_items")
          .select("*").eq("id", child.split_from).maybeSingle();
        if (!parent || parent.deal_id !== child.deal_id) {
          return jsonResponse({ success: false, error: "The line this was split from is gone, so it can't be merged back." }, 409);
        }
        if ((Number(child.listed_qty) || 0) > 0) {
          return jsonResponse({
            success: false,
            error: `${child.sku} already has units listed on Shopify under its own SKU, so it can't be merged back. Unlist them first.`,
          }, 409);
        }

        const qty = (Number(parent.quantity) || 0) + (Number(child.quantity) || 0);
        const { error: pErr } = await supabase.from("b2b_deal_items").update({
          quantity: qty,
          recycled_qty: (Number(parent.recycled_qty) || 0) + (Number(child.recycled_qty) || 0),
          wiped_qty: Math.min(qty, (Number(parent.wiped_qty) || 0) + (Number(child.wiped_qty) || 0)),
          serials: [...serialList(parent.serials), ...serialList(child.serials)].join(", "),
        }).eq("id", parent.id);
        if (pErr) return jsonResponse({ success: false, error: pErr.message }, 500);

        // Anything later split off the child now descends from the parent, so
        // it can still be merged back instead of losing its link to the FK.
        await supabase.from("b2b_deal_items").update({ split_from: parent.id }).eq("split_from", child.id);

        // The child's move history follows its units into the parent. It has
        // to be re-pointed BEFORE the delete, not just for the history's sake:
        // item_id is ON DELETE SET NULL, and 0081's item_shape check says an
        // item move must name its line -- so a moved line could not be deleted
        // at all, and every merge of one failed. Found by the live test on
        // 2026-09-26.
        const { error: hErr } = await supabase.from("b2b_deal_transfers")
          .update({ item_id: parent.id }).eq("item_id", child.id);
        if (hErr) {
          await supabase.from("b2b_deal_items").update({
            quantity: parent.quantity, recycled_qty: parent.recycled_qty,
            wiped_qty: parent.wiped_qty, serials: parent.serials,
          }).eq("id", parent.id);
          return jsonResponse({ success: false, error: hErr.message }, 500);
        }

        const { error: dErr } = await supabase.from("b2b_deal_items").delete().eq("id", child.id);
        if (dErr) {
          // Put the parent back rather than leave the units counted twice.
          await supabase.from("b2b_deal_items").update({
            quantity: parent.quantity, recycled_qty: parent.recycled_qty,
            wiped_qty: parent.wiped_qty, serials: parent.serials,
          }).eq("id", parent.id);
          return jsonResponse({ success: false, error: dErr.message }, 500);
        }

        // Units coming back from another store is a move, and the log is where
        // "why is this at LEE now" gets answered.
        if (child.listing_store && parent.listing_store && child.listing_store !== parent.listing_store) {
          await supabase.from("b2b_deal_transfers").insert({
            deal_id: deal.id, kind: "item", item_id: parent.id,
            from_store: child.listing_store, to_store: parent.listing_store,
            moved_by: str(body.user, 120, "User"),
            note: `Merged ${child.sku} back into ${parent.sku}`,
          });
        }

        // Keep the deal's single-store column honest, as transfer_items does,
        // and drop part rows that no longer describe anything: a store with no
        // lines left, or the parent's store if it had finished and has just
        // been handed units still to list.
        const { data: fresh } = await supabase.from("b2b_deals")
          .select("listing_stores").eq("id", deal.id).maybeSingle();
        const nowStores: string[] = fresh?.listing_stores || [];
        if (deal.stage === "listing") {
          await supabase.from("b2b_deals").update({
            listing_store: nowStores.length === 1 ? nowStores[0] : null,
          }).eq("id", deal.id);
        }
        const stale = ((deal.listing_stores || []) as string[]).filter((st) => !nowStores.includes(st));
        const handedBack = (Number(child.quantity) || 0) - (Number(child.recycled_qty) || 0) > 0;
        if (handedBack && parent.listing_store) stale.push(parent.listing_store);
        if (stale.length) {
          await supabase.from("b2b_deal_listing_parts").delete().eq("deal_id", deal.id).in("store", stale);
        }

        for (const st of new Set([...(deal.listing_stores || []), ...nowStores])) {
          await broadcastChange("b2b", st as string, { deal: deal.id, by: str(body.user, 80, "User") });
        }
        return jsonResponse({
          success: true,
          id: parent.id, sku: parent.sku, quantity: qty, merged_sku: child.sku,
          relabel: (Number(child.label_printed_qty) || 0) > 0,
        });
      }


      // ============================================================== listing

      // list_unit    { id | (deal_id, sku), shopify_barcode }  one unit goes live
      // unlist_unit  { id, listing_id? }                       undo the last one
      // recycle_units{ id, units }                             pull bad units out
      // un_recycle   { id, units }                             put them back
      // mark_wiped   { id, units }                             certify N wiped
      //
      // There is deliberately NO path that marks a unit listed without a Shopify
      // barcode. Every listed unit is one live Shopify listing, so the barcode is
      // what makes the claim checkable; a bare counter was only ever an
      // assertion. listed_qty is now derived by trigger from these rows.
      if (action === "list_unit" || action === "unlist_unit" ||
          action === "recycle_units" || action === "un_recycle" || action === "mark_wiped") {
        let item: any;
        if (action === "list_unit" && !body.id) {
          const sku = String(body.sku || "").trim().toUpperCase();
          if (!sku) throw new Invalid("No SKU scanned.");
          if (sku.length > 40) throw new Invalid("That doesn't look like one of our SKUs.");
          const { data } = await supabase.from("b2b_deal_items")
            .select(ITEM_COLS).eq("deal_id", String(body.deal_id || "")).eq("sku", sku).maybeSingle();
          if (!data) return jsonResponse({ success: false, error: `${sku} isn't a line on this deal.` }, 404);
          item = data;
        } else {
          const { data } = await supabase.from("b2b_deal_items")
            .select(ITEM_COLS).eq("id", String(body.id || "")).maybeSingle();
          if (!data) return jsonResponse({ success: false, error: "Line item not found." }, 404);
          item = data;
        }

        const deal = await getDeal(supabase, item.deal_id);
        if (!deal) return jsonResponse({ success: false, error: "Deal not found." }, 404);
        if (deal.stage !== "listing") return jsonResponse({ success: false, error: "Listing progress can only change while the deal is in listing." }, 409);

        const qty = item.quantity;

        if (action === "recycle_units") {
          const units = count(body.units, 1, 100000, "Units", 1);
          const room = qty - item.listed_qty - item.recycled_qty;
          if (room <= 0) return jsonResponse({ success: false, error: "Every unit on this line is already accounted for." }, 409);
          const { error } = await supabase.from("b2b_deal_items")
            .update({ recycled_qty: item.recycled_qty + Math.min(units, room) }).eq("id", item.id);
          if (error) return jsonResponse({ success: false, error: error.message }, 500);

        } else if (action === "un_recycle") {
          // The undo recycling never had. It mattered less when recycling was a
          // typed count behind two prompts; the listing grid has a one-click
          // recycle stepper now, and a one-click irreversible action that moves
          // money (a recycled unit is written off -- see _b2bDealStatRaw) is a
          // trap. Only ever walks the counter back, never past zero, and only
          // while the deal is still in listing -- same gate as every other
          // progress action above.
          const units = count(body.units, 1, 100000, "Units", 1);
          if (item.recycled_qty <= 0) {
            return jsonResponse({ success: false, error: "Nothing on this line has been recycled out." }, 409);
          }
          const { error } = await supabase.from("b2b_deal_items")
            .update({ recycled_qty: Math.max(0, item.recycled_qty - units) }).eq("id", item.id);
          if (error) return jsonResponse({ success: false, error: error.message }, 500);

        } else if (action === "mark_wiped") {
          if (!item.wipe_required) {
            return jsonResponse({ success: false, error: "This line wasn't quoted for a certified wipe." }, 409);
          }
          // Certifying a wipe is a claim we charged the client for. Same corp
          // roles that approve and accept a quote; the store still lists the
          // units, it just doesn't get to say the wipe happened.
          const role = String(body.role || "").toLowerCase().trim();
          if (!ACCEPT_ROLES.includes(role)) {
            return jsonResponse({ success: false, error: "Only a CEO, MOCD or District Manager can certify a data wipe." }, 403);
          }
          const units = count(body.units, 1, 100000, "Units", 1);
          const room = qty - item.wiped_qty;
          if (room <= 0) return jsonResponse({ success: false, error: "Every unit on this line is already certified wiped." }, 409);
          const { error } = await supabase.from("b2b_deal_items")
            .update({ wiped_qty: item.wiped_qty + Math.min(units, room) }).eq("id", item.id);
          if (error) return jsonResponse({ success: false, error: error.message }, 500);

        } else if (action === "list_unit") {
          if (item.disposition === "recycle") {
            return jsonResponse({ success: false, error: "A recycle line has nothing to list — recycle it out instead." }, 409);
          }
          const code = barcode8(body.shopify_barcode);
          const room = qty - item.listed_qty - item.recycled_qty;
          if (room <= 0) {
            return jsonResponse({ success: false, error: `${item.sku || "This line"} is already fully accounted for (${item.listed_qty}/${qty}).` }, 409);
          }
          // One barcode usually covers the whole line, so `units` defaults to
          // every remaining unit; a smaller number splits the line across
          // barcodes. Never more than remain.
          let units = Math.min(count(body.units, 1, 100000, "Units", room), room);
          // We charged the client for a certified wipe on this line, so a unit
          // cannot go up for sale until one has actually been done -- list no
          // more than have been certified.
          if (item.wipe_required) {
            const wipeRoom = item.wiped_qty - item.listed_qty;
            if (wipeRoom <= 0) {
              return jsonResponse({
                success: false,
                error: `${item.sku || "This line"} needs a certified data wipe first — ${item.wiped_qty} of ${qty} wiped so far.`,
              }, 409);
            }
            if (units > wipeRoom) units = wipeRoom;
          }
          // Scanning a barcode that is ALREADY on THIS line means the same Shopify
          // listing is covering more of the line's units than first recorded --
          // add the scanned quantity to that listing rather than refusing it. The
          // room/wipe caps above already exclude the units it holds (listed_qty is
          // SUM(units)), so this can't push the line past its quantity. A barcode
          // may also be attached to OTHER lines (one listing can span units that
          // were split across our line items), so the lookup is scoped to this
          // item; uniqueness is (item_id, shopify_barcode), not global -- see 0054.
          const { data: existing } = await supabase.from("b2b_item_listings")
            .select("id, units").eq("item_id", item.id).eq("shopify_barcode", code).maybeSingle();
          if (existing) {
            const { error } = await supabase.from("b2b_item_listings")
              .update({ units: (Number(existing.units) || 1) + units }).eq("id", existing.id);
            if (error) {
              if (error.code === "23514") {
                return jsonResponse({ success: false, error: "Someone else just listed the last unit on that line." }, 409);
              }
              return jsonResponse({ success: false, error: error.message }, 500);
            }
          } else {
            const { error } = await supabase.from("b2b_item_listings").insert({
              item_id: item.id, deal_id: item.deal_id, shopify_barcode: code, units,
              listed_by: str(body.user, 80, "User"),
            });
            if (error) {
              // 23505 is unique_violation on (item_id, shopify_barcode) -- another
              // request added this same barcode to this same line between our check
              // and this insert. The check above already merged it when it landed
              // first; this is only the race.
              if (error.code === "23505") {
                return jsonResponse({ success: false, error: `Barcode ${code} was just added to this line — scan it again to add more.` }, 409);
              }
              // 23514 is check_violation -- the listed+recycled<=quantity backstop
              // firing means the capacity check above raced with another lister.
              if (error.code === "23514") {
                return jsonResponse({ success: false, error: "Someone else just listed the last unit on that line." }, 409);
              }
              return jsonResponse({ success: false, error: error.message }, 500);
            }
          }

        } else {
          // Undo: drop a specific listing if one was named, otherwise the most
          // recent -- which is what "I just scanned that wrong" means.
          let target = str(body.listing_id, 40, "Listing");
          if (!target) {
            const { data: last } = await supabase.from("b2b_item_listings")
              .select("id").eq("item_id", item.id)
              .order("listed_at", { ascending: false }).limit(1).maybeSingle();
            if (!last) return jsonResponse({ success: false, error: "That line has no listed units to undo." }, 409);
            target = last.id;
          }
          const { error } = await supabase.from("b2b_item_listings")
            .delete().eq("id", target).eq("item_id", item.id);
          if (error) return jsonResponse({ success: false, error: error.message }, 500);
        }

        // listed_qty is trigger-maintained, so the authoritative counts have to
        // be read back rather than computed here. One row for the line, one
        // aggregate for the deal -- the latter tells the client whether that was
        // the last outstanding unit so it can celebrate without another trip.
        const [{ data: fresh }, { data: roll }] = await Promise.all([
          supabase.from("b2b_deal_items").select("listed_qty,recycled_qty,wiped_qty").eq("id", item.id).maybeSingle(),
          supabase.from("b2b_deal_list").select("outstanding_units").eq("id", deal.id).maybeSingle(),
        ]);

        await broadcastChange("b2b", dealStore(deal));
        return jsonResponse({
          success: true,
          item_id: item.id, sku: item.sku, quantity: qty,
          listed_qty: fresh?.listed_qty ?? item.listed_qty,
          recycled_qty: fresh?.recycled_qty ?? item.recycled_qty,
          wiped_qty: fresh?.wiped_qty ?? item.wiped_qty,
          listings: await itemListings(supabase, item.id),
          all_done: (roll?.outstanding_units ?? 1) === 0,
        });
      }

      // complete { id, store? }
      //
      // Nick, 2026-09-10, on how a split deal should behave: "Treat it as 2
      // seperate deals from that point to each store. Once they complete their
      // part then it marks as completed."
      //
      // So completion is PER STORE. A store finishes its own lines and says so;
      // the deal reaching `completed` is then a consequence of the last part
      // landing rather than a click somebody has to be chased for.
      //
      // For a deal that went to ONE store this is the old behaviour exactly:
      // one part, completed, deal completed, same press of the same button. The
      // per-store path is not a special case bolted on -- it is the general one,
      // and the single-store deal is the degenerate version of it. That is why
      // 0081 backfilled every existing deal's items with a store.
      if (action === "complete") {
        const deal = await getDeal(supabase, String(body.id || ""));
        if (!deal) return jsonResponse({ success: false, error: "Deal not found." }, 404);
        if (deal.stage === "completed") {
          return jsonResponse({ success: true, part: null, deal_completed: true, waiting_on: [] });
        }
        if (deal.stage !== "listing") return jsonResponse({ success: false, error: "Only a deal in listing can be completed." }, 409);

        const { data: roll } = await supabase.from("b2b_deal_list")
          .select("outstanding_units, listing_stores").eq("id", deal.id).maybeSingle();
        const stores: string[] = roll?.listing_stores || [];

        // No line carries a store, so there are no parts to speak of: the deal
        // reached listing before its lines were assigned. Judge it deal-wide,
        // the way the old code did. This has to come BEFORE the part logic --
        // left to it, an unassigned deal read as split and was refused, or a
        // caller_store matched no lines, counted nothing outstanding, and
        // signed off a part with units still to list.
        if (!stores.length) {
          const left = roll?.outstanding_units ?? 0;
          if (left > 0) {
            return jsonResponse({
              success: false,
              error: `${left} unit${left === 1 ? "" : "s"} still need listing or recycling.`,
            }, 409);
          }
          const { error } = await supabase.from("b2b_deals").update({ stage: "completed" }).eq("id", deal.id);
          if (error) return jsonResponse({ success: false, error: error.message }, 500);
          await broadcastChange("b2b", dealStore(deal));
          return jsonResponse({ success: true, part: null, deal_completed: true, waiting_on: [] });
        }

        // WHOSE part. A store user completes their own and may not complete
        // anybody else's; corp names the store it means. Falling back to the
        // whole deal when there is only one store keeps every existing caller
        // working without passing anything new.
        const asked = String(body.store || "").toUpperCase();
        const callerStore = String(body.caller_store || "").toUpperCase();
        let part = "";
        if (asked && STORES.includes(asked)) part = asked;
        else if (callerStore && STORES.includes(callerStore)) part = callerStore;
        else if (stores.length === 1) part = stores[0];

        if (!part) {
          return jsonResponse({
            success: false,
            error: "This deal is split across stores, so say which store's part is finished.",
          }, 400);
        }
        if (stores.length && !stores.includes(part)) {
          return jsonResponse({ success: false, error: `${part} has no lines on this deal.` }, 409);
        }
        // A store may only ever finish its own half. Corp is exempt because
        // corp is the one unpicking a mess when a store has gone home.
        if (callerStore && callerStore !== part && !mayApprove(body)) {
          return jsonResponse({ success: false, error: "You can only complete your own store's part." }, 403);
        }

        // Outstanding for THAT store, not the deal. A store whose own lines are
        // done must not be blocked by another store's, which is the whole point
        // of treating the halves as separate deals.
        const { data: mine } = await supabase.from("b2b_deal_items")
          .select("quantity, listed_qty, recycled_qty")
          .eq("deal_id", deal.id).eq("listing_store", part).limit(5000);
        const outstanding = (mine || []).reduce(
          (n: number, i: any) => n + Math.max(0, (i.quantity || 0) - (i.listed_qty || 0) - (i.recycled_qty || 0)),
          0,
        );
        if (outstanding > 0) {
          return jsonResponse({
            success: false,
            error: `${outstanding} unit${outstanding === 1 ? "" : "s"} still need listing or recycling`
              + `${stores.length > 1 ? ` at ${part}` : ""}.`,
          }, 409);
        }

        const { error: pErr } = await supabase.from("b2b_deal_listing_parts")
          .upsert({
            deal_id: deal.id, store: part,
            completed_at: new Date().toISOString(),
            completed_by: str(body.user, 120, "User") || "Unknown",
          }, { onConflict: "deal_id,store" });
        if (pErr) return jsonResponse({ success: false, error: pErr.message }, 500);

        // The deal is finished when every store on it has finished. Read back
        // rather than reasoned about: the part row above and any others were
        // written by different people at different times.
        const { data: done } = await supabase.from("b2b_deal_listing_parts")
          .select("store").eq("deal_id", deal.id);
        const doneSet = new Set((done || []).map((r: any) => r.store));
        const allIn = stores.every((s) => doneSet.has(s));

        if (allIn) {
          const { error } = await supabase.from("b2b_deals").update({ stage: "completed" }).eq("id", deal.id);
          if (error) return jsonResponse({ success: false, error: error.message }, 500);
        }

        for (const st of stores) await broadcastChange("b2b", st);
        return jsonResponse({
          success: true,
          part,
          deal_completed: allIn,
          waiting_on: stores.filter((s) => !doneSet.has(s)),
        });
      }

      // Bounce a quote back to whoever priced it, with a note saying why.
      //
      // The only backwards edge in the pipeline that isn't decline/reopen. It is
      // safe against the state-machine CHECKs because quote -> pricing only
      // lowers the rank, and b2b_deals_pricing_located just requires a
      // pricing_store at rank >= 3, which this deal already has.
      //
      // Same role gate as accepting: deciding a quote isn't good enough is the
      // same authority as deciding it is.
      if (action === "request_changes") {
        const deal = await getDeal(supabase, String(body.id || ""));
        if (!deal) return jsonResponse({ success: false, error: "Deal not found." }, 404);
        // From review (the normal case) or from quote -- a client coming back
        // with "can you re-look at the laptops" needs the same road home, and
        // that was possible before the stage split too.
        if (deal.stage !== "review" && deal.stage !== "quote") {
          return jsonResponse({ success: false, error: "Only a quote awaiting approval or out with the client can be sent back." }, 409);
        }
        if (!mayApprove(body)) {
          return jsonResponse({ success: false, error: "Only corp can send a quote back." }, 403);
        }
        const { error } = await supabase.from("b2b_deals").update({
          stage: "pricing",
          // Cleared because it is no longer true -- someone has to price it
          // again, and the queue reads this to decide the stage is unowned.
          priced_by: null,
          // quote_send_count is deliberately NOT reset any more. It had to be,
          // while it was doubling as the awaiting-approval flag -- otherwise a
          // re-submitted quote came back claiming the client already had the
          // corrected numbers. The stage carries that now, so the counter is
          // back to being plain history: how many times this deal has actually
          // been emailed to the client, which zeroing it would destroy.
          sendback_note: str(body.note, 2000, "A note saying what needs changing", true),
          sendback_by: str(body.sent_back_by, 120, "Sent back by"),
          sendback_at: new Date().toISOString(),
        }).eq("id", deal.id);
        if (error) return jsonResponse({ success: false, error: error.message }, 500);
        await broadcastChange("b2b", dealStore(deal));
        // Back to whoever prices it, with the reason. This is the transition
        // most worth telling someone about: nothing on the board changes except
        // a stage going backwards, so without a nudge a sent-back quote just
        // sits there until somebody happens to look.
        await notifyStage({
          deal, kind: "b2b_sendback", by: str(body.sent_back_by, 120, "Sent back by"),
          stores: deal.pricing_store && deal.pricing_store !== "CORP" ? [deal.pricing_store] : null,
          roles: !deal.pricing_store || deal.pricing_store === "CORP" ? ACCEPT_ROLES : null,
          priority: "high",
          title: `Sent back for re-pricing — ${dealRef(deal)}`,
          body: `${str(body.sent_back_by, 120, "Sent back by") || "The approver"} sent ${dealRef(deal)}${dealWho(deal)} back: ${str(body.note, 2000, "Note", true)}`,
        });
        return jsonResponse({ success: true });
      }

      // ===================================================== deal-level edits
      //
      // Everything above moves a deal along. These five correct or annotate one
      // in place, and they exist because until now there was NO path to change
      // a deal row after the stage that wrote it -- a mistake meant direct
      // database access or raising the deal again.

      // update_pickup_date { id, pickup_date, user }
      //
      // Paul, 2026-08-27: "the Loch Lloyd quote shows that it was collected on
      // the 19th. That is incorrect... I don't know how to change it in
      // SPEEKSNET. That date should always reflect the correct pickup date."
      // He was right that he could not: sign_pickup was the only writer and it
      // refuses any deal past `pickup`.
      //
      // Corp-only. The pickup date is what the whole deal is dated by -- it is
      // on the client's quote, it is how they identify it, and it drives the
      // stage clock -- so it is not a field a store corrects quietly.
      if (action === "update_pickup_date") {
        const deal = await getDeal(supabase, String(body.id || ""));
        if (!deal) return jsonResponse({ success: false, error: "Deal not found." }, 404);
        const role = String(body.role || "").toLowerCase().trim();
        if (!ACCEPT_ROLES.includes(role)) {
          return jsonResponse({ success: false, error: "Only a CEO, MOCD or District Manager can change a collection date." }, 403);
        }
        // Not while the deal is still at `pickup`: the sign-off form is asking
        // for this date right now and would overwrite whatever this set. The UI
        // hides the pencil there for the same reason.
        if (deal.stage === "pickup") {
          return jsonResponse({ success: false, error: "This pickup hasn't been signed off yet — set the date on the sign-off screen." }, 409);
        }
        const when = isoDate(body.pickup_date, "Pickup date", true);
        // No future collections, matching the max= on the pickup form. A date
        // ahead of today is always a typo, and it would sort the deal to the
        // top of every list it appears in.
        if (when && when > todayCentral()) {
          return jsonResponse({ success: false, error: "A collection date can't be in the future." }, 400);
        }
        const who = str(body.user, 120, "User");
        const { error } = await supabase.from("b2b_deals").update({
          pickup_date: when,
          // Recorded in the internal note rather than in a new audit column:
          // this should be rare, and the note is already the place the next
          // person reads before sending the quote the date prints on.
          internal_note: [
            deal.internal_note || "",
            `[${todayCentral()}] Collection date corrected to ${when}${
              deal.pickup_date ? ` (was ${deal.pickup_date})` : ""}${who ? ` by ${who}` : ""}.`,
          ].filter(Boolean).join("\n").slice(0, 4000),
        }).eq("id", deal.id);
        if (error) return jsonResponse({ success: false, error: error.message }, 500);
        await broadcastChange("b2b", dealStore(deal));
        return jsonResponse({ success: true, pickup_date: when });
      }


      // set_notes { id, quote_note, internal_note }
      //
      // Haydn, 2026-09-02. Editable through pricing, review and quote -- the
      // same window the line items are open for (OPEN_STAGES), because both are
      // "things about the quote that is still being settled". Not gated to corp:
      // whoever prices the deal is exactly who knows what Paul needs told.
      if (action === "set_notes") {
        const deal = await getDeal(supabase, String(body.id || ""));
        if (!deal) return jsonResponse({ success: false, error: "Deal not found." }, 404);
        if (!OPEN_STAGES.includes(deal.stage)) {
          return jsonResponse({ success: false, error: "This deal's quote is already settled." }, 409);
        }
        const { error } = await supabase.from("b2b_deals").update({
          quote_note: str(body.quote_note, 2000, "Quote note"),
          internal_note: str(body.internal_note, 4000, "Internal note"),
        }).eq("id", deal.id);
        if (error) return jsonResponse({ success: false, error: error.message }, 500);
        await broadcastChange("b2b", dealStore(deal));
        return jsonResponse({ success: true });
      }

      // REMOVED 2026-09-10 — set_quote_sent and mark_paid.
      //
      // Nick: "You can actually remove the whole overview tab and the 'mark paid'
      // feature. Niether of which are used nor necessary." And, of the quote:
      // "The quote will never be sent by hand. You can remove that as well."
      //
      // set_quote_sent recorded a quote sent outside the tool (Paul, 2026-08-22
      // and 2026-08-27). mark_paid recorded a payment to the client and fed the
      // Overview's "Owed To Clients" figure. Both existed for the Overview and
      // the by-hand send, and both went with them.
      //
      // The COLUMNS are deliberately still there. quote_sent_at is written by
      // send_quote and read all over the quote screens, so it stays regardless.
      // paid_at / paid_by / paid_amount are now written by nothing, but dropping
      // them would destroy any payment somebody did record while the feature was
      // live -- that is a call for Nick with the data in front of him, not a
      // side effect of deleting a button.


      // start_pricing { id, user }
      //
      // Nick, 2026-09-03: tell "actively pricing" from "awaiting pricing".
      // Stamped the first time somebody opens the pricing sheet on a deal, and
      // never overwritten -- the question is when work STARTED, so the first
      // answer is the true one and a second visit must not reset the clock.
      // Idempotent by design: the client fires it on every open.
      if (action === "start_pricing") {
        const deal = await getDeal(supabase, String(body.id || ""));
        if (!deal) return jsonResponse({ success: false, error: "Deal not found." }, 404);
        if (deal.stage !== "pricing" || deal.pricing_started_at) {
          return jsonResponse({ success: true, pricing_started_at: deal.pricing_started_at || null });
        }
        const { error } = await supabase.from("b2b_deals").update({
          pricing_started_at: new Date().toISOString(),
          pricing_started_by: str(body.user, 120, "User"),
        }).eq("id", deal.id);
        if (error) return jsonResponse({ success: false, error: error.message }, 500);
        await broadcastChange("b2b", dealStore(deal));
        return jsonResponse({ success: true });
      }

      // The deal died. Reachable any time before listing -- once a quote is
      // accepted the goods are already ours, so there is nothing left to
      // decline. A reason is mandatory: a dead deal with no explanation is
      // worse than no record at all.
      if (action === "decline") {
        const deal = await getDeal(supabase, String(body.id || ""));
        if (!deal) return jsonResponse({ success: false, error: "Deal not found." }, 404);
        // 7 is `listing` under the post-0018 numbering -- the same boundary this
        // has always drawn, moved up one because `review` was inserted below it.
        if (STAGE_RANK[deal.stage] >= 7) {
          return jsonResponse({ success: false, error: "This deal was already accepted — the goods are ours, so it can't be declined." }, 409);
        }
        if (deal.stage === "declined") {
          return jsonResponse({ success: false, error: "This deal is already marked declined." }, 409);
        }
        const { error } = await supabase.from("b2b_deals").update({
          stage: "declined",
          declined_at: new Date().toISOString(),
          declined_by: str(body.declined_by, 120, "Declined by"),
          declined_reason: str(body.reason, 1000, "Reason", true),
          declined_category: oneOf(body.category, DECLINE_CATEGORIES, "Category", false),
        }).eq("id", deal.id);
        if (error) return jsonResponse({ success: false, error: error.message }, 500);
        await broadcastChange("b2b", dealStore(deal));
        return jsonResponse({ success: true });
      }

      // Declines are final. A deal marked declined is archived for good -- there
      // is no reopen path any more. A client who has passed on a quote is done,
      // and a genuinely mistaken decline is rare enough to just re-create. The
      // action is kept only so an old cached tab gets a clear message instead of
      // a confusing "Unknown action"; nothing here un-declines a deal.
      if (action === "reopen") {
        return jsonResponse({ success: false, error: "Declined deals are final and can't be reopened." }, 409);
      }


      // ===================================================== pre-evaluations
      // A client wants a number before we drive out. See 0039: this is the
      // pricing half on its own, and if they accept it converts into a real deal
      // with every line already filled in.

      if (action === "preval_create") {
        const clientId = str(body.client_id, 64, "Client", true)!;
        const { data: client } = await supabase.from("b2b_clients")
          .select("id, acronym").eq("id", clientId).maybeSingle();
        if (!client) return jsonResponse({ success: false, error: "That client no longer exists." }, 404);

        // Only a real store, exactly as on a store-origin deal. An evaluation
        // has no goods yet, so this says whose enquiry it is, not where
        // anything sits.
        const store = oneOf(String(body.store ?? "").toUpperCase(), STORES, "Store", false);
        const evalDate = isoDate(body.eval_date, "Evaluation date") || todayCentral();
        const validUntil = isoDate(body.valid_until, "Valid until");
        if (validUntil && validUntil < evalDate) {
          throw new Invalid("The valid-until date can't be before the evaluation date.");
        }

        // Per-client counter, same retry as deals: the unique index is the real
        // guard and a recompute is plenty at this volume.
        for (let attempt = 0; attempt < 3; attempt++) {
          const { data: last } = await supabase.from("b2b_prevals")
            .select("eval_no").eq("client_id", clientId)
            .order("eval_no", { ascending: false }).limit(1).maybeSingle();
          const evalNo = (last?.eval_no || 0) + 1;
          const { data, error } = await supabase.from("b2b_prevals").insert({
            client_id: clientId,
            eval_no: evalNo,
            status: "draft",
            eval_date: evalDate,
            valid_until: validUntil,
            title: str(body.title, 160, "Title"),
            summary: str(body.summary, 4000, "What they have"),
            notes: str(body.notes, 4000, "Notes"),
            store,
            created_by: str(body.created_by, 120, "Created by") || "Unknown",
            evaluated_by: str(body.created_by, 120, "Evaluated by"),
          }).select("id").single();
          if (!error) {
            await broadcastChange("b2b", store);
            return jsonResponse({
              success: true, id: data.id, eval_no: evalNo,
              ref: `${client.acronym}-PE-${pad(evalNo, 3)}`,
            });
          }
          if (!String(error.message).toLowerCase().includes("duplicate")) {
            return jsonResponse({ success: false, error: error.message }, 500);
          }
        }
        return jsonResponse({ success: false, error: "Couldn't assign an evaluation number — try again." }, 409);
      }

      if (action === "preval_update") {
        const preval = await getPreval(supabase, String(body.id || ""));
        if (!preval) return jsonResponse({ success: false, error: "Evaluation not found." }, 404);
        if (preval.status === "converted") {
          return jsonResponse({ success: false, error: "This evaluation has already become a deal." }, 409);
        }
        const evalDate = isoDate(body.eval_date, "Evaluation date") || preval.eval_date;
        const validUntil = isoDate(body.valid_until, "Valid until");
        if (validUntil && validUntil < evalDate) {
          throw new Invalid("The valid-until date can't be before the evaluation date.");
        }
        const { error } = await supabase.from("b2b_prevals").update({
          eval_date: evalDate,
          valid_until: validUntil,
          title: str(body.title, 160, "Title"),
          summary: str(body.summary, 4000, "What they have"),
          notes: str(body.notes, 4000, "Notes"),
          evaluated_by: str(body.evaluated_by, 120, "Evaluated by") || preval.evaluated_by,
        }).eq("id", preval.id);
        if (error) return jsonResponse({ success: false, error: error.message }, 500);
        await broadcastChange("b2b", preval.store);
        return jsonResponse({ success: true });
      }

      if (action === "preval_delete") {
        const preval = await getPreval(supabase, String(body.id || ""));
        if (!preval) return jsonResponse({ success: false, error: "Evaluation not found." }, 404);
        // A converted evaluation is the origin record of a live deal. Deleting
        // it would null that deal's preval_id and destroy the only account of
        // where its figures came from.
        if (preval.status === "converted") {
          return jsonResponse({
            success: false,
            error: "This evaluation became a deal — it's the record of where that deal's prices came from, so it can't be deleted.",
          }, 409);
        }
        const role = String(body.role || "").toLowerCase().trim();
        if (!ACCEPT_ROLES.includes(role)) {
          return jsonResponse({ success: false, error: "Only a CEO, MOCD or District Manager can delete an evaluation." }, 403);
        }
        const { error } = await supabase.from("b2b_prevals").delete().eq("id", preval.id);
        if (error) return jsonResponse({ success: false, error: error.message }, 500);
        await broadcastChange("b2b", preval.store);
        return jsonResponse({ success: true });
      }

      // Moving an evaluation along. Sending, accepting and declining are the
      // same authority that sends and accepts a quote -- these are numbers a
      // client acts on. Reopening to a draft is how a mistake gets fixed after
      // acceptance, and is the only way back.
      if (action === "preval_status") {
        const preval = await getPreval(supabase, String(body.id || ""));
        if (!preval) return jsonResponse({ success: false, error: "Evaluation not found." }, 404);
        if (preval.status === "converted") {
          return jsonResponse({ success: false, error: "This evaluation has already become a deal." }, 409);
        }
        const to = oneOf(String(body.status ?? "").toLowerCase(), PREVAL_SETTABLE, "Status")!;
        if (to === preval.status) {
          return jsonResponse({ success: false, error: `This evaluation is already ${to}.` }, 409);
        }
        const role = String(body.role || "").toLowerCase().trim();
        if (!ACCEPT_ROLES.includes(role)) {
          return jsonResponse({ success: false, error: "Only a CEO, MOCD or District Manager can change an evaluation's status." }, 403);
        }
        // Nothing goes to a client empty, and nothing gets accepted empty
        // either -- an accepted evaluation with no lines converts to a deal with
        // no lines, which is a dead end somebody has to unpick by hand.
        if (to === "sent" || to === "accepted") {
          const { count } = await supabase.from("b2b_preval_items")
            .select("id", { count: "exact", head: true }).eq("preval_id", preval.id);
          if (!count) return jsonResponse({ success: false, error: "Add at least one line before sending this evaluation." }, 400);
        }
        // An accepted evaluation converts into a deal at exactly these prices,
        // so it carries the same dispute and the same requirement.
        if (to === "accepted" && !await approvalOnRecord(supabase, "preval_id", preval.id, preval)) {
          return jsonResponse({ success: false, error: NEEDS_PROOF }, 409);
        }
        const now = new Date().toISOString();
        const who = str(body.user, 120, "User") || "Unknown";
        const patch: Record<string, unknown> = { status: to };
        if (to === "sent") { patch.sent_at = now; patch.sent_by = who; }
        if (to === "accepted") { patch.accepted_at = now; patch.accepted_by = who; }
        if (to === "declined") {
          patch.declined_at = now;
          patch.declined_by = who;
          patch.declined_reason = str(body.reason, 1000, "Reason", true);
        }
        // Reopening clears the outcome that is no longer true. Leaving a
        // declined_at on a row that is back in draft would misreport it forever,
        // the same reason signing clears an earlier signature skip.
        if (to === "draft") {
          patch.accepted_at = null; patch.accepted_by = null;
          patch.declined_at = null; patch.declined_by = null; patch.declined_reason = null;
        }
        const { error } = await supabase.from("b2b_prevals").update(patch).eq("id", preval.id);
        if (error) return jsonResponse({ success: false, error: error.message }, 500);
        await broadcastChange("b2b", preval.store, { by: who });
        return jsonResponse({ success: true, status: to });
      }

      // The hinge. Everything happens inside b2b_preval_to_deal so a failure
      // halfway cannot leave a deal with no lines or an evaluation that can be
      // converted twice -- see 0039.
      if (action === "preval_convert") {
        const preval = await getPreval(supabase, String(body.id || ""));
        if (!preval) return jsonResponse({ success: false, error: "Evaluation not found." }, 404);
        const store = oneOf(String(body.pricing_store ?? "").toUpperCase(), STORES, "Store", false);
        const intake = oneOf(String(body.intake_kind ?? "").toLowerCase(), INTAKE_KINDS, "Intake type", false) || "pickup";
        const { data, error } = await supabase.rpc("b2b_preval_to_deal", {
          p_preval_id: preval.id,
          p_pricing_store: store || "",
          p_intake_kind: intake,
          p_user: str(body.user, 120, "User") || "Unknown",
        });
        if (error) {
          // The function raises its own sentences for the states worth
          // explaining (already converted, not accepted), so they are surfaced
          // as-is rather than wrapped in a 500.
          const msg = String(error.message || "");
          const known = msg.includes("evaluation");
          return jsonResponse({ success: false, error: known ? msg : "Couldn't convert that evaluation: " + msg }, known ? 409 : 500);
        }
        const row = Array.isArray(data) ? data[0] : data;
        await broadcastChange("b2b", store, { deal: row?.out_deal_id, by: str(body.user, 80, "User") });
        return jsonResponse({
          success: true,
          deal_id: row?.out_deal_id, deal_no: row?.out_deal_no,
          ref: row?.out_ref, lines: row?.out_lines,
        });
      }

      // ------------------------------------------------ evaluation line items

      if (action === "preval_add_item" || action === "preval_update_item" || action === "preval_delete_item") {
        const itemId = String(body.id || "");
        let preval: any;
        if (action === "preval_add_item") {
          preval = await getPreval(supabase, String(body.preval_id || ""));
        } else {
          const { data: it } = await supabase.from("b2b_preval_items")
            .select("preval_id").eq("id", itemId).maybeSingle();
          if (!it) return jsonResponse({ success: false, error: "Line item not found." }, 404);
          preval = await getPreval(supabase, it.preval_id);
        }
        if (!preval) return jsonResponse({ success: false, error: "Evaluation not found." }, 404);
        const locked = prevalEditable(preval);
        if (locked) return jsonResponse({ success: false, error: locked }, 409);

        if (action === "preval_delete_item") {
          const { error } = await supabase.from("b2b_preval_items").delete().eq("id", itemId);
          if (error) return jsonResponse({ success: false, error: error.message }, 500);
          await broadcastChange("b2b", preval.store, { by: str(body.user, 80, "User") });
          return jsonResponse({ success: true });
        }

        const fields = await prevalItemFields(supabase, body);

        if (action === "preval_update_item") {
          const { error } = await supabase.from("b2b_preval_items").update(fields).eq("id", itemId);
          if (error) return jsonResponse({ success: false, error: error.message }, 500);
          await broadcastChange("b2b", preval.store, { by: str(body.user, 80, "User") });
          return jsonResponse({ success: true });
        }

        // No SKU is minted here, unlike a deal line: there is no unit to label
        // yet. SKUs get created for real when the evaluation converts.
        const { data: last } = await supabase.from("b2b_preval_items")
          .select("line_no").eq("preval_id", preval.id)
          .order("line_no", { ascending: false }).limit(1).maybeSingle();
        const lineNo = (last?.line_no || 0) + 1;
        const { data: lastSort } = await supabase.from("b2b_preval_items")
          .select("sort_order").eq("preval_id", preval.id)
          .order("sort_order", { ascending: false }).limit(1).maybeSingle();
        const sortOrder = (Number(lastSort?.sort_order) || 0) + 10;
        const { data, error } = await supabase.from("b2b_preval_items").insert({
          ...fields, preval_id: preval.id, line_no: lineNo, sort_order: sortOrder,
        }).select("id, line_no, sort_order").single();
        if (error) return jsonResponse({ success: false, error: error.message }, 500);
        await broadcastChange("b2b", preval.store, { by: str(body.user, 80, "User") });
        return jsonResponse({ success: true, id: data.id, line_no: data.line_no, sort_order: data.sort_order });
      }

      // ==================================================== approval evidence
      // Why this exists: a client says they never agreed to the price, and the
      // only thing on file is that somebody here ticked "accepted". That tick is
      // our word. This stores theirs. See 0050.

      if (action === "add_proof") {
        const dealId = str(body.deal_id, 64, "Deal");
        const prevalId = str(body.preval_id, 64, "Evaluation");
        if (!!dealId === !!prevalId) {
          throw new Invalid("A proof attaches to exactly one deal or one evaluation.");
        }
        // The owner must exist before anything is uploaded, so a typo'd id
        // cannot leave an orphan file in the bucket.
        const owner = dealId ? await getDeal(supabase, dealId) : await getPreval(supabase, prevalId!);
        if (!owner) return jsonResponse({ success: false, error: "That record no longer exists." }, 404);

        const kind = oneOf(String(body.kind ?? "email").toLowerCase(), PROOF_KINDS, "Kind")!;
        const bodyText = str(body.body_text, 100000, "Pasted email");
        let filePath: string | null = null;
        let mime: string | null = null;
        let size: number | null = null;

        // A data URI, same shape the signature pad posts. Refused rather than
        // coerced if the type is not on the allowlist: the bucket would reject
        // it anyway, later and far less helpfully.
        // The file is now mandatory. Pasted body text was the other half of the
        // old "one or the other" rule and is no longer a route on its own: the
        // point of the change is that the MESSAGE is what gets kept, headers and
        // all, rather than a transcription of it.
        const raw = String(body.file || "");
        if (!raw) {
          return jsonResponse({
            success: false,
            error: "Attach the client's email itself — drop the .msg or .eml onto the deal.",
          }, 400);
        }
        {
          // The data URI's own type is unreliable for this: a .msg dragged out of
          // Outlook reports an empty or octet-stream type unless Windows has the
          // extension registered, so the browser writes that into the URI. The
          // client derives the real type from the filename and sends it as
          // file_mime; prefer it, and fall back to the URI for a saved .eml.
          const m = raw.match(/^data:([a-z0-9.+\/-]*);base64,([A-Za-z0-9+\/=]+)$/i);
          if (!m) return jsonResponse({ success: false, error: "That file didn't arrive in a readable form." }, 400);
          const claimed = String(body.file_mime || "").toLowerCase().trim();
          mime = PROOF_MIMES[claimed] ? claimed : m[1].toLowerCase();
          const ext = PROOF_MIMES[mime];
          if (!ext) {
            return jsonResponse({
              success: false,
              error: "Only the client's email can be attached — a .msg from Outlook or a saved .eml.",
            }, 400);
          }
          let bytes: Uint8Array;
          try {
            bytes = Uint8Array.from(atob(m[2]), (c) => c.charCodeAt(0));
          } catch (_) {
            return jsonResponse({ success: false, error: "That file was malformed." }, 400);
          }
          if (!bytes.length) return jsonResponse({ success: false, error: "That file is empty." }, 400);
          if (bytes.length > PROOF_MAX_BYTES) {
            return jsonResponse({
              success: false,
              error: `That file is ${Math.round(bytes.length / 1e6)}MB — the limit is 6MB. A screenshot of the relevant part is usually enough.`,
            }, 400);
          }
          size = bytes.length;
          // Foldered by owner and timestamped, like a signature: nothing is ever
          // overwritten, so a re-upload cannot quietly replace evidence.
          filePath = `${dealId || prevalId}/${Date.now()}.${ext}`;
          const up = await supabase.storage.from("b2b-proofs")
            .upload(filePath, bytes, { contentType: mime, upsert: false });
          if (up.error) return jsonResponse({ success: false, error: up.error.message }, 500);
        }

        const { data, error } = await supabase.from("b2b_approval_proofs").insert({
          deal_id: dealId, preval_id: prevalId,
          kind, label: str(body.label, 200, "Label"),
          from_addr: str(body.from_addr, 200, "From"),
          sent_on: isoDate(body.sent_on, "Date sent"),
          body_text: bodyText, file_path: filePath, mime, bytes: size,
          added_by: str(body.user, 120, "User") || "Unknown",
        }).select("id, added_at").single();
        if (error) return jsonResponse({ success: false, error: error.message }, 500);
        await broadcastChange("b2b", dealId ? dealStore(owner) : owner.store,
          { deal: dealId, by: str(body.user, 80, "User") });
        return jsonResponse({ success: true, id: data.id, added_at: data.added_at });
      }

      // A tombstone, not a delete. The row stays and the file stays; what
      // changes is that it stops counting as evidence and says who withdrew it
      // and why. An evidence log that can be quietly pruned is worth much less
      // in the argument it exists for.
      if (action === "remove_proof") {
        const id = str(body.id, 64, "Proof", true)!;
        const role = String(body.role || "").toLowerCase().trim();
        if (!ACCEPT_ROLES.includes(role)) {
          return jsonResponse({ success: false, error: "Only a CEO, MOCD or District Manager can withdraw a piece of evidence." }, 403);
        }
        const { data: cur } = await supabase.from("b2b_approval_proofs")
          .select("id, deal_id, preval_id, removed_at").eq("id", id).maybeSingle();
        if (!cur) return jsonResponse({ success: false, error: "That entry no longer exists." }, 404);
        if (cur.removed_at) return jsonResponse({ success: false, error: "That entry has already been withdrawn." }, 409);
        const { error } = await supabase.from("b2b_approval_proofs").update({
          removed_at: new Date().toISOString(),
          removed_by: str(body.user, 120, "User") || "Unknown",
          removed_reason: str(body.reason, 1000, "A reason for withdrawing this", true),
        }).eq("id", id);
        if (error) return jsonResponse({ success: false, error: error.message }, 500);
        await broadcastChange("b2b", null, { deal: cur.deal_id, by: str(body.user, 80, "User") });
        return jsonResponse({ success: true });
      }

      // RETIRED 2026-09-08. Accepting without the client's email on record is no
      // longer a route: Nick asked for the dropped message to be the only way
      // proof of acceptance is kept, and was told plainly that this closes the
      // phone-approval path. He chose it knowing that.
      //
      // The action is kept, refusing, rather than deleted -- a tab left open
      // since before this shipped would otherwise get "Unknown action", which
      // explains nothing. The reply says what to do instead, because there IS a
      // way through: send the client a note confirming what they agreed to, and
      // drop that message on the deal. Then the record holds an email either way.
      //
      // approval_waived_by / _reason stay on the tables and still read out in the
      // panel: deals waived before this are a real part of the history.
      if (action === "waive_approval") {
        return jsonResponse({
          success: false,
          error: "Accepting without the client's approval on file isn't possible any more. "
            + "If they agreed by phone, email them confirming what they agreed to, then drag "
            + "that message onto the deal — that is the record.",
        }, 409);
      }

      // ================================================= deletion requests
      // A trashcan on any deal, at any stage, raises a request rather than
      // deleting outright. request_delete stamps the deal -- which surfaces it in
      // CORP's Delete Requests modal, lights the red dots and drops a
      // notification -- then CORP either approve_delete (the deal and everything
      // under it is hard-deleted: items, listings, transfers and proofs cascade
      // via their FKs; a linked pre-eval is SET NULL and survives) or deny_delete
      // (the flag clears and the deal carries on). Same model as the
      // recycle_requests / shopify-claims delete flow, on b2b_deals.
      if (action === "request_delete") {
        const deal = await getDeal(supabase, String(body.id || ""));
        if (!deal) return jsonResponse({ success: false, error: "Deal not found." }, 404);
        if (deal.delete_requested_at) {
          return jsonResponse({ success: false, error: "A deletion request is already pending on this deal." }, 409);
        }
        const who = str(body.requested_by, 120, "Requested by");
        const { error } = await supabase.from("b2b_deals").update({
          delete_requested_at: new Date().toISOString(),
          delete_requested_by: who,
        }).eq("id", deal.id);
        if (error) return jsonResponse({ success: false, error: error.message }, 500);
        const ref = `${deal.client?.acronym || "B2B"}-${pad(deal.deal_no, 3)}`;
        await queueNotification({
          category: "b2b",
          kind: "b2b_delete_request",
          title: `Delete request — B2B deal ${ref}`,
          body: `${who || "Someone"} asked to delete deal ${ref}${deal.client?.company ? ` (${deal.client.company})` : ""}. Nothing is removed until you approve it.`,
          link: "operations.html",
          audienceRoles: ["district manager", "ceo", "mocd", "tom"],
          audienceFeature: "cap-b2b-corp",
          excludeUser: who,
        });
        await broadcastChange("b2b", dealStore(deal), { deal: deal.id, by: str(body.requested_by, 80, "User") });
        return jsonResponse({ success: true });
      }

      // CORP-only, and gated on ACCEPT_ROLES like every other final call here
      // (send, accept): a store can ask, only corp can pull the trigger.
      if (action === "deny_delete" || action === "approve_delete") {
        const deal = await getDeal(supabase, String(body.id || ""));
        if (!deal) return jsonResponse({ success: false, error: "Deal not found." }, 404);
        const role = String(body.role || "").toLowerCase().trim();
        if (!ACCEPT_ROLES.includes(role)) {
          return jsonResponse({ success: false, error: "Only a CEO, MOCD or District Manager can act on a delete request." }, 403);
        }
        if (!deal.delete_requested_at) {
          return jsonResponse({ success: false, error: "There's no delete request on this deal." }, 409);
        }
        if (action === "deny_delete") {
          const { error } = await supabase.from("b2b_deals")
            .update({ delete_requested_at: null, delete_requested_by: null }).eq("id", deal.id);
          if (error) return jsonResponse({ success: false, error: error.message }, 500);
          await broadcastChange("b2b", dealStore(deal), { deal: deal.id, by: str(body.user, 80, "User") });
          return jsonResponse({ success: true });
        }
        // approve_delete -- the point of no return. The deal row goes and every
        // child cascades with it; the signature PNG in the private bucket is
        // orphaned rather than deleted (storage carries no FK and a protective
        // trigger blocks the delete -- an unreferenced file is harmless).
        const { error } = await supabase.from("b2b_deals").delete().eq("id", deal.id);
        if (error) return jsonResponse({ success: false, error: error.message }, 500);
        await broadcastChange("b2b", dealStore(deal), { deal: deal.id, by: str(body.user, 80, "User") });
        return jsonResponse({ success: true });
      }

      return jsonResponse({ success: false, error: "Unknown action" }, 400);
    } catch (err: any) {
      if (err instanceof Invalid) return jsonResponse({ success: false, error: err.message }, 400);
      return jsonResponse({ success: false, error: err.message }, 500);
    }
  }

  // ---------------------------------------------------------------- GET reads

  try {
    const url = new URL(req.url);

    // ?signature=<deal id> → the signature image itself.
    //
    // The bucket is private, so this is the only way to see one. Streamed rather
    // than redirected to a signed URL: a signed URL is a link that keeps working
    // after it leaves the page, and this is the one asset here where that is
    // worth avoiding.
    // ?custody=<deal id> → the signed custody PDF, named for the deal so it
    // saves as something Windows will open. Private bucket, streamed through
    // here like the signature and the proofs -- a signed URL would keep working
    // after it left the page.
    const custodyFor = url.searchParams.get("custody");
    if (custodyFor) {
      const { data: d } = await supabase.from("b2b_deal_list")
        .select("custody_path, ref").eq("id", custodyFor).maybeSingle();
      if (!d?.custody_path) return jsonResponse({ success: false, error: "No custody form on that deal." }, 404);
      const dl = await supabase.storage.from("b2b-custody").download(d.custody_path);
      if (dl.error || !dl.data) return jsonResponse({ success: false, error: "Couldn't read the custody form." }, 500);
      const name = `Custody ${String(d.ref || "B2B").replace(/[\\/:*?"<>|\r\n]+/g, " ")}.pdf`;
      return new Response(await dl.data.arrayBuffer(), {
        headers: {
          ...corsHeaders, "Content-Type": "application/pdf",
          "Content-Disposition": `${url.searchParams.get("dl") ? "attachment" : "inline"}; filename="${name}"`,
          "Cache-Control": "private, max-age=60",
        },
      });
    }

    const sigFor = url.searchParams.get("signature");
    if (sigFor) {
      const { data: d } = await supabase.from("b2b_deals")
        .select("signature_path").eq("id", sigFor).maybeSingle();
      if (!d?.signature_path) return jsonResponse({ success: false, error: "No signature on that deal." }, 404);
      const dl = await supabase.storage.from("b2b-signatures").download(d.signature_path);
      if (dl.error || !dl.data) return jsonResponse({ success: false, error: "Couldn't read the signature." }, 500);
      return new Response(await dl.data.arrayBuffer(), {
        headers: { ...corsHeaders, "Content-Type": "image/png", "Cache-Control": "private, max-age=60" },
      });
    }

    // ?clients=1              → the directory, with deal counts rolled up
    // ?clients=1&scope=store  → the same list stripped to what a store needs to
    //                           pick a business off, no contact details
    //
    // Exactly the same shape of decision the board makes with ?store= below: the
    // request says which side it is asking from, and the columns follow. That is
    // the PIN trust model this whole app runs on -- what it buys is that the
    // browser of someone who never asks for corp's view never receives it.
    if (url.searchParams.get("clients")) {
      const forStore = url.searchParams.get("scope") === "store";
      const { data, error } = await supabase.from("b2b_client_list")
        .select(forStore ? CLIENT_PICK_COLS : "*")
        .order("company", { ascending: true }).limit(2000);
      if (error) return jsonResponse({ success: false, error: error.message }, 500);
      return jsonResponse({ success: true, data: data || [] });
    }

    // ?proofs=<deal or evaluation id> → the approval evidence on it.
    //
    // One parameter for both owners: the ids are UUIDs, so matching either
    // column is unambiguous and the caller does not have to say which kind of
    // thing it is holding.
    //
    // body_text comes back in full here, unlike on the list views, because this
    // is the screen where somebody is actually reading the email.
    const proofsFor = url.searchParams.get("proofs");
    if (proofsFor) {
      const { data, error } = await supabase.from("b2b_approval_proofs")
        .select(PROOF_COLS)
        .or(`deal_id.eq.${proofsFor},preval_id.eq.${proofsFor}`)
        .order("added_at", { ascending: true }).limit(500);
      if (error) return jsonResponse({ success: false, error: error.message }, 500);
      return jsonResponse({ success: true, data: data || [] });
    }

    // ?transfers=<deal id>[&store=<CODE>] → the deal's move log, oldest first.
    //
    // 0021 and 0081 have been writing it all along -- whole-deal moves and
    // single lines -- and nothing ever read it back, so "why is this pallet at
    // MPL when the paperwork says LEE" still meant asking around. Item rows
    // carry the line's SKU and name so the history reads without the sheet.
    //
    // &store narrows it to moves into or out of that store, the same way the
    // item fetch is scoped: a store has no business with another store's
    // shuffles.
    const transfersFor = url.searchParams.get("transfers");
    if (transfersFor) {
      const tStores = storeList(url.searchParams.get("store"), STORES);
      let tq = supabase.from("b2b_deal_transfers")
        .select("id, kind, item_id, from_store, to_store, moved_by, note, created_at, "
          + "item:b2b_deal_items(sku, line_no, make, model, quantity, condition, disposition, value, cost, offer)")
        .eq("deal_id", transfersFor);
      if (tStores.length) {
        tq = tq.or(`from_store.in.(${tStores.join(",")}),to_store.in.(${tStores.join(",")})`);
      }
      const { data, error } = await tq.order("created_at", { ascending: true }).limit(1000);
      if (error) return jsonResponse({ success: false, error: error.message }, 500);
      return jsonResponse({ success: true, data: data || [] });
    }

    // ?unlisted=1[&store=<CODE,...>] → B2B value still waiting to be listed,
    // per deal per listing store, biggest first.
    //
    // For the Monday "Unlisted B2B value" card (Nick, 2026-10-16). It reads
    // b2b_unlisted_value (0148), the same view the notify digest mails from,
    // so the card and the email can never disagree about a figure. Scoped like
    // every other read here: a store gets its own rows, corp asks for ALL.
    if (url.searchParams.get("unlisted")) {
      const raw = String(url.searchParams.get("store") || "ALL").toUpperCase();
      const uStores = raw === "ALL" ? [] : storeList(raw, STORES);
      if (raw !== "ALL" && !uStores.length) {
        return jsonResponse({ success: false, error: "Unknown store." }, 400);
      }
      let uq = supabase.from("b2b_unlisted_value")
        .select("deal_id, ref, company, store, listing_since, open_lines, unlisted_units, unlisted_value");
      if (uStores.length) uq = uq.in("store", uStores);
      const { data, error } = await uq.order("unlisted_value", { ascending: false }).limit(1000);
      if (error) return jsonResponse({ success: false, error: error.message }, 500);
      return jsonResponse({ success: true, data: data || [] });
    }

    // ?proof_file=<proof id> → the attachment itself.
    //
    // Streamed through here rather than handed out as a signed URL, for the same
    // reason the signature is: a signed URL keeps working after it leaves the
    // page, and this is evidence about a named client.
    //
    // IT COMES BACK WITH A FILENAME, and that is not cosmetic. Without a
    // Content-Disposition the browser names the download after the URL path --
    // so a .msg saved as "b2b-deals", with no extension, which Windows cannot
    // open with anything. Nick, 2026-09-10: "It saves it as just a file. What
    // would I open it with". Named properly it lands as "<subject>.msg" and
    // double-clicks straight into Outlook, which is the entire point of keeping
    // the original message rather than a transcription of it.
    const proofFile = url.searchParams.get("proof_file");
    if (proofFile) {
      const { data: pr } = await supabase.from("b2b_approval_proofs")
        .select("file_path, mime, label, from_addr, sent_on").eq("id", proofFile).maybeSingle();
      if (!pr?.file_path) return jsonResponse({ success: false, error: "That entry has no attachment." }, 404);
      const dl = await supabase.storage.from("b2b-proofs").download(pr.file_path);
      if (dl.error || !dl.data) return jsonResponse({ success: false, error: "Couldn't read that attachment." }, 500);

      // The extension has to come from the stored MIME, not from the label: the
      // label is the subject line and routinely ends in something that looks
      // like an extension ("Re: pricing v2.1", "invoice.pdf?").
      const ext = PROOF_MIMES[String(pr.mime || "")]
        || String(pr.file_path).split(".").pop()
        || "bin";
      // Windows refuses \ / : * ? " < > | in a filename, and a Content-Disposition
      // header cannot carry a raw newline or quote at all.
      const base = String(pr.label || "client email")
        .replace(/[\\/:*?"<>|\r\n]+/g, " ")
        .replace(/\s+/g, " ")
        .trim()
        .slice(0, 80) || "client email";
      const name = `${base}.${ext}`;
      // Two spellings on purpose. filename= must be ASCII, so it carries a
      // stripped version for anything old or fussy; filename*= carries the real
      // one, percent-encoded, and every current browser prefers it. A subject
      // with an accent or an em dash in it would otherwise arrive mangled or
      // truncated at the first byte the header cannot hold.
      const ascii = name.replace(/[^\x20-\x7E]/g, "_");
      return new Response(await dl.data.arrayBuffer(), {
        headers: {
          ...corsHeaders,
          "Content-Type": pr.mime || "application/octet-stream",
          "Content-Disposition":
            `attachment; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(name)}`,
          "Cache-Control": "private, max-age=60",
        },
      });
    }

    // ?prevals=1[&store=<CODE>] → the evaluation list.
    //
    // Unbounded in principle but tiny in practice, and unlike the board there is
    // no open/finished split worth paging: an evaluation is a page of numbers,
    // not a pipeline. A store-scoped request gets only its own -- an evaluation
    // belongs to whoever is having the conversation.
    if (url.searchParams.get("prevals")) {
      const pStore = String(url.searchParams.get("store") || "ALL").toUpperCase();
      const pOne = !!pStore && pStore !== "ALL";
      let q = supabase.from("b2b_preval_list")
        .select(pOne ? SCOPED_PREVAL_COLS : PREVAL_COLS)
        .order("created_at", { ascending: false }).limit(2000);
      if (pOne) q = q.eq("store", pStore);
      const { data, error } = await q;
      if (error) return jsonResponse({ success: false, error: error.message }, 500);
      return jsonResponse({ success: true, data: data || [], meta: { wipe_fee: await wipeFeeNow(supabase) } });
    }

    // ?preval_id=<uuid> → that evaluation's lines, shaped exactly like deal line
    // items so the one item editor can render either without knowing which.
    const prevalId = url.searchParams.get("preval_id");
    if (prevalId) {
      const { data, error } = await supabase.from("b2b_preval_items")
        .select(PREVAL_ITEM_COLS).eq("preval_id", prevalId)
        .order("sort_order", { ascending: true })
        .order("line_no", { ascending: true }).limit(5000);
      if (error) return jsonResponse({ success: false, error: error.message }, 500);
      return jsonResponse({
        success: true,
        data: (data || []).map((it: any) => ({
          ...it,
          // The fields a deal line has and an evaluation line cannot. Present
          // and empty rather than absent: the shared renderer reads them, and
          // undefined would paint as the string "undefined".
          sku: null, serials: "", serial_list: [], listings: [],
          listed_qty: 0, recycled_qty: 0, wiped_qty: 0,
          qty_value_total: it.disposition === "recycle" ? 0 : it.value * it.quantity,
          qty_offer_total: it.offer * it.quantity,
          qty_wipe_total: it.wipe_required ? it.wipe_fee * it.quantity : 0,
          qty_shipping_total: it.shipping_cost * it.quantity,
        })),
      });
    }

    // ?deal_id=<uuid>[&store=<CODE>] → that deal's line items, each with the
    // Shopify listings its units became. Two queries indexed on deal_id rather
    // than a per-item fan-out, then grouped here.
    //
    // &store SCOPES THE LINES, AND IT IS THE SERVER THAT HAS TO DO IT.
    // Nick, 2026-09-10: "each store can only see the part of the B2b DEAL that
    // was actually brought to their store." Filtering in the browser would mean
    // shipping every store's lines -- and the deal's whole commercial picture --
    // to every store on it, and calling that privacy. So the rows never leave
    // here.
    //
    // The rule is `listing_store = store OR listing_store IS NULL`, one
    // predicate covering both ends of the pipeline:
    //   * before acceptance nothing is assigned, so a pricing store still sees
    //     every line, which is exactly what it needs;
    //   * from acceptance on every line carries a store, so a listing store sees
    //     only its own.
    // Unassigned lines staying visible is the safe direction of the two -- an
    // unassigned line has not been brought to anybody else's store yet.
    //
    // Corp passes no store, or ALL, and sees the deal whole.
    const dealId = url.searchParams.get("deal_id");
    if (dealId) {
      // A store list scopes to those stores' lines and nobody else's,
      // rather than the whole deal.
      const scopeItems = storeList(url.searchParams.get("store"), STORES);
      let itemQ = supabase.from("b2b_deal_items")
        .select(ITEM_COLS).eq("deal_id", dealId);
      if (scopeItems.length) itemQ = itemQ.or(`listing_store.in.(${scopeItems.join(",")}),listing_store.is.null`);
      const [{ data, error }, { data: listings, error: lErr }] = await Promise.all([
        itemQ
          .order("sort_order", { ascending: true })
          .order("line_no", { ascending: true }).limit(5000),
        supabase.from("b2b_item_listings")
          .select("id,item_id,shopify_barcode,listed_by,listed_at,units").eq("deal_id", dealId)
          .order("listed_at", { ascending: true }).limit(20000),
      ]);
      if (error) return jsonResponse({ success: false, error: error.message }, 500);
      if (lErr) return jsonResponse({ success: false, error: lErr.message }, 500);

      const byItem: Record<string, any[]> = {};
      for (const l of listings || []) (byItem[l.item_id] ||= []).push(l);

      return jsonResponse({
        success: true,
        data: (data || []).map((it: any) => {
          const done = it.listed_qty + it.recycled_qty;
          return {
            ...it,
            listings: byItem[it.id] || [],
            serial_list: serialList(it.serials),
            qty_value_total: it.disposition === "recycle" ? 0 : it.value * it.quantity,
            qty_offer_total: it.offer * it.quantity,
            qty_wipe_total: it.wipe_required ? it.wipe_fee * it.quantity : 0,
            qty_shipping_total: it.shipping_cost * it.quantity,
            outstanding: Math.max(0, it.quantity - done),
            satisfied: done >= it.quantity,
          };
        }),
      });
    }

    // ?store=ALL|<CODE> → the board.
    // Open deals come back in full because they are the working set and it is
    // bounded by how much work is actually in flight. Finished deals are the
    // unbounded half, so only the recent tail rides along; ?archive=N pages
    // deeper and the response says when it truncated.
    //
    // A comma list scopes to several stores at once (built for the old
    // Multi-Store Manager role, retired 2026-11-08; kept as generic scoping). Codes are
    // checked against the known list, which also means nothing from the query
    // string reaches the filter below unvetted.
    const rawStore = String(url.searchParams.get("store") || "ALL").toUpperCase();
    const stores = rawStore === "ALL" ? [] : storeList(rawStore, PRICING_LOCATIONS);
    if (rawStore !== "ALL" && !stores.length) {
      return jsonResponse({ success: false, error: "Unknown store." }, 400);
    }
    const oneStore = stores.length > 0;
    const archiveWanted = Math.min(ARCHIVE_MAX, Math.max(0, intOr(url.searchParams.get("archive"), ARCHIVE_DEFAULT)));
    // listing_stores is in here because a SPLIT deal names its stores only on
    // the items -- b2b_deals.listing_store is null when a deal is split, so the
    // two original predicates would hide the deal from every store working it.
    // The roll-up column exists precisely so this stays one indexed predicate
    // (GIN, `cs` = contains) rather than a join against the items.
    const scoped = (q: any) => oneStore
      ? q.or(stores.map((st) =>
          `pricing_store.eq.${st},listing_store.eq.${st},listing_stores.cs.{${st}}`).join(","))
      : q;
    // A board scoped to one store is a store user's board, and they have no
    // business with the client's contact details -- see CONTACT_COLS. Corp asks
    // for ALL and still gets them.
    const cols = oneStore ? SCOPED_DEAL_COLS : DEAL_COLS;

    const openQ = scoped(
      supabase.from("b2b_deal_list").select(cols)
        .not("stage", "in", `(${TERMINAL.join(",")})`)
        .order("created_at", { ascending: false }).limit(2000),
    );
    const archiveQ = scoped(
      supabase.from("b2b_deal_list").select(cols)
        .in("stage", TERMINAL)
        .order("stage_changed_at", { ascending: false }).limit(Math.max(1, archiveWanted)),
    );
    const countQ = scoped(
      supabase.from("b2b_deal_list").select("id", { count: "exact", head: true }).in("stage", TERMINAL),
    );

    const [open, archive, counted, wipeFee] = await Promise.all([openQ, archiveQ, countQ, wipeFeeNow(supabase)]);
    if (open.error) return jsonResponse({ success: false, error: open.error.message }, 500);
    if (archive.error) return jsonResponse({ success: false, error: archive.error.message }, 500);

    const archiveRows = archiveWanted === 0 ? [] : (archive.data || []);
    const archiveTotal = counted.count ?? archiveRows.length;
    const rows = [...(open.data || []), ...archiveRows];
    if (oneStore) await narrowSplitRows(supabase, rows, stores);
    return jsonResponse({
      success: true,
      data: rows,
      meta: {
        open: (open.data || []).length,
        archive_shown: archiveRows.length,
        archive_total: archiveTotal,
        archive_truncated: archiveTotal > archiveRows.length,
        // So the pricing screen can show what a wipe costs without needing the
        // CEO-only settings endpoint.
        wipe_fee: wipeFee,
      },
    });
  } catch (err: any) {
    if (err instanceof Invalid) return jsonResponse({ success: false, error: err.message }, 400);
    return jsonResponse({ success: false, error: err.message }, 500);
  }
});

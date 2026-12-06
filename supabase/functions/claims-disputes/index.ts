// ============================================================================
// claims-disputes — the manager side of "our money is held or not lining up".
//
//   GET  ?stores=OVL,LEE                 what the tool shows for those stores
//   POST {action:'sync', stores:[...]}   re-read eBay cases (throttled per store)
//   POST {action:'review', item_type, item_key, status, note, by_name}
//          status 'still_open'  check-in; hides it for its timeframe. Note optional.
//          status 'resolved'    settled, and WHY. Note required (>= 10 chars).
//          Every 'resolved' is FACT-CHECKED (0164) — see factCheck / stateOf.
//   POST {action:'dm_confirm' | 'dm_send_back', item_type, item_key, note, by_name}
//          the DM's answer to a resolution the system disagreed with (0164).
//          Send back needs a reason (>= 10 chars); the manager sees it.
//   POST {action:'reopen', item_type, item_key, by_name}
//          drops the review, so the item is due again at once
//   POST {action:'open_claim', item_type, item_key, reason_type, case_number, ...}
//          a refunded item-not-received, or a mismatch, gets its carrier /
//          Shopify claim (case_key alone still works, and means an eBay case)
//   POST {action:'link_claim', item_type, item_key, claim_id, by_name}
//          ...or is pointed at a claim that was already opened
//
//   ops (secret) — for the store-by-store data checks, any store:
//   GET  ?action=sync&stores=OVL&secret=<ops>[&force=1]
//   GET  ?action=detail&store=OVL&kind=inquiry|case|return&id=<n>&secret=<ops>
//   GET  ?action=factcheck&key=<case_key>&secret=<ops>   the refunded-INR fact
//                                             check's two reads, nothing saved
//   GET  ?stores=LEE&preview=1&secret=<ops>   list a store not yet rolled out,
//                                             including the not-yet-due items
//
// WHAT THIS IS FOR. refund-mismatch emails a manager every morning about orders
// reversed on one marketplace and not the other, but it cannot hear back. A
// mismatch can be completely fine — OVL refunded an eBay buyer, claimed the
// damage on Shopify insurance instead of refunding Shopify, and won — and only
// a person knows that. This is where the person says so. See 0102 / 0103.
//
// ----------------------------------------------------------------------------
// ONE RULE FOR WHEN AN ITEM SHOWS UP, FOR EVERY KIND OF ITEM (Ethan, 2026-09-22)
//
// "Mismatches are checked every day but only show up if one has been open for 3
// days or more unless marked as open. That would also be when it shows up in the
// tool. That needs to be consistent for all of the items."
//
//   1. Checked every day.
//   2. Invisible until it has been open THRESHOLD_DAYS[type] whole Chicago
//      calendar days — the same count refund-mismatch uses, so the tool and the
//      email agree about the same order on the same morning.
//   3. From then on it is "Check-in due" every day until it is settled by the
//      marketplace or resolved (with a reason) by a manager.
//   4. "Still open" takes it off the list for THRESHOLD_DAYS[type] days, then
//      it is due again.
//
// `stateOf` is the only place that rule is written. The combined morning email,
// when it is built, must call it rather than re-deriving it — two copies of this
// rule is how the tool and the email would come to disagree.
//
// Step 2 is SUSPENDED while IGNORE_TIMEFRAMES is on — see that constant.
//
// The other exception is a plain return, which is listed and never worked: see
// `keep` in `list`. Nothing is asked of a manager there, so nothing is held back.
//
// Mismatches keep the detector's month-end tightening (1 day in the last 4 days
// of a month) because that is what the existing email does. Other types do not
// have it yet: it was written for the CFO's month-end list, which is about
// mismatches. Revisit with the email.
//
// ----------------------------------------------------------------------------
// ANSWER EBAY FIRST (0107, narrowed by 0108 — Ethan 2026-09-22). eBay stamps
// every history entry BUYER / SELLER / SYSTEM, so `awaitingReply` knows whose
// move it is without anyone being asked. While it is ours the item is
// `needs_reply`: due every day, and it CANNOT BE CHECKED IN — the server refuses
// that, it is not merely hidden. Snoozing something eBay is waiting on is the
// one move this exists to prevent.
//
// Nobody can assert their way past it either. 0107 had an "I responded on eBay"
// button; Ethan tried it and cut it the same afternoon ("I want to make sure
// that they can't mark it responded if it hasn't been"). The only thing that
// clears the state is a SELLER entry in eBay's own history, which every sweep
// reads. What a manager may still do is mark it RESOLVED with a reason, and eBay
// closing the case settles it — both are outcomes, not claims about having
// pressed send. Payment disputes and chargebacks join this gate when their
// scopes arrive.
//
// ----------------------------------------------------------------------------
// A REFUNDED ITEM-NOT-RECEIVED NEEDS A CLAIM. INRs sit with the returns and
// cases, but if the buyer was refunded the money only comes back through a
// carrier or Shopify claim. So a refunded INR shows at once — the refund has
// already happened, there is nothing to wait for — as "Refunded — needs a
// claim", and cannot be resolved by a note: only by opening or linking a claim.
// While that claim is In Progress the INR is covered (the claim has its own
// 7-day check-in in the Claims tab); once the claim is Recovered or Denied, the
// INR is settled. How "refunded" is detected: see 0103 and `readOutcome`.
//
// The same is true of a MISMATCH with a claim (0105). A mismatch stays open for
// exactly one reason — an insurance claim is being filed for it — so the tool
// opens the claim from the mismatch, links the two, and the claim's own check-in
// takes over from there. Nothing is written until the claim is actually saved.
//
// ----------------------------------------------------------------------------
// ROLLED OUT ONE STORE AT A TIME. ROLLOUT_STORES is who sees the data. OVL
// first: build, check the data against Seller Hub and Shopify, tune the design,
// then add the next store. The ops `preview` read exists so the next store's
// data can be checked BEFORE its manager sees it. The tabs themselves are always
// in the page; a store that is not switched on yet is told so.
//
// ----------------------------------------------------------------------------
// ⚠️ READ-ONLY AGAINST EBAY, ENFORCED THE SAME WAY refund-mismatch DOES IT.
//
// The Post-Order API that lists cases is the same API that RESPONDS to them:
//   read    GET  /post-order/v2/return/search,  /inquiry/{id}
//   refund  POST /post-order/v2/return/{id}/issue_refund
// so `ebayGet` accepts only the anchored search and single-object URLs below and
// hard-codes GET as a second, independent guard. Nothing here responds to,
// refunds or closes anything on eBay; a manager does that on eBay, by hand.
// Writes go only to this feature's own tables, plus a new shopify_claims row
// when a manager opens a claim from here (the same row submit_claim writes).
// refund_mismatch_state is READ here, never written — it belongs to the detector.
//
// AN UNKNOWN STAYS AN UNKNOWN. A failed sweep leaves rows as the last good one
// left them, and says so in ebay_case_sync. A closed INR whose outcome could not
// be read is shown as due, not as settled — it may be a refund nobody claimed.
//
// ----------------------------------------------------------------------------
// PAYMENT DISPUTES AND CHARGEBACKS (0112, 2026-09-23). A buyer went past us to
// their bank or to eBay. Same card for both sites, because to a manager they are
// the same object: our money is held, there is a HARD deadline, and either we
// answered it or we did not.
//
// They are the strongest case for this whole tool. The first read found SEVEN
// open disputes worth $2,168.36 across four stores and NOT ONE had evidence
// submitted; two were due that afternoon. OVL #KS01-13765 ($102) had been lost
// outright the day before without a response — the only one of twelve losses
// with no evidence sent, against ten of ten wins WITH it.
//
// A DISPUTE IS NEVER "TOO NEW TO SHOW". Every other type waits its timeframe
// because acting on day one is pointless. A dispute arrives with a deadline
// attached, so that rule is off for it — see `stateOf`.
//
// THE SITE'S WORD, NEVER OURS (the 0108 principle again). Shopify stamps
// `evidenceSentOn` and moves the status off NEEDS_RESPONSE; eBay moves a dispute
// off ACTION_NEEDED. Both are read. There is no "I answered it" button, for the
// same reason there is no longer one on eBay cases.
//
// Two traps that cost an afternoon on 2026-09-23, both worth knowing before
// touching this:
//   - eBay's payment-dispute endpoints answer on apiz.ebay.com, NOT api.ebay.com,
//     although they are part of the same Fulfillment API whose order/ resource is
//     on api. The wrong gateway returns 404 with a ZERO-LENGTH body and no
//     content-type, which reads exactly like a missing scope and is not.
//   - Shopify needed no new scope at all. read_shopify_payments_accounts, which
//     the app already had, reaches shopifyPaymentsAccount.disputes with full
//     detail. The re-install everyone expected was never necessary.
// eBay's sell.payment.dispute IS needed, and is per-store consent — until Ethan
// signs in, that half reports itself as not connected rather than as broken.
//
// ----------------------------------------------------------------------------
// PAYMENTS — SHOPIFY ORDERS WE HAVE NOT BEEN PAID FOR (0119, 2026-09-28). The
// CFO's month-end list had two LEE lines with no eBay side at all — "CC
// expiring" and "partially fulfilled" — and Ethan: "I would call the tab
// Payments and then store those two things there." Both are one fact: Shopify
// says money is still owed on the order. See 0119 for what the first read found.
//
// A web order is authorized when placed and charged when fulfilled, so an
// authorized order is normal, not a problem — 17 of them on the first read, all
// under a week old. What turns one into a problem is the AUTHORIZATION RUNNING
// OUT (7 days on Shopify Payments), because after that Shopify cannot charge the
// card at all. So a payment runs on the card's clock, like a dispute runs on the
// site's: hidden until PAYMENT_WARN_DAYS before the authorization expires, then
// due every day, and it CANNOT be checked in or quietly resolved while the card
// can still be charged — charging it (fulfilling the order) or cancelling it on
// Shopify is the fix, and the next read clears it by itself. Once the card can
// no longer be charged (expired, or a partial payment whose balance was never
// authorized) the item shows at once, and a check-in or a written resolution
// works, because what is left is collecting another way or writing it off.
// ============================================================================
import { createClient } from "https://esm.sh/@supabase/supabase-js@2";

const SUPABASE_URL = Deno.env.get("SUPABASE_URL") || "";
const SERVICE_KEY = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") || "";
const OPS_SECRET = "sp33ks-sync-k3y-2026-x9mq";

const STORES = ["OVL", "LEE", "WSP", "MPL", "BAL"];
// Who sees the Mismatches / eBay Cases tabs. Add a store only after its data
// has been checked with ?preview=1 (see header). All five since 2026-09-22:
// Ethan wants every store populated with what is open now while this is built.
const ROLLOUT_STORES = ["OVL", "LEE", "WSP", "MPL", "BAL"];

// BUILD MODE — OFF SINCE 2026-09-23, WHICH IS THE LAUNCH.
// It was on so that each store's list could be compared against Seller Hub on
// the day, with nothing held back (Ethan, 2026-09-22: "let's populate them as
// they show now ignoring the timeframe rules. upon launch ... we can have the
// timeframes going correctly"). It came off when the daily emails were switched
// on, because that is the moment the bar starts meaning something: with mail
// going out, "too new to show yet" is the difference between telling a manager
// about something they could not possibly have acted on and not.
//
// With FIRST_SHOW_DAYS at 1 the practical effect is one day — an item opened
// today waits until tomorrow. Turn it back on only to compare against Seller Hub
// again, and turn it off after.
const IGNORE_TIMEFRAMES = false;

// Item-not-received cases older than this are dropped from the tool entirely
// (Ethan, 2026-09-22: "Any INR from before August we can just ignore now") —
// they are past the carriers' claim windows, so there is nothing to recover and
// listing them only buries the ones that can still be claimed.
const INR_FROM = "2026-08-01";

// --- the timeframe per type, in whole Chicago days ---------------------------
// THESE WERE ONE NUMBER UNTIL 2026-09-23, because Ethan had asked for the bar to
// show something and the bar to re-show it to be the same. They are two now, and
// the reason is that he changed only ONE of them: "have mismatches and all other
// first alert you after 1 day of being active ... Cases, chargebacks, and
// disputes show up 1 day after being opened". That is the FIRST alert — how fast
// we notice. How long a manager who has already told us they are working
// something gets left alone is a different question, and collapsing it to one
// day would make "Still open" buy a single day, which is no answer at all.
// Say the word and they collapse back to one number.
//
// FIRST_SHOW_DAYS: how old anything must be before it is alerted on. One number
// for every type now, so there is one answer to "when does this reach me".
const FIRST_SHOW_DAYS = 1;

// CHECKIN_DAYS: how long a manager's own "Still open" hides an item.
//   mismatch    3  the detector's own bar (1 in the last 4 days of a month)
//   ebay_case   2  eBay gives a seller ~3 business days before it steps in
//   dispute     3  barely reachable: while the site waits on evidence a dispute
//                  cannot be checked in at all, and once we have answered there
//                  is nothing due from us.
//   payment     3  only reachable once the card can no longer be charged, when
//                  the manager is chasing the customer another way.
//   label       2  "Called the carrier" (0229): USPS/UPS usually answer a trace
//                  inside two days; no scan by then and it is due again.
const CHECKIN_DAYS: Record<string, number> = { mismatch: 3, ebay_case: 2, dispute: 3, payment: 3, label: 2 };
// PAYMENTS RUN ON THE CARD'S CLOCK (0119). An authorized order shows this many
// Chicago days before its authorization runs out — day 5 of Shopify's 7 — so a
// manager has two mornings to fulfil it or cancel it. Earlier than that it is
// just an order nobody has shipped yet, which is most of them on any given day.
const PAYMENT_WARN_DAYS = 2;
// An authorization with no expiry on it (a gateway that does not report one) is
// treated as Shopify Payments' own 7 days from the order, rather than as never
// expiring — the expensive direction to be wrong in is "it can wait".
const AUTH_FALLBACK_DAYS = 7;
// How long a manager has to put right a "resolved" the site disagrees with
// before it goes to the DM (Ethan, 2026-09-23: "if someone falsely resolves it
// and doesn't un-resolve it after 2 days, it escalates to me"). The item is
// never hidden during those two days — it stays due and says who called it
// resolved; the grace is only on who gets told.
const RESOLUTION_GRACE_DAYS = 2;

// THE 4PM ALERT, IN THE FEED (Ethan, 2026-10-08: "add a feed notification for
// the claims and disputes tool only for that 4:00pm due today reminder ... they
// can't snooze it and it doesn't go away until they mark the line item as
// resolved in the tool"). The feed does NOT work out what is due — it lists the
// items claims-disputes-email actually sent a 4pm mail about (hold_email_log,
// kind manager_nudge), so the card and the mail can never disagree about what
// was said, and the card appears the moment the mail goes out.
//
// An item leaves the card when EITHER side says it is dealt with (Ethan,
// 2026-10-08: "resolved can mean either the system recognizes that it's been
// refunded, replied to, etc. or the user ... changes the status"):
//   * the system — these four states. A dispute answered on the site has no
//     Mark resolved button at all, and one the site settled has nothing to
//     resolve.
//   * the manager — a Mark resolved, INCLUDING one the site still disagrees
//     with (resolution_disputed). The honesty rule (0113) is untouched: the
//     tab keeps that item red and it still goes to the DM after
//     RESOLUTION_GRACE_DAYS. Only this card, a nag to the manager who has
//     already answered it, lets go.
// A "Still open" check-in does NOT clear it: that is the tool's snooze, and
// this card has none.
// 0164: `dm_review` too — the manager has answered it and it is the DM's move.
const DUE_ALERT_DONE = ["resolved", "settled", "answered", "covered", "dm_review"];
// The states that need a person, the same three the tab's Needs Attention view
// and the emails' NEED list use.
const NEED_STATES = ["needs_reply", "needs_claim", "due"];

// CLAIMS KEEP THE RULE THEY ALREADY HAVE (Ethan, 2026-09-23: "I believe we have
// timing set already for open claims, reminders, etc. I think we keep those?").
// The Claims tab calls a claim aging when it is in_progress and its last
// check-in — or its creation, if it has never been checked — is over 7 days old
// (_isClaimAging / _claimEffectiveDate in speeks.js). Mirrored here rather than
// re-invented so the email cannot chase a claim the tab thinks is fine, and
// deliberately NOT routed through stateOf: a claim is not on the one-visibility
// rule, it has its own, and Ethan asked for that one to stay.
const CLAIM_AGE_DAYS = 7;
const claimAging = (c: any) =>
  c?.status === "in_progress" &&
  Date.parse(c.last_checked_at || c.created_at) < Date.now() - CLAIM_AGE_DAYS * 86_400_000;
const MISMATCH_MONTH_END_DAYS = 1;
const MONTH_END_WINDOW = 4;
const ITEM_TYPES = Object.keys(CHECKIN_DAYS);
const MIN_REASON = 10;

const SWEEP_DAYS = 120;        // how far back each sweep asks eBay
const SYNC_MIN_MINUTES = 20;   // how often the tool may trigger a sweep, per store
const RECENT_DAYS = 30;        // settled / resolved items stay listed this long
const DETAIL_PER_SWEEP = 60;   // cap on single-object reads per store per sweep

const EBAY_HOSTS: Record<string, string> = {
  production: "https://api.ebay.com",
  sandbox: "https://api.sandbox.ebay.com",
};
// eBay's payment-dispute resources live on a DIFFERENT host to the rest of the
// Fulfillment API. See the header — the wrong one 404s with an empty body.
const ebayZ = (host: string) => host.replace("//api.", "//apiz.");

// shopify_stores.store_code is NULL on all five rows, so the shop domain is the
// only thing identifying a store there. Same map the other functions carry.
const SHOP_BY_STORE: Record<string, string> = {
  OVL: "paymore-overland-park.myshopify.com",
  LEE: "paymore-lees-summit.myshopify.com",
  WSP: "paymore-westport.myshopify.com",
  MPL: "paymore-maplewood.myshopify.com",
  BAL: "paymore-ballwin.myshopify.com",
};
const SHOPIFY_API_VERSION = Deno.env.get("SHOPIFY_API_VERSION") || "2026-07";

// Parsed defensively — see refund-mismatch for why.
let EBAY_APPS: Record<string, any> = {};
{
  const raw = (Deno.env.get("EBAY_APPS") || "").trim();
  for (const attempt of [raw, raw.replace(/[\r\n\t]/g, "")]) {
    if (!attempt) continue;
    try {
      const parsed = JSON.parse(attempt);
      if (parsed && typeof parsed === "object") { EBAY_APPS = parsed; break; }
    } catch { /* try the next form */ }
  }
}

const cors = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
};
const json = (b: unknown, s = 200) =>
  new Response(JSON.stringify(b), { status: s, headers: { ...cors, "Content-Type": "application/json" } });

function secretOk(g: string) {
  if (g.length !== OPS_SECRET.length) return false;
  let d = 0;
  for (let i = 0; i < OPS_SECRET.length; i++) d |= g.charCodeAt(i) ^ OPS_SECRET.charCodeAt(i);
  return d === 0;
}

function parseStores(v: unknown): string[] {
  const list = Array.isArray(v) ? v : String(v || "").split(",");
  const up = list.map((s) => String(s).trim().toUpperCase()).filter(Boolean);
  if (up.includes("ALL")) return [...STORES];
  return [...new Set(up.filter((s) => STORES.includes(s)))];
}
const rolledOut = (stores: string[]) => stores.filter((s) => ROLLOUT_STORES.includes(s));

const num = (v: unknown) => { const n = Number(v); return Number.isFinite(n) ? n : null; };
const daysAgoIso = (d: number) => new Date(Date.now() - d * 86_400_000).toISOString();

// --- Chicago calendar days (same arithmetic as refund-mismatch) --------------
const CHI_DAY = new Intl.DateTimeFormat("en-CA", {
  timeZone: "America/Chicago", year: "numeric", month: "2-digit", day: "2-digit",
});
const chicagoDay = (d: string | Date) => CHI_DAY.format(new Date(d));   // YYYY-MM-DD
function addDays(day: string, n: number): string {
  const [y, m, d] = day.split("-").map(Number);
  return new Date(Date.UTC(y, m - 1, d + n)).toISOString().slice(0, 10);
}
function isMonthEnd(now = new Date()): boolean {
  const [y, m, d] = chicagoDay(now).split("-").map(Number);
  const lastDay = new Date(Date.UTC(y, m, 0)).getUTCDate();
  return (lastDay - d) <= (MONTH_END_WINDOW - 1);
}

// ===========================================================================
// THE ONLY DOOR TO EBAY. Anchored search URLs, or one object by numeric id with
// nothing after it — so .../{id}/issue_refund, .../{id}/close and every other
// action path fail the anchor. GET is hard-coded as a second guard.
// ===========================================================================
const EBAY_SEARCH_RE =
  /^https:\/\/api(?:\.sandbox)?\.ebay\.com\/post-order\/v2\/(?:return|inquiry|casemanagement)\/search\?[^#/]*$/;
const EBAY_DETAIL_RE =
  /^https:\/\/api(?:\.sandbox)?\.ebay\.com\/post-order\/v2\/(?:return|inquiry|casemanagement)\/\d+$/;
// One order, by id, from the Fulfillment API — the only place the order number
// Seller Hub shows can be had for an inquiry or a case (0106). Reads only: that
// API's writes are POSTs to /order/{id}/shipping_fulfillment, which this anchor
// rejects, and ebayGet hard-codes GET anyway.
const EBAY_ORDER_RE =
  /^https:\/\/api(?:\.sandbox)?\.ebay\.com\/sell\/fulfillment\/v1\/order\/[\w-]+$/;
// Payment disputes, on the apiz gateway (0112). The summary search, or one
// dispute by numeric id with NOTHING after it — so /contest, /accept,
// /upload_evidence_file and /update_evidence, which are how a seller actually
// answers a dispute and are all POSTs to .../{id}/<verb>, fail the anchor.
// Answering is a person's job on eBay, exactly as with cases.
const EBAY_DISPUTE_RE =
  /^https:\/\/apiz(?:\.sandbox)?\.ebay\.com\/sell\/fulfillment\/v1\/payment_dispute(?:_summary\?[^#/]*|\/\d+)$/;

// eBay's payout ledger, one order's transactions (0164 fact check). A search
// with a query string and nothing else: the Finances API has no writes on this
// path, but the anchor is kept as tight as the others anyway. Note this token
// also carries sell.finances, which gates issue_refund on the Fulfillment API —
// that path fails EBAY_ORDER_RE's anchor, and GET is hard-coded below.
const EBAY_FIN_RE =
  /^https:\/\/apiz(?:\.sandbox)?\.ebay\.com\/sell\/finances\/v1\/transaction\?[^#/]*$/;

async function ebayGet(url: string, token: string): Promise<any> {
  if (!EBAY_SEARCH_RE.test(url) && !EBAY_DETAIL_RE.test(url)
      && !EBAY_ORDER_RE.test(url) && !EBAY_DISPUTE_RE.test(url) && !EBAY_FIN_RE.test(url)) {
    throw new Error(`refused: not a read-only eBay URL -> ${url.slice(0, 120)}`);
  }
  // Post-Order documents the OAuth user token under the "IAF" scheme. It is
  // what worked on 2026-09-22; Bearer is tried only on a 401.
  //
  // The apiz gateway is the exception and takes Bearer ONLY: it answers IAF with
  // a 400 errorId 1003 "Token type in the Authorization header is invalid:IAF",
  // and because that is not a 401 the fallback below would never fire. Worth
  // knowing that api.ebay.com's own Fulfillment order/ resource DOES accept IAF
  // — all 152 order numbers were read that way — so this is a property of the
  // gateway, not of the API. (2026-09-23)
  const schemes = /^https:\/\/apiz\./.test(url) ? ["Bearer"] : ["IAF", "Bearer"];
  let last = "";
  for (const scheme of schemes) {
    const res = await fetch(url, {
      method: "GET",
      headers: {
        Authorization: `${scheme} ${token}`,
        Accept: "application/json",
        "Content-Type": "application/json",
        "X-EBAY-C-MARKETPLACE-ID": "EBAY_US",
      },
    });
    const text = await res.text();
    if (res.ok) {
      try { return text ? JSON.parse(text) : {}; }
      catch { throw new Error(`eBay ${res.status}: not JSON`); }
    }
    last = `eBay ${res.status}: ${text.slice(0, 200)}`;
    if (res.status !== 401) break;
  }
  throw new Error(last);
}

// Minted per call, never written back to ebay_stores.
async function mintToken(row: any): Promise<string> {
  const creds = EBAY_APPS[row.store_code];
  if (!creds) throw new Error(`no EBAY_APPS entry for ${row.store_code}`);
  const host = EBAY_HOSTS[row.environment as string] || EBAY_HOSTS.production;
  const res = await fetch(`${host}/identity/v1/oauth2/token`, {
    method: "POST",
    headers: {
      "Content-Type": "application/x-www-form-urlencoded",
      Authorization: `Basic ${btoa(`${creds.clientId}:${creds.clientSecret}`)}`,
    },
    body: new URLSearchParams({
      grant_type: "refresh_token",
      refresh_token: row.refresh_token,
      scope: row.scopes || "",
    }),
  });
  const b = await res.json().catch(() => null);
  if (!res.ok || !b?.access_token) throw new Error(`token ${res.status}: ${JSON.stringify(b).slice(0, 160)}`);
  return b.access_token as string;
}

// eBay wraps dates as { value } and amounts as { value, currency }.
const dateOf = (v: any): string | null => {
  const s = v?.value ?? v?.formattedValue ?? v;
  if (!s || typeof s !== "string") return null;
  const d = new Date(s);
  return isNaN(d.getTime()) ? null : d.toISOString();
};
const moneyOf = (...vs: any[]) => {
  for (const v of vs) {
    const n = num(v?.value ?? v?.amount);
    if (n != null) return { amount: n, currency: v?.currency ?? v?.currencyId ?? null };
  }
  return { amount: null, currency: null };
};
// Every Post-Order state vocabulary spells a finished case with CLOSED in it.
// Anything else is money still in question — the safe side to err on.
const isClosed = (...states: any[]) =>
  states.some((s) => typeof s === "string" && /CLOSED/i.test(s));

function mapReturn(m: any, store: string) {
  const ci = m.creationInfo || {};
  return {
    kind: "return", ebay_id: String(m.returnId ?? ""), store_code: store,
    order_id: m.orderId ?? null,
    item_id: ci.item?.itemId ?? m.itemId ?? null,
    item_title: ci.item?.itemTitle ?? null,
    buyer: m.buyerLoginName ?? null,
    // reasonType separates buyer remorse from not-as-described, which decides
    // who pays return shipping. Kept in front of the code.
    reason: [ci.reasonType, ci.reason ?? m.reason].filter(Boolean).join(" · ") || null,
    ebay_status: [m.state, m.status].filter(Boolean).join(" / ") || null,
    is_open: !isClosed(m.state, m.status),
    // What was actually refunded once it has been, the estimate until then. The
    // estimate alone overstated a partial refund: OVL return 5323625965 read
    // $1,379.99 estimated against $690.00 refunded (2026-09-22 check).
    ...moneyOf(m.sellerTotalRefund?.actualRefundAmount, m.sellerTotalRefund?.estimatedRefundAmount, m.buyerTotalRefund?.estimatedRefundAmount),
    opened_at: dateOf(ci.creationDate) ?? dateOf(m.creationDate),
    respond_by: dateOf(m.sellerResponseDue?.respondByDate),
    closed_hint: dateOf(m.lastModifiedDate) ?? dateOf(ci.creationDate),
    raw: m,
  };
}
// Inquiries and cases carry no orderId — only item + transaction, which is the
// legacy order id "<itemId>-<transactionId>". It is also how an inquiry and the
// case it escalated into are recognised as the same sale.
const legacyOrder = (m: any) =>
  m.orderId ?? (m.itemId && m.transactionId ? `${m.itemId}-${m.transactionId}` : null);
function mapInquiry(m: any, store: string) {
  return {
    kind: "inquiry", ebay_id: String(m.inquiryId ?? ""), store_code: store,
    order_id: legacyOrder(m),
    item_id: m.itemId != null ? String(m.itemId) : null, item_title: m.itemTitle ?? null,
    buyer: m.buyer ?? m.buyerLoginName ?? null,
    reason: "ITEM_NOT_RECEIVED",
    ebay_status: m.inquiryStatusEnum ?? m.status ?? null,
    is_open: !isClosed(m.inquiryStatusEnum, m.status),
    ...moneyOf(m.claimAmount),
    opened_at: dateOf(m.creationDate),
    respond_by: dateOf(m.respondByDate),
    closed_hint: dateOf(m.lastModifiedDate) ?? dateOf(m.creationDate),
    raw: m,
  };
}
function mapCase(m: any, store: string) {
  return {
    kind: "case", ebay_id: String(m.caseId ?? ""), store_code: store,
    order_id: legacyOrder(m),
    item_id: m.itemId != null ? String(m.itemId) : null, item_title: m.itemTitle ?? null,
    buyer: m.buyer ?? m.buyerLoginName ?? null,
    reason: m.caseType ?? null,
    ebay_status: m.caseStatusEnum ?? m.status ?? null,
    is_open: !isClosed(m.caseStatusEnum, m.status),
    ...moneyOf(m.claimAmount),
    opened_at: dateOf(m.creationDate),
    respond_by: dateOf(m.respondByDate),
    closed_hint: dateOf(m.lastModifiedDate) ?? dateOf(m.creationDate),
    raw: m,
  };
}

const ENDPOINTS = [
  { path: "return", list: (b: any) => b.members || [], map: mapReturn,
    qs: (from: string, pg: number) => `creation_date_range_from=${from}&limit=200&offset=${pg}` },
  { path: "inquiry", list: (b: any) => b.members || [], map: mapInquiry,
    qs: (from: string, pg: number) => `inquiry_creation_date_range_from=${from}&limit=200&offset=${pg}` },
  { path: "casemanagement", list: (b: any) => b.members || b.cases || [], map: mapCase,
    qs: (from: string, pg: number) => `case_creation_date_range_from=${from}&limit=200&offset=${pg}` },
];

// ---------------------------------------------------------------------------
// WHAT HAPPENED TO THE MONEY, from one inquiry's or case's full detail. The
// two signals that held up against all 34 OVL inquiries and cases (0103):
//   inquiry  a history action "... refund completed"   -> refunded
//   case     sellerOutcome LOSE                         -> refunded
// refundAmounts in the same payload read $0.00 even where money moved, so it is
// deliberately not used. Open items get no outcome — it can still change.
// ---------------------------------------------------------------------------
// The carrier's own word, from the same detail. DELIVERED on a refunded INR is
// the one that matters: eBay may hand the money back with no claim at all.
function readTracking(kind: string, d: any) {
  if (kind === "return") return {};
  const t = (d.inquiryHistoryDetails || d.caseHistoryDetails || {}).shipmentTrackingDetails;
  if (!t) return {};
  return {
    tracking_number: t.trackingNumber ?? null,
    tracking_carrier: t.carrier ?? null,
    tracking_status: t.currentStatus ?? null,
    tracking_at: new Date().toISOString(),
  };
}
const isDelivered = (it: any) => /DELIVERED/i.test(String(it.tracking_status || ""));

// EBAY INTERNATIONAL SHIPPING ORDERS ARE EBAY'S (Ethan, 2026-11-06: BAL case
// 5389732731, $149.99 — "This is an ebay international return, so ebay said
// they would handle this for us"). The parcel went to eBay's US export hub, not
// to the buyer, and eBay runs the return and the case from there. The tell is
// the outbound tracking: carrier "eBayEXPORTS", number "HUB…". Two earlier ones
// (MPL 5387769048, LEE 5381961515) both closed with no refund taken from us.
// Such a case asks nothing of the store — no reply, no claim — so it settles
// with note ebay_international, off the list and out of every mail and card,
// and a resolution on it is never disputed (factCheckRaw). Tracking is only
// read on inquiries and cases (readTracking), so a plain return never matches.
const isEbayIntl = (it: any) =>
  /EBAY\s*EXPORT/i.test(String(it.tracking_carrier || "")) || /^HUB\d/i.test(String(it.tracking_number || ""));

// WHAT A REFUNDED INR ASKS FOR DEPENDS ON WHAT THE CARRIER SAYS (Ethan,
// 2026-11-03). Until this every refunded INR said "open a claim", and on Nov 3
// 23 of them sat unworked for up to three months — partly because for most of
// them a claim was the wrong move:
//   delivered      eBay owes it back, not the carrier — call eBay       (7)
//   returned       it came back to us — put it back in stock            (2)
//   never_scanned  label made, the carrier never had it (MANIFEST), or
//                  no tracking at all — find the device; it may never
//                  have left the store                                  (8, incl. MPL $879.99)
//   lost           in transit / carrier error — the one a claim is for  (6)
// "returned" covers RETURNED, RETURN_TO_SENDER and the like. It is tested
// BEFORE delivered so a "returned — delivered to sender" style status reads as
// back with us, not as delivered to the buyer.
type InrRoute = "delivered" | "returned" | "never_scanned" | "lost";
function inrRoute(it: any): InrRoute {
  const t = String(it.tracking_status || "").toUpperCase();
  if (/RETURN/.test(t)) return "returned";
  if (/DELIVERED/.test(t)) return "delivered";
  if (!t || /MANIFEST|LABEL|PRE_?TRANSIT|INFO_?RECEIVED|CREATED|UNKNOWN/.test(t)) return "never_scanned";
  return "lost";
}
const INR_ROUTE_NOTE: Record<InrRoute, string> = {
  delivered: "delivered_after_refund", returned: "returned_to_us", never_scanned: "never_scanned", lost: "",
};

// EBAY ONLY PAYS BACK FOR 30 DAYS (Ethan, 2026-11-06: "eBay just told me that
// after a case gets closed we only have 30 days for it to be delivered and for
// us to get our money back on it"). Until this the "call eBay" ask on a
// delivered refund ran forever with no date on it, and a resolution saying
// "eBay will pay it back in 24-48 hours" was accepted on Shopify's restock flag
// alone (BAL case 5388587198, $27.99) — then never looked at again, so if eBay
// never paid, nothing would have said so.
//   payback_by       the close day + 30 (Chicago). Shown on every refunded INR,
//                    because a parcel still moving today can still land inside it.
//   PAYBACK_WARN     inside the last 7 days an unrecovered delivered refund goes
//                    into the DM's 8:40 digest, every morning until it is dealt with.
//   PAYBACK_WAIT     "eBay said 24-48 hours" is honest and common, so a resolution
//                    on a delivered refund that eBay's payouts don't back yet is
//                    left standing for 3 days (never past payback_by) while every
//                    sweep re-reads the payouts. Credit shows → it stands for good.
//                    Nothing by then → it is the ordinary 0164 fact-check verdict.
// The window is counted from closed_at, the day our sweep saw it close — at most
// a sweep late, so the date we print is never EARLIER than eBay's.
// Deliberately NOT inferring a delivery date from tracking_at: the 0106 backfill
// read old parcels weeks after they landed, so "first seen delivered" would
// call parcels late that were not.
const EBAY_PAYBACK_DAYS = 30;
const PAYBACK_WARN_DAYS = 7;
const PAYBACK_WAIT_DAYS = 3;
// How long a written-off delivered refund stays in the closed view after eBay's
// window shut. 90 so the five already past it on 2026-11-06 (oldest Sep 3) are
// still listed for the digest's one-time mention.
const WRITTEN_OFF_LISTED_DAYS = 90;
const isRefundedInr = (it: any) => isInr(it) && it.outcome === "refunded";
function paybackBy(it: any): string | null {
  return isRefundedInr(it) && it.closed_at ? addDays(chicagoDay(it.closed_at), EBAY_PAYBACK_DAYS) : null;
}

// WHOSE MOVE IS IT (0107). Every entry in a case or inquiry history is stamped
// BUYER, SELLER or SYSTEM, so the last word tells us whether eBay is waiting on
// us. SYSTEM entries ("Auto Dispose Approve the case") are eBay talking to
// itself and are ignored by both sides.
//
// The field is `actor`. It was first read as `author`, which is silently null on
// every entry — so every open case looked unanswered, including LEE inquiry
// 5386999585 where we had provided tracking two days earlier. Checked against
// the raw payload on 2026-09-22; author/userType are not in it at all.
function readParties(kind: string, d: any) {
  if (kind === "return") return {};
  const hist = ((d.inquiryHistoryDetails || d.caseHistoryDetails || {}).history || []) as any[];
  const latest = (who: string) => hist
    .filter((h) => String(h.actor ?? "").toUpperCase() === who)
    .map((h) => dateOf(h.date)).filter(Boolean).sort().pop() || null;
  return { seller_replied_at: latest("SELLER"), buyer_acted_at: latest("BUYER") };
}
// eBay is waiting on US: still open, and our last word is older than theirs (or
// we have never said anything at all).
const awaitingReply = (it: any) =>
  !!it.is_open && it.kind !== "return" &&
  (!it.seller_replied_at || (!!it.buyer_acted_at && it.seller_replied_at < it.buyer_acted_at));

// THE REPLY WINDOW HAS SHUT (Ethan, 2026-09-23: "I believe eBay doesn't do late
// replies. so when this happens, maybe move the pull to say Missed Reply
// Window?"). Once it has, "answer it on eBay and this clears itself" is false,
// and sending someone to argue a case eBay has stopped listening to wastes an
// afternoon. (A missed reply is NOT a lost case, though — Ethan, 2026-11-06:
// "just cause we didn't reply doesn't mean we will lose the case". eBay still
// decides on what it has, and the item clears itself when eBay closes it. The
// wording on the card and in the mails says so; it no longer calls it lost.)
//
// SHOPIFY IS DELIBERATELY NOT INCLUDED. Shopify has been seen to take evidence
// after evidenceDueBy, and telling a manager not to bother on a chargeback that
// would still have been accepted is the expensive half of this mistake. A
// Shopify deadline that has passed stays actionable and simply reads as overdue.
// eBay says SELLER_RESPONSE_OVERDUE itself on a dispute; for a case there is no
// such flag, so a respond-by date in the past is the signal.
//
// AN INR IS NOT INCLUDED EITHER, and that is not an oversight. Ethan's "eBay
// doesn't do late replies" was answering a question about two escalated CASES.
// An item-not-received REQUEST past its date is a different animal: eBay steps
// in and usually finds for the buyer, but we can still refund, and refunding
// late is far better than eBay doing it for us. Telling a manager the window is
// shut on one they could still act on is the expensive direction to be wrong in,
// so an overdue INR stays due and simply reads as late.
// A PAYMENT's window is the card authorization: once Shopify says the order is
// no longer capturable, nothing pressed on Shopify charges that card again.
const missedWindow = (type: string, it: any) =>
  type === "payment" ? !it.capturable
  : type === "dispute"
    ? it.source === "ebay" && !!it.response_overdue
    : it.kind === "case" && !!it.respond_by && Date.parse(it.respond_by) < Date.now();

function readOutcome(kind: string, d: any) {
  // A return's money is the refund-mismatch detector's business, not this read's.
  if (kind === "return") return {};
  const hist = ((d.inquiryHistoryDetails || d.caseHistoryDetails || {}).history || []) as any[];
  const caseType = kind === "case" ? (d.caseType ?? null) : null;
  const open = kind === "inquiry" ? !isClosed(d.state, d.status) : !isClosed(d.status);
  if (open) return { case_type: caseType, outcome: null, outcome_detail: null };
  if (kind === "inquiry") {
    const hit = hist.find((h) => /refund completed/i.test(String(h.action || "")));
    return hit
      ? { case_type: null, outcome: "refunded", outcome_detail: `${hit.action} ${String(dateOf(hit.date) || "").slice(0, 10)}`.trim() }
      : { case_type: null, outcome: "no_refund", outcome_detail: String(hist[hist.length - 1]?.action || "closed") };
  }
  return d.sellerOutcome === "LOSE"
    ? { case_type: caseType, outcome: "refunded", outcome_detail: "eBay ruled for the buyer" }
    : { case_type: caseType, outcome: "no_refund", outcome_detail: `eBay outcome: ${d.sellerOutcome || "unknown"}` };
}

// ===========================================================================
// DISPUTES — the other door, and the Shopify one. See the header.
//
// Shopify's Admin API reads through POST /graphql.json, so "hard-code GET" is
// not available as a guard here the way it is for eBay. The guard instead is
// that the query is a CONSTANT in this file, never assembled from anything a
// caller sent, and `shopifyRead` refuses any text containing `mutation`. A
// chargeback is answered in the Shopify admin by a person, not from here.
// ===========================================================================
const SHOPIFY_DISPUTES_QL = `{
  shopifyPaymentsAccount {
    disputes(first: 100, reverse: true) {
      edges { node {
        id legacyResourceId status type
        amount { amount currencyCode }
        reasonDetails { reason networkReasonCode }
        evidenceDueBy evidenceSentOn finalizedOn initiatedAt
        order { id name }
      } }
    }
  }
}`;

// `variables` exists so a paged read (0119) can carry Shopify's own cursor
// without the query text ever being assembled — the constant-query guard above
// still holds, and variables cannot turn a query into a mutation.
async function shopifyRead(shop: string, token: string, query: string, variables?: Record<string, unknown>): Promise<any> {
  if (/\bmutation\b/i.test(query)) throw new Error("refused: not a read-only Shopify query");
  const res = await fetch(`https://${shop}/admin/api/${SHOPIFY_API_VERSION}/graphql.json`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-Shopify-Access-Token": token },
    body: JSON.stringify(variables ? { query, variables } : { query }),
  });
  const body = await res.json().catch(() => null);
  if (!res.ok) throw new Error(`Shopify ${res.status}: ${JSON.stringify(body).slice(0, 200)}`);
  if (body?.errors?.length) throw new Error(`Shopify: ${JSON.stringify(body.errors).slice(0, 200)}`);
  return body?.data;
}

// ===========================================================================
// THE FACT CHECK'S TWO OUTSIDE READS (0164). A manager calling a refunded INR
// resolved is a claim that the money is not lost after all. Two things can
// make that true, and both can be looked up rather than taken on trust:
//   1. eBay put the money back — its payout ledger for the order shows the
//      refund credited back (a CREDIT, or a refund/dispute booked as CREDIT),
//      or never charged us a refund at all (eBay covered the buyer itself).
//   2. We have the device back — Shopify shows the order's refund restocked,
//      or the order's own variant is in stock again.
// Either one and the system agrees; neither and it goes to the DM. Both are
// read-only, and a read that FAILS is never read as agreement — it says so in
// `why`, and the DM decides.
// ===========================================================================
const EBAY_ORDER_NO = /^\d{2}-\d{5}-\d{5}$/;
const SHOPIFY_ORDER_FOR_EBAY_QL = `query ($q: String!) {
  orders(first: 5, query: $q) {
    edges { node {
      name sourceIdentifier tags
      customAttributes { key value }
      lineItems(first: 10) { edges { node { sku title variant { id inventoryQuantity } } } }
      refunds { refundLineItems(first: 10) { edges { node { restocked restockType lineItem { sku } } } } }
    } }
  }
}`;
const usd = (n: number) => `$${n.toFixed(2)}`;

async function checkEbayPayback(it: any, ebayRow: any): Promise<{ ok: boolean | null; why: string; evidence: any }> {
  const order = String(it.order_no || "");
  if (!EBAY_ORDER_NO.test(order)) return { ok: null, why: "no eBay order number to look up in eBay's payouts", evidence: null };
  if (!ebayRow?.refresh_token) return { ok: null, why: "no eBay login for this store", evidence: null };
  const host = EBAY_HOSTS[ebayRow.environment as string] || EBAY_HOSTS.production;
  // The ledger only answers inside a date range; from well before the order to
  // now is enough to catch the sale, the refund, and anything after.
  const from = new Date(Date.parse(it.opened_at || it.first_seen || new Date().toISOString()) - 60 * 86_400_000).toISOString();
  const to = new Date().toISOString();
  const filter = `orderId:{${order}},transactionDate:[${from}..${to}]`;
  try {
    const token = await mintToken(ebayRow);
    const d = await ebayGet(`${ebayZ(host)}/sell/finances/v1/transaction?limit=200&filter=${encodeURIComponent(filter)}`, token);
    const txs = ((d?.transactions || []) as any[]).filter((t) =>
      String(t.orderId || "") === order
      || (t.references || []).some((r: any) => String(r.referenceId) === order));
    let sale = 0, out = 0, back = 0;
    for (const t of txs) {
      const amt = Number(t.amount?.value) || 0;
      const type = String(t.transactionType || "");
      const credit = String(t.bookingEntry || "") === "CREDIT";
      if (type === "SALE") sale += credit ? amt : -amt;
      else if (type === "REFUND" || type === "DISPUTE") { if (credit) back += amt; else out += amt; }
      else if (type === "CREDIT" && credit) back += amt;
    }
    const evidence = { sale, refunded_out: out, credited_back: back, transactions: txs.length };
    if (!txs.length) return { ok: null, why: "this order isn't in eBay's payout records", evidence };
    const held = out - back;
    if (held <= 0.01) {
      return { ok: true, why: out > 0
        ? `eBay's payouts show the ${usd(out)} refund credited back to us`
        : "eBay's payouts show no refund charged to us for this order", evidence };
    }
    return { ok: false, why: `eBay's payouts show ${usd(held)} refunded from us and not credited back`, evidence };
  } catch (e) {
    return { ok: null, why: `couldn't read eBay's payouts (${String((e as any)?.message ?? e).slice(0, 80)})`, evidence: null };
  }
}

// THE FALLBACK FOR AN ORDER SHOPIFY WON'T SHOW. Our Shopify tokens don't carry
// read_all_orders, so an order over ~60 days old simply isn't found (see
// shopify-60-day-order-window) — and most of the refunded INRs worth checking
// are that old. eBay's own order still names the SKU we listed it under, and
// Shopify will always show a variant's stock. So: eBay order → SKU → is that
// variant in stock? One honest limit: BAL reuses SKUs across products, so a SKU
// that matches more than one variant proves nothing and is reported as such.
const SHOPIFY_VARIANT_BY_SKU_QL = `query ($q: String!) {
  productVariants(first: 5, query: $q) { edges { node { sku inventoryQuantity product { title } } } }
}`;
async function restockBySku(it: any, ebayRow: any, shopRow: any): Promise<{ ok: boolean | null; why: string; evidence: any }> {
  const order = String(it.order_no || "");
  if (!ebayRow?.refresh_token) return { ok: null, why: "couldn't find the Shopify order for it", evidence: null };
  try {
    const host = EBAY_HOSTS[ebayRow.environment as string] || EBAY_HOSTS.production;
    const o = await ebayGet(`${host}/sell/fulfillment/v1/order/${order}`, await mintToken(ebayRow));
    const skus = [...new Set(((o?.lineItems || []) as any[]).map((l) => String(l.sku || "").trim()).filter(Boolean))];
    if (!skus.length) return { ok: null, why: "the Shopify order is too old to read and eBay's order has no SKU", evidence: null };
    const found: any[] = [];
    for (const sku of skus) {
      const d = await shopifyRead(shopRow.shop, shopRow.access_token, SHOPIFY_VARIANT_BY_SKU_QL, { q: `sku:${JSON.stringify(sku)}` });
      const vs = ((d?.productVariants?.edges || []) as any[]).map((e) => e.node).filter((v: any) => String(v.sku || "") === sku);
      found.push({ sku, variants: vs.map((v: any) => ({ qty: v.inventoryQuantity, title: v.product?.title })) });
      if (vs.length === 1 && Number(vs[0].inventoryQuantity) > 0) {
        return { ok: true, why: `Shopify shows it back in stock (SKU ${sku}, ${vs[0].inventoryQuantity} on hand)`, evidence: { by: "sku", found } };
      }
    }
    const shared = found.find((f) => f.variants.length > 1);
    if (shared) return { ok: null, why: `SKU ${shared.sku} is on ${shared.variants.length} Shopify products, so stock can't prove which one came back`, evidence: { by: "sku", found } };
    if (found.every((f) => !f.variants.length)) return { ok: null, why: `SKU ${skus[0]} isn't in Shopify any more`, evidence: { by: "sku", found } };
    return { ok: false, why: `Shopify doesn't show SKU ${skus[0]} back in stock`, evidence: { by: "sku", found } };
  } catch (e) {
    return { ok: null, why: `couldn't look up the SKU (${String((e as any)?.message ?? e).slice(0, 80)})`, evidence: null };
  }
}

async function checkShopifyRestock(it: any, shopRow: any, ebayRow?: any): Promise<{ ok: boolean | null; why: string; evidence: any }> {
  const order = String(it.order_no || "");
  if (!EBAY_ORDER_NO.test(order)) return { ok: null, why: "no eBay order number to find the Shopify order", evidence: null };
  if (!shopRow?.access_token) return { ok: null, why: "no Shopify login for this store", evidence: null };
  try {
    const d = await shopifyRead(shopRow.shop, shopRow.access_token, SHOPIFY_ORDER_FOR_EBAY_QL, { q: order });
    // Shopify's search is fuzzy (see ebay-shopify-order-join): only an order that
    // really carries this eBay number counts.
    const nodes = ((d?.orders?.edges || []) as any[]).map((e) => e.node).filter((n: any) =>
      String(n.sourceIdentifier || "") === order
      || (n.tags || []).some((t: string) => String(t).includes(order))
      || (n.customAttributes || []).some((a: any) => String(a.value || "").includes(order)));
    if (!nodes.length) return await restockBySku(it, ebayRow, shopRow);
    const restocked: string[] = [];
    const inStock: { sku: string; qty: number }[] = [];
    for (const n of nodes) {
      for (const r of n.refunds || []) for (const e of r.refundLineItems?.edges || []) {
        if (e.node?.restocked) restocked.push(String(e.node.lineItem?.sku || "?"));
      }
      for (const e of n.lineItems?.edges || []) {
        const q = Number(e.node?.variant?.inventoryQuantity);
        if (Number.isFinite(q) && q > 0) inStock.push({ sku: String(e.node.sku || "?"), qty: q });
      }
    }
    const evidence = { orders: nodes.map((n: any) => n.name), restocked, in_stock: inStock };
    if (restocked.length) return { ok: true, why: `Shopify shows it restocked on ${nodes[0].name} (SKU ${restocked[0]})`, evidence };
    if (inStock.length) return { ok: true, why: `Shopify shows it back in stock (SKU ${inStock[0].sku}, ${inStock[0].qty} on hand)`, evidence };
    return { ok: false, why: `Shopify doesn't show the device back in stock (${nodes[0].name})`, evidence };
  } catch (e) {
    return { ok: null, why: `couldn't read Shopify (${String((e as any)?.message ?? e).slice(0, 80)})`, evidence: null };
  }
}

// Both reads, one verdict. Agreement needs a positive answer from at least one;
// "couldn't read" is never agreement.
// EXCEPT A DELIVERED ONE (2026-11-06): the carrier put that device in the
// buyer's hands, so it cannot be on our shelf — a Shopify "restocked" there is
// the checkbox ticked when the refund was keyed, or (BAL) another product on a
// shared SKU. Only eBay's payout proves it; the Shopify read is still stored, and
// a yes from it sends the item to the DM rather than closing it (factCheckRaw).
async function verifyRefundedInr(it: any, ebayRow: any, shopRow: any) {
  const [pay, stock] = await Promise.all([checkEbayPayback(it, ebayRow), checkShopifyRestock(it, shopRow, ebayRow)]);
  const delivered = inrRoute(it) === "delivered";
  const hit = pay.ok ? pay : (stock.ok && !delivered) ? stock : null;
  return {
    fact_verdict: hit ? "agrees" : "disagrees",
    fact_why: hit ? hit.why
      : delivered && stock.ok ? `The carrier says it was delivered to the buyer, so only eBay can pay this back — ${pay.why} (Shopify's restock can't count: ${stock.why})`
      : `The buyer was refunded: ${pay.why}, and ${stock.why}`,
    fact_evidence: { ebay: pay, shopify: stock },
    fact_checked_at: new Date().toISOString(),
  };
}

// A RETURN SETTLED FOR LESS THAN A FULL REFUND (Ethan, 2026-11-05: "as long as
// the eBay partial refund and Shopify show the same partial refund, that should
// be resolved and marked as good"). eBay leaves such a return OPEN in status
// LESS_THAN_A_FULL_REFUND_ISSUED — the buyer can still escalate for a while —
// so on eBay's word alone it sat on the list as needing us, forever red (LEE
// 5331001474, $455.99 of $744.99). The thing a manager would check is whether
// Shopify booked the same refund; if it did, the books agree and there is
// nothing to do. Read-only, like every other read here; a read that fails or
// finds no Shopify order is never taken as agreement.
// Written to the return's outcome/outcome_detail, which a return otherwise
// never uses (readOutcome leaves returns alone).
const SHOPIFY_REFUNDED_FOR_EBAY_QL = `query ($q: String!) {
  orders(first: 5, query: $q) {
    edges { node {
      name sourceIdentifier tags
      customAttributes { key value }
      totalRefundedSet { shopMoney { amount } }
    } }
  }
}`;
const isPartialReturn = (it: any) => it.kind === "return" && /LESS_THAN_A_FULL_REFUND/.test(String(it.ebay_status || ""));
// A plain return whose next move is ours TODAY (Ethan, 2026-11-07): it has
// arrived back (refund the buyer) or eBay is waiting on our label. Same status
// words the card reads (speeks.js _holdReturnAction). Due the day it appears and
// itemised on the managers' morning mail — the other returns are only counted.
const returnActNow = (it: any) => it.kind === "return" && !!it.is_open && it.outcome !== "partial_matched"
  && /ITEM_DELIVERED|WAITING_FOR_RETURN_LABEL|RETURN_LABEL_PENDING/.test(String(it.ebay_status || ""));
const returnActNote = (it: any) => /ITEM_DELIVERED/.test(String(it.ebay_status || "")) ? "return_delivered" : "return_label";
async function checkPartialRefund(it: any, shopRow: any): Promise<{ outcome: string; outcome_detail: string } | null> {
  const order = String(it.order_id || "");
  const ebay = Number(it.raw?.sellerTotalRefund?.actualRefundAmount?.value ?? it.amount);
  if (!EBAY_ORDER_NO.test(order) || !(ebay > 0) || !shopRow?.access_token) return null;
  try {
    const d = await shopifyRead(shopRow.shop, shopRow.access_token, SHOPIFY_REFUNDED_FOR_EBAY_QL, { q: order });
    // Shopify's search is fuzzy — only an order that really carries this eBay number counts.
    const nodes = ((d?.orders?.edges || []) as any[]).map((e) => e.node).filter((n: any) =>
      String(n.sourceIdentifier || "") === order
      || (n.tags || []).some((t: string) => String(t).includes(order))
      || (n.customAttributes || []).some((a: any) => String(a.value || "").includes(order)));
    if (!nodes.length) {
      return { outcome: "partial_unmatched", outcome_detail: `eBay refunded ${usd(ebay)}; couldn't find the Shopify order to compare` };
    }
    const shop = nodes.reduce((a: number, n: any) => a + (Number(n.totalRefundedSet?.shopMoney?.amount) || 0), 0);
    const names = nodes.map((n: any) => n.name).join(", ");
    if (Math.abs(shop - ebay) <= 0.01) {
      return { outcome: "partial_matched", outcome_detail: `eBay and Shopify (${names}) both show ${usd(ebay)} refunded` };
    }
    return { outcome: "partial_unmatched", outcome_detail: `eBay refunded ${usd(ebay)} but Shopify (${names}) shows ${usd(shop)}` };
  } catch {
    return null;   // couldn't read — try again next sweep, decide nothing
  }
}

// ---------------------------------------------------------------------------
// DOES EBAY SHOW THE TRACKING WE ACTUALLY SHIPPED ON? (0227 — Ethan,
// 2026-12-04: "if we ever print a shipping label for an item and void that
// label and then make a new one, eBay does not grab the new label. It grabs the
// original voided one, which then shows the customers that it's never even
// been shipped".) So on every OPEN INR we compare the tracking on eBay's
// request with the Shopify order's live fulfillments. Cancelled fulfillments —
// which is what a voided Shopify label leaves — are left out of "live", and an
// eBay number found among THEM is said so in words: that is the voided label.
//   match     eBay's number is on a live Shopify fulfillment
//   mismatch  it isn't (or eBay has none and Shopify does) — give eBay the
//             live tracking on the request today (baseState, note tracking_mismatch)
//   unknown   nothing to compare: no Shopify order, no Shopify tracking yet
// Read-only, like the rest. A read that FAILS returns null and decides nothing;
// the next sweep tries again. Shopify hides orders over ~60 days old from our
// tokens (shopify-60-day-order-window), which an INR almost never is.
// ---------------------------------------------------------------------------
const SHOPIFY_TRACKING_FOR_EBAY_QL = `query ($q: String!) {
  orders(first: 5, query: $q) {
    edges { node {
      name sourceIdentifier tags
      customAttributes { key value }
      fulfillments(first: 10) { status trackingInfo(first: 5) { number company } }
    } }
  }
}`;
const normTrack = (s: unknown) => String(s ?? "").replace(/[^0-9A-Z]/gi, "").toUpperCase();
// USPS numbers are sometimes written with the 420+ZIP routing prefix in front,
// so a long number that ends with the other counts as the same parcel.
const sameTrack = (a: string, b: string) => !!a && !!b &&
  (a === b || (Math.min(a.length, b.length) >= 12 && (a.endsWith(b) || b.endsWith(a))));
const DEAD_FULFILLMENT = /CANCEL|ERROR|FAIL/i;
async function checkInrTracking(it: any, shopRow: any): Promise<{ tracking_check: string; tracking_check_detail: string; shopify_tracking: string | null } | null> {
  const order = String(it.order_no || "");
  const unknown = (why: string) => ({ tracking_check: "unknown", tracking_check_detail: why, shopify_tracking: null });
  if (!EBAY_ORDER_NO.test(order)) return unknown("no eBay order number to find the Shopify order");
  if (!shopRow?.access_token) return null;
  try {
    const d = await shopifyRead(shopRow.shop, shopRow.access_token, SHOPIFY_TRACKING_FOR_EBAY_QL, { q: order });
    // Shopify's search is fuzzy — only an order that really carries this eBay number counts.
    const nodes = ((d?.orders?.edges || []) as any[]).map((e) => e.node).filter((n: any) =>
      String(n.sourceIdentifier || "") === order
      || (n.tags || []).some((t: string) => String(t).includes(order))
      || (n.customAttributes || []).some((a: any) => String(a.value || "").includes(order)));
    if (!nodes.length) return unknown("couldn't find the Shopify order");
    const live: { number: string; company: string }[] = [];
    const dead: string[] = [];
    for (const n of nodes) for (const f of n.fulfillments || []) {
      for (const t of f.trackingInfo || []) {
        if (!t?.number) continue;
        if (DEAD_FULFILLMENT.test(String(f.status || ""))) dead.push(normTrack(t.number));
        else live.push({ number: String(t.number), company: String(t.company || "") });
      }
    }
    const names = nodes.map((n: any) => n.name).join(", ");
    const shopList = live.map((t) => `${t.company ? t.company + " " : ""}${t.number}`).join(", ");
    if (!live.length) return unknown(`Shopify (${names}) has no tracking on it yet`);
    const ebay = normTrack(it.tracking_number);
    const ebayWords = ebay ? `${it.tracking_carrier ? it.tracking_carrier + " " : ""}${it.tracking_number}` : "";
    if (!ebay) {
      return { tracking_check: "mismatch", shopify_tracking: shopList,
        tracking_check_detail: `eBay shows no tracking on this order; Shopify (${names}) shipped it on ${shopList}` };
    }
    if (live.some((t) => sameTrack(ebay, normTrack(t.number)))) {
      return { tracking_check: "match", shopify_tracking: shopList, tracking_check_detail: `eBay and Shopify (${names}) both show ${ebayWords}` };
    }
    const voided = dead.some((x) => sameTrack(ebay, x));
    return { tracking_check: "mismatch", shopify_tracking: shopList,
      tracking_check_detail: `eBay shows ${ebayWords}${voided ? " — a label that was voided in Shopify" : ""}; Shopify (${names}) shipped it on ${shopList}` };
  } catch {
    return null;
  }
}

async function credsFor(sb: any, store: string) {
  const [{ data: e }, { data: shops }] = await Promise.all([
    sb.from("ebay_stores").select("store_code,refresh_token,scopes,environment").eq("store_code", store).maybeSingle(),
    sb.from("shopify_stores").select("shop,store_code,access_token"),
  ]);
  const shop = (shops || []).find((r: any) => r.store_code === store || r.shop === SHOP_BY_STORE[store]) || null;
  return { ebayRow: e, shopRow: shop };
}
async function verifyFor(sb: any, c: any) {
  const { ebayRow, shopRow } = await credsFor(sb, c.store_code);
  return verifyRefundedInr(c, ebayRow, shopRow);
}

// RE-ASKED WHILE THE DM HAS NOT ANSWERED. A payback eBay posts days after the
// manager's note, or a device restocked after it, should take the item off the
// DM's list by itself — so every sweep re-reads the refunded-INR resolutions
// still waiting on the DM (and ones saved before 0164, which were never
// checked). At most RECHECK_PER_SWEEP per store, and each no oftener than
// RECHECK_HOURS, so a backlog can't turn every page open into a burst of reads.
const RECHECK_PER_SWEEP = 10;
const RECHECK_HOURS = 6;
async function recheckResolutions(sb: any, store: string) {
  const stale = new Date(Date.now() - RECHECK_HOURS * 3_600_000).toISOString();
  const { data: rvs } = await sb.from("hold_reviews").select("item_key,fact_verdict,fact_checked_at")
    .eq("store_code", store).eq("item_type", "ebay_case").eq("status", "resolved").is("dm_status", null)
    .or(`fact_verdict.is.null,and(fact_verdict.eq.disagrees,fact_checked_at.lt.${stale})`)
    .order("fact_checked_at", { ascending: true, nullsFirst: true }).limit(RECHECK_PER_SWEEP);
  if (!rvs?.length) return 0;
  // tracking_status: verifyRefundedInr routes on it (delivered → eBay only).
  // It was missing here, so every re-read judged a delivered refund as "lost".
  const { data: rows } = await sb.from("ebay_cases")
    .select("case_key,store_code,kind,case_type,ebay_id,outcome,order_no,opened_at,first_seen,tracking_status")
    .in("case_key", rvs.map((r: any) => r.item_key));
  // The refund can sit on the escalated case's row, not the inquiry's.
  const ids = (rows || []).map((r: any) => r.ebay_id);
  const { data: refunded } = ids.length
    ? await sb.from("ebay_cases").select("ebay_id").eq("store_code", store).in("ebay_id", ids).eq("outcome", "refunded")
    : { data: [] };
  const refundedIds = new Set((refunded || []).map((r: any) => r.ebay_id));
  const { ebayRow, shopRow } = await credsFor(sb, store);
  let n = 0;
  for (const c of rows || []) {
    if (!isInr(c) || !refundedIds.has(c.ebay_id)) continue;
    const fact = await verifyRefundedInr(c, ebayRow, shopRow);
    await sb.from("hold_reviews").update(fact).eq("item_type", "ebay_case").eq("item_key", c.case_key);
    n++;
  }
  return n;
}

// Shopify's DisputeStatus is the whole state machine, checked against all 29
// disputes the five stores have ever had (2026-09-23):
//   NEEDS_RESPONSE  open, waiting on US   — 0 of 7 had evidenceSentOn
//   UNDER_REVIEW    open, waiting on THEM — we have answered
//   WON / LOST / ACCEPTED / PREVENTED     — finished, finalizedOn set
// evidenceSentOn was set on 10 of 10 wins and absent on every NEEDS_RESPONSE,
// so it is trustworthy as "when we answered".
const SHOPIFY_OPEN = new Set(["NEEDS_RESPONSE", "UNDER_REVIEW"]);
function mapShopifyDispute(n: any, store: string) {
  const st = String(n.status ?? "").toUpperCase();
  const open = SHOPIFY_OPEN.has(st);
  return {
    dispute_key: `shopify:${n.legacyResourceId}`, source: "shopify",
    external_id: String(n.legacyResourceId ?? ""), store_code: store,
    order_no: n.order?.name ?? null, order_id: n.order?.id ?? null,
    item_title: null, buyer: null,
    amount: num(n.amount?.amount), currency: n.amount?.currencyCode ?? null,
    dispute_type: n.type ?? null,
    reason: n.reasonDetails?.reason ?? null,
    reason_code: n.reasonDetails?.networkReasonCode ?? null,
    status_raw: st, is_open: open,
    needs_response: st === "NEEDS_RESPONSE",
    responded_at: n.evidenceSentOn ?? null,
    opened_at: n.initiatedAt ?? null,
    respond_by: n.evidenceDueBy ?? null,
    closed_at: n.finalizedOn ?? null,
    outcome: open ? null : st.toLowerCase(),
    raw: n,
  };
}

// eBay's payment_dispute_summary is nearly content-free: every live dispute on
// 2026-09-23 read paymentDisputeStatus "OPEN" with no deadline and no sign of
// whether we had answered. The documented ACTION_NEEDED never appeared. So the
// summary only establishes that a dispute EXISTS and what it is worth; whether
// it needs us is settled by the detail pass below.
const mapEbayDispute = (m: any, store: string) => {
  const st = String(m.paymentDisputeStatus ?? m.disputeStatus ?? "").toUpperCase();
  const open = !/CLOSED|RESOLVED/.test(st);
  const money = moneyOf(m.amount);
  return {
    dispute_key: `ebay:${m.paymentDisputeId}`, source: "ebay",
    external_id: String(m.paymentDisputeId ?? ""), store_code: store,
    order_no: m.orderId ?? null, order_id: m.orderId ?? null,
    buyer: m.buyerUsername ?? null,
    amount: money.amount, currency: money.currency,
    dispute_type: "CHARGEBACK",
    reason: m.reason ?? null, reason_code: null,
    status_raw: st, is_open: open,
    // Assume it needs us until the detail says otherwise — an unread dispute
    // shown in red is an afternoon wasted; an unread dispute shown as answered
    // is the money.
    needs_response: open,
    opened_at: dateOf(m.openDate),
    closed_at: open ? null : dateOf(m.closedDate) ?? null,
    raw: m,
  };
};

// WHOSE MOVE IS IT, from one dispute's detail — eBay's answer to the `actor`
// question that 0107 settled for cases. Checked against all six open disputes
// on 2026-09-23:
//   sellerResponse absent           still ours, and we can still act
//   SELLER_CONTEST / SELLER_ACCEPT  answered; evidence[].providedDate says when
//   SELLER_RESPONSE_OVERDUE         never answered and the window has SHUT
// availableChoices lists what eBay will still accept from us; it is empty both
// when we have answered and when we are too late, so it cannot be read alone.
// The deadline lives on the evidence entry, not at the top level.
function readEbayDisputeDetail(d: any) {
  const resp = String(d.sellerResponse ?? "").toUpperCase();
  const ev = (d.evidence || [])[0] || {};
  const overdue = resp === "SELLER_RESPONSE_OVERDUE";
  const answered = !!resp && !overdue;
  // SELLER PROTECTION (Ethan, 2026-11-13). eBay's dispute detail has no
  // "protected" field — OVL 03-15322-48948 ($399.99, AUTHORIZATION_FAILED) came
  // back with none — but it says it by what it does NOT ask of us: an open
  // dispute with no sellerResponse, an EMPTY availableChoices and no evidence
  // requests is one eBay is carrying itself, because we qualified for seller
  // protection. Nothing we could submit would be accepted, so it is not ours to
  // chase. Every dispute that does need us lists CONTEST/ACCEPT; an overdue one
  // carries SELLER_RESPONSE_OVERDUE and an answered one SELLER_*, which is why
  // those two are excluded before an empty list is read as protection.
  // THE RULE IS AN INFERENCE, so it never hides anything by itself (Ethan,
  // 2026-11-13: it goes to him to confirm, and only his confirm takes it off the
  // list). It is marked outcome 'protected_suspected' and the sweep files a
  // system resolution for the DM to answer (see the detail pass). If eBay later
  // offers us a choice, the next sweep clears the mark on its own.
  const stillOpen = !/CLOSED|RESOLVED/i.test(String(d.paymentDisputeStatus ?? ""));
  const protectedBySite = stillOpen && !resp
    && Array.isArray(d.availableChoices) && d.availableChoices.length === 0
    && !(Array.isArray(d.evidenceRequests) && d.evidenceRequests.length)
    && !(Array.isArray(d.evidence) && d.evidence.length);
  return {
    ...(protectedBySite ? { outcome: "protected_suspected" } : stillOpen ? { outcome: null } : {}),
    seller_response: resp || null,
    response_overdue: overdue,
    // Overdue still counts as unanswered: the money is at risk and nobody dealt
    // with it. What changes is that it can no longer be fixed by responding, so
    // the card and the refusal say something different (see stateOf and the POST
    // gate).
    needs_response: !answered && !protectedBySite,
    responded_at: answered ? dateOf(ev.providedDate) : null,
    respond_by: dateOf(ev.respondByDate) ?? dateOf(d.respondByDate),
    detail_checked_at: new Date().toISOString(),
  };
}

// One store, both sites. Each source is recorded separately in dispute_sync, so
// "eBay is not connected yet" never reads as "chargebacks are broken".
async function sweepDisputes(sb: any, store: string, ebayRow: any, shopRow: any) {
  const nowIso = new Date().toISOString();
  const out: Record<string, any> = {};

  const save = async (source: string, rows: any[], ok: boolean, detail: string) => {
    if (rows.length) {
      const keys = rows.map((r) => r.dispute_key);
      const { data: prior } = await sb.from("payment_disputes").select("dispute_key,first_seen").in("dispute_key", keys);
      const seenBy: Record<string, string> = Object.fromEntries((prior || []).map((p: any) => [p.dispute_key, p.first_seen]));
      const up = rows.map((r) => ({ ...r, first_seen: seenBy[r.dispute_key] || nowIso, last_synced: nowIso }));
      const { error } = await sb.from("payment_disputes").upsert(up, { onConflict: "dispute_key" });
      if (error) { ok = false; detail = `save: ${error.message}`; }
    }
    await sb.from("dispute_sync").upsert(
      { store_code: store, source, synced_at: nowIso, ok, detail }, { onConflict: "store_code,source" });
    out[source] = { ok, count: rows.length, detail };
  };

  // --- Shopify chargebacks ---
  try {
    if (!shopRow?.access_token) throw new Error("no Shopify credentials");
    const d = await shopifyRead(shopRow.shop, shopRow.access_token, SHOPIFY_DISPUTES_QL);
    const edges = d?.shopifyPaymentsAccount?.disputes?.edges || [];
    const rows = edges.map((e: any) => mapShopifyDispute(e.node, store)).filter((r: any) => r.external_id);
    await save("shopify", rows, true, `${rows.length} read`);
  } catch (e) {
    await save("shopify", [], false, String((e as any)?.message ?? e).slice(0, 200));
  }

  // --- eBay payment disputes ---
  try {
    if (!ebayRow?.refresh_token) throw new Error("no eBay credentials");
    const host = ebayZ(EBAY_HOSTS[ebayRow.environment as string] || EBAY_HOSTS.production);
    const token = await mintToken(ebayRow);
    const rows: any[] = [];
    // open_disputes=true is the short list that matters; a second pass with no
    // filter brings in the ones that closed, for the recently-settled view.
    for (const qs of ["open_disputes=true&limit=200", "limit=200"]) {
      const b = await ebayGet(`${host}/sell/fulfillment/v1/payment_dispute_summary?${qs}`, token);
      for (const m of b?.paymentDisputeSummaries || []) {
        const r = mapEbayDispute(m, store);
        if (r.external_id && !rows.some((x) => x.dispute_key === r.dispute_key)) rows.push(r);
      }
    }
    await save("ebay", rows, true, `${rows.length} read`);

    // Detail pass — this is where "have we answered" actually comes from. Open
    // disputes are re-read every sweep (the answer changes); closed ones once,
    // so the settled list can say how each ended.
    const { data: want } = await sb.from("payment_disputes")
      .select("dispute_key,external_id,is_open")
      .eq("store_code", store).eq("source", "ebay")
      .or("is_open.eq.true,detail_checked_at.is.null")
      .order("opened_at", { ascending: false }).limit(DETAIL_PER_SWEEP);
    let bad = 0;
    for (const p of want || []) {
      try {
        const d = await ebayGet(`${host}/sell/fulfillment/v1/payment_dispute/${encodeURIComponent(p.external_id)}`, token);
        // The detail is kept whole in raw.detail: seller protection (2026-11-13)
        // is read from it, and the summary says nothing about it.
        const { data: cur } = await sb.from("payment_disputes").select("raw").eq("dispute_key", p.dispute_key).maybeSingle();
        const rd = readEbayDisputeDetail(d);
        await sb.from("payment_disputes")
          .update({ ...rd, raw: { ...(cur?.raw || {}), detail: d } })
          .eq("dispute_key", p.dispute_key);
        // A "looks protected" dispute is NOT sent to the DM by the sweep (Ethan,
        // 2026-11-13). It reaches the DM only when the store's manager resolves
        // it — factCheckRaw then reads the resolution as unverifiable.
      } catch { bad++; }
    }
    if (bad) {
      out.ebay.ok = false;
      out.ebay.detail = `${rows.length} read, ${bad} of ${(want || []).length} details unread`;
      await sb.from("dispute_sync").upsert(
        { store_code: store, source: "ebay", synced_at: nowIso, ok: false, detail: out.ebay.detail },
        { onConflict: "store_code,source" });
    }
  } catch (e) {
    const msg = String((e as any)?.message ?? e);
    // 1100 is eBay's "insufficient permissions": the store has not consented to
    // sell.payment.dispute yet. That is a setup step, not a failure, and it is
    // worth saying so in the words the fix needs.
    const notConnected = /\b1100\b|Insufficient permissions|Access denied/i.test(msg);
    await save("ebay", [], false,
      notConnected ? "eBay payment disputes need a one-time sign-in for this store (sell.payment.dispute)" : msg.slice(0, 200));
  }
  return out;
}

// ===========================================================================
// PAYMENTS (0119) — Shopify orders that still owe us money. See the header.
//
// One search finds them: the four financial statuses that mean "not fully
// paid", minus cancelled orders. It was checked against all five stores on
// 2026-09-28 and returned 18 orders — every authorized one, both of the CFO's,
// and two expired ones his list did not have. Same guard as the dispute read:
// the query is a constant, and shopifyRead refuses a mutation.
// ===========================================================================
const UNPAID_SEARCH =
  "(financial_status:authorized OR financial_status:partially_paid OR financial_status:pending OR financial_status:expired) AND -status:cancelled";
const UNPAID_STATUSES = new Set(["AUTHORIZED", "PARTIALLY_PAID", "PENDING", "EXPIRED"]);
const UNPAID_FIELDS = `
  id legacyResourceId name createdAt cancelledAt sourceName
  displayFinancialStatus displayFulfillmentStatus capturable
  totalPriceSet { shopMoney { amount currencyCode } }
  totalOutstandingSet { shopMoney { amount } }
  totalCapturableSet { shopMoney { amount } }
  totalReceivedSet { shopMoney { amount } }
  transactions(first: 10) { kind status authorizationExpiresAt }
  lineItems(first: 10) { nodes { title unfulfilledQuantity } }`;
const UNPAID_QL = `query ($after: String) {
  orders(first: 50, after: $after, sortKey: CREATED_AT, reverse: true, query: ${JSON.stringify(UNPAID_SEARCH)}) {
    pageInfo { hasNextPage endCursor }
    nodes { ${UNPAID_FIELDS} }
  }
}`;
// An order that dropped out of the search is read by id to learn WHY — paid,
// cancelled, refunded — rather than assumed paid. "It stopped matching" is not
// the same thing as "we got the money".
const UNPAID_BY_ID_QL = `query ($ids: [ID!]!) {
  nodes(ids: $ids) { ... on Order { ${UNPAID_FIELDS} } }
}`;
const UNPAID_PAGES = 10;

function mapUnpaidOrder(o: any, store: string) {
  const money = (s: any) => num(s?.shopMoney?.amount) ?? 0;
  const outstanding = money(o.totalOutstandingSet);
  const capAmt = money(o.totalCapturableSet);
  // The LATEST successful authorization is the live one: #MO01-8907 carries two,
  // the first captured on 8/20 and a re-authorization that expired 9/17.
  const auths = (o.transactions || [])
    .filter((t: any) => t.kind === "AUTHORIZATION" && t.status === "SUCCESS" && t.authorizationExpiresAt)
    .map((t: any) => t.authorizationExpiresAt).sort();
  const lines = o.lineItems?.nodes || [];
  const waiting = lines.filter((l: any) => Number(l.unfulfilledQuantity) > 0);
  return {
    order_key: `${store}:${o.legacyResourceId}`, store_code: store,
    order_id: String(o.legacyResourceId), order_name: o.name ?? null,
    source_name: o.sourceName ?? null,
    item_title: (waiting[0] || lines[0])?.title ?? null,
    unfulfilled_items: waiting.reduce((n: number, l: any) => n + Number(l.unfulfilledQuantity || 0), 0),
    total: money(o.totalPriceSet), outstanding,
    capturable: !!o.capturable, capturable_amount: capAmt,
    received: money(o.totalReceivedSet),
    // See 0119: an authorized order reads outstanding 0, so what is owed is both.
    amount: Math.round((outstanding + (o.capturable ? capAmt : 0)) * 100) / 100,
    currency: o.totalPriceSet?.shopMoney?.currencyCode ?? null,
    financial_status: o.displayFinancialStatus ?? null,
    fulfillment_status: o.displayFulfillmentStatus ?? null,
    ordered_at: o.createdAt ?? null,
    auth_expires_at: auths.length ? auths[auths.length - 1] : null,
    raw: o,
  };
}

async function sweepPayments(sb: any, store: string, shopRow: any) {
  const nowIso = new Date().toISOString();
  const done = async (ok: boolean, detail: string, count = 0) => {
    await sb.from("unpaid_order_sync").upsert(
      { store_code: store, synced_at: nowIso, ok, detail }, { onConflict: "store_code" });
    return { ok, count, detail };
  };
  try {
    if (!shopRow?.access_token) throw new Error("no Shopify credentials");
    const rows: any[] = [];
    let after: string | null = null;
    let complete = false;
    for (let page = 0; page < UNPAID_PAGES; page++) {
      const d = await shopifyRead(shopRow.shop, shopRow.access_token, UNPAID_QL, { after });
      for (const o of d?.orders?.nodes || []) if (o?.legacyResourceId) rows.push(mapUnpaidOrder(o, store));
      if (!d?.orders?.pageInfo?.hasNextPage) { complete = true; break; }
      after = d.orders.pageInfo.endCursor;
    }

    const keys = rows.map((r) => r.order_key);
    if (rows.length) {
      const { data: prior } = await sb.from("unpaid_orders").select("order_key,first_seen").in("order_key", keys);
      const seenBy: Record<string, string> = Object.fromEntries((prior || []).map((p: any) => [p.order_key, p.first_seen]));
      const up = rows.map((r) => ({ ...r, is_open: true, closed_at: null, outcome: null,
                                    first_seen: seenBy[r.order_key] || nowIso, last_synced: nowIso }));
      const { error } = await sb.from("unpaid_orders").upsert(up, { onConflict: "order_key" });
      if (error) return await done(false, `save: ${error.message}`, rows.length);
    }

    // CLOSING ONE NEEDS SHOPIFY TO SAY SO. Only after a read that reached the
    // last page — a capped read has not seen every order, and closing the ones
    // it missed would clear money nobody collected.
    let closed = 0;
    if (complete) {
      const { data: open } = await sb.from("unpaid_orders").select("order_key,order_id")
        .eq("store_code", store).eq("is_open", true);
      const gone = (open || []).filter((r: any) => !keys.includes(r.order_key));
      for (let i = 0; i < gone.length; i += 50) {
        const batch = gone.slice(i, i + 50);
        const d = await shopifyRead(shopRow.shop, shopRow.access_token, UNPAID_BY_ID_QL,
          { ids: batch.map((r: any) => `gid://shopify/Order/${r.order_id}`) });
        const nodes = d?.nodes || [];
        for (const r of batch) {
          const o = nodes.find((n: any) => n && String(n.legacyResourceId) === String(r.order_id));
          const st = String(o?.displayFinancialStatus || "").toUpperCase();
          // Still unpaid and not cancelled: the search missed it, so leave it open.
          if (o && !o.cancelledAt && UNPAID_STATUSES.has(st)) continue;
          const outcome = !o ? "deleted" : o.cancelledAt ? "cancelled" : st.toLowerCase();
          await sb.from("unpaid_orders").update({
            ...(o ? mapUnpaidOrder(o, store) : {}),
            is_open: false, closed_at: nowIso, outcome, last_synced: nowIso,
          }).eq("order_key", r.order_key);
          closed++;
        }
      }
    }
    return await done(true, `${rows.length} unpaid${closed ? `, ${closed} cleared` : ""}${complete ? "" : `, stopped at ${UNPAID_PAGES} pages so none were cleared`}`, rows.length);
  } catch (e) {
    return await done(false, String((e as any)?.message ?? e).slice(0, 200));
  }
}

// ===========================================================================
// NOT SCANNED (0229 — Ethan, 2026-12-05). A shipping label the carrier never
// scanned. OVL shipped an order USPS never scanned; the buyer, seeing a label
// with no movement, decided we never sent it and left bad reviews. Shopify
// follows the carrier on every Shopify Shipping label: `inTransitAt` at the
// first scan, `deliveredAt` at delivery. Neither, 24 hours after the label
// (Sundays not counted — scanDueAt), is a parcel to ask the carrier about.
//
// Read-only. Recent orders are read for late unscanned labels; a label already
// on the list is re-read BY ID every sweep, however old, until the carrier scans
// it or the label is voided — the search window must never be what closes one.
// Only carriers Shopify tracks: a hand-typed "Other" number never gets a scan,
// and listing it would be a row nobody can clear.
// ===========================================================================
const LABEL_WINDOW_DAYS = 14;      // labels this new are looked for; older open ones are re-read by id
const LABEL_PAGES = 10;            // 100 orders a page; OVL ships ~30 a day
const LABEL_CARRIER = /USPS|UPS|FEDEX|DHL/i;
const LABEL_FIELDS = `
  legacyResourceId name createdAt cancelledAt
  totalPriceSet { shopMoney { amount currencyCode } }
  lineItems(first: 1) { nodes { title } }
  fulfillments(first: 10) {
    id legacyResourceId status displayStatus createdAt inTransitAt deliveredAt
    trackingInfo(first: 1) { company number url }
  }`;
const LABEL_QL = `query ($after: String, $q: String!) {
  orders(first: 100, after: $after, sortKey: CREATED_AT, reverse: true, query: $q) {
    pageInfo { hasNextPage endCursor }
    nodes { ${LABEL_FIELDS} }
  }
}`;
const LABEL_BY_ID_QL = `query ($ids: [ID!]!) {
  nodes(ids: $ids) { ... on Fulfillment {
    id legacyResourceId status displayStatus inTransitAt deliveredAt
    trackingInfo(first: 1) { company number url }
  } }
}`;
// 24 hours from the label, Chicago Sundays not counted (Ethan's pick: USPS
// doesn't collect Sunday, so a Saturday label is late Monday afternoon).
// Walked in 15-minute steps — exact enough, and only run on unscanned labels.
const CHI_WEEKDAY = new Intl.DateTimeFormat("en-US", { timeZone: "America/Chicago", weekday: "short" });
function scanDueAt(labelIso: string): string {
  let t = Date.parse(labelIso);
  let left = 24 * 60;
  while (left > 0) {
    if (CHI_WEEKDAY.format(new Date(t)) !== "Sun") left -= 15;
    t += 15 * 60_000;
  }
  return new Date(t).toISOString();
}
const isLiveLabel = (f: any) => !!f && String(f.status || "") === "SUCCESS"
  && !!f.trackingInfo?.[0]?.number && LABEL_CARRIER.test(String(f.trackingInfo?.[0]?.company || ""));
function mapLabel(o: any, f: any, store: string) {
  const t = f.trackingInfo?.[0] || {};
  return {
    label_key: `${store}:${f.legacyResourceId}`, store_code: store,
    order_id: String(o.legacyResourceId), order_name: o.name ?? null, fulfillment_id: f.id,
    item_title: o.lineItems?.nodes?.[0]?.title ?? null,
    amount: num(o.totalPriceSet?.shopMoney?.amount), currency: o.totalPriceSet?.shopMoney?.currencyCode ?? null,
    carrier: t.company ? String(t.company).replace(/®/g, "") : null,
    tracking_number: t.number ?? null, tracking_url: t.url ?? null,
    label_at: f.createdAt, due_at: scanDueAt(f.createdAt),
    display_status: f.displayStatus ?? null,
    first_scan_at: f.inTransitAt ?? null, delivered_at: f.deliveredAt ?? null,
  };
}

async function sweepLabels(sb: any, store: string, shopRow: any) {
  const nowIso = new Date().toISOString();
  const now = Date.now();
  const done = async (ok: boolean, detail: string, count = 0) => {
    await sb.from("unscanned_label_sync").upsert(
      { store_code: store, synced_at: nowIso, ok, detail }, { onConflict: "store_code" });
    return { ok, count, detail };
  };
  try {
    if (!shopRow?.access_token) throw new Error("no Shopify credentials");
    // Orders a week older than the label window: an order can wait days to ship.
    const since = new Date(now - (LABEL_WINDOW_DAYS + 7) * 86_400_000).toISOString().slice(0, 10);
    const q = `created_at:>=${since} AND (fulfillment_status:shipped OR fulfillment_status:partial) AND -status:cancelled`;
    const labelFrom = now - LABEL_WINDOW_DAYS * 86_400_000;
    const late: any[] = [];
    let after: string | null = null, labels = 0;
    for (let page = 0; page < LABEL_PAGES; page++) {
      const d = await shopifyRead(shopRow.shop, shopRow.access_token, LABEL_QL, { after, q });
      for (const o of d?.orders?.nodes || []) {
        if (!o?.legacyResourceId || o.cancelledAt) continue;
        for (const f of o.fulfillments || []) {
          if (!isLiveLabel(f) || Date.parse(f.createdAt) < labelFrom) continue;
          labels++;
          if (f.inTransitAt || f.deliveredAt) continue;
          const row = mapLabel(o, f, store);
          if (Date.parse(row.due_at) <= now) late.push(row);
        }
      }
      if (!d?.orders?.pageInfo?.hasNextPage) break;
      after = d.orders.pageInfo.endCursor;
    }

    const keys = late.map((r) => r.label_key);
    if (late.length) {
      const { data: prior } = await sb.from("unscanned_labels").select("label_key,first_seen").in("label_key", keys);
      const seenBy: Record<string, string> = Object.fromEntries((prior || []).map((p: any) => [p.label_key, p.first_seen]));
      const { error } = await sb.from("unscanned_labels").upsert(late.map((r) => ({
        ...r, is_open: true, closed_at: null, outcome: null,
        first_seen: seenBy[r.label_key] || nowIso, last_synced: nowIso })), { onConflict: "label_key" });
      if (error) return await done(false, `save: ${error.message}`, late.length);
    }

    // Every open one the search did not just re-find, read by id: scanned,
    // delivered or voided closes it; still nothing keeps it open, however old.
    let closed = 0;
    const { data: open } = await sb.from("unscanned_labels").select("label_key,fulfillment_id")
      .eq("store_code", store).eq("is_open", true);
    const recheck = (open || []).filter((r: any) => !keys.includes(r.label_key));
    for (let i = 0; i < recheck.length; i += 50) {
      const batch = recheck.slice(i, i + 50);
      const d = await shopifyRead(shopRow.shop, shopRow.access_token, LABEL_BY_ID_QL, { ids: batch.map((r: any) => r.fulfillment_id) });
      const nodes = (d?.nodes || []).filter(Boolean);
      for (const r of batch) {
        const f = nodes.find((n: any) => n.id === r.fulfillment_id);
        const outcome = !f ? "gone"
          : String(f.status || "") !== "SUCCESS" ? "voided"
          : f.deliveredAt ? "delivered" : f.inTransitAt ? "scanned" : null;
        if (!outcome) {
          await sb.from("unscanned_labels").update({ display_status: f.displayStatus ?? null, last_synced: nowIso }).eq("label_key", r.label_key);
          continue;
        }
        await sb.from("unscanned_labels").update({
          is_open: false, closed_at: nowIso, outcome, last_synced: nowIso,
          ...(f ? { display_status: f.displayStatus ?? null, first_scan_at: f.inTransitAt ?? null, delivered_at: f.deliveredAt ?? null } : {}),
        }).eq("label_key", r.label_key);
        closed++;
      }
    }
    return await done(true, `${labels} labels read, ${late.length} not scanned${closed ? `, ${closed} scanned since` : ""}`, late.length);
  } catch (e) {
    return await done(false, String((e as any)?.message ?? e).slice(0, 200));
  }
}

async function sweepStore(sb: any, ebayRow: any) {
  const store = ebayRow.store_code;
  const host = EBAY_HOSTS[ebayRow.environment as string] || EBAY_HOSTS.production;
  const token = await mintToken(ebayRow);
  const from = daysAgoIso(SWEEP_DAYS);
  const rows: any[] = [];
  const notes: string[] = [];
  let failed = false;
  for (const ep of ENDPOINTS) {
    try {
      // Post-Order's offset is a PAGE number starting at 1.
      for (let page = 1; page <= 10; page++) {
        const body = await ebayGet(`${host}/post-order/v2/${ep.path}/search?${ep.qs(from, page)}`, token);
        const items = ep.list(body);
        for (const m of items) {
          const r = ep.map(m, store);
          if (r.ebay_id) rows.push(r);
        }
        const total = num(body?.paginationOutput?.totalEntries ?? body?.total) ?? 0;
        if (items.length < 200 || page * 200 >= total) break;
      }
      notes.push(`${ep.path} ok`);
    } catch (e) {
      failed = true;
      notes.push(`${ep.path}: ${String((e as any)?.message ?? e).slice(0, 160)}`);
    }
  }
  const nowIso = new Date().toISOString();
  if (rows.length) {
    // closed_at: stamped when a sweep sees an item go from open to closed. An
    // item ALREADY closed when first seen is dated from eBay's last-modified
    // date — stamping 120 days of history "closed today" once listed seven
    // hundred finished returns as having just settled.
    const keys = rows.map((r) => `${r.kind}:${r.ebay_id}`);
    const { data: prior } = await sb.from("ebay_cases").select("case_key,closed_at,first_seen,item_title").in("case_key", keys);
    const priorBy: Record<string, any> = Object.fromEntries((prior || []).map((p: any) => [p.case_key, p]));
    const up = rows.map(({ closed_hint, ...r }) => {
      const key = `${r.kind}:${r.ebay_id}`;
      const p = priorBy[key];
      return {
        case_key: key, ...r,
        closed_at: r.is_open ? null : (p?.closed_at || (p ? nowIso : (closed_hint || nowIso))),
        // The search carries no title; keep the one a detail read found, or
        // every sweep would blank it and read it again.
        item_title: r.item_title ?? p?.item_title ?? null,
        first_seen: p?.first_seen || nowIso,
        last_synced: nowIso,
      };
    });
    const { error } = await sb.from("ebay_cases").upsert(up, { onConflict: "case_key" });
    if (error) { failed = true; notes.push(`save: ${error.message}`); }
  }

  // Detail pass: every inquiry and case whose outcome is not settled yet — the
  // open ones (they can still turn into a refund) and closed ones not read yet.
  // Cases are read even when closed because the search summary does not say
  // whether a case is an escalated RETURN or an escalated INR; only the detail
  // does, and only an INR belongs with the INRs.
  // A refunded INR is read again every sweep until the parcel is delivered: a
  // late delivery is money back from eBay without a claim (0106).
  const { data: pending } = await sb.from("ebay_cases").select("case_key,kind,ebay_id")
    .eq("store_code", store).in("kind", ["inquiry", "case"])
    .or("is_open.eq.true,outcome.is.null,and(outcome.eq.refunded,tracking_status.is.null),and(outcome.eq.refunded,tracking_status.neq.DELIVERED)")
    .order("opened_at", { ascending: false }).limit(DETAIL_PER_SWEEP);
  // Titles. The search summaries carry none, and a list of bare item numbers is
  // not something a manager can check against Seller Hub — the 2026-09-22 OVL
  // comparison was done by item title. Read once per item (a title does not
  // change), then never again: the item_title filter stops the re-read.
  const { data: untitled } = await sb.from("ebay_cases").select("case_key,kind,ebay_id")
    .eq("store_code", store).eq("kind", "return").eq("is_open", true).is("item_title", null)
    .limit(DETAIL_PER_SWEEP);
  const { data: pending2 } = await sb.from("ebay_cases").select("case_key,kind,ebay_id")
    .eq("store_code", store).in("kind", ["inquiry", "case"]).is("item_title", null)
    .limit(DETAIL_PER_SWEEP);
  // The order number Seller Hub shows, once per inquiry or case (0106).
  const { data: noOrder } = await sb.from("ebay_cases").select("case_key,kind,ebay_id,order_id")
    .eq("store_code", store).in("kind", ["inquiry", "case"]).is("order_no", null)
    .limit(DETAIL_PER_SWEEP);
  for (const p of noOrder || []) {
    if (!p.order_id) { await sb.from("ebay_cases").update({ order_no: "" }).eq("case_key", p.case_key); continue; }
    try {
      const o = await ebayGet(`${host}/sell/fulfillment/v1/order/${encodeURIComponent(p.order_id)}`, token);
      await sb.from("ebay_cases").update({ order_no: String(o?.orderId || "") }).eq("case_key", p.case_key);
    } catch { await sb.from("ebay_cases").update({ order_no: "" }).eq("case_key", p.case_key); }
  }
  // Cases not yet linked to the return they escalated from (0104). Read once;
  // an INR case names no return and is stamped '' so it is not asked again.
  const { data: unlinked } = await sb.from("ebay_cases").select("case_key,kind,ebay_id")
    .eq("store_code", store).eq("kind", "case").is("return_id", null)
    .limit(DETAIL_PER_SWEEP);
  // Outcome reads first, since those decide what is due; titles after. A case
  // that borrows its title from a return read later in this same pass picks it
  // up on the next sweep instead.
  // Rows read FOR a title. One that has none to give (an escalated INR case
  // names no return) is stamped '' — "tried, none" — so it is not re-read
  // every sweep for a title that will never come.
  const wantTitle = new Set([...(pending2 || []), ...(untitled || [])].map((p: any) => p.case_key));
  const seen = new Set<string>();
  const reads = [...(pending || []), ...(pending2 || []), ...(untitled || []), ...(unlinked || [])]
    .filter((p: any) => !seen.has(p.case_key) && !!seen.add(p.case_key));
  let detailFail = 0;
  for (const p of reads) {
    const path = p.kind === "case" ? "casemanagement" : p.kind;
    try {
      const d = await ebayGet(`${host}/post-order/v2/${path}/${p.ebay_id}`, token);
      // An INR case answers returnId "-1" — no return behind it.
      const returnId = d?.returnId != null && /^\d+$/.test(String(d.returnId)) ? String(d.returnId) : "";
      let title = p.kind === "return" ? d?.detail?.itemDetail?.itemTitle
        : p.kind === "inquiry" ? d?.itemDetails?.itemTitle : null;
      // A case has no title of its own; an escalated return names the return
      // it came from, which does.
      if (!title && p.kind === "case" && returnId) {
        const { data: r } = await sb.from("ebay_cases").select("item_title")
          .eq("case_key", `return:${returnId}`).maybeSingle();
        title = r?.item_title ?? null;
        // A return that closed (escalated) before it was ever read has no
        // title either; read it once, for the case and for the return.
        if (!title) {
          try {
            const rd = await ebayGet(`${host}/post-order/v2/return/${returnId}`, token);
            title = rd?.detail?.itemDetail?.itemTitle ?? null;
            if (title) await sb.from("ebay_cases").update({ item_title: String(title) }).eq("case_key", `return:${returnId}`);
          } catch { /* the case keeps no title; not worth failing the read */ }
        }
      }
      await sb.from("ebay_cases").update({
        ...readOutcome(p.kind, d),
        ...readTracking(p.kind, d),
        ...readParties(p.kind, d),
        ...(p.kind === "case" ? { return_id: returnId } : {}),
        ...(title ? { item_title: String(title) } : wantTitle.has(p.case_key) ? { item_title: "" } : {}),
        detail_checked_at: nowIso,
      }).eq("case_key", p.case_key);
    } catch { detailFail++; }
  }
  if (detailFail) { failed = true; notes.push(`detail: ${detailFail} of ${reads.length} unread`); }
  else if (reads.length) notes.push(`detail ok (${reads.length})`);

  // Partial refunds (see checkPartialRefund). Re-read every sweep until they
  // agree — a Shopify refund keyed a day after eBay's must still clear it.
  // Once matched it is not read again; the sweep is throttled per store anyway.
  const { data: partials } = await sb.from("ebay_cases")
    .select("case_key,kind,order_id,amount,raw,ebay_status,outcome")
    .eq("store_code", store).eq("kind", "return").eq("is_open", true)
    .ilike("ebay_status", "%LESS_THAN_A_FULL_REFUND%")
    .or("outcome.is.null,outcome.neq.partial_matched")
    .limit(DETAIL_PER_SWEEP);
  if (partials?.length) {
    const { shopRow } = await credsFor(sb, store);
    let matched = 0, unsaved = 0;
    for (const p of partials) {
      const r = await checkPartialRefund(p, shopRow);
      if (!r) continue;
      // Checked, because the first deploy's writes were refused by the outcome
      // check (0174) while this line went on reporting a match.
      const { error } = await sb.from("ebay_cases").update(r).eq("case_key", p.case_key);
      if (error) { unsaved++; continue; }
      if (r.outcome === "partial_matched") matched++;
    }
    notes.push(`partial refunds ${matched}/${partials.length} match Shopify${unsaved ? `; ${unsaved} not saved` : ""}`);
  }

  // Tracking on open INRs (0227, checkInrTracking). After the detail pass, so
  // eBay's tracking is today's. Re-read every sweep until it matches: a manager
  // who gives eBay the new tracking clears the card on the next read. One
  // eBay already calls delivered can't be on a voided label, so it is skipped.
  const { data: openInrs } = await sb.from("ebay_cases")
    .select("case_key,kind,case_type,order_no,tracking_number,tracking_carrier,tracking_status")
    .eq("store_code", store).eq("is_open", true).in("kind", ["inquiry", "case"])
    .or("tracking_check.is.null,tracking_check.neq.match")
    .limit(DETAIL_PER_SWEEP);
  const toTrack = (openInrs || []).filter((c: any) => isInr(c) && !isDelivered(c) && !isEbayIntl(c));
  if (toTrack.length) {
    const { shopRow } = await credsFor(sb, store);
    let off = 0, unread = 0;
    for (const c of toTrack) {
      const r = await checkInrTracking(c, shopRow);
      if (!r) { unread++; continue; }
      const { error } = await sb.from("ebay_cases").update({ ...r, tracking_checked_at: nowIso }).eq("case_key", c.case_key);
      if (error) { unread++; continue; }
      if (r.tracking_check === "mismatch") off++;
    }
    notes.push(`INR tracking ${toTrack.length - unread} checked, ${off} don't match Shopify${unread ? `; ${unread} unread` : ""}`);
  }

  const detail = notes.join("; ");
  await sb.from("ebay_case_sync").upsert(
    { store_code: store, synced_at: nowIso, ok: !failed, detail }, { onConflict: "store_code" });
  return { ok: !failed, count: rows.length, detail };
}

async function sync(sb: any, stores: string[], force: boolean) {
  const cutoff = Date.now() - SYNC_MIN_MINUTES * 60_000;
  const isDue = (r: any) => force || !r || !r.ok || new Date(r.synced_at).getTime() < cutoff;

  const { data: last } = await sb.from("ebay_case_sync").select("*").in("store_code", stores);
  const lastBy: Record<string, any> = Object.fromEntries((last || []).map((r: any) => [r.store_code, r]));
  const due = stores.filter((s) => isDue(lastBy[s]));

  // Disputes keep their OWN throttle, per store and per source, so an eBay half
  // that is not consented yet (and so never reads ok) cannot drag the Shopify
  // half into re-reading on every single page load.
  const { data: lastD } = await sb.from("dispute_sync").select("*").in("store_code", stores);
  const dBy: Record<string, any> = {};
  for (const r of lastD || []) (dBy[r.store_code] ||= {})[r.source] = r;
  const dueD = stores.filter((s) => isDue(dBy[s]?.shopify) || isDue(dBy[s]?.ebay));
  // Payments (0119) too: a Shopify-only read with its own clock, so an eBay
  // store that keeps failing cannot make it re-read Shopify on every open.
  const { data: lastP } = await sb.from("unpaid_order_sync").select("*").in("store_code", stores);
  const pBy: Record<string, any> = Object.fromEntries((lastP || []).map((r: any) => [r.store_code, r]));
  const dueP = stores.filter((s) => isDue(pBy[s]));
  // Not Scanned (0229): Shopify-only too, on its own clock for the same reason.
  const { data: lastL } = await sb.from("unscanned_label_sync").select("*").in("store_code", stores);
  const lBy: Record<string, any> = Object.fromEntries((lastL || []).map((r: any) => [r.store_code, r]));
  const dueL = stores.filter((s) => isDue(lBy[s]));

  const out: Record<string, any> = {};
  const touched = [...new Set([...due, ...dueD, ...dueP, ...dueL])];
  if (!touched.length) return { swept: out, skipped: stores };

  const { data: ebayRows } = await sb.from("ebay_stores")
    .select("store_code,refresh_token,scopes,environment").in("store_code", touched);
  // shopify_stores.store_code is null, so match on the shop domain (see the map).
  const { data: shopRows } = await sb.from("shopify_stores").select("shop,store_code,access_token");
  const shopFor = (s: string) => (shopRows || []).find((r: any) =>
    r.store_code === s || r.shop === SHOP_BY_STORE[s]) || null;

  await Promise.all(touched.map(async (s) => {
    const row = (ebayRows || []).find((r: any) => r.store_code === s);
    if (due.includes(s)) {
      try {
        if (!row?.refresh_token) throw new Error("no eBay credentials");
        out[s] = await sweepStore(sb, row);
        // 0164 — never fails the sweep; a failed read just stays "disagrees".
        try { out[s] = { ...out[s], rechecked: await recheckResolutions(sb, s) }; } catch (_) { /* next sweep */ }
      } catch (e) {
        const detail = String((e as any)?.message ?? e).slice(0, 200);
        await sb.from("ebay_case_sync").upsert(
          { store_code: s, synced_at: new Date().toISOString(), ok: false, detail }, { onConflict: "store_code" });
        out[s] = { ok: false, count: 0, detail };
      }
    }
    // A dispute sweep never fails the store's sweep: it records its own state
    // per source and each side reports itself.
    if (dueD.includes(s)) {
      try {
        out[s] = { ...(out[s] || {}), disputes: await sweepDisputes(sb, s, row, shopFor(s)) };
      } catch (e) {
        out[s] = { ...(out[s] || {}), disputes: { error: String((e as any)?.message ?? e).slice(0, 200) } };
      }
    }
    // Records its own state and never throws, like the dispute read.
    if (dueP.includes(s)) out[s] = { ...(out[s] || {}), payments: await sweepPayments(sb, s, shopFor(s)) };
    if (dueL.includes(s)) out[s] = { ...(out[s] || {}), labels: await sweepLabels(sb, s, shopFor(s)) };
  }));
  return { swept: out, skipped: stores.filter((s) => !touched.includes(s)) };
}

// ===========================================================================
// THE RULE. See the header — this is the one place it is written.
//
//   waiting      too new to show (hidden from managers)
//   due          check-in due: on the list every day until someone acts
//   checked      "Still open" was pressed; off the list until due_on
//   needs_reply  eBay is waiting on an answer from us — due at once, and it
//                cannot be checked in until eBay's history shows our reply
//                (0107/0108). Resolving it with a reason still works.
//   needs_claim  a refunded INR with no claim — due at once, resolved only by a claim
//   answered     a dispute we have answered — the card network decides now, and
//                nothing is due from us until it does (0112)
//                (0119: a PAYMENT whose card can still be charged is needs_reply
//                too — same meaning, the site is waiting on us and it cannot be
//                snoozed — and one we can no longer charge is due, with note
//                missed_window)
//   covered      its claim is In Progress — the claim does the reminding now,
//                unless the parcel was DELIVERED after the refund, when it comes
//                back due (note delivered_after_refund): eBay refunds a delivered
//                item-not-received itself, so the call to make is to eBay
//   resolved     a manager said it is settled, and why
//   settled      the marketplaces settled it (sites agree / eBay closed it /
//                the INR's claim finished)
// ===========================================================================
const isInr = (it: any) => it.kind === "inquiry" || (it.kind === "case" && it.case_type === "ITEM_NOT_RECEIVED");

// ===========================================================================
// EVERY "RESOLVED" IS FACT-CHECKED (0164 — Ethan, 2026-11-03: "make sure
// anytime a manager resolves something, it gets fact checked and if the system
// disagrees, then DM gets notified to confirm and take a deeper look and
// confirming then gets rid of it from the sheet and denying needs a reason and
// goes back to manager with the reason").
//
// factCheck answers one question: do the sites back the manager up TODAY?
// Everything it reads is re-read every sweep, so the answer moves with them —
// a dispute answered tomorrow, a payback eBay posts next week, both turn a
// "disagrees" into "agrees" with nobody pressing anything.
//
//   dispute    the site no longer wants a response from us
//   payment    nothing left unpaid on the order
//   mismatch   eBay and Shopify agree now
//   ebay_case  eBay has no reply outstanding and has closed it; and a REFUNDED
//              INR also needs one of the two outside reads (verifyRefundedInr):
//              eBay credited the money back, or Shopify has the device back
//
// When it disagrees the resolution is not thrown away — it is the manager's
// account, and the DM reads it beside the system's. Until the DM answers:
//   * if the site still has a live deadline (state needs_reply), the manager is
//     STILL chased — a resolution can't make a deadline go away (0113's rule);
//   * otherwise it is `dm_review`: off the manager's list, on the DM's.
// DM confirms → resolved for good. DM sends back → the review stops counting,
// the item is due again at once, and the DM's reason rides on the card.
// ===========================================================================
// ---------------------------------------------------------------------------
// NOT DONE GOES BACK TO THE MANAGER (Ethan, 2026-11-04: "when someone clicks
// resolved, the system needs to go and verify immediately, or at least the next
// day. And then it should be still popped up as a mismatch or as an open item
// if the user did not do what they were supposed to"). 0164 sent every
// disagreement to the DM and took it OFF the manager's list — so a manager who
// clicked Resolved without doing the work was never chased again; the DM was.
// Now a verdict comes in three kinds:
//   not_done      the sites were read AFTER the click and still disagree →
//                 due for the manager again today, every day, on the card, the
//                 feed and the 4pm mails. The DM sees it too and may confirm it
//                 (the escape hatch for a mismatch that is right but will never
//                 match — e.g. refunded through a payment dispute, not the order)
//   pending       nothing has been read since the click yet (a mismatch waits
//                 for the next 8:20 refund-mismatch read) → left resolved
//   unverifiable  a read ran and could not see the order any more (Shopify
//                 hides orders older than ~60 days from our tokens, so
//                 refund-mismatch leaves those rows "unjudged" forever) → the DM,
//                 because nothing the manager does can change what we can read
// The 2026-11-04 backlog is why the third kind exists: 11 of 14 mismatches on
// the first DM list were last seen BEFORE they were resolved, and the card said
// "still don't match" about orders the system simply could no longer read.
// ---------------------------------------------------------------------------
type FactKind = "ok" | "not_done" | "pending" | "unverifiable";
// refund-mismatch runs at 8:20 CT (0089). Give it 15 minutes to finish, and
// call the most recent such moment "the last read".
function lastMismatchRead(now = new Date()): number {
  const p = Object.fromEntries(new Intl.DateTimeFormat("en-US", {
    timeZone: "America/Chicago", hour: "2-digit", minute: "2-digit", hourCycle: "h23",
  }).formatToParts(now).map((x) => [x.type, x.value]));
  let diff = Number(p.hour) * 60 + Number(p.minute) - (8 * 60 + 35);
  if (diff < 0) diff += 1440;
  return now.getTime() - diff * 60_000;
}
// A bare YYYY-MM-DD is UTC midnight, which is the evening before in Chicago —
// so a day string is read at noon UTC to print the day it names.
const usDayOf = (day: string) => usDay(day + "T12:00:00Z");
const usDay = (d: string) => new Date(d).toLocaleDateString("en-US", { timeZone: "America/Chicago", month: "short", day: "numeric" });

function factCheck(type: string, it: any, review: any): { ok: boolean; why: string; kind: FactKind } {
  const r = factCheckRaw(type, it, review);
  return { ...r, kind: r.kind || (r.ok ? "ok" : "not_done") };
}
function factCheckRaw(type: string, it: any, review: any): { ok: boolean; why: string; kind?: FactKind } {
  const ok = { ok: true, why: "" };
  if (type === "dispute") {
    // The sweep's own resolution (outcome protected_suspected) is never taken
    // on trust: the DM confirms it, and only then does it leave the list.
    if (it.is_open && it.outcome === "protected_suspected") {
      return { ok: false, kind: "unverifiable",
        why: "eBay is asking nothing of us on this dispute, which usually means we qualified for seller protection. Confirm it in Seller Hub, then confirm here" };
    }
    if (!it.is_open || !it.needs_response) return ok;
    const site = it.source === "ebay" ? "eBay" : "Shopify";
    return { ok: false, why: missedWindow(type, it)
      ? `${site} still shows no response from us, and the window to send one has closed`
      : `${site} still shows no response from us` };
  }
  // A label resolved while the carrier still shows no scan (found it in the
  // store, re-shipped on a new label) has nothing on Shopify to back it: the DM's.
  if (type === "label") {
    if (!it.is_open) return ok;
    return { ok: false, kind: "unverifiable",
      why: `${it.carrier || "The carrier"} still hasn't scanned this label, so nothing shows it left the store` };
  }
  if (type === "payment") {
    if (!it.is_open || !(Number(it.amount) > 0)) return ok;
    return { ok: false, why: it.capturable
      ? "Shopify can still charge this card — the order was not charged or cancelled"
      : `Shopify still shows ${usd(Number(it.amount))} unpaid on this order` };
  }
  if (type === "mismatch") {
    if (it.resolved_at) return ok;
    const clicked = Date.parse(review?.updated_at || "") || 0;
    const seen = Date.parse(it.last_seen || "") || 0;
    // Read again after the click and still mismatched: the manager didn't fix it.
    if (seen > clicked) {
      return { ok: false, kind: "not_done",
        why: `eBay and Shopify still didn't match on ${usDay(it.last_seen)}, after this was marked resolved` };
    }
    // No read since the click yet: tomorrow's 8:20 decides.
    if (clicked >= lastMismatchRead()) return { ok: true, kind: "pending", why: "" };
    // A read ran and never touched the row — it could not see the order.
    return { ok: false, kind: "unverifiable",
      why: `The system can't re-read this order any more to check it — it last saw eBay and Shopify not matching on ${seen ? usDay(it.last_seen) : "an earlier day"}, before it was marked resolved` };
  }
  if (type === "ebay_case") {
    if (isEbayIntl(it)) return ok;   // eBay's to handle (isEbayIntl)
    if (it.is_open && awaitingReply(it)) return { ok: false, why: "eBay still shows no reply from us" };
    if (it.is_open) return { ok: false, why: "eBay still has this open" };
    if (isInr(it) && it.outcome === "refunded") {
      if (review?.fact_verdict === "agrees") return ok;
      // Not read yet (recheckResolutions picks it up within the next sweep).
      if (!review?.fact_verdict) return { ok: true, kind: "pending", why: "" };
      const ev = review?.fact_evidence || {};
      const why = review?.fact_why || "The buyer was refunded, and nothing yet shows the money or the device came back";
      // DELIVERED: eBay's payout is the only proof, and it has a clock
      // (EBAY_PAYBACK_DAYS). "eBay said 24-48 hours" gets PAYBACK_WAIT_DAYS
      // to show up in the payouts, re-read every sweep; it never waits past
      // the window. Once the window has shut nothing the store does brings the
      // money back, so an unbacked resolution is the DM's to sign off.
      if (inrRoute(it) === "delivered") {
        const today = chicagoDay(new Date());
        const by = paybackBy(it);
        const waitTo = review?.updated_at ? addDays(chicagoDay(review.updated_at), PAYBACK_WAIT_DAYS) : today;
        if (by && today > by) {
          return { ok: false, kind: "unverifiable",
            why: `${why}. eBay's 30 days to pay it back ran out on ${usDayOf(by)}` };
        }
        if (today < waitTo) return { ok: true, kind: "pending", why: "" };
        // Past the wait: the manager is chased when eBay clearly says no, and
        // the window is still open — that is still theirs to fix with eBay.
        // But not when Shopify shows it restocked: eBay's tracking can read
        // DELIVERED on a parcel that went back to us (BAL inquiry 5388460438,
        // "delivered back to the store and resold it"), and no call to eBay
        // fixes that — only the DM can tell which it was.
        if (ev.ebay?.ok === false && ev.shopify?.ok !== true) {
          return { ok: false, kind: "not_done", why: by ? `${why}. eBay pays back only until ${usDayOf(by)}` : why };
        }
        return { ok: false, kind: "unverifiable", why };
      }
      // The manager is chased only when BOTH reads came back with a clear no.
      // A read that couldn't answer (eBay has no payout row, the order is too
      // old and its SKU is shared at BAL, a timeout) is our blind spot, not the
      // store's failure — that goes to the DM as "can't verify" instead.
      if (ev.ebay?.ok === false && ev.shopify?.ok === false) return { ok: false, kind: "not_done", why };
      return { ok: false, kind: "unverifiable", why };
    }
    if (it.outcome == null && (isInr(it) || (it.kind === "case" && it.case_type == null))) {
      return { ok: true, kind: "pending", why: "" };
    }
  }
  return ok;
}

type StateOut = { state: string; due_on: string | null; note?: string; quiet_until?: string; dm?: any };
function stateOf(type: string, it: any, review: any, ctx: any): StateOut {
  if (review?.status !== "resolved") return baseState(type, it, review, ctx);
  const fc = factCheck(type, it, review);
  if (fc.ok) return { ...baseState(type, it, review, ctx), dm: review.dm_status ? dmOf(review, false, "") : undefined };
  if (review.dm_status === "confirmed") {
    return { state: "resolved", due_on: null, note: "dm_confirmed", dm: dmOf(review, false, fc.why) };
  }
  if (review.dm_status === "denied") {
    // Sent back: as though nobody had resolved it, except it is due TODAY —
    // the DM has just said it isn't done, so no timeframe or check-in hides it.
    // A "looks protected" dispute the DM says is NOT protected is the store's
    // again, due today, like any dispute still waiting on us.
    if (type === "dispute" && it.is_open && it.outcome === "protected_suspected") {
      return { state: "needs_reply", due_on: ctx.today, note: "protection_denied", dm: dmOf(review, false, fc.why) };
    }
    const s = baseState(type, it, null, ctx);
    const quiet = ["waiting", "checked", "resolved"].includes(s.state);
    return { ...(quiet ? { state: "due", due_on: ctx.today } : s), note: s.note, quiet_until: undefined,
             dm: dmOf(review, false, fc.why) };
  }
  const s = baseState(type, it, review, ctx);
  if (s.state === "needs_reply") return { ...s, dm: dmOf(review, true, fc.why, fc.kind) };
  // Not done: back on the manager's list, due today, exactly as if nobody had
  // resolved it — the DM's list carries it too, so the DM can still sign off
  // a resolution that is right but that the sites will never agree with.
  if (fc.kind === "not_done") {
    const b = baseState(type, it, null, ctx);
    const quiet = ["waiting", "checked", "resolved"].includes(b.state);
    return { ...(quiet ? { state: "due", due_on: ctx.today } : b), note: b.note, quiet_until: undefined,
             dm: dmOf(review, true, fc.why, fc.kind) };
  }
  return { state: "dm_review", due_on: null, note: s.note, dm: dmOf(review, true, fc.why, fc.kind) };
}
// LISTED, NOT NOTIFIED (Ethan, 2026-11-07: "active cases that have either been
// replied to or have missed the window should stay active, but don't need the
// notification there until the case processes"). The state is left exactly as
// stateOf decided — the card stays in Needs Attention and still says what it
// is — but nothing chases a manager about it: no tab badge, no QuickPortal
// count, no feed card, no manager mail. It comes back by itself when it
// changes: the buyer writes again (awaiting → needs_reply) or the site closes it
// (settled).
// A DM SEND-BACK DOES NOT UN-HUSH IT (Ethan, 2026-11-10: "send them back and
// have them act as they would've had the manager never confirmed it"). BAL had
// three missed-window cases a manager marked "nothing to be done"; sending them
// back used to put them on the manager's badge, feed card and 4pm mail as a
// to-do nobody could do. Now a send-back just undoes the resolution — a hushed
// item goes back to listed-and-quiet until eBay decides. not_done still un-hushes:
// that is the sites saying the manager skipped a step they CAN still take.
//   'replied'        an open eBay case or INR whose last word is ours. An INR
//                    only until its refund day — that day is a real decision.
//   'missed_window'  eBay's reply window shut (eBay case or eBay dispute). The
//                    DM digest still says so once (it reads every row).
// Not a payment: a card that can't be charged is still the manager's to chase.
function hushOf(type: string, it: any, s: StateOut, ctx: any): string | null {
  if (!NEED_STATES.includes(s.state)) return null;
  if (s.dm && s.dm.kind === "not_done") return null;
  // Wrong tracking on eBay is ours to fix even when our last word is eBay's latest (0227).
  if (s.note === "tracking_mismatch") return null;
  if (s.note === "missed_window" && type !== "payment") return "missed_window";
  if (type === "ebay_case" && it.is_open && it.kind !== "return" && !ctx.awaiting(it) && it.seller_replied_at) {
    if (it.kind === "case") return "replied";
    if (it.respond_by && chicagoDay(it.respond_by) > ctx.today) return "replied";
  }
  return null;
}

// DUE TODAY, OR JUST OPEN (Ethan, 2026-11-25: "do a better job of organizing
// what's actually due today and what's just open ... red and amber", and both
// mails should show "what is truly due today ... instead of a day before or
// things that are just open"). ONE answer per item, worked out here so the tab,
// the badges, the morning mail and both 4pm mails cannot disagree:
//   'today' (red)  its deadline is today or already past, or it has no
//                  deadline and is ours every day until handled;
//   'open'  (amber) needs us, but its deadline is a later day;
//   null           nothing for a person to do (not a NEED state, or hushed).
// The rules Ethan picked the same day:
//   - Truly today: the Oct 2 "deadline today OR tomorrow" rule is gone, except
//     for a card authorization, which usually runs out mid-morning (OVL
//     #KS01-15083 at 11:04 AM) — that one still turns red the day before.
//   - Returns go by eBay's own deadline, not "due the moment they appear".
//   - A refunded INR (claim / call eBay / restock / find it), anything the DM
//     sent back, and anything marked resolved that isn't done stay due every day.
//   - A check-in that has come due (mismatches, expired cards, cases with no eBay
//     date) is today's job: it is the tool's own deadline, and checking it in
//     takes it off for the timeframe.
// `due_day` is the date the rule went by, so the mail prints and sorts by it.
const REFUND_ROUTE_NOTES = ["delivered_after_refund", "returned_to_us", "never_scanned"];
// eBay deadlines are END OF DAY PACIFIC, stored as 06:59:59Z / 07:00:00Z the next
// morning. Read in Chicago they land a day late, so eBay's day is the Pacific date
// one second before (the same thing the card's _holdEbayDay does).
const ebayDay = (iso: string | null | undefined) => {
  if (!iso) return "";
  const t = Date.parse(iso);
  if (isNaN(t)) return "";
  return new Intl.DateTimeFormat("en-CA", { timeZone: "America/Los_Angeles", year: "numeric", month: "2-digit", day: "2-digit" })
    .format(new Date(t - 1000));
};
function urgencyOf(type: string, it: any, s: StateOut, hush: string | null, ctx: any): { urgency: "today" | "open" | null; due_day: string | null } {
  if (!NEED_STATES.includes(s.state) || hush) return { urgency: null, due_day: null };
  // A return waiting on the buyer is 'due' to the server (every open return is,
  // after day 1) but nobody here can move it — listed, never coloured or counted
  // (the card's _holdReturnNeedsUs; the mail only counts them).
  if (type === "ebay_case" && it.kind === "return" && !returnActNow(it)) return { urgency: null, due_day: null };
  const today = ctx.today;
  const every = { urgency: "today" as const, due_day: today };
  if (s.state === "needs_claim" || REFUND_ROUTE_NOTES.includes(s.note || "")) return every;
  if (s.note === "tracking_mismatch") return every;   // 0227: today, whatever eBay's date says
  if (s.dm && (s.dm.status === "denied" || s.dm.kind === "not_done")) return every;
  const by = (day: string, lead = 0) => day
    ? { urgency: (day <= addDays(today, lead) ? "today" : "open") as "today" | "open", due_day: day }
    : every;
  if (type === "payment" && it.capturable) return by(chicagoDay(it.auth_expires_at), 1);
  if (type === "ebay_case" && it.respond_by) return by(ebayDay(it.respond_by));
  if (type === "dispute" && it.respond_by) return by(it.source === "ebay" ? ebayDay(it.respond_by) : chicagoDay(it.respond_by));
  return by(s.due_on && s.due_on > today ? s.due_on : today);
}

// What the card, the DM list and the emails need to know about the DM's part.
function dmOf(review: any, pending: boolean, why: string, kind: FactKind | null = null) {
  return {
    pending, why,
    // 'not_done' = back on the manager's list; 'unverifiable' = only the DM can
    // settle it. Read by the card, the feed card and the mails.
    kind: pending ? kind : null,
    status: review.dm_status || null, by: review.dm_by || null,
    note: review.dm_note || null, at: review.dm_at || null,
    resolved_by: review.by_name || null, resolved_note: review.note || null, resolved_at: review.updated_at || null,
    evidence: review.fact_evidence || null,
  };
}

function baseState(type: string, it: any, review: any, ctx: any): StateOut {
  const today = ctx.today;
  // A DISPUTE RUNS ON THE SITE'S CLOCK, NOT OURS (0112). It has a real deadline
  // from the moment it exists, so it never waits a timeframe and it never has a
  // claim — the whole question is whether we answered before the date. Ordering
  // matches the eBay-case gate: a written resolution still counts, but nothing
  // else gets past `needs_response`.
  if (type === "dispute") {
    const missed = missedWindow(type, it);
    // A RESOLUTION NEVER OUTRANKS THE SITE. Until this, a manager could take an
    // unanswered $899 chargeback, type ten characters, and it went quiet for
    // good — the exact thing Ethan said must not be possible ("I don't want them
    // to be able to resolve something that isn't actually resolved and then that
    // money could just get lost in the wind"). Now the site wins: while it still
    // wants evidence AND we could still give it, the item stays due and says who
    // called it resolved. The honest uses are unharmed and self-correct within a
    // day — refunding the buyer or accepting the dispute moves it off
    // NEEDS_RESPONSE on its own. Once the window has shut there is nothing left
    // to do but record what happened, so a resolution stands (below).
    if (it.is_open && it.needs_response && !missed && review?.status === "resolved") {
      return { state: "needs_reply", due_on: today, note: "resolution_disputed" };
    }
    if (review?.status === "resolved") return { state: "resolved", due_on: null };
    if (!it.is_open) return { state: "settled", due_on: null, note: it.outcome || undefined };
    // Overdue is still needs_reply — unanswered money nobody dealt with — but
    // it is flagged, because "respond on eBay and this clears" is no longer
    // true and telling a manager otherwise wastes their time.
    if (it.needs_response) {
      return { state: "needs_reply", due_on: today, note: missed ? "missed_window" : undefined };
    }
    return { state: "answered", due_on: null };
  }
  // A PAYMENT RUNS ON THE CARD'S CLOCK (0119). Nothing owed, or Shopify says the
  // order stopped being unpaid: settled. While the card can still be charged it
  // is the dispute rule again — hidden until PAYMENT_WARN_DAYS before the
  // authorization runs out, then needs_reply: due daily, no check-in, and a
  // manager's "resolved" is recorded but silences nothing, because charging or
  // cancelling it on Shopify is the fix and the next read sees it. Once the card
  // can no longer be charged, the window has shut: it shows at once, and a
  // check-in or a resolution counts, because what is left is chasing the
  // customer another way or recording that we could not.
  if (type === "payment") {
    if (!it.is_open) return { state: "settled", due_on: null, note: it.outcome || undefined };
    if (!(Number(it.amount) > 0)) return { state: "settled", due_on: null };
    if (it.capturable) {
      const expiresDay = it.auth_expires_at
        ? chicagoDay(it.auth_expires_at)
        : addDays(chicagoDay(it.ordered_at || it.first_seen), AUTH_FALLBACK_DAYS);
      const due_on = addDays(expiresDay, -PAYMENT_WARN_DAYS);
      if (today < due_on) return { state: "waiting", due_on };
      if (review?.status === "resolved") return { state: "needs_reply", due_on: today, note: "resolution_disputed" };
      return { state: "needs_reply", due_on: today };
    }
    if (review?.status === "resolved") return { state: "resolved", due_on: null };
    if (review?.status === "still_open") {
      const back = addDays(chicagoDay(review.updated_at), CHECKIN_DAYS.payment);
      if (today < back) return { state: "checked", due_on: back, note: "missed_window" };
    }
    return { state: "due", due_on: today, note: "missed_window" };
  }
  // A LABEL THE CARRIER NEVER SCANNED (0229). It is late the moment it is on
  // the list (sweepLabels only adds one past scanDueAt), so there is no "too new
  // to show" wait: due today, every day, until the carrier scans it — which
  // clears it by itself — or a manager calls the carrier. "Called the carrier"
  // is the check-in (note required, enforced on the POST): quiet for
  // CHECKIN_DAYS.label, then due again if there is still no scan. A resolution
  // only gets here once the DM confirmed it (factCheckRaw sends it there).
  if (type === "label") {
    if (!it.is_open) return { state: "settled", due_on: null, note: it.outcome || undefined };
    if (review?.status === "resolved") return { state: "resolved", due_on: null };
    if (review?.status === "still_open") {
      const back = addDays(chicagoDay(review.updated_at), CHECKIN_DAYS.label);
      if (today < back) return { state: "checked", due_on: back, note: "carrier_called" };
    }
    return { state: "due", due_on: today, note: "not_scanned" };
  }
  if (type === "ebay_case" && isEbayIntl(it)) return { state: "settled", due_on: null, note: "ebay_international" };
  const claim = ctx.claimFor(type, it);
  if (type === "ebay_case" && isInr(it)) {
    // IT ARRIVED BEFORE WE EVER HAD TO REFUND, so there is nothing to do and
    // nothing to recover — it leaves by itself (Ethan, 2026-09-23: "you can
    // remove it yourself from the system if it gets delivered before the INR
    // refund date since we don't have to do anything at that point"). This is
    // the ONLY state in the whole tool that clears with nobody's say-so, and it
    // is safe precisely because it asserts nothing: the carrier said delivered
    // and we never paid out, so no money is anywhere but with us.
    if (it.outcome !== "refunded" && isDelivered(it)) {
      return { state: "settled", due_on: null, note: "delivered before the refund was due" };
    }
    // EBAY IS SHOWING THE WRONG TRACKING (0227, checkInrTracking). Usually a
    // voided label eBay kept, so the buyer sees a parcel that never shipped.
    // Today's job the moment the INR opens, every day until eBay has the live
    // tracking (the next read matches) or eBay closes it. Ahead of the quiet
    // rule and of "needs a reply": giving eBay the tracking IS the reply, and no
    // check-in can snooze it — this returns before the check-in logic below.
    if (it.is_open && it.outcome !== "refunded" && it.tracking_check === "mismatch") {
      return { state: "due", due_on: today, note: "tracking_mismatch" };
    }
    if (it.outcome === "refunded") {
      // A resolution only gets this far once the fact check agreed with it or
      // the DM confirmed it (stateOf, 0164) — so here it simply stands.
      if (review?.status === "resolved") return { state: "resolved", due_on: null };
      // WHAT THE CARRIER SAYS DECIDES THE ASK (inrRoute, 2026-11-03). Only a
      // parcel lost in transit is a carrier claim. Delivered means ring eBay
      // (0106: eBay hands that money back itself); returned means it is on our
      // shelf; never scanned means it may never have left the store.
      const route = inrRoute(it);
      // PAST EBAY'S 30 DAYS WITH NO CLAIM, A DELIVERED REFUND IS WRITTEN OFF
      // (Ethan, 2026-11-06). eBay won't pay it back now (EBAY_PAYBACK_DAYS), and
      // a carrier claim on a parcel its own tracking calls delivered is denied —
      // so nobody is left to pay us, and a daily "needs a claim" would only send
      // a manager to file one that can't succeed. It leaves the managers' list
      // and mails (settled, note written_off), is listed in the closed view for
      // WRITTEN_OFF_LISTED_DAYS, and is told to the DM ONCE in the 8:40 digest —
      // a loss recorded, not one that quietly vanishes. (Same day, he had first
      // asked for these to stay active as needs_claim; that was replaced.)
      // One already under an In Progress claim keeps it: the claim runs its
      // course and a Recovered/Denied claim settles it like any other.
      const by = paybackBy(it);
      const pastWindow = route === "delivered" && !!by && today > by;
      if (claim) {
        // Ethan, 2026-09-23: "the daily email will notify them if the item ever
        // ends up delivered so they can call ebay about it". A claim normally
        // takes the chasing over — but a claim still In Progress against a
        // parcel that arrived INSIDE eBay's window is chasing money the carrier
        // does not owe while eBay still would. So it comes back due, saying
        // which call to make. Past the window the claim is the right move again.
        if (claim.status === "in_progress") {
          return route === "delivered" && !pastWindow
            ? { state: "due", due_on: today, note: "delivered_after_refund" }
            : { state: "covered", due_on: null };
        }
        return { state: "settled", due_on: null, note: `claim ${claim.status}` };
      }
      // Due every day from the refund on, with no timeframe: the money has
      // already gone out, so there is nothing to wait for.
      if (pastWindow) return { state: "settled", due_on: null, note: "written_off" };
      if (route === "lost") return { state: "needs_claim", due_on: today };
      return { state: "due", due_on: today, note: INR_ROUTE_NOTE[route] };
    }
    // TOLD ONCE, THEN QUIET UNTIL IT MATTERS (Ethan, 2026-09-23: "once they are
    // notified about it via email, they don't need to see it again until the day
    // of needing to refund"). An open INR is a date to keep, not a thing to do
    // every morning — so after the first email it stops being MAILED about until
    // the refund day. It stays on the tab throughout: it is still our money, and
    // quieting the tool as well would be how one gets forgotten. That is what
    // quiet_until means, and it lives here so there is still exactly one place
    // that decides what a manager gets chased about.
    // Not while eBay waits on US, though — that is answered below, and a
    // deadline we are already late for is not something to go quiet about.
    if (it.is_open && it.respond_by && !ctx.awaiting(it)) {
      const dueDay = chicagoDay(it.respond_by);
      if (dueDay > today && ctx.emailedBefore("ebay_case", it.case_key)) {
        return { state: "due", due_on: today, quiet_until: dueDay };
      }
    }
    if (!it.is_open && it.outcome == null) {
      // Closed, but we could not read whether the buyer was refunded. Could be
      // an unclaimed refund, so it is shown rather than settled.
      return { state: "due", due_on: today, note: "outcome unread" };
    }
  }
  // A closed case not read in detail yet might be an escalated INR that ended
  // in a refund — only the detail says which. Shown until it has been read.
  if (type === "ebay_case" && it.kind === "case" && !it.is_open && it.case_type == null) {
    return { state: "due", due_on: today, note: "outcome unread" };
  }
  if (type === "mismatch" ? !!it.resolved_at : !it.is_open) return { state: "settled", due_on: null };
  // A partial refund eBay and Shopify agree on is finished, though eBay keeps
  // the return open (see checkPartialRefund). If the buyer escalates, the case
  // eBay opens is its own item and comes back through the case rules.
  if (type === "ebay_case" && isPartialReturn(it) && it.outcome === "partial_matched") {
    return { state: "settled", due_on: null, note: "partial_refund_matched" };
  }
  // ONCE A CLAIM EXISTS, THE CLAIM IS THE THING BEING CHASED (Ethan, 2026-09-22:
  // "if it is a claim that gets opened, then the current rules for reminding
  // about open claims is the norm for them. same with INR claims"). So the item
  // stops running its own check-in — the claim's 7-day one in the Claims tab
  // takes over — and it settles when the claim is Recovered or Denied.
  if (claim) {
    if (claim.status === "in_progress") return { state: "covered", due_on: null };
    return { state: "settled", due_on: null, note: `claim ${claim.status}` };
  }
  // Same honesty rule as a dispute: while eBay is still waiting on us AND can
  // still be answered, a manager's "resolved" does not silence it. It is
  // recorded, it is shown, and it escalates — see the dispute branch above for
  // the reasoning. Once the reply window has shut, a resolution stands, because
  // recording the outcome is the only move left.
  if (type === "ebay_case" && ctx.awaiting(it) && !missedWindow(type, it)
      && review?.status === "resolved") {
    return { state: "needs_reply", due_on: today, note: "resolution_disputed" };
  }
  // A manager saying it is settled, and why, still counts — including while eBay
  // waits on us (0108). That is a written, attributed claim about the outcome,
  // not a claim about having pressed send.
  if (review?.status === "resolved") return { state: "resolved", due_on: null };
  // ANSWER EBAY FIRST (0107/0108). While eBay is waiting on a reply from us the
  // item cannot be CHECKED IN — snoozing something eBay is waiting on is the one
  // move this layer exists to prevent. Nobody can assert their way out of it
  // either: the only thing that clears it is a SELLER entry in eBay's own
  // history, which the sweep reads. Resolving it (above) and eBay closing it
  // both still work.
  if (type === "ebay_case" && ctx.awaiting(it)) {
    return { state: "needs_reply", due_on: today, note: missedWindow(type, it) ? "missed_window" : undefined };
  }

  // A RETURN THAT IS BACK WITH US, OR WAITING ON OUR LABEL, IS TODAY'S JOB
  // (Ethan, 2026-11-07: "we shouldn't wait on, we should handle immediately when
  // they pop up or get delivered"). No first-day wait: due the day it appears.
  if (type === "ebay_case" && returnActNow(it)) return { state: "due", due_on: today, note: returnActNote(it) };

  // DUE TODAY DOES NOT CHANGE (Ethan, 2026-09-23). The one-day wait below is
  // about how fast we notice something NEW; it is never a reason to sit on a
  // deadline. Anything the site wants answered today — or wanted answered
  // already — skips the wait entirely.
  if (it.respond_by && chicagoDay(it.respond_by) <= today) return { state: "due", due_on: today };
  const checkedIn = review?.status === "still_open";
  const days = checkedIn
    ? (type === "mismatch" && ctx.monthEnd ? MISMATCH_MONTH_END_DAYS : CHECKIN_DAYS[type])
    : FIRST_SHOW_DAYS;
  const from = checkedIn
    ? chicagoDay(review.updated_at)
    // An escalated return counts from when the RETURN opened: it was already on
    // the list, and escalating it must not hide it again for two days.
    : chicagoDay(type === "mismatch" ? it.reversed_at : (it.return?.opened_at || it.opened_at));
  const due_on = addDays(from, days);
  if (today >= due_on) return { state: "due", due_on };
  // A check-in the manager made is honoured either way; only "too new to show"
  // is suspended while IGNORE_TIMEFRAMES is on (see the constant).
  if (checkedIn) return { state: "checked", due_on };
  return IGNORE_TIMEFRAMES ? { state: "due", due_on } : { state: "waiting", due_on };
}

async function list(sb: any, stores: string[], opts: { includeWaiting?: boolean } = {}) {
  const recent = daysAgoIso(RECENT_DAYS);
  const [mm, cs, rv, ev, sy, ln, cl, dp, el, ds, up, us, ul, uls] = await Promise.all([
    sb.from("refund_mismatch_state").select("*").in("store_code", stores)
      .or(`resolved_at.is.null,resolved_at.gte.${recent}`),
    // A refunded INR stays in the read however old it is: until it has a claim
    // it is money we have not chased.
    sb.from("ebay_cases")
      .select("case_key,store_code,kind,case_type,return_id,ebay_id,order_id,order_no,item_id,item_title,buyer,reason,ebay_status,is_open,amount,currency,opened_at,respond_by,closed_at,outcome,outcome_detail,tracking_number,tracking_carrier,tracking_status,tracking_at,tracking_check,tracking_check_detail,shopify_tracking,tracking_checked_at,seller_replied_at,buyer_acted_at,first_seen,last_synced")
      .in("store_code", stores).or(`is_open.eq.true,closed_at.gte.${recent},outcome.eq.refunded`),
    sb.from("hold_reviews").select("*").in("store_code", stores),
    sb.from("hold_review_events").select("*").in("store_code", stores)
      .order("at", { ascending: false }).limit(1000),
    sb.from("ebay_case_sync").select("*").in("store_code", stores),
    sb.from("hold_claim_links").select("*").in("store_code", stores),
    // last_checked_at is what a claim ages FROM once someone has checked in on
    // it; without it every claim would age from creation and the email would
    // chase claims the Claims tab considers fine.
    sb.from("shopify_claims").select("id,store,case_number,item_sku,price,reason_type,status,created_at,resolved_at,parent_id,last_checked_at")
      .in("store", stores).order("created_at", { ascending: false }).limit(500),
    // Open disputes however old — an unanswered chargeback does not stop
    // mattering because it has been ignored for a month — plus recently closed
    // ones, which are where "we lost this without replying" shows up.
    sb.from("payment_disputes")
      .select("dispute_key,source,external_id,store_code,order_no,order_id,item_title,buyer,amount,currency,dispute_type,reason,reason_code,status_raw,is_open,needs_response,response_overdue,seller_response,responded_at,opened_at,respond_by,closed_at,outcome,first_seen,last_synced")
      .in("store_code", stores).or(`is_open.eq.true,closed_at.gte.${recent}`),
    // What the emails have already said (0114). Only which items, not when —
    // the one rule that reads it asks "ever?", not "how long ago".
    sb.from("hold_email_log").select("item_type,item_key,kind,sent_on").in("store_code", stores),
    sb.from("dispute_sync").select("*").in("store_code", stores),
    // Payments (0119): open however old — an uncollected order does not stop
    // being money because it has been ignored — plus recently cleared ones.
    sb.from("unpaid_orders")
      .select("order_key,store_code,order_id,order_name,source_name,item_title,unfulfilled_items,total,outstanding,capturable,capturable_amount,received,amount,currency,financial_status,fulfillment_status,ordered_at,auth_expires_at,is_open,closed_at,outcome,first_seen,last_synced")
      .in("store_code", stores).or(`is_open.eq.true,closed_at.gte.${recent}`),
    sb.from("unpaid_order_sync").select("*").in("store_code", stores),
    // Not Scanned (0229): open however old — a parcel with no scan does not stop
    // being lost because it has been ignored — plus recently cleared ones.
    sb.from("unscanned_labels").select("*")
      .in("store_code", stores).or(`is_open.eq.true,closed_at.gte.${recent}`),
    sb.from("unscanned_label_sync").select("*").in("store_code", stores),
  ]);
  for (const r of [mm, cs, rv, ev, sy, ln, cl, dp, el, ds, up, us, ul, uls]) if (r.error) throw new Error(r.error.message);
  const emailedKeys = new Set((el.data || []).map((r: any) => `${r.item_type}|${r.item_key}`));
  // First day each item went out on a 4pm mail — see DUE_ALERT_DONE.
  const nudgedOn: Record<string, string> = {};
  for (const r of el.data || []) {
    if (r.kind !== "manager_nudge") continue;
    const k = `${r.item_type}|${r.item_key}`;
    if (!nudgedOn[k] || r.sent_on < nudgedOn[k]) nudgedOn[k] = r.sent_on;
  }

  const claimsById: Record<string, any> = Object.fromEntries((cl.data || []).map((c: any) => [c.id, c]));
  const caseByKey: Record<string, any> = Object.fromEntries((cs.data || []).map((c: any) => [c.case_key, c]));
  // A claim linked to the inquiry also covers the case it escalated into, and
  // the other way round — same sale, same legacy order id.
  const claimByItem: Record<string, any> = {};
  const claimByOrder: Record<string, any> = {};
  for (const l of ln.data || []) {
    const c = claimsById[l.claim_id];
    if (!c) continue;
    claimByItem[`${l.item_type}|${l.item_key}`] = c;
    const o = l.item_type === "ebay_case" ? caseByKey[l.item_key]?.order_id : null;
    if (o) claimByOrder[`${l.store_code}|${o}`] = c;
  }
  const ctx = {
    today: chicagoDay(new Date()),
    monthEnd: isMonthEnd(),
    awaiting: awaitingReply,
    // "Have we ever told anyone about this one?" — 0114. Only the INR quiet rule
    // asks, and it asks about items this store already has listed, so the whole
    // log for these stores is read once above rather than a query per item.
    emailedBefore: (type: string, key: string) => !!emailedKeys.has(`${type}|${key}`),
    claimFor: (type: string, it: any) =>
      claimByItem[`${type}|${type === "mismatch" ? it.issue_key : it.case_key}`]
      || (type === "ebay_case" && it.order_id ? claimByOrder[`${it.store_code}|${it.order_id}`] : null) || null,
  };

  const reviewBy: Record<string, any> = {};
  for (const r of rv.data || []) reviewBy[`${r.item_type}|${r.item_key}`] = r;
  const eventsBy: Record<string, any[]> = {};
  for (const e of ev.data || []) (eventsBy[`${e.item_type}|${e.item_key}`] ||= []).push(e);

  // A case has no title of its own. Borrow one from any return or inquiry on
  // the same eBay item — the same listing, whatever the order.
  const titleByItem: Record<string, string> = {};
  for (const c of cs.data || []) if (c.item_title && c.item_id) titleByItem[`${c.store_code}|${c.item_id}`] = c.item_title;
  for (const c of cs.data || []) if (!c.item_title && c.item_id) c.item_title = titleByItem[`${c.store_code}|${c.item_id}`] || null;

  // ONE CARD PER SALE (0104). An escalated return is the return plus the case
  // eBay opened for it — the same money. The case is the live stage, so it is
  // the card; the return's id, order number, title and amount fold into it and
  // the return is left out. The return is fetched even when it closed outside
  // the recent window: a case can outlive its return by weeks.
  const cols = "case_key,store_code,ebay_id,order_id,item_title,reason,amount,ebay_status,opened_at";
  const retById: Record<string, any> = {};
  for (const c of cs.data || []) if (c.kind === "return") retById[`${c.store_code}|${c.ebay_id}`] = c;
  const missing = (cs.data || []).filter((c: any) => c.kind === "case" && c.return_id && !retById[`${c.store_code}|${c.return_id}`])
    .map((c: any) => `return:${c.return_id}`);
  if (missing.length) {
    const { data: more, error } = await sb.from("ebay_cases").select(cols).in("case_key", missing);
    if (error) throw new Error(error.message);
    for (const r of more || []) retById[`${r.store_code}|${r.ebay_id}`] = r;
  }
  const folded = new Set<string>();
  for (const c of cs.data || []) {
    const r = c.kind === "case" && c.return_id ? retById[`${c.store_code}|${c.return_id}`] : null;
    if (!r) continue;
    folded.add(r.case_key);
    c.return = { case_key: r.case_key, ebay_id: r.ebay_id, order_id: r.order_id, amount: r.amount, ebay_status: r.ebay_status, opened_at: r.opened_at };
    if (!c.item_title) c.item_title = r.item_title;
    if (r.reason) c.reason = r.reason;
    // eBay's case amount read $0 on two OVL escalations whose returns said
    // $159.99 and $139.99. The case's own figure wins when it has one.
    if (!(Number(c.amount) > 0) && Number(r.amount) > 0) { c.amount = r.amount; c.currency = c.currency || "USD"; }
  }
  // ONE CARD PER SALE, INRs TOO (2026-11-03). When eBay escalates an
  // item-not-received inquiry, the case it opens carries the SAME id, and from
  // then on eBay stops listing the inquiry in its open search — so our copy
  // froze at whatever it last read: "open, waiting on us", forever. On Nov 3
  // four of those (BAL, OVL, WSP) were showing "needs a reply" beside a case
  // eBay had already closed and refunded, one of them stuck on a manager's
  // feed card with no way to clear it. The case is the live stage, so it is the
  // card; the inquiry folds into it, the way a return does, and a note left on
  // the inquiry carries over (see `build`).
  const caseByEbayId: Record<string, any> = {};
  for (const c of cs.data || []) if (c.kind === "case") caseByEbayId[`${c.store_code}|${c.ebay_id}`] = c;
  const openInq = (cs.data || []).filter((c: any) => c.kind === "inquiry" && !caseByEbayId[`${c.store_code}|${c.ebay_id}`]);
  if (openInq.length) {
    // A case outside the read window (closed, not refunded, over RECENT_DAYS)
    // still has to fold its inquiry away.
    const { data: more, error } = await sb.from("ebay_cases").select("case_key,store_code,ebay_id")
      .eq("kind", "case").in("case_key", openInq.map((c: any) => `case:${c.ebay_id}`));
    if (error) throw new Error(error.message);
    for (const c of more || []) caseByEbayId[`${c.store_code}|${c.ebay_id}`] ||= c;
  }
  const inquiryOf: Record<string, string> = {};
  for (const c of cs.data || []) {
    if (c.kind !== "inquiry") continue;
    const k = caseByEbayId[`${c.store_code}|${c.ebay_id}`];
    if (!k) continue;
    folded.add(c.case_key);
    inquiryOf[k.case_key] = c.case_key;
  }
  const caseRows = (cs.data || []).filter((c: any) => !folded.has(c.case_key));

  const waiting: Record<string, number> = { mismatch: 0, ebay_case: 0, dispute: 0, payment: 0, label: 0 };
  const build = (type: string, it: any, key: string) => {
    // A check-in made on the return before it escalated carries onto the case
    // until someone acts on the case itself.
    // So does a note left on the inquiry an INR case escalated from.
    const inq = type === "ebay_case" ? inquiryOf[key] : null;
    const review = reviewBy[`${type}|${key}`] || (it.return ? reviewBy[`${type}|${it.return.case_key}`] : null)
      || (inq ? reviewBy[`${type}|${inq}`] : null) || null;
    const s = stateOf(type, it, review, ctx);
    const hush = hushOf(type, it, s, ctx);
    const claim = ctx.claimFor(type, it);
    const history = [...(eventsBy[`${type}|${key}`] || []), ...(inq ? eventsBy[`${type}|${inq}`] || [] : [])]
      .sort((a: any, b: any) => String(b.at).localeCompare(String(a.at)));
    return { ...it, review, history: history.slice(0, 20),
             // The key the review actually lives under — a DM answer, a reopen
             // or a new resolution has to land on the same row the card read.
             review_key: review ? review.item_key : key,
             // 0164: the DM's part, null when there is none.
             dm: s.dm || null,
             state: s.state, due_on: s.due_on, state_note: s.note || null, claim,
             // The day this item is allowed to be MAILED about again. Null means
             // "whenever it is due". Only the emails read it — the tool lists
             // the item either way (see the INR branch of stateOf).
             quiet_until: s.quiet_until || null,
             // 2026-11-06: the last day eBay pays back a refunded INR that turns
             // up delivered (EBAY_PAYBACK_DAYS); null on everything else.
             // payback_closing = delivered, not settled, and inside the last
             // PAYBACK_WARN_DAYS — the DM digest lists these every morning.
             payback_by: type === "ebay_case" ? paybackBy(it) : null,
             payback_closing: type === "ebay_case" && s.note === "delivered_after_refund"
               && !!paybackBy(it) && ctx.today >= addDays(paybackBy(it)!, -PAYBACK_WARN_DAYS),
             // 0107: whose move eBay thinks it is
             awaiting_reply: type === "ebay_case" && ctx.awaiting(it),
             // The reply window has shut — nothing anyone presses brings it back.
             missed_window: s.note === "missed_window",
             // Listed, not notified (hushOf).
             hush,
             // Due today (red) or just open (amber) — see urgencyOf.
             ...urgencyOf(type, it, s, hush, ctx),
             // Someone called this resolved and the site still disagrees. The
             // date is when they said so, which is what the escalation counts
             // from — exposed rather than re-derived, so the email and the DM
             // digest cannot disagree with the card about who is late.
             resolution_disputed_since: s.note === "resolution_disputed" ? (review?.updated_at || null) : null };
  };
  // Resolved / settled stay listed RECENT_DAYS after they closed, then drop.
  const closedRecently = (x: any) => {
    if (x.state === "resolved") return (x.review?.updated_at || "") >= recent;
    if (x.state === "settled") {
      // A partial refund the books agree on is settled while eBay still has the
      // return OPEN (0174). The Returns tab matches Seller Hub's open list, so it
      // stays on it — green, counted nowhere — until eBay closes it.
      if (x.kind === "return" && x.is_open) return true;
      // A write-off (2026-11-06) closed weeks before it was written off, so
      // closed_at would drop it at once — before the DM digest ever saw it to
      // say so. It is listed by the day eBay's window shut instead.
      if (x.state_note === "written_off") {
        return (x.payback_by || "") >= addDays(chicagoDay(new Date()), -WRITTEN_OFF_LISTED_DAYS);
      }
      if (x.claim) return (x.claim.resolved_at || "") >= recent;
      return (x.resolved_at || x.closed_at || "") >= recent;
    }
    return true;
  };
  const keep = (type: string) => (x: any) => {
    if (x.state === "waiting") {
      waiting[type]++;
      // A RETURN IS LISTED, NOT WORKED (Ethan, 2026-09-22), so the "too new to
      // show" rule does not apply to it. That rule exists to stop a check-in
      // being demanded before anyone could act; returns ask for nothing, and
      // the tab is meant to match Seller Hub's open-returns list exactly — he
      // counted 8 open at LEE and the tab showed 7, the eighth being a day old.
      // Everything else (mismatches, INRs, cases) still waits its timeframe.
      return !!opts.includeWaiting || (type === "ebay_case" && x.kind === "return" && x.is_open);
    }
    return closedRecently(x);
  };

  const mismatches = (mm.data || []).map((m: any) => build("mismatch", m, m.issue_key)).filter(keep("mismatch"));
  // Soonest deadline first among the ones waiting on us, because that is the
  // only ordering a manager with two of these can act on. Answered and finished
  // ones fall in behind, newest first.
  const disputes = (dp.data || [])
    .map((d: any) => build("dispute", d, d.dispute_key)).filter(keep("dispute"))
    .sort((a: any, b: any) =>
      (b.needs_response ? 1 : 0) - (a.needs_response ? 1 : 0)
      || (a.needs_response
        ? String(a.respond_by || "9999").localeCompare(String(b.respond_by || "9999"))
        : String(b.opened_at || "").localeCompare(String(a.opened_at || ""))));
  // The card that runs out first leads: that is the only order a manager with
  // two of these can act on. Ones we can no longer charge follow, oldest first.
  const payments = (up.data || [])
    .map((p: any) => build("payment", p, p.order_key)).filter(keep("payment"))
    .sort((a: any, b: any) =>
      (b.capturable ? 1 : 0) - (a.capturable ? 1 : 0)
      || String(a.capturable ? a.auth_expires_at || "9999" : a.ordered_at || "")
           .localeCompare(String(b.capturable ? b.auth_expires_at || "9999" : b.ordered_at || "")));
  // Oldest label first: the longer a parcel has gone unscanned, the likelier it
  // is lost, and the likelier the buyer has started to wonder.
  const labels = (ul.data || [])
    .map((l: any) => build("label", l, l.label_key)).filter(keep("label"))
    .sort((a: any, b: any) => (b.is_open ? 1 : 0) - (a.is_open ? 1 : 0)
      || String(a.label_at || "").localeCompare(String(b.label_at || "")));
  const cases = caseRows
    .filter((c: any) => !(isInr(c) && String(c.opened_at || "") < INR_FROM))   // see INR_FROM
    .map((c: any) => build("ebay_case", c, c.case_key)).filter(keep("ebay_case"));

  // Claims a manager could point an INR at: any of this store's from the sweep
  // window, open or closed. Closed ones matter — the 2026-09-22 OVL check found
  // refunded INRs whose claims had been filed by hand and already recovered or
  // denied, and those need linking as much as an open one does.
  const since = daysAgoIso(SWEEP_DAYS);
  const linked = new Set((ln.data || []).map((l: any) => l.claim_id));
  const claims = (cl.data || []).filter((c: any) => (c.created_at || "") >= since || linked.has(c.id))
    // `aging` is the Claims tab's own rule, carried here so the daily email can
    // chase an open claim without a second definition of "behind".
    .map((c: any) => ({ ...c, aging: claimAging(c) }));

  // The feed card (DUE_ALERT_DONE). Built from the lists above, so an item is on
  // it in exactly the state the tab shows it in. Small on purpose: the feed polls
  // this, and the card only needs enough to name each item and say how late.
  const dueAlerts: any[] = [];
  const alertFrom = (type: string, rows: any[], keyOf: (x: any) => string) => {
    for (const x of rows) {
      const key = keyOf(x);
      // SENT BACK BY THE DM (0164) goes on the card AT ONCE, not at the next
      // 4pm mail: the DM has just said it isn't done, and the card is how the
      // manager hears it — with the DM's reason (dm_note).
      const sentBack = x.dm?.status === "denied" && NEED_STATES.includes(x.state);
      // Marked resolved but not done (2026-11-04) goes on the card at once too:
      // the manager believes it is off their plate, and this is how they learn
      // it isn't.
      const notDone = x.dm?.kind === "not_done" && NEED_STATES.includes(x.state);
      const on = nudgedOn[`${type}|${key}`] || (sentBack ? String(x.dm.at || "").slice(0, 10) || ctx.today : null)
        || (notDone ? ctx.today : null);
      if (!on || DUE_ALERT_DONE.includes(x.state)) continue;
      // Replied to, or past a window that can't be reopened: waiting on the
      // site's decision, so it is not the manager's to-do (hushOf).
      if (x.hush) continue;
      // A manager's own resolution clears their card (Ethan, 2026-10-08) —
      // unless the DM has since sent it back.
      if (x.review?.status === "resolved" && !sentBack && !notDone) continue;
      // DUE TODAY ONLY (Ethan, 2026-11-25: "it shouldn't be due tomorrow. It
      // should only be stuff due today. And if there is nothing due today,
      // nothing should show"). The same urgencyOf answer the tab and mails use;
      // the 11-06 "today or tomorrow" window is gone. A card authorization is
      // still 'today' the day before it runs out (urgencyOf).
      if (x.urgency !== "today") continue;
      // urgencyOf's day: eBay's own date for an eBay deadline. chicagoDay of
      // respond_by printed it a day late ("due tomorrow" on eBay's last day).
      const dueAt = type === "payment" ? (x.capturable ? x.auth_expires_at : null) : x.respond_by;
      const due = x.due_day || (dueAt ? chicagoDay(dueAt) : null);
      dueAlerts.push({
        type, key, store_code: x.store_code, state: x.state, state_note: x.state_note,
        missed_window: x.missed_window, nudged_on: on, due,
        // Past its deadline, or past the day it was mailed if it has none left
        // (a card that already ran out).
        overdue: !!x.missed_window || (due ? due < ctx.today : on < ctx.today),
        amount: x.amount ?? null,
        order: x.order_no || x.order_name || x.order_id || x.ebay_order_id || null,
        title: x.item_title || x.reason || null,
        // What the front end's _holdKindChip reads to name the item.
        source: x.source, dispute_type: x.dispute_type, kind: x.kind, case_type: x.case_type,
        financial_status: x.financial_status, capturable: x.capturable,
        sent_back: sentBack ? { by: x.dm.by, note: x.dm.note } : null,
        not_done: notDone ? { by: x.dm.resolved_by, at: x.dm.resolved_at, why: x.dm.why } : null,
      });
    }
  };
  alertFrom("dispute", disputes, (x) => x.dispute_key);
  alertFrom("ebay_case", cases, (x) => x.case_key);
  alertFrom("payment", payments, (x) => x.order_key);
  alertFrom("mismatch", mismatches, (x) => x.issue_key);
  dueAlerts.sort((a, b) => (b.overdue ? 1 : 0) - (a.overdue ? 1 : 0)
    || String(a.due || "9999").localeCompare(String(b.due || "9999")));

  // THE DM'S LIST (0164): every resolution the system disagrees with that the
  // DM has not answered yet, oldest first — the one that has waited longest is
  // the one most likely to have a deadline running out under it.
  const dmQueue: any[] = [];
  const queueFrom = (type: string, rows: any[], keyOf: (x: any) => string) => {
    for (const x of rows) {
      if (!x.dm?.pending) continue;
      dmQueue.push({
        type, key: keyOf(x), review_key: x.review_key, store_code: x.store_code, state: x.state,
        why: x.dm.why, resolved_by: x.dm.resolved_by, resolved_note: x.dm.resolved_note, resolved_at: x.dm.resolved_at,
        fact_kind: x.dm.kind || null,
        amount: x.amount ?? null, order: x.order_no || x.order_name || x.order_id || x.ebay_order_id || null,
        title: x.item_title || x.reason || null,
        source: x.source, dispute_type: x.dispute_type, kind: x.kind, case_type: x.case_type,
        financial_status: x.financial_status, capturable: x.capturable,
      });
    }
  };
  queueFrom("dispute", disputes, (x) => x.dispute_key);
  queueFrom("ebay_case", cases, (x) => x.case_key);
  queueFrom("payment", payments, (x) => x.order_key);
  queueFrom("mismatch", mismatches, (x) => x.issue_key);
  // Not on the feed card (alertFrom) — Ethan chose the two mails for these —
  // but a resolution with no scan behind it still needs the DM.
  queueFrom("label", labels, (x) => x.label_key);
  // RETURNED BUT NOT BACK IN STOCK (Ethan, 2026-11-14: "any resolutions to
  // confirm on the returns not in stock report also just go in the need confirm
  // on claims and disputes"). A manager's Never Came Back mark (0179) is the same
  // shape as a resolution the sites don't back up — Shopify still reads 0 on
  // hand and no resale, so only the DM can say it's right — so it sits on the
  // same list. The row itself stays in unrestocked_returns, and the answer goes
  // back through unrestocked-returns' own nb_confirm / nb_deny (the front end
  // posts there for this type), so the 7:35 mail and the #restock card keep
  // reading one record. Read-only here; a failed read just leaves them off.
  try {
    const { data: nb } = await sb.from("unrestocked_returns")
      .select("issue_key,store_code,order_name,channel,kind,title,sku,amount,nb_requested_at,nb_requested_by,nb_reason")
      .not("nb_requested_at", "is", null).is("resolved_at", null).in("store_code", stores);
    for (const r of nb || []) {
      dmQueue.push({
        type: "unrestocked", key: r.issue_key, review_key: r.issue_key, store_code: r.store_code, state: "dm_review",
        why: `Shopify still has ${r.sku || "it"} at 0 on hand and it hasn't sold again, so nothing shows whether it ${r.kind === "cancel" ? "was ever shipped" : "came back"}`,
        resolved_by: r.nb_requested_by, resolved_note: `Never came back — ${r.nb_reason || ""}`, resolved_at: r.nb_requested_at,
        fact_kind: "unverifiable",
        amount: r.amount ?? null, order: r.order_name || null, title: r.title || null,
        channel: r.channel || null, restock_kind: r.kind || null,
      });
    }
  } catch (_) { /* the claims list still stands without them */ }
  dmQueue.sort((a, b) => String(a.resolved_at || "").localeCompare(String(b.resolved_at || "")));

  return {
    dueAlerts, dmQueue,
    rollout: ROLLOUT_STORES, stores, today: ctx.today, monthEnd: ctx.monthEnd,
    mismatches, cases, claims, disputes, payments, labels, waiting,
    sync: sy.data || [], disputeSync: ds.data || [], paymentSync: us.data || [], labelSync: uls.data || [],
    timers: CHECKIN_DAYS, firstShowDays: FIRST_SHOW_DAYS, minReason: MIN_REASON,
    resolutionGraceDays: RESOLUTION_GRACE_DAYS, claimAgeDays: CLAIM_AGE_DAYS,
    paymentWarnDays: PAYMENT_WARN_DAYS,
  };
}

async function itemStore(sb: any, type: string, key: string): Promise<string | null> {
  const [table, col] = type === "mismatch" ? ["refund_mismatch_state", "issue_key"]
    : type === "ebay_case" ? ["ebay_cases", "case_key"]
    : type === "dispute" ? ["payment_disputes", "dispute_key"]
    : type === "payment" ? ["unpaid_orders", "order_key"]
    : type === "label" ? ["unscanned_labels", "label_key"] : ["", ""];
  if (!table) return null;
  const { data } = await sb.from(table).select("store_code").eq(col, key).maybeSingle();
  return data?.store_code ?? null;
}

// Tell open pages the claims list changed, the way shopify-claims does, so a
// claim opened from an INR shows up in the Claims tab without a reload.
async function broadcastClaims(store: string) {
  try {
    await fetch(`${SUPABASE_URL}/realtime/v1/api/broadcast`, {
      method: "POST",
      headers: { "Content-Type": "application/json", apikey: SERVICE_KEY, Authorization: `Bearer ${SERVICE_KEY}` },
      body: JSON.stringify({ messages: [{ topic: "speeks-notify", event: "changed", payload: { tool: "claims", store, ts: Date.now() } }] }),
    });
  } catch (_) { /* best-effort */ }
}

async function logEvent(sb: any, type: string, key: string, store: string, action: string, note: string | null, by: string | null) {
  const { error } = await sb.from("hold_review_events").insert({
    item_type: type, item_key: key, store_code: store, action, note, by_name: by, at: new Date().toISOString(),
  });
  if (error) throw new Error(error.message);
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: cors });
  const url = new URL(req.url);
  const sb = createClient(SUPABASE_URL, SERVICE_KEY);
  const ops = secretOk(url.searchParams.get("secret") || "");

  try {
    if (req.method === "GET") {
      const action = url.searchParams.get("action");
      if (action === "sync") {
        if (!ops) return json({ success: false, error: "unauthorised" }, 401);
        const stores = parseStores(url.searchParams.get("stores") || "ALL");
        return json({ success: true, ...(await sync(sb, stores, url.searchParams.get("force") === "1")) });
      }
      // One eBay object in full, for the data checks — the summaries omit
      // things (an INR's outcome) that decide whether a list is right.
      // 0164: what the fact check would say about a refunded INR, without
      // saving anything — for checking the two outside reads against real items.
      if (action === "factcheck") {
        if (!ops) return json({ success: false, error: "unauthorised" }, 401);
        const { data: c } = await sb.from("ebay_cases")
          .select("case_key,store_code,kind,case_type,ebay_id,outcome,tracking_status,order_no,opened_at,first_seen")
          .eq("case_key", String(url.searchParams.get("key") || "")).maybeSingle();
        if (!c) return json({ success: false, error: "no such case_key" }, 404);
        return json({ success: true, item: c, route: inrRoute(c), ...(await verifyFor(sb, c)) });
      }
      if (action === "detail") {
        if (!ops) return json({ success: false, error: "unauthorised" }, 401);
        const store = parseStores(url.searchParams.get("store"))[0];
        const kind = String(url.searchParams.get("kind") || "");
        const id = String(url.searchParams.get("id") || "");
        const path = ({ return: "return", inquiry: "inquiry", case: "casemanagement" } as Record<string, string>)[kind];
        if (!store || !path || !/^\d+$/.test(id)) return json({ success: false, error: "store, kind, numeric id" }, 400);
        const { data: row } = await sb.from("ebay_stores")
          .select("store_code,refresh_token,scopes,environment").eq("store_code", store).maybeSingle();
        if (!row?.refresh_token) return json({ success: false, error: "no eBay credentials" }, 400);
        const host = EBAY_HOSTS[row.environment as string] || EBAY_HOSTS.production;
        return json({ success: true, detail: await ebayGet(`${host}/post-order/v2/${path}/${id}`, await mintToken(row)) });
      }
      const asked = parseStores(url.searchParams.get("stores") || url.searchParams.get("store"));
      if (!asked.length) return json({ success: false, error: "pass ?stores=OVL,LEE" }, 400);
      const preview = ops && url.searchParams.get("preview") === "1";
      const stores = preview ? asked : rolledOut(asked);
      if (!stores.length) return json({ success: true, rollout: ROLLOUT_STORES, stores: [], mismatches: [], cases: [], claims: [], payments: [], labels: [], waiting: {}, sync: [], dueAlerts: [] });
      // The feed card's poll: the same read, without the lists it never draws.
      if (action === "alerts") {
        const l = await list(sb, stores);
        return json({ success: true, today: l.today, stores: l.stores, dueAlerts: l.dueAlerts, dmQueue: l.dmQueue });
      }
      return json({ success: true, preview, ...(await list(sb, stores, { includeWaiting: preview })) });
    }

    if (req.method !== "POST") return json({ success: false, error: "method" }, 405);
    const body = await req.json().catch(() => ({}));
    const action = String(body.action || "");
    const by = String(body.by_name ?? "").trim().slice(0, 120) || null;

    if (action === "sync") {
      const stores = rolledOut(parseStores(body.stores));
      if (!stores.length) return json({ success: true, swept: {}, skipped: [] });
      // A manager may ask for a fresh read, but not bypass the throttle.
      return json({ success: true, ...(await sync(sb, stores, false)) });
    }

    if (action === "review" || action === "reopen") {
      const type = String(body.item_type || "");
      const key = String(body.item_key || "");
      if (!ITEM_TYPES.includes(type) || !key) return json({ success: false, error: "unknown item" }, 400);
      const store = await itemStore(sb, type, key);
      if (!store) return json({ success: false, error: "item not found" }, 404);
      const note = String(body.note ?? "").trim() || null;
      // THE GATE (0107, narrowed by 0108): an eBay case eBay is waiting on
      // cannot be CHECKED IN. Resolving it with a reason is still allowed, and
      // so is reopening — putting an item back on the list is never the thing
      // being guarded against. Only snoozing is.
      if (action === "review" && type === "ebay_case") {
        const { data: c } = await sb.from("ebay_cases")
          .select("is_open,kind,case_type,seller_replied_at,buyer_acted_at,respond_by").eq("case_key", key).maybeSingle();
        if (c && awaitingReply(c) && String(body.status || "") === "still_open") {
          return json({ success: false, error: "eBay is still waiting on a reply from us, so this one cannot be checked in. Answer it on eBay — the next read clears it by itself — or mark it resolved and say what happened." }, 400);
        }
        // A REFUNDED INR IS DUE EVERY DAY (Ethan, 2026-11-03: "we should be
        // bugging managers daily ... that they need claims for them"). The money
        // has already gone out, so there is nothing to wait for and no check-in
        // to hide behind: a claim, or a resolution (which is fact-checked).
        if (String(body.status || "") === "still_open" && c && isInr(c)) {
          const { data: ref } = await sb.from("ebay_cases").select("case_key")
            .eq("ebay_id", String(key).split(":")[1] || "").eq("outcome", "refunded").limit(1);
          if ((ref || []).length) {
            return json({ success: false, error: "The buyer has already been refunded, so this can't be checked in — it stays on the list every day until it's dealt with. Open a claim, or mark it resolved and say what happened (eBay paid it back, or the device is back in stock)." }, 400);
          }
        }
      }
      // The same gate for disputes (0112). needs_response is the site's own
      // word, re-read every sweep, so answering it really is the only way out —
      // and a deadline nobody can snooze is the entire point of this one.
      if (action === "review" && type === "dispute" && String(body.status || "") === "still_open") {
        const { data: d } = await sb.from("payment_disputes")
          .select("needs_response,response_overdue,source,respond_by").eq("dispute_key", key).maybeSingle();
        if (d?.needs_response) {
          const where = d.source === "ebay" ? "eBay" : "Shopify";
          return json({ success: false, error: d.response_overdue
            ? `The window to respond to this one on ${where} has already closed, so it cannot be checked in. Mark it resolved and say what happened, so there is a record of it.`
            : `${where} is still waiting on our response to this dispute, so it cannot be checked in. Respond on ${where} — the next read clears it by itself — or mark it resolved and say what happened.` }, 400);
        }
      }
      // And for payments (0119): while Shopify can still charge the card, the
      // fix is charging it or cancelling the order, and snoozing it is how the
      // authorization runs out unnoticed — #MO01-9799 was on its last day.
      if (action === "review" && type === "payment" && String(body.status || "") === "still_open") {
        const { data: p } = await sb.from("unpaid_orders").select("capturable,is_open").eq("order_key", key).maybeSingle();
        if (p?.is_open && p.capturable) {
          return json({ success: false, error: "Shopify can still charge this card, so it can't be checked in. Fulfil the order (Shopify charges it then) or cancel it — the next read clears it by itself. Or mark it resolved and say what happened." }, 400);
        }
      }
      // Reopen DELETES the review rather than writing "still open" over it.
      // Writing still_open hid it for another timeframe, so a reopened item did
      // not come back to Needs Attention — which is the whole point of reopening
      // it (Ethan, 2026-09-22). With no review it falls back to the plain rule,
      // and an item old enough to have been resolved is due at once.
      if (action === "reopen") {
        const { error } = await sb.from("hold_reviews").delete().eq("item_type", type).eq("item_key", key);
        if (error) return json({ success: false, error: error.message }, 400);
        await logEvent(sb, type, key, store, "reopened", note, by);
        await broadcastClaims(store);
        return json({ success: true, status: "reopened" });
      }
      const status = String(body.status || "");
      if (status !== "still_open" && status !== "resolved") {
        return json({ success: false, error: "status must be still_open or resolved" }, 400);
      }
      if (status === "resolved" && (note || "").length < MIN_REASON) {
        return json({ success: false, error: `Say why it's resolved (at least ${MIN_REASON} characters).` }, 400);
      }
      // "Called the carrier" (0229) is the check-in, and what they were told is
      // the whole point of it — the next person to pick it up needs the claim
      // number or the answer, not just that somebody rang.
      if (status === "still_open" && type === "label" && (note || "").length < MIN_REASON) {
        return json({ success: false, error: `Say what the carrier told you (at least ${MIN_REASON} characters).` }, 400);
      }
      // A REFUNDED INR USED TO BE CLOSABLE ONLY BY A CLAIM. Since 0164 a note
      // is accepted — the device came back, eBay paid it back, it never left
      // the store — because every resolution is now fact-checked: eBay's payouts
      // and Shopify's stock are read right here, and if neither backs the note
      // up it goes to the DM rather than closing. So the refusal is gone, and
      // the check is what stops a note making money disappear.
      let fact: any = { fact_verdict: null, fact_why: null, fact_evidence: null, fact_checked_at: null };
      if (status === "resolved" && type === "ebay_case") {
        const { data: c } = await sb.from("ebay_cases")
          .select("case_key,store_code,kind,case_type,outcome,tracking_status,order_no,opened_at,first_seen").eq("case_key", key).maybeSingle();
        if (c && isInr(c)) {
          // The refund may sit on the escalated case rather than on this
          // inquiry (one sale, two rows): check whichever says refunded.
          const { data: sib } = await sb.from("ebay_cases").select("outcome")
            .eq("store_code", c.store_code).eq("ebay_id", String(key).split(":")[1] || "").eq("outcome", "refunded").limit(1);
          if (c.outcome === "refunded" || (sib || []).length) fact = await verifyFor(sb, c);
        }
      }
      const nowIso = new Date().toISOString();
      // next_checkin_at is informational; stateOf counts whole Chicago days
      // from updated_at, which is what decides when it is due again.
      const next = status === "still_open"
        ? new Date(Date.now() + CHECKIN_DAYS[type] * 86_400_000).toISOString() : null;
      // Any manager write is a NEW account of the item, so the DM's answer to
      // the last one, and the last fact check, are cleared with it (0164).
      const { error } = await sb.from("hold_reviews").upsert({
        item_type: type, item_key: key, store_code: store, status, note,
        by_name: by, updated_at: nowIso, next_checkin_at: next,
        ...fact, dm_status: null, dm_by: null, dm_note: null, dm_at: null,
      }, { onConflict: "item_type,item_key" });
      if (error) return json({ success: false, error: error.message }, 400);
      await logEvent(sb, type, key, store, status, note, by);
      // The 4pm feed card clears on a resolution, on every open page — not only
      // the one that pressed the button (DUE_ALERT_DONE).
      await broadcastClaims(store);
      return json({ success: true, status, fact_verdict: fact.fact_verdict, fact_why: fact.fact_why });
    }

    // THE DM'S ANSWER (0164). Only a resolution can be answered, and only one
    // the system disagreed with — answering one the sites already back up
    // would be a click that means nothing. Confirm: it stands, off every list.
    // Send back: needs a reason, and the item is due for the manager again at
    // once with that reason on the card and the feed.
    if (action === "dm_confirm" || action === "dm_send_back") {
      const type = String(body.item_type || "");
      const key = String(body.item_key || "");
      if (!ITEM_TYPES.includes(type) || !key) return json({ success: false, error: "unknown item" }, 400);
      const { data: rv } = await sb.from("hold_reviews").select("*").eq("item_type", type).eq("item_key", key).maybeSingle();
      if (!rv || rv.status !== "resolved") return json({ success: false, error: "There's no resolution on this item to answer — it may have been reopened." }, 409);
      if (rv.dm_status) return json({ success: false, error: `Already ${rv.dm_status === "confirmed" ? "confirmed" : "sent back"} by ${rv.dm_by || "someone"}.` }, 409);
      const note = String(body.note ?? "").trim() || null;
      if (action === "dm_send_back" && (note || "").length < MIN_REASON) {
        return json({ success: false, error: `Say why it's going back (at least ${MIN_REASON} characters) — the manager sees this.` }, 400);
      }
      const { error } = await sb.from("hold_reviews").update({
        dm_status: action === "dm_confirm" ? "confirmed" : "denied", dm_by: by, dm_note: note, dm_at: new Date().toISOString(),
      }).eq("item_type", type).eq("item_key", key).eq("status", "resolved").is("dm_status", null);
      if (error) return json({ success: false, error: error.message }, 400);
      await logEvent(sb, type, key, rv.store_code, action === "dm_confirm" ? "dm_confirmed" : "dm_sent_back", note, by);
      await broadcastClaims(rv.store_code);
      return json({ success: true, dm_status: action === "dm_confirm" ? "confirmed" : "denied" });
    }

    if (action === "open_claim" || action === "link_claim") {
      // A claim hangs off a refunded INR or off a mismatch (0105). case_key is
      // still accepted on its own, which is how the INR cards send it.
      const type = String(body.item_type || (body.case_key ? "ebay_case" : ""));
      const key = String(body.item_key || body.case_key || "");
      if (!key || (type !== "ebay_case" && type !== "mismatch")) {
        return json({ success: false, error: "claims are opened from an INR or a mismatch" }, 400);
      }
      let store: string | null = null;
      let what = "";                       // what the claim's detail line names
      if (type === "ebay_case") {
        const { data: c } = await sb.from("ebay_cases").select("case_key,store_code,kind,case_type,ebay_id").eq("case_key", key).maybeSingle();
        if (!c) return json({ success: false, error: "item not found" }, 404);
        if (!isInr(c)) return json({ success: false, error: "claims are opened from item-not-received cases" }, 400);
        store = c.store_code;
        what = `eBay ${c.kind === "case" ? "case" : "INR"} ${c.ebay_id}`;
      } else {
        const { data: m } = await sb.from("refund_mismatch_state")
          .select("issue_key,store_code,ebay_order_id,shopify_order_name").eq("issue_key", key).maybeSingle();
        if (!m) return json({ success: false, error: "item not found" }, 404);
        store = m.store_code;
        what = `Refund mismatch — eBay order ${m.ebay_order_id}${m.shopify_order_name ? ` / Shopify ${m.shopify_order_name}` : ""}`;
      }

      let claimId = String(body.claim_id || "");
      if (action === "open_claim") {
        const caseNumber = String(body.case_number || "").trim();
        if (!caseNumber) return json({ success: false, error: "Enter the claim number." }, 400);
        // The same row shopify-claims' submit_claim writes, so the Claims tab
        // and its 7-day check-in treat it exactly like one filed there.
        const { data: ins, error } = await sb.from("shopify_claims").insert({
          store,
          case_number: caseNumber,
          item_sku: body.item_sku ? String(body.item_sku).trim() : null,
          price: num(body.price), cost: num(body.cost),
          reason_type: body.reason_type ? String(body.reason_type).trim() : null,
          reason_detail: [what, body.reason_detail ? String(body.reason_detail).trim() : ""]
            .filter(Boolean).join(" — "),
          status: "in_progress", resolved_at: null, created_by: by,
        }).select("id").single();
        if (error) return json({ success: false, error: error.message }, 400);
        claimId = ins.id;
      } else {
        const { data: cl } = await sb.from("shopify_claims").select("id,store").eq("id", claimId).maybeSingle();
        if (!cl || cl.store !== store) return json({ success: false, error: "claim not found for this store" }, 404);
      }
      const { error: le } = await sb.from("hold_claim_links").upsert({
        item_type: type, item_key: key, case_key: type === "ebay_case" ? key : null,
        store_code: store, claim_id: claimId, linked_by: by, linked_at: new Date().toISOString(),
      }, { onConflict: "item_type,item_key" });
      if (le) return json({ success: false, error: le.message }, 400);
      await logEvent(sb, type, key, store!, "claim_linked",
        action === "open_claim" ? `Claim opened from this ${type === "mismatch" ? "mismatch" : "INR"}` : "Linked to an existing claim", by);
      if (action === "open_claim") await broadcastClaims(store!);
      return json({ success: true, claim_id: claimId });
    }

    return json({ success: false, error: `unknown action ${action}` }, 400);
  } catch (err: any) {
    return json({ success: false, error: String(err?.message ?? err) }, 500);
  }
});

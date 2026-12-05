// claims-disputes-email — the mail side of the Claims & Disputes tool.
//
// FOUR SENDS, ONE FUNCTION, ?kind= picks which. Since 0119 every one of them
// carries Payments too — Shopify orders we have not been paid for — and a card
// on its last chargeable day is "due today" for both 4pm mails, the same as a
// dispute (Ethan, 2026-09-28). Since 2026-11-25 "due today" is claims-disputes'
// own `urgency` field (urgencyOf there) — truly today, card authorizations a day
// early — see DUE TODAY below.
//
//   manager_daily   08:35 CT  to each store's manager. Everything of theirs that
//                             needs a person, soonest deadline first.
//   manager_nudge   16:00 CT  to a store, ONLY when something is due today, it
//                             was on this morning's mail, and it still has not
//                             been answered. Answer it and this never arrives.
//   dm_digest       08:40 CT  to the DM. Counts per store, plus the two things a
//                             manager cannot fix on their own.
//   dm_due_today    16:00 CT  to the DM (Ethan, 2026-09-23: "anything that is due
//                             today to send an email to the DM at 4:00pm central
//                             as well saying that a store has something due today
//                             and it hasn't been done yet, so I can contact the
//                             store about it"). The same trigger as the nudge,
//                             addressed to the person who makes the phone call.
//
// ⚠️ THIS FUNCTION DOES NOT DECIDE WHAT IS DUE. It asks claims-disputes, which
// runs stateOf, and mails what comes back. That is the whole point of there
// being one visibility rule: if the mail worked out for itself what "needs a
// reply" meant, the tab and the inbox would start disagreeing, and a manager who
// cleared their tab would keep getting mail about it. The ONLY thing read here
// that stateOf did not decide is `quiet_until` — and stateOf sets that too.
//
// READ-ONLY AGAINST EBAY AND SHOPIFY, like everything else in this feature: it
// reads one SPEEKSNET endpoint, writes hold_email_log, and posts to the Gmail
// relay. It never touches a marketplace.
//
// WHAT IT WRITES. One hold_email_log row per ITEM per send (0114). Those rows
// are what make "new since yesterday", the nudge's "nothing has changed", the
// INR quiet rule and the DM's shown-once possible. A send that had nothing to
// say writes nothing, which is how "we said nothing today" stays true.

const SUPABASE_URL = Deno.env.get("SUPABASE_URL") || "https://ejzaqmyxxrkmxvzbjeuo.supabase.co";
const SERVICE_KEY = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") || "";
const GMAIL_RELAY = Deno.env.get("GMAIL_RELAY_URL") ||
  "https://script.google.com/macros/s/AKfycby4Y2l3DJ6fQCrpFuwTTXKeaD3QV5DbLhf7jmberZCUFx86VaaE6vb9Bs_CweNh3K9VtQ/exec";
// The same hard-coded ops secret the other ~10 functions carry. Not a new
// exposure; changing it is a separate job across all of them.
const OPS_SECRET = "sp33ks-sync-k3y-2026-x9mq";
const TOOL_URL = "https://speeksnet.com";

const cors = { "Access-Control-Allow-Origin": "*", "Access-Control-Allow-Headers": "*" };
const json = (b: unknown, s = 200) =>
  new Response(JSON.stringify(b), { status: s, headers: { ...cors, "Content-Type": "application/json" } });

const STORES = ["OVL", "LEE", "WSP", "MPL", "BAL"];
const STORE_NAME: Record<string, string> = {
  OVL: "Overland Park", LEE: "Lee's Summit", WSP: "Westport", MPL: "Maplewood", BAL: "Ballwin",
};
// The Shopify admin is keyed by the shop handle, never the store code — the same
// map the front end uses, for the same reason: a link that 404s is worse than no
// link at all.
const SHOP_HANDLE: Record<string, string> = {
  OVL: "paymore-overland-park", LEE: "paymore-lees-summit", WSP: "paymore-westport",
  MPL: "paymore-maplewood", BAL: "paymore-ballwin",
};

// --- the house look ---------------------------------------------------------
// Lifted from refund-mismatch, which this replaces. Every SPEEKS report looks
// like this; a mail that invents its own palette reads as somebody else's.
const C = { ink: "#12241c", faint: "#5b7166", line: "#dde7e1", bad: "#b3261e", warn: "#8a5a00", chip: "#eef5f1", amberEdge: "#d99a1e" };
const FONT = "-apple-system, 'Segoe UI', Roboto, Helvetica, Arial, sans-serif";

const esc = (s: unknown) =>
  String(s ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
const pretty = (v: unknown) => {
  // eBay sends these as shouting enums, often as a pair: "SNAD · MISSING_PARTS".
  // SNAD is its acronym for "significantly not as described"; lower-cased with
  // everything else it reads as the non-word "Snad" in a sentence written for a
  // person. Expanding it makes "SNAD · NOT_AS_DESCRIBED" say the same thing
  // twice, so identical halves collapse to one.
  const seen = new Set<string>();
  const parts = String(v ?? "")
    .replace(/SNAD/gi, "Not as described")
    .replace(/_/g, " ")
    .split("·")
    .map((x) => x.trim())
    .filter((x) => {
      const k = x.toLowerCase();
      if (!x || seen.has(k)) return false;
      seen.add(k);
      return true;
    });
  const t = parts.join(" · ");
  return t ? t.charAt(0).toUpperCase() + t.slice(1).toLowerCase() : "";
};
const money = (n: unknown) => {
  const v = Number(n);
  return Number.isFinite(v) ? `$${v.toFixed(2).replace(/\B(?=(\d{3})+(?!\d))/g, ",")}` : "";
};

// --- Chicago calendar days (the same arithmetic the tool uses) ---------------
const chicagoDay = (d: Date | string | null) => {
  if (!d) return "";
  const dt = typeof d === "string" ? new Date(d) : d;
  if (isNaN(dt.getTime())) return "";
  return new Intl.DateTimeFormat("en-CA", {
    timeZone: "America/Chicago", year: "numeric", month: "2-digit", day: "2-digit",
  }).format(dt);
};
// EBAY'S OWN CALENDAR DAY (2026-11-21). Every eBay return deadline is 11:59:59 PM
// Pacific — 1:59 AM Central the NEXT day — so chicagoDay printed "Nov 21" for a
// return eBay's page says is due Nov 20, and by 4pm on the 21st it had already
// gone. The Pacific date is the day eBay means.
const pacificDay = (d: Date | string | null) => {
  if (!d) return "";
  const dt = typeof d === "string" ? new Date(d) : d;
  if (isNaN(dt.getTime())) return "";
  return new Intl.DateTimeFormat("en-CA", {
    timeZone: "America/Los_Angeles", year: "numeric", month: "2-digit", day: "2-digit",
  }).format(dt);
};
const addDaysIso = (iso: string, n: number) => {
  const [y, m, d] = iso.split("-").map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d + n));
  return dt.toISOString().slice(0, 10);
};
const prettyDay = (iso: string) => {
  if (!iso) return "";
  const [y, m, d] = iso.split("-").map(Number);
  return new Intl.DateTimeFormat("en-US", { timeZone: "UTC", weekday: "short", month: "short", day: "numeric" })
    .format(new Date(Date.UTC(y, m - 1, d)));
};

// ---------------------------------------------------------------------------
// The item shapes, flattened out of what claims-disputes returns so the
// templates below never have to know which of the three lists a row came from.
// ---------------------------------------------------------------------------
type Row = {
  type: string; key: string; store: string; state: string; note: string | null;
  kindLabel: string; title: string; facts: string[]; amount: number | null;
  due: string; link: string; linkLabel: string; quiet: string | null; missed: boolean;
  contestedSince: string | null; openedAt: string;
  // A payment's deadline is a card running out, not a reply (0119), so it
  // carries its own words for "answer by" and "reply window shut".
  dueVerb?: string; missedText?: string;
  respondBy?: string;
  // 0164: the DM looked at a resolution of this and sent it back, with why.
  sentBack?: { by: string | null; note: string | null } | null;
  // 2026-11-04: marked resolved, but the sites were read afterwards and still
  // disagree — back on the manager's list every day, like a send-back.
  notDone?: { by: string | null; why: string | null } | null;
  // 2026-11-06: a refunded INR's last day for eBay to pay it back
  // (claims-disputes EBAY_PAYBACK_DAYS), and whether a delivered one is in its
  // last week — those go in the DM digest every morning.
  paybackBy?: string | null; paybackClosing?: boolean;
  // 2026-12-04 (0227): what eBay and Shopify each show, on an open INR whose
  // tracking doesn't match (claims-disputes checkInrTracking).
  trackingDetail?: string | null;
  // 2026-11-07: replied to, or past a reply window that can't reopen — listed in
  // the tool, never mailed to the manager (claims-disputes hushOf).
  hush?: string | null;
  // 2026-11-07: a return that is back with us or waiting on our label — today's
  // job, itemised (claims-disputes returnActNow).
  actNow?: boolean;
  // 2026-11-25: claims-disputes urgencyOf — 'today' (red), 'open' (amber), or
  // null. The mail never works this out for itself.
  urgency?: "today" | "open" | null;
};

// The states that mean a person still has to do something. Identical to the
// tool's "Needs Attention" view, because it is the same question.
const NEED = ["needs_reply", "needs_claim", "due"];

function disputeRow(d: any): Row {
  const ebay = d.source === "ebay";
  const handle = SHOP_HANDLE[d.store_code];
  return {
    type: "dispute", key: d.dispute_key, store: d.store_code, state: d.state, note: d.state_note || null,
    kindLabel: ebay ? "eBay payment dispute" : "Shopify chargeback",
    title: d.item_title || pretty(d.reason) || (ebay ? "Payment dispute" : "Chargeback"),
    facts: [
      d.order_no ? `Order ${d.order_no}` : "",
      d.reason_code ? `Network code ${d.reason_code}` : "",
      d.buyer ? `Buyer ${d.buyer}` : "",
    ].filter(Boolean),
    amount: d.amount == null ? null : Number(d.amount),
    due: chicagoDay(d.respond_by),
    link: ebay ? "https://www.ebay.com/sh/return/disputes"
               : handle ? `https://admin.shopify.com/store/${handle}/payments/disputes` : "",
    linkLabel: ebay ? "Respond on eBay" : "Respond in Shopify",
    quiet: d.quiet_until || null, missed: !!d.missed_window,
    contestedSince: d.resolution_disputed_since || null, openedAt: d.opened_at || "",
    hush: d.hush || null,
  };
}

const REFUNDED_INR_NOTES = ["delivered_after_refund", "returned_to_us", "never_scanned"];
const refundedInr = (c: any) => c.state === "needs_claim" || REFUNDED_INR_NOTES.includes(c.state_note);

function caseRow(c: any): Row {
  const inr = c.kind === "inquiry" || (c.kind === "case" && c.case_type === "ITEM_NOT_RECEIVED");
  const escalated = c.kind === "case";
  return {
    type: "ebay_case", key: c.case_key, store: c.store_code, state: c.state, note: c.state_note || null,
    kindLabel: c.state === "needs_claim" ? "Refunded — lost in transit"
      : c.state_note === "delivered_after_refund" ? "Delivered after we refunded"
      : c.state_note === "returned_to_us" ? "Returned to us after we refunded"
      : c.state_note === "never_scanned" ? "Refunded — carrier never scanned it"
      : c.state_note === "tracking_mismatch" ? "Item not received — eBay has the wrong tracking"
      : inr ? (escalated ? "Item not received — escalated" : "Item not received")
      : "eBay case",
    title: unentity(c.item_title) || (inr ? "Item not received" : "eBay case"),
    facts: [
      c.order_no ? `Order ${c.order_no}` : "",
      c.buyer ? `Buyer ${c.buyer}` : "",
      c.reason ? pretty(c.reason) : "",
    ].filter(Boolean),
    amount: c.amount == null ? null : Number(c.amount),
    // A REFUNDED INR IS DUE EVERY DAY (Ethan, 2026-11-03: "we should be bugging
    // managers daily in the due now that they need claims for them"). Its eBay
    // deadline is long past — that is why it was refunded — so the date that
    // counts is the one claims-disputes gives it: today, every day, until it
    // is claimed, resolved, or the DM signs it off. That puts it in both 4pm
    // mails and on the manager's feed card, not just the morning list. (It
    // used to carry no date at all, which kept it out of every 4pm send: 23 of
    // them, ~$8.5k, sat from Aug 4 to Nov 3.)
    due: refundedInr(c) ? (c.due_on || "") : chicagoDay(c.respond_by),
    link: "", linkLabel: "",
    quiet: c.quiet_until || null, missed: !!c.missed_window,
    contestedSince: c.resolution_disputed_since || null, openedAt: c.opened_at || "",
    paybackBy: c.payback_by || null, paybackClosing: !!c.payback_closing,
    hush: c.hush || null,
    trackingDetail: c.state_note === "tracking_mismatch" ? (c.tracking_check_detail || null) : null,
  };
}

// A RETURN TO HANDLE TODAY (Ethan, 2026-11-07: "we shouldn't wait on, we should
// handle immediately when they pop up or get delivered"). claims-disputes marks
// these due the day they appear (note return_delivered / return_label); the
// rest of the returns stay a count at the bottom. Due today, every day, until
// eBay moves it on — eBay's own date is printed in the note, not used as the
// deadline, because waiting for it is exactly what he said not to do.
const unentity = (t: any) => String(t || "").replace(/&#(\d+);/g, (_m, n) => String.fromCharCode(Number(n)))
  .replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&");
const returnActNow = (c: any) => c.kind === "return" && NEED.includes(c.state)
  && (c.state_note === "return_delivered" || c.state_note === "return_label");
function returnRow(c: any): Row {
  const delivered = c.state_note === "return_delivered";
  return {
    type: "ebay_case", key: c.case_key, store: c.store_code, state: c.state, note: c.state_note || null,
    kindLabel: delivered ? "Return delivered — refund the buyer" : "Return — send the label",
    // eBay sends titles HTML-encoded (7&#34;); esc() would print the entity.
    title: unentity(c.item_title) || "eBay return",
    facts: [
      (c.return_id || c.ebay_id) ? `Return ID ${c.return_id || c.ebay_id}` : "",
      (c.order_no || c.order_id) ? `Order ${c.order_no || c.order_id}` : "",
      c.buyer ? `Buyer ${c.buyer}` : "",
      c.reason ? pretty(c.reason) : "",
    ].filter(Boolean),
    amount: c.amount == null ? null : Number(c.amount),
    due: c.due_on || "", link: "https://www.ebay.com/sh/ord/returns", linkLabel: "Open returns on eBay",
    quiet: null, missed: false,
    contestedSince: null, openedAt: c.opened_at || "",
    actNow: true, respondBy: pacificDay(c.respond_by),
  } as Row;
}

function mismatchRow(m: any): Row {
  const ebayOnly = m.direction === "ebay_only";
  return {
    type: "mismatch", key: m.issue_key, store: m.store_code, state: m.state, note: m.state_note || null,
    kindLabel: "Refund mismatch",
    title: ebayOnly ? "Refunded on eBay, but not on Shopify" : "Refunded on Shopify, but not on eBay",
    facts: [
      m.ebay_order_id ? `eBay order ${m.ebay_order_id}` : "",
      m.shopify_order_name ? `Shopify ${m.shopify_order_name}` : "",
    ].filter(Boolean),
    amount: m.amount == null ? null : Number(m.amount),
    due: "", link: "", linkLabel: "",
    quiet: m.quiet_until || null, missed: false,
    contestedSince: m.resolution_disputed_since || null, openedAt: m.reversed_at || "",
  };
}

// PAYMENTS (0119). A Shopify order we have not been paid for. Its deadline is
// the card authorization running out — the one day Shopify can still charge it
// — which is what puts it in the 4pm mails on its last day, exactly like a
// dispute due today (Ethan, 2026-09-28: "keep this the same as payment disputes
// and ... add this to the morning email and the reminders for both manager and
// dm for things due today"). One the card can no longer be charged for has no
// deadline left: it is `missed`, so it rides the morning mail and the DM hears
// about it once, and it never triggers a 4pm "closes today".
function paymentRow(p: any): Row {
  const handle = SHOP_HANDLE[p.store_code];
  const partial = p.financial_status === "PARTIALLY_PAID";
  return {
    type: "payment", key: p.order_key, store: p.store_code, state: p.state, note: p.state_note || null,
    kindLabel: p.capturable ? "Card not charged yet" : partial ? "Partially paid" : "Card expired — not collected",
    title: p.item_title || p.order_name || "Shopify order",
    facts: [
      p.order_name ? `Order ${p.order_name}` : "",
      partial ? `${money(p.received)} of ${money(p.total)} collected` : "",
      Number(p.unfulfilled_items) > 0 ? `${p.unfulfilled_items} not shipped` : "",
    ].filter(Boolean),
    amount: p.amount == null ? null : Number(p.amount),
    due: p.capturable ? chicagoDay(p.auth_expires_at) : "",
    link: handle && p.order_id ? `https://admin.shopify.com/store/${handle}/orders/${p.order_id}` : "",
    linkLabel: "Open in Shopify",
    quiet: p.quiet_until || null, missed: !!p.missed_window,
    contestedSince: p.resolution_disputed_since || null, openedAt: p.ordered_at || "",
    // "Card expired — not collected · card expired" said it twice, so the tag
    // is only added where the label does not already say it.
    dueVerb: "charge the card by", missedText: partial ? "card expired" : "",
  };
}

// NOT SCANNED (0229, Ethan 2026-12-05). A label the carrier hasn't scanned 24
// hours after it was made, Sundays not counted. OVL's buyer saw a label with no
// movement, decided we never shipped and left bad reviews; a call to USPS or UPS
// a day in finds the parcel before the buyer starts wondering. Due today, every
// day, until the carrier scans it (clears by itself) or someone calls the
// carrier and checks it in — then quiet for the check-in, like everything else.
const hoursSince = (iso: string) => Math.max(0, Math.round((Date.now() - Date.parse(iso)) / 3600e3));
function labelRow(l: any): Row {
  const handle = SHOP_HANDLE[l.store_code];
  const carrier = l.carrier || "the carrier";
  return {
    type: "label", key: l.label_key, store: l.store_code, state: l.state, note: l.state_note || null,
    kindLabel: `Not scanned by ${carrier}`,
    title: l.item_title || l.order_name || "Shopify order",
    facts: [
      l.order_name ? `Order ${l.order_name}` : "",
      l.tracking_number ? `${carrier} ${l.tracking_number}` : "",
      l.label_at ? `Label made ${prettyDay(chicagoDay(l.label_at))} (${hoursSince(l.label_at)}h ago)` : "",
    ].filter(Boolean),
    amount: l.amount == null ? null : Number(l.amount),
    due: l.due_on || "",
    link: handle && l.order_id ? `https://admin.shopify.com/store/${handle}/orders/${l.order_id}` : (l.tracking_url || ""),
    linkLabel: handle && l.order_id ? "Open in Shopify" : "Track it",
    quiet: null, missed: false,
    contestedSince: l.resolution_disputed_since || null, openedAt: l.label_at || "",
  };
}

// A plain return is a list to read, not a list to work (Ethan, 2026-09-22), and
// the stores go through them every morning anyway. They are counted, never
// itemised, so they cannot bury the things that do need doing.
const isPlainReturn = (c: any) => c.kind === "return";

async function fetchState(): Promise<any> {
  const u = `${SUPABASE_URL}/functions/v1/claims-disputes?stores=${STORES.join(",")}&secret=${encodeURIComponent(OPS_SECRET)}`;
  const res = await fetch(u, { headers: { "Content-Type": "application/json" } });
  const body = await res.json().catch(() => null);
  if (!res.ok || !body || body.success === false) {
    throw new Error(`claims-disputes read failed (${res.status}): ${JSON.stringify(body).slice(0, 200)}`);
  }
  return body;
}

// ---------------------------------------------------------------------------
// FRESHNESS (Ethan 2026-09-29: "I'm having everyone rely on this directly").
//
// The list is a mirror, and until now the mirror was only refreshed when
// somebody opened the tab. Nothing scheduled a read, and nothing said how old
// the list was, so a morning mail could be built off yesterday's sweep and look
// exactly as trustworthy as a fresh one.
//
// So every real send READS FIRST: it asks claims-disputes for a sweep of all
// five stores (the normal 20-minute throttle applies, so a tab opened a minute
// ago is not re-read), then builds the mail from what that left. A full sweep
// took ~11s on 2026-09-29; the cap below is far above that and still well
// inside this function's own limit. A sweep that fails or overruns does NOT
// stop the mail — a stale mail is better than none — it makes the mail SAY so.
//
// Two sends firing in the same minute (the 8:20 pair) can both sweep. Harmless:
// the sweep only upserts, so the second is a repeat, not a conflict.
// ---------------------------------------------------------------------------
const STALE_HOURS = 6;
const SYNC_CAP_MS = 100_000;

async function refresh(): Promise<string | null> {
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), SYNC_CAP_MS);
  try {
    const u = `${SUPABASE_URL}/functions/v1/claims-disputes?action=sync&stores=ALL&secret=${encodeURIComponent(OPS_SECRET)}`;
    const res = await fetch(u, { signal: ctl.signal });
    const body = await res.json().catch(() => null);
    if (!res.ok || !body || body.success === false) {
      return `the read before this mail failed (${res.status}): ${String(body?.error ?? "").slice(0, 160)}`;
    }
    return null;
  } catch (e) {
    return ctl.signal.aborted ? `the read before this mail did not finish in ${SYNC_CAP_MS / 1000}s`
      : `the read before this mail failed: ${String((e as Error)?.message ?? e).slice(0, 160)}`;
  } finally {
    clearTimeout(timer);
  }
}

// Per store, every reason its list cannot be trusted as current: a source that
// failed, one never read, or one older than STALE_HOURS. Read from the same
// sync rows the tab shows, so the mail and the tab cannot disagree about it.
function staleness(d: any, now = Date.now()): Record<string, string[]> {
  const out: Record<string, string[]> = {};
  const add = (s: string, why: string) => (out[s] ||= []).push(why);
  const check = (s: string, label: string, r: any) => {
    if (!r) { add(s, `${label} has never been read`); return; }
    if (!r.ok) { add(s, `${label} could not be read (${String(r.detail || "no reason given").slice(0, 120)})`); return; }
    const h = (now - Date.parse(r.synced_at)) / 3_600_000;
    if (!(h <= STALE_HOURS)) add(s, `${label} last read ${isFinite(h) ? Math.round(h) + " hours ago" : "at an unknown time"}`);
  };
  for (const s of STORES) {
    check(s, "eBay returns and cases", (d.sync || []).find((r: any) => r.store_code === s));
    const ds = (d.disputeSync || []).filter((r: any) => r.store_code === s);
    check(s, "eBay payment disputes", ds.find((r: any) => r.source === "ebay"));
    check(s, "Shopify chargebacks", ds.find((r: any) => r.source === "shopify"));
    check(s, "Shopify unpaid orders", (d.paymentSync || []).find((r: any) => r.store_code === s));
  }
  return out;
}

// A red row straight under the header. Inserted rather than threaded through
// every template, so all four mails carry it identically.
function withWarning(html: string, lines: string[]): string {
  if (!lines.length) return html;
  const row = `<tr><td style="padding:12px 14px;background:#ffffff;border-top:3px solid #b3261e;">
      <div style="font-size:13px;font-weight:800;color:${C.bad};">This list may be out of date</div>
      <div style="font-size:12px;color:${C.ink};margin-top:5px;line-height:1.6;">${lines.map(esc).join("<br>")}</div>
      <div style="font-size:12px;color:${C.faint};margin-top:6px;line-height:1.6;">Anything that arrived since then is not below. Check eBay and Shopify directly today.</div>
    </td></tr>`;
  const i = html.indexOf("</td></tr>");
  return i < 0 ? html : html.slice(0, i + 10) + row + html.slice(i + 10);
}

// ---------------------------------------------------------------------------
// BACKUPS RIDE ON THE DM DIGEST (Ethan, 2026-09-30: "put it in an existing email
// and only alert me when it's after a certain time"). Nothing to do with claims —
// this is simply the one mail that reaches Ethan alone every morning. The backup
// script posts a backup_runs row (0120) after each run; when the newest GOOD one
// is older than BACKUP_STALE_HOURS the digest gets a red "Backups" row, and it is
// sent even on a morning with no claims to report. Otherwise it adds nothing.
//
// 48 hours: the backup runs at 2am, or on the next unlock if the laptop was
// closed, so one missed night is routine and two in a row is not. From Sep 22
// to Sep 30 it went nine nights without one and nobody knew.
// ---------------------------------------------------------------------------
const BACKUP_STALE_HOURS = 48;

async function backupWarning(now = Date.now()): Promise<string[]> {
  const fix = "Open or unlock the laptop so it can catch up; if it still does not, the reason is in BACKUP-PROBLEM.txt under %LOCALAPPDATA%\\SPEEKSNET Backup, or in LAST-BACKUP.txt in the Drive backups folder.";
  try {
    const rows = await sb(`backup_runs?select=finished_at,snapshot&ok=eq.true&order=finished_at.desc&limit=1`,
      { headers: { Prefer: "return=representation" } }) || [];
    if (!rows.length) return [`No complete SPEEKSNET backup has ever been recorded. ${fix}`];
    const h = (now - Date.parse(rows[0].finished_at)) / 3_600_000;
    if (h <= BACKUP_STALE_HOURS) return [];
    const when = new Date(rows[0].finished_at).toLocaleString("en-US", {
      timeZone: "America/Chicago", weekday: "short", month: "short", day: "numeric", hour: "numeric", minute: "2-digit",
    });
    return [`The last complete SPEEKSNET backup was ${Math.floor(h / 24)} days ago (${when}, folder ${rows[0].snapshot}). ${fix}`];
  } catch (e) {
    // Saying so beats staying quiet: a check that cannot run is how Sep 22-30 happened.
    return [`Could not check the SPEEKSNET backups: ${String((e as Error)?.message ?? e).slice(0, 160)}`];
  }
}

function withBackupWarning(html: string, lines: string[]): string {
  if (!lines.length) return html;
  const row = `<tr><td style="padding:12px 14px;background:#ffffff;border-top:3px solid #b3261e;">
      <div style="font-size:13px;font-weight:800;color:${C.bad};">Backups</div>
      <div style="font-size:12px;color:${C.ink};margin-top:5px;line-height:1.6;">${lines.map(esc).join("<br>")}</div>
    </td></tr>`;
  const i = html.indexOf("</td></tr>");
  return i < 0 ? html : html.slice(0, i + 10) + row + html.slice(i + 10);
}

// SENT BACK BY THE DM (0164) is due today whatever its own date says: the DM
// has just said it is not done, so it belongs in today's 4pm mails and on the
// manager's feed, with the DM's reason under it.
function allRows(d: any): Row[] {
  const today = d.today || chicagoDay(new Date());
  const tag = (fn: (x: any) => Row) => (x: any): Row => {
    const r = fn(x);
    r.urgency = x.urgency ?? null;
    // The date urgencyOf went by — eBay's own day for an eBay deadline (the
    // old chicagoDay printed it a day late), eBay's date for a return.
    if (x.due_day) r.due = x.due_day;
    if (x.dm?.status === "denied" && NEED.includes(r.state)) {
      r.sentBack = { by: x.dm.by || null, note: x.dm.note || null };
      if (!r.due || r.due > addDaysIso(today, 1)) r.due = today;
    } else if (x.dm?.kind === "not_done" && NEED.includes(r.state)) {
      r.notDone = { by: x.dm.resolved_by || null, why: x.dm.why || null };
      if (!r.due || r.due > addDaysIso(today, 1)) r.due = today;
    }
    return r;
  };
  return [
    ...(d.disputes || []).map(tag(disputeRow)),
    ...(d.cases || []).filter((c: any) => !isPlainReturn(c)).map(tag(caseRow)),
    ...(d.cases || []).filter(returnActNow).map(tag(returnRow)),
    ...(d.mismatches || []).map(tag(mismatchRow)),
    ...(d.payments || []).map(tag(paymentRow)),
    ...(d.labels || []).map(tag(labelRow)),
  ];
}

// WHAT IS ALLOWED IN A MAIL TODAY. Needing a person, and not inside its quiet
// window. quiet_until is the INR rule (Ethan, 2026-09-23: "once they are
// notified about it via email, they don't need to see it again until the day of
// needing to refund") — set by stateOf, only ever read here.
// Quiet ends a day before the refund day, not on it — see DUE TODAY MEANS BY
// TOMORROW below. Otherwise an INR would be hidden on the very day it is meant
// to be called due.
const mailable = (r: Row, today: string) => NEED.includes(r.state) && !r.hush && !(r.quiet && r.quiet > addDaysIso(today, 1));

// DUE TODAY (Ethan, 2026-11-25: both mails should show "what is truly due today
// ... instead of a day before or things that are just open", and returns go "as
// when they're due"). claims-disputes decides it (urgencyOf → `urgency`), so the
// tab's red section, its badges and these mails are one list:
//   - the morning mail splits into DUE TODAY (red) and OPEN (amber, with dates);
//   - both 4pm mails carry only 'today' items that were on that morning's mail.
// What it replaced, so nobody puts it back by accident:
//   - dueSoon, "deadline today OR tomorrow" (2026-10-02). Kept for card
//     authorizations only — they run out mid-morning (OVL #KS01-15083 at
//     11:04 AM, gone before that day's 4pm) — inside urgencyOf, not here.
//   - dueAt4pm's return rule (2026-11-21): a return is no longer due from the
//     moment it appears, so the 4pm needed a special case to hold it back to
//     eBay's day. Now its due day IS eBay's day, morning and 4pm alike — and
//     that includes "send the label" returns on their eBay deadline (Ethan's
//     11-25 answer covered both mails; the 11-21 rule had left labels off 4pm).
const dueToday = (r: Row) => r.urgency === "today";

// ONE BUCKET PER ROW (Ethan, 2026-11-20: "add returns and anything related to
// returns as one column so the math on the emails to me and manager make
// sense"). The digest used to count each column with its own filter, and the
// act-now returns (returnRow, 2026-11-07) matched none of them — on 11-20 MPL's
// manager mail said 9 need you while the DM's row added up to 3. Every row now
// lands in exactly one bucket, with eBay case as the catch-all, so the columns
// always sum to the manager's "need you". A refunded INR the carrier sent back
// to us ("Returned to us after we refunded") counts as a return: the job is
// restocking a returned device.
const BUCKETS = ["disputes", "inrs", "cases", "returns", "mismatch", "payments", "labels"] as const;
const BUCKET_WORD: Record<string, [string, string]> = {
  disputes: ["dispute", "disputes"], inrs: ["item not received", "items not received"],
  cases: ["eBay case", "eBay cases"], returns: ["return", "returns"],
  mismatch: ["refund mismatch", "refund mismatches"], payments: ["unpaid order", "unpaid orders"],
  labels: ["label not scanned", "labels not scanned"],
};
function bucketOf(r: Row): string {
  if (r.type === "dispute") return "disputes";
  if (r.type === "mismatch") return "mismatch";
  if (r.type === "payment") return "payments";
  if (r.type === "label") return "labels";
  if (r.actNow || r.note === "returned_to_us") return "returns";
  if (/item not received|refunded|delivered after/i.test(r.kindLabel)) return "inrs";
  return "cases";
}
const bucketCounts = (list: Row[]) => {
  const n: Record<string, number> = Object.fromEntries(BUCKETS.map((b) => [b, 0]));
  for (const r of list) n[bucketOf(r)]++;
  return n;
};

// RETURNS AT 4PM GO BY EBAY'S DATE (Ethan, 2026-11-21: "for anything returns, I
// don't need send the label to show up on the 4pm one and I only need returns to
// show up on the actual day they are due by eBay not by our due date which is
// the moment they can do it"). An act-now return is "due" in our sense from the
// moment it can be handled, which keeps it on every morning mail — right for the
// morning, too noisy for the 4pm alert. So at 4pm:
//   - "send the label" returns never appear;
//   - a delivered return (refund the buyer) appears only on eBay's own deadline
//     day (respondBy, the Pacific date — see pacificDay), not a day early.
// Everything else keeps dueSoon. The morning mail is unchanged.
const dueAt4pm = (r: Row, today: string) => {
  if (r.actNow) return r.note === "return_delivered" && !!r.respondBy && r.respondBy === today;
  return dueSoon(r, today);
};

// Soonest deadline first, then oldest, then biggest. A thing closing tonight
// belongs above a thing closing in three weeks whatever type it is — Ethan's
// "deadline order, not type order".
const bySoonest = (a: Row, b: Row) =>
  (a.due || "9999").localeCompare(b.due || "9999")
  || String(a.openedAt).localeCompare(String(b.openedAt))
  || (b.amount || 0) - (a.amount || 0);

// ---------------------------------------------------------------------------
// The house shell
// ---------------------------------------------------------------------------
// DARK MODE (Ethan's phone, 2026-10-01). Outlook on iOS doesn't honour a dark
// stylesheet; it inverts the light colours itself. Two things in the old shell
// broke under that:
//   * the header band was a pale tint (#fbeceb pink, #eef5f1 green). Inverted,
//     a tint turns muddy — the 4pm alert came out brown, with the grey subtitle
//     almost invisible on it. The band is now plain white, which inverts to the
//     same dark as the rest of the card, and the alert says "alert" with a red
//     rule along the top plus its red title, both of which survive inversion.
//   * <body> had 18px of padding and the card was width:600px; max-width:100%.
//     On a phone that is 100% of the body PLUS the padding, so the card ran
//     past the grey ground on the right, and the light grey turned into a
//     mid-grey slab. The ground is now a full-width white table and the card
//     a fluid table capped at 600px, so nothing can overhang anything.
// Keep any new band or row on white (or the near-white #f7faf8 already used for
// section rows) — no new tints.
function shell(title: string, sub: string, body: string, foot: string, alert = false) {
  const accent = alert ? C.bad : "#1c6b47";
  return `<body style="margin:0;padding:0;background:#ffffff;font-family:${FONT}">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="width:100%;background:#ffffff;"><tr><td align="center" style="padding:12px 8px;">
  <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="width:100%;max-width:600px;margin:0 auto;background:#ffffff;border:1px solid ${C.line};border-radius:12px;border-collapse:separate;">
    <tr><td style="padding:16px 14px;background:#ffffff;border-top:4px solid ${accent};border-radius:12px 12px 0 0;">
      <div style="font-size:17px;font-weight:800;color:${alert ? C.bad : C.ink};">${title}</div>
      <div style="font-size:12.5px;color:${C.faint};margin-top:5px;line-height:1.6;">${sub}</div>
    </td></tr>
    ${body}
    <tr><td style="padding:12px 14px;text-align:center;color:${C.faint};font-size:10.5px;line-height:1.6;border-top:1px solid ${C.line};background:#f7faf8;border-radius:0 0 12px 12px;">${foot}</td></tr>
  </table>
</td></tr></table>
</body>`;
}

const sectionRow = (label: string, color = C.faint) =>
  `<tr><td style="padding:10px 14px;border-top:1px solid ${C.line};background:#f7faf8;">
     <div style="font-size:11px;color:${color};letter-spacing:.04em;text-transform:uppercase;font-weight:700;">${esc(label)}</div>
   </td></tr>`;

function itemRow(r: Row, today: string, isNew = false) {
  const late = r.due && r.due < today;
  const todayDue = r.due && r.due === today;
  // A card authorization is red the day before it runs out (urgencyOf), but the
  // real date is still what is printed.
  const tomorrowDue = r.due && r.due === addDaysIso(today, 1);
  // A refunded INR, or anything the DM sent back, is due EVERY day until it is
  // dealt with — there is no deadline closing, so "closes today" would lie.
  const everyDay = r.state === "needs_claim" || REFUNDED_INR_NOTES.includes(r.note || "") || !!r.sentBack || !!r.notDone;
  const red = (t: string) => `<span style="color:${C.bad};font-weight:700;"> · ${t}</span>`;
  const verb = r.dueVerb || (r.note === "return_delivered" ? "refund by" : r.note === "return_label" ? "send the label by" : "due");
  const dueTxt = everyDay && !r.missed
    ? red(`due today${r.sentBack ? " — sent back by the DM" : r.notDone ? " — marked resolved, not done" : ""}`)
    : r.missed
    ?(r.missedText === "" ? "" : red(esc(r.missedText || "reply window shut")))
    : !r.due ? (dueToday(r) ? red("due today") : "")
    : todayDue ? red("due today")
    : late ? red(`overdue — was due ${esc(prettyDay(r.due))}`)
    : dueToday(r) && tomorrowDue ? red(`due today — the card runs out tomorrow`)
    : `<span style="color:${C.warn};font-weight:700;"> · ${esc(verb)} ${esc(prettyDay(r.due))}</span>`;
  const facts = r.facts.map(esc).join(" &nbsp;·&nbsp; ");
  const note = noteLine(r);
  const amt = r.amount == null ? "" : `<b>${money(r.amount)}</b>`;
  // Red edge = due today, amber = open with a later date (Ethan, 2026-11-25).
  // A border, not a tint, so it survives Outlook's dark-mode inversion (see shell).
  const edge = dueToday(r) ? C.bad : C.amberEdge;
  const fresh = isNew ? `<span style="color:#1c6b47;font-weight:800;">New · </span>` : "";
  return `<tr><td style="padding:14px;border-top:1px solid ${C.line};border-left:4px solid ${edge};">
    <div style="font-size:11px;color:${C.faint};letter-spacing:.04em;text-transform:uppercase;">${fresh}${esc(r.kindLabel)}${dueTxt}</div>
    <div style="font-size:15px;font-weight:700;color:${C.ink};margin:4px 0 6px;">${esc(r.title)}</div>
    <div style="font-size:13px;color:${C.ink};line-height:1.6;">${[amt, facts].filter(Boolean).join(" &nbsp;·&nbsp; ")}
      ${note ? `<br><span style="color:${C.faint};">${esc(note)}</span>` : ""}
    </div>
    ${r.link ? `<div style="margin-top:8px;font-size:12px;"><a href="${esc(r.link)}" style="color:#1c6b47;">${esc(r.linkLabel)}</a></div>` : ""}
  </td></tr>`;
}

// NOT SCANNED IS ONE BLOCK, NOT ONE ROW EACH (Ethan, 2026-12-05: "in case one
// whole day didn't get scanned and that is like 30 items ... the email can be
// generic"). A missed pickup means a whole day's labels at once, and thirty
// near-identical rows would bury everything else in the mail. So every label
// row in a list is drawn as ONE summary block — how many, which carriers, how
// much, how old — pointing at the Not Scanned tab, where every tracking number
// is. Each label is still its own row underneath: the counts, the buckets and
// hold_email_log (which drives the 4pm mails) all see every one.
function labelBlock(rows: Row[], today: string) {
  const byCarrier: Record<string, number> = {};
  for (const r of rows) {
    const c = (r.kindLabel.replace(/^Not scanned by /, "") || "the carrier");
    byCarrier[c] = (byCarrier[c] || 0) + 1;
  }
  const carriers = Object.keys(byCarrier).sort((a, b) => byCarrier[b] - byCarrier[a]);
  const who = carriers.length === 1 ? carriers[0] : carriers.slice(0, -1).join(", ") + " and " + carriers[carriers.length - 1];
  const total = rows.reduce((s, r) => s + (r.amount || 0), 0);
  const days = rows.map((r) => r.openedAt ? chicagoDay(r.openedAt) : "").filter(Boolean).sort();
  const made = !days.length ? "" : days[0] === days[days.length - 1]
    ? `Labels made ${prettyDay(days[0])}` : `Labels made ${prettyDay(days[0])} – ${prettyDay(days[days.length - 1])}`;
  const n = rows.length;
  const facts = [
    carriers.length > 1 ? carriers.map((c) => `${c} ${byCarrier[c]}`).join(" · ") : "",
    made,
  ].filter(Boolean).map(esc).join(" &nbsp;·&nbsp; ");
  const backs = rows.filter((r) => r.sentBack || r.notDone).length;
  return `<tr><td style="padding:14px;border-top:1px solid ${C.line};border-left:4px solid ${C.bad};">
    <div style="font-size:11px;color:${C.faint};letter-spacing:.04em;text-transform:uppercase;">Not scanned by the carrier<span style="color:${C.bad};font-weight:700;"> · due today</span></div>
    <div style="font-size:15px;font-weight:700;color:${C.ink};margin:4px 0 6px;">${n} ${n === 1 ? "parcel" : "parcels"} ${esc(who)} ${carriers.length > 1 ? "haven't" : "hasn't"} scanned</div>
    <div style="font-size:13px;color:${C.ink};line-height:1.6;"><b>${money(total)}</b>${facts ? ` &nbsp;·&nbsp; ${facts}` : ""}
      <br><span style="color:${C.faint};">${n === 1 ? "The buyer sees a label that never shipped." : "Their buyers see labels that never shipped — often a missed pickup."} Call ${esc(who)} with the tracking ${n === 1 ? "number" : "numbers"} in the Not Scanned tab, then check each one in with what they said. A scan clears it by itself.${backs ? ` ${backs} of these ${backs === 1 ? "was" : "were"} sent back or marked resolved and not done — see the tab.` : ""}</span>
    </div>
    <div style="margin-top:8px;font-size:12px;"><a href="${TOOL_URL}/workspace.html#claims" style="color:#1c6b47;">Open the Not Scanned tab</a></div>
  </td></tr>`;
}
// Every list in every mail is drawn through this, so the labels collapse
// wherever they land. The block goes where the first label would have.
function rowsHtml(list: Row[], today: string, isNew?: (r: Row) => boolean) {
  const labels = list.filter((r) => r.type === "label");
  let out = "", done = false;
  for (const r of list) {
    if (r.type !== "label") { out += itemRow(r, today, isNew ? isNew(r) : false); continue; }
    if (!done) { out += labelBlock(labels, today); done = true; }
  }
  return out;
}

// The one-line "so what" under an item, in the same words the card uses.
function noteLine(r: Row): string {
  const base = noteBase(r);
  if (r.notDone && !r.sentBack) {
    const nd = `${r.notDone.by || "Someone"} marked this resolved, but it isn't done — the system says: ${r.notDone.why || "eBay and Shopify don't back it up"}.`;
    return base ? `${nd} ${base}` : nd;
  }
  if (!r.sentBack) return base;
  const back = `The DM sent this back${r.sentBack.by ? ` (${r.sentBack.by})` : ""}: "${r.sentBack.note || ""}"`;
  return base ? `${back} — ${base}` : back;
}
function noteBase(r: Row): string {
  // A payment has no "response" — what matters is whether Shopify can still
  // charge the card, so it gets its own three lines, in the card's words.
  if (r.type === "payment") {
    if (r.note === "resolution_disputed") return "Someone marked this resolved, but Shopify can still charge the card — the order was not charged or cancelled.";
    if (r.missed) return "Shopify can't charge this card any more. Collect it another way, or cancel or refund what didn't ship.";
    return "Fulfil the order to charge the card, or cancel it if it isn't going.";
  }
  if (r.type === "label") {
    if (r.note === "resolution_disputed") return "Someone marked this resolved, but the carrier still hasn't scanned it.";
    return "The carrier hasn't scanned this parcel, so the buyer sees a label that never shipped. Call them today with the tracking number, then check it in with what they said. A scan clears it by itself.";
  }
  if (r.note === "return_delivered")
    return `The return is back with us. Check it over and issue the refund${r.due ? ` by ${prettyDay(r.due)}, eBay's deadline` : ""}.`;
  if (r.note === "return_label")
    return `The buyer can't send it back until we provide a label. Send it${r.due ? ` by ${prettyDay(r.due)}, eBay's deadline` : ""}.`;
  if (r.note === "delivered_after_refund")
    return `It turned up after we refunded the buyer. The carrier does not owe this one — call eBay, then record what they did.${r.paybackBy ? ` eBay pays it back only until ${prettyDay(r.paybackBy)}.` : ""}`;
  if (r.note === "returned_to_us")
    return "The carrier sent it back to us. Put it back in stock in Shopify, then mark it resolved — the system checks Shopify.";
  if (r.note === "never_scanned")
    return "The carrier never scanned it, so a claim won't work. Find the device — it may never have left the store — and restock it.";
  if (r.note === "tracking_mismatch")
    return `eBay's tracking doesn't match the label we shipped on${r.trackingDetail ? ` (${r.trackingDetail})` : ""}. Give eBay the right tracking on the request today — the buyer sees a parcel that never shipped.`;
  if (r.note === "resolution_disputed")
    return "Someone marked this resolved and the site still shows no response.";
  if (r.note === "missed_window")
    return "No response was recorded before the deadline, and no late one is accepted — but that doesn't mean we lose. This clears when the site closes it; if you hear the outcome first, mark it resolved.";
  if (r.state === "needs_claim")
    return "The buyer was refunded and the parcel is lost in transit — open or link a carrier claim.";
  return "";
}

// ---------------------------------------------------------------------------
// 1. Manager daily
// ---------------------------------------------------------------------------
function managerDaily(store: string, rows: Row[], seen: Set<string>, extras: { returns: number; claims: number; quiet: number; waiting?: number }, today: string) {
  // DUE TODAY, THEN OPEN (Ethan, 2026-11-25). Two lists, not "new" vs "still
  // waiting": what has to be done today is the question a manager opens this
  // with. New-since-yesterday is a tag on the item instead of its own section.
  const list = rows.slice().sort(bySoonest);
  const isNew = (r: Row) => !seen.has(`${r.type}|${r.key}`);
  const now = list.filter(dueToday);
  const later = list.filter((r) => !dueToday(r));
  const total = list.reduce((s, r) => s + (r.amount || 0), 0);

  let body = `<tr><td style="padding:12px 14px;border-top:1px solid ${C.line};">
    <table role="presentation" width="100%"><tr>
      <td style="font-size:12px;color:${C.faint};"><b style="color:${now.length ? C.bad : C.ink};font-size:19px;">${now.length}</b><br>due today</td>
      <td style="font-size:12px;color:${C.faint};"><b style="color:${later.length ? C.warn : C.ink};font-size:19px;">${later.length}</b><br>open, due later</td>
      <td style="font-size:12px;color:${C.faint};text-align:right;"><b style="color:${C.ink};font-size:19px;">${money(total)}</b><br>at stake</td>
    </tr></table></td></tr>`;
  // What the "need you" number is made of — the same buckets as the DM's table,
  // so the two mails add up the same way.
  if (list.length) {
    const n = bucketCounts(list);
    const parts = BUCKETS.filter((b) => n[b]).map((b) => `${n[b]} ${BUCKET_WORD[b][n[b] === 1 ? 0 : 1]}`);
    body += `<tr><td style="padding:0 14px 12px;font-size:12.5px;color:${C.faint};line-height:1.6;">${list.length} in all: ${esc(parts.join(" · "))}</td></tr>`;
  }

  if (now.length) {
    body += sectionRow(`Due today — ${now.length}`, C.bad);
    body += rowsHtml(now, today, isNew);
  } else if (list.length) {
    body += `<tr><td style="padding:12px 14px;border-top:1px solid ${C.line};font-size:13px;color:${C.ink};">Nothing is due today.</td></tr>`;
  }
  if (later.length) {
    body += sectionRow(`Open — due later, soonest first — ${later.length}`, C.warn);
    body += rowsHtml(later, today, isNew);
  }

  const quiet: string[] = [];
  if (extras.returns) quiet.push(`${extras.returns} ${extras.returns === 1 ? "return" : "returns"} waiting on the buyer`);
  // Replied to, or past a window eBay won't reopen — still open, nothing to do
  // until eBay decides (claims-disputes hushOf).
  if (extras.waiting) quiet.push(`${extras.waiting} case${extras.waiting === 1 ? "" : "s"} waiting on eBay's decision`);
  if (extras.claims) quiet.push(`${extras.claims} claim${extras.claims === 1 ? "" : "s"} over 7 days`);
  // An INR that has been told about once and is waiting for its refund date is
  // not "nothing" — it is a date being kept. Saying so is what stops someone
  // thinking the tool forgot about it.
  if (extras.quiet) quiet.push(`${extras.quiet} item-not-received waiting on its refund date`);
  if (quiet.length) {
    body += `<tr><td style="padding:13px 14px;border-top:1px solid ${C.line};background:#f7faf8;font-size:12.5px;color:${C.faint};line-height:1.7;">
      <b style="color:${C.ink};">Also on your tab:</b> ${esc(quiet.join(" · "))}.</td></tr>`;
  }

  return shell(
    `${STORE_NAME[store] || store} — money we're still holding`,
    `What is due today first, in red, then everything else still open, in amber, with the day it is due. Each one stays on this email every morning until the site itself shows it is dealt with.`,
    body,
    `Open the Claims &amp; Disputes tool at <a href="${TOOL_URL}" style="color:#1c6b47;">speeksnet.com</a>.<br>Marking something resolved is checked against eBay and Shopify — if they don't back it up, it goes to the DM to confirm.`,
  );
}

// ---------------------------------------------------------------------------
// 2. The 4pm nudge, to the store
// ---------------------------------------------------------------------------
function managerNudge(store: string, rows: Row[], today: string) {
  const total = rows.reduce((s, r) => s + (r.amount || 0), 0);
  const body = rowsHtml(rows.sort(bySoonest), today);
  return shell(
    `${money(total)} due today`,
    // "Still open on the site" rather than "no response from us": since 0119 a
    // card that runs out today lands here too, and there is no reply to it.
    `${esc(STORE_NAME[store] || store)}. ${rows.length === 1 ? "This was" : "These were"} on your email this morning and ${rows.length === 1 ? "is" : "are"} still open on the site.`,
    body,
    `Sent at 4:00 PM only when something is due today and nothing has changed since the morning email. Returns are listed on eBay's own deadline day; a card authorization the day before it runs out.<br>Answer it — or charge or cancel the order — and this stops. The next read of the site clears it by itself.`,
    true,
  );
}

// ---------------------------------------------------------------------------
// 3. The DM digest
// ---------------------------------------------------------------------------
function dmDigest(byStore: Record<string, Row[]>, counts: Record<string, any>, newMissed: Row[], toConfirm: any[], today: string, closing: Row[] = [], writtenOff: Row[] = [], stillOpen: Row[] = []) {
  // ROW RULES ACROSS THE WHOLE ROW (desktop, 2026-10-24). The line used to sit
  // on the store cell only, so on a wide screen each store got a short stub
  // under its name and the numbers floated free of it. Every cell carries the
  // rule now, and the last row drops it so it doesn't double the footer's line.
  // Zeros are regular weight, not just a pale colour: dark-mode clients repaint
  // the pale grey nearly as bright as the real numbers, so colour alone lost them.
  const rule = (lastRow: boolean) => lastRow ? "" : `border-bottom:1px solid ${C.line};`;
  const col = (n: number, lastRow: boolean, color?: string, w = "9.5%") =>
    `<td width="${w}" style="text-align:center;padding:11px 3px;${rule(lastRow)}font-size:15px;font-weight:${n ? 700 : 400};color:${n ? (color || C.ink) : "#c9d5cd"};">${n || "—"}</td>`;

  // SHORT HEADERS (Ethan's phone, 2026-10-02). Eight full-word headers with no
  // gap between cells ran together into "STOREDISPUTESINRSCASES…" at phone
  // width. Short single words with padding fit at 360px; the footer spells them out.
  // Fixed widths so the columns are even instead of each sizing to its own
  // header word: store 17%, Claims 14% (the longest word, which touched DUE at
  // 360px at an even 12%), the other six 11.5%.
  // 2026-11-20: Ret added (returns, see bucketOf); store narrowed 17%→14% to
  // make room — a three-letter code still fits — and Claims keeps its 14%.
  // 2026-12-05: Scan added (labels not scanned, 0229); store and Claims 12%,
  // the other eight 9.5%.
  const widths = ["12%", "9.5%", "9.5%", "9.5%", "9.5%", "9.5%", "9.5%", "9.5%", "12%", "9.5%"];
  const head = ["Store", "Disp", "INR", "Case", "Ret", "Mism", "Pay", "Scan", "Claims", "Due"];
  const last = head.length - 1;
  let table = `<tr><td style="padding:14px 12px 6px;border-top:1px solid ${C.line};">
    <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="width:100%;border-collapse:collapse;table-layout:fixed;">
      <tr>${head.map((h, i) => `<th width="${widths[i]}" style="text-align:${i ? "center" : "left"};padding:0 3px 7px;white-space:nowrap;font-size:10px;font-weight:700;letter-spacing:.03em;color:${i === last ? C.bad : C.faint};text-transform:uppercase;border-bottom:1.5px solid ${C.ink};">${esc(h)}</th>`).join("")}</tr>`;

  const shown = STORES.filter((s) => {
    const c = counts[s];
    return c && (c.disputes || c.inrs || c.cases || c.returns || c.mismatch || c.payments || c.labels || c.claims || c.dueToday);
  });
  const any = shown.length > 0;
  shown.forEach((s, i) => {
    const c = counts[s];
    const lastRow = i === shown.length - 1;
    table += `<tr>
      <td width="${widths[0]}" style="padding:11px 3px;${rule(lastRow)}font-size:13px;font-weight:700;color:${C.ink};">${esc(s)}</td>
      ${col(c.disputes, lastRow)}${col(c.inrs, lastRow)}${col(c.cases, lastRow)}${col(c.returns, lastRow)}${col(c.mismatch, lastRow)}${col(c.payments, lastRow)}${col(c.labels, lastRow)}${col(c.claims, lastRow, C.warn, widths[8])}${col(c.dueToday, lastRow, C.bad)}
    </tr>`;
  });
  table += `</table></td></tr>`;
  if (!any) table = `<tr><td style="padding:16px 14px;border-top:1px solid ${C.line};font-size:13px;color:${C.ink};">Nothing is outstanding at any store this morning.</td></tr>`;

  let body = table;
  // STILL NOT DONE FROM YESTERDAY'S 4PM (Ethan, 2026-11-25: wants to be told the
  // next morning about what was due and didn't get done). Exactly the items on
  // yesterday's 4:05 dm_due_today mail (hold_email_log) that still need a person
  // today — so the store was told at 8:35 and again at 4:00, and it is still
  // open. Repeats every morning while it stays that way only if it keeps making
  // the 4pm list; a missed window is left to "worth a conversation" below.
  if (stillOpen.length) {
    const stores = [...new Set(stillOpen.map((r) => r.store))].sort();
    body += sectionRow(`Flagged at 4pm yesterday — still not done (${stillOpen.length})`, C.bad);
    for (const s of stores) {
      const list = stillOpen.filter((r) => r.store === s).sort(bySoonest);
      body += `<tr><td style="padding:10px 14px 0;border-top:1px solid ${C.line};font-size:13px;font-weight:800;color:${C.ink};">${esc(STORE_NAME[s] || s)} — ${list.length}</td></tr>`;
      body += rowsHtml(list, today);
    }
  }
  if (newMissed.length) {
    body += sectionRow("New — worth a conversation", C.bad);
    body += newMissed.map((r) => `<tr><td style="padding:14px;border-top:1px solid ${C.line};">
      <div style="font-size:11px;color:${C.faint};letter-spacing:.04em;text-transform:uppercase;">${r.type === "payment" ? "Uncollected payment" : "Missed reply window"}</div>
      <div style="font-size:15px;font-weight:700;color:${C.ink};margin:4px 0 6px;">${esc(r.store)} — ${money(r.amount)} ${esc(r.kindLabel)}</div>
      <div style="font-size:13px;color:${C.ink};line-height:1.6;">${esc(r.facts.join(" · "))}<br>
        <span style="color:${C.faint};">${r.type === "payment"
          ? "The card authorization ran out before the order was charged. The money has to be collected another way now."
          : "The deadline passed with no response recorded from the store."}</span></div>
    </td></tr>`).join("");
  }
  // EBAY'S PAYBACK WINDOW CLOSING (2026-11-06). A delivered refund eBay hasn't
  // paid back, in its last PAYBACK_WARN_DAYS — after that day the money is gone
  // for good, so it is listed every morning (not once, like a missed window),
  // soonest first, until eBay pays or the window shuts.
  if (closing.length) {
    const left = (by: string) => Math.round((Date.parse(by) - Date.parse(today)) / 86400000);
    body += sectionRow(`eBay payback window closing — ${closing.length}`, C.bad);
    body += [...closing].sort((a, b) => String(a.paybackBy).localeCompare(String(b.paybackBy))).map((r) => {
      const n = left(r.paybackBy || today);
      return `<tr><td style="padding:14px;border-top:1px solid ${C.line};">
      <div style="font-size:11px;color:${C.faint};letter-spacing:.04em;text-transform:uppercase;">Delivered after we refunded · <span style="color:${C.bad};font-weight:700;">${n <= 0 ? "last day today" : `${n} day${n === 1 ? "" : "s"} left`}</span></div>
      <div style="font-size:15px;font-weight:700;color:${C.ink};margin:4px 0 6px;">${esc(r.store)} — ${money(r.amount)} · ${esc(r.title)}</div>
      <div style="font-size:13px;color:${C.ink};line-height:1.6;">${esc(r.facts.join(" · "))}<br>
        <span style="color:${C.faint};">The carrier says it was delivered, and eBay's payouts don't show the money back yet. eBay pays it back only until ${esc(prettyDay(r.paybackBy || ""))}.</span></div>
    </td></tr>`;
    }).join("");
  }
  // WRITTEN OFF (Ethan, 2026-11-06). A delivered refund eBay never paid back
  // inside its 30 days, with no claim on it: nobody is left to pay, so it left
  // the managers' list. Said here ONCE (hold_email_log, like a missed window) so
  // the loss is seen rather than vanishing.
  if (writtenOff.length) {
    const total = writtenOff.reduce((a, r) => a + (Number(r.amount) || 0), 0);
    body += sectionRow(`Written off — ${writtenOff.length}, ${money(total)}`, C.bad);
    body += writtenOff.map((r) => `<tr><td style="padding:14px;border-top:1px solid ${C.line};">
      <div style="font-size:11px;color:${C.faint};letter-spacing:.04em;text-transform:uppercase;">Delivered after we refunded · eBay's window closed ${esc(prettyDay(r.paybackBy || ""))}</div>
      <div style="font-size:15px;font-weight:700;color:${C.ink};margin:4px 0 6px;">${esc(r.store)} — ${money(r.amount)} · ${esc(r.title)}</div>
      <div style="font-size:13px;color:${C.ink};line-height:1.6;">${esc(r.facts.join(" · "))}<br>
        <span style="color:${C.faint};">eBay didn't pay it back within its 30 days and no claim was opened. A carrier won't pay on a delivered parcel, so it has come off the store's list. Shown once.</span></div>
    </td></tr>`).join("");
  }
  // RESOLUTIONS TO CONFIRM (0164). Every "resolved" a manager saved that eBay
  // or Shopify doesn't back up, from the moment it is saved — not after a grace
  // period, as the old "site disagrees" list was. Repeats every morning until
  // the DM confirms it or sends it back in the tool, or the sites catch up.
  if (toConfirm.length) {
    body += sectionRow(`Resolutions to confirm — ${toConfirm.length}`, C.warn);
    body += toConfirm.map((q) => {
      const days = q.resolved_at ? Math.max(0, Math.round((Date.parse(today) - Date.parse(chicagoDay(q.resolved_at))) / 86400000)) : 0;
      const what = q.type === "unrestocked" ? "Returned, not back in stock"
        : q.type === "mismatch" ? "Refund mismatch" : q.type === "payment" ? "Unpaid order" : q.type === "label" ? "Label not scanned"
        : q.type === "dispute" ? (q.source === "ebay" ? "eBay payment dispute" : "Shopify chargeback")
        : (q.kind === "inquiry" || q.case_type === "ITEM_NOT_RECEIVED") ? "Item not received" : "eBay case";
      return `<tr><td style="padding:14px;border-top:1px solid ${C.line};">
        <div style="font-size:11px;color:${C.faint};letter-spacing:.04em;text-transform:uppercase;">${esc(what)} · marked resolved ${days ? `${days} day${days === 1 ? "" : "s"} ago` : "today"}</div>
        <div style="font-size:15px;font-weight:700;color:${C.ink};margin:4px 0 6px;">${esc(q.store_code)} — ${money(q.amount)}${q.order ? ` · ${esc(q.order)}` : ""}</div>
        <div style="font-size:13px;color:${C.ink};line-height:1.6;"><b>${esc(q.resolved_by || "The manager")} said:</b> “${esc(q.resolved_note || "")}”<br>
          <span style="color:${C.bad};"><b>The system says:</b> ${esc(q.why || "")}.</span>${q.fact_kind === "not_done" ? `<br><span style="color:${C.faint};">Back on the manager's list until it's fixed — confirm only if it's right and the sites will never match.</span>` : q.fact_kind === "unverifiable" ? `<br><span style="color:${C.faint};">Only you can settle this one — the store can't do anything more about what we can read.</span>` : ""}</div>
      </td></tr>`;
    }).join("");
    body += `<tr><td style="padding:12px 14px;border-top:1px solid ${C.line};font-size:12.5px;color:${C.faint};line-height:1.6;">Confirm or send each one back in Claims &amp; Disputes → To Confirm at <a href="${TOOL_URL}/workspace.html#claims" style="color:#1c6b47;">speeksnet.com</a>. Sending one back needs a reason; the manager sees it.</td></tr>`;
  }

  return shell(
    "What is still sitting with the managers",
    "Counts are items still needing a person to do something. Anything already answered or settled is left out.",
    body,
    `Disp = disputes · INR = item not received · Case = eBay cases · Ret = returns that need us (back with us, needs our label, or sent back by the carrier) · Mism = refund mismatches · Pay = unpaid orders · Scan = labels the carrier hasn't scanned after 24 hours · Claims = claims over 7 days · Due = due today (a card authorization the day before it runs out).<br>Sent on the mornings the managers are emailed, so this is what went out to them today.<br>A store with nothing outstanding is left out of the table entirely.`,
  );
}

// ---------------------------------------------------------------------------
// 4. The DM's 4pm "due today and not done"
// ---------------------------------------------------------------------------
function dmDueToday(byStore: Record<string, Row[]>, today: string) {
  const stores = Object.keys(byStore).filter((s) => byStore[s].length).sort();
  const total = stores.reduce((s, k) => s + byStore[k].reduce((n, r) => n + (r.amount || 0), 0), 0);
  let body = "";
  for (const s of stores) {
    body += sectionRow(`${STORE_NAME[s] || s} — ${byStore[s].length} still open`, C.bad);
    body += rowsHtml(byStore[s].sort(bySoonest), today);
  }
  return shell(
    `${money(total)} due today and still unanswered`,
    `${stores.length === 1 ? "One store has" : `${stores.length} stores have`} something due today. ${
      stores.length === 1 ? "It was" : "They were"} on this morning's email and ${stores.length === 1 ? "is" : "are"} still open on the site.`,
    body,
    `Sent at 4:00 PM only when something is due today and the store has not dealt with it. Returns are listed on eBay's own deadline day; a card authorization the day before it runs out.<br>Nothing here can be cleared from this email — the store has to answer it, or charge or cancel the order, on the site.`,
    true,
  );
}

// ---------------------------------------------------------------------------
async function sb(path: string, init?: RequestInit) {
  const res = await fetch(`${SUPABASE_URL}/rest/v1/${path}`, {
    ...init,
    headers: {
      apikey: SERVICE_KEY, Authorization: `Bearer ${SERVICE_KEY}`,
      "Content-Type": "application/json", Prefer: "return=minimal",
      ...(init?.headers || {}),
    },
  });
  if (!res.ok) throw new Error(`${path} -> ${res.status} ${(await res.text()).slice(0, 200)}`);
  const t = await res.text();
  return t ? JSON.parse(t) : null;
}

// EVERY ROW, NOT THE FIRST 1,000. PostgREST caps a read at 1,000 rows whatever
// limit= says, and says nothing when it does. Ordered by id so the pages never
// overlap or skip.
async function sbAll(path: string): Promise<any[]> {
  const out: any[] = [];
  for (let offset = 0; ; offset += 1000) {
    const page = await sb(`${path}&order=id.asc&limit=1000&offset=${offset}`,
      { headers: { Prefer: "return=representation" } }) || [];
    out.push(...page);
    if (page.length < 1000) return out;
  }
}

async function recipients(key: string): Promise<string[]> {
  const rows = await sb(`email_recipients?select=email&list_key=eq.${encodeURIComponent(key)}`,
    { headers: { Prefer: "return=representation" } });
  return (rows || []).map((r: any) => String(r.email).trim()).filter(Boolean);
}

// ⚠️ A 404 FROM THE RELAY DOES NOT MEAN THE MAIL WAS NOT SENT — see the long
// note in refund-mismatch. Apps Script answers the POST with a 302 to a one-time
// echo URL, and it is the ECHO that 404s. The redirect is not followed; the 302
// is itself proof doPost ran. Retrying on it would mail everyone twice.
async function relay(to: string, subject: string, html: string) {
  let status = 0;
  for (let attempt = 0; attempt < 3; attempt++) {
    if (attempt) await new Promise((r) => setTimeout(r, attempt * 4000));
    try {
      const res = await fetch(GMAIL_RELAY, {
        method: "POST", headers: { "Content-Type": "application/json; charset=utf-8" },
        body: JSON.stringify({ secret: OPS_SECRET, to, subject, html }),
        redirect: "manual",
      });
      status = res.status;
      await res.body?.cancel().catch(() => {});
      if (res.ok || (status >= 300 && status < 400)) return { ok: true, status, attempts: attempt + 1 };
    } catch (e) {
      return { ok: false, status: 0, attempts: attempt + 1, error: String(e).slice(0, 120) };
    }
  }
  return { ok: false, status, attempts: 3 };
}

// Same broadcast claims-disputes sends after a write: open pages re-run their
// claims checks, which is what puts the 4pm card in the feed. Best-effort — the
// feed's own poll picks it up anyway.
async function pingFeed(store: string) {
  try {
    await fetch(`${SUPABASE_URL}/realtime/v1/api/broadcast`, {
      method: "POST",
      headers: { "Content-Type": "application/json", apikey: SERVICE_KEY, Authorization: `Bearer ${SERVICE_KEY}` },
      body: JSON.stringify({ messages: [{ topic: "speeks-notify", event: "changed", payload: { tool: "claims", store, ts: Date.now() } }] }),
    });
  } catch (_) { /* best-effort */ }
}

async function logSent(kind: string, store: string, rows: Row[], today: string) {
  if (!rows.length) return;
  await sb("hold_email_log", {
    method: "POST",
    body: JSON.stringify(rows.map((r) => ({
      kind, store_code: store, item_type: r.type, item_key: r.key, state: r.state, sent_on: today,
    }))),
  });
}

// ---------------------------------------------------------------------------
Deno.serve(async (req: Request) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: cors });
  const url = new URL(req.url);
  if ((url.searchParams.get("secret") || "") !== OPS_SECRET) return json({ error: "unauthorised" }, 401);

  const kind = String(url.searchParams.get("kind") || "manager_daily");

  // SAMPLE. Fixed rows, so every one of the four can be looked at on any day.
  // Two of them only exist when a deadline happens to fall today, which makes
  // them unviewable most of the time — no way to check a template somebody is
  // about to present. Reads nothing, writes nothing, sends nothing. The figures
  // are real ones from 2026-09-23.
  if (url.searchParams.get("sample") === "1") {
    const day = chicagoDay(new Date());
    const base: Row = {
      type: "dispute", key: "k", store: "WSP", state: "needs_reply", note: null,
      kindLabel: "Shopify chargeback", title: "", facts: [], amount: 0, due: "",
      link: "", linkLabel: "", quiet: null, missed: false, contestedSince: null,
      openedAt: "2026-09-08T00:00:00Z",
    };
    const mk = (o: Partial<Row>): Row => ({ ...base, ...o });
    const cb = (key: string, title: string, amt: number, order: string, code: string, due: string) =>
      mk({ key, title, amount: amt, due, facts: [`Order ${order}`, `Network code ${code}`],
           link: "https://admin.shopify.com/store/paymore-westport/payments/disputes",
           linkLabel: "Respond in Shopify" });

    // 0119: a card on its last chargeable day (LEE #MO01-9799, 2026-09-28) and
    // one that already ran out (WSP #MO02-6808), both real.
    const pay = (o: Partial<Row>) => mk({ type: "payment", linkLabel: "Open in Shopify",
      dueVerb: "charge the card by", missedText: "card expired", ...o });
    const cardToday = pay({ key: "p1", state: "needs_reply", kindLabel: "Card not charged yet",
      title: "Pitfall (Atari 2600, 1982)", amount: 16.26, due: addDaysIso(day, 1), facts: ["Order #MO02-7002", "1 not shipped"],
      link: "https://admin.shopify.com/store/paymore-westport/orders/1" });
    const cardGone = pay({ key: "p2", state: "due", note: "missed_window", missed: true, missedText: "",
      kindLabel: "Card expired — not collected", title: "Sony PlayStation 5 Digital", amount: 452.93,
      facts: ["Order #MO02-6808", "1 not shipped"], openedAt: "2026-08-25T00:00:00Z",
      link: "https://admin.shopify.com/store/paymore-westport/orders/2" });
    const dueToday = [
      cb("d1", "Product unacceptable", 199.99, "#MO02-6573", "13.3", day),
      cb("d2", "Product unacceptable", 120.00, "#MO02-6562", "13.3", day),
      cardToday,
    ];
    const wsp = [
      ...dueToday,
      mk({ key: "c1", type: "ebay_case", state: "needs_reply", kindLabel: "Item not received",
           title: "Nintendo Switch Joy-Cons 2 Pair Controller BEE-012 Red/Blue", amount: 74.99,
           due: addDaysIso(day, 3), facts: ["Order 27-15094-25739", "Buyer powerflowgaming"],
           openedAt: "2026-09-19T00:00:00Z" }),
      cb("d3", "Fraudulent", 331.40, "#MO02-6978", "4837", addDaysIso(day, 25)),
      mk({ key: "c2", type: "ebay_case", state: "needs_claim", kindLabel: "Refunded item not received",
           title: "Dell Latitude 5420 14\" i5-1135G7 2.4GHz 16GB RAM 256GB SSD", amount: 259.98,
           facts: ["Order 24-14843-32595", "Buyer ariz-store"], openedAt: "2026-09-02T00:00:00Z" }),
      mk({ key: "m1", type: "mismatch", state: "due", kindLabel: "Refund mismatch",
           title: "Refunded on eBay, but not on Shopify", amount: 519.99,
           facts: ["eBay order 25-15003-02000", "Shopify #MO02-6538"], openedAt: "2026-09-05T00:00:00Z" }),
      cardGone,
    ];
    const missed = [
      { ...cardGone, store: "WSP" },
      mk({ key: "x1", store: "MPL", kindLabel: "eBay payment dispute", missed: true, amount: 459.99,
           title: "Payment dispute", facts: ["Order 01-15084-49541", "Buyer did not recognise the transaction"] }),
      mk({ key: "x2", store: "BAL", type: "ebay_case", kindLabel: "eBay case", missed: true, amount: 799.99,
           title: "Asus ROG Strix Gaming PC", facts: ["Case 5384957079", "Due Sep 14"] }),
    ];
    // Real ones from 2026-11-03's first fact-check pass.
    const toConfirm = [
      { type: "ebay_case", kind: "inquiry", store_code: "LEE", amount: 209.99, order: "26-15129-13550",
        resolved_by: "LEE manager", resolved_note: "We got refunded. all is good.", resolved_at: "2026-10-09T15:00:00Z",
        why: "The buyer was refunded: eBay's payouts show $179.85 refunded from us and not credited back, and Shopify doesn't show the device back in stock (#MO01-9616)" },
      { type: "mismatch", store_code: "MPL", amount: 449.99, order: null,
        resolved_by: "MPL manager", resolved_note: "refunded on shopify", resolved_at: "2026-11-02T15:00:00Z",
        why: "eBay and Shopify still don't match on this order" },
    ];
    const byStore: Record<string, Row[]> = { OVL: [], LEE: [], WSP: wsp, MPL: [], BAL: [] };
    const counts: Record<string, any> = {
      BAL: { disputes: 2, inrs: 5, cases: 2, mismatch: 8, payments: 0, claims: 2, dueToday: 0 },
      MPL: { disputes: 2, inrs: 6, cases: 0, mismatch: 7, payments: 0, claims: 1, dueToday: 0 },
      WSP: { disputes: 3, inrs: 6, cases: 0, mismatch: 2, payments: 2, labels: 1, claims: 0, dueToday: 4 },
      LEE: { disputes: 0, inrs: 3, cases: 0, mismatch: 2, payments: 3, claims: 1, dueToday: 0 },
      OVL: { disputes: 1, inrs: 3, cases: 0, mismatch: 0, payments: 0, claims: 0, dueToday: 0 },
    };
    const html =
      kind === "manager_nudge" ? managerNudge("WSP", dueToday, day)
      : kind === "dm_due_today" ? dmDueToday({ WSP: dueToday }, day)
      : kind === "dm_digest" ? dmDigest(byStore, counts, missed, toConfirm, day, [], [], dueToday.slice(0, 2))
      : managerDaily("WSP", wsp, new Set(["dispute|d3", "ebay_case|c2", "mismatch|m1"]),
                     { returns: 6, claims: 0, quiet: 2 }, day);
    return new Response(html, { headers: { ...cors, "Content-Type": "text/html; charset=utf-8" } });
  }
  // dry=1 builds everything and reports what it WOULD send, sending nothing and
  // logging nothing. The only safe way to look at a change to these templates:
  // a real run cannot be taken back, and writing the log would make tomorrow's
  // "new since yesterday" wrong as well.
  const dry = url.searchParams.get("dry") === "1" || url.searchParams.get("preview") === "1";
  const only = (url.searchParams.get("store") || "").toUpperCase();
  // PREVIEW returns the first mail this run would build, as a page, and sends
  // and logs nothing. These templates are otherwise unviewable without waiting
  // for a real morning — which is how the first cut of them shipped looking
  // nothing like the rest of our reports.
  const preview = url.searchParams.get("preview") === "1";
  const previews: string[] = [];
  // ?to= sends the real thing to one address instead of the real lists — the
  // only way to prove the whole pipe, relay included, without mailing five
  // stores. It deliberately does NOT write hold_email_log: a test send that
  // marked items as told would make Monday's first mail claim there was nothing
  // new, and there would be no way to undo it.
  const toOverride = (url.searchParams.get("to") || "").trim();
  const listFor = async (key: string) => toOverride ? [toOverride] : await recipients(key);
  const logIt = async (kind: string, store: string, rows: Row[], day: string) => {
    if (!toOverride) await logSent(kind, store, rows, day);
  };

  try {
    // READ FIRST — see FRESHNESS. ?nosync=1 skips it, for looking at a template.
    const syncErr = url.searchParams.get("nosync") === "1" ? null : await refresh();
    const data = await fetchState();
    const today = data.today || chicagoDay(new Date());
    const stale = staleness(data);
    const staleStores = STORES.filter((s) => stale[s]?.length);
    // The DM hears about every store; a manager only about their own.
    const dmWarn = [
      ...(syncErr ? [`All stores: ${syncErr}.`] : []),
      ...staleStores.map((s) => `${STORE_NAME[s] || s}: ${stale[s].join("; ")}.`),
    ];
    const storeWarn = (s: string) => stale[s]?.length ? [`${stale[s].join("; ")}.`] : [];
    const rows = allRows(data).filter((r) => !only || r.store === only);

    // Everything ever mailed, so "new" means new to the manager rather than new
    // to the database.
    // ⚠️ PAGED — see sbAll. This read used to be one request; the log passed
    // 1,000 manager_daily rows on Oct 19, PostgREST silently returned only the
    // first 1,000, today's rows were never among them, and so mailedToday was
    // empty and neither 4pm mail sent a thing from Oct 28 to Nov 21.
    const seenRows = await sbAll(`hold_email_log?select=item_type,item_key,kind,state,sent_on&kind=eq.manager_daily`);
    const seen = new Set(seenRows.map((r: any) => `${r.item_type}|${r.item_key}`));
    const mailedToday = new Set(seenRows.filter((r: any) => r.sent_on === today)
      .map((r: any) => `${r.item_type}|${r.item_key}`));

    const byStore: Record<string, Row[]> = {};
    for (const s of STORES) byStore[s] = rows.filter((r) => r.store === s && mailable(r, today));

    const sent: any[] = [];

    // ---------------- manager_daily -------------------------------------
    if (kind === "manager_daily") {
      for (const s of STORES) {
        const list = byStore[s];
        // "Nothing to say" is only true if the list is current. A stale store with
        // an empty list gets the mail anyway, because the warning IS the news.
        if (!list.length && !storeWarn(s).length) { sent.push({ store: s, skipped: "nothing to say" }); continue; }
        const extras = {
          // The ones itemised above (returnActNow) are not counted again here.
          returns: (data.cases || []).filter((c: any) => isPlainReturn(c) && c.store_code === s && c.is_open && !returnActNow(c)).length,
          waiting: rows.filter((r) => r.store === s && r.hush && NEED.includes(r.state)).length,
          claims: (data.claims || []).filter((c: any) => c.store === s && c.aging).length,
          quiet: rows.filter((r) => r.store === s && r.quiet && r.quiet > addDaysIso(today, 1)).length,
        };
        const html = withWarning(managerDaily(s, list, seen, extras, today), storeWarn(s));
        previews.push(html);
        const nDue = list.filter(dueToday).length;
        const subject = `Claims & Disputes — ${STORE_NAME[s] || s}: ${nDue} due today, ${list.length - nDue} open`;
        const to = await listFor(`claims_disputes_${s}`);
        if (!to.length) { sent.push({ store: s, skipped: "no recipients" }); continue; }
        if (dry) { sent.push({ store: s, to, subject, items: list.length, bytes: html.length }); continue; }
        const r = await relay(to.join(","), subject, html);
        if (r.ok) await logIt("manager_daily", s, list, today);
        sent.push({ store: s, to, subject, items: list.length, ...r });
      }
    }

    // ---------------- manager_nudge / dm_due_today ----------------------
    // ONE TRIGGER, TWO AUDIENCES. Both fire on "its deadline is today, it was on
    // this morning's mail, and the site still shows no answer" — the store gets
    // told so they can fix it, the DM so they can ring the store. Deriving them
    // from one set is the point: the DM must never be told about something the
    // store was not told about first.
    if (kind === "manager_nudge" || kind === "dm_due_today") {
      const dueNow: Record<string, Row[]> = {};
      for (const s of STORES) {
        dueNow[s] = byStore[s].filter((r) => dueToday(r) && mailedToday.has(`${r.type}|${r.key}`));
      }
      if (kind === "manager_nudge") {
        for (const s of STORES) {
          if (!dueNow[s].length) { sent.push({ store: s, skipped: "nothing closing today" }); continue; }
          const html = withWarning(managerNudge(s, dueNow[s], today), storeWarn(s));
          previews.push(html);
          const subject = `Due today — ${dueNow[s].length} unanswered at ${STORE_NAME[s] || s}`;
          const to = await listFor(`claims_disputes_${s}`);
          if (!to.length) { sent.push({ store: s, skipped: "no recipients" }); continue; }
          if (dry) { sent.push({ store: s, to, subject, items: dueNow[s].length }); continue; }
          const r = await relay(to.join(","), subject, html);
          if (r.ok) await logIt("manager_nudge", s, dueNow[s], today);
          // The feed card is built from exactly these log rows (claims-disputes,
          // DUE_ALERT_DONE), so tell open pages now rather than at their next poll.
          if (r.ok && !toOverride) await pingFeed(s);
          sent.push({ store: s, to, subject, items: dueNow[s].length, ...r });
        }
      } else {
        const stores = STORES.filter((s) => dueNow[s].length);
        if (!stores.length && dmWarn.length) {
          // Nothing due that we can SEE — which is only reassuring if the list is
          // current. When it is not, the DM is told that instead of nothing.
          const html = withWarning(shell("Claims &amp; Disputes may be out of date",
            "Nothing shows as due today, but at least one store could not be read recently, so that may not be the whole picture.",
            "", "SPEEKSNET · Claims &amp; Disputes"), dmWarn);
          previews.push(html);
          const subject = `Claims & Disputes could not be read — ${staleStores.join(", ") || "all stores"}`;
          const to = await listFor("claims_disputes_dm");
          if (!to.length) sent.push({ skipped: "no recipients" });
          else if (dry) sent.push({ to, subject, stale: staleStores });
          else sent.push({ to, subject, stale: staleStores, ...(await relay(to.join(","), subject, html)) });
        } else if (!stores.length) {
          sent.push({ skipped: "no store has anything due today outstanding" });
        } else {
          const html = withWarning(dmDueToday(dueNow, today), dmWarn);
          previews.push(html);
          const n = stores.reduce((a, s) => a + dueNow[s].length, 0);
          const subject = `Due today, still unanswered — ${stores.join(", ")}`;
          const to = await listFor("claims_disputes_dm");
          if (!to.length) sent.push({ skipped: "no recipients" });
          else if (dry) sent.push({ to, subject, stores, items: n });
          else {
            const r = await relay(to.join(","), subject, html);
            if (r.ok) for (const s of stores) await logIt("dm_due_today", s, dueNow[s], today);
            sent.push({ to, subject, stores, items: n, ...r });
          }
        }
      }
    }

    // ---------------- dm_digest -----------------------------------------
    if (kind === "dm_digest") {
      const counts: Record<string, any> = {};
      for (const s of STORES) {
        const list = byStore[s];
        counts[s] = {
          ...bucketCounts(list),
          claims: (data.claims || []).filter((c: any) => c.store === s && c.aging).length,
          dueToday: list.filter(dueToday).length,
        };
      }
      // SHOWN ONCE, AND ONLY ONCE. There is nothing for the DM to clear on a
      // missed window (Ethan, 2026-09-23: "I don't want that to keep showing up
      // for me since I have no way to clear that"), so the log is what stops it
      // repeating every morning for the rest of the item's life.
      const toldRows = await sbAll(`hold_email_log?select=item_type,item_key&kind=eq.dm_digest`);
      const told = new Set(toldRows.map((r: any) => `${r.item_type}|${r.item_key}`));
      const newMissed = rows.filter((r) => r.missed && !told.has(`${r.type}|${r.key}`));
      // Resolutions the sites don't back up, waiting on the DM (0164). They
      // repeat every morning, because each one is still the DM's to answer.
      const toConfirm = (data.dmQueue || []) as any[];
      // Unrecovered delivered refunds in eBay's last week (claims-disputes
      // payback_closing) — on the managers' lists, so they are in `rows`.
      const closing = rows.filter((r) => r.paybackClosing);
      // Written off — settled, so not in `rows` (managers' items); read from the
      // cases themselves and shown once, logged with the missed windows below.
      const writtenOff = ((data.cases || []) as any[])
        .filter((c) => c.state_note === "written_off" && !told.has(`ebay_case|${c.case_key}`))
        .map(caseRow);

      // Yesterday's 4:05 DM list, still open this morning (see STILL NOT DONE in
      // dmDigest). `mailable` is the same "still needs a person" test the 4pm used,
      // so an item answered, settled, checked in or replied to since drops off.
      const yesterday = addDaysIso(today, -1);
      const flaggedRows = await sbAll(`hold_email_log?select=item_type,item_key&kind=eq.dm_due_today&sent_on=eq.${yesterday}`);
      const flagged = new Set(flaggedRows.map((r: any) => `${r.item_type}|${r.item_key}`));
      const missedKeys = new Set(newMissed.map((r) => `${r.type}|${r.key}`));
      const stillOpen = rows.filter((r) => flagged.has(`${r.type}|${r.key}`) && mailable(r, today)
        && !missedKeys.has(`${r.type}|${r.key}`));

      const backupWarn = await backupWarning();
      const anything = STORES.some((s) => byStore[s].length) || stillOpen.length || newMissed.length || toConfirm.length || closing.length || writtenOff.length || dmWarn.length || backupWarn.length;
      if (!anything) sent.push({ skipped: "nothing outstanding anywhere" });
      else {
        const html = withBackupWarning(withWarning(dmDigest(byStore, counts, newMissed, toConfirm, today, closing, writtenOff, stillOpen), dmWarn), backupWarn);
        previews.push(html);
        const subject = `Claims & Disputes — what is still with the managers`;
        const to = await listFor("claims_disputes_dm");
        if (!to.length) sent.push({ skipped: "no recipients" });
        else if (dry) sent.push({ to, subject, stillOpen: stillOpen.length, newMissed: newMissed.length, toConfirm: toConfirm.length, writtenOff: writtenOff.length, backupWarn });
        else {
          const r = await relay(to.join(","), subject, html);
          // Only the missed windows are logged for this mail: they are the ones
          // whose whole behaviour depends on having been said once. Logging the
          // table's contents would make every count "already seen" tomorrow.
          if (r.ok) for (const m of [...newMissed, ...writtenOff]) await logIt("dm_digest", m.store, [m], today);
          sent.push({ to, subject, newMissed: newMissed.length, toConfirm: toConfirm.length, backupWarn, ...r });
        }
      }
    }

    if (preview) {
      return new Response(previews[0] || "<p>Nothing to show — this run had nothing to say.</p>",
        { headers: { ...cors, "Content-Type": "text/html; charset=utf-8" } });
    }
    return json({ success: true, kind, today, dry, sent, syncErr, stale });
  } catch (e) {
    return json({ success: false, error: String(e).slice(0, 400) }, 500);
  }
});

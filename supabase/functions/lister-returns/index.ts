// ============================================================================
// lister-returns — Returns By Lister, the Monday email.
//
//   ?secret=<ops>                 every store, the 30 days ending yesterday,
//                                 mailed to the lists below (what cron calls)
//     &day=YYYY-MM-DD             end the window on this Chicago day instead
//     &dryRun=1                   work it all out, send nothing (JSON)
//     &html=1                     with dryRun, render the district email
//     &view=OVL                   with dryRun&html, render that store's copy
//     &to=addr                    TEST SEND: the district email AND all five
//                                 store copies go to this one address only,
//                                 subjects marked [TEST]. No list is read.
//
// WHY THIS EXISTS. Ethan, 2026-12-05: show the managers how often each lister's
// listings come back, and why. CORP gets the district; each store's manager
// gets their own store.
//
// DECIDED WITH ETHAN 2026-12-05 (his picks, all three):
//   - Weekly (Monday), but the RATE is over the last 30 days. A store gets
//     ~6–13 eBay returns a week spread over 4–7 listers, so most people get 0–3
//     a week and a one-week rate swings on a single return. The returns opened
//     in the past 7 days are listed underneath, for coaching.
//   - Rate = lister-related returns ÷ items that lister SOLD on eBay in the same
//     30 days. Not a count, so a high-volume lister isn't punished for selling
//     more.
//   - Buyer's remorse is split out and kept out of the rate. eBay files every
//     return reason under one of two reasonTypes, and that is the split:
//       SNAD    (lister-related) DEFECTIVE_ITEM, NOT_AS_DESCRIBED,
//               ARRIVED_DAMAGED, ORDERED_DIFFERENT_ITEM, MISSING_PARTS
//       REMORSE (buyer)          NO_LONGER_NEED_ITEM, ORDERED_WRONG_ITEM,
//               ORDERED_ACCIDENTALLY, WRONG_SIZE, FOUND_BETTER_PRICE
//
// eBAY ONLY. The reasons come from eBay (ebay_cases, mirrored by
// claims-disputes). A website or counter return has no reason code, so both the
// returns and the sales here are eBay's — the rate compares like with like.
//
// WHO LISTED IT. The lister is a tag on the Shopify PRODUCT (the same tag
// listing-review / picture-quality read; listerFrom is copied from there). The
// path is: eBay return -> its eBay order id -> the Shopify copy of that order
// (Marketplace Connect / SPEEKS Connect put the eBay id on it, three forms — see
// ebayIdOf) -> the line item's product -> its tags.
//   ⚠️ NOT listing_listers: it only starts 2026-11-12, and items returned now
//      were mostly listed before that.
//   ⚠️ NOT ebay_live / ebay_listings / ebay_handover: on 2026-12-05 they
//      matched an eBay item id for 9 of 516 returns since September.
//   ⚠️ The SKU suffix (-E10, -R4R2, -CB1R1) is a BIN, not a person.
// Older stock is often untagged (2026-12-05: MPL ~40% tagged, OVL ~67%, BAL
// ~70%, WSP/LEE ~85%), so "Untagged" is a real row and is shown, not hidden.
//
// THE 60-DAY WALL. Our Shopify tokens lack read_all_orders, so an order over
// ~60 days old can't be read. Orders are pulled from 60 days back: every sale
// in the 30-day window, plus the older orders that returns in the window were
// made on (eBay's return window is 30 days). A return whose order still can't
// be found is counted under "Not Matched" — never dropped.
//
// READ ONLY. shopifyQuery refuses any document containing `mutation`. This
// writes nothing anywhere; it only reads and mails.
// ============================================================================

const SUPABASE_URL = Deno.env.get("SUPABASE_URL") || "";
const SERVICE_KEY = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") || "";
const API_VERSION = Deno.env.get("SHOPIFY_API_VERSION") || "2026-07";
const OPS_SECRET = "sp33ks-sync-k3y-2026-x9mq";
const GMAIL_RELAY = Deno.env.get("GMAIL_RELAY_URL") ||
  "https://script.google.com/macros/s/AKfycby4Y2l3DJ6fQCrpFuwTTXKeaD3QV5DbLhf7jmberZCUFx86VaaE6vb9Bs_CweNh3K9VtQ/exec";

const WINDOW_DAYS = 30;   // the rate
const WEEK_DAYS = 7;      // the "opened this week" list
const ORDER_REACH = 60;   // how far back Shopify orders are read (token limit)
const MIN_SOLD = 10;      // fewer eBay sales than this: the rate is shown grey, never red

const STORES = ["OVL", "LEE", "WSP", "MPL", "BAL"];
const STORE_NAME: Record<string, string> = {
  OVL: "Overland Park", LEE: "Lee's Summit", WSP: "Westport",
  MPL: "Maplewood", BAL: "Ballwin",
};
const SHOP_BY_STORE: Record<string, string> = {
  OVL: "paymore-overland-park.myshopify.com",
  LEE: "paymore-lees-summit.myshopify.com",
  WSP: "paymore-westport.myshopify.com",
  MPL: "paymore-maplewood.myshopify.com",
  BAL: "paymore-ballwin.myshopify.com",
};
const STORE_BY_SHOP: Record<string, string> = Object.fromEntries(
  Object.entries(SHOP_BY_STORE).map(([c, s]) => [s, c]),
);

// eBay's reason codes, in a manager's words.
const REASON_LABEL: Record<string, string> = {
  DEFECTIVE_ITEM: "Doesn't Work", NOT_AS_DESCRIBED: "Not As Described",
  ARRIVED_DAMAGED: "Arrived Damaged", ORDERED_DIFFERENT_ITEM: "Wrong Item Sent",
  MISSING_PARTS: "Missing Parts",
  NO_LONGER_NEED_ITEM: "No Longer Needed", ORDERED_WRONG_ITEM: "Bought The Wrong Item",
  ORDERED_ACCIDENTALLY: "Ordered By Accident", WRONG_SIZE: "Wrong Size",
  FOUND_BETTER_PRICE: "Found A Better Price",
};
const LISTER_REASONS = ["DEFECTIVE_ITEM", "NOT_AS_DESCRIBED", "ARRIVED_DAMAGED", "ORDERED_DIFFERENT_ITEM", "MISSING_PARTS"];
const reasonLabel = (r: string) => REASON_LABEL[r] ||
  r.toLowerCase().split("_").map((w) => w[0]?.toUpperCase() + w.slice(1)).join(" ") || "Other";

const UNTAGGED = "Untagged";
const UNMATCHED = "Not Matched";

const cors = { "Access-Control-Allow-Origin": "*", "Access-Control-Allow-Headers": "*" };
const json = (b: unknown, s = 200) =>
  new Response(JSON.stringify(b, null, 2), { status: s, headers: { ...cors, "Content-Type": "application/json" } });
const html = (h: string) => new Response(h, { headers: { ...cors, "Content-Type": "text/html; charset=utf-8" } });

function authed(url: URL) {
  const g = url.searchParams.get("secret") || "";
  if (g.length !== OPS_SECRET.length) return false;
  let d = 0;
  for (let i = 0; i < OPS_SECRET.length; i++) d |= g.charCodeAt(i) ^ OPS_SECRET.charCodeAt(i);
  return d === 0;
}

const num = (v: unknown) => { const n = Number(v); return Number.isFinite(n) ? n : 0; };
const esc = (s: unknown) => String(s ?? "").replace(/[&<>"]/g,
  (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c] as string));
// eBay titles arrive HTML-escaped once already ("13.3&#34;").
// Buyer comments too ("won&#39;t"), and sometimes twice over ("won&amp;#39;t").
const unent = (s: string) => String(s || "").replace(/&amp;/g, "&")
  .replace(/&#(\d+);/g, (_, n) => String.fromCharCode(Number(n))).replace(/&quot;/g, '"');

const CHI_DAY = new Intl.DateTimeFormat("en-CA", {
  timeZone: "America/Chicago", year: "numeric", month: "2-digit", day: "2-digit",
});
const chicagoDay = (d: string | Date) => CHI_DAY.format(new Date(d));
function addDays(day: string, n: number): string {
  const [y, m, d] = day.split("-").map(Number);
  return new Date(Date.UTC(y, m - 1, d + n)).toISOString().slice(0, 10);
}
const MON = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const shortDay = (day: string) => { const [, m, d] = day.split("-").map(Number); return `${MON[m - 1]} ${d}`; };
const money = (n: number) => "$" + Math.round(n).toLocaleString("en-US");
const pct = (n: number, d: number) => d ? `${(100 * n / d).toFixed(1)}%` : "—";

async function sbGet(path: string) {
  const r = await fetch(`${SUPABASE_URL}/rest/v1/${path}`, {
    headers: { apikey: SERVICE_KEY, Authorization: `Bearer ${SERVICE_KEY}` },
  });
  if (!r.ok) throw new Error(`supabase ${r.status}: ${(await r.text()).slice(0, 200)}`);
  return await r.json();
}
// PostgREST stops at 1,000 rows whatever limit= says — page it.
async function sbAll(path: string) {
  const out: any[] = [];
  for (let off = 0; ; off += 1000) {
    const page = await sbGet(`${path}&limit=1000&offset=${off}`);
    out.push(...page);
    if (page.length < 1000) return out;
  }
}

// ===========================================================================
// THE ONLY DOOR TO SHOPIFY — reads only (same guard as unrestocked-returns).
// ===========================================================================
async function shopifyQuery(shop: string, token: string, query: string, variables: any) {
  if (/\bmutation\b/i.test(query)) throw new Error("refused: this function issues Shopify reads only");
  for (let attempt = 0; attempt < 4; attempt++) {
    const res = await fetch(`https://${shop}/admin/api/${API_VERSION}/graphql.json`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Shopify-Access-Token": token },
      body: JSON.stringify({ query, variables }),
    });
    const b = await res.json().catch(() => null);
    if (!b) throw new Error(`shopify ${res.status}: no body`);
    const throttled = (b.errors || []).some((e: any) => e?.extensions?.code === "THROTTLED");
    if (throttled) { await new Promise((r) => setTimeout(r, 2000 * (attempt + 1))); continue; }
    if (b.errors?.length) throw new Error(`shopify: ${JSON.stringify(b.errors).slice(0, 200)}`);
    return b.data;
  }
  throw new Error("shopify: throttled four times");
}

// POS orders are excluded in the search itself: they are never eBay, and at
// the counter stores they are most of the volume.
const ORDERS_Q = `query($q: String!, $after: String) {
  orders(first: 40, query: $q, after: $after, sortKey: CREATED_AT) {
    pageInfo { hasNextPage endCursor }
    nodes {
      id name createdAt cancelledAt sourceName sourceIdentifier tags
      customAttributes { key value }
      lineItems(first: 5) { nodes {
        name sku quantity
        originalUnitPriceSet { shopMoney { amount } }
        product { id tags }
      } }
    }
  }
}`;

// The eBay order id on a Shopify copy, in whichever of the three forms its
// importer used. sourceIdentifier is not an eBay field, so the shape is checked.
const EBAY_ORDER_ID_RE = /^\d{2}-\d{5}-\d{5}$/;
function ebayIdOf(o: any): string {
  const attr = (o?.customAttributes || []).find((a: any) => /ebay\s*order\s*id/i.test(String(a?.key || "")));
  const fromAttr = String(attr?.value ?? "").trim();
  if (EBAY_ORDER_ID_RE.test(fromAttr)) return fromAttr;
  const fromSource = String(o?.sourceIdentifier ?? "").trim();
  if (EBAY_ORDER_ID_RE.test(fromSource)) return fromSource;
  const tag = (o?.tags || []).map(String).find((t: string) => /^ebay-/i.test(t.trim()));
  const fromTag = tag ? tag.trim().slice(5) : "";
  return EBAY_ORDER_ID_RE.test(fromTag) ? fromTag : "";
}

// --- who listed it -----------------------------------------------------------
// ⚠️ COPIED from listing-review (which copied it from picture-quality /
// listing-titles) — the functions share no module. Keep them in step.
const squashName = (v: string) => v.toLowerCase().replace(/[^a-z0-9]+/g, "");
type ListerIx = { byStore: Record<string, Record<string, string>>; all: Record<string, string> };
function listerIndex(users: { name: string; role?: string; store?: string }[]): ListerIx {
  const up = (u: any) => String(u?.store || "").trim().toUpperCase();
  const byStore: Record<string, Record<string, string>> = {};
  for (const st of new Set(users.map(up).filter((s) => s && s !== "CORP"))) {
    byStore[st] = indexOf(users.filter((u) => up(u) === st || up(u) === "CORP"), st);
  }
  return { byStore, all: indexOf(users, null) };
}
function indexOf(users: { name: string; role?: string; store?: string }[], home: string | null) {
  const ix: Record<string, string> = {}, local: Record<string, boolean> = {};
  for (const u of users) {
    const full = String(u?.name || "").trim();
    if (String(u?.role || "").trim().toLowerCase() === "store" || /\bteam$/i.test(full)) continue;
    const parts = full.split(/\s+/).filter(Boolean);
    if (parts.length < 2) continue;
    const first = parts[0], last = parts[parts.length - 1];
    for (const form of [first[0] + last, first + last, first + last[0]]) {
      const k = squashName(form);
      if (k.length < 3) continue;
      const isLocal = home !== null && String(u?.store || "").trim().toUpperCase() === home;
      if (!(k in ix)) { ix[k] = full; local[k] = isLocal; continue; }
      if (ix[k] === full) continue;
      if (isLocal && !local[k]) { ix[k] = full; local[k] = true; }
      else if (isLocal === local[k]) ix[k] = "";
    }
  }
  return ix;
}
const NOT_A_PERSON = /^(ebay|inv|market|pickuponly|pendingoffer|b2b|rcy|new|used|sale|read|no|yes|local|shipped|hold|checkout)$/i;
function rawListerTag(tags: string[]): string | null {
  return tags.map((t) => String(t || "").trim()).find((t) => /^[a-z][a-z'.-]{2,}$/i.test(t) && !NOT_A_PERSON.test(t)) || null;
}
function listerFrom(tags: string[], ix: ListerIx, store: string): { tag: string; name: string } | null {
  for (const table of [ix.byStore[store], ix.all]) {
    if (!table) continue;
    for (const t of tags) {
      const raw = String(t || "").trim();
      const hit = raw && table[squashName(raw)];
      if (hit) return { tag: raw, name: hit };
    }
  }
  return null;
}
// A tag that is clearly a person but not on today's roster (someone who left)
// is still shown, as the tag itself — better than folding them into Untagged.
function listerOf(product: any, ix: ListerIx, store: string): string {
  const tags: string[] = product?.tags || [];
  return listerFrom(tags, ix, store)?.name || rawListerTag(tags) || UNTAGGED;
}

// --- the numbers -------------------------------------------------------------
type Ret = {
  store: string; day: string; lister: string; reason: string; listerFault: boolean;
  title: string; amount: number; comment: string; orderName: string; ebayOrderId: string;
};
type StoreData = { store: string; sold: Map<string, number>; returns: Ret[]; error?: string; ordersRead: number; pages: number };

// The line on the order that was returned. Nearly every eBay order is one item;
// otherwise the title eBay gave, then the price closest to the refund.
function pickLine(lines: any[], c: any): any {
  if (lines.length <= 1) return lines[0] || null;
  const t = unent(c.item_title || "").toLowerCase();
  if (t) {
    const hit = lines.find((l) => String(l.name || "").toLowerCase().slice(0, 25) === t.slice(0, 25));
    if (hit) return hit;
  }
  const amt = num(c.amount);
  return [...lines].sort((a, b) =>
    Math.abs(num(a.originalUnitPriceSet?.shopMoney?.amount) - amt) -
    Math.abs(num(b.originalUnitPriceSet?.shopMoney?.amount) - amt))[0];
}

async function collectStore(store: string, token: string, shop: string, cases: any[], ix: ListerIx,
                            winStart: string, winEnd: string, deadline: number): Promise<StoreData> {
  const sold = new Map<string, number>();
  const byEbayId = new Map<string, any>();
  const reachStart = addDays(winEnd, -ORDER_REACH + 1);
  // Chicago days -> instants. The search takes ISO; a Chicago midnight is
  // 05:00 or 06:00Z, so pad a day each side and file by chicagoDay() below.
  const q = `created_at:>=${addDays(reachStart, -1)} created_at:<=${addDays(winEnd, 1)} -source_name:pos`;
  let after: string | null = null, ordersRead = 0, pages = 0;
  try {
    do {
      if (Date.now() > deadline) throw new Error("ran out of time reading orders");
      const d: any = await shopifyQuery(shop, token, ORDERS_Q, { q, after });
      pages++;
      for (const o of d.orders.nodes) {
        ordersRead++;
        const eid = ebayIdOf(o);
        if (!eid) continue;
        byEbayId.set(eid, o);
        const day = chicagoDay(o.createdAt);
        if (o.cancelledAt || day < winStart || day > winEnd) continue;
        for (const l of o.lineItems.nodes) {
          const who = listerOf(l.product, ix, store);
          sold.set(who, (sold.get(who) || 0) + Math.max(1, num(l.quantity)));
        }
      }
      after = d.orders.pageInfo.hasNextPage ? d.orders.pageInfo.endCursor : null;
    } while (after);
  } catch (e: any) {
    return { store, sold, returns: [], ordersRead, pages, error: String(e?.message ?? e).slice(0, 160) };
  }

  const returns: Ret[] = [];
  for (const c of cases) {
    const ci = c.raw?.creationInfo || {};
    const reason = String(ci.reason || String(c.reason || "").split(" · ")[1] || "OTHER");
    const type = String(ci.reasonType || String(c.reason || "").split(" · ")[0] || "");
    const o = byEbayId.get(String(c.order_id || ""));
    const line = o ? pickLine(o.lineItems.nodes, c) : null;
    returns.push({
      store, day: chicagoDay(c.opened_at),
      lister: line ? listerOf(line.product, ix, store) : UNMATCHED,
      reason, listerFault: type ? type === "SNAD" : LISTER_REASONS.includes(reason),
      title: unent(c.item_title || line?.name || ""),
      amount: num(c.amount), comment: unent(String(ci.comments?.content || "")).trim(),
      orderName: o?.name || "", ebayOrderId: String(c.order_id || ""),
    });
  }
  return { store, sold, returns, ordersRead, pages };
}

type ListerRow = { store: string; lister: string; sold: number; fault: number; remorse: number; reasons: Map<string, number> };
function listerRows(data: StoreData[]): ListerRow[] {
  const m = new Map<string, ListerRow>();
  const get = (store: string, lister: string) => {
    const k = `${store}|${lister}`;
    if (!m.has(k)) m.set(k, { store, lister, sold: 0, fault: 0, remorse: 0, reasons: new Map() });
    return m.get(k)!;
  };
  for (const d of data) {
    for (const [who, n] of d.sold) get(d.store, who).sold += n;
    for (const r of d.returns) {
      const row = get(d.store, r.lister);
      if (r.listerFault) { row.fault++; row.reasons.set(r.reason, (row.reasons.get(r.reason) || 0) + 1); }
      else row.remorse++;
    }
  }
  // Worst first: the most lister-related returns, then the higher rate. The
  // two catch-alls always go last — they are nobody to coach.
  const tail = (l: string) => (l === UNTAGGED || l === UNMATCHED ? 1 : 0);
  return [...m.values()].filter((r) => r.sold || r.fault || r.remorse).sort((a, b) =>
    tail(a.lister) - tail(b.lister) || b.fault - a.fault ||
    (b.sold ? b.fault / b.sold : 0) - (a.sold ? a.fault / a.sold : 0) || b.sold - a.sold ||
    a.lister.localeCompare(b.lister));
}

// --- the email ---------------------------------------------------------------
// Same card, colours and type as Returned But Not Back In Stock
// (unrestocked-returns), so it reads as one of ours. Title Case labels.
const C = {
  ink: "#12241c", faint: "#6d8579", line: "#dde7e1",
  bad: "#b3261e", warn: "#8a5a00", chip: "#eef5f1", good: "#1c6b47",
};

function build(data: StoreData[], winStart: string, winEnd: string, weekStart: string, store = "") {
  // The district copy lists only listers with a lister return (~58 people
  // otherwise); a store copy lists everyone, so a manager sees who is clean.
  const every = listerRows(data);
  const rows = store ? every : every.filter((r) => r.fault > 0);
  const clean = every.length - rows.length;
  const all = data.flatMap((d) => d.returns);
  const soldTotal = data.reduce((a, d) => a + [...d.sold.values()].reduce((x, y) => x + y, 0), 0);
  const fault = all.filter((r) => r.listerFault), remorse = all.filter((r) => !r.listerFault);
  const rate = soldTotal ? fault.length / soldTotal : 0;
  const district = !store;

  const section = (label: string, note = "") => `
    <tr><td style="padding:10px 14px;border-top:1px solid ${C.line};background:#f7faf8;
      font-size:12px;font-weight:800;color:${C.faint};">${esc(label)}${note ? `<span style="font-weight:400;"> — ${esc(note)}</span>` : ""}</td></tr>`;
  const stat = (value: string, label: string, color: string) =>
    `<td width="25%" align="center" style="font-size:12px;color:${C.faint};text-align:center;">
       <b style="color:${color};font-size:20px;">${value}</b><br>${esc(label)}</td>`;
  const th = (t: string, align = "right") =>
    `<td style="padding:6px 4px;font-size:11px;font-weight:700;color:${C.faint};text-align:${align};">${esc(t)}</td>`;
  const td = (v: string, align = "right", extra = "") =>
    `<td style="padding:6px 4px;font-size:13px;color:${C.ink};text-align:${align};border-top:1px solid ${C.line};${extra}">${v}</td>`;
  // Red when a lister runs at 1.5x the comparison rate with at least two
  // lister-related returns — one return is never a pattern. Under MIN_SOLD
  // sales the rate is greyed: 1 of 2 is "50%" and means nothing (first test
  // run, 2026-12-05, had a 50% and three 25%s off 2–4 sales).
  const rateCell = (f: number, s: number) => {
    const r = s ? f / s : 0;
    if (s < MIN_SOLD) return td(pct(f, s), "right", `color:${C.faint};`);
    const hot = f >= 2 && rate > 0 && r >= rate * 1.5;
    return td(pct(f, s), "right", hot ? `color:${C.bad};font-weight:700;` : "");
  };
  const topReason = (m: Map<string, number>) => {
    const [r] = [...m.entries()].sort((a, b) => b[1] - a[1]);
    return r ? `${esc(reasonLabel(r[0]))}${r[1] > 1 ? ` (${r[1]})` : ""}` : `<span style="color:${C.faint};">—</span>`;
  };

  // By store (district only)
  const storeTable = !district ? "" : `
    <tr><td style="padding:8px 10px;">
      <table width="100%" cellpadding="0" cellspacing="0">
        <tr>${th("Store", "left")}${th("eBay Sold")}${th("Lister Returns")}${th("Rate")}${th("Remorse")}</tr>
        ${data.map((d) => {
          const s = [...d.sold.values()].reduce((x, y) => x + y, 0);
          const f = d.returns.filter((r) => r.listerFault).length;
          return `<tr>${td(esc(STORE_NAME[d.store] || d.store), "left")}${td(d.error ? "—" : String(s))}${td(String(f))}${d.error ? td("—") : rateCell(f, s)}${td(String(d.returns.length - f))}</tr>`;
        }).join("")}
      </table></td></tr>`;

  const listerTable = `
    <tr><td style="padding:8px 10px;">
      <table width="100%" cellpadding="0" cellspacing="0">
        <tr>${th("Lister", "left")}${th("Sold")}${th("Returns")}${th("Rate")}${th("Top Reason", "left")}${th("Remorse")}</tr>
        ${rows.map((r) => `<tr>
          ${td(`${esc(r.lister)}${district ? `<br><span style="font-size:11px;color:${C.faint};">${esc(r.store)}</span>` : ""}`, "left",
              r.lister === UNTAGGED || r.lister === UNMATCHED ? `color:${C.faint};` : "font-weight:600;")}
          ${td(String(r.sold))}${td(String(r.fault))}${rateCell(r.fault, r.sold)}
          ${td(topReason(r.reasons), "left", "font-size:12px;")}${td(String(r.remorse), "right", `color:${C.faint};`)}
        </tr>`).join("")}
      </table>
      ${clean ? `<div style="font-size:12px;color:${C.faint};padding:8px 4px 0;">${clean} more lister${clean === 1 ? "" : "s"} sold on eBay with no lister returns — see each store's email.</div>` : ""}
      </td></tr>`;

  const reasonCounts = (list: Ret[]) => {
    const m = new Map<string, number>();
    for (const r of list) m.set(r.reason, (m.get(r.reason) || 0) + 1);
    return [...m.entries()].sort((a, b) => b[1] - a[1]);
  };
  const reasonBlock = (label: string, list: Ret[], color: string) => !list.length ? "" : `
    <div style="font-size:12px;font-weight:700;color:${C.faint};margin:2px 0 4px;">${esc(label)}</div>
    <div style="font-size:13px;color:${color};line-height:1.7;margin-bottom:8px;">
      ${reasonCounts(list).map(([r, n]) => `${esc(reasonLabel(r))} <b>${n}</b>`).join(" &nbsp;·&nbsp; ")}
    </div>`;

  const week = fault.filter((r) => r.day >= weekStart).sort((a, b) =>
    a.store.localeCompare(b.store) || a.lister.localeCompare(b.lister) || a.day.localeCompare(b.day));
  const weekRemorse = remorse.filter((r) => r.day >= weekStart).length;
  const weekRow = (r: Ret) => `
    <tr><td style="padding:12px 14px;border-top:1px solid ${C.line};">
      <div style="font-size:12px;color:${C.faint};">
        ${district ? `${esc(STORE_NAME[r.store] || r.store)} · ` : ""}${esc(shortDay(r.day))}${r.orderName ? ` · ${esc(r.orderName)}` : ""}
      </div>
      <div style="font-size:14px;font-weight:700;color:${C.ink};margin:3px 0 4px;">
        ${esc(r.lister)} — ${esc(reasonLabel(r.reason))}, ${money(r.amount)}
      </div>
      <div style="font-size:13px;color:${C.ink};line-height:1.6;">
        ${esc(r.title || "(no title)")}
        ${r.comment ? `<br><span style="color:${C.faint};">Buyer: “${esc(r.comment.length > 220 ? r.comment.slice(0, 217) + "…" : r.comment)}”</span>` : ""}
      </div>
    </td></tr>`;

  const errs = data.filter((d) => d.error);
  const heading = `Returns By Lister — ${district ? "District" : esc(STORE_NAME[store] || store)}`;
  return `<!doctype html><html><head><meta name="viewport" content="width=device-width,initial-scale=1"></head>
<body style="margin:0;padding:10px;background:#f4f7f5;font-family:-apple-system,Segoe UI,Roboto,Helvetica,Arial,sans-serif;">
<table width="100%" cellpadding="0" cellspacing="0"><tr><td align="center">
<table width="100%" cellpadding="0" cellspacing="0" style="width:100%;max-width:600px;background:#fff;border:1px solid ${C.line};border-radius:12px;overflow:hidden;">
  <tr><td style="padding:16px 14px;background:${C.chip};">
    <div style="font-size:17px;font-weight:800;color:${C.ink};">${heading}</div>
    <div style="font-size:12.5px;color:${C.faint};margin-top:5px;line-height:1.6;">
      eBay returns by who listed the item, last 30 days.<br>${esc(shortDay(winStart))} – ${esc(shortDay(winEnd))}
    </div>
  </td></tr>
  <tr><td style="padding:14px;border-top:1px solid ${C.line};">
    <table width="100%" cellpadding="0" cellspacing="0"><tr>
      ${stat(String(soldTotal), "eBay Sold", C.ink)}
      ${stat(String(fault.length), "Lister Returns", fault.length ? C.bad : C.ink)}
      ${stat(soldTotal ? `${(100 * rate).toFixed(1)}%` : "—", "Return Rate", C.ink)}
      ${stat(String(remorse.length), "Remorse", C.faint)}
    </tr></table>
  </td></tr>
  ${district ? section("By Store") + storeTable : ""}
  ${section("By Lister", "rate is lister returns ÷ items they sold")}
  ${rows.length ? listerTable : `<tr><td style="padding:14px;font-size:13px;color:${C.faint};">No eBay sales or returns in this window.</td></tr>`}
  ${all.length ? section("Why They Came Back") + `<tr><td style="padding:10px 14px;">
    ${reasonBlock("Lister Returns", fault, C.ink)}${reasonBlock("Buyer's Remorse — Not Counted In The Rate", remorse, C.faint)}</td></tr>` : ""}
  ${section(`Lister Returns Opened ${shortDay(weekStart)} – ${shortDay(winEnd)}`,
      weekRemorse ? `plus ${weekRemorse} remorse not listed` : "")}
  ${week.length ? week.map(weekRow).join("") : `<tr><td style="padding:14px;font-size:13px;color:${C.faint};">None this week.</td></tr>`}
  <tr><td style="padding:12px 14px;text-align:center;color:${C.faint};font-size:11px;line-height:1.6;border-top:1px solid ${C.line};background:#f7faf8;">
    Sent every Monday. Lister returns are Doesn't Work, Not As Described, Arrived Damaged, Wrong Item Sent and Missing Parts.
    Buyer's remorse is shown but not counted against the lister. A rate in red is at least 1.5× the ${district ? "district" : "store"} rate; a grey rate is under ${MIN_SOLD} sales, too few to judge.
    The lister is the name tag on the Shopify listing — Untagged means the listing had none; Not Matched means the order could not be found.
    ${errs.length ? `<br><b style="color:${C.bad};">Could not read: ${esc(errs.map((d) => d.store).join(", "))}.</b>` : ""}
  </td></tr>
</table></td></tr></table></body></html>`;
}

const subjectFor = (data: StoreData[], winEnd: string, store = "") => {
  const all = data.flatMap((d) => d.returns);
  const f = all.filter((r) => r.listerFault).length;
  const sold = data.reduce((a, d) => a + [...d.sold.values()].reduce((x, y) => x + y, 0), 0);
  return `Returns by lister — ${store ? STORE_NAME[store] || store : "District"} — ${f} lister returns, ${pct(f, sold)} (30 days to ${shortDay(winEnd)})`;
};

// ⚠️ A 404 FROM THE RELAY DOES NOT MEAN THE MAIL WAS NOT SENT — the redirect is
// not followed; a 302 is proof doPost ran. Same as unrestocked-returns.
async function relay(to: string, subject: string, body: string) {
  let status = 0;
  for (let attempt = 0; attempt < 3; attempt++) {
    if (attempt) await new Promise((r) => setTimeout(r, attempt * 4000));
    try {
      const res = await fetch(GMAIL_RELAY, {
        method: "POST", headers: { "Content-Type": "application/json; charset=utf-8" },
        body: JSON.stringify({ secret: OPS_SECRET, to, subject, html: body }),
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

async function listFor(key: string): Promise<string> {
  const rows = await sbGet(`email_recipients?select=email&list_key=eq.${encodeURIComponent(key)}`).catch(() => []);
  return (rows || []).map((r: any) => String(r.email).trim()).filter(Boolean).join(",");
}

Deno.serve(async (req: Request) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: cors });
  const url = new URL(req.url);
  const q = (k: string) => url.searchParams.get(k);
  if (!authed(url)) return json({ error: "unauthorised" }, 401);

  const started = Date.now();
  const today = chicagoDay(new Date());
  const winEnd = /^\d{4}-\d{2}-\d{2}$/.test(q("day") || "") ? q("day")! : addDays(today, -1);
  if (winEnd >= today) return json({ error: "day must be before today (Chicago)" }, 400);
  const winStart = addDays(winEnd, -WINDOW_DAYS + 1);
  const weekStart = addDays(winEnd, -WEEK_DAYS + 1);

  try {
    const [shopRows, users, cases] = await Promise.all([
      sbGet(`shopify_stores?select=shop,store_code,access_token`),
      sbGet(`users?select=name,role,store`),
      // A day's padding each side; filed by Chicago day below.
      sbAll(`ebay_cases?select=store_code,order_id,item_title,amount,reason,opened_at,raw`
        + `&kind=eq.return&opened_at=gte.${addDays(winStart, -1)}&opened_at=lt.${addDays(winEnd, 2)}&order=opened_at`),
    ]);
    const ix = listerIndex(users || []);
    const inWin = (c: any) => { const d = chicagoDay(c.opened_at); return d >= winStart && d <= winEnd; };
    // Edge functions stop at ~150s; leave room to build and send.
    const deadline = started + 110_000;

    const data = await Promise.all(STORES.map(async (s) => {
      const row = (shopRows || []).find((r: any) => (r.store_code || STORE_BY_SHOP[r.shop]) === s);
      const mine = cases.filter((c: any) => c.store_code === s && inWin(c));
      if (!row?.access_token) return { store: s, sold: new Map(), returns: [], ordersRead: 0, pages: 0, error: "no Shopify token" } as StoreData;
      return collectStore(s, row.access_token, row.shop, mine, ix, winStart, winEnd, deadline);
    }));

    const view = (q("view") || "").toUpperCase();
    if (q("dryRun") === "1") {
      if (q("html") === "1") {
        if (view && STORES.includes(view)) return html(build(data.filter((d) => d.store === view), winStart, winEnd, weekStart, view));
        return html(build(data, winStart, winEnd, weekStart));
      }
      return json({
        ok: true, dryRun: true, window: [winStart, winEnd], week: [weekStart, winEnd], ms: Date.now() - started,
        stores: data.map((d) => ({
          store: d.store, error: d.error || null, ordersRead: d.ordersRead, pages: d.pages,
          ebaySold: [...d.sold.values()].reduce((a, b) => a + b, 0),
          returns: d.returns.length, listerReturns: d.returns.filter((r) => r.listerFault).length,
          untagged: d.returns.filter((r) => r.lister === UNTAGGED).length,
          notMatched: d.returns.filter((r) => r.lister === UNMATCHED).length,
        })),
        listers: listerRows(data).map((r) => ({ store: r.store, lister: r.lister, sold: r.sold, listerReturns: r.fault, remorse: r.remorse, rate: pct(r.fault, r.sold) })),
      });
    }

    // A store that couldn't be read still mails, named in the footer ("Could
    // not read: …") and dashed in the By Store table — a silent Monday is worse.
    const test = q("to");
    const sends: { to: string; subject: string; body: string; label: string }[] = [];
    const tag = test ? "[TEST] " : "";
    const districtTo = test || await listFor("lister_returns_CORP");
    if (districtTo) sends.push({ to: districtTo, label: "CORP", subject: tag + subjectFor(data, winEnd), body: build(data, winStart, winEnd, weekStart) });
    for (const s of STORES) {
      const to = test || await listFor(`lister_returns_${s}`);
      if (!to) continue;
      const mine = data.filter((d) => d.store === s);
      sends.push({ to, label: s, subject: tag + subjectFor(mine, winEnd, s), body: build(mine, winStart, winEnd, weekStart, s) });
    }
    const sent = [];
    for (const m of sends) sent.push({ list: m.label, to: m.to, subject: m.subject, ...(await relay(m.to, m.subject, m.body)) });
    return json({
      ok: true, test: !!test, window: [winStart, winEnd], ms: Date.now() - started, sent,
      problems: data.filter((d) => d.error).map((d) => `${d.store}: ${d.error}`),
    });
  } catch (err: any) {
    return json({ ok: false, error: String(err?.message ?? err), stack: String(err?.stack ?? "").slice(0, 400) }, 500);
  }
});

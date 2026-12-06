// ============================================================================
// ship-check — Did Every Store Ship What It Sold? The daily email, only when needed.
//
//   ?secret=<ops>                 yesterday's ship day, every store; mails the
//                                 list ONLY if something was missed (what cron calls)
//     &day=YYYY-MM-DD             check this ship day instead (Chicago date)
//     &dryRun=1                   work it out, send nothing (JSON)
//     &html=1                     with dryRun, render the email
//     &force=1                    send even when nothing was missed
//     &to=addr                    TEST SEND to this address only, subject [TEST],
//                                 always sent. No list is read.
//
// WHY THIS EXISTS. Ethan, 2026-12-05: Paul and Ethan want to catch a store that
// did not ship something.
//
// THE RULE (Ethan's words, 2026-12-05): everything sold the day before, through
// 3:00am of the new day, ships on the new day. Everything sold Friday through
// 3:00am Saturday ships Saturday. Sunday is the one exception — closed — so
// Saturday's and Sunday's sales ship Monday.
//   Built as a chain of 3:00am Chicago cutoffs: ship day D owns every order placed
//   from the cutoff before it up to 3:00am on D. The cutoff before a Monday is
//   Saturday 3:00am (Sunday has no ship day), otherwise yesterday 3:00am. So the
//   windows tile the clock with no gap and no overlap: Sat 3am→Mon 3am is Monday's.
//   Sunday is never a ship day, so there is no report for it.
//
// DECIDED WITH ETHAN 2026-12-05 (his picks):
//   - "Shipped" = a label/fulfillment with tracking exists in Shopify (the same
//     fulfillment data Not Scanned reads). A carrier scan is a different question
//     and already has its own tab.
//   - Mailed the morning after the ship day (8:20am Central), so the whole day is
//     over. Saturday's ship day is mailed Sunday morning; no mail Monday morning
//     (nothing was due Sunday).
//   - Left out because they never ship: pickup / POS orders (no shipping address),
//     cancelled or fully refunded orders, lines Shopify says need no shipping.
//
// WHAT IS LATE. Ship day ends at midnight Chicago.
//   Not Shipped   something on the order is still unfulfilled when the report runs.
//                 Also every order from EARLIER days still unshipped — it stays on
//                 the email every morning until shipped (see OLDER_REACH).
//   Shipped Late  fully fulfilled, but the last label was made after the ship day
//                 ended (it got out, just not on time — still worth a name)
//   An order not paid yet (pending / voided / expired) can't ship and is skipped.
//
// ⚠️ Shopify's fulfillmentOrders needs a scope our tokens lack (ACCESS_DENIED,
// checked 2026-12-05), so "does it ship" is read from the shipping address and
// each line's requiresShipping instead.
//
// READ ONLY. Nothing here writes to Shopify.
// ============================================================================

const SUPABASE_URL = Deno.env.get("SUPABASE_URL") || "";
const SERVICE_KEY = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") || "";
const API_VERSION = Deno.env.get("SHOPIFY_API_VERSION") || "2026-07";
const OPS_SECRET = "sp33ks-sync-k3y-2026-x9mq";
const GMAIL_RELAY = Deno.env.get("GMAIL_RELAY_URL") ||
  "https://script.google.com/macros/s/AKfycby4Y2l3DJ6fQCrpFuwTTXKeaD3QV5DbLhf7jmberZCUFx86VaaE6vb9Bs_CweNh3K9VtQ/exec";

const CUTOFF_HOUR = 3;  // Chicago
const STORES = ["OVL", "LEE", "WSP", "MPL", "BAL"];
const STORE_NAME: Record<string, string> = {
  OVL: "Overland Park", LEE: "Lee's Summit", WSP: "Westport", MPL: "Maplewood", BAL: "Ballwin",
};
const SHOP_BY_STORE: Record<string, string> = {
  OVL: "paymore-overland-park.myshopify.com", LEE: "paymore-lees-summit.myshopify.com",
  WSP: "paymore-westport.myshopify.com", MPL: "paymore-maplewood.myshopify.com",
  BAL: "paymore-ballwin.myshopify.com",
};
const STORE_BY_SHOP: Record<string, string> = Object.fromEntries(
  Object.entries(SHOP_BY_STORE).map(([c, s]) => [s, c]));
const UNPAID = new Set(["PENDING", "VOIDED", "EXPIRED", "REFUNDED"]);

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

// --- Chicago time ------------------------------------------------------------
const CHI_DAY = new Intl.DateTimeFormat("en-CA", { timeZone: "America/Chicago", year: "numeric", month: "2-digit", day: "2-digit" });
const chicagoDay = (d: string | Date) => CHI_DAY.format(new Date(d));
const CHI_PARTS = new Intl.DateTimeFormat("en-US", {
  timeZone: "America/Chicago", hourCycle: "h23", year: "numeric", month: "numeric", day: "numeric",
  hour: "numeric", minute: "numeric", second: "numeric",
});
function addDays(day: string, n: number): string {
  const [y, m, d] = day.split("-").map(Number);
  return new Date(Date.UTC(y, m - 1, d + n)).toISOString().slice(0, 10);
}
const dow = (day: string) => new Date(day + "T12:00:00Z").getUTCDay(); // 0 = Sunday, a calendar fact
// The UTC instant at which Chicago's wall clock reads `day` `hour`:00 (DST-proof).
function chicagoAt(day: string, hour: number): Date {
  const [y, m, d] = day.split("-").map(Number);
  let t = Date.UTC(y, m - 1, d, hour);
  for (let i = 0; i < 2; i++) {
    const p = Object.fromEntries(CHI_PARTS.formatToParts(new Date(t)).map((x) => [x.type, Number(x.value)]));
    const shown = Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second);
    t -= shown - Date.UTC(y, m - 1, d, hour);
  }
  return new Date(t);
}
const DOW = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
const MON = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const shortDay = (day: string) => { const [, m, d] = day.split("-").map(Number); return `${DOW[dow(day)]} ${MON[m - 1]} ${d}`; };
const CLOCK = new Intl.DateTimeFormat("en-US", { timeZone: "America/Chicago", weekday: "short", hour: "numeric", minute: "2-digit" });
const clock = (iso: string) => CLOCK.format(new Date(iso));

// The cutoff that opens ship day D's window: the one before it (Monday skips Sunday).
const daysBetween = (a: string, b: string) => Math.round((Date.parse(b + "T12:00:00Z") - Date.parse(a + "T12:00:00Z")) / 86_400_000);
const prevShipDay = (day: string) => addDays(day, dow(day) === 1 ? -2 : -1);

async function sbGet(path: string) {
  const r = await fetch(`${SUPABASE_URL}/rest/v1/${path}`, { headers: { apikey: SERVICE_KEY, Authorization: `Bearer ${SERVICE_KEY}` } });
  if (!r.ok) throw new Error(`supabase ${r.status}: ${(await r.text()).slice(0, 200)}`);
  return await r.json();
}

// --- Shopify (reads only) ----------------------------------------------------
async function shopifyQuery(shop: string, token: string, query: string, variables: any) {
  if (/\bmutation\b/i.test(query)) throw new Error("refused: this function issues Shopify reads only");
  for (let attempt = 0; attempt < 4; attempt++) {
    const res = await fetch(`https://${shop}/admin/api/${API_VERSION}/graphql.json`, {
      method: "POST", headers: { "Content-Type": "application/json", "X-Shopify-Access-Token": token },
      body: JSON.stringify({ query, variables }),
    });
    const b = await res.json().catch(() => null);
    if (!b) throw new Error(`shopify ${res.status}: no body`);
    if ((b.errors || []).some((e: any) => e?.extensions?.code === "THROTTLED")) { await new Promise((r) => setTimeout(r, 2000 * (attempt + 1))); continue; }
    if (b.errors?.length) throw new Error(`shopify: ${JSON.stringify(b.errors).slice(0, 200)}`);
    return b.data;
  }
  throw new Error("shopify: throttled four times");
}
const ORDERS_Q = `query($q: String!, $after: String) {
  orders(first: 50, query: $q, after: $after, sortKey: CREATED_AT) {
    pageInfo { hasNextPage endCursor }
    nodes {
      legacyResourceId name createdAt cancelledAt displayFinancialStatus sourceName tags note
      shippingAddress { name city provinceCode }
      shippingLine { title }
      lineItems(first: 25) { nodes { name requiresShipping unfulfilledQuantity currentQuantity } }
      fulfillments(first: 10) { createdAt status trackingInfo(first: 1) { company } }
    }
  }
}`;

type Miss = {
  store: string; order: string; id: string; soldAt: string; title: string; more: number;
  kind: "not" | "late"; items: number; checkout: boolean; shippedAt?: string; method: string; city: string; partial: boolean;
};
type StoreData = { store: string; due: number; onTime: number; misses: Miss[]; older: Miss[]; error?: string };

// ORDERS FROM EARLIER DAYS STILL NOT SHIPPED (Ethan, 2026-12-05: "I would like to
// always know when something has not been shipped yet ... I would want the email
// report until that is shipped even if the next day is totally clean"). Every run
// also reads each store's unfulfilled orders placed before this ship day's window.
// Their own ship day is already over, so each is overdue by definition, and it
// stays on the email every day until a label exists. Nothing is stored: Shopify is
// asked again each morning, so a shipped order drops off by itself. Read back to
// OLDER_REACH days (the token can't read past ~60 anyway).
const OLDER_REACH = 55;

async function checkStore(store: string, shop: string, token: string, from: Date, to: Date, dayEnd: Date): Promise<StoreData> {
  const out: StoreData = { store, due: 0, onTime: 0, misses: [], older: [] };
  // One order, judged. null = it never ships (cancelled, unpaid, pickup/POS, nothing to ship).
  const judge = (o: any) => {
    if (o.cancelledAt || UNPAID.has(String(o.displayFinancialStatus || ""))) return null;
    if (!o.shippingAddress) return null;                       // pickup / POS counter sale
    const lines = (o.lineItems?.nodes || []).filter((l: any) => l.requiresShipping && num(l.currentQuantity) > 0);
    if (!lines.length) return null;
    const unfulfilled = lines.filter((l: any) => num(l.unfulfilledQuantity) > 0);
    const live = (o.fulfillments || []).filter((f: any) => String(f.status || "") === "SUCCESS");
    const last = live.map((f: any) => f.createdAt).sort().pop();
    // A Checkout invoice: the store's batch of devices sent on to PayMore (Ethan,
    // 2026-12-05 — it was showing as its first line, "Sony PS2 Controller(s)" +14).
    // POS writes it as an order tagged POS_INVOICE, shipped to "PayMore ...".
    const checkout = (o.tags || []).includes("POS_INVOICE") || /^paymore/i.test(String(o.shippingAddress.name || ""));
    const base = {
      store, order: o.name, id: String(o.legacyResourceId), soldAt: o.createdAt,
      title: checkout ? "Checkout Invoice To PayMore" : lines[0].name, more: checkout ? 0 : lines.length - 1, items: lines.length, checkout, method: o.shippingLine?.title || "—",
      city: [o.shippingAddress.city, o.shippingAddress.provinceCode].filter(Boolean).join(", "),
    };
    return { base, unfulfilled, live, last };
  };
  const pages = async (q: string, each: (o: any) => void) => {
    let after: string | null = null;
    for (let page = 0; page < 20; page++) {
      const d = await shopifyQuery(shop, token, ORDERS_Q, { q, after });
      for (const o of d?.orders?.nodes || []) each(o);
      if (!d?.orders?.pageInfo?.hasNextPage) break;
      after = d.orders.pageInfo.endCursor;
    }
  };
  // Whole-second ISO: Shopify's search mis-reads fractional seconds. The range is
  // re-checked in each loop anyway — a search filter is never the only guard.
  const sec = (d: Date) => d.toISOString().slice(0, 19) + "Z";
  try {
    await pages(`created_at:>=${sec(from)} AND created_at:<${sec(to)}`, (o) => {
      const made = Date.parse(o.createdAt);
      if (made < from.getTime() || made >= to.getTime()) return;
      const j = judge(o); if (!j) return;
      out.due++;
      if (j.unfulfilled.length) out.misses.push({ ...j.base, kind: "not", partial: j.live.length > 0 });
      else if (j.last && new Date(j.last) >= dayEnd) out.misses.push({ ...j.base, kind: "late", shippedAt: j.last, partial: false });
      else out.onTime++;
    });
    const reach = new Date(from.getTime() - OLDER_REACH * 86_400_000);
    await pages(`created_at:>=${sec(reach)} AND created_at:<${sec(from)} AND (fulfillment_status:unfulfilled OR fulfillment_status:partial) AND -status:cancelled`, (o) => {
      const made = Date.parse(o.createdAt);
      if (made < reach.getTime() || made >= from.getTime()) return;
      const j = judge(o);
      if (j && j.unfulfilled.length) out.older.push({ ...j.base, kind: "not", partial: j.live.length > 0 });
    });
  } catch (e) { out.error = String((e as Error)?.message ?? e).slice(0, 160); }
  out.misses.sort((a, b) => a.soldAt.localeCompare(b.soldAt));
  out.older.sort((a, b) => a.soldAt.localeCompare(b.soldAt));
  return out;
}

// --- the email ---------------------------------------------------------------
const C = { ink: "#12241c", faint: "#6d8579", line: "#dde7e1", bad: "#b3261e", warn: "#8a5a00", chip: "#eef5f1", good: "#1c6b47" };

function build(data: StoreData[], shipDay: string, from: Date, to: Date) {
  const nots = data.reduce((a, d) => a + d.misses.filter((m) => m.kind === "not").length + d.older.length, 0);
  const lates = data.reduce((a, d) => a + d.misses.filter((m) => m.kind === "late").length, 0);
  const due = data.reduce((a, d) => a + d.due, 0);
  const errs = data.filter((d) => d.error);
  const stat = (v: string, label: string, color: string) =>
    `<td width="33%" align="center" style="font-size:12px;color:${C.faint};text-align:center;"><b style="color:${color};font-size:20px;">${v}</b><br>${esc(label)}</td>`;
  const section = (label: string, note = "") => `<tr><td style="padding:10px 14px;border-top:1px solid ${C.line};background:#f7faf8;font-size:12px;font-weight:800;color:${C.faint};">${esc(label)}${note ? `<span style="font-weight:400;"> — ${esc(note)}</span>` : ""}</td></tr>`;
  const th = (t: string, align = "left", w = "") => `<td${w ? ` width="${w}"` : ""} style="padding:6px 4px;font-size:11px;font-weight:700;color:${C.faint};text-align:${align};">${esc(t)}</td>`;
  const td = (v: string, align = "left", extra = "") => `<td style="padding:6px 4px;font-size:13px;color:${C.ink};text-align:${align};border-top:1px solid ${C.line};${extra}">${v}</td>`;

  const storeTable = `<tr><td style="padding:8px 10px;"><table width="100%" cellpadding="0" cellspacing="0">
    <tr>${th("Store", "left", "34%")}${th("Due", "center", "16%")}${th("On Time", "center", "16%")}${th("Late", "center", "16%")}${th("Not Shipped", "center", "18%")}</tr>
    ${data.map((d) => {
      const l = d.misses.filter((m) => m.kind === "late").length, n = d.misses.length - l + d.older.length;
      return `<tr>${td(esc(STORE_NAME[d.store]), "left", "font-weight:600;")}${d.error ? td("Could Not Read", "center", `color:${C.bad};`) + td("", "center") + td("", "center") + td("", "center")
        : td(String(d.due), "center") + td(String(d.onTime), "center") + td(String(l), "center", l ? `color:${C.warn};font-weight:700;` : `color:${C.faint};`) + td(String(n), "center", n ? `color:${C.bad};font-weight:700;` : `color:${C.faint};`)}</tr>`;
    }).join("")}</table></td></tr>`;

  const list = (d: StoreData) => {
    const handle = SHOP_BY_STORE[d.store].replace(".myshopify.com", "");
    return `${section(STORE_NAME[d.store], `${d.older.length + d.misses.length} to chase`)}
    <tr><td style="padding:8px 10px;"><table width="100%" cellpadding="0" cellspacing="0">
      <tr>${th("Order", "left", "20%")}${th("Item", "left", "40%")}${th("Sold", "left", "20%")}${th("Status", "left", "20%")}</tr>
      ${[...d.older, ...d.misses].map((m) => `<tr>
        ${td(`<a href="https://admin.shopify.com/store/${handle}/orders/${m.id}" style="color:${C.ink};font-weight:700;">${esc(m.order)}</a>`)}
        ${td(`${esc(m.title.length > 56 ? m.title.slice(0, 55) + "…" : m.title)}${m.checkout ? ` <span style="color:${C.faint};">${m.items} item${m.items === 1 ? "" : "s"}</span>` : m.more ? ` <span style="color:${C.faint};">+${m.more} more</span>` : ""}<br><span style="font-size:11px;color:${C.faint};">${esc(m.method)} · ${esc(m.city)}</span>`, "left", "font-size:12px;")}
        ${td(esc(clock(m.soldAt)), "left", "font-size:12px;")}
        ${td(m.kind === "not" ? `<b style="color:${C.bad};">${m.partial ? "Partly Shipped" : "Not Shipped"}</b>${m.soldAt < from.toISOString() ? `<br><span style="font-size:11px;color:${C.faint};">${daysBetween(chicagoDay(m.soldAt), shipDay)} day${daysBetween(chicagoDay(m.soldAt), shipDay) === 1 ? "" : "s"} overdue</span>` : ""}` : `<b style="color:${C.warn};">Shipped Late</b><br><span style="font-size:11px;color:${C.faint};">${esc(clock(m.shippedAt!))}</span>`, "left", "font-size:12px;")}
      </tr>`).join("")}</table></td></tr>`;
  };

  return `<!doctype html><html><head><meta name="viewport" content="width=device-width,initial-scale=1"></head>
<body style="margin:0;padding:10px;background:#f4f7f5;font-family:-apple-system,Segoe UI,Roboto,Helvetica,Arial,sans-serif;">
<table width="100%" cellpadding="0" cellspacing="0"><tr><td align="center">
<table width="100%" cellpadding="0" cellspacing="0" style="width:100%;max-width:600px;background:#fff;border:1px solid ${C.line};border-radius:12px;overflow:hidden;">
  <tr><td style="padding:16px 14px;background:${C.chip};">
    <div style="font-size:17px;font-weight:800;color:${C.ink};">Shipping Check — ${esc(shortDay(shipDay))}</div>
    <div style="font-size:12.5px;color:${C.faint};margin-top:5px;line-height:1.6;">
      Orders sold ${esc(clock(from.toISOString()))} – ${esc(clock(to.toISOString()))} were due to ship ${esc(shortDay(shipDay))}.
    </div>
  </td></tr>
  <tr><td style="padding:14px;border-top:1px solid ${C.line};"><table width="100%" cellpadding="0" cellspacing="0"><tr>
    ${stat(String(due), "Due To Ship", C.ink)}${stat(String(lates), "Shipped Late", lates ? C.warn : C.ink)}${stat(String(nots), "Not Shipped", nots ? C.bad : C.ink)}
  </tr></table></td></tr>
  ${section("By Store")}${storeTable}
  ${data.filter((d) => d.misses.length || d.older.length).map(list).join("")}
  ${errs.length ? `<tr><td style="padding:12px 14px;text-align:center;font-size:12px;border-top:1px solid ${C.line};background:#f7faf8;"><b style="color:${C.bad};">Could Not Read: ${esc(errs.map((d) => STORE_NAME[d.store]).join(", "))}</b> — those orders are not checked.</td></tr>` : ""}
</table></td></tr></table></body></html>`;
}

// ⚠️ A 404 FROM THE RELAY DOES NOT MEAN THE MAIL WAS NOT SENT — a 302 is proof doPost ran.
async function relay(to: string, subject: string, body: string) {
  let status = 0;
  for (let attempt = 0; attempt < 3; attempt++) {
    if (attempt) await new Promise((r) => setTimeout(r, attempt * 4000));
    try {
      const res = await fetch(GMAIL_RELAY, {
        method: "POST", headers: { "Content-Type": "application/json; charset=utf-8" },
        body: JSON.stringify({ secret: OPS_SECRET, to, subject, html: body }), redirect: "manual",
      });
      status = res.status;
      await res.body?.cancel().catch(() => {});
      if (res.ok || (status >= 300 && status < 400)) return { ok: true, status, attempts: attempt + 1 };
    } catch (e) { return { ok: false, status: 0, attempts: attempt + 1, error: String(e).slice(0, 120) }; }
  }
  return { ok: false, status: 0 || status, attempts: 3 };
}

Deno.serve(async (req: Request) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: cors });
  const url = new URL(req.url);
  const q = (k: string) => url.searchParams.get(k);
  if (!authed(url)) return json({ error: "unauthorised" }, 401);

  const today = chicagoDay(new Date());
  const shipDay = /^\d{4}-\d{2}-\d{2}$/.test(q("day") || "") ? q("day")! : addDays(today, -1);
  if (shipDay >= today) return json({ error: "day must be before today (Chicago) — the ship day has to be over" }, 400);
  if (dow(shipDay) === 0) return json({ ok: true, skipped: "Sunday is never a ship day (closed)", shipDay });

  const from = chicagoAt(prevShipDay(shipDay), CUTOFF_HOUR);
  const to = chicagoAt(shipDay, CUTOFF_HOUR);
  const dayEnd = chicagoAt(addDays(shipDay, 1), 0);

  try {
    const shopRows = await sbGet(`shopify_stores?select=shop,store_code,access_token`);
    const data = await Promise.all(STORES.map(async (s) => {
      const row = (shopRows || []).find((r: any) => (r.store_code || STORE_BY_SHOP[r.shop]) === s);
      if (!row?.access_token) return { store: s, due: 0, onTime: 0, misses: [], older: [], error: "no Shopify token" } as StoreData;
      return checkStore(s, row.shop, row.access_token, from, to, dayEnd);
    }));
    const missed = data.reduce((a, d) => a + d.misses.length + d.older.length, 0);
    const errored = data.filter((d) => d.error);
    const summary = {
      shipDay, window: [from.toISOString(), to.toISOString()], missed,
      stores: data.map((d) => ({ store: d.store, due: d.due, onTime: d.onTime, late: d.misses.filter((m) => m.kind === "late").length, notShipped: d.misses.filter((m) => m.kind === "not").length, stillOpenFromEarlier: d.older.length, error: d.error || null })),
    };
    if (q("dryRun") === "1") {
      if (q("html") === "1") return html(build(data, shipDay, from, to));
      return json({ ok: true, dryRun: true, ...summary, misses: data.flatMap((d) => d.misses), older: data.flatMap((d) => d.older) });
    }

    // Only when needed: a clean day sends nothing. A store that could not be
    // read counts as needed — silence there would look like a clean day.
    const test = q("to");
    if (!test && q("force") !== "1" && !missed && !errored.length) return json({ ok: true, sent: [], note: "nothing missed — no email", ...summary });

    const notShipped = data.reduce((a, d) => a + d.misses.filter((m) => m.kind === "not").length + d.older.length, 0);
    const subject = (test ? "[TEST] " : "") + `Shipping Check — ${shortDay(shipDay)} — ${notShipped} not shipped, ${missed - notShipped} shipped late`
      + (errored.length ? ` (${errored.length} store${errored.length === 1 ? "" : "s"} unread)` : "");
    let to_ = test;
    if (!to_) {
      const rows = await sbGet(`email_recipients?select=email&list_key=eq.ship_check_CORP`).catch(() => []);
      to_ = (rows || []).map((r: any) => String(r.email).trim()).filter(Boolean).join(",");
    }
    if (!to_) return json({ ok: true, sent: [], note: "ship_check_CORP list is empty", ...summary });
    const sent = await relay(to_, subject, build(data, shipDay, from, to));
    return json({ ok: true, test: !!test, to: to_, subject, ...sent, ...summary });
  } catch (err: any) {
    return json({ ok: false, error: String(err?.message ?? err) }, 500);
  }
});

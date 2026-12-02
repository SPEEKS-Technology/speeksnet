import "jsr:@supabase/functions-js/edge-runtime.d.ts";
import { createClient } from "jsr:@supabase/supabase-js@2";

// =============================================================================
// ebay-mcp — the five SPEEKS eBay accounts as a PRIVATE Claude custom connector
// =============================================================================
// Ethan and Paul only. This is deliberately NOT the org connector (speeks-mcp):
// that one is visible to everyone in the claude.ai org. This one has its own key
// (EBAY_MCP_KEY) and is meant to be added as a PERSONAL connector on exactly two
// claude.ai accounts. Who can use it = who holds the URL, because claude.ai
// connectors cannot send a header and this function cannot see which person is
// calling. So: never add it under Organization settings → Connectors, and never
// paste the URL anywhere shared. Rotating = `supabase secrets set EBAY_MCP_KEY=…`
// and re-entering the URL on both accounts.
//
// LIVE, NOT MIRRORED. Every tool calls eBay at question time with the refresh
// tokens in ebay_stores (the same ones the rest of SPEEKSNET uses), so answers
// are not stuck behind a sync. ebay_orders in the DB is a frozen ledger (last row
// 2026-08-25, all five stores in channel_mode='standby') — do not read it for
// sales; that is why this goes to eBay directly.
//
// ⚠️ READ-ONLY, ENFORCED IN CODE. Our tokens carry write scopes (sell.inventory,
// sell.account, sell.fulfillment, and sell.finances, which gates issueRefund and
// has no read-only variant). Holding them is the accepted risk; the guard is that
// every eBay call in this file goes through ebayGet(), which sends GET only and
// refuses any path not matching ALLOWED_PATH. Same posture as ebay-fee-probe.
// Nothing here writes to eBay OR to Supabase (tokens are minted in memory, not
// saved back).
//
// Deploy with --no-verify-jwt (claude.ai sends no Supabase JWT).
// =============================================================================

const SUPPORTED_PROTOCOLS = ["2025-06-18", "2025-03-26", "2024-11-05"];
const cors = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, content-type, mcp-session-id, mcp-protocol-version",
  "Access-Control-Allow-Methods": "POST, GET, OPTIONS",
};

const sb = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!);
const STORES = ["OVL", "LEE", "WSP", "MPL", "BAL"];

// --- credentials -------------------------------------------------------------
const stripControl = (s: string) => Array.from(s).filter((c) => c.charCodeAt(0) >= 32).join("");
let EBAY_APPS: Record<string, { clientId?: string; clientSecret?: string }> = {};
{
  const raw = (Deno.env.get("EBAY_APPS") || "").trim();
  for (const text of [raw, stripControl(raw)]) {
    if (!text) break;
    try {
      const p = JSON.parse(text);
      if (p && typeof p === "object") { EBAY_APPS = p; break; }
    } catch { /* try the stripped form */ }
  }
}

// --- the only door to eBay ---------------------------------------------------
// Finances and payment disputes answer on apiz, everything else on api. The
// wrong gateway returns a bare 404 that reads like "no data" or "no scope".
const APIZ_PATH = /^\/sell\/(finances\/|fulfillment\/v1\/payment_dispute)/;
const ALLOWED_PATH = new RegExp(
  "^/sell/(" +
    "fulfillment/v1/(order|payment_dispute_summary|payment_dispute)(/[A-Za-z0-9_.-]+)?" +
    "|finances/v1/(transaction|transaction_summary|payout|payout_summary|transfer|seller_funds_summary)(/[A-Za-z0-9_.-]+)?" +
    "|inventory/v1/(inventory_item|offer)(/[^?]*)?" +
    "|account/v1/(fulfillment_policy|payment_policy|return_policy|privilege)" +
    "|analytics/v1/(traffic_report|seller_standards_profile)(/[^?]*)?" +
  ")(\\?.*)?$",
);

async function ebayGet(path: string, token: string): Promise<{ status: number; body: any }> {
  if (!ALLOWED_PATH.test(path)) throw new Error(`refused: not an allowed read-only eBay path -> ${path}`);
  const host = APIZ_PATH.test(path) ? "https://apiz.ebay.com" : "https://api.ebay.com";
  const res = await fetch(`${host}${path}`, {
    method: "GET",
    headers: { Authorization: `Bearer ${token}`, Accept: "application/json", "Accept-Language": "en-US" },
  });
  const text = await res.text();
  let body: any = null;
  try { body = text ? JSON.parse(text) : null; } catch { body = text; }
  return { status: res.status, body };
}

const errText = (b: any) =>
  Array.isArray(b?.errors) ? b.errors.map((e: any) => `${e.errorId}: ${e.message}`).join("; ")
    : typeof b === "string" ? b.slice(0, 300) : JSON.stringify(b ?? "").slice(0, 300);

type StoreRow = { store_code: string; environment: string; refresh_token: string; scopes: string | null;
  access_token: string | null; access_token_expires_at: string | null; refresh_token_expires_at: string | null };

async function storeRows(only?: string): Promise<StoreRow[]> {
  let q = sb.from("ebay_stores").select(
    "store_code,environment,refresh_token,scopes,access_token,access_token_expires_at,refresh_token_expires_at");
  if (only) q = q.eq("store_code", only);
  const { data, error } = await q.order("store_code");
  if (error) throw new Error(error.message);
  return (data ?? []) as StoreRow[];
}

// Cached token when it has a minute left, otherwise minted in memory. Never
// written back — this function is read-only on both sides.
async function tokenFor(row: StoreRow): Promise<string> {
  const exp = row.access_token_expires_at ? Date.parse(row.access_token_expires_at) : 0;
  if (row.access_token && exp - Date.now() > 60000) return row.access_token;
  const c = EBAY_APPS[row.store_code];
  if (!c?.clientId || !c?.clientSecret) throw new Error(`no EBAY_APPS credentials for ${row.store_code}`);
  const res = await fetch("https://api.ebay.com/identity/v1/oauth2/token", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded", Authorization: `Basic ${btoa(`${c.clientId}:${c.clientSecret}`)}` },
    body: new URLSearchParams({ grant_type: "refresh_token", refresh_token: row.refresh_token, scope: row.scopes || "" }),
  });
  const text = await res.text();
  let tok: any = null;
  try { tok = JSON.parse(text); } catch { /* reported below */ }
  if (!tok?.access_token) throw new Error(`token refresh failed for ${row.store_code}: ${res.status} ${text.slice(0, 200)}`);
  return tok.access_token;
}

// --- dates -------------------------------------------------------------------
// Store days are Central days. A bare YYYY-MM-DD means that day in America/Chicago,
// start inclusive, end = start of the NEXT day (eBay wants an exclusive instant;
// 23:59:59 would drop the last second's sales).
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
function chicagoDayStart(d: string): Date {
  for (const off of [5, 6]) {
    const cand = new Date(`${d}T0${off}:00:00.000Z`);
    const h = new Intl.DateTimeFormat("en-US", { timeZone: "America/Chicago", hour: "numeric", hourCycle: "h23" }).format(cand);
    if (Number(h) === 0) return cand;
  }
  return new Date(`${d}T06:00:00.000Z`);
}
function nextDay(d: string): string {
  const t = new Date(`${d}T12:00:00Z`); t.setUTCDate(t.getUTCDate() + 1); return t.toISOString().slice(0, 10);
}
function chicagoDate(iso: string): string {
  return new Intl.DateTimeFormat("en-CA", { timeZone: "America/Chicago" }).format(new Date(iso));
}
function range(args: Record<string, unknown>): { from: string; to: string; startIso: string; endIso: string } {
  const from = String(args.from ?? ""), to = String(args.to ?? args.from ?? "");
  if (!DATE_RE.test(from) || !DATE_RE.test(to)) throw new Error("from and to must be YYYY-MM-DD (Central dates, both inclusive).");
  if (to < from) throw new Error("to is before from.");
  return { from, to, startIso: chicagoDayStart(from).toISOString(), endIso: chicagoDayStart(nextDay(to)).toISOString() };
}
const num = (v: any) => Number(v?.value ?? v) || 0;
const round2 = (n: number) => Math.round(n * 100) / 100;

async function targets(args: Record<string, unknown>): Promise<StoreRow[]> {
  const s = String(args.store ?? "").toUpperCase().trim();
  if (s && s !== "ALL") {
    if (!STORES.includes(s)) throw new Error(`store must be one of ${STORES.join(", ")} or ALL.`);
    return await storeRows(s);
  }
  return await storeRows();
}

// --- eBay readers ------------------------------------------------------------
// Whole-range paging. A first page of 200 out of 900 tallied to a confident,
// wrong answer once already (see ebay-fee-probe), so these page everything up to
// a hard cap and SAY when the cap cut the range short.
const MAX_ROWS = 12000;

async function allOrders(row: StoreRow, startIso: string, endIso: string) {
  const token = await tokenFor(row);
  const filter = encodeURIComponent(`creationdate:[${startIso.slice(0, 23)}Z..${endIso.slice(0, 23)}Z]`);
  const out: any[] = [];
  let total = 0;
  for (let off = 0; off < MAX_ROWS; off += 200) {
    const r = await ebayGet(`/sell/fulfillment/v1/order?filter=${filter}&limit=200&offset=${off}`, token);
    if (r.status !== 200) throw new Error(`${row.store_code} orders ${r.status}: ${errText(r.body)}`);
    total = Number(r.body?.total) || 0;
    out.push(...(r.body?.orders ?? []));
    if (out.length >= total || !(r.body?.orders ?? []).length) break;
  }
  return { orders: out, total, truncated: out.length < total };
}

async function allTransactions(row: StoreRow, startIso: string, endIso: string, type?: string) {
  const token = await tokenFor(row);
  const f = [`transactionDate:[${startIso.slice(0, 23)}Z..${endIso.slice(0, 23)}Z]`];
  if (type) f.push(`transactionType:{${type.toUpperCase()}}`);
  const filter = encodeURIComponent(f.join(","));
  const out: any[] = [];
  let total = 0;
  for (let off = 0; off < MAX_ROWS; off += 200) {
    const r = await ebayGet(`/sell/finances/v1/transaction?limit=200&offset=${off}&filter=${filter}`, token);
    if (r.status !== 200) throw new Error(`${row.store_code} transactions ${r.status}: ${errText(r.body)}`);
    total = Number(r.body?.total) || 0;
    out.push(...(r.body?.transactions ?? []));
    if (out.length >= total || !(r.body?.transactions ?? []).length) break;
  }
  return { transactions: out, total, truncated: out.length < total };
}

// One order, flattened to what a report needs.
function flatOrder(store: string, o: any, items: boolean) {
  const lines = o.lineItems ?? [];
  const tax = lines.reduce((s: number, l: any) => s + (l.taxes ?? []).reduce((a: number, t: any) => a + num(t.amount), 0), 0);
  const refunds = (o.paymentSummary?.refunds ?? []).reduce((s: number, r: any) => s + num(r.amount), 0);
  const base: Record<string, unknown> = {
    store, order_id: o.orderId, date_ct: chicagoDate(o.creationDate), created_utc: o.creationDate,
    buyer: o.buyer?.username, fulfillment: o.orderFulfillmentStatus, payment: o.orderPaymentStatus,
    cancel: o.cancelStatus?.cancelState, total: round2(num(o.pricingSummary?.total)),
    items_cost: round2(lines.reduce((s: number, l: any) => s + num(l.lineItemCost), 0)),
    shipping_charged: round2(num(o.pricingSummary?.deliveryCost)), tax: round2(tax),
    refunded: round2(refunds), units: lines.reduce((s: number, l: any) => s + (Number(l.quantity) || 0), 0),
  };
  if (items) base.items = lines.map((l: any) => ({ title: l.title, sku: l.sku, qty: l.quantity, cost: num(l.lineItemCost) }));
  return base;
}

// A cancelled order is not a sale; counting it is how a consolidated total drifts
// above Shopify. Counted separately instead of silently dropped.
const isCancelled = (o: any) => o.cancelStatus?.cancelState === "CANCELED";

// --- tools -------------------------------------------------------------------
const storeProp = { type: "string", description: "OVL, LEE, WSP, MPL, BAL, or ALL (default ALL)" };
const dateProps = {
  from: { type: "string", description: "First day, YYYY-MM-DD (Central, inclusive)" },
  to: { type: "string", description: "Last day, YYYY-MM-DD (Central, inclusive). Defaults to from." },
};
const RO = { readOnlyHint: true, openWorldHint: true };

const TOOLS = [
  { name: "ebay_status", description: "Which of the five eBay accounts are connected, when each login expires, and which permissions each holds. Never returns a token. Call first if anything fails.",
    inputSchema: { type: "object", properties: {}, additionalProperties: false }, annotations: RO },
  { name: "ebay_sales_summary", description: "Consolidated eBay SALES from the live Fulfillment API: orders, units, item revenue, shipping charged, tax, total, refunds and cancellations, per store and for all stores, optionally split by day. Cancelled orders are counted apart, not in sales. For fees and net money use ebay_finances_summary.",
    inputSchema: { type: "object", properties: { store: storeProp, ...dateProps, by: { type: "string", enum: ["store", "day", "store_day"], description: "Grouping (default store)" } }, required: ["from"], additionalProperties: false }, annotations: RO },
  { name: "ebay_orders", description: "Individual eBay orders for one or all stores in a date range (newest first), flattened. Set include_items for line-item titles and SKUs. For totals use ebay_sales_summary instead.",
    inputSchema: { type: "object", properties: { store: storeProp, ...dateProps, include_items: { type: "boolean" }, max_rows: { type: "integer", minimum: 1, maximum: 500 } }, required: ["from"], additionalProperties: false }, annotations: RO },
  { name: "ebay_finances_summary", description: "What eBay actually paid out and charged, from the Finances API: per store and transaction type (SALE, REFUND, SHIPPING_LABEL, NON_SALE_CHARGE, DISPUTE, …) the count, gross amount and eBay fees. This is the source for net-of-fees numbers.",
    inputSchema: { type: "object", properties: { store: storeProp, ...dateProps }, required: ["from"], additionalProperties: false }, annotations: RO },
  { name: "ebay_transactions", description: "Raw Finances transactions for one store (optionally one type), newest first. Use to chase a specific order or fee.",
    inputSchema: { type: "object", properties: { store: { type: "string", description: "A single store code" }, ...dateProps, type: { type: "string", description: "e.g. SALE, REFUND, SHIPPING_LABEL, NON_SALE_CHARGE, DISPUTE, TRANSFER" }, max_rows: { type: "integer", minimum: 1, maximum: 500 } }, required: ["store", "from"], additionalProperties: false }, annotations: RO },
  { name: "ebay_payouts", description: "eBay payouts to the bank for one or all stores in a date range.",
    inputSchema: { type: "object", properties: { store: storeProp, ...dateProps }, required: ["from"], additionalProperties: false }, annotations: RO },
  { name: "ebay_disputes", description: "Buyer payment disputes (chargebacks, item-not-received) per store, with state and amount. Defaults to the last 90 days.",
    inputSchema: { type: "object", properties: { store: storeProp, state: { type: "string", description: "Optional dispute state filter, e.g. OPEN, ACTION_NEEDED, CLOSED" } }, additionalProperties: false }, annotations: RO },
  { name: "ebay_api_get", description: "Escape hatch: one read-only GET against an allowed eBay Sell API path for one store, e.g. /sell/inventory/v1/inventory_item?limit=1, /sell/analytics/v1/traffic_report?... (needs the analytics permission), /sell/finances/v1/seller_funds_summary. Only paths on the allow-list work; the call is always a GET.",
    inputSchema: { type: "object", properties: { store: { type: "string" }, path: { type: "string", description: "Path and query starting with /sell/" } }, required: ["store", "path"], additionalProperties: false }, annotations: RO },
];

function group(rows: any[], keyOf: (r: any) => string) {
  const m = new Map<string, any[]>();
  for (const r of rows) { const k = keyOf(r); (m.get(k) ?? m.set(k, []).get(k)!).push(r); }
  return m;
}
function sumSales(store: string, orders: any[]) {
  const live = orders.filter((o) => !isCancelled(o)).map((o) => flatOrder(store, o, false));
  const s = (k: string) => round2(live.reduce((a, o) => a + (Number((o as any)[k]) || 0), 0));
  return { orders: live.length, units: s("units"), items_revenue: s("items_cost"), shipping_charged: s("shipping_charged"),
    tax: s("tax"), total: s("total"), refunded: s("refunded"), cancelled_orders: orders.length - live.length };
}
function addTotals(rows: Record<string, any>[]) {
  const t: Record<string, number> = {};
  for (const r of rows) for (const [k, v] of Object.entries(r)) if (typeof v === "number") t[k] = round2((t[k] ?? 0) + v);
  return t;
}

async function callTool(name: string, args: Record<string, unknown>): Promise<string> {
  if (name === "ebay_status") {
    const rows = await storeRows();
    return JSON.stringify(rows.map((r) => ({
      store: r.store_code, environment: r.environment, connected: !!r.refresh_token,
      login_expires: r.refresh_token_expires_at,
      permissions: (r.scopes ?? "").split(" ").map((s) => s.replace("https://api.ebay.com/oauth/api_scope", "").replace(/^\//, "") || "base").filter(Boolean),
    })));
  }

  if (name === "ebay_sales_summary") {
    const { from, to, startIso, endIso } = range(args);
    const by = String(args.by ?? "store");
    const rows = await targets(args);
    const per = await Promise.all(rows.map(async (r) => ({ r, d: await allOrders(r, startIso, endIso) })));
    const notes: string[] = [];
    const out: Record<string, any>[] = [];
    for (const { r, d } of per) {
      if (d.truncated) notes.push(`${r.store_code}: only ${d.orders.length} of ${d.total} orders read (cap ${MAX_ROWS}); narrow the range.`);
      if (by === "store") out.push({ store: r.store_code, ...sumSales(r.store_code, d.orders) });
      else {
        const g = group(d.orders, (o) => chicagoDate(o.creationDate));
        for (const [day, os] of [...g.entries()].sort()) {
          out.push(by === "day" ? { day, _store: r.store_code, ...sumSales(r.store_code, os) } : { store: r.store_code, day, ...sumSales(r.store_code, os) });
        }
      }
    }
    let result = out;
    if (by === "day") { // fold the per-store rows into one row per day
      result = [...group(out, (x) => x.day).entries()].sort().map(([day, xs]) => ({ day, ...addTotals(xs) }));
    }
    return JSON.stringify({ range: `${from} to ${to} (Central)`, source: "eBay Fulfillment API, live", by, rows: result, all_stores_total: addTotals(out), notes });
  }

  if (name === "ebay_orders") {
    const { from, to, startIso, endIso } = range(args);
    const items = args.include_items === true;
    const max = Math.min(Math.max(Number(args.max_rows) || 100, 1), 500);
    const rows = await targets(args);
    const per = await Promise.all(rows.map(async (r) => ({ r, d: await allOrders(r, startIso, endIso) })));
    const flat = per.flatMap(({ r, d }) => d.orders.map((o) => flatOrder(r.store_code, o, items)))
      .sort((a, b) => String(b.created_utc).localeCompare(String(a.created_utc)));
    return JSON.stringify({ range: `${from} to ${to} (Central)`, matched: flat.length, shown: Math.min(flat.length, max),
      truncated_by_cap: per.filter(({ d }) => d.truncated).map(({ r }) => r.store_code), orders: flat.slice(0, max) });
  }

  if (name === "ebay_finances_summary") {
    const { from, to, startIso, endIso } = range(args);
    const rows = await targets(args);
    const per = await Promise.all(rows.map(async (r) => ({ r, d: await allTransactions(r, startIso, endIso) })));
    const out: Record<string, any>[] = [];
    const notes: string[] = [];
    for (const { r, d } of per) {
      if (d.truncated) notes.push(`${r.store_code}: only ${d.transactions.length} of ${d.total} transactions read; narrow the range.`);
      for (const [type, ts] of group(d.transactions, (t) => String(t.transactionType ?? "?"))) {
        // bookingEntry decides the sign: a DEBIT amount is money out. Assuming a
        // refund is negative because refunds feel negative is how a fee credit
        // gets counted as a charge.
        const signed = (t: any) => (t.bookingEntry === "DEBIT" ? -1 : 1) * num(t.amount);
        out.push({ store: r.store_code, type, count: ts.length, net_amount: round2(ts.reduce((s, t) => s + signed(t), 0)),
          ebay_fees: round2(ts.reduce((s, t) => s + num(t.totalFeeAmount), 0)) });
      }
    }
    return JSON.stringify({ range: `${from} to ${to} (Central)`, source: "eBay Finances API, live", rows: out,
      per_type_all_stores: [...group(out, (x) => x.type).entries()].map(([type, xs]) => ({ type, ...addTotals(xs.map(({ store: _s, type: _t, ...n }) => n)) })), notes });
  }

  if (name === "ebay_transactions") {
    const { from, to, startIso, endIso } = range(args);
    const max = Math.min(Math.max(Number(args.max_rows) || 100, 1), 500);
    const [row] = await targets({ store: args.store });
    if (!row) throw new Error("no such store");
    const d = await allTransactions(row, startIso, endIso, args.type ? String(args.type) : undefined);
    const rows = d.transactions.slice().sort((a, b) => String(b.transactionDate).localeCompare(String(a.transactionDate))).slice(0, max)
      .map((t) => ({ date_ct: chicagoDate(t.transactionDate), type: t.transactionType, entry: t.bookingEntry, amount: num(t.amount),
        fees: num(t.totalFeeAmount), order_id: t.orderId, buyer: t.buyer?.username, status: t.transactionStatus, memo: t.transactionMemo, payout_id: t.payoutId }));
    return JSON.stringify({ store: row.store_code, range: `${from} to ${to} (Central)`, total: d.total, shown: rows.length, transactions: rows });
  }

  if (name === "ebay_payouts") {
    const { from, to, startIso, endIso } = range(args);
    const rows = await targets(args);
    const out: unknown[] = [];
    for (const r of rows) {
      const token = await tokenFor(r);
      const filter = encodeURIComponent(`payoutDate:[${startIso.slice(0, 23)}Z..${endIso.slice(0, 23)}Z]`);
      const res = await ebayGet(`/sell/finances/v1/payout?filter=${filter}&limit=200`, token);
      if (res.status !== 200) throw new Error(`${r.store_code} payouts ${res.status}: ${errText(res.body)}`);
      for (const p of res.body?.payouts ?? []) out.push({ store: r.store_code, payout_id: p.payoutId, date_ct: chicagoDate(p.payoutDate), status: p.payoutStatus, amount: num(p.amount), transactions: p.transactionCount });
    }
    return JSON.stringify({ range: `${from} to ${to} (Central)`, payouts: out });
  }

  if (name === "ebay_disputes") {
    const rows = await targets(args);
    const out: unknown[] = [];
    for (const r of rows) {
      const token = await tokenFor(r);
      const since = new Date(Date.now() - 90 * 86400000).toISOString().slice(0, 23) + "Z";
      const res = await ebayGet(`/sell/fulfillment/v1/payment_dispute_summary?open_date_from=${encodeURIComponent(since)}&limit=200`, token);
      if (res.status !== 200) throw new Error(`${r.store_code} disputes ${res.status}: ${errText(res.body)}`);
      for (const p of res.body?.paymentDisputeSummaries ?? []) {
        if (args.state && String(p.paymentDisputeStatus) !== String(args.state).toUpperCase()) continue;
        out.push({ store: r.store_code, dispute_id: p.paymentDisputeId, order_id: p.orderId, status: p.paymentDisputeStatus,
          reason: p.reason, amount: num(p.amount), opened: p.openDate, respond_by: p.respondByDate, buyer: p.buyerUsername });
      }
    }
    return JSON.stringify({ window: "last 90 days", disputes: out });
  }

  if (name === "ebay_api_get") {
    const [row] = await targets({ store: args.store });
    if (!row || String(args.store).toUpperCase() === "ALL") throw new Error("pass a single store code.");
    const res = await ebayGet(String(args.path ?? ""), await tokenFor(row));
    return JSON.stringify({ store: row.store_code, status: res.status, body: res.body }).slice(0, 120000);
  }

  throw new Error(`Unknown tool: ${name}`);
}

function instructions(): string {
  const today = new Intl.DateTimeFormat("en-CA", { timeZone: "America/Chicago" }).format(new Date());
  return `Live, read-only access to the five SPEEKS Technology eBay seller accounts (OVL, LEE, WSP, MPL, BAL). Today in Central time is ${today}. This connector is private to Ethan (district manager) and Paul (CEO).

- Data comes straight from eBay at question time, not from a database copy. Dates are Central days, both ends inclusive.
- ebay_sales_summary = what sold (Fulfillment orders). ebay_finances_summary = what eBay charged and paid (fees, refunds, shipping labels, payouts). Quote the net figure from Finances when asked about profit or fees.
- Cancelled orders are reported separately and excluded from sales. State the date range and which API each number came from.
- Nothing here can change anything on eBay. If asked to, say so.
- The SPEEKSNET connector's ebay_orders table is a frozen ledger that stopped in Aug 2026; do not use it for sales.`;
}

type RpcMsg = { jsonrpc: "2.0"; id?: string | number | null; method?: string; params?: Record<string, unknown> };

async function handle(msg: RpcMsg): Promise<Record<string, unknown> | null> {
  const id = msg.id ?? null;
  const ok = (result: unknown) => ({ jsonrpc: "2.0", id, result });
  if (msg.id === undefined || msg.id === null) return null;
  switch (msg.method) {
    case "initialize": {
      const asked = String(msg.params?.protocolVersion ?? "");
      return ok({ protocolVersion: SUPPORTED_PROTOCOLS.includes(asked) ? asked : SUPPORTED_PROTOCOLS[0],
        capabilities: { tools: { listChanged: false } }, serverInfo: { name: "speeks-ebay", version: "1.0.0" }, instructions: instructions() });
    }
    case "ping": return ok({});
    case "tools/list": return ok({ tools: TOOLS });
    case "tools/call": {
      const name = String(msg.params?.name ?? "");
      const t0 = Date.now();
      try {
        const text = await callTool(name, (msg.params?.arguments ?? {}) as Record<string, unknown>);
        console.log(`ebay-mcp ${name} ok ${Date.now() - t0}ms`);
        return ok({ content: [{ type: "text", text }] });
      } catch (e) {
        console.log(`ebay-mcp ${name} error ${Date.now() - t0}ms: ${(e as Error).message}`);
        return ok({ content: [{ type: "text", text: `Error: ${(e as Error).message}` }], isError: true });
      }
    }
    default:
      return { jsonrpc: "2.0", id, error: { code: -32601, message: `Method not found: ${msg.method}` } };
  }
}

function keyMatches(given: string, expected: string): boolean {
  // A short or missing key must never match: an unset secret would otherwise
  // make the empty path segment valid.
  if (expected.length < 24 || given.length !== expected.length) return false;
  let diff = 0;
  for (let i = 0; i < given.length; i++) diff |= given.charCodeAt(i) ^ expected.charCodeAt(i);
  return diff === 0;
}

Deno.serve(async (req: Request) => {
  if (req.method === "OPTIONS") return new Response(null, { status: 204, headers: cors });
  const given = new URL(req.url).pathname.split("/").filter(Boolean).pop() ?? "";
  if (!keyMatches(given, Deno.env.get("EBAY_MCP_KEY") ?? "")) return new Response("Not found", { status: 404, headers: cors });
  if (req.method !== "POST") return new Response("Method not allowed", { status: 405, headers: cors });

  let body: RpcMsg | RpcMsg[];
  try { body = await req.json(); }
  catch { return Response.json({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } }, { status: 400, headers: cors }); }

  if (Array.isArray(body)) {
    const out = (await Promise.all(body.map(handle))).filter(Boolean);
    return out.length ? Response.json(out, { headers: cors }) : new Response(null, { status: 202, headers: cors });
  }
  const out = await handle(body);
  return out ? Response.json(out, { headers: cors }) : new Response(null, { status: 202, headers: cors });
});

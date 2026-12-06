import "jsr:@supabase/functions-js/edge-runtime.d.ts";
import { createClient } from "jsr:@supabase/supabase-js@2";

// ============================================================================
// BONUS CALCULATOR — the monthly store bonus, read and edited (SPEEKS Tool).
// ----------------------------------------------------------------------------
// Paul's bonus model, as Ethan simplified it (2026-12-05). This function gathers
// each store's CURRENT-MONTH numbers from what the site already tracks, and
// stores the three that no feed carries. The arithmetic itself lives in
// speeks.js (bonusCalc) so a manager can play with the numbers without a round
// trip; this side only supplies numbers, settings and who may see what.
//
// WHO SEES WHAT — decided by ROLE here, deliberately not a Feature Access
// switch (Ethan: "No other role sees this"):
//   District Manager, CEO   every store, and the Settings (rates/gates/tiers)
//   Manager                 their own store only
//   anyone else             403
// A test account (test_users) reads with its own role and can never save.
//
// WHERE EACH NUMBER COMES FROM
//   NP goal          monthly_np_goals (Month Setup)
//   NP, net sales    daily_np summed for the month, returned as month-to-date
//                    (np, sales) AND as month-END TRACKING (npTrack, salesTrack):
//                    month-to-date over the days that carry sales, times the days
//                    in the month, the same pace the Net Profit tab shows. The
//                    tool scores the TRACKING. np-sync mirrors the NP tab every
//                    15 min; shipping cost is NULL on the last day or so, so NP
//                    runs a little high until final.
//   5-star reviews   day_end_facts.five_star_mtd, the latest row AFTER the 1st.
//                    The row dated the 1st is last month's closing count (the
//                    report describes the previous evening), so it is skipped.
//                    A POS counter that can lag a few days — the manager can
//                    overtype it in the tool.
//   Recycled cost    recycle_requests, this month by the store's day, cost x
//                    quantity, every line except those the DM judged "for" or
//                    "ignore". Lines not reviewed yet COUNT (and are reported
//                    separately) so mid-month is not a flattering $0.
//   Team             users at the store: Manager, Assistant Manager = ASM,
//                    Employee = Buyer. Part-time (employment_type) is paid half.
//   Rating, aged %   typed by the manager (bonus_inputs, per store per month).
//   Unlisted $       Day End's available_value (inStockValue, dated inStockAsOf).
//                    The weekly Sales Summary's unlisted value is keyed from this
//                    same Day End number (MPL 139K vs 132K, LEE 40.8K vs 38.4K,
//                    2026-12), so it IS the unlisted figure; the tool prefills it.
//                    (First built as typed, on the wrong belief it was a different
//                    number; the unlisted_value column is now unused.)
//
// GET   ?                 everything for the stores you may see
// POST  save-inputs       { store, rating?, aged?, unlisted? }       manager+ for their store
// POST  save-settings     { settings }                               DM / CEO only
// Reads/writes are PIN-gated (x-user-pin); the service key never leaves here.
// ============================================================================

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type, x-user-pin",
  "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
};

const STORES = ["OVL", "LEE", "WSP", "MPL", "BAL"];
const SETTINGS_ROLES = new Set(["district manager", "ceo"]);
const READ_ROLES = new Set(["district manager", "ceo", "manager"]);

// Same defaults as migration 0235 and BONUS_DEFAULTS in speeks.js.
const DEFAULTS = {
  mgr: 0.75, asm: 0.5, buy: 0.3, ptShare: 50,
  over: 2, goalGate: 100,
  rev: 40, rat: 4.7, mar: 30,
  scMin: 0, scMax: 125,
  unl: [[15000, 10], [20000, 0], [30000, -10], [40000, -25]], unlTop: -50,
  aged: [[40, 10], [50, 0], [60, -25]], agedTop: -50,
  rec: [[0.25, 5], [0.5, 0], [1, -15]], recTop: -30,
};
const TIER_ROWS: Record<string, number> = { unl: 4, aged: 3, rec: 3 };
// key -> [label, min, max]
const SCALARS: Record<string, [string, number, number]> = {
  mgr: ["Manager rate", 0, 10], asm: ["ASM rate", 0, 10], buy: ["Buyer rate", 0, 10],
  ptShare: ["Part-time share", 0, 100], over: ["Over-goal multiplier", 1, 5],
  goalGate: ["Goal gate", 50, 150], rev: ["5-star reviews gate", 0, 500],
  rat: ["Google rating gate", 0, 5], mar: ["NP % of sales gate", 0, 100],
  scMin: ["Scorecard minimum", 0, 100], scMax: ["Scorecard maximum", 100, 300],
};
const LADDERS: Record<string, string> = { unl: "Unlisted ladder", aged: "Over-30-days ladder", rec: "Recycling ladder" };

function json(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...corsHeaders, "Content-Type": "application/json" },
  });
}
function centralDay(d = new Date()): string {
  return d.toLocaleDateString("en-CA", { timeZone: "America/Chicago" });
}
function addDays(ymd: string, n: number): string {
  const d = new Date(ymd + "T12:00:00Z");
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}
const num = (v: unknown) => (typeof v === "number" ? v : Number(v));
const fin = (v: unknown) => Number.isFinite(num(v));
const round2 = (n: number) => Math.round(n * 100) / 100;

// Returns { settings } or { error }. Strict on shape, because this object drives
// everyone's pay: a missing key would silently pay nothing or everything.
function validateSettings(raw: any): { settings?: any; error?: string } {
  if (!raw || typeof raw !== "object") return { error: "Settings are missing." };
  const out: any = {};
  for (const [k, [label, lo, hi]] of Object.entries(SCALARS)) {
    if (!fin(raw[k])) return { error: `${label} must be a number.` };
    const v = num(raw[k]);
    if (v < lo || v > hi) return { error: `${label} must be between ${lo} and ${hi}.` };
    out[k] = v;
  }
  if (out.scMin > out.scMax) return { error: "The scorecard minimum is above the maximum." };
  for (const [k, rows] of Object.entries(TIER_ROWS)) {
    const t = raw[k];
    if (!Array.isArray(t) || t.length !== rows) return { error: `${LADDERS[k]} must have ${rows} steps.` };
    const clean: number[][] = [];
    for (let i = 0; i < rows; i++) {
      if (!Array.isArray(t[i]) || !fin(t[i][0]) || !fin(t[i][1])) return { error: `${LADDERS[k]}: step ${i + 1} must be numbers.` };
      const cut = num(t[i][0]), pts = num(t[i][1]);
      if (cut < 0) return { error: `${LADDERS[k]}: a step can't be below 0.` };
      if (Math.abs(pts) > 100) return { error: `${LADDERS[k]}: points must be between -100 and 100.` };
      if (i > 0 && !(cut > clean[i - 1][0])) return { error: `${LADDERS[k]}: each step must be higher than the one before it.` };
      clean.push([cut, pts]);
    }
    out[k] = clean;
    const top = raw[k + "Top"];
    if (!fin(top) || Math.abs(num(top)) > 100) return { error: `${LADDERS[k]}: the top step's points must be between -100 and 100.` };
    out[k + "Top"] = num(top);
  }
  return { settings: out };
}

function describeChange(before: any, after: any): string {
  const parts: string[] = [];
  for (const [k, [label]] of Object.entries(SCALARS)) {
    if (before?.[k] !== after[k]) parts.push(`${label} ${before?.[k] ?? "—"} → ${after[k]}`);
  }
  for (const k of Object.keys(TIER_ROWS)) {
    if (JSON.stringify([before?.[k], before?.[k + "Top"]]) !== JSON.stringify([after[k], after[k + "Top"]])) parts.push(`${LADDERS[k]} changed`);
  }
  return parts.join(", ") || "Settings saved";
}

Deno.serve(async (req: Request) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: corsHeaders });
  if (req.method !== "GET" && req.method !== "POST") return json({ success: false, error: "Method not allowed" }, 405);

  const sb = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!);

  const pin = req.headers.get("x-user-pin") || "";
  if (!pin) return json({ success: false, error: "Missing x-user-pin header" }, 401);
  let isTest = false;
  let { data: user } = await sb.from("users").select("id, name, role, store").eq("pin", pin).maybeSingle();
  if (!user) {
    ({ data: user } = await sb.from("test_users").select("id, name, role, store").eq("pin", pin).maybeSingle());
    isTest = !!user;
  }
  if (!user) return json({ success: false, error: "Invalid PIN" }, 401);

  const role = String(user.role || "").toLowerCase().trim();
  if (!READ_ROLES.has(role)) return json({ success: false, error: "The Bonus Calculator is for managers, the DM and the CEO." }, 403);
  const canSettings = SETTINGS_ROLES.has(role);
  const home = String(user.store || "").toUpperCase().trim();
  const stores = canSettings ? STORES : STORES.filter((s) => home.split(/[^A-Z]+/).includes(s));
  if (!stores.length) return json({ success: false, error: "No store for this person" }, 403);

  const today = centralDay();
  const ym = today.slice(0, 7);
  const monthStart = ym + "-01";

  // ------------------------------------------------------------------ writes
  if (req.method === "POST") {
    if (isTest) return json({ success: false, error: "A test session can't save." }, 403);
    let body: any;
    try { body = await req.json(); } catch { return json({ success: false, error: "Bad JSON" }, 400); }

    if (body.action === "save-inputs") {
      const store = String(body.store || "").toUpperCase();
      if (!stores.includes(store)) return json({ success: false, error: "That isn't your store." }, 403);
      const row: any = { store, ym, updated_by: user.name, updated_by_id: user.id == null ? null : String(user.id), updated_at: new Date().toISOString() };
      const check = (key: string, col: string, lo: number, hi: number, label: string) => {
        if (body[key] === undefined || body[key] === null || body[key] === "") return null;
        if (!fin(body[key]) || num(body[key]) < lo || num(body[key]) > hi) return `${label} must be between ${lo} and ${hi}.`;
        row[col] = round2(num(body[key]));
        return null;
      };
      const bad = check("rating", "google_rating", 0, 5, "Google rating")
        || check("aged", "aged_pct", 0, 100, "Stock over 30 days")
        || check("unlisted", "unlisted_value", 0, 10_000_000, "Unlisted value");
      if (bad) return json({ success: false, error: bad }, 400);
      const { data: prev } = await sb.from("bonus_inputs").select("*").eq("store", store).eq("ym", ym).maybeSingle();
      const merged = { ...(prev || {}), ...row };
      const { error } = await sb.from("bonus_inputs").upsert(merged, { onConflict: "store,ym" });
      if (error) return json({ success: false, error: error.message }, 500);
      return json({ success: true, store, saved: { rating: merged.google_rating ?? null, aged: merged.aged_pct ?? null, unlisted: merged.unlisted_value ?? null } });
    }

    if (body.action === "save-settings") {
      if (!canSettings) return json({ success: false, error: "Only the DM and CEO can change settings." }, 403);
      const v = validateSettings(body.settings);
      if (v.error) return json({ success: false, error: v.error }, 400);
      const { data: cur } = await sb.from("bonus_settings").select("settings").eq("id", 1).maybeSingle();
      const before = cur?.settings || DEFAULTS;
      const summary = describeChange(before, v.settings);
      if (JSON.stringify(before) === JSON.stringify(v.settings)) return json({ success: true, unchanged: true, settings: before });
      const { error } = await sb.from("bonus_settings").upsert({ id: 1, settings: v.settings, updated_by: user.name, updated_at: new Date().toISOString() });
      if (error) return json({ success: false, error: error.message }, 500);
      await sb.from("bonus_settings_log").insert({ changed_by: user.name, changed_by_id: user.id == null ? null : String(user.id), summary, before, after: v.settings });
      const { data: log } = await sb.from("bonus_settings_log").select("changed_at, changed_by, summary").order("changed_at", { ascending: false }).limit(8);
      return json({ success: true, settings: v.settings, log: log || [] });
    }
    return json({ success: false, error: "Unknown action" }, 400);
  }

  // ------------------------------------------------------------------- reads
  const [setQ, goalQ, npQ, factQ, recQ, inpQ, userQ, logQ] = await Promise.all([
    sb.from("bonus_settings").select("settings, updated_by, updated_at").eq("id", 1).maybeSingle(),
    sb.from("monthly_np_goals").select("store, np_goal").eq("ym", ym).in("store", stores),
    sb.from("daily_np").select("store, date, sales, np").in("store", stores).gte("date", monthStart).lte("date", today),
    sb.from("day_end_facts").select("store, date, five_star_mtd, available_value").in("store", stores).gte("date", monthStart).lte("date", today).order("date"),
    // A day of slack either side of the month; the store's own day filters below.
    sb.from("recycle_requests").select("store, cost, quantity, review_verdict, created_at").in("store", stores).gte("created_at", addDays(monthStart, -1) + "T00:00:00Z"),
    sb.from("bonus_inputs").select("store, google_rating, aged_pct, unlisted_value, updated_by, updated_at").eq("ym", ym).in("store", stores),
    sb.from("users").select("name, store, role, employment_type"),
    canSettings
      ? sb.from("bonus_settings_log").select("changed_at, changed_by, summary").order("changed_at", { ascending: false }).limit(8)
      : Promise.resolve({ data: null, error: null }),
  ]);
  const err = setQ.error || goalQ.error || npQ.error || factQ.error || recQ.error || inpQ.error || userQ.error || logQ.error;
  if (err) return json({ success: false, error: err.message }, 500);

  const byStore: Record<string, any> = {};
  for (const s of stores) {
    const np = (npQ.data || []).filter((r: any) => r.store === s);
    const facts = (factQ.data || []).filter((r: any) => r.store === s);
    // After the 1st only — the 1st's row is last month's closing count.
    const rev = facts.filter((r: any) => r.date > monthStart && r.five_star_mtd != null).pop();
    const lastFact = facts.filter((r: any) => r.available_value != null).pop();
    let cost = 0, pending = 0, pendingLines = 0;
    for (const r of recQ.data || []) {
      if (r.store !== s || centralDay(new Date(r.created_at)).slice(0, 7) !== ym) continue;
      const v = r.review_verdict;
      if (v === "for" || v === "ignore") continue;
      const c = (Number(r.cost) || 0) * (Number(r.quantity) || 0);
      cost += c;
      if (!v) { pending += c; pendingLines++; }
    }
    const saved = (inpQ.data || []).find((r: any) => r.store === s) || null;
    const team = (userQ.data || [])
      .filter((u: any) => String(u.store || "").toUpperCase().split(/[^A-Z]+/).includes(s))
      .map((u: any) => {
        const r = String(u.role || "").toLowerCase().trim();
        const slot = r === "manager" ? "Manager" : r === "assistant manager" ? "ASM" : r === "employee" ? "Buyer" : null;
        return slot ? { role: slot, name: u.name, ft: u.employment_type !== "part_time" } : null;
      })
      .filter(Boolean)
      .sort((a: any, b: any) => ["Manager", "ASM", "Buyer"].indexOf(a.role) - ["Manager", "ASM", "Buyer"].indexOf(b.role));
    // Month-end TRACKING, the way the Net Profit tab does it: month-to-date over the days that carry
    // sales, times the days in the month. "Days Thru" is the last day with sales, so a day that has
    // not rung anything yet never drags the pace down (netprofit-sheet.gs, "npFixTracking").
    const withSales = np.filter((r: any) => Number(r.sales) > 0).map((r: any) => String(r.date)).sort();
    const through = withSales.length ? withSales[withSales.length - 1] : null;
    const upTo = np.filter((r: any) => through && String(r.date) <= through);
    const npMtd = upTo.reduce((a: number, r: any) => a + (Number(r.np) || 0), 0);
    const salesMtd = upTo.reduce((a: number, r: any) => a + (Number(r.sales) || 0), 0);
    const daysThru = through ? Number(through.slice(8, 10)) : 0;
    const daysInMonth = new Date(Date.UTC(Number(ym.slice(0, 4)), Number(ym.slice(5, 7)), 0)).getUTCDate();
    const track = (v: number) => (daysThru > 0 ? round2((v / daysThru) * daysInMonth) : 0);
    byStore[s] = {
      goal: Number((goalQ.data || []).find((g: any) => g.store === s)?.np_goal) || 0,
      np: round2(npMtd),
      sales: round2(salesMtd),
      npTrack: track(npMtd),
      salesTrack: track(salesMtd),
      daysThru,
      daysInMonth,
      npThrough: through,
      reviews: rev ? Number(rev.five_star_mtd) : 0,
      reviewsAsOf: rev ? rev.date : null,
      recycled: round2(cost),
      recycledPending: round2(pending),
      recycledPendingLines: pendingLines,
      inStockValue: lastFact ? Number(lastFact.available_value) : null,
      inStockAsOf: lastFact ? lastFact.date : null,
      saved: saved ? { rating: saved.google_rating, aged: saved.aged_pct, unlisted: saved.unlisted_value, by: saved.updated_by, at: saved.updated_at } : null,
      team,
    };
  }

  return json({
    success: true, today, ym, name: user.name, role, canSettings,
    stores, settings: setQ.data?.settings || DEFAULTS,
    settingsBy: setQ.data ? { by: setQ.data.updated_by, at: setQ.data.updated_at } : null,
    byStore, log: logQ.data,
  });
});

import "jsr:@supabase/functions-js/edge-runtime.d.ts";
import { createClient } from "jsr:@supabase/supabase-js@2";

// ============================================================================
// SCHEDULE — the week a store manager builds and publishes (migration 0217).
// The Schedule tab of Operations (operations.html#schedule).
// ----------------------------------------------------------------------------
// Replaces Gusto's schedule builder (Ethan, 2026-11-30). Not connected to
// Gusto. FIRST CUT HAS NO STAFFING RULES on purpose — "just build a schedule
// tool where the manager can build a schedule and then after we can add in
// rules". The only checks here are the ones that keep the data meaningful (a
// shift ends after it starts, one row per person per day, a Monday week).
//
//   GET  ?store=OVL&week=2026-12-07 + x-user-pin   one store's week: the shifts,
//                                                  the roster, the templates
//   GET  ?mode=mine + x-user-pin                   MY shifts this week and next
//                                                  (published only) + when each
//                                                  week was published — the
//                                                  QuickPortal card and the feed
//                                                  "New Schedule Posted" card
//   POST {action, ...}  + x-user-pin               see ACTIONS below
//
// WHO. Two Feature Access keys, resolved here exactly as the browser resolves
// them (user override > role override > built-in default):
//   nav-schedule    see the tab — your store's PUBLISHED week (everyone)
//   schedule-edit   build, publish, templates (store managers + the DM)
// The defaults below MUST match the FEATURE_CATALOG entries in speeks.js.
// Which STORE: an editor builds their own store's week; the DM, CEO and MOCD
// (and anyone whose home store is CORP) can open any store. Staff see a draft
// as "not posted yet" — never its shifts.
//
// Names come from the PIN and the roster, never from the request body.
// ============================================================================

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type, x-user-pin",
  "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
};
const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { ...corsHeaders, "Content-Type": "application/json" } });

// Built-in defaults, by role slug. Keep in step with FEATURE_CATALOG.
// 'store' is the shop-floor login — it can show the posted week on the counter.
const DEFAULTS: Record<string, string[]> = {
  "nav-schedule": ["district-manager", "manager", "owner-manager", "assistant-manager", "employee", "store"],
  "schedule-edit": ["district-manager", "manager", "owner-manager"],
};
const ALL_STORE_ROLES = ["district-manager", "ceo", "mocd", "tom"];
const STORES = ["OVL", "LEE", "WSP", "MPL", "BAL"];

const roleSlug = (role: string) =>
  String(role || "").toLowerCase().trim().replace(/[^a-z0-9\s]/g, "").replace(/\s+/g, "-");
const lc = (v: unknown) => String(v ?? "").toLowerCase().trim();
const clip = (v: unknown, max: number) => {
  const s = String(v ?? "").replace(/\r\n/g, "\n").trim();
  return s ? s.slice(0, max) : null;
};

type Sb = ReturnType<typeof createClient>;
type Viewer = { id: string | null; name: string; role: string; store: string; test: boolean };
type Perms = { view: boolean; edit: boolean; allStores: boolean };

async function permsFor(sb: Sb, v: Viewer): Promise<Perms> {
  const { data } = await sb.from("feature_overrides")
    .select("feature_key, subject_type, subject, enabled")
    .in("feature_key", Object.keys(DEFAULTS));
  const slug = roleSlug(v.role);
  const allowed = (key: string) => {
    const rows = (data || []).filter((r: any) => r.feature_key === key);
    const u = rows.find((r: any) => lc(r.subject_type) === "user" && lc(r.subject) === lc(v.name));
    if (u) return !!u.enabled;
    const r = rows.find((r: any) => lc(r.subject_type) === "role" && lc(r.subject) === slug);
    if (r) return !!r.enabled;
    return DEFAULTS[key].includes(slug);
  };
  const edit = allowed("schedule-edit");
  return {
    view: edit || allowed("nav-schedule"),
    edit,
    allStores: ALL_STORE_ROLES.includes(slug) || v.store.toUpperCase() === "CORP",
  };
}

// Realtime ping: open tabs re-fetch through this function. No row data travels.
async function broadcastChange(store: string) {
  try {
    const url = Deno.env.get("SUPABASE_URL")!;
    const key = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;
    await fetch(`${url}/realtime/v1/api/broadcast`, {
      method: "POST",
      headers: { "Content-Type": "application/json", apikey: key, Authorization: `Bearer ${key}` },
      body: JSON.stringify({ messages: [{ topic: "speeks-notify", event: "changed", payload: { tool: "schedule", store, ts: Date.now() } }] }),
    });
  } catch (_) { /* best-effort */ }
}

// ---- dates (plain calendar dates, no time zone involved) --------------------
const isDate = (s: unknown) => typeof s === "string" && /^\d{4}-\d{2}-\d{2}$/.test(s) && !isNaN(Date.parse(s + "T00:00:00Z"));
const addDays = (d: string, n: number) => {
  const x = new Date(d + "T00:00:00Z");
  x.setUTCDate(x.getUTCDate() + n);
  return x.toISOString().slice(0, 10);
};
const isoDow = (d: string) => { const w = new Date(d + "T00:00:00Z").getUTCDay(); return w === 0 ? 7 : w; };
const mondayOf = (d: string) => addDays(d, 1 - isoDow(d));
function centralToday(): string {
  return new Intl.DateTimeFormat("en-CA", { timeZone: "America/Chicago" }).format(new Date());
}

// ---- the roster ---------------------------------------------------------------
// Real people only: the shop-floor 'store' logins are not people, and test
// accounts live in test_users so are never here.
type Person = { id: string; name: string; store: string; role: string; part_time: boolean };
async function loadRoster(sb: Sb): Promise<Person[]> {
  const { data } = await sb.from("users").select("id, name, store, role, employment_type").order("name");
  return (data || [])
    .filter((r: any) => lc(r.role) !== "store")
    .map((r: any) => ({ id: String(r.id), name: String(r.name || "").trim(), store: String(r.store || "").toUpperCase(), role: String(r.role || ""), part_time: lc(r.employment_type) === "part_time" }));
}
// THE STAFFING GATE: two people in by 9:30 and two there until 7:15 (4:15 on
// Saturday), Mon-Sat. Opening counts a shift starting at or before 9:30 (a
// manager's 9:15 counts); closing counts one ending at or after the close.
// Keep in step with _schCoverage() in speeks.js.
const COVER_MIN = 2, OPEN_BY = 570, CLOSE_WK = 1155, CLOSE_SAT = 975;
const DOW = ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
function coverageGaps(shifts: any[], week: string): string[] {
  const out: string[] = [];
  for (let i = 0; i < 6; i++) {
    const day = addDays(week, i);
    const closeAt = i === 5 ? CLOSE_SAT : CLOSE_WK;
    const todays = shifts.filter((s) => String(s.day) === day);
    const open = todays.filter((s) => s.start_min <= OPEN_BY).length;
    const close = todays.filter((s) => s.end_min >= closeAt).length;
    if (open < COVER_MIN) out.push(`${DOW[i]} has ${open} in by 9:30`);
    if (close < COVER_MIN) out.push(`${DOW[i]} has ${close} until ${i === 5 ? "4:15" : "7:15"}`);
  }
  return out;
}
// Display order within a store: manager first, then ASM, then everyone else by name.
const RANK: Record<string, number> = { "owner-manager": 0, "manager": 0, "assistant-manager": 1 };
const byRank = (a: Person, b: Person) =>
  ((RANK[roleSlug(a.role)] ?? 2) - (RANK[roleSlug(b.role)] ?? 2)) || a.name.localeCompare(b.name);

// ---- shift cleaning -----------------------------------------------------------
type ShiftIn = { user_id: string; day: string; kind: string; start_min: number | null; end_min: number | null; break_min: number; note: string | null };
function cleanShifts(list: unknown, week: string, roster: Map<string, Person>): { ok: ShiftIn[]; error?: string } {
  const out: ShiftIn[] = [];
  const seen = new Set<string>();
  const days = new Set(Array.from({ length: 7 }, (_, i) => addDays(week, i)));
  for (const raw of Array.isArray(list) ? list : []) {
    const s: any = raw || {};
    const uid = String(s.user_id || "");
    if (!roster.has(uid)) continue;                       // someone who has left, or a bad id
    if (!days.has(String(s.day))) return { ok: [], error: `A shift is dated outside this week (${s.day}).` };
    const kind = ["shift", "off", "pto"].includes(s.kind) ? s.kind : "shift";
    const key = uid + "|" + s.day;
    if (seen.has(key)) return { ok: [], error: `${roster.get(uid)!.name} has two entries on ${s.day}.` };
    seen.add(key);
    let start = null, end = null;
    let brk = Number.isFinite(+s.break_min) ? Math.round(+s.break_min) : 30;
    if (kind === "shift") {
      start = Math.round(+s.start_min); end = Math.round(+s.end_min);
      if (!Number.isFinite(start) || !Number.isFinite(end) || start < 0 || end > 1440 || end <= start)
        return { ok: [], error: `${roster.get(uid)!.name}'s shift on ${s.day} has to end after it starts.` };
      brk = Math.max(0, Math.min(240, brk, end - start));
    } else brk = 0;
    out.push({ user_id: uid, day: String(s.day), kind, start_min: start, end_min: end, break_min: brk, note: clip(s.note, 200) });
  }
  return { ok: out };
}

// Template rows: [{slot, weekday 1-6, kind, start_min, end_min, break_min, user_id?, label?}]
function cleanTemplate(list: unknown): any[] {
  const out: any[] = [];
  for (const raw of Array.isArray(list) ? list : []) {
    const s: any = raw || {};
    const slot = Math.round(+s.slot), wd = Math.round(+s.weekday);
    if (!(slot >= 0 && slot < 40) || !(wd >= 1 && wd <= 7)) continue;
    const kind = ["shift", "off", "pto"].includes(s.kind) ? s.kind : "shift";
    const row: any = { slot, weekday: wd, kind };
    if (kind === "shift") {
      const a = Math.round(+s.start_min), b = Math.round(+s.end_min);
      if (!(a >= 0 && b <= 1440 && b > a)) continue;
      row.start_min = a; row.end_min = b;
      row.break_min = Number.isFinite(+s.break_min) ? Math.max(0, Math.min(240, Math.round(+s.break_min))) : 30;
    }
    if (s.user_id) row.user_id = String(s.user_id);
    if (s.label) row.label = clip(s.label, 40);
    out.push(row);
  }
  return out.slice(0, 300);
}

Deno.serve(async (req: Request) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: corsHeaders });
  const sb = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!);

  // ---- who is asking ----
  const pin = req.headers.get("x-user-pin") || "";
  if (!pin) return json({ success: false, error: "Sign in again — your session has no PIN." }, 401);
  let { data: u } = await sb.from("users").select("id, name, role, store").eq("pin", pin).maybeSingle();
  let test = false;
  if (!u && req.method === "GET") {
    ({ data: u } = await sb.from("test_users").select("name, role, store").eq("pin", pin).maybeSingle());
    test = !!u;
  }
  if (!u) return json({ success: false, error: "That PIN isn't recognised." }, 401);
  const viewer: Viewer = { id: (u as any).id ? String((u as any).id) : null, name: String(u.name || "").trim(), role: String(u.role || ""), store: String(u.store || "").toUpperCase(), test };
  const perms = await permsFor(sb, viewer);
  if (!perms.view) return json({ success: false, error: "Schedule isn't switched on for you." }, 403);

  const url = new URL(req.url);
  const canOpen = (store: string) => STORES.includes(store) && (perms.allStores || store === viewer.store);
  const canEdit = (store: string) => perms.edit && canOpen(store);

  // ==== GET: my shifts ====
  if (req.method === "GET" && url.searchParams.get("mode") === "mine") {
    const thisWeek = mondayOf(centralToday());
    const weeksWanted = [thisWeek, addDays(thisWeek, 7)];
    if (!STORES.includes(viewer.store)) return json({ success: true, me: viewer, weeks: [], shifts: [] });
    const { data: weeks } = await sb.from("schedule_weeks")
      .select("id, store, week_start, status, published_at, published_by, publish_count")
      .eq("store", viewer.store).eq("status", "published").in("week_start", weeksWanted);
    const ids = (weeks || []).map((w: any) => w.id);
    let shifts: any[] = [];
    if (ids.length && viewer.id) {
      const { data } = await sb.from("schedule_shifts").select("week_id, day, kind, start_min, end_min, break_min, note")
        .in("week_id", ids).eq("user_id", viewer.id).order("day");
      shifts = data || [];
    }
    return json({ success: true, me: { id: viewer.id, name: viewer.name, store: viewer.store }, weeks: weeks || [], shifts });
  }

  // ==== GET: one store's week ====
  if (req.method === "GET") {
    const store = (url.searchParams.get("store") || viewer.store || "").toUpperCase();
    const weekIn = url.searchParams.get("week") || "";
    const week = isDate(weekIn) ? mondayOf(weekIn) : mondayOf(centralToday());
    if (!canOpen(store)) {
      return json({ success: true, me: viewer, can: { ...perms, editStore: false }, stores: perms.allStores ? STORES : [], store: null, week_start: week, week: null, shifts: [], people: [], others: [], templates: [] });
    }
    const editor = canEdit(store);
    const roster = await loadRoster(sb);
    const [wk, prev, tpl] = await Promise.all([
      sb.from("schedule_weeks").select("*").eq("store", store).eq("week_start", week).maybeSingle(),
      sb.from("schedule_weeks").select("id").eq("store", store).eq("week_start", addDays(week, -7)).maybeSingle(),
      editor ? sb.from("schedule_templates").select("*").in("store", [store, "ALL"]).order("name") : Promise.resolve({ data: [] as any[] }),
    ]);
    const weekRow: any = wk.data || null;
    let shifts: any[] = [];
    const visible = weekRow && (editor || weekRow.status === "published");
    if (visible) {
      const { data } = await sb.from("schedule_shifts").select("user_id, name, day, kind, start_min, end_min, break_min, note").eq("week_id", weekRow.id);
      shifts = data || [];
    }
    let prevCount = 0;
    if (editor && prev.data) {
      const { count } = await sb.from("schedule_shifts").select("id", { count: "exact", head: true }).eq("week_id", (prev.data as any).id);
      prevCount = count || 0;
    }
    // The store's own people, plus anyone from another store already on this
    // week (a floater) so their row still draws.
    const onWeek = new Set(shifts.map((s) => String(s.user_id)));
    const people = roster.filter((p) => p.store === store || onWeek.has(p.id)).sort(byRank);
    const others = editor ? roster.filter((p) => p.store !== store && !onWeek.has(p.id) && STORES.includes(p.store)) : [];
    // A name for anyone on the week who has since left the roster.
    const ids = new Set(roster.map((p) => p.id));
    const gone = shifts.filter((s) => !ids.has(String(s.user_id)));
    for (const g of gone) if (!people.some((p) => p.id === g.user_id)) people.push({ id: String(g.user_id), name: g.name || "Former Employee", store, role: "Former" });
    return json({
      success: true,
      me: { id: viewer.id, name: viewer.name, role: viewer.role, store: viewer.store, test },
      can: { ...perms, editStore: editor },
      stores: perms.allStores ? STORES : [viewer.store],
      store, week_start: week,
      week: weekRow ? { id: weekRow.id, status: weekRow.status, published_at: weekRow.published_at, published_by: weekRow.published_by, changed_since_publish: weekRow.changed_since_publish, updated_at: weekRow.updated_at, updated_by: weekRow.updated_by } : null,
      shifts: visible ? shifts : [],
      people: people.map((p) => ({ id: p.id, name: p.name, role: p.role, store: p.store, part_time: !!p.part_time })),
      others: others.map((p) => ({ id: p.id, name: p.name, role: p.role, store: p.store, part_time: !!p.part_time })),
      templates: (tpl.data || []).map((t: any) => ({ id: t.id, name: t.name, store: t.store, shifts: t.shifts, updated_at: t.updated_at })),
      prev_week_shifts: prevCount,
    });
  }

  if (req.method !== "POST") return json({ success: false, error: "Method not allowed" }, 405);
  if (viewer.test || !viewer.id) return json({ success: false, error: "Test accounts can't change schedules." }, 403);

  let b: any = {};
  try { b = await req.json(); } catch (_) { return json({ success: false, error: "Bad request body." }, 400); }
  const action = String(b.action || "");
  const store = String(b.store || "").toUpperCase();
  if (!canEdit(store)) return json({ success: false, error: "You can't edit that store's schedule." }, 403);

  // ---- templates (no week involved) ----
  if (action === "template_save") {
    const name = clip(b.name, 60);
    if (!name) return json({ success: false, error: "Give the template a name." }, 400);
    const shifts = cleanTemplate(b.shifts);
    if (!shifts.length) return json({ success: false, error: "That template has no shifts in it." }, 400);
    const scope = b.all_stores && perms.allStores ? "ALL" : store;
    const { error } = await sb.from("schedule_templates").upsert(
      { store: scope, name, shifts, created_by: viewer.name, updated_at: new Date().toISOString() },
      { onConflict: "store,name" });
    if (error) return json({ success: false, error: error.message }, 500);
    return json({ success: true });
  }
  if (action === "template_delete") {
    const { data: t } = await sb.from("schedule_templates").select("id, store").eq("id", Number(b.id)).maybeSingle();
    if (!t) return json({ success: false, error: "That template is already gone." }, 404);
    if ((t as any).store === "ALL" ? !perms.allStores : (t as any).store !== store) return json({ success: false, error: "That template belongs to another store." }, 403);
    await sb.from("schedule_templates").delete().eq("id", (t as any).id);
    return json({ success: true });
  }

  // ---- week actions ----
  if (!isDate(b.week)) return json({ success: false, error: "Which week?" }, 400);
  const week = mondayOf(String(b.week));
  const now = new Date().toISOString();

  async function weekRow(create: boolean) {
    const { data } = await sb.from("schedule_weeks").select("*").eq("store", store).eq("week_start", week).maybeSingle();
    if (data || !create) return data as any;
    const { data: made, error } = await sb.from("schedule_weeks")
      .insert({ store, week_start: week, updated_by: viewer.name }).select("*").single();
    if (error) {   // two tabs racing to create it: read the winner
      const { data: again } = await sb.from("schedule_weeks").select("*").eq("store", store).eq("week_start", week).maybeSingle();
      return again as any;
    }
    return made as any;
  }
  async function replaceShifts(w: any, list: ShiftIn[], roster: Map<string, Person>) {
    const del = await sb.from("schedule_shifts").delete().eq("week_id", w.id);
    if (del.error) return del.error.message;
    if (list.length) {
      const rows = list.map((s) => ({ ...s, week_id: w.id, name: roster.get(s.user_id)?.name || "" }));
      const ins = await sb.from("schedule_shifts").insert(rows);
      if (ins.error) return ins.error.message;
    }
    await sb.from("schedule_weeks").update({
      updated_at: now, updated_by: viewer.name,
      changed_since_publish: w.status === "published" ? true : false,
    }).eq("id", w.id);
    return null;
  }

  if (action === "save") {
    const roster = new Map((await loadRoster(sb)).map((p) => [p.id, p]));
    const { ok, error } = cleanShifts(b.shifts, week, roster);
    if (error) return json({ success: false, error }, 400);
    const w = await weekRow(true);
    if (!w) return json({ success: false, error: "Couldn't open that week." }, 500);
    // A save from a tab that loaded an older copy would wipe someone else's
    // edits. The browser sends the updated_at it loaded; refuse if it moved.
    if (b.base_updated_at && w.updated_at && String(b.base_updated_at) !== String(w.updated_at) && w.updated_by !== viewer.name) {
      return json({ success: false, conflict: true, error: `${w.updated_by || "Someone"} changed this week while you had it open. Reload to see their changes.` }, 409);
    }
    const err = await replaceShifts(w, ok, roster);
    if (err) return json({ success: false, error: err }, 500);
    const { data: fresh } = await sb.from("schedule_weeks").select("updated_at, status, changed_since_publish").eq("id", w.id).single();
    if (w.status === "published") await broadcastChange(store);
    return json({ success: true, week: fresh });
  }

  if (action === "copy_week") {
    if (!isDate(b.from_week)) return json({ success: false, error: "Copy from which week?" }, 400);
    const from = mondayOf(String(b.from_week));
    if (from === week) return json({ success: false, error: "That's the same week." }, 400);
    const { data: src } = await sb.from("schedule_weeks").select("id").eq("store", store).eq("week_start", from).maybeSingle();
    if (!src) return json({ success: false, error: "There's nothing on that week to copy." }, 404);
    const { data: srcShifts } = await sb.from("schedule_shifts").select("user_id, day, kind, start_min, end_min, break_min, note").eq("week_id", (src as any).id);
    const shiftDays = Math.round((Date.parse(week) - Date.parse(from)) / 86400000);
    const roster = new Map((await loadRoster(sb)).map((p) => [p.id, p]));
    // Only people still on the roster come across; PTO and notes don't —
    // last week's time off isn't this week's.
    const moved = (srcShifts || []).filter((s: any) => roster.has(String(s.user_id)) && s.kind !== "pto")
      .map((s: any) => ({ ...s, day: addDays(s.day, shiftDays), note: null }));
    const { ok, error } = cleanShifts(moved, week, roster);
    if (error) return json({ success: false, error }, 400);
    const w = await weekRow(true);
    const err = await replaceShifts(w, ok, roster);
    if (err) return json({ success: false, error: err }, 500);
    if (w.status === "published") await broadcastChange(store);
    return json({ success: true, copied: ok.length });
  }

  if (action === "publish") {
    const w = await weekRow(false);
    if (!w) return json({ success: false, error: "Build the week before publishing it." }, 400);
    const { data: onWeek } = await sb.from("schedule_shifts").select("day, start_min, end_min").eq("week_id", w.id).eq("kind", "shift");
    if (!(onWeek || []).length) return json({ success: false, error: "This week has no shifts on it yet." }, 400);
    // The staffing gate (Ethan, 2026-12-03): the browser greys Publish out, and this
    // is the same test where it can't be skipped. Never a flag-and-continue.
    const gaps = coverageGaps(onWeek || [], week);
    if (gaps.length) return json({ success: false, error: "Not enough coverage to publish: " + gaps.join("; ") + "." }, 400);
    const { error } = await sb.from("schedule_weeks").update({
      status: "published", published_at: now, published_by_id: viewer.id, published_by: viewer.name,
      changed_since_publish: false, note: clip(b.note, 300),
      publish_count: (Number(w.publish_count) || 0) + 1,
    }).eq("id", w.id);
    if (error) return json({ success: false, error: error.message }, 500);
    await broadcastChange(store);
    return json({ success: true, published_at: now });
  }

  if (action === "unpublish") {
    const w = await weekRow(false);
    if (!w) return json({ success: false, error: "That week doesn't exist." }, 404);
    await sb.from("schedule_weeks").update({ status: "draft", changed_since_publish: false, updated_at: now, updated_by: viewer.name }).eq("id", w.id);
    await broadcastChange(store);
    return json({ success: true });
  }

  if (action === "clear") {
    const w = await weekRow(false);
    if (!w) return json({ success: true });
    if (w.status === "published") return json({ success: false, error: "Move the week back to draft before clearing it." }, 400);
    await sb.from("schedule_shifts").delete().eq("week_id", w.id);
    await sb.from("schedule_weeks").update({ updated_at: now, updated_by: viewer.name }).eq("id", w.id);
    return json({ success: true });
  }

  return json({ success: false, error: `Unknown action "${action}".` }, 400);
});

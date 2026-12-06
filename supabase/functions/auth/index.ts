import "jsr:@supabase/functions-js/edge-runtime.d.ts";
import { createClient } from "jsr:@supabase/supabase-js@2";

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
};

// Today in STORE time. The edge runtime is UTC, so a naive new Date() would
// stamp a hire date one day early for anyone added after 7pm Central.
function centralToday(): string {
  return new Date().toLocaleDateString("en-CA", { timeZone: "America/Chicago" });
}

function json(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...corsHeaders, "Content-Type": "application/json" },
  });
}

// =====================================================================
// SIGN-IN, ROSTER AND SAVE — ALL CHECKED HERE (2026-12-05 security review)
// =====================================================================
// Until this change a plain GET returned every person's name AND PIN, the
// browser matched the typed PIN against that list itself, and a POST of any
// array replaced the whole users table with no question asked of the caller.
// The repo is public, so the address and the anon key were too: anyone could
// read the DM's and CEO's PINs, or wipe the roster and add themselves as CEO.
// The deployed v46 was checked and had both holes.
//
// Now every call is a POST with a JSON body { action, pin, ... }, sent as
// text/plain so the browser makes no preflight (the same reason the save was
// already text/plain):
//
//   login   { pin }          → { user } for that ONE person, or 401. Wrong
//                              PINs are counted per address (auth_failures,
//                              migration 0230); past LIMIT in WINDOW_MIN the
//                              address gets 429 until the window clears.
//   roster  { pin }          → { users } WITHOUT pins, for any signed-in
//                              person (test accounts included — every picker
//                              and roster in the browser reads this). Holders
//                              of User Permissions also get pins and the
//                              test_users list, because that modal edits them.
//   save    { pin, users }   → the old full replace, only for a real person
//                              holding User Permissions.
//
// A bare GET, or a POST of a bare array (the old save), is refused with a
// message to reload: that is an open tab still running the old speeks.js.
//
// User Permissions is the Feature Access key `tool-user-permissions`, so the
// server follows the same switches as the Tools menu button — no role list of
// its own (see "Tools work for any role"). Keep DEFAULTS in step with that
// key's `def` in FEATURE_CATALOG (speeks.js).
const MANAGE_KEY = "tool-user-permissions";
const MANAGE_DEFAULTS = ["district-manager", "ceo", "owner-manager"];

// Ten wrong PINs per address per 15 minutes. A store's PCs share an address,
// so this has to leave room for a busy morning of fat-fingered PINs; it is
// there to stop 10,000 guesses, not a few mistakes.
const LIMIT = 10;
const WINDOW_MIN = 15;

const ROSTER_COLS = "name, store, role, onboarded_at, employment_type, can_float, hire_date, weekly_hours, days_per_week";

// Same normalisation as the browser's role classes and the projects function.
const roleSlug = (role: string) =>
  String(role || "").toLowerCase().trim().replace(/[^a-z0-9\s]/g, "").replace(/\s+/g, "-");
const lc = (v: unknown) => String(v ?? "").toLowerCase().trim();

type Person = { name: string; store: string; role: string; onboarded_at?: string | null; is_test: boolean };

// A real PIN always wins over a test account's (the save refuses a clash, but
// the order is kept the same as the browser's old check regardless).
async function whoIs(sb: ReturnType<typeof createClient>, pin: string): Promise<Person | null> {
  if (!/^\d{4}$/.test(pin)) return null;
  const { data: u } = await sb.from("users").select("name, store, role, onboarded_at").eq("pin", pin).limit(1).maybeSingle();
  if (u) return { ...(u as any), is_test: false };
  const { data: t } = await sb.from("test_users").select("name, store, role").eq("pin", pin).limit(1).maybeSingle();
  if (t) return { ...(t as any), onboarded_at: null, is_test: true };
  return null;
}

async function canManage(sb: ReturnType<typeof createClient>, p: Person): Promise<boolean> {
  if (p.is_test) return false;   // a test account never sees or edits real PINs
  const { data } = await sb.from("feature_overrides")
    .select("subject_type, subject, enabled")
    .eq("feature_key", MANAGE_KEY);
  const rows = data || [];
  const u = rows.find((r: any) => lc(r.subject_type) === "user" && lc(r.subject) === lc(p.name));
  if (u) return !!(u as any).enabled;
  const slug = roleSlug(p.role);
  const r = rows.find((r: any) => lc(r.subject_type) === "role" && lc(r.subject) === slug);
  if (r) return !!(r as any).enabled;
  return MANAGE_DEFAULTS.includes(slug);
}

// The caller's address as Supabase's edge proxy reports it: the first entry
// of x-forwarded-for. Anything missing collapses to one shared bucket, which
// errs towards limiting rather than letting a caller skip the count.
function clientIp(req: Request): string {
  const xff = req.headers.get("x-forwarded-for") || "";
  return (xff.split(",")[0] || req.headers.get("cf-connecting-ip") || "unknown").trim().slice(0, 64);
}

async function tooManyFailures(sb: ReturnType<typeof createClient>, ip: string): Promise<boolean> {
  const since = new Date(Date.now() - WINDOW_MIN * 60_000).toISOString();
  const { count } = await sb.from("auth_failures").select("id", { count: "exact", head: true })
    .eq("ip", ip).gte("at", since);
  return (count || 0) >= LIMIT;
}

async function recordFailure(sb: ReturnType<typeof createClient>, ip: string) {
  await sb.from("auth_failures").insert({ ip });
  // Housekeeping instead of a cron: nothing older than a day is ever read.
  await sb.from("auth_failures").delete().lt("at", new Date(Date.now() - 86_400_000).toISOString());
}

Deno.serve(async (req: Request) => {
  if (req.method === "OPTIONS") {
    return new Response("ok", { headers: corsHeaders });
  }

  const supabase = createClient(
    Deno.env.get("SUPABASE_URL")!,
    Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!
  );

  const RELOAD = "SPEEKSNET has been updated — reload the page and sign in again.";

  if (req.method === "GET") return json({ error: RELOAD }, 410);

  if (req.method === "POST") {
    let body: any;
    try {
      body = JSON.parse(await req.text());
    } catch {
      return json({ error: "Invalid JSON" }, 400);
    }
    if (Array.isArray(body)) return json({ error: RELOAD }, 410);
    const action = String(body?.action || "");
    const pin = String(body?.pin ?? "").trim();
    const ip = clientIp(req);

    // Every action is a PIN check, so every action counts towards the limit —
    // otherwise roster/save would be a way to guess PINs around it.
    if (await tooManyFailures(supabase, ip)) {
      return json({ error: `Too many wrong PINs from this location. Try again in ${WINDOW_MIN} minutes.` }, 429);
    }
    const me = await whoIs(supabase, pin);
    if (!me) {
      await recordFailure(supabase, ip);
      return json({ error: "Incorrect PIN." }, 401);
    }

    if (action === "login") {
      return json({ user: { name: me.name, store: me.store, role: me.role, onboarded_at: me.onboarded_at ?? null, is_test: me.is_test } });
    }

    if (action === "roster") {
      const manager = await canManage(supabase, me);
      const { data, error } = await supabase.from("users")
        .select(manager ? `${ROSTER_COLS}, pin` : ROSTER_COLS).order("name");
      if (error) return json({ error: error.message }, 500);
      // TEST ACCOUNTS (migration 0160) ride in a list of their own, and only
      // to the User Permissions modal now — the PIN check is the server's.
      let test_users: any[] = [];
      if (manager) {
        const { data: tests } = await supabase.from("test_users").select("name, pin, store, role").order("pin");
        test_users = (tests || []).map((t: any) => ({ ...t, is_test: true }));
      }
      return json({ users: data || [], test_users, can_manage: manager });
    }

    if (action !== "save") return json({ error: "Unknown action" }, 400);
    if (!(await canManage(supabase, me))) {
      return json({ error: "User Permissions isn't switched on for you." }, 403);
    }
    const users: Array<Record<string, unknown>> = body.users;
    if (!Array.isArray(users)) return json({ error: "Expected users array" }, 400);
    // An empty list would delete everyone, the person saving included.
    if (users.length === 0) return json({ error: "Refusing to save an empty roster." }, 400);

    // A test account's PIN is never a real person's: the PIN check would find
    // the real person first, and the test account would silently stop working.
    const { data: testPins } = await supabase.from("test_users").select("pin");
    const taken = new Set((testPins || []).map((t: any) => String(t.pin)));
    const clash = users.find((u: any) => taken.has(String(u.pin)));
    if (clash) return json({ error: `PIN ${clash.pin} belongs to a test account — pick another for ${clash.name}.` }, 400);

    // ⚠️ THIS IS A FULL REPLACE: every user row is deleted and reinserted from
    // the posted list. Any column the payload does not carry is therefore LOST
    // unless it is explicitly preserved below.
    //
    // That is not theoretical. onboarded_at needed rescuing when it was added,
    // and when employment_type / can_float / hire_date arrived with the listing
    // capacity model they were NOT preserved — so the first save from the User
    // Permissions modal would have quietly put every part-timer back on 40
    // hours, un-floated the floater, and wiped the new-hire ramp, moving every
    // store's listing goal with no error anywhere.
    //
    // It happened AGAIN on 2026-09-17: weekly_hours / days_per_week landed in
    // the table (migration 0091) before this function knew about them, and the
    // next Permissions save nulled both columns for every user inside the hour.
    //
    // If you add a column to users, add it here too, or the modal will eat it.
    const today = centralToday();
    const { data: existing } = await supabase
      .from("users")
      .select("id, pin, onboarded_at, employment_type, can_float, hire_date, weekly_hours, days_per_week");

    const prev = new Map<string, any>();
    (existing || []).forEach((u: any) => prev.set(String(u.pin), u));

    const nowIso = new Date().toISOString();
    const usedIds = new Set<string>();
    const rows = users.map((u: any) => {
      const pin = String(u.pin);
      const was = prev.get(pin);

      // The modal offers one control — Full-time / Part-time / Floater — because
      // those are the three things that set a person's weekly hours. It arrives
      // as employment_type + can_float. When the payload omits them (an older
      // cached client), keep what the row already had.
      const employment_type = typeof u.employment_type === "string"
        ? (u.employment_type === "part_time" ? "part_time" : "full_time")
        : (was?.employment_type ?? "full_time");
      const can_float = typeof u.can_float === "boolean"
        ? u.can_float
        : (was?.can_float ?? false);

      // Hours and days present, per person (migration 0091). NULL means "use the
      // default for this employment type", which is what all but the exceptions
      // run on — so the modal sends null for a blank box rather than a zero, and
      // a zero would be a real answer meaning "no hours".
      //
      // Same preservation rule as everything else here: an older cached client
      // that omits the keys entirely keeps whatever the row already had. Without
      // that, one save from a stale tab would put every part-timer back on the
      // type default and move their store's listing goal with no error anywhere.
      const numOrNull = (v: unknown, prior: number | null) => {
        if (v === undefined) return prior;
        if (v === null || v === "") return null;
        const n = Number(v);
        return Number.isFinite(n) && n > 0 ? Math.round(n) : null;
      };
      const weekly_hours = numOrNull(u.weekly_hours, was?.weekly_hours ?? null);
      const days_per_week = numOrNull(u.days_per_week, was?.days_per_week ?? null);

      // A brand-new PIN is stamped with today, which starts the two-week
      // new-hire ramp automatically — nobody has to remember to set it. An
      // existing person keeps their date unless the modal explicitly changes it,
      // so re-saving the list can never restart someone's ramp.
      const hire_date = (u.hire_date !== undefined && u.hire_date !== "")
        ? u.hire_date
        : (was ? (was.hire_date ?? null) : today);

      // Announcement catch-up point — see migration 0017. Same rule: existing
      // users keep theirs, a new PIN starts caught up.
      const onboarded_at = was ? was.onboarded_at : nowIso;

      // THE ID SURVIVES THE SAVE (2026-11-17). Until now every save handed every
      // person a fresh users.id, which was harmless only because nothing stored
      // one. Projects does (migration 0186: who asked, who is involved), so a
      // person keeps their id for as long as they keep their PIN — matched the
      // same way as everything above. Always sent, never left to the column
      // default: a batch insert names every column any row carries, and a row
      // without the key would be sent a null id rather than a generated one.
      //
      // Each old id is handed out ONCE: two people posted with the same PIN
      // would otherwise both get it, the insert would fail on the primary key —
      // and the delete below runs before that insert, so the failure would leave
      // an empty roster.
      const id = (was?.id && !usedIds.has(was.id)) ? was.id : crypto.randomUUID();
      usedIds.add(id);

      return {
        id,
        name: u.name,
        pin: u.pin,
        store: u.store,
        role: u.role,
        onboarded_at,
        employment_type,
        can_float,
        hire_date,
        weekly_hours,
        days_per_week,
      };
    });

    // Full replace: delete all users, insert fresh list
    await supabase.from("users").delete().neq("pin", "");

    if (rows.length > 0) {
      const { error: insertError } = await supabase.from("users").insert(rows);
      if (insertError) return json({ error: insertError.message }, 500);
    }

    return json({ success: true });
  }

  return new Response("Method Not Allowed", { status: 405, headers: corsHeaders });
});

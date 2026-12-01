import "jsr:@supabase/functions-js/edge-runtime.d.ts";
import { createClient } from "jsr:@supabase/supabase-js@2";

// ============================================================================
// DEV-TICKETS — the Development tracker's tickets (migration 0188).
// Plan: docs/plans/dev-tracker-HANDOFF.md (Phase 1). The page that uses this is
// Phase 3 (dev.html, behind a green header button right of the settings cog).
// ----------------------------------------------------------------------------
//   GET   + x-user-pin                       everything the tracker shows: tickets,
//                                            comments, history, links, releases,
//                                            the type/area lists, the roster
//   POST  + x-user-pin  {action, id?, ...}   one change, see ACTIONS below
//
// WHO (D2): dev access is a per-person Feature Access switch, not a role.
//   dev-tracker          see and work tickets       default: nobody — granted
//                                                   per person (Nick, Ethan; 0188)
//   dev-release-publish  ship a release (Phase 6)   default: nobody — Q3 open
// Resolved here exactly as the browser resolves them (user override > role
// override > built-in default) — the Projects pattern. The DEFAULTS below MUST
// match the FEATURE_CATALOG entries in speeks.js.
//
// Every name written comes from the PIN, never from the request body.
//
// A TEST ACCOUNT (0160) can read if its name or role has been granted
// dev-tracker; any write finds no users row and is refused.
//
// THE PIPELINE (0205, 2026-11-24 — docs/DEVELOPMENT-WORKFLOW.md):
//   Backlog → a branch → pre-release (the next update) → live.
//   GET adds `pipeline`: the live version, and the next update — its size,
//   title, and the version each size would give. The version is never typed:
//   it is the live one bumped by the size.
//   to_branch   {ids, branch|null}  put tickets on a branch (→ In progress), or
//                                   back in the Backlog with null. Not once
//                                   merged: a merge is what moves a ticket on.
//   branch_done {id, done}          tick a ticket done on its branch
//   set_next    {size?, title?}     the next update's size / title
// Every branch change writes a 'branch' history row whose time github-webhook
// reads on a merge: only tickets that were on the branch when it merged move.
//
// CLAUDE (0209, docs/DEVELOPMENT-WORKFLOW.md): the dev-mcp function calls this
// one AS a person — service-role bearer + x-act-as: <users.id> — after checking
// that person's own connector key. Same rules, same Feature Access check; what
// it writes is signed "Claude, for <first name>" and stays so on every read.
//   mcp_keys / mcp_key_create {label} / mcp_key_revoke {key_id}
//                                   a person's own keys — PIN only, never via
//                                   Claude. A new key is returned ONCE.
// ============================================================================

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type, x-user-pin",
  "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
};

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { ...corsHeaders, "Content-Type": "application/json" },
  });

// Built-in defaults, by role slug. Keep in step with FEATURE_CATALOG.
const DEFAULTS: Record<string, string[]> = {
  "dev-tracker": [],
  "dev-release-publish": [],
};

const STATUSES = ["triage", "backlog", "in_progress", "in_review", "on_prerelease", "done", "wont_do"];
const CLOSED = ["done", "wont_do"];
// No priority (Nick, 2026-11-25, and again 2026-12-01: "I dont want priority on
// any tickets"). Nothing here reads or writes dev_tickets.priority any more.
const STORES = ["OVL", "LEE", "WSP", "MPL", "BAL", "CORP"];

// PostgREST answers at most 1,000 rows a request and cuts the rest silently.
// Pages through on the query's own (stable) order until a short page.
async function fetchAll(q: () => any, page = 1000): Promise<{ data: any[] | null; error: any }> {
  const out: any[] = [];
  for (let from = 0; ; from += page) {
    const { data, error } = await q().range(from, from + page - 1);
    if (error) return { data: null, error };
    out.push(...(data || []));
    if (!data || data.length < page) return { data: out, error: null };
  }
}

const roleSlug = (role: string) =>
  String(role || "").toLowerCase().trim().replace(/[^a-z0-9\s]/g, "").replace(/\s+/g, "-");
const lc = (v: unknown) => String(v ?? "").toLowerCase().trim();

type Sb = ReturnType<typeof createClient>;
type Viewer = { id: string | null; name: string; role: string; store: string; test: boolean };
type Person = { id: string; name: string; store: string; role: string };
type Ref = { id: string | null; name: string };

// One read of the overrides answers the question for anybody: the viewer now,
// and every person on the roster (who can be assigned a ticket).
async function accessResolver(sb: Sb) {
  const { data } = await sb.from("feature_overrides")
    .select("feature_key, subject_type, subject, enabled")
    .in("feature_key", Object.keys(DEFAULTS));
  return (key: string, name: string, role: string) => {
    const rows = (data || []).filter((r: any) => r.feature_key === key);
    const u = rows.find((r: any) => lc(r.subject_type) === "user" && lc(r.subject) === lc(name));
    if (u) return !!u.enabled;
    const r = rows.find((r: any) => lc(r.subject_type) === "role" && lc(r.subject) === roleSlug(role));
    if (r) return !!r.enabled;
    return DEFAULTS[key].includes(roleSlug(role));
  };
}

// Realtime ping: open trackers re-fetch through this function. No row data
// travels over realtime. Best-effort; never fails the write.
async function broadcastChange() {
  try {
    const url = Deno.env.get("SUPABASE_URL")!;
    const key = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;
    await fetch(`${url}/realtime/v1/api/broadcast`, {
      method: "POST",
      headers: { "Content-Type": "application/json", apikey: key, Authorization: `Bearer ${key}` },
      body: JSON.stringify({ messages: [{ topic: "speeks-notify", event: "changed", payload: { tool: "dev-tickets", store: null, ts: Date.now() } }] }),
    });
  } catch (_) { /* best-effort */ }
}

// ---- input cleaning -------------------------------------------------------
const clip = (v: unknown, max: number) => {
  const s = String(v ?? "").replace(/\r\n/g, "\n").trim();
  return s ? s.slice(0, max) : null;
};
// A date input's 'YYYY-MM-DD', or null. Anything else is a mistake, not a date.
const day = (v: unknown) => {
  const s = String(v ?? "").trim();
  return /^\d{4}-\d{2}-\d{2}$/.test(s) && !isNaN(Date.parse(s)) ? s : null;
};
const storeList = (v: unknown) =>
  [...new Set((Array.isArray(v) ? v : []).map((s) => String(s).toUpperCase().trim()).filter((s) => STORES.includes(s)))];

// ---- Claude (dev-mcp, 0209) ---------------------------------------------------
// What Claude writes is signed "Claude, for <first name>".
const CLAUDE_RE = /^Claude, for /;
function secretEquals(a: string, b: string): boolean {
  if (!a || !b || a.length !== b.length) return false;
  let d = 0;
  for (let i = 0; i < a.length; i++) d |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return d === 0;
}
// A connector key: "sndev_" + 32 random bytes, base64url. Only its SHA-256 is kept.
function newKey(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(32));
  let s = "";
  for (const x of bytes) s += String.fromCharCode(x);
  return "sndev_" + btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}
async function sha256Hex(s: string): Promise<string> {
  const d = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(s));
  return Array.from(new Uint8Array(d)).map((x) => x.toString(16).padStart(2, "0")).join("");
}
const MAX_KEYS = 5;

// ---- the pipeline ----------------------------------------------------------
const SIZES = ["minor", "major", "overhaul"];
// Open = still in the Backlog or on a branch; anything past that moved on by a merge.
const OPEN = ["triage", "backlog", "in_progress", "in_review"];
// A git branch name we'll store: no spaces, no "..", not a base branch.
const branchName = (v: unknown) => {
  const s = String(v ?? "").trim();
  if (!s || s.length > 120 || !/^[A-Za-z0-9._\/-]+$/.test(s) || s.includes("..") || s.startsWith("/") || s.endsWith("/")) return null;
  return s === "main" || s === "pre-release" ? null : s;
};
// "v3.12.3" / "3.12" → [3,12,3]; anything else (v2.1.1_Bug_Fix, v.0.9.0) → null.
const parseVersion = (v: unknown): number[] | null => {
  const m = String(v ?? "").trim().match(/^v?(\d+)\.(\d+)(?:\.(\d+))?$/);
  return m ? [Number(m[1]), Number(m[2]), Number(m[3] || 0)] : null;
};
const bump = (v: number[], size: string) =>
  size === "overhaul" ? `v${v[0] + 1}.0.0` : size === "major" ? `v${v[0]}.${v[1] + 1}.0` : `v${v[0]}.${v[1]}.${v[2] + 1}`;

// What's live (the newest published release with a real version) and the next
// update, made if it isn't there (straight after a Go live it isn't).
async function pipeline(sb: Sb, releases: any[]) {
  const live = releases
    .filter((r) => r.status === "published" && parseVersion(r.version) && r.published_at)
    .sort((a, b) => Date.parse(b.published_at) - Date.parse(a.published_at))[0] || null;
  let next = releases.find((r) => r.status === "in_progress") || null;
  if (!next) {
    const { data: rid } = await sb.rpc("dev_next_release");
    if (rid) ({ data: next } = await sb.from("dev_releases").select("*").eq("id", Number(rid)).maybeSingle());
  }
  const lv = parseVersion(live?.version) || [0, 0, 0];
  const size = SIZES.includes(String(next?.size)) ? String(next.size) : "minor";
  return {
    live: live ? { id: live.id, version: live.version, title: live.title, published_at: live.published_at } : null,
    next: next ? {
      id: next.id, size, title: String(next.title || ""),
      version: bump(lv, size),
      versions: Object.fromEntries(SIZES.map((s) => [s, bump(lv, s)])),
      needs_title: size !== "minor",
    } : null,
  };
}

// The roster, without the shop-floor board accounts (role 'store'); test
// accounts live in test_users and are never here.
async function loadPeople(sb: Sb): Promise<Person[]> {
  const { data } = await sb.from("users").select("id, name, store, role").order("name");
  return (data || [])
    .filter((r: any) => lc(r.role) !== "store")
    .map((r: any) => ({ id: String(r.id), name: String(r.name || "").trim(), store: String(r.store || ""), role: String(r.role || "") }));
}

Deno.serve(async (req: Request) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: corsHeaders });

  const sb = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!);

  // ---- who is asking ----
  // CLAUDE (dev-mcp, 0209): server to server, the service-role key as the
  // bearer and x-act-as = the users.id its connector key belongs to. Only an
  // edge function holds that key. Everything below then runs exactly as for
  // that person — same Feature Access check — but every name it WRITES is
  // "Claude, for <first name>", so the history says who asked and who did it.
  const actAs = req.headers.get("x-act-as") || "";
  const viaClaude = !!actAs && secretEquals((req.headers.get("authorization") || "").replace(/^Bearer\s+/i, ""), Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") || "");
  if (actAs && !viaClaude) return json({ success: false, error: "Not allowed." }, 401);
  let u: any = null;
  let test = false;
  if (viaClaude) {
    ({ data: u } = await sb.from("users").select("id, name, role, store").eq("id", actAs).maybeSingle());
    if (!u) return json({ success: false, error: "That connector key belongs to someone no longer on the roster (a PIN change gives a person a new id) — make a new key in the suite." }, 401);
  } else {
    const pin = req.headers.get("x-user-pin") || "";
    if (!pin) return json({ success: false, error: "Sign in again — your session has no PIN." }, 401);
    ({ data: u } = await sb.from("users").select("id, name, role, store").eq("pin", pin).maybeSingle());
    if (!u && req.method === "GET") {
      ({ data: u } = await sb.from("test_users").select("name, role, store").eq("pin", pin).maybeSingle());
      test = !!u;
    }
    if (!u) return json({ success: false, error: "That PIN isn't recognised." }, 401);
  }
  const viewer: Viewer = { id: (u as any).id ? String((u as any).id) : null, name: String(u.name || "").trim(), role: String(u.role || ""), store: String(u.store || ""), test };
  const allowed = await accessResolver(sb);
  const can = {
    dev: allowed("dev-tracker", viewer.name, viewer.role),
    publish: allowed("dev-release-publish", viewer.name, viewer.role),
  };
  if (!can.dev) return json({ success: false, error: "The development tracker isn't switched on for you." }, 403);

  const people = await loadPeople(sb);
  const byId = new Map(people.map((p) => [p.id, p]));
  // Who can be given a ticket: anyone who holds dev-tracker. Assigning work to
  // someone who can't open the tracker hands them something they can't see.
  const devs = people.filter((p) => allowed("dev-tracker", p.name, p.role));
  // The CURRENT name for anyone still on the roster, so a rename follows them —
  // except what Claude wrote, which keeps saying it was Claude.
  const nameOf = (id: unknown, stored: unknown) =>
    CLAUDE_RE.test(String(stored ?? "")) ? String(stored) : (id && byId.get(String(id))?.name) || String(stored ?? "");

  // ---- read ----
  if (req.method === "GET") {
    // The growing tables are PAGED (fetchAll): PostgREST stops at 1,000 rows and
    // says nothing — history was at 805 rows on 2026-12-01, and past 1,000 every
    // new event would have vanished from the suite and the connector. The id is
    // a tie-break, so pages never overlap or skip.
    const [t, c, e, l, r, ty, ar, br, pp] = await Promise.all([
      fetchAll(() => sb.from("dev_tickets").select("*").order("id", { ascending: false })),
      fetchAll(() => sb.from("dev_ticket_comments").select("*").order("created_at", { ascending: true }).order("id")),
      fetchAll(() => sb.from("dev_ticket_events").select("*").order("created_at", { ascending: true }).order("id")),
      fetchAll(() => sb.from("dev_ticket_links").select("*").order("created_at", { ascending: true }).order("id")),
      fetchAll(() => sb.from("dev_releases").select("*").order("created_at", { ascending: false }).order("id")),
      sb.from("dev_ticket_types").select("*").order("sort"),
      sb.from("dev_ticket_areas").select("*").order("sort"),
      // Phase 5: the Branches tab's cache, kept by github-webhook (0193).
      sb.from("github_branches").select("*").order("name"),
      // 0210: merged into pre-release, not yet on main — the patch notes.
      sb.from("dev_prerelease_prs").select("pr_number, title, head, author, url, merged_at").is("shipped_at", null).order("merged_at"),
    ]);
    const err = [t, c, e, l, r, ty, ar, br, pp].find((x) => x.error)?.error;
    if (err) return json({ success: false, error: err.message }, 500);
    // Attachments (0191) are paths in the private idea-attachments bucket; each
    // read signs a link good for a few hours — long enough to open it from a
    // ticket left open on screen, short enough that a copied link dies.
    const paths = (t.data || []).flatMap((x: any) => (Array.isArray(x.attachments) ? x.attachments : []).map((a: any) => String(a?.path || ""))).filter(Boolean);
    const signedUrl = new Map<string, string>();
    if (paths.length) {
      const { data: s } = await sb.storage.from("idea-attachments").createSignedUrls(paths, 60 * 60 * 6);
      (s || []).forEach((x: any) => { if (x.path && x.signedUrl) signedUrl.set(x.path, x.signedUrl); });
    }
    return json({
      success: true,
      me: { id: viewer.id, name: viewer.name, role: viewer.role, test },
      can,
      pipeline: await pipeline(sb, r.data || []),
      tickets: (t.data || []).map((x: any) => ({
        ...x,
        assignee_name: x.assignee_id ? nameOf(x.assignee_id, x.assignee_name) : x.assignee_name,
        reporter_name: nameOf(x.reporter_id, x.reporter_name),
        attachments: (Array.isArray(x.attachments) ? x.attachments : []).map((a: any) => ({ name: a?.name, size: a?.size, type: a?.type, url: signedUrl.get(String(a?.path || "")) || null })),
      })),
      comments: (c.data || []).map((x: any) => ({ ...x, author_name: nameOf(x.author_id, x.author_name) })),
      events: e.data || [],
      links: l.data || [],
      releases: r.data || [],
      types: ty.data || [],
      areas: ar.data || [],
      branches: br.data || [],
      prerelease_prs: pp.data || [],
      // id, name, store and role only — never a PIN.
      devs: devs.map((p) => ({ id: p.id, name: p.name, store: p.store, role: p.role })),
    });
  }

  if (req.method !== "POST") return json({ success: false, error: "Method not allowed" }, 405);

  let b: any;
  try { b = await req.json(); } catch { return json({ success: false, error: "Invalid JSON" }, 400); }
  const action = String(b.action || "");
  const now = new Date().toISOString();
  const me: Ref = { id: viewer.id, name: viaClaude ? `Claude, for ${viewer.name.split(/\s+/)[0] || viewer.name}` : viewer.name };

  // Writes need a real person: a test account never gets this far on a POST
  // (no users row), but be explicit about it.
  if (!viewer.id) return json({ success: false, error: "Test accounts can't change tickets." }, 403);

  const event = (ticket_id: number, kind: string, extra: Record<string, unknown> = {}) =>
    sb.from("dev_ticket_events").insert({ ticket_id, kind, actor_name: me.name, actor_id: me.id, ...extra });

  // type / area / release: the lookup row must exist and be in use. Devs may
  // use dev-only types; the Phase 3 intake form for everyone else may not.
  async function checkType(key: unknown) {
    const { data } = await sb.from("dev_ticket_types").select("key, active").eq("key", String(key ?? "")).maybeSingle();
    return data && data.active ? data.key as string : null;
  }
  async function checkArea(key: unknown) {
    if (key === null || key === undefined || key === "") return { ok: true, value: null };
    const { data } = await sb.from("dev_ticket_areas").select("key, active").eq("key", String(key)).maybeSingle();
    return data && data.active ? { ok: true, value: data.key as string } : { ok: false, value: null };
  }
  async function checkRelease(id: unknown) {
    if (id === null || id === undefined || id === "") return { ok: true, value: null };
    const { data } = await sb.from("dev_releases").select("id").eq("id", Number(id)).maybeSingle();
    return data ? { ok: true, value: data.id as number } : { ok: false, value: null };
  }
  function assignee(id: unknown): { ok: boolean; ref: Ref | null } {
    if (id === null || id === undefined || id === "") return { ok: true, ref: null };
    const p = devs.find((d) => d.id === String(id));
    return p ? { ok: true, ref: { id: p.id, name: p.name } } : { ok: false, ref: null };
  }

  // ---- Claude connector keys (0209): a person, with their PIN, only ----
  // Never through the connector itself: a key can't make or list keys.
  if (action === "mcp_keys" || action === "mcp_key_create" || action === "mcp_key_revoke") {
    if (viaClaude) return json({ success: false, error: "Keys are managed in the suite, not through Claude." }, 403);
    const mine = async () => {
      const { data } = await sb.from("dev_mcp_keys").select("id, label, hint, created_at, last_used_at, revoked_at")
        .eq("user_id", me.id).order("created_at", { ascending: false });
      return data || [];
    };
    if (action === "mcp_key_create") {
      const active = (await mine()).filter((k: any) => !k.revoked_at).length;
      if (active >= MAX_KEYS) return json({ success: false, error: `You have ${MAX_KEYS} keys already — revoke one first.` }, 409);
      const key = newKey();
      const { error } = await sb.from("dev_mcp_keys").insert({
        user_id: me.id, user_name: me.name, label: clip(b.label, 60) || "", secret_hash: await sha256Hex(key), hint: key.slice(-4),
      });
      if (error) return json({ success: false, error: error.message }, 500);
      // The only time the key itself leaves the server.
      return json({ success: true, key, keys: await mine() });
    }
    if (action === "mcp_key_revoke") {
      const kid = Number(b.key_id);
      const { data: row, error } = await sb.from("dev_mcp_keys").update({ revoked_at: now })
        .eq("id", kid).eq("user_id", me.id).is("revoked_at", null).select("id").maybeSingle();
      if (error) return json({ success: false, error: error.message }, 500);
      if (!row) return json({ success: false, error: "That key is already revoked, or isn't yours." }, 404);
    }
    return json({ success: true, keys: await mine() });
  }

  // ---- the pipeline ----

  // The next update's size and title. Planning, so any dev may; Go live is
  // what needs dev-release-publish.
  if (action === "set_next") {
    const { data: rid } = await sb.rpc("dev_next_release");
    if (!rid) return json({ success: false, error: "Couldn't find the next update." }, 500);
    const patch: Record<string, unknown> = { updated_at: now };
    if ("size" in b) {
      if (!SIZES.includes(String(b.size))) return json({ success: false, error: "Pick minor, major or overhaul." }, 400);
      patch.size = String(b.size);
    }
    if ("title" in b) patch.title = clip(b.title, 120) || "";
    const { data: row, error } = await sb.from("dev_releases").update(patch).eq("id", Number(rid)).eq("status", "in_progress").select().maybeSingle();
    if (error) return json({ success: false, error: error.message }, 500);
    if (!row) return json({ success: false, error: "The next update just went live — reload." }, 409);
    await broadcastChange();
    const { data: all } = await sb.from("dev_releases").select("*");
    return json({ success: true, release: row, pipeline: await pipeline(sb, all || []) });
  }

  // Tickets onto a branch (In progress), or back to the Backlog (branch null).
  if (action === "to_branch") {
    const ids = [...new Set((Array.isArray(b.ids) ? b.ids : [b.id]).map(Number).filter(Number.isInteger))];
    if (!ids.length) return json({ success: false, error: "Which tickets?" }, 400);
    // Back to the Backlog only when asked for in so many words (branch: null).
    if (!("branch" in b)) return json({ success: false, error: "Which branch? (branch: null takes them back to the Backlog.)" }, 400);
    const to = b.branch === null || b.branch === "" ? null : branchName(b.branch);
    if (b.branch && !to) return json({ success: false, error: "That isn't a branch name tickets can go on (main and pre-release can't carry tickets)." }, 400);
    const { data: rows, error: rErr } = await sb.from("dev_tickets").select("*").in("id", ids);
    if (rErr) return json({ success: false, error: rErr.message }, 500);
    const missing = ids.filter((i) => !(rows || []).some((r: any) => Number(r.id) === i));
    if (missing.length) return json({ success: false, error: `${missing.map((i) => "SN-" + i).join(", ")} doesn't exist.` }, 404);
    const closed = (rows || []).filter((r: any) => !OPEN.includes(r.status));
    if (closed.length) {
      const t = closed[0];
      const why = t.status === "on_prerelease" ? "is already merged into the next update" : t.status === "done" ? "is already live" : "is marked Won't do";
      return json({ success: false, error: `SN-${t.id} ${why} — it can't move to a branch.` }, 409);
    }
    const out: any[] = [];
    for (const t of rows || []) {
      if ((t.branch || null) === to) { out.push(t); continue; }
      const status = to ? (["triage", "backlog"].includes(t.status) ? "in_progress" : t.status) : "backlog";
      const { data: row, error } = await sb.from("dev_tickets").update({
        branch: to, branch_done: false, branch_done_at: null, status, closed_at: null, updated_at: now,
      }).eq("id", t.id).eq("updated_at", t.updated_at).select().maybeSingle();
      if (error) return json({ success: false, error: error.message }, 500);
      if (!row) return json({ success: false, error: `Someone changed SN-${t.id} at the same moment — reload and try again.` }, 409);
      // The 'branch' row's time is what a merge checks (see the header).
      await event(t.id, "branch", { from_value: t.branch || null, to_value: to, note: to ? `Put on ${to}` : `Taken off ${t.branch}` });
      if (status !== t.status) await event(t.id, "status", { from_value: t.status, to_value: status });
      out.push(row);
    }
    await broadcastChange();
    return json({ success: true, tickets: out });
  }

  // ---- create ----
  if (action === "create") {
    const title = clip(b.title, 200);
    if (!title) return json({ success: false, error: "Give the ticket a title." }, 400);
    const type = await checkType(b.type);
    if (!type) return json({ success: false, error: "Pick a type." }, 400);
    const area = await checkArea(b.area);
    if (!area.ok) return json({ success: false, error: "That area isn't on the list." }, 400);
    const rel = await checkRelease(b.release_id);
    if (!rel.ok) return json({ success: false, error: "That release no longer exists." }, 400);
    const who = assignee(b.assignee_id);
    if (!who.ok) return json({ success: false, error: "Tickets can only be assigned to someone with the development tracker." }, 400);
    // A dev creating a ticket has already triaged it, so it starts in the
    // backlog unless they say otherwise. (Phase 3's intake lands in triage.)
    // Straight onto a branch, if one was named (the connector's create + assign).
    const onBranch = b.branch ? branchName(b.branch) : null;
    if (b.branch && !onBranch) return json({ success: false, error: "That isn't a branch name tickets can go on." }, 400);
    // prerelease: true — the patch note for work that's ALREADY merged into
    // pre-release with no ticket (0210's "needs a patch note"): made straight
    // into the next update, on the branch that merged.
    const merged = b.prerelease === true;
    let nextId: number | null = null;
    if (merged) {
      const { data: rid } = await sb.rpc("dev_next_release");
      nextId = rid ? Number(rid) : null;
    }
    const status = merged ? "on_prerelease" : onBranch ? "in_progress" : ["triage", "backlog"].includes(String(b.status)) ? String(b.status) : "backlog";
    const { data: row, error } = await sb.from("dev_tickets").insert({
      branch: onBranch, ...(merged ? { branch_done: true, branch_done_at: now } : {}),
      title, description: clip(b.description, 20000) || "", type, area: area.value, status,
      assignee_id: who.ref?.id ?? null, assignee_name: who.ref?.name ?? null,
      reporter_id: me.id, reporter_name: me.name, reporter_store: viewer.store || null,
      stores: storeList(b.stores), release_id: merged ? nextId : rel.value, due: day(b.due), source: "dev",
      closed_at: CLOSED.includes(status) ? now : null,
    }).select().single();
    if (error) return json({ success: false, error: error.message }, 500);
    await event(row.id, "created", { to_value: status });
    if (onBranch) await event(row.id, "branch", { to_value: onBranch, note: merged ? `Written for ${onBranch}, already merged into pre-release` : `Put on ${onBranch}` });
    // A patch note for an already-merged branch is linked to the PR that
    // merged it (0210's record), merge commit and all: that sha reaching main
    // is how github-webhook's reachedMain() moves it to Done. Without it the
    // ticket stayed On pre-release after the update shipped, and showed up in
    // the next one's notes too (2026-11-29 launch review). Best-effort: no
    // record (a merge sync hasn't seen yet) leaves it as before.
    if (merged && onBranch) {
      const { data: pr } = await sb.from("dev_prerelease_prs").select("*").eq("head", onBranch).is("shipped_at", null)
        .order("merged_at", { ascending: false }).limit(1).maybeSingle();
      if (pr) {
        await sb.from("dev_ticket_links").insert({
          ticket_id: row.id, kind: "pr", ref: String(pr.pr_number), url: pr.url, title: pr.title, state: "merged",
          base: "pre-release", head: pr.head, author: pr.author, merged_at: pr.merged_at, sha: pr.merge_sha,
        });
      }
    }
    await broadcastChange();
    return json({ success: true, ticket: row });
  }

  // Everything else acts on one ticket.
  const id = Number(b.id);
  if (!Number.isInteger(id)) return json({ success: false, error: "Missing ticket id" }, 400);
  const { data: tk, error: tErr } = await sb.from("dev_tickets").select("*").eq("id", id).maybeSingle();
  if (tErr) return json({ success: false, error: tErr.message }, 500);
  if (!tk) return json({ success: false, error: `SN-${id} doesn't exist.` }, 404);

  switch (action) {
    // -- the descriptive fields: only what was sent changes --
    case "edit": {
      const patch: Record<string, unknown> = {};
      const changed: string[] = [];
      const set = (field: string, value: unknown) => {
        if (JSON.stringify(value) !== JSON.stringify(tk[field])) { patch[field] = value; changed.push(field); }
      };
      if ("title" in b) {
        const title = clip(b.title, 200);
        if (!title) return json({ success: false, error: "A ticket needs a title." }, 400);
        set("title", title);
      }
      if ("description" in b) set("description", clip(b.description, 20000) || "");
      if ("type" in b) {
        const type = await checkType(b.type);
        if (!type) return json({ success: false, error: "Pick a type." }, 400);
        set("type", type);
      }
      if ("area" in b) {
        const area = await checkArea(b.area);
        if (!area.ok) return json({ success: false, error: "That area isn't on the list." }, 400);
        set("area", area.value);
      }
      if ("stores" in b) set("stores", storeList(b.stores));
      if ("due" in b) set("due", day(b.due));
      if ("release_id" in b) {
        const rel = await checkRelease(b.release_id);
        if (!rel.ok) return json({ success: false, error: "That release no longer exists." }, 400);
        set("release_id", rel.value);
      }
      if (!changed.length) return json({ success: true, ticket: tk, unchanged: true });
      const { data: row, error } = await sb.from("dev_tickets")
        .update({ ...patch, updated_at: now })
        .eq("id", id).eq("updated_at", tk.updated_at)   // lose a race rather than overwrite one
        .select().maybeSingle();
      if (error) return json({ success: false, error: error.message }, 500);
      if (!row) return json({ success: false, error: "Someone changed this ticket at the same moment — reload and try again." }, 409);
      // A release change is its own event, so the history reads "moved to v3.13.0".
      if (changed.includes("release_id")) await event(id, "release", { from_value: tk.release_id == null ? null : String(tk.release_id), to_value: row.release_id == null ? null : String(row.release_id) });
      const rest = changed.filter((f) => f !== "release_id");
      if (rest.length) await event(id, "edited", { note: rest.join(", ") });
      await broadcastChange();
      return json({ success: true, ticket: row });
    }

    case "status": {
      const to = String(b.to || "");
      if (!STATUSES.includes(to)) return json({ success: false, error: "Pick a status." }, 400);
      const from = tk.status as string;
      // `from`: move it only if it's still there — the connector's accept_ticket
      // sends from: "triage", so accepting a ticket that has since moved on
      // (or never was New) can't drag it back to the Backlog.
      if (b.from != null && String(b.from) !== from) {
        return json({ success: false, error: `SN-${id} isn't ${b.from === "triage" ? "a new submission" : String(b.from)} any more (it's ${from}) — left as it is.` }, 409);
      }
      if (to === from) return json({ success: true, ticket: tk, unchanged: true });
      const note = clip(b.note, 2000);
      if (to === "wont_do" && !note) return json({ success: false, error: "Say why it won't be done — whoever raised it will read this." }, 400);
      const patch: Record<string, unknown> = { status: to, closed_at: CLOSED.includes(to) ? now : null, updated_at: now };
      // The pipeline's columns follow: back to the Backlog (or Won't do) leaves
      // the branch; on to pre-release by hand joins the next update.
      // Whatever it moves back FROM (2026-12-01 audit): a ticket brought back
      // from pre-release or live still carried the branch it shipped on, and
      // that branch came back as a column with it.
      const leaves = tk.branch && ["triage", "backlog", "wont_do"].includes(to);
      if (leaves) Object.assign(patch, { branch: null, branch_done: false, branch_done_at: null });
      if (to === "on_prerelease") {
        const { data: rid } = await sb.rpc("dev_next_release");
        if (rid) patch.release_id = Number(rid);
      }
      const { data: row, error } = await sb.from("dev_tickets")
        .update(patch)
        .eq("id", id).eq("status", from)
        .select().maybeSingle();
      if (error) return json({ success: false, error: error.message }, 500);
      if (!row) return json({ success: false, error: "Someone moved this ticket at the same moment — reload and try again." }, 409);
      await event(id, "status", { from_value: from, to_value: to, note });
      if (leaves) await event(id, "branch", { from_value: tk.branch, to_value: null, note: `Taken off ${tk.branch}` });
      await broadcastChange();
      return json({ success: true, ticket: row });
    }

    // Ticked done on its branch — the branch's progress, not a stage: the
    // ticket still moves on only when the branch merges.
    case "branch_done": {
      if (!tk.branch || !OPEN.includes(tk.status)) return json({ success: false, error: `SN-${id} isn't on a branch.` }, 409);
      const done = !!b.done;
      if (!!tk.branch_done === done) return json({ success: true, ticket: tk, unchanged: true });
      const { data: row, error } = await sb.from("dev_tickets")
        .update({ branch_done: done, branch_done_at: done ? now : null, updated_at: now })
        .eq("id", id).eq("branch", tk.branch).select().maybeSingle();
      if (error) return json({ success: false, error: error.message }, 500);
      if (!row) return json({ success: false, error: "This ticket just moved — reload and try again." }, 409);
      await event(id, "branch_done", { to_value: done ? "done" : "not done", note: tk.branch });
      await broadcastChange();
      return json({ success: true, ticket: row });
    }

    case "assign": {
      const who = assignee(b.assignee_id);
      if (!who.ok) return json({ success: false, error: "Tickets can only be assigned to someone with the development tracker." }, 400);
      const toId = who.ref?.id ?? null;
      if (String(tk.assignee_id ?? "") === String(toId ?? "")) return json({ success: true, ticket: tk, unchanged: true });
      const { data: row, error } = await sb.from("dev_tickets")
        .update({ assignee_id: toId, assignee_name: who.ref?.name ?? null, updated_at: now })
        .eq("id", id).select().single();
      if (error) return json({ success: false, error: error.message }, 500);
      await event(id, "assigned", {
        from_value: tk.assignee_id ? nameOf(tk.assignee_id, tk.assignee_name) : null,
        to_value: who.ref?.name ?? null,
      });
      await broadcastChange();
      return json({ success: true, ticket: row });
    }

    case "comment": {
      const body = clip(b.body, 20000);
      if (!body) return json({ success: false, error: "Write the comment first." }, 400);
      const { data: row, error } = await sb.from("dev_ticket_comments")
        .insert({ ticket_id: id, body, author_name: me.name, author_id: me.id })
        .select().single();
      if (error) return json({ success: false, error: error.message }, 500);
      await sb.from("dev_tickets").update({ updated_at: now }).eq("id", id);
      await broadcastChange();
      return json({ success: true, comment: row });
    }

    // Only your own words, and only ones written here — an imported GitHub
    // comment is the record of what was said there.
    case "edit_comment": {
      const cid = Number(b.comment_id);
      const body = clip(b.body, 20000);
      if (!body) return json({ success: false, error: "A comment can't be empty." }, 400);
      const { data: cm } = await sb.from("dev_ticket_comments").select("*").eq("id", cid).eq("ticket_id", id).maybeSingle();
      if (!cm) return json({ success: false, error: "That comment no longer exists." }, 404);
      if (cm.source !== "speeksnet" || String(cm.author_id ?? "") !== me.id) {
        return json({ success: false, error: "You can only edit your own comments." }, 403);
      }
      const { data: row, error } = await sb.from("dev_ticket_comments")
        .update({ body, edited_at: now }).eq("id", cid).select().single();
      if (error) return json({ success: false, error: error.message }, 500);
      await broadcastChange();
      return json({ success: true, comment: row });
    }
  }
  return json({ success: false, error: `Unknown action: ${action}` }, 400);
});

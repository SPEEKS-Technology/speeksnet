import "jsr:@supabase/functions-js/edge-runtime.d.ts";
import { createClient } from "jsr:@supabase/supabase-js@2";

// =============================================================================
// dev-mcp — the speeksnet-dev Claude connector (dev tracker §6b step 4, 0209)
// =============================================================================
// Both developers do most of their branching and merging through Claude (Nick,
// 2026-11-24). This lets Claude see the development pipeline and keep it true
// while it works: find the ticket, start a branch with tickets on it, move
// tickets, tick them done, comment. The rules it should follow are in
// docs/DEVELOPMENT-WORKFLOW.md, and the short form is in instructions() below.
//
// 2026-11-30 (Nick: "make sure the claude connector is as capable as possible
// … it's just the 2 of us developing and I don't mind Claude having very good
// access"): it can also edit any ticket field, triage, delete tickets (and
// their GitHub issues) and merged branches, set the next update's size and
// title, sync with GitHub, and read the release history. Deletes are
// permanent, so its instructions say to get the person's yes first.
// And (same day: "you can still allow it to merge branches even to pre
// release … separate tools that require extra confirmation") merge_branch:
// a preview first, then the merge only with the exact confirm phrase, which
// its description and the instructions say to send only after the person's
// yes. It still CAN'T Go live or touch main (Go live isn't built yet), nor
// make or see connector keys.
//
// WHO: every developer has their own key, made in the suite (your menu →
// Claude connector), shown once, stored only as a SHA-256 (dev_mcp_keys).
// Claude Code sends it as a header from the developer's own environment —
// .mcp.json in the repo reads ${SPEEKSNET_DEV_KEY}, never the key itself (the
// repo is public). A claude.ai connector can't send a header, so there the key
// may be the last path segment: …/functions/v1/dev-mcp/<key>.
//
// HOW: this function holds no ticket rules at all. Every read and write goes to
// dev-tickets / github-webhook AS the key's owner (service-role bearer +
// x-act-as: users.id), so the suite and Claude can never disagree about what's
// allowed — including the dev-tracker Feature Access switch. Those functions
// sign Claude's writes "Claude, for <first name>".
//
// A missing or revoked key is NOT an HTTP 401 (that sends Claude Code looking
// for an OAuth sign-in). The tools list still loads, and every call answers
// with an error that says exactly how to fix it, which Claude can relay.
//
// Deploy with --no-verify-jwt (no Supabase JWT ever arrives here).
// =============================================================================

const SUPPORTED_PROTOCOLS = ["2025-06-18", "2025-03-26", "2024-11-05"];
const SB_URL = Deno.env.get("SUPABASE_URL")!;
const SVC = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;
const FN = `${SB_URL}/functions/v1`;
const SUITE = "https://speeksnet.com/dev.html";
const REPO = "https://github.com/SPEEKS-Technology/speeksnet";
const sb = createClient(SB_URL, SVC);

const cors = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, content-type, mcp-session-id, mcp-protocol-version, x-speeksnet-dev-key",
  "Access-Control-Allow-Methods": "POST, GET, OPTIONS",
};

const OPEN = ["triage", "backlog", "in_progress", "in_review"];

// ---- who ---------------------------------------------------------------------
type Who = { userId: string; name: string };
async function sha256Hex(s: string): Promise<string> {
  const d = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(s));
  return Array.from(new Uint8Array(d)).map((x) => x.toString(16).padStart(2, "0")).join("");
}
function keyFrom(req: Request, url: URL): string {
  const h = (req.headers.get("x-speeksnet-dev-key") || "").trim();
  if (h) return h;
  const bearer = (req.headers.get("authorization") || "").replace(/^Bearer\s+/i, "").trim();
  if (bearer.startsWith("sndev_")) return bearer;
  const last = url.pathname.split("/").filter(Boolean).pop() || "";
  return last.startsWith("sndev_") ? last : "";
}
// null = no usable key; the string says why.
async function resolve(key: string): Promise<Who | string> {
  if (!key) return `No connector key was sent. Make one in the Development suite (${SUITE} → your avatar → Claude connector), then set it for Claude Code with: [Environment]::SetEnvironmentVariable('SPEEKSNET_DEV_KEY', '<your key>', 'User') and restart Claude.`;
  if (!/^sndev_[A-Za-z0-9_-]{20,}$/.test(key)) return "That isn't a SPEEKSNET connector key (they start with sndev_). Make one in the Development suite → your avatar → Claude connector.";
  const { data: k } = await sb.from("dev_mcp_keys").select("id, user_id, user_name, revoked_at, last_used_at").eq("secret_hash", await sha256Hex(key)).maybeSingle();
  if (!k) return "That connector key isn't recognised. Make a new one in the Development suite → your avatar → Claude connector.";
  if (k.revoked_at) return "That connector key was revoked. Make a new one in the Development suite → your avatar → Claude connector.";
  // Last used, at most every five minutes (it's shown next to the key).
  if (!k.last_used_at || Date.now() - Date.parse(k.last_used_at) > 300000) {
    await sb.from("dev_mcp_keys").update({ last_used_at: new Date().toISOString() }).eq("id", k.id);
  }
  return { userId: String(k.user_id), name: String(k.user_name || "") };
}

// ---- the suite's own functions, as the key's owner ------------------------------
async function call(fn: "dev-tickets" | "github-webhook", who: Who, body?: Record<string, unknown>): Promise<any> {
  const res = await fetch(`${FN}/${fn}`, {
    method: body ? "POST" : "GET",
    headers: { Authorization: `Bearer ${SVC}`, apikey: SVC, "x-act-as": who.userId, "Content-Type": "application/json" },
    body: body ? JSON.stringify(body) : undefined,
  });
  const j = await res.json().catch(() => ({}));
  if (!res.ok || j.success === false) throw new Error(j.error || `${fn} said HTTP ${res.status}`);
  return j;
}

// ---- shaping the answers ----------------------------------------------------------
const ref = (id: unknown) => `SN-${id}`;
const idOf = (v: unknown) => {
  const n = Number(String(v ?? "").trim().replace(/^sn-?/i, "").replace(/^#/, ""));
  if (!Number.isInteger(n) || n <= 0) throw new Error(`"${v}" isn't a ticket number (SN-123 or 123).`);
  return n;
};
const idsOf = (v: unknown) => {
  const list = Array.isArray(v) ? v : [v];
  if (!list.length) throw new Error("Which tickets? Give ticket_ids, e.g. [\"SN-565\"].");
  return [...new Set(list.map(idOf))];
};
function stage(t: any): string {
  if (t.status === "done") return "live";
  if (t.status === "on_prerelease") return "pre_release";
  if (t.status === "wont_do") return "wont_do";
  return t.branch ? "on_branch" : "backlog";
}
const brief = (t: any) => ({
  id: ref(t.id), title: t.title, type: t.type, stage: stage(t),
  ...(t.branch ? { branch: t.branch } : {}), ...(t.branch && OPEN.includes(t.status) ? { done_on_branch: !!t.branch_done } : {}),
  ...(t.status === "triage" ? { new_from_submit_a_ticket: true } : {}),
  ...(t.assignee_name ? { assignee: t.assignee_name } : {}),
});
// Tickets have no priority (Nick, 2026-11-25): newest first.
const newestFirst = (a: any, b: any) => Number(b.id) - Number(a.id);

// PRs merged into pre-release, not on main, whose branch carries no ticket in
// the next update and that no such ticket links to (0210).
function untracked(d: any): any[] {
  const pre = (d.tickets || []).filter((t: any) => t.status === "on_prerelease");
  const linked = new Set((d.links || []).filter((l: any) => l.kind === "pr" && pre.some((t: any) => Number(t.id) === Number(l.ticket_id))).map((l: any) => String(l.ref)));
  return (d.prerelease_prs || []).filter((p: any) => !linked.has(String(p.pr_number)) && !pre.some((t: any) => p.head && t.branch === p.head));
}
function board(d: any) {
  const tickets: any[] = d.tickets || [];
  const cached: any[] = (d.branches || []).filter((b: any) => b.kind !== "base");
  // MERGED means its PR merged (2026-12-01 audit), as in the suite: "merged"
  // alone (ahead 0) is also true of a branch started a minute ago with nothing
  // on it yet, or one whose PR closed unmerged — work, not leftovers.
  const done = (b: any) => b.merged && b.pr_state === "merged";
  const names = new Set<string>(cached.filter((b) => !done(b)).map((b) => b.name));
  for (const t of tickets) if (OPEN.includes(t.status) && t.branch) names.add(t.branch);
  const next = d.pipeline?.next;
  return {
    you: d.me?.name,
    live_version: d.pipeline?.live?.version || null,
    next_update: next ? {
      version: next.version, size: next.size, title: next.title || null,
      ...(next.needs_title && !String(next.title || "").trim() ? { warning: `A ${next.size} update needs a title before it can go live (set in the suite).` } : {}),
      merged_tickets: tickets.filter((t) => t.status === "on_prerelease").map((t) => ({ id: ref(t.id), title: t.title, type: t.type, ...(t.branch ? { from: t.branch } : {}) })),
      // Merged into pre-release with no ticket on its branch: it ships with no
      // patch note unless one is written (create_ticket with already_merged).
      merged_without_a_ticket: untracked(d).map((p: any) => ({ pr: p.pr_number, title: p.title, branch: p.head, merged: p.merged_at })),
    } : null,
    branches: [...names].map((n) => {
      const b = cached.find((x) => x.name === n) || { name: n };
      const ts = tickets.filter((t) => OPEN.includes(t.status) && t.branch === n).sort(newestFirst);
      return {
        name: n,
        ...(b.pr_number ? { pr: { number: b.pr_number, state: b.pr_state, url: b.pr_url || `${REPO}/pull/${b.pr_number}` } } : { pr: null }),
        ...(b.sha ? { ahead_of_pre_release: b.ahead ?? 0, behind_pre_release: b.behind ?? 0 } : { note: "not on GitHub (or not synced yet)" }),
        ...(done(b) ? { fully_merged: true } : {}),
        tickets: ts.map((t) => ({ id: ref(t.id), title: t.title, type: t.type, done: !!t.branch_done })),
      };
    }),
    backlog: tickets.filter((t) => OPEN.includes(t.status) && !t.branch).sort(newestFirst).map(brief),
    merged_branches_safe_to_delete: cached.filter((b) => done(b) && !tickets.some((t) => OPEN.includes(t.status) && t.branch === b.name)).map((b) => b.name),
    // What update_ticket takes.
    developers: (d.devs || []).map((x: any) => x.name),
    areas: (d.areas || []).filter((x: any) => x.active !== false).map((x: any) => ({ key: x.key, label: x.label })),
  };
}
function matches(t: any, q: string, d: any) {
  const n = q.replace(/^(sn-?|#)/i, "");
  if (/^\d+$/.test(n)) return String(t.id) === n || String(t.github_number || "") === n;
  const area = ((d.areas || []).find((a: any) => a.key === t.area) || {}).label || "";
  const hay = `${t.title} ${t.description || ""} ${t.branch || ""} ${area} ${t.tool || ""}`.toLowerCase();
  return q.toLowerCase().split(/\s+/).filter(Boolean).every((w) => hay.includes(w));
}

// ---- the tools ------------------------------------------------------------------
const TID = { type: "string", description: 'A ticket, e.g. "SN-565" or "565".' };
const TIDS = { type: "array", items: TID, minItems: 1, maxItems: 30, description: 'Tickets, e.g. ["SN-565", "SN-571"].' };
const TOOLS = [
  { name: "dev_board", description: "The whole pipeline in one call: what's live, the next update (version, size, title, the tickets already merged into it), every branch being built with its tickets and PR, the Backlog, and merged branches that can be tidied. Start here.",
    inputSchema: { type: "object", properties: {}, additionalProperties: false }, annotations: { readOnlyHint: true } },
  { name: "get_ticket", description: "One ticket in full: description, where it is, its branch, PR and commits (with the PR's migration / cache-buster / deploy checks), comments and history.",
    inputSchema: { type: "object", properties: { ticket_id: TID }, required: ["ticket_id"], additionalProperties: false }, annotations: { readOnlyHint: true } },
  { name: "search_tickets", description: "Find tickets by number or words (title, description, branch, area). stage narrows it: open (default — Backlog and on a branch), backlog, on_branch, pre_release, live, wont_do, any.",
    inputSchema: { type: "object", properties: {
      query: { type: "string" },
      stage: { type: "string", enum: ["open", "backlog", "on_branch", "pre_release", "live", "wont_do", "any"] },
      type: { type: "string", description: "bug, suggestion, improvement or task" },
      limit: { type: "integer", minimum: 1, maximum: 100 },
    }, additionalProperties: false }, annotations: { readOnlyHint: true } },
  { name: "create_ticket", description: "Make a new ticket — in the Backlog, or straight onto a branch. The TITLE BECOMES THE PATCH NOTE word for word, so write it for a store manager reading \"what's new\" (\"Expense Tool Export Button\", not \"add csv handler\"). Tell the user the number you got.",
    inputSchema: { type: "object", properties: {
      title: { type: "string", maxLength: 200 },
      description: { type: "string", description: "What's wrong or wanted, and how to tell it's done." },
      type: { type: "string", enum: ["bug", "suggestion", "improvement", "task"], description: "bug → Fixed, suggestion → New, improvement → Improved, task → Behind the scenes (in the patch notes)." },
      branch: { type: "string", description: "Put it on this branch at once (optional)." },
      already_merged: { type: "boolean", description: "The work is ALREADY merged into pre-release with no ticket (dev_board lists these under merged_without_a_ticket): the ticket goes straight into the next update as its patch note. Give the merged branch as branch." },
    }, required: ["title", "type"], additionalProperties: false }, annotations: { readOnlyHint: false, destructiveHint: false } },
  { name: "start_branch", description: "Create a branch on GitHub from pre-release and put tickets on it, in one step. Name it for the work (lower case, hyphens), not a ticket number: one branch can carry several tickets. Then check it out locally with: git fetch origin && git switch <kind>/<name>.",
    inputSchema: { type: "object", properties: {
      kind: { type: "string", enum: ["feat", "fix", "chore"], description: "fix for bugs, feat for new things and improvements, chore for behind-the-scenes work." },
      name: { type: "string", description: "What the work does, e.g. expense-export." },
      ticket_ids: { ...TIDS, minItems: 0 },
    }, required: ["kind", "name"], additionalProperties: false }, annotations: { readOnlyHint: false, destructiveHint: false } },
  { name: "assign_to_branch", description: "Put tickets on a branch (it shows as In progress). A ticket on another branch moves. Tickets already merged into pre-release or live can't move.",
    inputSchema: { type: "object", properties: { ticket_ids: TIDS, branch: { type: "string" } }, required: ["ticket_ids", "branch"], additionalProperties: false },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true } },
  { name: "unassign", description: "Take tickets off their branch, back to the Backlog — for work that should wait for a later update. (Whatever is on a branch when it merges ships with it.)",
    inputSchema: { type: "object", properties: { ticket_ids: TIDS }, required: ["ticket_ids"], additionalProperties: false },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true } },
  { name: "mark_done", description: "Tick a ticket done on its branch when its part of the work is finished (or done: false to untick). It still ships only when the branch merges.",
    inputSchema: { type: "object", properties: { ticket_id: TID, done: { type: "boolean" } }, required: ["ticket_id"], additionalProperties: false },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true } },
  { name: "comment", description: "Add a comment to a ticket — e.g. what changed, a migration applied or a function deployed (with the user's OK), or what's left.",
    inputSchema: { type: "object", properties: { ticket_id: TID, body: { type: "string", maxLength: 20000 } }, required: ["ticket_id", "body"], additionalProperties: false },
    annotations: { readOnlyHint: false, destructiveHint: false } },
  // ---- 2026-11-30 (Nick: "as capable as possible") ----
  { name: "update_ticket", description: "Change a ticket's fields — only the ones you send. title (it's the patch note, word for word: write it for a store manager), description, type, area (an area key from dev_board's areas, or null), assignee (a developer's name, \"me\", or null to unassign), due (YYYY-MM-DD or null), stores (e.g. [\"OVL\",\"LEE\"]).",
    inputSchema: { type: "object", properties: {
      ticket_id: TID,
      title: { type: "string", maxLength: 200 },
      description: { type: "string" },
      type: { type: "string", enum: ["bug", "suggestion", "improvement", "task"] },
      area: { type: ["string", "null"] },
      assignee: { type: ["string", "null"], description: "A developer's name (or first name), \"me\", or null." },
      due: { type: ["string", "null"] },
      stores: { type: "array", items: { type: "string", enum: ["OVL", "LEE", "WSP", "MPL", "BAL", "CORP"] } },
    }, required: ["ticket_id"], additionalProperties: false }, annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true } },
  { name: "accept_ticket", description: "Triage: accept a ticket sent from Submit a Ticket into the Backlog (it's been seen). Retitle it first with update_ticket if the submitter's first line won't read well as a patch note.",
    inputSchema: { type: "object", properties: { ticket_id: TID }, required: ["ticket_id"], additionalProperties: false },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true } },
  { name: "delete_ticket", description: "PERMANENTLY delete a ticket — its comments, history and attachments — and, if it came from GitHub, its GitHub issue too. It replaces Won't do. Only for tickets not yet merged into pre-release or live. Can't be undone: say which ticket and get the user's explicit yes first.",
    inputSchema: { type: "object", properties: { ticket_id: TID }, required: ["ticket_id"], additionalProperties: false },
    annotations: { readOnlyHint: false, destructiveHint: true } },
  { name: "delete_branch", description: "Delete a branch on GitHub — only one that's fully merged into pre-release and has no open tickets on it (dev_board lists them as merged_branches_safe_to_delete). Never main or pre-release. Confirm with the user first.",
    inputSchema: { type: "object", properties: { branch: { type: "string" } }, required: ["branch"], additionalProperties: false },
    annotations: { readOnlyHint: false, destructiveHint: true } },
  { name: "set_next_update", description: "The next update's size and title. size: minor (x.y.Z), major (x.Y.0) or overhaul (X.0.0) — the version follows from the live one. Major and overhaul need a title. Planning only: it doesn't ship anything.",
    inputSchema: { type: "object", properties: {
      size: { type: "string", enum: ["minor", "major", "overhaul"] },
      title: { type: "string", maxLength: 120 },
    }, additionalProperties: false }, annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true } },
  { name: "sync_github", description: "Re-read GitHub now (PRs, branches, commits) and bring the board up to date — what the nightly sync does. Use it after pushing or merging if dev_board looks stale. At most once every two minutes.",
    inputSchema: { type: "object", properties: {}, additionalProperties: false }, annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true } },
  { name: "merge_branch", description: "Merge a branch into pre-release — which SHIPS it: everything on the branch goes out in the next update. TWO STEPS. 1) Call with just branch: a preview that changes nothing — the PR (one is opened if there isn't), the tickets that ship, behind/conflicts, the PR's checks, blockers and warnings, and the exact confirm phrase. 2) Show the person that preview, ask in so many words (\"Merging feat/x puts SN-565, SN-571 in the next update (v3.15.0). Merge it?\"), and only after an explicit yes call again with confirm set to the phrase exactly. Never confirm on your own. Not into main: that's Go live.",
    inputSchema: { type: "object", properties: {
      branch: { type: "string" },
      confirm: { type: "string", description: "Only after the person said yes: exactly the phrase the preview returned, \"merge <branch> into pre-release\"." },
    }, required: ["branch"], additionalProperties: false }, annotations: { readOnlyHint: false, destructiveHint: true } },
  { name: "release_history", description: "What shipped in past updates: each live update's version, name, date and its patch notes (ticket titles grouped New / Improved / Fixed / Behind the scenes). version narrows it to one update.",
    inputSchema: { type: "object", properties: {
      version: { type: "string", description: "e.g. v3.14.0" },
      limit: { type: "integer", minimum: 1, maximum: 50, description: "How many updates, newest first (default 5)." },
    }, additionalProperties: false }, annotations: { readOnlyHint: true } },
];

// Release history, the suite's way (dev.js liveReleases): published releases
// newest first; a version-less one published within 15 minutes of a versioned
// one is the same update, saved as two rows before the pipeline (its name).
const NOTE_GROUPS: [string, string][] = [["suggestion", "New"], ["improvement", "Improved"], ["bug", "Fixed"], ["task", "Behind the scenes"]];
function releases(d: any) {
  const pub = (d.releases || []).filter((r: any) => r.status === "published" && r.published_at);
  const versioned = pub.filter((r: any) => /^v?\d+\.\d+/.test(String(r.version || "")));
  const out: any[] = [];
  const into = new Map<number, number>();
  for (const r of pub) {
    if (r.version) { out.push({ ...r, ids: [Number(r.id)] }); continue; }
    const twin = versioned.find((v: any) => Math.abs(Date.parse(v.published_at) - Date.parse(r.published_at)) < 15 * 60000);
    if (twin) into.set(Number(r.id), Number(twin.id)); else out.push({ ...r, ids: [Number(r.id)] });
  }
  for (const [from, to] of into) {
    const o = out.find((x) => Number(x.id) === to);
    if (o) { o.ids.push(from); if (!o.title || o.title === o.version) o.title = (pub.find((r: any) => Number(r.id) === from) || {}).title; }
  }
  return out.sort((a, b) => String(b.published_at).localeCompare(String(a.published_at))).map((r) => {
    const shipped = (d.tickets || []).filter((t: any) => t.status === "done" && r.ids.includes(Number(t.release_id)));
    const notes: Record<string, string[]> = {};
    for (const [type, label] of NOTE_GROUPS) { const l = shipped.filter((t: any) => t.type === type).map((t: any) => `${t.title} (${ref(t.id)})`); if (l.length) notes[label] = l; }
    const other = shipped.filter((t: any) => !NOTE_GROUPS.some(([type]) => type === t.type)).map((t: any) => `${t.title} (${ref(t.id)})`);
    if (other.length) notes.Other = other;
    return { version: r.version || null, name: r.title && r.title !== r.version ? r.title : null, published: r.published_at, tickets: shipped.length, notes };
  });
}
// A developer by name, "me", or null — from the GET's devs list.
function devFor(d: any, who: Who, v: unknown): string | null {
  if (v === null || v === undefined || v === "") return null;
  const s = String(v).trim().toLowerCase();
  if (s === "me") return who.userId;
  const devs: any[] = d.devs || [];
  const hit = devs.find((x) => String(x.name).toLowerCase() === s) || devs.filter((x) => String(x.name).toLowerCase().split(/\s+/)[0] === s);
  if (Array.isArray(hit)) {
    if (hit.length === 1) return hit[0].id;
    throw new Error(hit.length ? `"${v}" matches more than one developer — use the full name.` : `"${v}" isn't a developer here (${devs.map((x) => x.name).join(", ")}).`);
  }
  return hit.id;
}

function instructions(who: Who | string): string {
  const as = typeof who === "string" ? `NOT CONNECTED: ${who}` : `You are acting for ${who.name}. Everything you change shows in the ticket history as "Claude, for ${who.name.split(/\s+/)[0]}".`;
  return `speeksnet-dev is the SPEEKSNET Development suite: the tickets, branches and releases for speeksnet.com (repo SPEEKS-Technology/speeksnet). ${as}

The pipeline: Backlog → a branch → pre-release → live.
- PRE-RELEASE IS THE NEXT UPDATE. Whatever merges into pre-release ships in the next update, all of it. Merging is the decision to ship.
- A branch carries tickets. When its PR merges into pre-release, every ticket on it moves to the next update by itself — don't move them by hand.

Follow docs/DEVELOPMENT-WORKFLOW.md in the repo. In short:
1. Work starts from a ticket: find it (dev_board, search_tickets) or create_ticket and tell the user the number. Titles become the patch notes verbatim.
2. Branch from pre-release only: start_branch (kind feat|fix|chore, a name for the work). Put the tickets it's for on it.
3. Tick tickets done (mark_done) as their part is finished; mention SN-n in commit messages.
4. PRs go into pre-release, never main, with "Closes SN-n" per ticket in the body. Merging SHIPS the branch, so: merge_branch without confirm first (a preview), show it, ask like "Merging feat/x puts SN-565, SN-571 in the next update (v3.13.0). Merge it?", and only after an explicit yes call it again with the confirm phrase. Never fill in confirm on your own judgement.
5. Never push, merge or open a PR to main, tag, make a GitHub release, bump APP_VERSION, or go live. Go live is a person's button in the suite (not built yet).
6. Migrations and edge functions go live when applied or deployed — only with the user's OK, and say so on the ticket (comment).
7. Keep the board true as you go: update_ticket when the scope or wording changes, comment what you did, accept_ticket to triage new submissions.
8. delete_ticket and delete_branch are PERMANENT (a ticket's GitHub issue goes too). Name exactly what will be deleted and get the user's explicit yes before calling either.

You can merge a branch into pre-release (merge_branch, two steps, with the user's yes). You can't go live or touch main from here: Go live is a person's button in the suite (${SUITE}).`;
}

async function callTool(who: Who, name: string, a: Record<string, unknown>): Promise<unknown> {
  const read = () => call("dev-tickets", who);
  switch (name) {
    case "dev_board": return board(await read());
    case "get_ticket": {
      const id = idOf(a.ticket_id);
      const d = await read();
      const t = (d.tickets || []).find((x: any) => Number(x.id) === id);
      if (!t) throw new Error(`${ref(id)} doesn't exist.`);
      const rel = (d.releases || []).find((r: any) => Number(r.id) === Number(t.release_id));
      const typeLabel = ((d.types || []).find((x: any) => x.key === t.type) || {}).label || t.type;
      return {
        id: ref(t.id), title: t.title, description: t.description || "", type: typeLabel,
        stage: stage(t), status: t.status, branch: t.branch || null, ...(t.branch && OPEN.includes(t.status) ? { done_on_branch: !!t.branch_done } : {}),
        ...(t.status === "on_prerelease" ? { ships_in: d.pipeline?.next?.version || "the next update" } : {}),
        ...(t.status === "done" && rel ? { shipped_in: rel.version || rel.title } : {}),
        area: ((d.areas || []).find((x: any) => x.key === t.area) || {}).label || null,
        // The tool the submitter picked in Submit a Ticket (0214); null for a dev's own.
        tool: t.tool || null,
        assignee: t.assignee_name || null, reporter: t.reporter_name, reporter_store: t.reporter_store || null,
        from_submit_a_ticket: t.source === "idea", created: t.created_at, due: t.due || null, stores: t.stores || [],
        // Signed links, good for a few hours: open them to see what was sent.
        attachments: (t.attachments || []).map((x: any) => ({ name: x.name, url: x.url || null })),
        code: (d.links || []).filter((l: any) => Number(l.ticket_id) === id).map((l: any) => ({ kind: l.kind, ref: l.ref, url: l.url, title: l.title, state: l.state, base: l.base, checks: l.checks })),
        comments: (d.comments || []).filter((c: any) => Number(c.ticket_id) === id).map((c: any) => ({ by: c.author_name, at: c.created_at, body: c.body })),
        history: (d.events || []).filter((e: any) => Number(e.ticket_id) === id).slice(-25).map((e: any) => ({ by: e.actor_name, at: e.created_at, what: e.kind, from: e.from_value, to: e.to_value, note: e.note })),
        url: `${SUITE}#SN-${t.id}`,
      };
    }
    case "search_tickets": {
      const d = await read();
      const q = String(a.query || "").trim();
      const st = String(a.stage || (q && /^(sn-?|#)?\d+$/i.test(q) ? "any" : "open"));
      const limit = Math.min(Math.max(Number(a.limit) || 25, 1), 100);
      const list = (d.tickets || []).filter((t: any) => {
        const s = stage(t);
        if (st === "open" && !OPEN.includes(t.status)) return false;
        if (!["open", "any"].includes(st) && s !== st) return false;
        if (a.type && t.type !== a.type) return false;
        return !q || matches(t, q, d);
      }).sort(newestFirst);
      return { count: list.length, shown: Math.min(limit, list.length), tickets: list.slice(0, limit).map(brief) };
    }
    case "create_ticket": {
      const r = await call("dev-tickets", who, { action: "create", title: a.title, description: a.description || "", type: a.type, branch: a.branch || null, prerelease: a.already_merged === true });
      return { created: ref(r.ticket.id), title: r.ticket.title, where: r.ticket.status === "on_prerelease" ? "the next update (pre-release)" : r.ticket.branch ? `on ${r.ticket.branch}` : "Backlog", url: `${SUITE}#SN-${r.ticket.id}` };
    }
    case "start_branch": {
      const ids = Array.isArray(a.ticket_ids) && a.ticket_ids.length ? idsOf(a.ticket_ids) : [];
      const r = await call("github-webhook", who, { action: "start_branch", prefix: a.kind, slug: a.name, ticket_ids: ids });
      return { branch: r.branch, from: "pre-release", tickets: ids.map(ref), url: r.url, checkout: `git fetch origin && git switch ${r.branch}`, ...((r.skipped || []).length ? { not_moved: r.skipped } : {}) };
    }
    case "assign_to_branch": {
      const branch = String(a.branch || "").trim();
      if (!branch) throw new Error("Which branch?");
      const r = await call("dev-tickets", who, { action: "to_branch", ids: idsOf(a.ticket_ids), branch });
      return { branch, tickets: (r.tickets || []).map((t: any) => ref(t.id)) };
    }
    case "unassign": {
      const r = await call("dev-tickets", who, { action: "to_branch", ids: idsOf(a.ticket_ids), branch: null });
      return { backlog: (r.tickets || []).map((t: any) => ref(t.id)) };
    }
    case "mark_done": {
      const done = a.done === undefined ? true : !!a.done;
      const r = await call("dev-tickets", who, { action: "branch_done", id: idOf(a.ticket_id), done });
      return { ticket: ref(r.ticket.id), branch: r.ticket.branch, done: !!r.ticket.branch_done };
    }
    case "comment": {
      const body = String(a.body || "").trim();
      if (!body) throw new Error("Write the comment first.");
      await call("dev-tickets", who, { action: "comment", id: idOf(a.ticket_id), body });
      return { commented_on: ref(idOf(a.ticket_id)) };
    }
    case "update_ticket": {
      const id = idOf(a.ticket_id);
      const edit: Record<string, unknown> = { action: "edit", id };
      for (const k of ["title", "description", "type", "area", "due", "stores"]) if (k in a) edit[k] = a[k];
      const changed: string[] = [];
      if (Object.keys(edit).length > 2) {
        const r = await call("dev-tickets", who, edit);
        if (!r.unchanged) changed.push(...Object.keys(edit).filter((k) => !["action", "id"].includes(k)));
      }
      if ("assignee" in a) {
        const d = await read();
        await call("dev-tickets", who, { action: "assign", id, assignee_id: devFor(d, who, a.assignee) });
        changed.push("assignee");
      }
      if (!changed.length) return { ticket: ref(id), changed: [], note: "Nothing to change — send the fields to update." };
      return { ticket: ref(id), changed, url: `${SUITE}#SN-${id}` };
    }
    case "accept_ticket": {
      const id = idOf(a.ticket_id);
      // Only a New one (2026-12-01 audit): from "triage" makes dev-tickets
      // refuse anything else, rather than pull a branch or shipped ticket back.
      const r = await call("dev-tickets", who, { action: "status", id, to: "backlog", from: "triage" });
      return { ticket: ref(id), now: r.ticket?.status === "backlog" ? "in the Backlog" : r.ticket?.status };
    }
    case "delete_ticket": {
      const id = idOf(a.ticket_id);
      const r = await call("github-webhook", who, { action: "delete_ticket", id });
      const g = r.github || {};
      return { deleted: ref(id), github_issue: g.result === "deleted" ? `#${g.issue} deleted` : g.result === "refused" ? `#${g.issue} NOT deleted: ${g.message}` : g.result === "not_found" ? `#${g.issue} was already gone` : "none" };
    }
    case "delete_branch": {
      const branch = String(a.branch || "").trim();
      if (!branch) throw new Error("Which branch?");
      await call("github-webhook", who, { action: "delete_branch", name: branch });
      return { deleted: branch };
    }
    case "set_next_update": {
      const body: Record<string, unknown> = { action: "set_next" };
      if (a.size) body.size = a.size;
      if (typeof a.title === "string") body.title = a.title;
      if (Object.keys(body).length === 1) throw new Error("Give a size, a title, or both.");
      const r = await call("dev-tickets", who, body);
      const n = r.pipeline?.next || {};
      return { next_update: { version: n.version, size: n.size, title: n.title || null, ...(n.needs_title && !String(n.title || "").trim() ? { warning: `A ${n.size} update needs a title.` } : {}) } };
    }
    case "merge_branch": {
      const branch = String(a.branch || "").trim();
      if (!branch) throw new Error("Which branch?");
      const r = await call("github-webhook", who, { action: "merge_branch", branch, ...(a.confirm ? { confirm: String(a.confirm) } : {}) });
      if (r.preview) {
        const next = (await read()).pipeline?.next;
        return { preview: true, ...r, success: undefined, ships_in: next?.version || "the next update" };
      }
      return { merged: r.merged, pr: r.pr, url: r.url, into: "pre-release", moved: r.moved };
    }
    case "sync_github": {
      const r = await call("github-webhook", who, { action: "reconcile" });
      return { synced: true, since: r.since, read: r.counts, linked: r.linked || 0, moved: r.moved || [], ...((r.errors || []).length ? { errors: r.errors } : {}) };
    }
    case "release_history": {
      const all = releases(await read());
      const v = String(a.version || "").trim().replace(/^v?/i, "v");
      if (a.version) {
        const one = all.find((r) => String(r.version || "").toLowerCase() === v.toLowerCase());
        if (!one) throw new Error(`No live update ${a.version}. Recent: ${all.slice(0, 8).map((r) => r.version || r.name).join(", ")}.`);
        return one;
      }
      const limit = Math.min(Math.max(Number(a.limit) || 5, 1), 50);
      return { updates: all.slice(0, limit), total: all.length };
    }
  }
  throw new Error(`Unknown tool: ${name}`);
}

// ---- MCP over Streamable HTTP (JSON responses, no SSE) — as speeks-mcp ----------
type RpcMsg = { jsonrpc: "2.0"; id?: string | number | null; method?: string; params?: Record<string, unknown> };

async function handle(msg: RpcMsg, who: Who | string): Promise<Record<string, unknown> | null> {
  const id = msg.id ?? null;
  const ok = (result: unknown) => ({ jsonrpc: "2.0", id, result });
  if (msg.id === undefined || msg.id === null) return null;   // a notification
  switch (msg.method) {
    case "initialize": {
      const asked = String(msg.params?.protocolVersion ?? "");
      return ok({
        protocolVersion: SUPPORTED_PROTOCOLS.includes(asked) ? asked : SUPPORTED_PROTOCOLS[0],
        capabilities: { tools: { listChanged: false } },
        serverInfo: { name: "speeksnet-dev", version: "1.0.0" },
        instructions: instructions(who),
      });
    }
    case "ping": return ok({});
    case "tools/list": return ok({ tools: TOOLS });
    case "tools/call": {
      const name = String(msg.params?.name ?? "");
      const args = (msg.params?.arguments ?? {}) as Record<string, unknown>;
      if (typeof who === "string") return ok({ content: [{ type: "text", text: `Not connected — ${who}` }], isError: true });
      const t0 = Date.now();
      try {
        const out = await callTool(who, name, args);
        console.log(`dev-mcp ${name} ok ${Date.now() - t0}ms (${who.name})`);
        return ok({ content: [{ type: "text", text: JSON.stringify(out) }] });
      } catch (e) {
        console.log(`dev-mcp ${name} error ${Date.now() - t0}ms (${who.name}): ${(e as Error).message}`);
        return ok({ content: [{ type: "text", text: `Error: ${(e as Error).message}` }], isError: true });
      }
    }
    default:
      return { jsonrpc: "2.0", id, error: { code: -32601, message: `Method not found: ${msg.method}` } };
  }
}

Deno.serve(async (req: Request) => {
  if (req.method === "OPTIONS") return new Response(null, { status: 204, headers: cors });
  if (req.method !== "POST") return new Response("Method not allowed", { status: 405, headers: cors });
  const url = new URL(req.url);
  const who = await resolve(keyFrom(req, url));
  let body: RpcMsg | RpcMsg[];
  try { body = await req.json(); }
  catch { return Response.json({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } }, { status: 400, headers: cors }); }
  if (Array.isArray(body)) {
    const out = (await Promise.all(body.map((m) => handle(m, who)))).filter(Boolean);
    return out.length ? Response.json(out, { headers: cors }) : new Response(null, { status: 202, headers: cors });
  }
  const out = await handle(body, who);
  return out ? Response.json(out, { headers: cors }) : new Response(null, { status: 202, headers: cors });
});

import "jsr:@supabase/functions-js/edge-runtime.d.ts";
import { createClient } from "jsr:@supabase/supabase-js@2";

// ============================================================================
// GITHUB-WEBHOOK — dev tracker Phase 4: GitHub → SPEEKSNET, read only (D6).
// Plan: docs/plans/dev-tracker-HANDOFF.md (Phase 4). Data: 0188, 0192.
// ----------------------------------------------------------------------------
//   POST from GitHub (X-GitHub-Event)    a webhook delivery from the speeksnet
//                                        GitHub App, signature-checked against
//                                        GITHUB_WEBHOOK_SECRET
//   POST ?trigger=cron&secret=…          the nightly reconcile (0192's cron):
//                                        catches anything a delivery missed
//   POST + x-user-pin {action, …}        from the Development page, dev-tracker
//                                        holders (real people only):
//       reconcile                          "Sync with GitHub" — the nightly run, now
//       start_work {ticket_id, prefix, slug}  Phase 5: create fix|feat|chore/
//                                          sn-<id>-<slug> from pre-release
//       delete_branch {name}               Phase 5: only a FULLY MERGED branch,
//                                          never main / pre-release
//       link_branch {name, ticket_id}      Phase 5: a branch with no SN in its name
//       mark_branch {name, release}        Phase 5: "this is an update branch"
//       delete_ticket {id}                 2026-11-30: delete an unshipped ticket
//                                          for good, and its GitHub issue (see
//                                          deleteTicket; needs Issues: write)
//       merge_branch {branch, confirm?}    2026-11-30: preview, then merge into
//                                          pre-release (mergeBranchAction; needs
//                                          Pull requests: write)
//
// PHASE 5 WRITES (D7: mechanical steps only). Creating and deleting a branch are
// the first things SPEEKSNET does TO GitHub; they need the App's Contents
// permission at Read and write. main and pre-release are protected (PRs
// required, empty push allow-list, enforce_admins), so the App can't push to
// them whatever it holds — Phase 7 is what opens main to it, deliberately.
// Every write is a github_sync_log 'write' row naming who pressed it.
//
// WHAT IT DOES
//   LINKS — "SN-1012" (or "sn-1012", "SN1012") in a branch name, a commit
//   message, or a PR's title, body or branch attaches that branch / commit / PR
//   to ticket SN-1012 (dev_ticket_links). "Fixes #573"-style closing keywords
//   also link, but only to an IMPORTED ticket (github_number = 573): GitHub
//   shares one counter between issues and PRs, so a bare #1005 later on could
//   just as well be a PR.
//
//   STATUS — moves tickets on its own, as 'GitHub' in the history. Nick's
//   calls, 2026-11-19:
//     branch with SN-n pushed/created           → In progress
//     PR opened / reopened / ready for review   → In review   (a draft → In progress)
//     PR merged into pre-release                → On pre-release
//     the work reaches main (= live, GitHub Pages serves main) → Done
//     PR closed WITHOUT merging, ticket In review, no other open PR → back to In progress
//   FORWARD ONLY otherwise: it never moves a ticket back (except that last
//   rule, and only on the live delivery, not the reconcile — replaying an old
//   closed PR must not undo a person's move), and never touches Won't do.
//   PRs merged into anything other than pre-release or main (an update branch,
//   the dev-tracker umbrella) are linked and logged but move nothing.
//
//   THE PIPELINE (0205, 2026-11-24 — docs/DEVELOPMENT-WORKFLOW.md): tickets sit
//   ON a branch (dev_tickets.branch). A PR merged into pre-release takes EVERY
//   open ticket on its head branch into the next update (on_prerelease,
//   release_id = dev_next_release()) — named in the PR or not, ticked or not —
//   provided it was on the branch before the merge (mergeBranch: the reconcile
//   replays old merges and branch names get reused). A branch whose name has
//   SN-n puts that ticket on it, if it's on no branch yet.
//     start_branch {prefix, slug, ticket_ids}  create feat|fix|chore/<slug> from
//                                          pre-release with those tickets on it
//   Every PR merged into pre-release is also recorded (dev_prerelease_prs,
//   0210), ticket or not, and marked shipped when its merge commit is on main —
//   the suite's patch notes show what's merged but not shipped.
//
//   CHECKS — on every PR that touches a ticket, from its changed files, shown
//   on the ticket (and, Phase 6, on the release checklist):
//     a NEW supabase/migrations/NNNN_*.sql → applied already? number taken in
//       the database by a different name, or on another open branch? (CLAUDE.md
//       trap 4 — the database is the authority, via dev_applied_migrations())
//     speeks.js / styles.css changed but no .html bumped a ?v= → flag (trap 3)
//     supabase/functions/<name>/ changed → "deploy <name>"
//
// Every delivery and reconcile writes a github_sync_log row.
//
// SECURITY (public repo, §7 risk 1): the cron's ?secret= is the shared sync
// secret, readable in the source. That only lets someone trigger a reconcile —
// a read of GitHub and an idempotent, forward-only write here — never a write
// to GitHub. Webhook deliveries are trusted only with a valid signature.
// ============================================================================

const REPO = "SPEEKS-Technology/speeksnet";
const GH = "https://api.github.com";
const SYNC_SECRET = "sp33ks-sync-k3y-2026-x9mq";
const UA = "speeksnet-github-webhook";

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type, x-user-pin",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};
const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { ...corsHeaders, "Content-Type": "application/json" } });

type Sb = ReturnType<typeof createClient>;
type Check = { kind: "migration" | "buster" | "function"; level: "ok" | "todo" | "warn" | "error"; text: string };
// Which files need which pages' ?v= bumped (CLAUDE.md lists the six; dev.html
// carries its own for dev.js / dev.css).
const BUSTERS = [
  { code: /^(speeks\.js|styles\.css)$/, pages: ["index.html", "operations.html", "b2b.html", "workspace.html", "stats.html", "docs.html"], bump: /^\+.*(speeks\.js|styles\.css)\?v=/m },
  { code: /^(dev\.js|dev\.css)$/, pages: ["dev.html"], bump: /^\+.*(dev\.js|dev\.css)\?v=/m },
];

const RANK: Record<string, number> = { triage: 0, backlog: 1, in_progress: 2, in_review: 3, on_prerelease: 4, done: 5 };
const lc = (v: unknown) => String(v ?? "").toLowerCase().trim();
const roleSlug = (role: string) => lc(role).replace(/[^a-z0-9\s]/g, "").replace(/\s+/g, "-");

// ---- the GitHub App (same signing as github-import) ------------------------
const b64url = (bytes: Uint8Array | string) => {
  const b = typeof bytes === "string" ? new TextEncoder().encode(bytes) : bytes;
  let s = "";
  for (const x of b) s += String.fromCharCode(x);
  return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
};
const derLen = (n: number) => n < 128 ? [n] : n < 256 ? [0x81, n] : n < 65536 ? [0x82, n >> 8, n & 255] : [0x83, n >> 16, (n >> 8) & 255, n & 255];
function pkcs8(pkcs1: Uint8Array): Uint8Array {
  const algo = [0x30, 0x0d, 0x06, 0x09, 0x2a, 0x86, 0x48, 0x86, 0xf7, 0x0d, 0x01, 0x01, 0x01, 0x05, 0x00];
  const octet = [0x04, ...derLen(pkcs1.length)];
  const inner = [0x02, 0x01, 0x00, ...algo, ...octet];
  const total = inner.length + pkcs1.length;
  const out = new Uint8Array(1 + derLen(total).length + total);
  out.set([0x30, ...derLen(total), ...inner]);
  out.set(pkcs1, out.length - pkcs1.length);
  return out;
}
let _token: { value: string; until: number } | null = null;
async function appToken(): Promise<string> {
  if (_token && _token.until > Date.now()) return _token.value;
  const appId = Deno.env.get("GITHUB_APP_ID");
  const inst = Deno.env.get("GITHUB_APP_INSTALLATION_ID");
  const pem = Deno.env.get("GITHUB_APP_PRIVATE_KEY");
  if (!appId || !inst || !pem) throw new Error("The GitHub App secrets aren't all set.");
  const body = pem.replace(/\\n/g, "\n").replace(/-----[^-]+-----/g, "").replace(/\s+/g, "");
  const der = Uint8Array.from(atob(body), (c) => c.charCodeAt(0));
  // PKCS#1 vs PKCS#8 from the DER itself — the stored key's header lies (github-import).
  const hdr = der[1] & 0x80 ? 2 + (der[1] & 0x7f) : 2;
  const isPkcs1 = der[hdr] === 0x02 && der[hdr + 3] === 0x02;
  const key = await crypto.subtle.importKey("pkcs8", isPkcs1 ? pkcs8(der) : der,
    { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" }, false, ["sign"]);
  const now = Math.floor(Date.now() / 1000);
  const unsigned = b64url(JSON.stringify({ alg: "RS256", typ: "JWT" })) + "." +
    b64url(JSON.stringify({ iat: now - 60, exp: now + 540, iss: appId }));
  const sig = new Uint8Array(await crypto.subtle.sign("RSASSA-PKCS1-v1_5", key, new TextEncoder().encode(unsigned)));
  const r = await fetch(`${GH}/app/installations/${inst}/access_tokens`, {
    method: "POST",
    headers: { Authorization: `Bearer ${unsigned}.${b64url(sig)}`, Accept: "application/vnd.github+json", "User-Agent": UA },
  });
  if (!r.ok) throw new Error(`GitHub refused the App (${r.status}): ${(await r.text()).slice(0, 200)}`);
  const j = await r.json();
  _token = { value: j.token, until: Date.now() + 50 * 60 * 1000 };
  return j.token;
}
async function gh(path: string): Promise<any> {
  const token = await appToken();
  const r = await fetch(`${GH}${path}`, { headers: { Authorization: `Bearer ${token}`, Accept: "application/vnd.github+json", "User-Agent": UA } });
  if (r.status === 404) return null;
  if (!r.ok) throw new Error(`GitHub ${path} → ${r.status}: ${(await r.text()).slice(0, 200)}`);
  return r.json();
}
async function ghAll(path: string, stop?: (item: any) => boolean): Promise<any[]> {
  const token = await appToken();
  const out: any[] = [];
  let url: string | null = `${GH}${path}${path.includes("?") ? "&" : "?"}per_page=100`;
  while (url) {
    const r = await fetch(url, { headers: { Authorization: `Bearer ${token}`, Accept: "application/vnd.github+json", "User-Agent": UA } });
    if (!r.ok) throw new Error(`GitHub ${path} → ${r.status}: ${(await r.text()).slice(0, 200)}`);
    const page = await r.json();
    for (const x of page) { if (stop && stop(x)) return out; out.push(x); }
    const next = (r.headers.get("link") || "").match(/<([^>]+)>;\s*rel="next"/);
    url = next ? next[1] : null;
  }
  return out;
}

// ---- signature -------------------------------------------------------------
async function signatureOk(raw: string, header: string | null): Promise<boolean> {
  const secret = Deno.env.get("GITHUB_WEBHOOK_SECRET");
  if (!secret || !header || !header.startsWith("sha256=")) return false;
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const mac = new Uint8Array(await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(raw)));
  const want = Array.from(mac, (b) => b.toString(16).padStart(2, "0")).join("");
  const got = header.slice(7);
  if (got.length !== want.length) return false;
  let diff = 0;
  for (let i = 0; i < want.length; i++) diff |= want.charCodeAt(i) ^ got.charCodeAt(i);
  return diff === 0;
}

// A branch's page on GitHub: each segment encoded, slashes kept (a pushed
// name can hold # ? or %, which broke the link — 2026-12-01 audit).
const treeUrl = (name: string) => `https://github.com/${REPO}/tree/${String(name).split("/").map(encodeURIComponent).join("/")}`;

// A merged PR as a dev_ticket_links row. `sha` is the MERGE commit: the one
// reachedMain() looks for on main.
function mergedPrFields(pr: any): Record<string, unknown> {
  return {
    url: pr.html_url, title: String(pr.title || "").slice(0, 300), state: "merged",
    base: String(pr.base?.ref || ""), head: pr.head?.ref || null, author: pr.user?.login || null,
    merged_at: pr.merged_at || null, sha: pr.merge_commit_sha || null, head_sha: pr.head?.sha || null,
  };
}

// ---- the work --------------------------------------------------------------
// One run (a delivery or a reconcile): its own caches and a summary of what it
// changed, which goes into github_sync_log.
class Run {
  sb: Sb;
  live: boolean;
  actor: { name: string; id: string | null } = { name: "GitHub", id: null };
  summary = { linked: 0, moved: [] as string[], checked: 0, errors: [] as string[] };
  // Anything the board shows was written — a branch row, a merge for the patch
  // notes, a release. The realtime ping follows it (2026-12-01 audit: pipeline
  // branches carry no SN-n, so most pushes link and move nothing, and an open
  // suite never heard about them).
  changed = false;
  private tickets = new Map<number, any>();
  private applied: string[] | null = null;
  private branchMigs = new Map<string, string[]>();
  private inMain = new Map<string, boolean>();
  constructor(sb: Sb, live: boolean) { this.sb = sb; this.live = live; }

  // A title, a branch name, a commit message: SN-n anywhere. A PR BODY
  // (keyworded): only after a keyword — "Fixes SN-1012", "Refs SN-1012", "Part
  // of SN-1012". Bodies mention tickets in passing (PR #580's lists SN-573 and
  // SN-65…SN-575 as examples), and a link moves a status. "Fixes #n" either
  // way, but only for an imported ticket.
  refs(text: string, keyworded = false): { sn: number[]; closes: number[] } {
    const sn = new Set<number>(), closes = new Set<number>();
    const s = String(text || "");
    const re = keyworded
      ? /\b(?:close[sd]?|fix(?:e[sd])?|resolve[sd]?|refs?|part of|ticket)\s*:?\s+sn-?(\d{2,6})(?!\d)/gi
      : /(?<![A-Za-z0-9])sn-?(\d{2,6})(?!\d)/gi;
    for (const m of s.matchAll(re)) sn.add(Number(m[1]));
    for (const m of s.matchAll(/\b(?:close[sd]?|fix(?:e[sd])?|resolve[sd]?)\s*:?\s+#(\d{1,5})\b/gi)) closes.add(Number(m[1]));
    return { sn: [...sn], closes: [...closes] };
  }
  async ticketsFor(text: string, keyworded = false): Promise<any[]> {
    const { sn, closes } = this.refs(text, keyworded);
    const want = [...new Set([...sn, ...closes])].filter((n) => !this.tickets.has(n));
    if (want.length) {
      const { data } = await this.sb.from("dev_tickets").select("id, status, github_number, branch").in("id", want);
      for (const n of want) this.tickets.set(n, null);
      for (const t of data || []) this.tickets.set(Number(t.id), t);
    }
    const out: any[] = [];
    for (const n of sn) { const t = this.tickets.get(n); if (t) out.push(t); }
    for (const n of closes) { const t = this.tickets.get(n); if (t && Number(t.github_number) === n && !out.includes(t)) out.push(t); }
    return out;
  }

  async link(ticket: any, kind: "branch" | "commit" | "pr", ref: string, fields: Record<string, unknown>, note: string) {
    const { data: had } = await this.sb.from("dev_ticket_links").select("id").eq("ticket_id", ticket.id).eq("kind", kind).eq("ref", ref).maybeSingle();
    if (had) {
      await this.sb.from("dev_ticket_links").update({ ...fields, updated_at: new Date().toISOString() }).eq("id", had.id);
      return;
    }
    const { error } = await this.sb.from("dev_ticket_links").insert({ ticket_id: ticket.id, kind, ref, ...fields });
    if (error && !/duplicate key/i.test(error.message)) { this.summary.errors.push(error.message); return; }
    if (error) return; // a concurrent delivery got there first
    await this.sb.from("dev_ticket_events").insert({ ticket_id: ticket.id, kind: "linked", actor_name: this.actor.name, actor_id: this.actor.id, to_value: kind, note });
    this.summary.linked++;
  }

  // Forward only, never out of Won't do; `back` is the one sanctioned retreat.
  // `extra`: columns that go with the move (release_id on a merge).
  async move(ticket: any, to: string, note: string, back = false, extra: Record<string, unknown> = {}) {
    const from = String(ticket.status);
    if (from === "wont_do" || from === to) return;
    if (!back && !(RANK[to] > (RANK[from] ?? 99))) return;
    const now = new Date().toISOString();
    const { data: row } = await this.sb.from("dev_tickets")
      .update({ status: to, closed_at: to === "done" ? now : null, updated_at: now, ...extra })
      .eq("id", ticket.id).eq("status", from).select("id, status, github_number, branch").maybeSingle();
    if (!row) return; // someone moved it at the same moment — theirs stands
    await this.sb.from("dev_ticket_events").insert({ ticket_id: ticket.id, kind: "status", actor_name: this.actor.name, actor_id: this.actor.id, from_value: from, to_value: to, note });
    ticket.status = to;
    this.summary.moved.push(`SN-${ticket.id} ${from}→${to}`);
  }

  // ---- the pipeline (0205): a ticket's branch ----
  // Puts a still-open ticket on `name` if it isn't on a branch yet. Never takes
  // one off another branch: a person put it there. The 'branch' history row's
  // time is what mergeBranch() checks.
  async onBranch(ticket: any, name: string, note: string) {
    if (ticket.branch || !["triage", "backlog", "in_progress", "in_review"].includes(String(ticket.status))) return;
    const now = new Date().toISOString();
    const { data: row } = await this.sb.from("dev_tickets")
      .update({ branch: name, branch_done: false, branch_done_at: null, updated_at: now })
      .eq("id", ticket.id).is("branch", null).select("id").maybeSingle();
    if (!row) return;
    await this.sb.from("dev_ticket_events").insert({ ticket_id: ticket.id, kind: "branch", actor_name: this.actor.name, actor_id: this.actor.id, to_value: name, note });
    ticket.branch = name;
  }

  // A branch merged into pre-release: EVERY open ticket on it joins the next
  // update (Nick, 2026-11-24 — ticked or not). Only tickets that were on the
  // branch WHEN it merged: the reconcile replays old merged PRs and branch
  // names get reused, so a ticket put on the branch afterwards stays put. The
  // join time is the newest 'branch' history row onto this branch. (0205's
  // dev_branch_merged() does the same move without that check — not called.)
  //
  // Each ticket it moves gets the PR LINKED, merge commit and all (2026-11-29
  // launch review): reachedMain() takes a ticket to Done by that sha reaching
  // main. Before this, a ticket that rode in on its branch with no commit or PR
  // naming it had no sha at all, so it sat On pre-release forever and turned up
  // in every later update's patch notes.
  async mergeBranch(head: string, pr: any, getChecks?: () => Promise<Check[] | undefined>) {
    const mergedAt = String(pr.merged_at || "");
    const { data: on } = await this.sb.from("dev_tickets").select("id, status, github_number, branch")
      .eq("branch", head).in("status", ["triage", "backlog", "in_progress", "in_review"]);
    if (!(on || []).length) return;
    const { data: ev } = await this.sb.from("dev_ticket_events").select("ticket_id, created_at")
      .eq("kind", "branch").eq("to_value", head).in("ticket_id", (on || []).map((t: any) => t.id))
      .order("created_at", { ascending: false });
    const joined = new Map<number, number>();
    for (const e of ev || []) if (!joined.has(Number(e.ticket_id))) joined.set(Number(e.ticket_id), Date.parse(e.created_at));
    const cutoff = Date.parse(mergedAt) || Date.now();
    const rid = await this.nextRelease();
    for (const t of on || []) {
      // No history row = put there some way we don't know of; trust it.
      if ((joined.get(Number(t.id)) ?? 0) > cutoff) continue;
      await this.move(t, "on_prerelease", `${head} merged into pre-release (PR #${pr.number})`, false, rid ? { release_id: rid } : {});
      const checks = t.status === "on_prerelease" && getChecks ? await getChecks() : undefined;
      if (t.status === "on_prerelease") await this.link(t, "pr", String(pr.number), { ...mergedPrFields(pr), ...(checks ? { checks } : {}) },`PR #${pr.number}: ${String(pr.title || "").slice(0, 160)}`);
    }
  }
  // 0210: every PR merged into pre-release, until its merge commit is on main.
  // shipped_at isn't sent, so a replay never un-ships a row.
  async prMerged(pr: any) {
    const { error } = await this.sb.from("dev_prerelease_prs").upsert({
      pr_number: pr.number, title: String(pr.title || "").slice(0, 300), head: pr.head?.ref || null,
      author: pr.user?.login || null, url: pr.html_url || null, merged_at: pr.merged_at,
      merge_sha: pr.merge_commit_sha || null, synced_at: new Date().toISOString(),
    }, { onConflict: "pr_number" });
    if (error) this.summary.errors.push(`dev_prerelease_prs #${pr.number}: ${error.message}`);
    else this.changed = true;
  }
  async shipCheck() {
    const { data: rows } = await this.sb.from("dev_prerelease_prs").select("pr_number, merge_sha").is("shipped_at", null);
    for (const r of rows || []) {
      if (r.merge_sha && await this.included(r.merge_sha)) {
        await this.sb.from("dev_prerelease_prs").update({ shipped_at: new Date().toISOString() }).eq("pr_number", r.pr_number);
        this.changed = true;
        this.summary.moved.push(`PR #${r.pr_number} reached main`);
      }
    }
  }
  private nextId: number | null = null;
  async nextRelease(): Promise<number | null> {
    if (this.nextId) return this.nextId;
    const { data, error } = await this.sb.rpc("dev_next_release");
    if (error) { this.summary.errors.push(`dev_next_release: ${error.message}`); return null; }
    this.nextId = Number(data) || null;
    return this.nextId;
  }

  // ---- branches ----
  async branch(name: string, sha: string | null, deleted = false) {
    if (deleted) {
      await this.sb.from("dev_ticket_links").update({ state: "deleted", updated_at: new Date().toISOString() }).eq("kind", "branch").eq("ref", name);
      this.changed = true;
      return;
    }
    for (const t of await this.ticketsFor(name)) {
      await this.link(t, "branch", name, { url: treeUrl(name), title: name, state: "active", head_sha: sha }, `Branch ${name}`);
      // Only the FIRST time (2026-11-29 launch review). Once a ticket has any
      // branch history, where it sits is a person's call: a dev who dragged
      // SN-565 back to the Backlog would otherwise see fix/sn-565-x pull it
      // back on the next push — and every night, since the reconcile walks
      // every branch. The status follows only if it's really on this branch.
      if (!t.branch) {
        const { data: placed } = await this.sb.from("dev_ticket_events").select("id").eq("ticket_id", t.id).eq("kind", "branch").limit(1);
        if (!(placed || []).length) await this.onBranch(t, name, `Branch ${name} names SN-${t.id}`);
      }
      if (t.branch === name) await this.move(t, "in_progress", `Branch ${name} pushed`);
    }
  }

  // ---- commits (links only; the branch and the PR move the status) ----
  async commit(c: { id: string; message: string; url?: string; author?: string }) {
    const msg = String(c.message || "");
    // A merge commit names the branch it merged, SN number and all — noise.
    if (/^Merge (pull request|branch|remote-tracking)/.test(msg)) return;
    const first = msg.split("\n")[0].slice(0, 200);
    for (const t of await this.ticketsFor(msg)) {
      await this.link(t, "commit", c.id, { url: c.url || `https://github.com/${REPO}/commit/${c.id}`, title: first, sha: c.id, author: c.author || null }, `Commit ${c.id.slice(0, 7)}: ${first}`);
    }
  }

  // ---- pull requests ----
  async pr(pr: any, action: string | null) {
    const state = pr.merged_at ? "merged" : pr.state === "closed" ? "closed" : pr.draft ? "draft" : "open";
    const base = String(pr.base?.ref || "");
    const head = pr.head?.repo?.full_name === REPO ? String(pr.head?.ref || "") : "";
    // WHAT WE KNEW BEFORE this run writes anything (2026-12-01 audit):
    // mergeBranch() inserts a link row carrying head_sha, and the "has the code
    // moved since we looked?" test then read that fresh row as already checked
    // — so a PR first seen merged was never checked at all. So the old row is
    // read here, first; the checks themselves run only when a link is about to
    // be written (no ticket, nowhere to show them — and a reconcile replays
    // every updated PR, so checking ticketless ones spent GitHub calls), and
    // only when the code changed since we last looked (or never looked).
    const { data: prev } = await this.sb.from("dev_ticket_links").select("head_sha, checks")
      .eq("kind", "pr").eq("ref", String(pr.number)).limit(1).maybeSingle();
    let checked = false, checks: Check[] | undefined;
    const getChecks = async (): Promise<Check[] | undefined> => {
      if (checked) return checks;
      checked = true;
      if (state !== "closed" && (!prev || prev.head_sha !== pr.head?.sha || !Array.isArray(prev.checks))) {
        try { checks = await this.checks(pr); this.summary.checked++; }
        catch (e) { this.summary.errors.push(`checks #${pr.number}: ${(e as Error).message}`); }
      } else if (prev && Array.isArray(prev.checks) && prev.head_sha === pr.head?.sha) {
        // Unchanged code: what's on record still holds — and a ticket linked
        // for the first time now gets it too, not an empty list.
        checks = prev.checks;
      }
      return checks;
    };
    // The pipeline: the branch's own tickets, whether or not the PR names them —
    // and the merge itself, for the patch notes (0210), ticket or not.
    if (state === "merged" && base === "pre-release") {
      await this.prMerged(pr);
      if (head) await this.mergeBranch(head, pr, getChecks);
    }
    const tickets = await this.ticketsFor(`${pr.title}\n${pr.head?.ref || ""}`);
    for (const t of await this.ticketsFor(String(pr.body || ""), true)) if (!tickets.some((x) => x.id === t.id)) tickets.push(t);
    // While the PR is open (or closed unmerged), the tickets ON its branch are
    // its tickets too (2026-12-01 audit): pipeline branches carry no SN-n, so a
    // PR that doesn't say "Closes SN-n" linked nothing — no PR or checks in
    // their panel, no In review. A merge is mergeBranch()'s, above.
    if (head && state !== "merged") {
      const { data: onHead } = await this.sb.from("dev_tickets").select("id, status, github_number, branch")
        .eq("branch", head).in("status", ["triage", "backlog", "in_progress", "in_review"]);
      for (const t of onHead || []) if (!tickets.some((x) => x.id === t.id)) tickets.push(t);
    }
    if (!tickets.length) return;
    const found = await getChecks();
    const fields: Record<string, unknown> = {
      url: pr.html_url, title: String(pr.title || "").slice(0, 300), state, base, head: pr.head?.ref || null,
      author: pr.user?.login || null, merged_at: pr.merged_at || null,
      sha: pr.merged_at ? (pr.merge_commit_sha || null) : null, head_sha: pr.head?.sha || null,
      ...(found ? { checks: found } : {}),
    };
    for (const t of tickets) {
      await this.link(t, "pr", String(pr.number), fields, `PR #${pr.number}: ${String(pr.title || "").slice(0, 160)}`);
      if (state === "open") await this.move(t, "in_review", `PR #${pr.number} ${action === "ready_for_review" ? "ready for review" : "opened"}`);
      else if (state === "draft") await this.move(t, "in_progress", `Draft PR #${pr.number} opened`);
      else if (state === "merged" && base === "pre-release") {
        // Being NAMED in a merged PR ships a ticket only if it's on this PR's
        // branch, or on no branch at all (2026-11-29 launch review). A ticket
        // on another branch is still being built there — "Part of SN-571" in
        // feat/a's PR must not pull SN-571 out of feat/b's column into the
        // patch notes. It stays linked either way.
        if (t.branch && t.branch !== head) continue;
        // On no branch: it shipped with this one. On a REPLAY of an old merge
        // (the reconcile), only if the merge is recent — an old PR that named
        // a ticket since reopened must not ship it again. The branch name may
        // carry new work now, so a replay never puts it on the branch.
        const recent = Date.now() - Date.parse(pr.merged_at) < 3 * 86400000;
        if (!t.branch && !this.live && !recent) continue;
        if (head && this.live) await this.onBranch(t, head, `Named in PR #${pr.number}`);
        const rid = await this.nextRelease();
        await this.move(t, "on_prerelease", `PR #${pr.number} merged into pre-release`, false, rid ? { release_id: rid } : {});
      }
      else if (state === "merged" && base === "main") await this.move(t, "done", `PR #${pr.number} merged into main — live`);
      else if (state === "closed" && this.live && action === "closed" && t.status === "in_review") {
        const { data: open } = await this.sb.from("dev_ticket_links").select("ref")
          .eq("ticket_id", t.id).eq("kind", "pr").in("state", ["open", "draft"]).neq("ref", String(pr.number));
        if (!(open || []).length) await this.move(t, "in_progress", `PR #${pr.number} closed without merging`, true);
      }
    }
  }

  // ---- the changed-file checks ----
  async appliedMigrations(): Promise<string[]> {
    if (this.applied) return this.applied;
    const { data, error } = await this.sb.rpc("dev_applied_migrations");
    if (error) throw new Error(`dev_applied_migrations: ${error.message}`);
    this.applied = (data || []).map((r: any) => String(r.name || ""));
    return this.applied;
  }
  async migrationsOn(ref: string): Promise<string[]> {
    if (this.branchMigs.has(ref)) return this.branchMigs.get(ref)!;
    const list = await gh(`/repos/${REPO}/contents/supabase/migrations?ref=${encodeURIComponent(ref)}`).catch(() => null);
    const names = Array.isArray(list) ? list.map((f: any) => String(f.name || "").replace(/\.sql$/, "")) : [];
    this.branchMigs.set(ref, names);
    return names;
  }
  async checks(pr: any): Promise<Check[]> {
    return this.checksFor(await ghAll(`/repos/${REPO}/pulls/${pr.number}/files`), pr.head?.ref);
  }
  // The same checks on any list of changed files (a PR's, or a branch's diff
  // against pre-release before it has a PR — merge_branch, 2026-12-01 audit).
  async checksFor(files: any[], headRef: string | undefined): Promise<Check[]> {
    const pr = { head: { ref: headRef } };
    const out: Check[] = [];
    const num = (n: string) => n.split("_")[0];

    const migs = files.filter((f: any) => ["added", "renamed", "copied"].includes(f.status) && /^supabase\/migrations\/\d{4}[a-z]?_.+\.sql$/.test(f.filename))
      .map((f: any) => f.filename.split("/").pop().replace(/\.sql$/, ""));
    if (migs.length) {
      const applied = await this.appliedMigrations();
      // Every other open PR's branch, plus pre-release and main.
      const open = await ghAll(`/repos/${REPO}/pulls?state=open`);
      const refs = [...new Set(["pre-release", "main", ...open.map((p: any) => p.head?.ref).filter(Boolean)])].filter((r) => r !== pr.head?.ref);
      for (const m of migs) {
        if (applied.includes(m)) { out.push({ kind: "migration", level: "ok", text: `${m} — applied` }); continue; }
        const inDb = applied.find((a) => num(a) === num(m));
        if (inDb) { out.push({ kind: "migration", level: "error", text: `${num(m)} is already used in the database by ${inDb} — renumber before applying` }); continue; }
        let clash = "";
        for (const r of refs) {
          const other = (await this.migrationsOn(r)).find((a) => num(a) === num(m) && a !== m);
          if (other) { clash = `${num(m)} is also used on ${r} (${other}) — renumber one of them`; break; }
        }
        out.push(clash ? { kind: "migration", level: "error", text: clash } : { kind: "migration", level: "todo", text: `${m} — apply it (not in the database yet)` });
      }
    }

    // Cache-busters (CLAUDE.md, trap 3): EVERY page that loads the file must
    // carry the new ?v=, or the pages left out keep serving the old one
    // (2026-12-01 audit: one bumped page passed, and dev.js/dev.css weren't
    // checked at all).
    for (const b of BUSTERS) {
      const code = files.filter((f: any) => f.status !== "removed" && b.code.test(f.filename)).map((f: any) => f.filename);
      if (!code.length) continue;
      const bumped = b.pages.filter((pg) => files.some((f: any) => f.filename === pg && b.bump.test(String(f.patch || ""))));
      const missing = b.pages.filter((pg) => !bumped.includes(pg));
      out.push(!missing.length
        ? { kind: "buster", level: "ok", text: `${code.join(" and ")} changed; cache-buster bumped on ${b.pages.length === 1 ? b.pages[0] : `all ${b.pages.length} pages`}` }
        : !bumped.length
          ? { kind: "buster", level: "warn", text: `${code.join(" and ")} changed but no page's cache-buster (?v=) was bumped — ${b.pages.join(", ")}` }
          : { kind: "buster", level: "warn", text: `${code.join(" and ")} changed; cache-buster not bumped on ${missing.join(", ")}` });
    }

    const fns = [...new Set(files.map((f: any) => (String(f.filename).match(/^supabase\/functions\/([^/_][^/]*)\//) || [])[1]).filter(Boolean))];
    for (const f of fns) out.push({ kind: "function", level: "todo", text: `Deploy the ${f} function` });
    return out;
  }

  // ---- Done: the work has reached main ----
  async included(sha: string): Promise<boolean> {
    if (this.inMain.has(sha)) return this.inMain.get(sha)!;
    const c = await gh(`/repos/${REPO}/compare/${sha}...main`).catch(() => null);
    const yes = !!c && (c.status === "ahead" || c.status === "identical");
    this.inMain.set(sha, yes);
    return yes;
  }
  async reachedMain() {
    const { data: waiting } = await this.sb.from("dev_tickets").select("id, status, github_number").eq("status", "on_prerelease");
    if (!(waiting || []).length) return;
    const { data: links } = await this.sb.from("dev_ticket_links").select("ticket_id, kind, ref, sha, state, base, merged_at")
      .in("ticket_id", (waiting || []).map((t: any) => t.id)).not("sha", "is", null);
    for (const t of waiting || []) {
      // WHICH sha says it's live (2026-11-29 launch review): the newest PR
      // merged into pre-release — the merge that brought it there. Any older
      // link (a "groundwork for SN-600" commit, or a PR that only mentioned it)
      // may have reached main long before the real work did, and would mark
      // it Done while its work is still only on pre-release. Commits count
      // only for a ticket with no such PR (moved by hand, or from before 0192).
      const all = (links || []).filter((l: any) => Number(l.ticket_id) === Number(t.id));
      const merges = all.filter((l: any) => l.kind === "pr" && l.state === "merged" && l.base === "pre-release")
        .sort((a: any, b: any) => Date.parse(b.merged_at || 0) - Date.parse(a.merged_at || 0));
      const mine = merges.length ? merges.slice(0, 1) : all.filter((l: any) => l.kind !== "pr" || l.state === "merged");
      for (const l of mine) {
        if (await this.included(l.sha)) { await this.move(t, "done", `Reached main — live on speeksnet.com (${l.kind === "pr" ? "PR #" + l.ref : l.sha.slice(0, 7)})`); break; }
      }
    }
  }

  // ---- releases: keep dev_releases in step (Phase 6 will create them) ----
  async release(r: any, promote = true) {
    if (!r || r.draft) return;
    const row = { version: r.tag_name || null, title: r.name || r.tag_name || "Release", status: "published",
      published_at: r.published_at || new Date().toISOString(), github_release_id: r.id, updated_at: new Date().toISOString() };
    const { data: had } = await this.sb.from("dev_releases").select("id").or(`github_release_id.eq.${Number(r.id)},version.eq."${String(r.tag_name || "").replace(/"/g, "")}"`).limit(1).maybeSingle();
    let pubId: number | null = had ? Number(had.id) : null;
    if (had) await this.sb.from("dev_releases").update(row).eq("id", had.id);
    else {
      const { data: ins } = await this.sb.from("dev_releases").insert(row).select("id").maybeSingle();
      pubId = ins ? Number(ins.id) : null;
    }
    // WHAT SHIPPED IN IT (2026-12-01 audit). A merge into pre-release puts a
    // ticket on the next update's row (in_progress); reaching main makes it
    // Done but leaves it there. Until Go live closes that row itself, a release
    // made by hand would list no tickets in the Release history, and its
    // tickets would sit on the in_progress row for good. Everything Done on the
    // next update has reached main by now, so it shipped in THIS release.
    // Only when a release is PUBLISHED, and only the newest one: an "edited"
    // delivery for an old release (its notes fixed weeks later) must not pull
    // tickets that shipped since onto it.
    let newest = false;
    if (pubId && promote) {
      const { data: later } = await this.sb.from("dev_releases").select("id")
        .eq("status", "published").gt("published_at", row.published_at).neq("id", pubId).limit(1);
      newest = !(later || []).length;
    }
    if (pubId && promote && newest) {
      const next = await this.nextRelease();
      if (next && next !== pubId) {
        const { data: moved } = await this.sb.from("dev_tickets")
          .update({ release_id: pubId, updated_at: new Date().toISOString() })
          .eq("status", "done").eq("release_id", next).select("id");
        const tag = String(r.tag_name || r.name || "the release");
        if ((moved || []).length) {
          await this.sb.from("dev_ticket_events").insert((moved || []).map((t: any) => ({
            ticket_id: t.id, kind: "release", actor_name: this.actor.name, actor_id: this.actor.id,
            from_value: String(next), to_value: String(pubId), note: `Shipped in ${tag}`,
          })));
          this.summary.moved.push(`${moved!.length} ticket(s) → ${tag}`);
        }
      }
    }
    this.changed = true;
  }

  // ---- the Branches panel cache (github_branches, 0193) ----
  private prHeads: Map<string, any> | null = null;
  // The newest PR per head branch, an open one winning over a closed one.
  async prsByHead(): Promise<Map<string, any>> {
    if (this.prHeads) return this.prHeads;
    const prs = (await gh(`/repos/${REPO}/pulls?state=all&sort=updated&direction=desc&per_page=100`)) || [];
    const m = new Map<string, any>();
    for (const p of prs) {
      const h = p.head?.repo?.full_name === REPO ? p.head?.ref : null;
      if (!h) continue;
      const had = m.get(h);
      if (!had || (had.state !== "open" && p.state === "open")) m.set(h, p);
    }
    this.prHeads = m;
    return m;
  }
  async branchRow(name: string) {
    const path = name.split("/").map(encodeURIComponent).join("/");
    const br = await gh(`/repos/${REPO}/branches/${path}`);
    if (!br) { await this.sb.from("github_branches").delete().eq("name", name); this.changed = true; return null; }
    const isBase = name === "main" || name === "pre-release";
    let ahead = 0, behind = 0;
    if (name !== "pre-release") {
      const c = await gh(`/repos/${REPO}/compare/pre-release...${path}`).catch(() => null);
      if (c) { ahead = Number(c.ahead_by) || 0; behind = Number(c.behind_by) || 0; }
    }
    const pr = isBase ? null : (await this.prsByHead()).get(name) || null;
    const prState = pr ? (pr.merged_at ? "merged" : pr.state === "closed" ? "closed" : pr.draft ? "draft" : "open") : null;
    // The ticket: SN-n in the name, else a by-hand link (link_branch).
    let ticketId: number | null = (await this.ticketsFor(name))[0]?.id ?? null;
    if (!ticketId) {
      const { data: l } = await this.sb.from("dev_ticket_links").select("ticket_id").eq("kind", "branch").eq("ref", name).limit(1).maybeSingle();
      ticketId = l ? Number(l.ticket_id) : null;
    }
    const { data: had } = await this.sb.from("github_branches").select("marked_kind").eq("name", name).maybeSingle();
    const kind = isBase ? "base"
      : (name.startsWith("release/") || had?.marked_kind === "release") ? "release"
      : ticketId ? "ticket" : "untracked";
    const sha = br.commit?.sha || null;
    // Fully merged: nothing on it that pre-release lacks — or (a squash merge)
    // its PR merged and nothing was pushed after.
    const merged = !isBase && (ahead === 0 || (prState === "merged" && pr?.head?.sha === sha));
    const row = {
      name, sha, ahead, behind, kind, merged, ticket_id: ticketId,
      last_commit_at: br.commit?.commit?.author?.date || br.commit?.commit?.committer?.date || null,
      last_commit_author: br.commit?.author?.login || br.commit?.commit?.author?.name || null,
      last_commit_message: String(br.commit?.commit?.message || "").split("\n")[0].slice(0, 200) || null,
      pr_number: pr ? pr.number : null, pr_state: prState, pr_url: pr ? pr.html_url : null,
      synced_at: new Date().toISOString(),
    };
    const { error } = await this.sb.from("github_branches").upsert(row, { onConflict: "name" });
    if (error) this.summary.errors.push(`github_branches ${name}: ${error.message}`);
    else this.changed = true;
    return row;
  }
  async syncAllBranches() {
    const branches = await ghAll(`/repos/${REPO}/branches`);
    for (const b of branches) await this.branchRow(b.name);
    const live = branches.map((b: any) => b.name);
    const { data: cached } = await this.sb.from("github_branches").select("name");
    const gone = (cached || []).map((r: any) => r.name).filter((n: string) => !live.includes(n));
    if (gone.length) { await this.sb.from("github_branches").delete().in("name", gone); this.changed = true; }
    return branches;
  }

  // ---- the reconcile: everything a missed delivery would have done ----
  async reconcile(sinceIso: string) {
    const since = Date.parse(sinceIso);
    const prs = await ghAll(`/repos/${REPO}/pulls?state=all&sort=updated&direction=desc`, (p) => Date.parse(p.updated_at) < since);
    for (const p of prs) await this.pr(p, null);
    const branches = await ghAll(`/repos/${REPO}/branches`);
    const live = new Set(branches.map((b: any) => b.name));
    for (const b of branches) await this.branch(b.name, b.commit?.sha || null);
    const { data: known } = await this.sb.from("dev_ticket_links").select("ref").eq("kind", "branch").neq("state", "deleted");
    for (const k of known || []) if (!live.has(k.ref)) await this.branch(k.ref, null, true);
    for (const ref of ["pre-release", "main"]) {
      const commits = await ghAll(`/repos/${REPO}/commits?sha=${ref}&since=${encodeURIComponent(new Date(since).toISOString())}`);
      for (const c of commits) await this.commit({ id: c.sha, message: c.commit?.message || "", url: c.html_url, author: c.author?.login || c.commit?.author?.name });
    }
    await this.reachedMain();
    await this.shipCheck();
    await this.syncAllBranches();
    return { prs: prs.length, branches: branches.length };
  }
}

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

async function handleDelivery(sb: Sb, event: string, delivery: string | null, p: any) {
  const run = new Run(sb, true);
  let ok = true;
  try {
    if (event === "push") {
      const ref = String(p.ref || "");
      if (ref.startsWith("refs/heads/")) {
        const branch = ref.slice(11);
        await run.branch(branch, p.after || null, !!p.deleted);
        if (!p.deleted) for (const c of p.commits || []) await run.commit({ id: c.id, message: c.message, url: c.url, author: c.author?.username || c.author?.name });
        if (branch === "main" && !p.deleted) { await run.reachedMain(); await run.shipCheck(); }
        // The panel: a push to pre-release or main changes every branch's
        // ahead/behind; any other push changes just its own row.
        if (p.deleted) { await sb.from("github_branches").delete().eq("name", branch); run.changed = true; }
        else if (branch === "pre-release" || branch === "main") await run.syncAllBranches();
        else await run.branchRow(branch);
      }
    } else if (event === "create" && p.ref_type === "branch") {
      await run.branch(String(p.ref), null);
      await run.branchRow(String(p.ref));
    } else if (event === "delete" && p.ref_type === "branch") {
      await run.branch(String(p.ref), null, true);
      await sb.from("github_branches").delete().eq("name", String(p.ref));
      run.changed = true;
    } else if (event === "pull_request" && p.pull_request) {
      await run.pr(p.pull_request, String(p.action || ""));
      const head = p.pull_request.head;
      if (head?.repo?.full_name === REPO && head?.ref) await run.branchRow(String(head.ref));
    } else if (event === "release" && ["published", "released", "edited"].includes(String(p.action))) {
      await run.release(p.release, String(p.action) !== "edited");
    }
  } catch (e) {
    ok = false;
    run.summary.errors.push((e as Error).message);
  }
  await sb.from("github_sync_log").insert({
    kind: "webhook", event: p.action ? `${event}.${p.action}` : event, delivery_id: delivery,
    ok: ok && !run.summary.errors.length,
    detail: { ref: p.ref || p.pull_request?.number || null, ...run.summary },
  });
  if (run.changed || run.summary.linked || run.summary.moved.length) await broadcastChange();
}

async function runReconcile(sb: Sb, who: { name: string; id: string | null }, days?: number) {
  const run = new Run(sb, false);
  // From the last good reconcile (with an hour's overlap), else three days.
  let since = new Date(Date.now() - (days || 3) * 86400000).toISOString();
  if (!days) {
    const { data: last } = await sb.from("github_sync_log").select("created_at").eq("kind", "reconcile").eq("ok", true)
      .order("created_at", { ascending: false }).limit(1).maybeSingle();
    if (last) since = new Date(Date.parse(last.created_at) - 3600000).toISOString();
  }
  let counts: unknown = null, ok = true;
  try { counts = await run.reconcile(since); }
  catch (e) { ok = false; run.summary.errors.push((e as Error).message); }
  await sb.from("github_sync_log").insert({
    kind: "reconcile", event: who.id ? "manual" : "cron", ok: ok && !run.summary.errors.length,
    detail: { since, counts, ...run.summary }, actor_name: who.name, actor_id: who.id,
  });
  if (run.changed || run.summary.linked || run.summary.moved.length) await broadcastChange();
  return { ok, since, counts, ...run.summary };
}

// ---- Phase 5: what a person can do to a branch ----------------------------
export const BRANCH_PREFIXES = ["fix", "feat", "chore"];
// Nick's call: Bug → fix; Suggestion, Improvement → feat; Task (and anything
// else) → chore. The page suggests it; the person can change it.
export const prefixFor = (type: string) => type === "bug" ? "fix" : (type === "suggestion" || type === "improvement") ? "feat" : "chore";
export const slugify = (s: string) => String(s || "").toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 40).replace(/-+$/, "");

async function ghWrite(method: string, path: string, body?: unknown): Promise<{ ok: boolean; status: number; data: any }> {
  const token = await appToken();
  const r = await fetch(`${GH}${path}`, {
    method,
    headers: { Authorization: `Bearer ${token}`, Accept: "application/vnd.github+json", "User-Agent": UA, "Content-Type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await r.text();
  let data: any = null;
  try { data = text ? JSON.parse(text) : null; } catch { data = { message: text }; }
  return { ok: r.ok, status: r.status, data };
}
const writeRefused = (status: number, data: any) =>
  status === 403 && /not accessible by integration/i.test(String(data?.message || ""))
    ? "The GitHub App can't write yet — switch its Contents permission to Read and write (GitHub → the speeksnet App → Permissions & events) and accept the update."
    : `GitHub said ${status}: ${String(data?.message || "").slice(0, 200)}`;

async function logWrite(sb: Sb, who: { name: string; id: string }, event: string, ok: boolean, detail: unknown) {
  await sb.from("github_sync_log").insert({ kind: "write", event, ok, detail, actor_name: who.name, actor_id: who.id });
}

// ---- Delete a ticket (Nick, 2026-11-30) -------------------------------------
// "I need an ability to delete a ticket and have it delete it on github too."
// Nick's calls: GONE FOR GOOD here (the ticket, its comments, history, links
// and attachments — 0188's foreign keys cascade), its GitHub issue PERMANENTLY
// deleted too, and only for a ticket that hasn't shipped: one On pre-release
// or live is in the patch notes and the release history, so it stays. It
// REPLACES Won't do in the suite (a Won't do ticket can be deleted as well).
//
// GitHub has no REST call that deletes an issue; it's the GraphQL deleteIssue
// mutation, and the App needs Issues: Read and write (it had Read for the
// import). If GitHub refuses, the ticket is still deleted here and the answer
// says why (Nick's call) — and github-import skips any issue number logged
// here, so a re-run of the import can't bring the ticket back.
//
// The record of it is the github_sync_log 'write' row: who, when, the number,
// the title, and what GitHub said. Through Claude too (2026-11-30), signed
// "Claude, for <name>" — the connector asks the person before it deletes.
const SHIPPED = ["on_prerelease", "done"];
async function ghGraphql(query: string, variables: Record<string, unknown>): Promise<{ ok: boolean; data: any; error: string | null }> {
  const token = await appToken();
  const r = await fetch(`${GH}/graphql`, {
    method: "POST",
    headers: { Authorization: `Bearer ${token}`, Accept: "application/vnd.github+json", "User-Agent": UA, "Content-Type": "application/json" },
    body: JSON.stringify({ query, variables }),
  });
  const j = await r.json().catch(() => ({}));
  const err = (j.errors || []).map((e: any) => e.message).join("; ") || (r.ok ? null : `HTTP ${r.status}: ${String(j.message || "").slice(0, 160)}`);
  return { ok: r.ok && !err, data: j.data || null, error: err };
}
async function deleteIssue(n: number): Promise<{ result: "deleted" | "not_found" | "refused"; message?: string }> {
  const [owner, name] = REPO.split("/");
  const q = await ghGraphql(`query($o:String!,$r:String!,$n:Int!){repository(owner:$o,name:$r){issue(number:$n){id}}}`, { o: owner, r: name, n });
  const id = q.data?.repository?.issue?.id;
  // Already gone (or it was never an issue): nothing left to delete there.
  if (!id) return q.error && !/Could not resolve to an Issue/i.test(q.error) ? { result: "refused", message: q.error } : { result: "not_found" };
  const m = await ghGraphql(`mutation($id:ID!){deleteIssue(input:{issueId:$id}){clientMutationId}}`, { id });
  if (m.ok) return { result: "deleted" };
  const msg = /not accessible by integration|resource not accessible/i.test(String(m.error))
    ? "the GitHub App can't delete issues yet — switch its Issues permission to Read and write (GitHub → the speeksnet App → Permissions & events) and accept the update"
    : String(m.error || "unknown error").slice(0, 200);
  return { result: "refused", message: msg };
}
async function deleteTicket(sb: Sb, who: { name: string; id: string }, b: any): Promise<any> {
  const id = Number(b.id);
  if (!Number.isInteger(id)) return { success: false, error: "Which ticket?" };
  const { data: t } = await sb.from("dev_tickets").select("id, title, status, github_number, attachments").eq("id", id).maybeSingle();
  if (!t) return { success: false, status: 404, error: `SN-${id} is already gone.` };
  if (SHIPPED.includes(String(t.status))) {
    return { success: false, status: 409, error: `SN-${id} is ${t.status === "done" ? "live" : "merged into the next update"} — it's part of the release history, so it can't be deleted.` };
  }
  // The ticket first, race-safe on not having shipped in the meantime: a
  // GitHub delete for a ticket we then fail to delete would be the worse half.
  const { data: gone, error } = await sb.from("dev_tickets").delete().eq("id", id).not("status", "in", `(${SHIPPED.join(",")})`).select("id");
  if (error) return { success: false, status: 500, error: error.message };
  if (!(gone || []).length) return { success: false, status: 409, error: `SN-${id} just moved on — reload.` };
  // Its attachments (0191), best-effort: the ticket is what had to go.
  const paths = (Array.isArray(t.attachments) ? t.attachments : []).map((a: any) => String(a?.path || "")).filter(Boolean);
  if (paths.length) await sb.storage.from("idea-attachments").remove(paths).catch(() => null);
  let github: { result: string; message?: string; issue?: number } = { result: "none" };
  if (t.github_number) {
    try { github = { ...(await deleteIssue(Number(t.github_number))), issue: Number(t.github_number) }; }
    catch (e) { github = { result: "refused", message: (e as Error).message, issue: Number(t.github_number) }; }
  }
  await logWrite(sb, who, "delete_ticket", true, { ticket: id, title: t.title, status: t.status, github_number: t.github_number || null, github });
  return { success: true, deleted: id, github };
}

// ---- Merge a branch into pre-release (Nick, 2026-11-30) ---------------------
// "You can still allow it to merge branches even to pre release … just have
// them as separate tools that require extra confirmation." Merging into
// pre-release IS shipping: everything on the branch goes out in the next
// update. So it's two calls:
//   merge_branch {branch}               → a PREVIEW, changes nothing: the PR
//                                          (or that one will be opened), what
//                                          ships, behind/conflicts, the PR's
//                                          checks, and the exact `confirm`
//   merge_branch {branch, confirm}      → merges, only if confirm is exactly
//                                          "merge <branch> into pre-release"
// No open PR into pre-release → one is opened first, its body a "Closes SN-n"
// line per ticket on the branch. Refused (not just warned) when GitHub says it
// conflicts, or a PR check is an error (a migration number already taken).
// Behind pre-release is a warning: GitHub can merge it, but the workflow says
// bring pre-release in first. Needs the App's Pull requests: Read and write.
// The merge is then processed at once (tickets → the next update), not left
// for the webhook delivery. Logged as a 'write' row like every GitHub write.
async function mergeBranchAction(sb: Sb, who: { name: string; id: string }, b: any): Promise<any> {
  const branch = String(b.branch || "").trim();
  if (!branch) return { success: false, error: "Which branch?" };
  if (branch === "main" || branch === "pre-release") return { success: false, status: 403, error: `${branch} isn't merged into pre-release from here.` };
  const want = `merge ${branch} into pre-release`;
  const path = branch.split("/").map(encodeURIComponent).join("/");
  const br = await gh(`/repos/${REPO}/branches/${path}`);
  if (!br) return { success: false, status: 404, error: `${branch} isn't on GitHub.` };
  const cmp = await gh(`/repos/${REPO}/compare/pre-release...${path}`).catch(() => null);
  const ahead = Number(cmp?.ahead_by) || 0, behind = Number(cmp?.behind_by) || 0;
  if (!ahead) return { success: false, status: 409, error: `${branch} has nothing that isn't already on pre-release.` };
  const [owner] = REPO.split("/");
  const open = await gh(`/repos/${REPO}/pulls?state=open&base=pre-release&head=${encodeURIComponent(`${owner}:${branch}`)}`) || [];
  let pr: any = open[0] ? await gh(`/repos/${REPO}/pulls/${open[0].number}`) : null;   // the full one has mergeable
  // GitHub works mergeability out in the background: null means "not yet".
  // Ask again briefly rather than read null as fine (2026-12-01 audit).
  for (let i = 0; pr && pr.mergeable == null && i < 3; i++) {
    await new Promise((r) => setTimeout(r, 1500));
    pr = await gh(`/repos/${REPO}/pulls/${pr.number}`) || pr;
  }
  const { data: tickets } = await sb.from("dev_tickets").select("id, title, type, status, branch_done")
    .eq("branch", branch).in("status", ["triage", "backlog", "in_progress", "in_review"]).order("id");
  const { data: rel } = await sb.rpc("dev_next_release");
  const blockers: string[] = [];
  const warnings: string[] = [];
  // The checks, worked out NOW from the code being merged (2026-12-01 audit).
  // They used to be read from a ticket's PR link — stale if the webhook hadn't
  // caught up with the last push, absent if no ticket linked the PR, and empty
  // when there was no PR yet, so a branch with a migration number already
  // taken could be opened and merged in one go. No PR yet: the branch's diff
  // against pre-release. Merging is shipping, so checks that can't run block.
  let checks: Check[] = [];
  try {
    const probe = new Run(sb, true);
    checks = pr ? await probe.checks(pr) : await probe.checksFor(Array.isArray(cmp?.files) ? cmp.files : [], branch);
    if (!pr && Array.isArray(cmp?.files) && cmp.files.length >= 300) warnings.push("GitHub lists only the first 300 changed files of a comparison — the checks saw those.");
  } catch (e) {
    blockers.push(`Couldn't run the checks (${(e as Error).message}) — try again in a moment.`);
  }
  if (pr && pr.mergeable === false) blockers.push("GitHub says it conflicts with pre-release — merge pre-release into the branch and fix the conflicts first.");
  if (pr && pr.mergeable == null) warnings.push("GitHub hasn't finished checking this PR for conflicts. If it does conflict, GitHub refuses the merge.");
  for (const c of checks) if (c.level === "error") blockers.push(c.text);
  for (const c of checks) if (c.level === "warn" || c.level === "todo") warnings.push(c.text);
  if (behind) warnings.push(`${behind} commit${behind === 1 ? "" : "s"} behind pre-release — the workflow says merge pre-release into it first.`);
  const notDone = (tickets || []).filter((t: any) => !t.branch_done);
  if (notDone.length) warnings.push(`Not ticked done on the branch: ${notDone.map((t: any) => `SN-${t.id}`).join(", ")} — they ship anyway.`);
  if (!(tickets || []).length) warnings.push("No tickets on this branch — it ships with no patch note unless one is written (create_ticket already_merged).");
  const preview = {
    branch, ahead, behind,
    pr: pr ? { number: pr.number, url: pr.html_url, title: pr.title, mergeable: pr.mergeable } : "none open — one will be opened into pre-release",
    ships: (tickets || []).map((t: any) => `SN-${t.id} ${t.title}`),
    next_update_id: rel || null,
    blockers, warnings,
  };
  if (String(b.confirm || "") !== want) {
    return { success: true, preview: true, ...preview, confirm: want,
      note: blockers.length ? "It can't be merged until the blockers are fixed." : `Nothing has changed. To merge, call again with confirm: "${want}" — only after the person has seen this and said yes.` };
  }
  if (blockers.length) return { success: false, status: 409, error: `Not merged: ${blockers.join(" ")}` };
  // Open the PR if there isn't one.
  if (!pr) {
    const body = ((tickets || []).map((t: any) => `Closes SN-${t.id}`).join("\n") || "No tickets on this branch.")
      + `\n\nOpened and merged from the SPEEKSNET Development suite by ${who.name}.`;
    const title = (tickets || []).length === 1 ? tickets![0].title : branch;
    const w = await ghWrite("POST", `/repos/${REPO}/pulls`, { title, head: branch, base: "pre-release", body });
    await logWrite(sb, who, "open_pr", w.ok, { branch, status: w.status, pr: w.data?.number, error: w.ok ? undefined : w.data?.message });
    if (!w.ok) return { success: false, status: 502, error: writeRefusedPr(w.status, w.data) };
    pr = w.data;
  }
  const w = await ghWrite("PUT", `/repos/${REPO}/pulls/${pr.number}/merge`, {
    merge_method: "merge", commit_title: `Merge pull request #${pr.number} from ${owner}/${branch}`, sha: pr.head?.sha,
  });
  await logWrite(sb, who, "merge_pr", w.ok, { branch, pr: pr.number, into: "pre-release", tickets: (tickets || []).map((t: any) => t.id), status: w.status, sha: w.data?.sha, error: w.ok ? undefined : w.data?.message });
  if (!w.ok) {
    if (w.status === 409) return { success: false, status: 409, error: "GitHub refused: the branch moved since the preview — preview it again." };
    if (w.status === 405) return { success: false, status: 409, error: `GitHub won't merge it yet: ${String(w.data?.message || "").slice(0, 200)}` };
    return { success: false, status: 502, error: writeRefusedPr(w.status, w.data) };
  }
  // Process the merge now: the tickets move into the next update at once.
  const run = new Run(sb, true);
  run.actor = who;
  const merged = await gh(`/repos/${REPO}/pulls/${pr.number}`);
  if (merged) { await run.pr(merged, "closed"); await run.branchRow(branch).catch(() => null); }
  return { success: true, merged: branch, pr: pr.number, url: pr.html_url, sha: w.data?.sha, moved: run.summary.moved };
}
const writeRefusedPr = (status: number, data: any) =>
  status === 403 && /not accessible by integration/i.test(String(data?.message || ""))
    ? "The GitHub App can't open or merge PRs yet — switch its Pull requests permission to Read and write (GitHub → the speeksnet App → Permissions & events) and accept the update."
    : `GitHub said ${status}: ${String(data?.message || "").slice(0, 200)}`;

async function branchAction(sb: Sb, who: { name: string; id: string }, action: string, b: any): Promise<any> {
  const run = new Run(sb, true);
  run.actor = who;

  if (action === "start_work") {
    const id = Number(b.ticket_id);
    const { data: t } = await sb.from("dev_tickets").select("id, title, type, status, assignee_id, github_number, branch").eq("id", id).maybeSingle();
    if (!t) return { success: false, status: 404, error: `SN-${id} doesn't exist.` };
    if (t.status === "done" || t.status === "wont_do") return { success: false, error: "That ticket is closed — reopen it before starting work." };
    const prefix = BRANCH_PREFIXES.includes(String(b.prefix)) ? String(b.prefix) : prefixFor(t.type);
    const slug = slugify(b.slug || t.title);
    if (!slug) return { success: false, error: "Give the branch a short name." };
    const name = `${prefix}/sn-${id}-${slug}`;
    const base = await gh(`/repos/${REPO}/git/ref/heads/pre-release`);
    const sha = base?.object?.sha;
    if (!sha) return { success: false, status: 502, error: "Couldn't read pre-release from GitHub." };
    const w = await ghWrite("POST", `/repos/${REPO}/git/refs`, { ref: `refs/heads/${name}`, sha });
    await logWrite(sb, who, "create_branch", w.ok, { branch: name, from: "pre-release", sha, ticket: id, status: w.status, error: w.ok ? undefined : w.data?.message });
    if (!w.ok) {
      if (w.status === 422) return { success: false, status: 409, error: `${name} already exists on GitHub.` };
      return { success: false, status: 502, error: writeRefused(w.status, w.data) };
    }
    await run.link(t, "branch", name, { url: treeUrl(name), title: name, state: "active", head_sha: sha }, `Branch ${name} (Start work)`);
    await run.onBranch(t, name, `Started ${name}`);
    // Whoever starts the work owns it, if nobody did.
    if (!t.assignee_id) {
      const { data: row } = await sb.from("dev_tickets").update({ assignee_id: who.id, assignee_name: who.name, updated_at: new Date().toISOString() })
        .eq("id", id).is("assignee_id", null).select("id").maybeSingle();
      if (row) await sb.from("dev_ticket_events").insert({ ticket_id: id, kind: "assigned", actor_name: who.name, actor_id: who.id, to_value: who.name });
    }
    await run.move(t, "in_progress", `Started work on ${name}`);
    await run.branchRow(name);
    return { success: true, branch: name, url: treeUrl(name) };
  }

  // The pipeline (0205): a branch for a piece of work, named for the work
  // (feat|fix|chore/<what>), from pre-release, with its tickets on it. A ticket
  // already on another branch moves — saying which tickets is the request.
  if (action === "start_branch") {
    const prefix = BRANCH_PREFIXES.includes(String(b.prefix)) ? String(b.prefix) : "feat";
    const slug = slugify(b.slug);
    if (!slug) return { success: false, error: "Give the branch a short name — what the work does." };
    const name = `${prefix}/${slug}`;
    const ids = [...new Set((Array.isArray(b.ticket_ids) ? b.ticket_ids : []).map(Number).filter(Number.isInteger))];
    const { data: ts } = ids.length ? await sb.from("dev_tickets").select("id, status, github_number, branch, updated_at").in("id", ids) : { data: [] as any[] };
    const missing = ids.filter((i) => !(ts || []).some((t: any) => Number(t.id) === i));
    if (missing.length) return { success: false, status: 404, error: `${missing.map((i) => "SN-" + i).join(", ")} doesn't exist.` };
    const shut = (ts || []).find((t: any) => !["triage", "backlog", "in_progress", "in_review"].includes(t.status));
    if (shut) return { success: false, status: 409, error: `SN-${shut.id} has already moved past a branch (${shut.status.replace("_", " ")}).` };
    const base = await gh(`/repos/${REPO}/git/ref/heads/pre-release`);
    const sha = base?.object?.sha;
    if (!sha) return { success: false, status: 502, error: "Couldn't read pre-release from GitHub." };
    const w = await ghWrite("POST", `/repos/${REPO}/git/refs`, { ref: `refs/heads/${name}`, sha });
    await logWrite(sb, who, "create_branch", w.ok, { branch: name, from: "pre-release", sha, tickets: ids, status: w.status, error: w.ok ? undefined : w.data?.message });
    if (!w.ok) {
      if (w.status === 422) return { success: false, status: 409, error: `${name} already exists on GitHub — pick another name, or put the tickets on it instead.` };
      return { success: false, status: 502, error: writeRefused(w.status, w.data) };
    }
    const now = new Date().toISOString();
    for (const t of ts || []) {
      const status = ["triage", "backlog"].includes(t.status) ? "in_progress" : t.status;
      const { data: row } = await sb.from("dev_tickets").update({ branch: name, branch_done: false, branch_done_at: null, status, closed_at: null, updated_at: now })
        .eq("id", t.id).eq("updated_at", t.updated_at).select("id").maybeSingle();
      if (!row) { run.summary.errors.push(`SN-${t.id} changed at the same moment — not moved`); continue; }
      await sb.from("dev_ticket_events").insert({ ticket_id: t.id, kind: "branch", actor_name: who.name, actor_id: who.id, from_value: t.branch || null, to_value: name, note: `Started ${name}` });
      if (status !== t.status) await sb.from("dev_ticket_events").insert({ ticket_id: t.id, kind: "status", actor_name: who.name, actor_id: who.id, from_value: t.status, to_value: status });
      await run.link(t, "branch", name, { url: treeUrl(name), title: name, state: "active", head_sha: sha }, `Branch ${name}`);
    }
    await run.branchRow(name);
    return { success: true, branch: name, url: treeUrl(name), skipped: run.summary.errors };
  }

  const name = String(b.name || "").trim();
  if (!name) return { success: false, error: "Which branch?" };
  const isBase = name === "main" || name === "pre-release";

  if (action === "delete_branch") {
    if (isBase) return { success: false, status: 403, error: `${name} can't be deleted from here.` };
    // Fresh from GitHub, never the cache: the branch may have moved since.
    const row = await run.branchRow(name);
    if (!row) return { success: false, status: 404, error: `${name} is already gone.` };
    const path = name.split("/").map(encodeURIComponent).join("/");
    const br = await gh(`/repos/${REPO}/branches/${path}`);
    if (br?.protected) return { success: false, status: 403, error: `${name} is protected on GitHub.` };
    if (!row.merged) return { success: false, status: 409, error: `${name} has ${row.ahead} commit${row.ahead === 1 ? "" : "s"} that ${row.ahead === 1 ? "isn't" : "aren't"} on pre-release — only fully merged branches can be deleted here.` };
    // A branch made a moment ago is 0 ahead too, so "merged" alone isn't
    // enough: one still carrying open tickets is somebody's work (the board
    // hides Delete for it; this is the server saying the same).
    const { data: open } = await sb.from("dev_tickets").select("id").eq("branch", name).in("status", ["triage", "backlog", "in_progress", "in_review"]).limit(1);
    if ((open || []).length) return { success: false, status: 409, error: `${name} still has open tickets on it — move them off first.` };
    const w = await ghWrite("DELETE", `/repos/${REPO}/git/refs/heads/${path}`);
    await logWrite(sb, who, "delete_branch", w.ok, { branch: name, sha: row.sha, status: w.status, error: w.ok ? undefined : w.data?.message });
    if (!w.ok) return { success: false, status: 502, error: writeRefused(w.status, w.data) };
    await sb.from("github_branches").delete().eq("name", name);
    await sb.from("dev_ticket_links").update({ state: "deleted", updated_at: new Date().toISOString() }).eq("kind", "branch").eq("ref", name);
    return { success: true, deleted: name };
  }

  if (action === "link_branch") {
    if (isBase) return { success: false, error: `${name} isn't a ticket's branch.` };
    const id = Number(b.ticket_id);
    const { data: t } = await sb.from("dev_tickets").select("id, status, github_number").eq("id", id).maybeSingle();
    if (!t) return { success: false, status: 404, error: `SN-${id} doesn't exist.` };
    await run.link(t, "branch", name, { url: treeUrl(name), title: name, state: "active" }, `Branch ${name} (linked by hand)`);
    await logWrite(sb, who, "link_branch", true, { branch: name, ticket: id });
    const row = await run.branchRow(name);
    return { success: true, branch: row };
  }

  // mark_branch
  if (isBase) return { success: false, error: `${name} is a base branch already.` };
  const release = !!b.release;
  const { error } = await sb.from("github_branches").update({
    marked_kind: release ? "release" : null, marked_by: who.name, marked_by_id: who.id, marked_at: new Date().toISOString(),
  }).eq("name", name);
  if (error) return { success: false, status: 500, error: error.message };
  await logWrite(sb, who, "mark_branch", true, { branch: name, release });
  const row = await run.branchRow(name);
  return { success: true, branch: row };
}

// Same user > role > default rule as dev-tickets; dev-tracker is off for every role.
async function holdsDevTracker(sb: Sb, name: string, role: string) {
  const { data } = await sb.from("feature_overrides").select("subject_type, subject, enabled").eq("feature_key", "dev-tracker");
  const u = (data || []).find((r: any) => lc(r.subject_type) === "user" && lc(r.subject) === lc(name));
  if (u) return !!u.enabled;
  const r = (data || []).find((r: any) => lc(r.subject_type) === "role" && lc(r.subject) === roleSlug(role));
  return r ? !!r.enabled : false;
}

Deno.serve(async (req: Request) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: corsHeaders });
  if (req.method !== "POST") return json({ success: false, error: "POST only" }, 405);
  const sb = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!);
  const url = new URL(req.url);

  // ---- a GitHub delivery ----
  const event = req.headers.get("x-github-event");
  if (event) {
    const raw = await req.text();
    const delivery = req.headers.get("x-github-delivery");
    if (!(await signatureOk(raw, req.headers.get("x-hub-signature-256")))) {
      await sb.from("github_sync_log").insert({ kind: "webhook", event, delivery_id: delivery, ok: false, detail: { error: "bad or missing signature" } });
      return json({ success: false, error: "bad signature" }, 401);
    }
    if (event === "ping") return json({ success: true, pong: true });
    let p: any;
    try { p = JSON.parse(raw); } catch { return json({ success: false, error: "bad JSON" }, 400); }
    // Answer GitHub at once (it gives up after 10 s); the work carries on.
    const work = handleDelivery(sb, event, delivery, p);
    // deno-lint-ignore no-explicit-any
    const rt = (globalThis as any).EdgeRuntime;
    if (rt && typeof rt.waitUntil === "function") { rt.waitUntil(work); return json({ success: true, queued: true }, 202); }
    await work;
    return json({ success: true });
  }

  // ---- the nightly reconcile ----
  if (url.searchParams.get("trigger") === "cron") {
    if (url.searchParams.get("secret") !== SYNC_SECRET) return json({ success: false, error: "forbidden" }, 403);
    // The secret is in a PUBLIC repo, so anyone can press this. It can only
    // start a reconcile, but each one spends GitHub API calls per branch, and
    // a burst would use up the App's hourly limit and stall the webhook and
    // Start a branch (2026-11-29 launch review). The cron runs nightly, so one
    // per 15 minutes costs it nothing. The page's Sync button (PIN) is exempt.
    const { data: recent } = await sb.from("github_sync_log").select("created_at").eq("kind", "reconcile")
      .gte("created_at", new Date(Date.now() - 15 * 60000).toISOString()).limit(1);
    if ((recent || []).length) return json({ success: false, error: "A reconcile ran in the last 15 minutes." }, 429);
    const r = await runReconcile(sb, { name: "GitHub (nightly)", id: null });
    return json({ success: r.ok, ...r });
  }

  // ---- "Sync with GitHub" from the Development page ----
  // CLAUDE (dev-mcp, 0209): service-role bearer + x-act-as: <users.id>, the
  // same as dev-tickets — start/delete branch, delete ticket, sync (see below).
  // Written as "Claude, for <name>".
  const actAs = req.headers.get("x-act-as") || "";
  const svc = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") || "";
  const bearer = (req.headers.get("authorization") || "").replace(/^Bearer\s+/i, "");
  const viaClaude = !!actAs && bearer.length === svc.length && svc.length > 0 && [...bearer].reduce((d, c, i) => d | (c.charCodeAt(0) ^ svc.charCodeAt(i)), 0) === 0;
  if (actAs && !viaClaude) return json({ success: false, error: "Not allowed." }, 401);
  let u: any = null;
  if (viaClaude) {
    ({ data: u } = await sb.from("users").select("id, name, role").eq("id", actAs).maybeSingle());
    if (!u) return json({ success: false, error: "That connector key belongs to someone no longer on the roster." }, 401);
  } else {
    const pin = req.headers.get("x-user-pin") || "";
    if (!pin) return json({ success: false, error: "Sign in again — your session has no PIN." }, 401);
    ({ data: u } = await sb.from("users").select("id, name, role").eq("pin", pin).maybeSingle());
    if (!u) return json({ success: false, error: "Only a real account can sync (test accounts can't)." }, 403);
  }
  if (!(await holdsDevTracker(sb, String(u.name || ""), String(u.role || "")))) {
    return json({ success: false, error: "The development tracker isn't switched on for you." }, 403);
  }
  let b: any = {};
  try { b = await req.json(); } catch { /* empty body is fine */ }
  const action = String(b.action || "reconcile");
  // Through Claude (2026-11-30, Nick: "make sure the claude connector is as
  // capable as possible … I don't mind Claude having very good access"): start
  // and delete branches, delete tickets, sync, and merge into pre-release (two
  // steps: a preview, then the exact confirm phrase). Still not start_work (the
  // old one-ticket branch), link/mark (the suite's own tidying) — and nothing
  // here touches main. Deletes and merges can't be undone, so the connector's
  // instructions tell Claude to get the person's yes first.
  if (viaClaude && !["start_branch", "delete_branch", "delete_ticket", "reconcile", "merge_branch"].includes(action)) {
    return json({ success: false, error: `Through Claude: start_branch, delete_branch, delete_ticket, merge_branch or reconcile — not ${action}.` }, 403);
  }
  const first = String(u.name || "").trim().split(/\s+/)[0];
  const who = { name: viaClaude ? `Claude, for ${first}` : String(u.name), id: String(u.id) };
  if (action === "reconcile") {
    // A loop in a Claude session mustn't burn the App's hourly GitHub limit:
    // through Claude, at most one sync every two minutes.
    if (viaClaude) {
      const { data: recent } = await sb.from("github_sync_log").select("created_at").eq("kind", "reconcile")
        .gte("created_at", new Date(Date.now() - 2 * 60000).toISOString()).limit(1);
      if ((recent || []).length) return json({ success: false, error: "Synced with GitHub less than two minutes ago — the board is current." }, 429);
    }
    const days = Number(b.days) > 0 && Number(b.days) <= 30 ? Number(b.days) : undefined;
    const r = await runReconcile(sb, who, days);
    return json({ success: r.ok, ...r });
  }
  if (!["start_work", "start_branch", "delete_branch", "link_branch", "mark_branch", "delete_ticket", "merge_branch"].includes(action)) return json({ success: false, error: "Unknown action" }, 400);
  try {
    const r = action === "delete_ticket" ? await deleteTicket(sb, who, b)
      : action === "merge_branch" ? await mergeBranchAction(sb, who, b)
      : await branchAction(sb, who, action, b);
    if (r.success && !r.preview) await broadcastChange();
    return json(r, r.success ? 200 : (r.status || 400));
  } catch (e) {
    return json({ success: false, error: (e as Error).message }, 500);
  }
});

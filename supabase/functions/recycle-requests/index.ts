import "jsr:@supabase/functions-js/edge-runtime.d.ts";
import { createClient } from "jsr:@supabase/supabase-js@2";

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type, x-user-pin",
};

// Recycle-out-of-inventory requests. Replaces the old email flow: stores log
// each recycled item here as a line item (SKU / qty / per-unit cost) and the
// DM reconciles per-store cost totals at month end, ticking lines as reviewed.
// Scoped by store, same model as shopify_claims. Each line also carries a
// reason slug (0145) so the review tab can filter and total by it.

function parseMoney(v: unknown): number | null {
  if (v === null || v === "" || v === undefined) return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
}

function jsonResponse(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...corsHeaders, "Content-Type": "application/json" },
  });
}

// Realtime "ping": after a successful write, tell signed-in clients this tool
// changed so they re-run their check (which re-fetches through the edge fn — no
// table data travels over realtime). Wrapped so it can never break the write.
async function broadcastChange(tool: string, store: string | null) {
  try {
    const url = Deno.env.get("SUPABASE_URL")!;
    const key = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;
    await fetch(`${url}/realtime/v1/api/broadcast`, {
      method: "POST",
      headers: { "Content-Type": "application/json", apikey: key, Authorization: `Bearer ${key}` },
      body: JSON.stringify({
        messages: [{ topic: "speeks-notify", event: "changed", payload: { tool, store: store ? String(store).toUpperCase() : null, ts: Date.now() } }],
      }),
    });
  } catch (_) { /* best-effort */ }
}

// Drop a row on the email-notification queue — the twin of broadcastChange
// above. That one tells an already-open page to refresh; this one tells the
// people who aren't looking at the site right now.
//
// All this has to do is describe WHO CARES. The notify function resolves
// audience -> people -> their preferences -> an address, and batches whatever is
// outstanding into one message. Leaving audienceStores/audienceRoles null means
// "everybody".
//
// Best-effort and never throws, for the same reason broadcastChange isn't
// awaited for its result: failing to notify must never fail the write itself.
// See migration 0033 for the audience axes and the category list.
async function queueNotification(n: {
  category: string; kind: string; title: string; body?: string; link?: string;
  store?: string | null; audienceStores?: string[] | null; audienceRoles?: string[] | null;
  audienceUser?: string | null; excludeUser?: string | null; priority?: "normal" | "high";
  // The feature_overrides key of the surface this notification is about, so
  // notify can drop anyone whose Feature Access hides it. See notifys
  // featureAllows: the roles above stay the DEFAULT, an override moves an
  // individual either way. Null = no gated surface (an announcement board, a
  // store message) and roles alone are the whole answer.
  audienceFeature?: string | null;
}) {
  try {
    const sb = createClient(
      Deno.env.get("SUPABASE_URL")!,
      Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!,
    );
    await sb.from("notify_queue").insert({
      category: n.category, kind: n.kind, title: n.title, body: n.body ?? null,
      link: n.link ?? null,
      store: n.store ? String(n.store).toUpperCase() : null,
      audience_stores: n.audienceStores ?? null,
      audience_roles: n.audienceRoles ?? null,
      audience_user: n.audienceUser ? String(n.audienceUser).trim().toLowerCase() : null,
      exclude_user: n.excludeUser ? String(n.excludeUser).trim().toLowerCase() : null,
      priority: n.priority ?? "normal",
      audience_feature: n.audienceFeature ?? null,
    });
  } catch (_) { /* best-effort */ }
}

// ---- Editing a line (0225) --------------------------------------------------
// Any line can be edited in any month. While the line's month is still open the
// change goes straight in; once it has ended (its totals have been reported) a
// change from anyone but the DM is held as a request for the DM to approve or
// deny — the same gate as a delete request. The DM's own edits always go
// straight in: they are the one who would approve them.
//
// Unlike every other action here, these resolve WHO is asking from the
// x-user-pin header (the Projects pattern), not from a name in the body. The
// gate is the whole point of the feature, and a role read off the browser is a
// gate anyone can step round by editing sessionStorage.

const EDIT_FIELDS = ["sku", "reason", "description", "quantity", "cost", "value"] as const;
const REASONS = ["poor_testing", "damaged", "low_value", "other"];
const LABEL: Record<string, string> = {
  sku: "SKU", reason: "Reason", description: "Description",
  quantity: "Qty", cost: "Unit cost", value: "Value",
};

type Asker = { id: string | null; name: string; role: string; store: string };

async function resolveAsker(sb: any, req: Request): Promise<Asker | null> {
  const pin = req.headers.get("x-user-pin") || "";
  if (!pin) return null;
  const { data: u } = await sb.from("users").select("id, name, role, store").eq("pin", pin).maybeSingle();
  if (!u) return null;
  return {
    id: u.id != null ? String(u.id) : null,
    name: String(u.name || "").trim(),
    role: String(u.role || "").toLowerCase().trim(),
    store: String(u.store || "").toUpperCase().trim(),
  };
}

const isDM = (a: Asker) => a.role === "district manager";
const isCorp = (a: Asker) => ["district manager", "ceo", "mocd"].includes(a.role);

// "YYYY-MM" of a moment in Central time. Month end is a Central-time event for
// the stores, so a line filed at 8pm CT on the 31st belongs to that month even
// though it is already the 1st in UTC.
function centralMonth(d: Date): string {
  const p = new Intl.DateTimeFormat("en-US", { timeZone: "America/Chicago", year: "numeric", month: "2-digit" })
    .formatToParts(d);
  const y = p.find((x) => x.type === "year")?.value;
  const m = p.find((x) => x.type === "month")?.value;
  return `${y}-${m}`;
}
const monthClosed = (createdAt: string) => centralMonth(new Date(createdAt)) < centralMonth(new Date());

// Clean the proposed values and keep only the ones that actually differ from the
// row. Returns an error string, or {proposed, changes} where changes is
// {field: [old, new]} — the shape edit_history stores.
function diffEdit(row: any, raw: any): { error: string } | { proposed: Record<string, unknown>; changes: Record<string, [unknown, unknown]> } {
  const proposed: Record<string, unknown> = {};
  const changes: Record<string, [unknown, unknown]> = {};
  const src = raw && typeof raw === "object" ? raw : {};
  for (const f of EDIT_FIELDS) {
    if (!(f in src)) continue;
    let v: unknown = src[f];
    if (f === "sku") {
      v = String(v ?? "").trim();
      if (!v) return { error: "SKU can't be blank" };
    } else if (f === "description") {
      v = String(v ?? "").trim();
      if (!v) return { error: "Description can't be blank" };
    } else if (f === "reason") {
      v = String(v ?? "").trim();
      if (!REASONS.includes(v as string)) return { error: "Pick a reason" };
    } else if (f === "quantity") {
      const n = Math.floor(Number(v));
      if (!Number.isFinite(n) || n < 1) return { error: "Quantity must be at least 1" };
      v = n;
    } else if (f === "cost") {
      const n = parseMoney(v);
      if (n == null || n < 0) return { error: "Enter the unit cost" };
      v = n;
    } else if (f === "value") {
      const n = parseMoney(v);
      if (n != null && n < 0) return { error: "Value can't be negative" };
      v = n;
    }
    const old = row[f] ?? null;
    const same = (f === "cost" || f === "value")
      ? (old == null ? v == null : v != null && Number(old) === Number(v))
      : String(old ?? "") === String(v ?? "");
    if (same) continue;
    proposed[f] = v;
    changes[f] = [old, v];
  }
  return { proposed, changes };
}

// One line of plain English for an email: "Qty 1 → 2, Unit cost $5.00 → $6.00".
function describeChanges(changes: Record<string, [unknown, unknown]>): string {
  const fmt = (f: string, v: unknown) => v == null || v === "" ? "blank"
    : (f === "cost" || f === "value") ? `$${Number(v).toFixed(2)}` : String(v);
  return Object.entries(changes)
    .map(([f, [a, b]]) => f === "description" ? "Description changed" : `${LABEL[f] || f} ${fmt(f, a)} → ${fmt(f, b)}`)
    .join(", ");
}

const MGR_ROLES = ["manager", "owner (manager)", "assistant manager"];

Deno.serve(async (req: Request) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: corsHeaders });

  const supabase = createClient(
    Deno.env.get("SUPABASE_URL")!,
    Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!,
  );

  if (req.method === "POST") {
    try {
      const body = JSON.parse(await req.text());
      const action = body.action;

      // ---- Log a new shrinkage request ----
      if (action === "submit_request") {
        const store = String(body.store || "").toUpperCase();
        const sku = String(body.sku || "").trim();
        const quantity = Math.floor(Number(body.quantity));
        if (!store || !sku) {
          return jsonResponse({ success: false, error: "Store and SKU are required" }, 400);
        }
        if (!Number.isFinite(quantity) || quantity < 1) {
          return jsonResponse({ success: false, error: "Quantity must be at least 1" }, 400);
        }
        // Why it is being recycled — one of a fixed list (migration 0145). The form
        // requires it; here an UNKNOWN value is refused but a missing one is let
        // through, so a page still on the old cached speeks.js (no dropdown) keeps
        // working until it reloads. Those rows read as "No reason" on review.
        const REASONS = ["poor_testing", "damaged", "low_value", "other"];
        const reason = body.reason ? String(body.reason).trim() : null;
        if (reason && !REASONS.includes(reason)) {
          return jsonResponse({ success: false, error: "Unknown reason" }, 400);
        }
        const record = {
          store,
          sku,
          reason,
          description: body.description ? String(body.description).trim() : null,
          quantity,
          value: parseMoney(body.value), // resale value of the item (optional)
          cost: parseMoney(body.cost),   // store's cost PER UNIT
          created_by: body.created_by ? String(body.created_by).trim() : null,
        };
        const { data, error } = await supabase.from("recycle_requests").insert(record).select().single();
        if (error) return jsonResponse({ success: false, error: error.message }, 500);
        await broadcastChange("recycle", store);
        // Awaiting a verdict from the DM — the review side of the tool.
        await queueNotification({
          category: "requests",
          kind: "recycle_request",
          title: `Shrinkage request — ${store}`,
          body: `${quantity} × ${sku}${record.description ? ` (${record.description})` : ""} submitted by ${record.created_by || "a store"} and waiting on a verdict.`,
          link: "operations.html",
          store,
          audienceRoles: ["district manager", "ceo"],
          audienceFeature: "tool-recycle-inventory",
          excludeUser: record.created_by,
        });
        return jsonResponse({ success: true, data });
      }

      // ---- DM review: approve/classify a line (or clear the review).
      //      "against" = truly recycled out of inventory, "for" = recycled item
      //      was a tool for store use, "ignore" = cost was consolidated into
      //      another SKU (excluded from cost totals client-side), "denied" =
      //      the DM rejected the request — do NOT recycle the item. Any verdict
      //      other than "denied" reads as approved on the manager's side. ----
      if (action === "set_reviewed") {
        const id = String(body.id || "");
        if (!id) return jsonResponse({ success: false, error: "Missing id" }, 400);
        const reviewed = !!body.reviewed;
        const verdict = ["for", "against", "ignore", "denied"].includes(body.verdict) ? body.verdict : null;
        if (reviewed && !verdict) {
          return jsonResponse({ success: false, error: "Verdict must be 'for', 'against', 'ignore' or 'denied'" }, 400);
        }
        const { data: row, error } = await supabase.from("recycle_requests")
          .update({
            reviewed_at: reviewed ? new Date().toISOString() : null,
            reviewed_by: reviewed ? (body.reviewed_by ? String(body.reviewed_by).trim() : null) : null,
            review_verdict: reviewed ? verdict : null,
          })
          .eq("id", id).select("store, sku, quantity, created_by").single();
        if (error) return jsonResponse({ success: false, error: error.message }, 500);
        await broadcastChange("recycle", null);
        // The verdict is the answer the store has been waiting on, so it goes back
        // down to them. CLEARING a review (reviewed=false) is the DM undoing their
        // own click, not news — stay silent, or an accidental double-click emails
        // the store twice about nothing.
        if (reviewed && row?.store) {
          const st = String(row.store).toUpperCase();
          const line = `${row.quantity} × ${row.sku}`;
          await queueNotification({
            category: "requests",
            kind: "recycle_verdict",
            title: verdict === "denied"
              ? `Shrinkage request denied — ${st}`
              : `Shrinkage request approved — ${st}`,
            body: verdict === "denied"
              ? `${line} was not approved. Do not recycle the item.`
              : `${line} was approved${verdict === "for" ? " as a tool for store use" : ""}.`,
            link: "operations.html",
            store: st,
            audienceStores: [st],
            audienceRoles: ["manager", "owner (manager)", "assistant manager"],
            audienceFeature: "tool-recycle-inventory",
            excludeUser: body.reviewed_by ? String(body.reviewed_by).trim() : null,
          });
        }
        return jsonResponse({ success: true });
      }

      // ---- Store ticks "Recycled in POS" on an approved line (0159), or unticks
      //      it. Stamps who did it so the manager and ASM can see whether one of
      //      them already has. Only a For/Against verdict can carry the tick — a
      //      pending, denied or ignored line has nothing to recycle yet. No
      //      notification: it's the store telling itself, not news upstream. ----
      if (action === "set_pos_done") {
        const id = String(body.id || "");
        if (!id) return jsonResponse({ success: false, error: "Missing id" }, 400);
        const done = !!body.done;
        const by = body.by ? String(body.by).trim() : null;
        const { data: cur, error: selErr } = await supabase.from("recycle_requests")
          .select("review_verdict").eq("id", id).single();
        if (selErr) return jsonResponse({ success: false, error: selErr.message }, 500);
        if (done && !["for", "against"].includes(cur?.review_verdict)) {
          return jsonResponse({ success: false, error: "The DM hasn't approved this line For or Against store yet" }, 400);
        }
        const patch = done
          ? { pos_done_at: new Date().toISOString(), pos_done_by: by }
          : { pos_done_at: null, pos_done_by: null };
        const { error } = await supabase.from("recycle_requests").update(patch).eq("id", id);
        if (error) return jsonResponse({ success: false, error: error.message }, 500);
        await broadcastChange("recycle", null);
        return jsonResponse({ success: true, data: patch });
      }

      // ---- DM note on a line (empty note clears it). The note timestamp also
      //      drives the manager-side "new activity" alert. ----
      if (action === "save_dm_note") {
        const id = String(body.id || "");
        if (!id) return jsonResponse({ success: false, error: "Missing id" }, 400);
        const note = body.note ? String(body.note).trim() : "";
        const { data: dmRow, error } = await supabase.from("recycle_requests")
          .update({
            dm_note: note || null,
            dm_note_by: note ? (body.by ? String(body.by).trim() : null) : null,
            dm_note_at: note ? new Date().toISOString() : null,
          })
          .eq("id", id).select("store").single();
        if (error) return jsonResponse({ success: false, error: error.message }, 500);
        await broadcastChange("recycle", null);
        // Legacy single-field path — the note UI posts add_note instead, so in
        // practice this does not fire. Kept in step with add_note so that if
        // anything ever does call it the store still hears about the note. Only a
        // real note is news; clearing one lands here too and must stay silent.
        if (note && dmRow?.store) {
          const st = String(dmRow.store).toUpperCase();
          await queueNotification({
            category: "requests",
            kind: "recycle_dm_note",
            title: `Shrinkage note from the DM — ${st}`,
            body: note.slice(0, 300),
            link: "operations.html",
            store: st,
            audienceStores: [st],
            audienceRoles: ["manager", "owner (manager)", "assistant manager"],
            audienceFeature: "tool-recycle-inventory",
            excludeUser: body.by ? String(body.by).trim() : null,
          });
        }
        return jsonResponse({ success: true });
      }

      // ---- Append a note to a line's back-and-forth thread (DM or manager).
      //      Notes are never overwritten: each message is a thread entry. The
      //      latest message per side is mirrored into dm_note*/mgr_reply* so
      //      the alert logic (dm_note_at / mgr_reply_at) keeps working. ----
      if (action === "add_note") {
        const id = String(body.id || "");
        const text = body.text ? String(body.text).trim() : "";
        const role = body.role === "dm" ? "dm" : "mgr";
        if (!id) return jsonResponse({ success: false, error: "Missing id" }, 400);
        if (!text) return jsonResponse({ success: false, error: "Empty note" }, 400);
        const { data: row, error: selErr } = await supabase.from("recycle_requests")
          .select("note_thread, store, sku, quantity").eq("id", id).single();
        if (selErr) return jsonResponse({ success: false, error: selErr.message }, 500);
        const thread = Array.isArray(row?.note_thread) ? row.note_thread : [];
        const at = new Date().toISOString();
        const by = body.by ? String(body.by).trim() : null;
        thread.push({ role, text, by, at });
        const patch: Record<string, unknown> = { note_thread: thread };
        if (role === "dm") { patch.dm_note = text; patch.dm_note_by = by; patch.dm_note_at = at; }
        else { patch.mgr_reply = text; patch.mgr_reply_by = by; patch.mgr_reply_at = at; }
        const { error } = await supabase.from("recycle_requests").update(patch).eq("id", id);
        if (error) return jsonResponse({ success: false, error: error.message }, 500);
        await broadcastChange("recycle", null);
        // THIS is the path the tool actually uses for both sides of the thread —
        // the note UI posts add_note, never save_dm_note / save_mgr_reply. Those two
        // older single-field actions keep their own hooks below in case anything
        // still calls them, but a hook here is the one that fires in practice.
        {
          const st = row?.store ? String(row.store).toUpperCase() : null;
          const line = row?.sku ? `${row.quantity} × ${row.sku}` : null;
          await queueNotification({
            category: "requests",
            kind: role === "dm" ? "recycle_dm_note" : "recycle_reply",
            title: role === "dm"
              ? `Shrinkage note from the DM${st ? ` — ${st}` : ""}`
              : `Shrinkage reply from ${by || "a manager"}${st ? ` — ${st}` : ""}`,
            body: [line, text].filter(Boolean).join(" — ").slice(0, 300),
            link: "operations.html",
            store: st,
            // A DM note is for the store that raised it; a manager's reply goes back
            // up to the corp side, which is not store-scoped.
            audienceStores: role === "dm" && st ? [st] : null,
            audienceRoles: role === "dm"
              ? ["manager", "owner (manager)", "assistant manager"]
              : ["district manager", "ceo"],
            audienceFeature: "tool-recycle-inventory",
            excludeUser: by,
          });
        }
        return jsonResponse({ success: true, entry: { role, text, by, at } });
      }

      // ---- Manager replies to the DM's note (empty reply clears it). The
      //      reply timestamp drives the DM-side "manager replied" alert. ----
      if (action === "save_mgr_reply") {
        const id = String(body.id || "");
        if (!id) return jsonResponse({ success: false, error: "Missing id" }, 400);
        const reply = body.reply ? String(body.reply).trim() : "";
        const { error } = await supabase.from("recycle_requests")
          .update({
            mgr_reply: reply || null,
            mgr_reply_by: reply ? (body.by ? String(body.by).trim() : null) : null,
            mgr_reply_at: reply ? new Date().toISOString() : null,
          })
          .eq("id", id);
        if (error) return jsonResponse({ success: false, error: error.message }, 500);
        await broadcastChange("recycle", null);
        // Only a real reply is news. Clearing one (empty string) also lands here
        // and must stay silent, or deleting a note would read as writing one.
        if (reply) {
          await queueNotification({
            category: "requests",
            kind: "recycle_reply",
            title: "Shrinkage reply from a manager",
            body: reply.slice(0, 300),
            link: "operations.html",
            audienceRoles: ["district manager", "ceo"],
            audienceFeature: "tool-recycle-inventory",
            excludeUser: body.by ? String(body.by).trim() : null,
          });
        }
        return jsonResponse({ success: true });
      }

      // ---- Viewer opened their requests: stamp the lines as seen so the
      //      NEW dots / alerts stop for them. role 'dm' stamps the DM's side;
      //      anything else stamps the manager's (backward compatible). ----
      if (action === "mark_seen") {
        const ids = Array.isArray(body.ids) ? body.ids.map((x: unknown) => String(x)).filter(Boolean) : [];
        if (!ids.length) return jsonResponse({ success: true });
        const patch = body.role === "dm"
          ? { dm_seen_at: new Date().toISOString() }
          : { manager_seen_at: new Date().toISOString() };
        const { error } = await supabase.from("recycle_requests")
          .update(patch)
          .in("id", ids);
        if (error) return jsonResponse({ success: false, error: error.message }, 500);
        return jsonResponse({ success: true });
      }

      // ---- Manager asks for a line to be removed. Nothing is deleted here —
      //      the flag puts it in the DM/CEO approval queue (same model as the
      //      insurance-claims delete requests). ----
      if (action === "request_delete") {
        const id = String(body.id || "");
        if (!id) return jsonResponse({ success: false, error: "Missing id" }, 400);
        const who = body.requested_by ? String(body.requested_by).trim() : null;
        // .select() so the notification can name the line — see the twin of this
        // hook in shopify-claims for why this is filed under `requests`.
        const { data: line, error } = await supabase.from("recycle_requests")
          .update({
            delete_requested_at: new Date().toISOString(),
            delete_requested_by: who,
          })
          .eq("id", id)
          .select("store, sku, description").maybeSingle();
        if (error) return jsonResponse({ success: false, error: error.message }, 500);
        await broadcastChange("recycle", null);
        // District Manager only, for the same reason as the claims delete request.
        {
          const store = String(line?.store || "").toUpperCase();
          const sku = String(line?.sku || "").trim();
          const desc = String(line?.description || "").trim();
          await queueNotification({
            category: "requests",
            kind: "recycle_delete_request",
            title: `Delete request — shrinkage line${store ? ` — ${store}` : ""}`,
            body: `${who || "A manager"} asked to delete ${sku || "a line"}${desc ? ` (${desc})` : ""}. Nothing is removed until you approve it.`,
            link: "operations.html",
            store: store || null,
            audienceRoles: ["district manager"],
            audienceFeature: "tool-recycle-inventory",
            excludeUser: who,
          });
        }
        return jsonResponse({ success: true });
      }

      // ---- DM/CEO denies a pending delete request: keep the line, clear the flag. ----
      if (action === "deny_delete") {
        const id = String(body.id || "");
        if (!id) return jsonResponse({ success: false, error: "Missing id" }, 400);
        const { error } = await supabase.from("recycle_requests")
          .update({ delete_requested_at: null, delete_requested_by: null })
          .eq("id", id);
        if (error) return jsonResponse({ success: false, error: error.message }, 500);
        await broadcastChange("recycle", null);
        return jsonResponse({ success: true });
      }

      // ---- Actually delete a line — DM/CEO only (frontend-gated): directly
      //      via their trash button, or by approving a manager's request. ----
      if (action === "delete_request") {
        const id = String(body.id || "");
        if (!id) return jsonResponse({ success: false, error: "Missing id" }, 400);
        const { error } = await supabase.from("recycle_requests").delete().eq("id", id);
        if (error) return jsonResponse({ success: false, error: error.message }, 500);
        await broadcastChange("recycle", null);
        return jsonResponse({ success: true });
      }

      // ---- Edit a line (0225). Straight in while the line's month is open, or
      //      for the DM in any month; after month end anyone else's change is
      //      held in edit_request for the DM. See the block above Deno.serve. ----
      if (action === "edit_line" || action === "approve_edit" || action === "deny_edit" || action === "cancel_edit") {
        const asker = await resolveAsker(supabase, req);
        if (!asker) return jsonResponse({ success: false, error: "Sign in again — your session has no PIN." }, 401);
        const id = String(body.id || "");
        if (!id) return jsonResponse({ success: false, error: "Missing id" }, 400);
        const { data: row, error: selErr } = await supabase.from("recycle_requests").select("*").eq("id", id).maybeSingle();
        if (selErr) return jsonResponse({ success: false, error: selErr.message }, 500);
        if (!row) return jsonResponse({ success: false, error: "That line no longer exists" }, 404);
        const st = String(row.store || "").toUpperCase();
        if (!isCorp(asker) && asker.store !== st) {
          return jsonResponse({ success: false, error: "That line belongs to another store" }, 403);
        }
        const now = new Date().toISOString();
        const history = Array.isArray(row.edit_history) ? row.edit_history : [];
        const lineName = `${row.quantity} × ${row.sku}`;

        if (action === "edit_line") {
          if (row.delete_requested_at) {
            return jsonResponse({ success: false, error: "A delete request is pending on this line" }, 409);
          }
          const d = diffEdit(row, body.changes);
          if ("error" in d) return jsonResponse({ success: false, error: d.error }, 400);
          if (!Object.keys(d.changes).length) return jsonResponse({ success: true, unchanged: true, data: row });

          if (monthClosed(row.created_at) && !isDM(asker)) {
            // Somebody else's request is already waiting — don't quietly replace
            // what the DM is about to read. Your own you can resend.
            const mine = row.edit_requested_by_id ? row.edit_requested_by_id === asker.id
              : String(row.edit_requested_by || "").toLowerCase() === asker.name.toLowerCase();
            if (row.edit_request && !mine) {
              return jsonResponse({ success: false, error: `${row.edit_requested_by || "Someone"} already has a change waiting on the DM for this line` }, 409);
            }
            const patch = {
              edit_request: d.proposed, edit_requested_at: now,
              edit_requested_by: asker.name || null, edit_requested_by_id: asker.id,
            };
            const { data, error } = await supabase.from("recycle_requests").update(patch).eq("id", id).select().single();
            if (error) return jsonResponse({ success: false, error: error.message }, 500);
            await broadcastChange("recycle", st);
            await queueNotification({
              category: "requests",
              kind: "recycle_edit_request",
              title: `Edit request — shrinkage line — ${st}`,
              body: `${asker.name || "A manager"} asked to change ${lineName} from a closed month: ${describeChanges(d.changes)}. Nothing changes until you approve it.`,
              link: "operations.html",
              store: st,
              audienceRoles: ["district manager"],
              audienceFeature: "tool-recycle-inventory",
              excludeUser: asker.name,
            });
            return jsonResponse({ success: true, pending: true, data });
          }

          history.push({ at: now, by: asker.name || null, changes: d.changes });
          const { data, error } = await supabase.from("recycle_requests")
            .update({ ...d.proposed, edit_history: history, last_edited_at: now, last_edited_by: asker.name || null })
            .eq("id", id).select().single();
          if (error) return jsonResponse({ success: false, error: error.message }, 500);
          await broadcastChange("recycle", st);
          // Who needs to hear: the DM when a store changes a line they've already
          // ruled on (the verdict was given on the old numbers), and the store
          // when the DM changes one of theirs. An open-month tweak to a line still
          // awaiting review is just part of filing it — the DM reviews it as is.
          if (isDM(asker)) {
            await queueNotification({
              category: "requests", kind: "recycle_edited",
              title: `Shrinkage line changed by the DM — ${st}`,
              body: `${lineName}: ${describeChanges(d.changes)}.`,
              link: "operations.html", store: st, audienceStores: [st], audienceRoles: MGR_ROLES,
              audienceFeature: "tool-recycle-inventory", excludeUser: asker.name,
            });
          } else if (row.review_verdict) {
            await queueNotification({
              category: "requests", kind: "recycle_edited",
              title: `Reviewed shrinkage line changed — ${st}`,
              body: `${asker.name || "A manager"} changed ${lineName} after you reviewed it: ${describeChanges(d.changes)}.`,
              link: "operations.html", store: st, audienceRoles: ["district manager"],
              audienceFeature: "tool-recycle-inventory", excludeUser: asker.name,
            });
          }
          return jsonResponse({ success: true, data });
        }

        // The rest act on a pending request.
        if (!row.edit_request) return jsonResponse({ success: false, error: "There's no edit request on this line" }, 409);
        const clear = { edit_request: null, edit_requested_at: null, edit_requested_by: null, edit_requested_by_id: null };
        const requester = row.edit_requested_by ? String(row.edit_requested_by) : null;

        if (action === "cancel_edit") {
          const mine = row.edit_requested_by_id ? row.edit_requested_by_id === asker.id
            : String(requester || "").toLowerCase() === asker.name.toLowerCase();
          if (!mine && !isDM(asker)) return jsonResponse({ success: false, error: "Only the person who asked can cancel it" }, 403);
          const { data, error } = await supabase.from("recycle_requests").update(clear).eq("id", id).select().single();
          if (error) return jsonResponse({ success: false, error: error.message }, 500);
          await broadcastChange("recycle", st);
          return jsonResponse({ success: true, data });
        }

        // approve / deny — the DM's call alone.
        if (!isDM(asker)) return jsonResponse({ success: false, error: "Only the DM can approve or deny an edit" }, 403);

        if (action === "deny_edit") {
          const { data, error } = await supabase.from("recycle_requests").update(clear).eq("id", id).select().single();
          if (error) return jsonResponse({ success: false, error: error.message }, 500);
          await broadcastChange("recycle", st);
          await queueNotification({
            category: "requests", kind: "recycle_edit_verdict",
            title: `Shrinkage edit denied — ${st}`,
            body: `Your change to ${lineName} was not approved. The line stays as it was.`,
            link: "operations.html", store: st, audienceStores: [st], audienceRoles: MGR_ROLES,
            audienceFeature: "tool-recycle-inventory", excludeUser: asker.name,
          });
          return jsonResponse({ success: true, data });
        }

        // approve_edit — re-diffed against the row as it is NOW, so a change the
        // DM made in the meantime isn't reverted by an older request.
        const d = diffEdit(row, row.edit_request);
        if ("error" in d) return jsonResponse({ success: false, error: d.error }, 400);
        if (Object.keys(d.changes).length) {
          history.push({ at: now, by: requester, approved_by: asker.name || null, changes: d.changes });
        }
        const patch = Object.keys(d.changes).length
          ? { ...d.proposed, ...clear, edit_history: history, last_edited_at: now, last_edited_by: requester }
          : clear;
        const { data, error } = await supabase.from("recycle_requests").update(patch).eq("id", id).select().single();
        if (error) return jsonResponse({ success: false, error: error.message }, 500);
        await broadcastChange("recycle", st);
        await queueNotification({
          category: "requests", kind: "recycle_edit_verdict",
          title: `Shrinkage edit approved — ${st}`,
          body: `Your change to ${lineName} was approved${Object.keys(d.changes).length ? `: ${describeChanges(d.changes)}` : ""}.`,
          link: "operations.html", store: st, audienceStores: [st], audienceRoles: MGR_ROLES,
          audienceFeature: "tool-recycle-inventory", excludeUser: asker.name,
        });
        return jsonResponse({ success: true, data });
      }

      return jsonResponse({ success: false, error: "Unknown action" }, 400);
    } catch (err: any) {
      return jsonResponse({ success: false, error: err.message }, 500);
    }
  }

  // ---- GET: list requests for the requested store(s); no stores param = all
  //      stores (DM/CEO oversight). Month bucketing happens client-side; cap
  //      the window server-side so the payload stays bounded as history grows. ----
  const url = new URL(req.url);
  const storesParam = url.searchParams.get("stores") || url.searchParams.get("store") || "";
  const stores = storesParam.split(",").map((s) => s.trim().toUpperCase()).filter(Boolean);

  const since = new Date();
  since.setUTCDate(1);
  since.setUTCMonth(since.getUTCMonth() - 12); // current month + 12 prior
  let query = supabase.from("recycle_requests").select("*")
    .gte("created_at", since.toISOString())
    .order("created_at", { ascending: false });
  if (stores.length) query = query.in("store", stores);

  const { data, error } = await query;
  if (error) return jsonResponse({ success: false, error: error.message }, 500);
  return jsonResponse({ success: true, data: data || [] });
});

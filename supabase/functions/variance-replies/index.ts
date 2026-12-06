import "jsr:@supabase/functions-js/edge-runtime.d.ts";
import { createClient } from "jsr:@supabase/supabase-js@2";

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
};

// Variance Replies. The DM uploads the ≤ -10% variance line items per store
// per period (parsed client-side from their Excel sheet); store managers
// explain each line (gm_note), the DM responds (dm_note), managers reply back
// (mgr_reply). Tables: variance_reply_periods + variance_reply_items.

const NOTE_FIELDS = new Set(["gm_note", "dm_note", "mgr_reply"]);
const MANAGER_REPLY_DAYS = 7; // managers get a week from upload

function jsonResponse(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...corsHeaders, "Content-Type": "application/json" },
  });
}

function parseNum(v: unknown): number | null {
  if (v === null || v === "" || v === undefined) return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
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

// The DM uploads the ≤-10% line items (this tool) and the team variance report
// (the "Submit Variance Report" tool → variance_entries) at the same time for
// the same store + date range. Pull that matching team-variance entry so it can
// be shown as context above the reply lines. Prefers an exact store+range match
// (both uploaded together); otherwise the store's closest entry within ~3 weeks.
async function getTeamVariance(supabase: any, period: any) {
  const { data: exact } = await supabase.from("variance_entries")
    .select("id, store_pct, date_from, date_to")
    .eq("store", period.store)
    .eq("date_from", period.date_from)
    .eq("date_to", period.date_to)
    .order("created_at", { ascending: false })
    .limit(1).maybeSingle();

  let entry = exact;
  if (!entry) {
    const { data: near } = await supabase.from("variance_entries")
      .select("id, store_pct, date_from, date_to")
      .eq("store", period.store)
      .order("date_to", { ascending: false });
    const target = new Date(period.date_to).getTime();
    const WINDOW = 21 * 86400000;
    entry = (near || [])
      .map((e: any) => ({ e, d: Math.abs(new Date(e.date_to).getTime() - target) }))
      .filter((x: any) => x.d <= WINDOW)
      .sort((a: any, b: any) => a.d - b.d)
      .map((x: any) => x.e)[0] || null;
  }
  if (!entry) return null;

  const { data: emps } = await supabase.from("variance_employee_entries")
    .select("employee_name, variance_pct").eq("entry_id", entry.id).order("employee_name");
  return {
    total: entry.store_pct,
    date_from: entry.date_from,
    date_to: entry.date_to,
    exact: !!exact, // false → dates differ from the reply period; show its own range
    employees: (emps || []).map((e: any) => ({ name: e.employee_name, val: e.variance_pct })),
  };
}

// Base64 (from the browser's FileReader) → bytes for a Storage upload.
function b64ToBytes(b64: string): Uint8Array {
  const clean = b64.includes(",") ? b64.slice(b64.indexOf(",") + 1) : b64;
  const bin = atob(clean);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

const RAW_BUCKET = "variance-reports";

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

      // ---- DM uploads a period: header + all its line items in one call ----
      if (action === "upload_period") {
        const store = String(body.store || "").toUpperCase();
        const dateFrom = String(body.date_from || "");
        const dateTo = String(body.date_to || "");
        const items = Array.isArray(body.items) ? body.items : [];
        if (!store || !dateFrom || !dateTo) {
          return jsonResponse({ success: false, error: "store, date_from and date_to are required" }, 400);
        }
        // An all-clear period legitimately has nothing to reply to. It is still a
        // real upload: the manager is notified and reviews the report, they just
        // owe no explanations.
        const allClear = body.all_clear === true;
        if (!items.length && !allClear) {
          return jsonResponse({ success: false, error: "No line items to upload" }, 400);
        }
        // NULL = whole-store report (every line is an obligation), which is the
        // legacy shape and still what an upload with no buyers picked produces.
        const selectedBuyers = Array.isArray(body.selected_buyers)
          ? body.selected_buyers.map((b: unknown) => String(b).trim()).filter(Boolean)
          : null;
        const due = new Date();
        due.setDate(due.getDate() + MANAGER_REPLY_DAYS);
        const { data: period, error: pErr } = await supabase.from("variance_reply_periods").insert({
          store,
          date_from: dateFrom,
          date_to: dateTo,
          timeframe: body.timeframe ? String(body.timeframe) : null,
          uploaded_by: body.uploaded_by ? String(body.uploaded_by).trim() : null,
          manager_due_at: due.toISOString(),
          selected_buyers: selectedBuyers,
          all_clear: allClear,
          all_clear_by: allClear && body.all_clear_by ? String(body.all_clear_by).trim() : null,
          all_clear_at: allClear ? new Date().toISOString() : null,
        }).select().single();
        if (pErr) return jsonResponse({ success: false, error: pErr.message }, 500);

        const rows = items.map((it: any, i: number) => ({
          period_id: period.id,
          sort_order: i,
          order_number: it.order_number ? String(it.order_number).trim() : null,
          sku: it.sku ? String(it.sku).trim() : null,
          item_title: it.item_title ? String(it.item_title).trim() : null,
          buyer_name: it.buyer_name ? String(it.buyer_name).trim() : null,
          lister_name: it.lister_name ? String(it.lister_name).trim() : null,
          variance_pct: parseNum(it.variance_pct),
          // allow pre-filled notes so the current spreadsheet cycle can be ported
          gm_note: it.gm_note ? String(it.gm_note).trim() : null,
          dm_note: it.dm_note ? String(it.dm_note).trim() : null,
          mgr_reply: it.mgr_reply ? String(it.mgr_reply).trim() : null,
          // Absent = true, so an older client (or a whole-store upload) keeps the
          // behaviour where every imported line is an obligation.
          needs_reply: it.needs_reply === false ? false : true,
        }));
        // An all-clear period can legitimately have no rows at all, so only insert
        // when there is something to insert — an empty insert is a pointless round
        // trip at best and an error at worst.
        if (rows.length) {
          const { error: iErr } = await supabase.from("variance_reply_items").insert(rows);
          if (iErr) {
            // don't leave a header without lines
            await supabase.from("variance_reply_periods").delete().eq("id", period.id);
            return jsonResponse({ success: false, error: iErr.message }, 500);
          }
        }

        // Stash the original workbook so managers can download the full report
        // (every line, incl. the ones below the -10% cutoff we didn't import).
        // A storage hiccup shouldn't fail the whole upload — the notes matter
        // more than the download, so we just skip the file on error.
        if (body.raw_file_b64) {
          try {
            const rawName = body.raw_file_name ? String(body.raw_file_name) : "variance-report.xlsx";
            const path = `${period.id}/${rawName}`;
            const bytes = b64ToBytes(String(body.raw_file_b64));
            const ct = rawName.toLowerCase().endsWith(".csv")
              ? "text/csv"
              : "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet";
            const { error: upErr } = await supabase.storage.from(RAW_BUCKET)
              .upload(path, bytes, { contentType: ct, upsert: true });
            if (!upErr) {
              await supabase.from("variance_reply_periods")
                .update({ raw_file_name: rawName, raw_file_path: path }).eq("id", period.id);
            }
          } catch (_e) { /* keep the upload; the file is a bonus */ }
        }
        await broadcastChange("variance", store);
        // The store's manager owes replies on this within the week. An all-clear
        // upload owes nothing, so it is worded as a read rather than a task —
        // the same flip the feed card makes via data-fyi.
        {
          const owed = rows.filter((r: any) => r.needs_reply).length;
          const clear = !owed;
          await queueNotification({
            category: "variance_aging",
            kind: clear ? "variance_upload_clear" : "variance_upload",
            title: clear
              ? `Variance report to review — ${store}`
              : `Variance replies due — ${store}`,
            body: clear
              ? "This period came in clear. Nothing needs a reply, but the numbers are worth reading."
              : `${owed} item${owed === 1 ? "" : "s"} need a written reply. Replies are due within a week of this upload.`,
            link: "workspace.html#vreplies",
            store,
            audienceStores: [store],
            // Managers only. Assistant Managers are deliberately OUT (Ethan,
            // 2026-08-13): the variance reply cycle is the manager's to answer, and
            // the due-date check below (_VR_MANAGER_ROLES) never covered ASMs — so
            // telling an ASM a sheet had landed and then going silent as the
            // deadline ran down was the worst of both. Out of both halves now.
            audienceRoles: ["manager", "owner (manager)"],
            audienceFeature: "widget-variance-replies",
            excludeUser: body.uploaded_by ? String(body.uploaded_by).trim() : null,
          });
        }
        return jsonResponse({ success: true, period_id: period.id, count: rows.length });
      }

      // ---- Save one note cell (manager gm_note / DM dm_note / manager mgr_reply) ----
      if (action === "save_note") {
        const id = String(body.item_id || "");
        const field = String(body.field || "");
        if (!id || !NOTE_FIELDS.has(field)) {
          return jsonResponse({ success: false, error: "Valid item_id and field required" }, 400);
        }
        const text = body.text === null || body.text === undefined ? "" : String(body.text).trim();
        const by = body.by ? String(body.by).trim() : null;
        const now = new Date().toISOString();
        const patch: Record<string, unknown> = {
          [field]: text || null,
          [`${field}_by`]: text ? by : null,
          [`${field}_at`]: text ? now : null,
        };
        // A DM note carries a "needs a manager reply" flag; FYI-only notes
        // (flag off) don't count toward awaiting_reply nudges.
        if (field === "dm_note") {
          patch.dm_reply_requested = text ? !!body.reply_requested : false;
        }
        const { data: item, error } = await supabase.from("variance_reply_items")
          .update(patch).eq("id", id).select("period_id").single();
        if (error) return jsonResponse({ success: false, error: error.message }, 500);
        // A manager's reply is new information, so it undoes the DM's review
        // stamp and the closed-window card comes back. Without this, one look
        // would silence the card forever and a reply posted afterwards would
        // never be surfaced.
        if (field === "mgr_reply" && text) {
          await supabase.from("variance_reply_periods")
            .update({ dm_reviewed_at: null }).eq("id", item.period_id);
        }
        // First DM note on a period starts the manager "review DM notes" cycle.
        if (field === "dm_note" && text) {
          const { data: period } = await supabase.from("variance_reply_periods")
            .select("dm_notes_at").eq("id", item.period_id).maybeSingle();
          if (period && !period.dm_notes_at) {
            await supabase.from("variance_reply_periods")
              .update({ dm_notes_at: now }).eq("id", item.period_id);
          }
        }
        await broadcastChange("variance", null);

        // NO per-note email. Deliberately removed 2026-08-14 (Ethan): a period can
        // carry twenty flagged lines, and one email per note meant the drain — which
        // runs every FIVE minutes — mailed a fresh batch the whole time a manager
        // worked down the list. Both directions now wait for the deadline and arrive
        // as ONE "replies are in" email, built in notify's due-date pass as
        // varianceDmReview / varianceMgrReview. Deadline-driven rather than
        // write-driven, so the volume of notes cannot change the volume of email.
        //
        // The in-app feed row is unaffected and still state-based, so nothing here
        // delays what he sees on the site — only what lands in his inbox.
        return jsonResponse({ success: true });
      }

      // ---- DM opened a closed period from the review card ----
      //      The exit that card never had. Same model as aging_items.dm_seen_at:
      //      LOOKING is the acknowledgement, so there is no separate "done"
      //      button to forget. A manager posting a NEWER reply clears the stamp
      //      (see save_note below), which is what lets a fresh reply raise the
      //      card again instead of it being dismissed once and for all.
      //
      //      No broadcast: this is a read receipt, not a change other clients
      //      care about, and pinging here would bounce every open session.
      if (action === "mark_reviewed") {
        const ids = Array.isArray(body.ids)
          ? body.ids.map((v: unknown) => String(v)).filter(Boolean) : [];
        if (!ids.length) return jsonResponse({ success: true, updated: 0 });
        const at = new Date().toISOString();
        const { error } = await supabase.from("variance_reply_periods")
          .update({ dm_reviewed_at: at }).in("id", ids);
        if (error) return jsonResponse({ success: false, error: error.message }, 500);
        return jsonResponse({ success: true, updated: ids.length, dm_reviewed_at: at });
      }

      // ---- DM ends (or reopens) a period's reply cycle (migration 0146) ----
      //      For a store that never replied and won't be made to: ending it
      //      stops every reminder about it — the DM's review card, the manager's
      //      dot and feed card, and notify's emails — without deleting the
      //      report. ended=false reopens it exactly as it was.
      if (action === "end_period") {
        const id = String(body.id || "");
        if (!id) return jsonResponse({ success: false, error: "Missing id" }, 400);
        const ended = body.ended !== false;
        const patch = ended
          ? { ended_at: new Date().toISOString(), ended_by: body.by ? String(body.by).trim() : null }
          : { ended_at: null, ended_by: null };
        const { error } = await supabase.from("variance_reply_periods").update(patch).eq("id", id);
        if (error) return jsonResponse({ success: false, error: error.message }, 500);
        await broadcastChange("variance", null);
        return jsonResponse({ success: true, ...patch });
      }

      // ---- DM deletes an upload (mistake fix; items cascade) ----
      if (action === "delete_period") {
        const id = String(body.id || "");
        if (!id) return jsonResponse({ success: false, error: "Missing id" }, 400);
        // Clear the stored raw file too so deleted uploads don't orphan blobs.
        const { data: period } = await supabase.from("variance_reply_periods")
          .select("raw_file_path").eq("id", id).maybeSingle();
        if (period?.raw_file_path) {
          try { await supabase.storage.from(RAW_BUCKET).remove([period.raw_file_path]); } catch (_e) { /* best effort */ }
        }
        const { error } = await supabase.from("variance_reply_periods").delete().eq("id", id);
        if (error) return jsonResponse({ success: false, error: error.message }, 500);
        await broadcastChange("variance", null);
        return jsonResponse({ success: true });
      }

      return jsonResponse({ success: false, error: "Unknown action" }, 400);
    } catch (err: any) {
      return jsonResponse({ success: false, error: err.message }, 500);
    }
  }

  // ---- GET ----
  const url = new URL(req.url);

  // ?file=<period_id> → a short-lived signed URL to download the raw upload.
  const fileId = url.searchParams.get("file");
  if (fileId) {
    const { data: period, error } = await supabase.from("variance_reply_periods")
      .select("raw_file_path, raw_file_name").eq("id", fileId).maybeSingle();
    if (error) return jsonResponse({ success: false, error: error.message }, 500);
    if (!period || !period.raw_file_path) {
      return jsonResponse({ success: false, error: "No file on this upload" }, 404);
    }
    const { data: signed, error: sErr } = await supabase.storage.from(RAW_BUCKET)
      .createSignedUrl(period.raw_file_path, 300, { download: period.raw_file_name || true });
    if (sErr) return jsonResponse({ success: false, error: sErr.message }, 500);
    return jsonResponse({ success: true, url: signed?.signedUrl, name: period.raw_file_name });
  }

  // ?period_id=… → the period header + every line item
  const periodId = url.searchParams.get("period_id");
  if (periodId) {
    const { data: period, error: pErr } = await supabase.from("variance_reply_periods")
      .select("*").eq("id", periodId).maybeSingle();
    if (pErr) return jsonResponse({ success: false, error: pErr.message }, 500);
    if (!period) return jsonResponse({ success: false, error: "Period not found" }, 404);
    const { data: items, error: iErr } = await supabase.from("variance_reply_items")
      .select("*").eq("period_id", periodId).order("sort_order", { ascending: true });
    if (iErr) return jsonResponse({ success: false, error: iErr.message }, 500);
    const teamVariance = await getTeamVariance(supabase, period);
    return jsonResponse({ success: true, period, items: items || [], team_variance: teamVariance });
  }

  // [?stores=A,B] → period list (newest first) with reply-progress counts,
  // which also powers the pulsing dots and reminder popups client-side.
  const storesParam = url.searchParams.get("stores") || "";
  const stores = storesParam.split(",").map((s) => s.trim().toUpperCase()).filter(Boolean);
  //
  // EVERY PERIOD, NOT THE NEWEST 40 (2026-12-05). This read used to stop at
  // .limit(40) — 40 ROWS, and the DM's list is one row per store per report, so
  // five stores meant only the last eight months ever came back and the oldest
  // quietly fell out of the page's Year/Report pickers. And both reads here hit
  // PostgREST's silent 1,000-row cap regardless of any limit: the item counts
  // below were already short (1,405 lines on file that day), which under-counted
  // replies on whichever periods happened to land past row 1,000. Both are paged
  // now, in a stable order so a page boundary can't skip or repeat a row.
  const PAGE = 1000;
  const periods: any[] = [];
  for (let from = 0; ; from += PAGE) {
    let pq = supabase.from("variance_reply_periods").select("*")
      .order("uploaded_at", { ascending: false }).order("id", { ascending: true })
      .range(from, from + PAGE - 1);
    if (stores.length) pq = pq.in("store", stores);
    const { data, error: pErr } = await pq;
    if (pErr) return jsonResponse({ success: false, error: pErr.message }, 500);
    periods.push(...(data || []));
    if (!data || data.length < PAGE) break;
  }

  const ids = periods.map((p: any) => p.id);
  const counts: Record<string, { items: number; answered: number; awaiting_reply: number; mgr_replied: number }> = {};
  // Ids go in the query string, so they are sent 100 at a time to keep the URL
  // short however many periods pile up; each batch is then paged past the cap.
  const items: any[] = [];
  for (let i = 0; i < ids.length; i += 100) {
    const batch = ids.slice(i, i + 100);
    for (let from = 0; ; from += PAGE) {
      const { data, error: iErr } = await supabase.from("variance_reply_items")
        .select("id, period_id, gm_note, dm_note, mgr_reply, dm_reply_requested, needs_reply")
        .in("period_id", batch).order("id", { ascending: true })
        .range(from, from + PAGE - 1);
      if (iErr) return jsonResponse({ success: false, error: iErr.message }, 500);
      items.push(...(data || []));
      if (!data || data.length < PAGE) break;
    }
  }
  {
    items.forEach((it: any) => {
      const c = (counts[it.period_id] = counts[it.period_id] || { items: 0, answered: 0, awaiting_reply: 0, mgr_replied: 0 });
      // Context lines are visible in the whole-store view but are nobody's
      // homework — counting them would leave a period permanently "unanswered"
      // and keep the manager's dot lit forever.
      if (it.needs_reply === false) return;
      c.items++;
      if (it.gm_note) c.answered++;
      // only notes the DM flagged as needing a response nag the manager;
      // FYI-only notes are just for their review
      if (it.dm_note && it.dm_reply_requested && !it.mgr_reply) c.awaiting_reply++;
      // a flagged note the manager HAS answered — a reply for the DM to read
      if (it.dm_note && it.dm_reply_requested && it.mgr_reply) c.mgr_replied++;
    });
  }
  const data = (periods || []).map((p: any) => ({
    ...p,
    ...(counts[p.id] || { items: 0, answered: 0, awaiting_reply: 0, mgr_replied: 0 }),
  }));

  return jsonResponse({ success: true, data });
});

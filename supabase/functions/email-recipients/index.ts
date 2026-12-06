import "jsr:@supabase/functions-js/edge-runtime.d.ts";
import { createClient } from "jsr:@supabase/supabase-js@2";

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type, x-user-pin",
  "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
};

// Every email list the DM can manage from the Email Recipients tool. Anything
// not in this set is rejected so a typo'd key can't create an orphan list.
// - recycle_report:    DM month-end shrinkage report (mailto To:)
// - box_order_<STORE>: supplier address(es) box orders go to, per store
// - weekly_leadership: Monday weekly report, leadership copy (DM/CEO)
// - weekly_store_<STORE>: Monday weekly report, per-store manager copy
// - usage_report:      nightly 8pm site-usage report (DM/CEO)
// - cash_report:       7am cash-on-hand table off the Day End Report
// - processed_report:  8:10am Processed Stats table off the Day End Report
// - unlisted_report:   Monday 9am Unlisted Inventory Weekly Update
const STORES = ["OVL", "LEE", "WSP", "MPL", "BAL"];
const LIST_KEYS = new Set([
  "recycle_report",
  "weekly_leadership",
  // expense_report: where a DM monthly expense report is emailed (the CEO).
  "expense_report",
  // Keep every list a report reads from IN this set. sales_import_alert was
  // inserted straight into the table and is therefore invisible to the DM's
  // Email Recipients tool — an orphan nobody can edit without SQL.
  "sales_import_alert",
  // summary_weekly_alert: the Saturday sales-summary import. Deliberately a
  // narrower list than the daily one above, which also carries the CEO.
  "summary_weekly_alert",
  // connect_alerts: SPEEKS Connect error watch — mails only when the eBay
  // integration is broken, so this list is who gets woken up.
  "connect_alerts",
  "usage_report",
  // cash_report: the 7am cash-on-hand table (Paul).
  "cash_report",
  // processed_report: the 8:10am Processed Stats table — what each store listed
  // yesterday, what it was worth, and the queue left behind. Leadership only.
  "processed_report",
  // unlisted_report: the Monday 9am Unlisted Inventory Weekly Update, sent by
  // the unlisted-backlog fn (slug kept from its old name).
  "unlisted_report",
  // b2b_quote_ready: who hears that a B2B pickup has been priced and a quote is
  // waiting on approval. Read by b2b-outreach's sendQuoteReady, which falls back
  // to the single CRM Settings address while this list is empty.
  "b2b_quote_ready",
  // idea_submissions: who receives a Submit an Idea form. Read server side by the
  // idea-submit fn (since 2026-11-05; it was formsubmit.co before), which mails
  // the whole list as To — order no longer matters.
  "idea_submissions",
  ...STORES.map((s) => `box_order_${s}`),
  ...STORES.map((s) => `weekly_store_${s}`),
  // refund_mismatch_<STORE>: who hears that an order was refunded or cancelled
  // on eBay but not Shopify (or the reverse) and has sat that way for three
  // days. One list per store because the fix belongs to that store's manager;
  // the refund-mismatch fn groups by recipient before sending, so the manager
  // who covers both BAL and MPL gets one mail rather than two.
  ...STORES.map((s) => `refund_mismatch_${s}`),
  // refund_mismatch_escalation: leadership digest (DM/CEO), sent on the mornings
  // managers are mailed, listing every open order and how many times each was
  // raised. The key is a fossil of an earlier age-based design (see 0089).
  "refund_mismatch_escalation",
  // claims_disputes_*: read by claims-disputes-email and offered in the tool
  // since 0102, but never added here — so every add or remove from the panel
  // came back "Unknown list" and the lists could only be changed with SQL.
  "claims_disputes_dm",
  ...STORES.map((s) => `claims_disputes_${s}`),
  // record_watch_*: the morning Company Records mail (records-watch, 0117). A
  // store's list is its manager and ASM; leadership (DM + CEO) is copied on
  // every store's mail.
  "record_watch_leadership",
  ...STORES.map((s) => `record_watch_${s}`),
  // record_watch_CORP: the company-wide version (2026-11-25) — all five stores
  // summed. Leadership is copied as on the store mails; empty = leadership only.
  "record_watch_CORP",
  // unrestocked_returns: the 7:35am Returned But Not Back In Stock mail
  // (unrestocked-returns, 0153) — the DM. Empty, it falls back to
  // claims_disputes_dm.
  "unrestocked_returns",
  // unrestocked_returns_<STORE>: the same mail cut to one store, sent only on
  // mornings that store has a line open (2026-11-06, 0178). Empty = no store copy.
  ...STORES.map((s) => `unrestocked_returns_${s}`),
  // fb_boosts: the Monday Facebook Boosts email (fb-boost-report, 2026-11-13)
  // — boosts staff record in the Marketplace Lister. Empty, it falls back to
  // claims_disputes_dm.
  "fb_boosts",
  // credential_expiry: the 7:50am Expiring Credentials mail (credential-expiry,
  // 0196, 2026-11-21) — a key/secret/token is within 60 days of expiring.
  // Empty, it falls back to Ethan.
  "credential_expiry",
  // lister_returns_CORP / _<STORE>: the Monday Returns By Lister mail
  // (lister-returns, 0232, 2026-12-05) — the district, and each store's copy
  // for its manager. No fallback: an empty list gets nothing.
  "lister_returns_CORP",
  ...STORES.map((s) => `lister_returns_${s}`),
  // ship_check_CORP: the 8:20am Shipping Check mail (ship-check, 0233, 2026-12-05) —
  // sent only on mornings a store missed the 3am ship rule or an older order is
  // still unshipped. No fallback: an empty list gets nothing.
  "ship_check_CORP",
]);

// Only these roles may add/remove recipients (frontend hides the tool for
// everyone else; this re-checks the REAL role by pin so the gate can't be
// bypassed with a crafted request).
const ADMIN_ROLES = ["ceo", "district manager"];

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;

function json(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...corsHeaders, "Content-Type": "application/json" },
  });
}

Deno.serve(async (req: Request) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: corsHeaders });

  const supabase = createClient(
    Deno.env.get("SUPABASE_URL")!,
    Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!,
  );

  // GET: all lists, grouped — { lists: { list_key: [email, ...] } }
  if (req.method === "GET") {
    const { data, error } = await supabase
      .from("email_recipients")
      .select("list_key, email")
      .order("created_at", { ascending: true });
    if (error) return json({ error: error.message }, 500);
    const lists: Record<string, string[]> = {};
    (data || []).forEach((r: any) => {
      (lists[r.list_key] = lists[r.list_key] || []).push(r.email);
    });
    return json({ lists });
  }

  // POST: { action: 'add' | 'remove', list_key, email } with x-user-pin auth.
  if (req.method === "POST") {
    const pin = req.headers.get("x-user-pin") || "";
    if (!pin) return json({ error: "Missing x-user-pin header" }, 401);
    const { data: user } = await supabase
      .from("users").select("name, role").eq("pin", pin).single();
    if (!user) return json({ error: "Invalid PIN" }, 401);
    if (!ADMIN_ROLES.includes(String(user.role || "").toLowerCase().trim())) {
      return json({ error: "Insufficient role" }, 403);
    }

    let body: any;
    try { body = JSON.parse(await req.text()); } catch { return json({ error: "Invalid JSON" }, 400); }

    const action = body.action;
    const listKey = String(body.list_key || "").trim();
    const email = String(body.email || "").trim().toLowerCase();
    if (!LIST_KEYS.has(listKey)) return json({ error: "Unknown list" }, 400);
    if (!EMAIL_RE.test(email)) return json({ error: "Invalid email address" }, 400);

    if (action === "add") {
      const { error } = await supabase
        .from("email_recipients")
        .upsert({ list_key: listKey, email }, { onConflict: "list_key,email" });
      if (error) return json({ error: error.message }, 500);
      return json({ success: true });
    }

    if (action === "remove") {
      const { error } = await supabase
        .from("email_recipients")
        .delete().eq("list_key", listKey).eq("email", email);
      if (error) return json({ error: error.message }, 500);
      return json({ success: true });
    }

    return json({ error: "Unknown action" }, 400);
  }

  return new Response("Method Not Allowed", { status: 405, headers: corsHeaders });
});

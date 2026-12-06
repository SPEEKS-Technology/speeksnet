// ============================================================================
// listing-titles — the third tool on the Listing Health page.
//
// TWO WAYS IN, and they authenticate differently, exactly as shopify-recat does.
//
//   THE PANEL (SPEEKS Connect → Listing Health → Titles), x-user-pin:
//     GET  ?view=review&store=OVL     the queue, one row per product
//     GET  ?view=counts               per-store open totals and nothing else —
//                                     what the page header and the feed read
//     POST {action:"approve", store, productId, title?, fields?}   writes Shopify
//          fields: [{field:"Platform", value:"Apple II"}] — named corrections,
//          written to the spec row, the metafield and the attribute arrays
//     POST {action:"fields"|"fields-preview", store, productId, fields}
//          the same corrections alone, on a reviewed listing (title untouched)
//     POST {action:"deny",    store, productId, reason}
//     POST {action:"recheck", store, productId}   the store fixed it in Shopify — rules on the live title (free)
//
//   THE SWEEP, ?secret= :
//     ?sweep=1&store=OVL                    DRY RUN: what it would queue
//     ?sweep=1&store=OVL&save=1&secret=...   write the queue rows
//     ?sweep=1&store=OVL&market=1&secret=... also ask eBay (slower, see below)
//     ?limit=60                              products examined in one run
//
// ⚠️ `save=1` PERSISTS SUGGESTIONS. IT NEVER TOUCHES A LISTING. The only thing
// in this function that writes to a live catalogue is POST approve, and that
// needs a person's PIN and one product id. There is deliberately no bulk apply
// and no cron that applies: a title is customer-facing prose, and the whole
// value of the tool is that somebody read it.
//
// WHAT IT IS FOR. Not mainly SEO. See the 0067 migration header for the sample
// that motivated it — a $1,499 camera titled after a model that does not exist,
// mirrorless bodies labelled DSLR, six internal wipe-station items listed to the
// public, and three listings whose eBay title contradicts Shopify's.
//
// WHY THERE ARE NO SOLD COMPS. eBay retired findCompletedItems, and the sold
// data replacement — the Marketplace Insights API — is a Limited Release that
// eBay describes as "restricted and not open to new users"; as of mid-2026 it is
// major-partners-only and our token does not carry buy.marketplace.insights.
// So `market=1` samples ACTIVE listings through Browse, which needs no new scope
// and which we already use for category recommendation. eBay's Best Match
// ranking is itself sales-weighted, so the head of an active-listing sample is a
// reasonable proxy for what sells — but it is NOT sold data and nothing here
// claims it is. The panel says "Active Listings" for that reason.
//
// HOW A SUGGESTION IS BUILT, and this is the load-bearing decision:
// EVERY SUGGESTION IS THE CURRENT TITLE PLUS NAMED EDITS. It is never a
// from-scratch rewrite. Each finding contributes one explainable edit, so every
// character of the diff traces to a sentence on the row, and a title that is
// already good cannot be scrambled by a confident-sounding rewriter. Findings
// that we cannot safely fix (a model name that matches nothing; a listing that
// should not exist) contribute NO edit and leave `suggested_title` null, which
// makes the panel demand that a person type one.
//
// See [[listing-health-photos]] for the page, [[ebay-channel-ui]] for the
// accessory-swarm trap that governs comp sampling, [[db-rls-convention]],
// [[alert-message-plain-english]] and [[title-case-headers]].
// ============================================================================

// The same SDK and the same key daily-brief already uses — nothing new to
// provision. Only the name check touches it; every other finding in this file
// is rules and costs nothing to run.
import Anthropic from "npm:@anthropic-ai/sdk";
import { z } from "npm:zod";
import { zodOutputFormat } from "npm:@anthropic-ai/sdk/helpers/zod";

const SUPABASE_URL = Deno.env.get("SUPABASE_URL") || "";
const SERVICE_KEY = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") || "";

// One verdict per listing we asked about. `id` is the Shopify product id, echoed
// back so a reordered or short answer can still be matched to the right row.
const NameReportSchema = z.object({
  results: z.array(z.object({
    id: z.string(),
    verdict: z.enum(["ok", "garbled", "wrong"]),
    wrong_text: z.string().optional(),
    correct_text: z.string().optional(),
    why: z.string().optional(),
    // See NAME_SYSTEM. Both are only claims: evidence is re-read out of the
    // listing's own field in code before it counts for anything.
    evidence_field: z.string().optional(),
    evidence_text: z.string().optional(),
    check: z.string().optional(),
    // See NAME_SYSTEM: what the wrong text really is, when it is a real thing.
    mixup: z.string().optional(),
  })),
});

// The photo tiebreak's answer for one disputed listing. See PHOTO_SYSTEM.
const PhotoAnswerSchema = z.object({
  answer: z.enum(["ours", "listing", "other", "cannot_tell"]),
  photo: z.number().int().optional(),
  seen: z.string().optional(),
  should_say: z.string().optional(),
});
const SHOPIFY_API_VERSION = Deno.env.get("SHOPIFY_API_VERSION") || "2026-07";
const SECRET = "sp33ks-sync-k3y-2026-x9mq";

const STORES = ["OVL", "LEE", "WSP", "MPL", "BAL"];
const SHOP_BY_STORE: Record<string, string> = {
  OVL: "paymore-overland-park.myshopify.com",
  LEE: "paymore-lees-summit.myshopify.com",
  WSP: "paymore-westport.myshopify.com",
  MPL: "paymore-maplewood.myshopify.com",
  BAL: "paymore-ballwin.myshopify.com",
};

const EBAY_HOSTS = { production: "https://api.ebay.com", sandbox: "https://api.sandbox.ebay.com" };
const EBAY_TITLE_MAX = 80;

// ⚠️ THIS MUST MATCH `def` FOR ec-view-titles IN FEATURE_CATALOG (speeks.js).
// A backend that says yes while the button says no is a tool reachable by URL
// that nobody can see; the reverse is a grant that 403s. Same trap as
// [[kpi-role-gate]] and the same shape shopify-recat documents for its two keys.
//
// Ethan, 2026-08-28: "all 5 managers and asms see their stores and then DM sees
// all 5." So the store roles AND assistant managers are in by default — an ASM
// is usually the person who wrote the title. MOCD is excluded for the same
// reason ec-view-photos excludes them: their Listing Health access was revoked
// by hand, and a new key defaulting on would re-open the page under a new name.
const CORP_ROLES = ["district manager", "ceo", "mocd"];
const STORE_ROLES = ["manager", "owner (manager)", "owner manager"];
const EXTRA_ROLES = ["assistant manager"];
const TITLES_KEY = "ec-view-titles";

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type, x-user-pin",
  "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
};

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body, null, 2), {
    status, headers: { ...corsHeaders, "Content-Type": "application/json" },
  });

async function sb(path: string, init: RequestInit = {}) {
  const res = await fetch(`${SUPABASE_URL}/rest/v1/${path}`, {
    ...init,
    headers: {
      "Content-Type": "application/json",
      apikey: SERVICE_KEY,
      Authorization: `Bearer ${SERVICE_KEY}`,
      ...(init.headers || {}),
    },
  });
  if (!res.ok) throw new Error(`supabase ${path}: ${res.status} ${await res.text()}`);
  return res;
}
const rows = async (path: string) => await (await sb(path)).json();

// ⚠️ POSTGREST CAPS A RESPONSE AT 1000 ROWS AND SAYS NOTHING ABOUT IT.
// `&limit=2000` does not raise the cap — it is silently ignored, the request
// returns 200, and the caller believes it has everything. OVL is at 798 in-scope
// SKU rows today, so the candidate read is inside the cap by about 20% — which
// means growth, not a code change, is what would break it, and it would break by
// quietly never examining the newest stock. Same trap ebay-channel documents for
// the eBay sweeps.
async function allRows(path: string, pageSize = 900): Promise<any[]> {
  const out: any[] = [];
  for (let from = 0; ; from += pageSize) {
    const res = await sb(path, {
      headers: { Range: `${from}-${from + pageSize - 1}`, "Range-Unit": "items" },
    });
    const page = await res.json();
    if (!Array.isArray(page) || !page.length) break;
    out.push(...page);
    if (page.length < pageSize) break;
  }
  return out;
}

// --- who is asking ----------------------------------------------------------

type Scope = { name: string; role: string; stores: string[]; corp: boolean };

// Resolved the way the site resolves it: the person beats their role, and
// neither existing means "use the default". Null for "nothing said".
async function featureSays(key: string, role: string, name: string): Promise<boolean | null> {
  const list = await rows(`feature_overrides?feature_key=eq.${encodeURIComponent(key)}`
    + `&select=subject_type,subject,enabled`);
  const lc = (v: unknown) => String(v || "").toLowerCase().trim();
  // "Owner (Manager)" -> "owner-manager", the slug the Feature Access tool writes.
  const slug = lc(role).replace(/[^a-z0-9\s]/g, "").replace(/\s+/g, "-");
  const forUser = list.find((r: any) => lc(r.subject_type) === "user" && lc(r.subject) === lc(name));
  if (forUser) return !!forUser.enabled;
  const forRole = list.find((r: any) => lc(r.subject_type) === "role" && lc(r.subject) === slug);
  if (forRole) return !!forRole.enabled;
  return null;
}

async function scopeFor(pin: string, reading = false): Promise<Scope | null> {
  if (!pin) return null;
  let found = await rows(`users?pin=eq.${encodeURIComponent(pin)}&select=name,role,store&limit=1`);
  // A TEST ACCOUNT (migration 0160) may read with its own role and store; a
  // write with its PIN finds nobody and is refused, as before.
  if (!found?.[0] && reading) found = await rows(`test_users?pin=eq.${encodeURIComponent(pin)}&select=name,role,store&limit=1`);
  const user = found?.[0];
  if (!user) return null;
  const role = String(user.role || "").toLowerCase().trim();
  const corp = CORP_ROLES.includes(role);
  const byRole = (corp && role !== "mocd")
    || STORE_ROLES.includes(role) || EXTRA_ROLES.includes(role);
  const said = await featureSays(TITLES_KEY, role, String(user.name || ""));
  if (!(said === null ? byRole : said)) return null;
  // A granted role still only gets ITS OWN stock. Feature Access answers "may
  // this person review titles", never "whose catalogue" — that stays the store
  // on their user row, and corp is the only thing that means all five.
  const stores = corp ? STORES
    : [String(user.store || "").toUpperCase()].filter(s => STORES.includes(s));
  if (!stores.length) return null;
  return { name: String(user.name || ""), role, stores, corp };
}

// --- shopify ----------------------------------------------------------------

async function shopFor(store: string): Promise<{ shop: string; token: string }> {
  const all = await rows(`shopify_stores?select=shop,store_code,access_token`);
  // ⚠️ shopify_stores.store_code is NULL on every row, so the domain map is what
  // actually resolves this. Kept in that order anyway so it starts working the
  // day somebody backfills the column.
  const target = all.find((r: any) => r.store_code === store)
    || all.find((r: any) => r.shop === SHOP_BY_STORE[store]);
  if (!target) throw new Error(`no shopify_stores row for ${store}`);
  return { shop: target.shop, token: target.access_token };
}

async function shopifyGql(shop: string, token: string, query: string, variables?: unknown) {
  const res = await fetch(`https://${shop}/admin/api/${SHOPIFY_API_VERSION}/graphql.json`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-Shopify-Access-Token": token },
    body: JSON.stringify(variables ? { query, variables } : { query }),
  });
  const body = await res.json();
  // ⚠️ Shopify returns THROTTLING AS A 200 with an `errors` array — the same
  // trap ebay-catalog and shopify-recat both document. A thrown error here is
  // what keeps a throttled batch from being silently counted as done.
  if (body.errors) throw new Error(`shopify: ${JSON.stringify(body.errors).slice(0, 400)}`);
  return body.data;
}

// What the analyser needs from Shopify that ebay_catalog does not carry: the
// spec table, and the What's Included list that decides whether "Bundle" is a
// word we have earned. Batched with `nodes(ids:)` so one request covers a page
// of candidates instead of one request each.
// `functionality`: the listing's Functionality condition text, for the Listing
// Facts rules (docs/plans/listing-facts.md). Null when the section is missing.
type Extra = { specs: Record<string, string>; included: string[]; tags: string[]; functionality?: string | null; ebayCondition?: string | null };

const stripTags = (s: string) =>
  s.replace(/<[^>]*>/g, " ")
    .replace(/&nbsp;/g, " ").replace(/&quot;/g, '"')
    .replace(/&#0*39;|&apos;/g, "'").replace(/&amp;/g, "&")
    .replace(/\s+/g, " ").trim();

// Any <tr> holding exactly two cells is a label/value pair, the same shape
// ebay-sync's parseSpecs reads. Nested markup in the value cell is why the
// match is lazy and stripped afterwards.
function parseSpecs(html: string): Record<string, string> {
  const specs: Record<string, string> = {};
  for (const row of (html.match(/<tr[\s\S]*?<\/tr>/gi) || [])) {
    const cells = row.match(/<td[\s\S]*?<\/td>/gi) || [];
    if (cells.length !== 2) continue;
    const key = stripTags(cells[0]).replace(/[?:]+$/, "").trim();
    const value = stripTags(cells[1]);
    if (key && value) specs[key] = value;
  }
  return specs;
}

// ⚠️ WIDENED FROM A REAL SWEEP. The spec table is filled by hand, so it carries
// stand-ins that are not values: "VARIOUS" as an MPN, "CUSTOM" as a Color,
// "MODEL C" as a model. Appending those to a title makes it worse, and they were
// being appended — "Micron 48GB … SODIMM Low Profile VARIOUS".
const PLACEHOLDER = /^(n\/?a|none|null|undefined|unknown|tbd|-+|\.+|various|varies|custom|generic|assorted|mixed|multiple|misc(ellaneous)?|other|see description|no visible serial|yes|no)$/i;

// WHAT'S INCLUDED IS ALREADY IN SHOPIFY. PayMore's listing tool writes it as a
// `whats_include` metafield, and ebay-sync deliberately SKIPS it as an item
// specific — so the data has been sitting there unused. It is the only
// trustworthy way to know a listing is a bundle: derived from the metafield we
// are accurate by construction, whereas "Bundle" hand-added as an SEO garnish
// on a single item is a search-manipulation problem on an account we share.
function parseIncluded(raw: string, html: string): string[] {
  const text = (raw || "").trim();
  const parts: string[] = [];
  if (text) {
    // Three shapes seen in the wild: a JSON array, a bullet/newline list, and a
    // comma-separated run. Splitting on all of them costs nothing.
    let handled = false;
    if (text.startsWith("[")) {
      try {
        const j = JSON.parse(text);
        if (Array.isArray(j)) {
          for (const v of j) {
            const s = String(typeof v === "object" && v ? (v.value ?? v.key ?? "") : v).trim();
            if (s) parts.push(s);
          }
          handled = true;
        }
      } catch { /* fall through to the text splitters */ }
    }
    if (!handled) {
      for (const p of text.split(/\s*(?:[\r\n]+|[•·]|,|\||;)\s*/)) {
        const s = stripTags(p).trim();
        if (s) parts.push(s);
      }
    }
  }
  // The spec table is the fallback, since the two do not always agree about
  // which fields they carry (the same reason ebay-sync reads both places).
  if (!parts.length && html) {
    const spec = parseSpecs(html);
    const key = Object.keys(spec).find(k => /what'?s? ?includ|included/i.test(k));
    if (key) {
      for (const p of spec[key].split(/\s*(?:,|\||;|\band\b|&)\s*/)) {
        const s = p.trim();
        if (s) parts.push(s);
      }
    }
  }
  // "Item only", "nothing", "N/A" are an EMPTY list, not a one-item bundle.
  return parts
    .filter(s => s.length > 1 && !PLACEHOLDER.test(s))
    .filter(s => !/^(item|device|unit|console)\s*only$/i.test(s))
    .filter(s => !/^no(ne|thing)?\b/i.test(s))
    .slice(0, 12);
}

async function extrasFor(shop: string, token: string, productIds: string[]): Promise<Record<string, Extra>> {
  const out: Record<string, Extra> = {};
  const CHUNK = 25;
  for (let i = 0; i < productIds.length; i += CHUNK) {
    const ids = productIds.slice(i, i + CHUNK);
    const data = await shopifyGql(shop, token, `
      query($ids: [ID!]!) { nodes(ids: $ids) { ... on Product {
        id descriptionHtml tags
        metafields(first: 60) { edges { node { key value } } }
      } } }`, { ids });
    for (const n of (data?.nodes || [])) {
      if (!n?.id) continue;
      const mf: Record<string, string> = {};
      for (const e of (n.metafields?.edges || [])) {
        const k = String(e?.node?.key || "");
        if (k && !mf[k]) mf[k] = String(e?.node?.value ?? "");
      }
      const html = String(n.descriptionHtml || "");
      out[n.id] = {
        specs: { ...parseSpecs(html) },
        included: parseIncluded(mf["whats_include"] || mf["whats_included"] || "", html),
        // Shopify tags carry, among other things, WHO LISTED IT — "CMeadows"
        // beside a channel tag like "eBay". See listerFrom.
        tags: Array.isArray(n.tags) ? n.tags.map((t: unknown) => String(t)) : [],
        functionality: functionalityText(html),
        // PayMore's own eBay condition id (ebay-sync reads it BEFORE the Condition row): 7000 = for parts.
        ebayCondition: mf["ebay_condition"] ? String(mf["ebay_condition"]).trim() : null,
      };
    }
  }
  return out;
}

// --- ebay Browse ------------------------------------------------------------

type EbayStoreRow = {
  store_code: string; environment: "production" | "sandbox";
  refresh_token: string; access_token: string | null;
  access_token_expires_at: string | null; scopes: string | null;
};

let EBAY_APPS: Record<string, any> = {};
{
  const raw = (Deno.env.get("EBAY_APPS") || "").trim();
  const stripControl = (s: string) =>
    Array.from(s).filter(ch => ch.charCodeAt(0) >= 32).join("");
  for (const text of [raw, stripControl(raw)]) {
    if (!text) break;
    try {
      const parsed = JSON.parse(text);
      if (parsed && typeof parsed === "object") { EBAY_APPS = parsed; break; }
    } catch { /* try the control-stripped copy */ }
  }
}

async function ebayToken(row: EbayStoreRow): Promise<string> {
  const expiresAt = row.access_token_expires_at ? Date.parse(row.access_token_expires_at) : 0;
  if (row.access_token && expiresAt - Date.now() > 60000) return row.access_token;
  const creds = EBAY_APPS[row.store_code];
  if (!creds?.clientId || !creds?.clientSecret) {
    throw new Error(`no credentials in EBAY_APPS for ${row.store_code}`);
  }
  const res = await fetch(`${EBAY_HOSTS[row.environment]}/identity/v1/oauth2/token`, {
    method: "POST",
    headers: {
      "Content-Type": "application/x-www-form-urlencoded",
      Authorization: `Basic ${btoa(`${creds.clientId}:${creds.clientSecret}`)}`,
    },
    body: new URLSearchParams({
      grant_type: "refresh_token", refresh_token: row.refresh_token, scope: row.scopes || "",
    }),
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`ebay token refresh failed: ${res.status} ${text.slice(0, 300)}`);
  const tok = JSON.parse(text);
  await sb(`ebay_stores?store_code=eq.${encodeURIComponent(row.store_code)}`, {
    method: "PATCH", headers: { Prefer: "return=minimal" },
    body: JSON.stringify({
      access_token: tok.access_token,
      access_token_expires_at: new Date(Date.now() + (tok.expires_in ?? 7200) * 1000).toISOString(),
      updated_at: new Date().toISOString(),
    }),
  });
  return tok.access_token;
}

type Browse = (q: string, categoryId?: string, limit?: number) => Promise<any[] | null>;

// Null means "could not ask", which is NOT the same as "found nothing" — a
// finding built on an empty sample would read as evidence when it is silence.
// Every caller checks for null before drawing a conclusion.
async function browseFor(store: string): Promise<Browse> {
  const row: EbayStoreRow | undefined =
    (await rows(`ebay_stores?store_code=eq.${encodeURIComponent(store)}&select=*`))[0];
  if (!row) return async () => null;
  let token = "";
  try { token = await ebayToken(row); } catch { return async () => null; }
  const host = EBAY_HOSTS[row.environment] || EBAY_HOSTS.production;
  return async (q, categoryId, limit = 25) => {
    if (!q.trim()) return null;
    const params = new URLSearchParams({ q, limit: String(limit) });
    // ⚠️ THE CATEGORY FILTER IS NOT OPTIONAL POLISH. Without it a popular device
    // comes back ~70% accessories, because every case and every charger names
    // the device it fits — measured at 70% on an iPad Air and 44% on a USB
    // drive (see [[ebay-channel-ui]]). Mining keywords from that sample puts
    // "Case Cover Folio" into the title of an actual iPad.
    if (categoryId) params.set("category_ids", categoryId);
    try {
      const res = await fetch(`${host}/buy/browse/v1/item_summary/search?${params}`,
        { headers: { Authorization: `Bearer ${token}`, "Accept-Language": "en-US" } });
      if (!res.ok) return null;
      const body = await res.json().catch(() => null);
      return body?.itemSummaries || [];
    } catch { return null; }
  };
}

// --- the analyser -----------------------------------------------------------

type Finding = {
  code: string;
  // A sentence a manager can read. Never a rule name — the house rule for
  // anything alert-shaped is that it says what it means and who fixes it.
  says: string;
  // 3 the listing is WRONG. 2 it cannot be FOUND. 1 it is leaving money on the
  // table. The panel sorts on the row's max, so a $1,499 camera named after a
  // model that does not exist cannot sit below forty merely-short titles.
  severity: 1 | 2 | 3;
  // Report-only findings contribute no edit and are the reason a row can arrive
  // with no suggestion at all.
  fixable: boolean;
  // A caution the reviewer must read BEFORE approving, rendered apart from
  // `says` so it cannot be skimmed past. Only for edits where our data is a
  // proxy for something a human has to confirm against the item in their hand.
  warn?: string;
  // The listing's own photo that settled a name finding, for the panel to show
  // beside the sentence. `n` is 1-based, as the sentence numbers it.
  photo?: { n: number; url: string | null };
  // The one click that makes the listing say Broken everywhere: the Condition row of the
  // description, and the eBay condition metafields (see the condition-fix block in approve).
  condFix?: boolean;
};

// ⚠️ ENTITIES MUST BE DECODED BEFORE NORMALISING, and forgetting it produced a
// false drift finding on the very first real sweep. `norm` strips punctuation to
// spaces, so `&amp;` does not vanish — it becomes the WORD "amp", and
// "Auto & Manual Lens" vs "Auto &amp; Manual Lens" compares as different. That
// is the exact difference the migration header says accounts for 25 of the 29
// title mismatches across the estate, so getting it wrong buries the three that
// matter under the noise.
const decodeEnt = (s: string) => (s || "")
  .replace(/&amp;/gi, "&").replace(/&quot;/gi, '"')
  .replace(/&#0*39;|&apos;/gi, "'").replace(/&nbsp;/gi, " ")
  .replace(/&lt;/gi, "<").replace(/&gt;/gi, ">");

const norm = (s: string) =>
  decodeEnt(s || "").toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();

// Whole days since an ISO timestamp, or null if it is unreadable. Used only to
// tell a reviewer how old the eBay snapshot behind a drift finding is.
function _daysAgo(iso: string): number | null {
  const ms = Date.now() - Date.parse(iso);
  if (!isFinite(ms) || ms < 0) return null;
  return Math.floor(ms / 86400000);
}
const tokens = (s: string) => norm(s).split(" ").filter(Boolean);

// Titles that are not listings. Internal ops equipment and placeholders, six of
// which were live to the public at $3,454.94 when this was written. There is no
// title that fixes these — the fix is to unpublish — so the finding is
// report-only and the row arrives with no suggestion on purpose.
const NOT_A_LISTING = [
  /\bwip(e|ing)\s*stations?\b/i,
  /\bfor\s+lee'?s?(\s+summit)?\s*\d*$/i,
  /^(OVL|LEE|WSP|MPL|BAL)\s*\d/i,
  /\b(test\s+(item|product|listing)|placeholder|do\s+not\s+(buy|list|sell)|internal\s+use)\b/i,
  // A title with no spaces at all that mixes letters and digits is a code
  // somebody typed into the wrong box ("OVL4Wiping1"), not a product name.
  /^(?=.*[A-Za-z])(?=.*\d)[A-Za-z0-9._-]{6,}$/,
];

// THE TITLE ASSERTS HARDWARE THE MODEL CONTRADICTS.
// Every rule here came from a real row, not from imagination — a Nikon Z 6 sold
// as a "Digital SLR DSLR", a ZV-E10 sold as L-Mount when it is E-mount. Adding
// one is a single entry, and the shape is deliberately narrow: `when` has to
// match a model family confidently before `claims` is allowed to mean anything.
// ⚠️ EVERY PATTERN HERE NEEDS A NEGATIVE LOOKAHEAD, and both of the ones below
// were caught by the first dry run proposing a SEVERITY 3 LIE.
//   `canon\s+eos\s+r`  matched "Canon EOS **R**ebel T2i" and offered to relabel
//                      a DSLR as mirrorless. Fixed with (?![a-z]).
//   `a[1379]`          matched "Sony Alpha **A1**00", an A-mount DSLR, and would
//                      have done the same. A700/A200 too. Fixed with (?!\d).
// A false positive at severity 3 is worse than no rule: it spends the credibility
// that makes somebody read the true ones. Any rule added here must be tested
// against a real sweep before it ships.
const MIRRORLESS =
  /\b(nikon\s+z\s?\d|canon\s+eos\s+rp?(?![a-z])|sony\s+(alpha\s+)?(a(?:1|7|9)(?:r|s)?(?!\d)|a6\d{3}|zv-?e|nex)|fuji(film)?\s+x-(t|s|pro|e|h)|lumix\s+(s|gh|g)\d|om-?d\b|e-m\d)/i;

// ⚠️ A PS4 PRO IS CUH-7xxx (7000 / 7100 / 7200); CUH-1xxx and CUH-2xxx are the
// original and the Slim — fixed Sony model numbers, not outside knowledge of a
// product line. MPL's "Broken Sony PlayStation 4 Pro 500GB … CUH-1115A" (denied
// 2026-12-05; the photos show a Pro) says Pro and 500GB and carries an original's
// number: no Pro was ever 500GB. REPORT-ONLY: which of the name, the part number
// or the storage is the wrong one is on the label under the unit, so there is no
// replacement to offer — the finding sends the store to it.
const PS4_PRO_NAME = /\b(?:playstation\s?4|ps4)\s+pro\b/i;
const PS4_NOT_PRO_MPN = /\bCUH-?[12]\d{3}[A-Z]?\b/i;
const CONFLICTS: { when: RegExp; claims: RegExp; replace?: [RegExp, string]; says: string }[] = [
  {
    when: PS4_PRO_NAME,
    claims: PS4_NOT_PRO_MPN,
    says: "The title says PlayStation 4 Pro, but its part number is an original or Slim model's: a Pro is CUH-7xxx, and no Pro was ever 500GB. Either the name or the part number is wrong — read the label under the console and fix whichever it is, in the title and the listing's details.",
  },
  {
    // Nikon Z, Canon R/RP, Sony a7/a9/a1/a6xxx/ZV-E/NEX, Fujifilm X-T/X-S/X-Pro,
    // Panasonic S/GH/G, OM System / Olympus E-M — all mirrorless.
    when: MIRRORLESS,
    claims: /\b(dslr|digital\s+slr)\b/i,
    replace: [/\s*\b(digital\s+slr\s+dslr|dslr\s+digital\s+slr|digital\s+slr|dslr)\b/gi, " Mirrorless"],
    says: "The title calls this a DSLR, but this model is a mirrorless camera. A buyer searching DSLR does not want it, and a buyer searching mirrorless cannot find it.",
  },
  {
    // Sony bodies are E-mount. L-Mount is the Panasonic, Sigma and Leica
    // alliance, so this is a factual error about which lenses fit. Scoped to a
    // Sony BODY rather than the word "Sony", so a third-party L-mount lens that
    // happens to name Sony in its title is not caught.
    when: new RegExp(`\\bsony\\b(?=.*${MIRRORLESS.source})|${MIRRORLESS.source}(?=.*\\bsony\\b)`, "i"),
    claims: /\bl-?mount\b/i,
    replace: [/\bl-?mount\b/gi, "E-Mount"],
    says: "The title says L-Mount. Sony bodies are E-mount — L-Mount is the Panasonic, Sigma and Leica alliance, so this tells a buyer the wrong lenses fit.",
  },
];

// TWO DISTINCT MAJOR PRODUCTS IN ONE LISTING IS A BUNDLE. One product plus its
// own charging cable is not.
//
// ⚠️ THIS DELIBERATELY DOES NOT READ `whats_include`. The first version did, and
// proposed adding "Bundle" to 21 of 25 titles including a single Xbox 360 game —
// because that metafield is an ACCESSORY CHECKLIST, not a bundle manifest. Real
// values: a speaker's is "USB Cable, Original Box, Power Cord"; a monitor's is
// "HDMI Cable, Power Adapter"; a game's is "Case, Manual, Inserts". None of
// those is a second product. The real bundles in the estate announce themselves
// in the title instead — "GeForce RTX 4060 Ti 1TB SSD MSI" (a GPU and an SSD),
// "Core i9-13900k and 2x16GB DDR5 FlareX" (a CPU and RAM) — so distinct major
// categories in the title is the signal, and the accessory list stays out of it.
const MAJOR_CATEGORIES: [string, RegExp][] = [
  ["graphics card", /\b(gpu|graphics\s+card|geforce|radeon|rtx|gtx|quadro)\b/i],
  ["storage", /\b(ssd|hdd|nvme|hard\s+drive|solid\s+state)\b/i],
  ["processor", /\b(cpu|processor|core\s+i[3579]|ryzen|xeon|threadripper)\b/i],
  ["memory", /\b(\d+gb\s+(ddr\d|ram)|ddr\d\b|\bram\b)/i],
  ["monitor", /\b(monitor|display)\b/i],
  ["laptop", /\b(laptop|notebook|macbook|chromebook)\b/i],
  ["console", /\b(playstation|ps[345]\b|xbox|nintendo\s+switch|wii)\b/i],
  ["phone", /\b(iphone|galaxy\s+s\d|pixel\s+\d|smartphone)\b/i],
  ["camera body", /\b(camera|dslr|mirrorless)\b/i],
  ["lens", /\b(lens|nikkor|\d+-\d+mm)\b/i],
  ["printer", /\b(printer|scanner)\b/i],
  ["tablet", /\b(ipad|tablet)\b/i],
];

// A bundle word already present. `set`, `lot` and `kit` count as "already said"
// but are NEVER written by the fixer — they carry specific promises to a buyer
// that only the person holding the item can make.
const BUNDLE_WORDS = /\b(bundle|kit|lot|set|combo)\b/i;

// Redundant synonym runs the listing tool emits by category. "Digital SLR DSLR
// Camera" says the same thing twice and spends 12 of 80 characters doing it.
// ⚠️ RETIRED 2026-08-28, and NOT because it was inaccurate.
// "Digital SLR DSLR Camera" really is redundant — but Ethan: "that's just the
// name of one of the Type category options" in PayMore's listing software. So it
// is a CORP VOCABULARY choice reaching 21 titles, not 21 mistakes, and a store
// manager approving 21 rewrites does not stop the 22nd being generated tomorrow.
// The fix is one Type value at corp; queueing the symptom would spend a
// manager's attention on something they cannot actually fix.
//
// Kept as data rather than deleted so the list is here the day corp changes the
// vocabulary and somebody wants to clean up the back catalogue in one pass.
const REDUNDANT_RETIRED: [RegExp, string][] = [
  [/\bdigital\s+slr\s+dslr\b/gi, "DSLR"],
  [/\bdslr\s+digital\s+slr\b/gi, "DSLR"],
  [/\bssd\s+solid\s+state\s+drive\b/gi, "SSD"],
  [/\bhdd\s+hard\s+drive\b/gi, "HDD"],
];

// A title with none of these names no product at all. Drawn from what the five
// catalogues actually sell — a monitor with no "Monitor" in it ("Codi 34"
// MO34H-UC 4K LED Mini-LED Ultra Wide") is invisible to the search that would
// have bought it.
const PRODUCT_NOUNS = [
  "monitor", "laptop", "notebook", "desktop", "computer", "pc", "camera", "lens",
  "console", "phone", "smartphone", "tablet", "watch", "headphones", "headphone",
  "earbuds", "headset", "speaker", "soundbar", "receiver", "amplifier", "amp",
  "keyboard", "mouse", "router", "modem", "switch", "server", "tv", "television",
  "projector", "printer", "scanner", "drive", "ssd", "hdd", "card", "gpu",
  "processor", "cpu", "motherboard", "ram", "memory", "controller", "game",
  "guitar", "bass", "drum", "piano", "keyboard", "microphone", "mixer",
  "turntable", "radio", "charger", "adapter", "cable", "battery", "case",
  "bag", "tripod", "gimbal", "drone", "scooter", "bike", "vacuum", "blender",
  "kit", "bundle", "lot", "set", "system", "player", "recorder", "deck",
  "telescope", "binoculars", "airpods", "ipad", "iphone", "macbook",
  // Added after the first full sweep named them as gaps, each one a title that
  // was falsely accused of not saying what it is.
  "supply", "glasses", "subwoofer", "equalizer", "amplifier", "smartwatch",
  // Power tools — a whole department at MPL that had none of its nouns listed.
  "stick", "streamer", "dongle", "remote", "soundbar", "turntable", "mixer",
  "level", "wrench", "driver", "drill", "grinder", "sander", "saw", "ratchet",
  "impact", "bandfile", "nailer", "stapler", "blower", "trimmer", "doorbell",
  "multimeter", "inflator", "gauge", "light", "flashlight", "heater", "pump",
  "base", "servo", "console", "figure", "card", "wheel", "pedal", "stand",
  "motherboard", "headphones", "webcam", "dock", "hub", "lamp", "fan", "chair",
  // Named by the 2026-09-03 shelf census as titles that DO say what they are
  // and were being accused anyway: "TI-84+ CE" (Graphing Calculator),
  // "Nintendo Wii U Gamepad", "1000W Modular PSU", "CPU & Motherboard Combos".
  "calculator", "gamepad", "psu", "combo",
  // MPL's Milwaukee 3624-20 "M12 Green Laser- Cross Line & 4- Points", denied
  // 2026-10-05 "it's fine": a cross-line laser that says Laser, accused anyway.
  "laser",
  // LEE's "Phonak D-Dry+ Hearing Aid Dryer Dehumidifier UV Sanitizer", denied
  // 2026-11-19 "the item does specify what it is": three product words, none on
  // this list, and a Type ("Electrical Hygiene Station") sharing none of them.
  // The appliance family it belongs to came in with it.
  "dryer", "dehumidifier", "humidifier", "sanitizer", "purifier", "cleaner",
  // WSP, 2026-12-05: five titles that were fixed once and came back flagged "never says what the
  // item IS" — "New Brother TN433Y Yellow Toner Cartridge" (x3), "Milwaukee M18 Compact Heat
  // Gun", "Milwaukee M18 Oscillating Multi -Tool". Every one names its product; none of these
  // words were on the list.
  "toner", "cartridge", "gun", "tool", "ink",
];

// ⚠️ PLURALS. The list is singular and the match used to be exact, so "Bargain
// Bin Monitors", "Bargain Bin Keyboards" and "Bargain Tech Bags" were all
// accused of never saying what they are — while saying it plainly. Singularise
// the token before testing: cards→card, lenses→lens, switches→switch,
// batteries→battery.
const singularToken = (t: string): string =>
  /ies$/.test(t) && t.length > 4 ? t.slice(0, -3) + "y"
    : /(s|x|z|ch|sh)es$/.test(t) ? t.slice(0, -2)
      : /[^s]s$/.test(t) && t.length > 3 ? t.slice(0, -1)
        : t;

// A token counts as naming the product when it IS a listed noun, or when it
// ENDS with a listed noun of five or more characters — long enough that
// "smartwatch"/"watch" and "smartphone"/"phone" match while "briefcase"/"case"
// and "keycard"/"card" (both four) cannot.
const isProductNoun = (t: string): boolean => {
  const one = singularToken(t);
  return [t, one].some(w =>
    PRODUCT_NOUNS.includes(w)
    || PRODUCT_NOUNS.some(n => n.length >= 5 && w.length > n.length && w.endsWith(n)));
};

// Whether a buyer can reach this listing by its model number even though the
// title never names the kind of thing it is.
//
// ⚠️ THE TITLE'S OWN PART NUMBER COUNTS, NOT ONLY A SPEC FIELD. This used to
// require a Model or MPN field, and MPL's Milwaukee stock carries neither — only
// Brand and a shelf. So "Milwaukee 48-11-1850 M18 18V Red Lithium XC 5.0" was
// graded unreachable (severity 2) with the part number a tool buyer actually
// types sitting in the title. Denied 2026-10-05, rightly.
//
// The shape accepted from the title alone is digit groups joined by hyphens
// (3624-20, 48-11-1850, 2767-20). Lens ranges and sizes do not qualify: in
// "18-55mm" and "70-300mm" the unit runs straight on, so there is no word
// boundary after the last digit group.
function findableByModel(title: string, specs: Record<string, string> | undefined): boolean {
  const numbered = tokens(title).some(t => /\d/.test(t) && t.length >= 3);
  if ((specs?.["Model"] || specs?.["MPN"]) && numbered) return true;
  return /(?:^|\s)\d{2,}(?:-\d{2,}){1,3}\b(?![-./])/.test(title);
}

// Words whose final "s" is not a plural we may strip. Two kinds: product words
// that ARE plural (nobody searches for "a headphone"), and singulars that merely
// end in s — "Other Camera Lens" became "Camera Len" the first time this ran,
// which is the whole reason the list is written down rather than reasoned about.
const KEEP_PLURAL = new Set([
  "headphones", "glasses", "airpods", "binoculars", "earbuds",
  "lens", "bass", "windows", "plus",
]);

// Shelves are named in the plural ("Nintendo Consoles", "Microphones"); a title
// wants the singular. Only the LAST word changes — "Windows Laptops" becomes
// "Windows Laptop", not "Window Laptop".
// ⚠️ NOT A BARE TRAILING "s". That version turned "Cameras/Lenses" into
// "Cameras/Lense" and shipped it as a live GoPro suggestion, and would have made
// "Switches" → "Switche" and "Glasses" → "Glasse".
function depluralise(v: string): string {
  const parts = v.split(" ");
  const last = parts[parts.length - 1] || "";
  if (KEEP_PLURAL.has(last.toLowerCase())) return v;
  let one = last;
  if (/ies$/i.test(last) && last.length > 4) one = last.slice(0, -3) + "y";
  else if (/(s|x|z|ch|sh)es$/i.test(last)) one = last.slice(0, -2);
  else if (/[^sS]s$/.test(last) && last.length > 3) one = last.slice(0, -1);
  parts[parts.length - 1] = one;
  return parts.join(" ");
}

// ⚠️ DEPARTMENT NAMES ARE NOT PRODUCT WORDS. Shopify's Type for an Intel CPU is
// literally "Computer Part"; appending it makes a title worse, not findable.
// "Tool", "Equipment" and "Device" are departments too — proposing Collection
// "Tool" produced "Milwaukee 3622-20 M12 12V Laser Level Tool" across ten MPL
// rows. The 2026-09-03 census found "General/Other" and "Video Gaming" reaching
// live one-click suggestions on six rows across OVL, MPL and WSP.
const GENERIC_SHELF =
  /^(computer\s+part|pc\s+part|part|component|accessory|misc(ellaneous)?|general|electronics?|item|tool|equipment|device|hardware|gear|supply|goods|merchandise|unit|video\s+gaming|gaming|aftermarket\s+gaming|smart\s+home|home)$/i;

// A shelf name is not automatically a title word. PayMore files stock on three
// levels and only the bottom two reliably name the product:
//     Collection      "Computer Part"          the DEPARTMENT
//     Sub-Collection  "Graphics Card (GPU)"    the SHELF — the product word
//     Type            "Gaming Keyboard"        the item, when a lister typed one
// Measured over 4,034 products on 2026-09-03: 1,457 carry a Sub-Collection and
// its vocabulary is 111 values that are overwhelmingly real product words
// ("RAM", "Motherboard", "Hard Drive", "Power Supply", "Camera Lens"). Nothing
// read Sub-Collection before, so a graphics card shelved as "Graphics Card
// (GPU)" was told "no safe automatic fix" while the answer sat in the listing.
//
// Returns the words to append, or null for "we have nothing to propose".
// ⚠️ NULL IS ALWAYS SAFE AND A BAD WORD NEVER IS — this feeds a one-click
// button over a live listing, so every rule below fails closed.
function shelfNoun(value: string, title: string, shelfLevel = false): string | null {
  let v = (value || "").trim();
  if (!v || PLACEHOLDER.test(v)) return null;
  // ⚠️ A SLASH MEANS "ONE OF THESE" AND WE DO NOT KNOW WHICH. "Printer/Scanner",
  // "Keyboard/Mouse", "Routers/Modems" describe the shelf, not the item. This is
  // also what was putting "General/Other" on the end of five live titles.
  if (v.includes("/")) return null;
  // A parenthetical is a disambiguator, and only an ACRONYM earns title space:
  // "Graphics Card (GPU)" → "Graphics Card GPU" (buyers search both),
  // "Apple MacBook (Intel)" → "MacBook", "Hard Drive (HDD, SSD)" → "Hard Drive".
  v = v.replace(/\s*\(([^)]*)\)/g, (_m: string, inner: string) =>
    /^[A-Z]{2,5}$/.test(String(inner).trim()) ? ` ${String(inner).trim()}` : "");
  // ⚠️ THE AMPERSAND IS THE TELL — BUT ONLY AT THE DEPARTMENT LEVEL.
  // PayMore's DEPARTMENTS are named "Audio & Video", "Cameras & Photo"; products
  // are not, and proposing one gives a title a department label ("New Roku
  // Streaming Stick 4K Audio & Video"). The product-word test below does not
  // catch "Cameras & Photo" on its own, because "Cameras" really is a product
  // word. So the character is only tolerated one level down, on the SHELF, where
  // the whole 111-value vocabulary contains exactly one: "CPU & Motherboard
  // Combos", which is a real thing a buyer types.
  if (v.includes("&")) {
    if (!shelfLevel) return null;
    v = v.replace(/\s*&\s*/g, " ");
  }
  // Shelf bookkeeping, not words a buyer types.
  v = v.replace(/^others?\s+/i, "").replace(/\s+brands?$/i, "")
       .replace(/\s+/g, " ").trim();
  if (!v) return null;
  v = depluralise(v);
  // ⚠️ THE BRAND IS ALREADY IN THE TITLE. "Canon Digital Camera" on a Canon
  // listing must append "Digital Camera", and "Milwaukee Tool" on a Milwaukee
  // listing collapses to "Tool" — a department word, which then dies below
  // exactly as it should.
  const have = new Set(tokens(title));
  v = v.split(" ").filter(w => w && !have.has(norm(w))).join(" ").trim();
  if (!v || GENERIC_SHELF.test(v)) return null;
  // ⚠️ THE LIST GATES WHAT WE ADD, NOT WHAT WE ACCUSE. `isProductNoun` must
  // never depend on PRODUCT_NOUNS being complete — a gap there is a false
  // accusation against a fine title. Here a gap is only silence, so requiring
  // the PROPOSAL to contain a known product word is safe, and it is what stops a
  // department name nobody has thought of from being appended to a live listing.
  if (!tokens(v).some(isProductNoun)) return null;
  if (v.length > 32) return null;
  return v;
}


// Measurements and capacities are not model numbers. Without this, "33MP" and
// "1TB" get sent to Browse as if they were a model name and every camera in the
// estate comes back as a nonexistent model.
const NOT_A_MODEL = /^(\d+(\.\d+)?(mp|tb|gb|mb|kb|ghz|mhz|hz|k|w|v|mm|cm|in|inch|oz|lb|ml|l|fps|bit|core|p)|\d{1,4}|[ivx]+|4k|8k|1080p|720p|hd|uhd|fhd|usb|hdmi|wifi|bt|led|lcd|oled|qled|ddr\d?|nvme|sata|pcie)$/i;

// A model-shaped token: has a digit, is long enough to be distinctive, and is
// not a measurement. "SM-G781U", "MO34H-UC", "DDJ-SZ", "K-1".
// ⚠️ THE MODEL TO CHECK COMES FROM THE SPEC TABLE, NOT FROM THE TITLE, and
// guessing it from the title is what made the first version of this check
// useless. Measured over 450 items across the five stores it produced 13
// severity-3 findings of which roughly two were real:
//
//   "New Ultimate Ears WONDERBOOM 4 ... SR0192"  brand read as "New", and the
//                                                MPN checked as a model
//   "WiFi Only Apple iPad Pro ... MTFL2VC/A"     brand read as "WiFi"
//   "Corsair RM850x 80 Plus Gold 850W"           letter-stripping "RM850x" and
//                                                pairing it with 80 invented the
//                                                model "RMx 80"
//
// Every one of those is a title that is perfectly fine being accused, at the
// highest severity, of naming a product that does not exist. Shopify already
// records Brand and Model as their own fields — "Ultimate Ears" / "WONDERBOOM
// 4", "Sony" / "OX 7 IV" — so there is nothing to guess and no MPN to trip over.
//
// (The spec table carries the SAME wrong model as the bad title, "OX 7 IV", so
// comparing the two offline would catch nothing: the mistake is made upstream in
// PayMore's listing tool, in both fields at once. Asking the market is the only
// way to see it.)
function specModel(specs: Record<string, string> | undefined): { brand: string; model: string } | null {
  const brand = String(specs?.["Brand"] || "").trim();
  const model = String(specs?.["Model"] || "").trim();
  if (!brand || !model || PLACEHOLDER.test(brand) || PLACEHOLDER.test(model)) return null;
  // A one-character model is not distinctive enough to judge by, and a very long
  // one is prose somebody pasted into the wrong field.
  if (norm(model).replace(/ /g, "").length < 2 || model.length > 40) return null;
  return { brand, model };
}

function modelTokens(title: string): string[] {
  const single = (title.match(/\b[A-Za-z][A-Za-z0-9]*(?:[-/][A-Za-z0-9]+)*\b/g) || [])
    .filter(t => /\d/.test(t) && t.replace(/[^A-Za-z0-9]/g, "").length >= 2)
    .filter(t => !NOT_A_MODEL.test(t.replace(/[^A-Za-z0-9]/g, "")));

  // ⚠️ THE MODEL IS OFTEN TWO WORDS, AND THE CASE THIS FEATURE WAS BUILT FOR IS
  // ONE OF THEM. OVL's $1,499.99 camera is titled "Sony OX 7 IV 33MP Mirrorless
  // Digital Camera" — the alpha of an a7 IV mangled into "OX". Tokenised one
  // word at a time that yields "OX" (no digit), "7" (no leading letter) and
  // "33MP" (a measurement), so the single-token pass finds NOTHING to check and
  // the one title in the estate that most needs checking sails through. Verified
  // exactly that way before this was added.
  //
  // PayMore's own convention writes these spaced — "Nikon Z 6", "Sony Alpha A7
  // II" — so a short letter run followed by a bare number is a model name.
  //
  // ONLY IN THE FIRST FOUR WORDS. A model sits at the front of a title, right
  // after the brand; further along, the same shape is a socket or a spec ("LGA
  // 1700", "Thread 32") and asking eBay about those would raise a severity-3
  // finding about a title that is perfectly fine.
  const words = title.trim().split(/\s+/).slice(0, 4);
  const pairs: string[] = [];
  for (let i = 0; i < words.length - 1; i++) {
    const a = words[i].replace(/[^A-Za-z]/g, "");
    if (a.length < 1 || a.length > 3) continue;
    // ⚠️ THE NUMBER MUST BE A BARE NUMBER, punctuation and all. `LG 34"` is a
    // brand and a SCREEN SIZE, and a loose test that stripped the inch mark
    // turned it into the model "LG 34" — a query eBay would answer with nothing,
    // raising a severity-3 "this model does not exist" against a monitor whose
    // title is perfectly good. Same shape as `24GB`, `2TB`, `100Hz`.
    if (!/^\d{1,4}[,)\].]?$/.test(words[i + 1])) continue;
    // And skip brand + number for the same reason: the first word is the brand,
    // so a number straight after it is a size or a capacity far more often than
    // it is a model.
    if (i === 0) continue;
    pairs.push(`${a} ${words[i + 1].replace(/[^0-9]/g, "")}`);
  }
  return [...new Set([...single, ...pairs])].slice(0, 4);
}

// ⚠️ "BROWSE RETURNED NOTHING" IS NOT A TEST FOR A MODEL THAT DOES NOT EXIST.
// That was this check's first design and it is simply wrong: eBay's Browse
// search is FUZZY, not exact. Querying "Sony OX 7" — a model that has never
// existed, the alpha of an a7 IV mangled into "OX" — returns three live
// listings, because Browse happily matches "Sony" and "7" and ranks something.
// Measured on the exact title this feature was built for, which is the only
// reason it was caught.
//
// So Browse is used as a CORPUS, not as an oracle: ask for listings, then look
// for the model string in the titles that come back. A real model is named by
// the listings selling it; a mangled one is named by none of them.
// ⚠️⚠️ AND OUR OWN LISTINGS MUST BE THROWN OUT OF THE CORPUS FIRST, or the check
// validates every mistake it exists to catch. We share the eBay account, our
// items are live, and Browse returns them: the FIRST result for "Sony OX 7" is
// PayMore's own "Sony OX 7 IV 33MP Mirrorless Digital Camera". A bad title is
// therefore its own proof that the model is real. Measured, again on the one
// title this was built for — the corpus test looked like it worked until the hit
// titles were printed.
//
// Excluded two ways because neither is sufficient alone: by eBay item id (which
// Browse returns as "v1|123456789|0", so the numeric middle is what matches
// ebay_live), and by an identical title (which catches a listing of ours that
// the sweep has not seen yet, and MC's copies of the same product).
// OTHER SELLERS' LISTINGS ONLY.
function otherSellers(hits: any[], ownIds: Set<string>, ourTitle: string): any[] {
  const mine = norm(ourTitle);
  return hits.filter(h => {
    const id = String(h?.itemId || "").split("|")[1] || "";
    if (id && ownIds.has(id)) return false;
    return norm(String(h?.title || "")) !== mine;
  });
}

// How many other sellers' listings we insist on before we are willing to say a
// model does not exist. Below this the answer is "we could not tell", which is a
// different thing and must not be reported as a finding — a severity-3 accusation
// resting on one or two unrelated results is exactly what teaches a reviewer to
// stop reading the reasons.
// ============================ TITLE STRENGTH ================================
// "If we believe the title is like 90%+ strength we don't need to change
// anything. I'm looking for the lazy titles" — Ethan, 2026-08-28.
//
// Strength = how much of what THE LISTING ITSELF ALREADY KNOWS the title uses.
// No eBay, no guessing, and the fix is never invented: the missing value is
// sitting in the spec table.
//
// Measured over the whole OVL storefront (831 products with a spec table):
//   734 titles are at 100% — they already carry every title-worthy spec
//     38 sit at 60-69%
//      6 fall under 60% with room to spare, and ALL SIX are real:
//        "ANTEC 520W HIGH CURRENT GAMER POWER SUPPLY"  Brand is PowerSpec, MPN PS 650BSM
//        "Philips Shockbox … Speaker"                  Model is Shockbox 7200
//        "KIOXIA 2280mm 512GB M.2 NVMe"                MPN KBG5AZNV512G
//        "DJI Zenmuse X9-6K …"                         MPN VDCDJZX96KGM
//        "Xbox Elite Controller Series 2 ModdedZone"   MPN 1797
//        "Vintage Kaypro 286i Desktop Computer"        MPN MODEL C, 80286 6MHz
//
// ⚠️ THE FIELD LIST IS THE WHOLE BALLGAME. With Condition, Genre, Publisher and
// Release Year counted, 224 titles looked lazy and almost none were — those
// belong in eBay's own condition field or nowhere ("Acceptable" in a title
// repels a buyer). Narrowing it to what somebody actually TYPES took 224 -> 6
// with no loss of a real finding. Add a field here only after re-measuring.
// ⚠️ MPN IS NOT IN HERE, and that is Ethan's DJI question answered: the tool
// proposed "DJI Zenmuse X9-6K for Ronin 4D Gimbal Camera with Counterweight
// VDCDJZX96KGM" — nobody searches a 12-character part number, so it spends 13 of
// the 80 characters on a string no buyer will ever type. Dropping MPN removes the
// DJI and Xbox rows entirely and leaves the ones that name something real
// ("Shockbox 7200", a processor).
const TITLE_SPECS = ["Brand", "Model", "Storage", "Capacity", "Storage 1",
  "Memory (RAM)", "Processor", "Screen Size", "Color", "Platform", "Carrier",
  "Lock Status", "Maximum Resolution", "GPU/Graphics Card", "Wattage", "Size"];

const squash = (v: string) => norm(v).replace(/ /g, "");

// --- who listed it ----------------------------------------------------------
// Shopify product tags carry the lister's initials beside the channel tags:
// `eBay`, `CMeadows`. Ethan, 2026-09-04: "we have tags to show employee names.
// Can we show next to the Shopify listing link that tag, so we know who made
// the mistake."
//
// ⚠️ MATCHED AGAINST THE REAL STAFF LIST, NEVER GUESSED FROM SHAPE. The obvious
// shortcut is a pattern — one capital then a surname — and it picks up `eBay`
// on the very first row (e + Bay). Every channel, condition and promo tag in
// the estate would land in this column as somebody's name. So a tag counts only
// when it matches a person in `users`, and anything unmatched is left null.
//
// ⚠️ NULL IS NOT AN ACCUSATION AND NEITHER IS A NAME. Unmatched means "no tag
// resolved" — a leaver, a typo, a product listed before the convention. The
// same name will also appear beside rows where the TOOL was wrong; the denial
// notes are the proof of that. This exists so a pattern is visible, not so a
// row has a culprit.
type Lister = { tag: string; name: string };

// "CMeadows" → Calvin Meadows. Also accepts the other two orderings people
// actually type, because the convention is a habit rather than a validated
// field: full first + surname, and first + surname initial.
// ⚠️ PER STORE FIRST, THEN EVERYONE. `EKushnir` is Ethan (CORP) AND Eli (WSP),
// so the collision rule below refused it — and threw away a name that is not
// remotely ambiguous once you notice the product is at WESTPORT, where Eli works
// and Ethan does not. Sixteen of forty WSP rows in the first real sweep carried
// that tag. So each store gets its own index, the estate-wide one is the
// fallback, and a tag ambiguous inside its own store still resolves to nobody.
type ListerIx = { byStore: Record<string, Record<string, string>>;
                  all: Record<string, string> };

function listerIndex(users: { name: string; role?: string; store?: string }[]): ListerIx {
  const stores = new Set<string>();
  for (const u of users) {
    const st = String(u?.store || "").trim().toUpperCase();
    if (st && st !== "CORP") stores.add(st);
  }
  const byStore: Record<string, Record<string, string>> = {};
  for (const st of stores) {
    // CORP travels: the DM and CEO list at any store, so they belong in every
    // store's index — they just lose to a local person of the same initials.
    byStore[st] = indexOf(users.filter(u => {
      const s = String(u?.store || "").trim().toUpperCase();
      return s === st || s === "CORP";
    }), st);
  }
  return { byStore, all: indexOf(users, null) };
}

// ⚠️ A LOCAL PERSON BEATS A VISITOR. Inside one store's index, a user actually
// based there wins over a CORP user with the same initials rather than
// colliding with them — otherwise scoping to WSP would still refuse EKushnir,
// which is the whole thing this was built to fix.
function indexOf(users: { name: string; role?: string; store?: string }[],
                 home: string | null): Record<string, string> {
  const ix: Record<string, string> = {};
  const local: Record<string, boolean> = {};
  for (const u of users) {
    const full = String(u?.name || "").trim();
    // ⚠️ A SHARED STORE LOGIN IS NOT A LISTER. "Ballwin Team", "Overland Park
    // Team" and the other three are the TV-board accounts, and they index
    // perfectly happily as BTeam / OTeam — different initials, so the collision
    // rule below never catches them and a listing gets attributed to a shop.
    // Caught by this file's own harness, not by reading the code.
    //
    // The role is the fact; the name is the belt and braces for a row whose
    // role is null or renamed.
    if (String(u?.role || "").trim().toLowerCase() === "store") continue;
    if (/\bteam$/i.test(full)) continue;
    const parts = full.split(/\s+/).filter(Boolean);
    if (parts.length < 2) continue;
    const first = parts[0], last = parts[parts.length - 1];
    for (const form of [
      first[0] + last,          // CMeadows
      first + last,             // CalvinMeadows
      first + last[0],          // CalvinM
    ]) {
      const k = squash(form);
      // ⚠️ A COLLIDING FORM BELONGS TO NOBODY. Two Zachs at one store make
      // "ZM" ambiguous, and naming the wrong person is worse than naming none.
      if (k.length < 3) continue;
      const isLocal = home !== null
        && String(u?.store || "").trim().toUpperCase() === home;
      if (!(k in ix)) { ix[k] = full; local[k] = isLocal; continue; }
      if (ix[k] === full) continue;
      // Someone already holds this form. A local beats a visitor; a second
      // local, or two visitors, cancel out.
      if (isLocal && !local[k]) { ix[k] = full; local[k] = true; }
      else if (isLocal === local[k]) ix[k] = "";
    }
  }
  return ix;
}

function listerFrom(tags: string[] | undefined, ix: ListerIx,
                    store?: string | null): Lister | null {
  const st = String(store || "").trim().toUpperCase();
  // The store's own people first, then the estate. A tag that is ambiguous
  // inside its own store stays ambiguous — falling through to `all` would only
  // ever make it more ambiguous, never less.
  for (const table of [st ? ix.byStore[st] : null, ix.all]) {
    if (!table) continue;
    for (const t of (tags || [])) {
      const raw = String(t || "").trim();
      if (!raw) continue;
      const hit = table[squash(raw)];
      if (hit) return { tag: raw, name: hit };
    }
  }
  return null;
}

// ⚠️ THE TWO RULES BELOW WERE BURIED INSIDE strengthOf AND ARE NOW SHARED.
// They are what took the lazy-title check from 224 findings to 6, so anything
// that proposes a spec value has to obey them or it re-introduces every one of
// those mistakes under a new name.

// Is this value the kind of thing that belongs in a title at all?
function titleWorthy(k: string, v: string, specs: Record<string, string>): boolean {
  if (!v || PLACEHOLDER.test(v) || squash(v).length < 2) return false;
  // ⚠️ A DEPARTMENT NAME IS NOT A DETAIL. Shopify's Collection leaks into Model
  // and Type for some products — a Roku's read "Audio & Video" — and appending
  // those gives a title a shelf label rather than a fact. The ampersand is the
  // tell: PayMore's shelves are named that way, products are not.
  const coll = String(specs["Collection"] || "").trim().toLowerCase();
  const sub = String(specs["Sub-Collection"] || "").trim().toLowerCase();
  const lv = v.toLowerCase();
  if (lv === coll || lv === sub || / & /.test(v)) return false;
  // ⚠️ AN OPAQUE PART CODE IS NOT A SEARCH TERM. A single unbroken run of 8+
  // mixed letters and digits ("FWANJA1102", "VDCDJZX96KGM") is a factory code,
  // not something a buyer types.
  //
  // ⚠️⚠️ THIS TEST WAS DEAD UNTIL 2026-08-28. It read /d/ and /s/ — the
  // LETTERS d and s — because a patch script ate the backslashes off \d and
  // \s. So it demanded the value contain a lower-case "d" and contain no
  // lower-case "s", which almost no upper-case part number does either way, and
  // the guard never fired. It looked correct in review for three days. Any regex
  // written through a script gets read back out of the file afterwards.
  // ⚠️ UNDERSCORES AND SHORT RUNS COUNT TOO. "3994_JP-SGS8P-BLK" walked through
  // the first version because `_` was not in the character class, and "G3AL9"
  // because it is only five characters. A single unbroken run with no vowel is
  // a part number whatever its length.
  const solid = /^[A-Za-z0-9][A-Za-z0-9_\-/.]*$/.test(v) && !/\s/.test(v);
  if (solid && /\d/.test(v) && /[A-Za-z]/.test(v)
      && (squash(v).length >= 8 || !/[aeiou]/i.test(v.replace(/[^A-Za-z]/g, "")))) return false;
  return true;
}

// Is it ALREADY in the title? Exactly, or near enough that repeating it would
// restate the title inside itself:
//   "HP Prodesk 600 G5 Mini i5-9500T 8GB 500GB"
//        + "HP Prodesk 600 G5 Desktop Mini 8GB RAM"
// ⚠️ STEM THE PLURAL. "…Wireless Earbuds" against the spec "…in-Ear Earbud"
// overlapped at 50% for one trailing "s", and the tool proposed appending the
// title to itself.
function valuePresent(title: string, v: string): boolean {
  if (squash(title).includes(squash(v))) return true;
  const stem = (w: string) => w.length > 3 && w.endsWith("s") ? w.slice(0, -1) : w;
  const vw = tokens(v).filter(w => w.length > 1).map(stem);
  const tw = new Set(tokens(title).map(stem));
  return vw.length > 0 && vw.filter(w => tw.has(w)).length / vw.length >= 0.6;
}

// ============== WHAT THIS KIND OF THING IS NORMALLY CALLED ==================
// Ethan, 2026-08-28: "it should just be comparable by type … as long as our
// title has the same type of information as comparable sold and active items."
//
// ⚠️ LEARNED FROM OUR OWN CATALOGUE, NOT FROM EBAY, AND THAT IS THE POINT.
// He also asked whether active listings are safe to learn from: "I just don't
// want to copy titles of items that may not ever sell." Exactly right — an
// active sample contains everything that has NOT sold, and wording copied from
// it is as likely to come from a dud as from a winner.
//
// Our own storefront dodges that entirely. PayMore's listing software writes
// these titles from what sells, so the house convention is already the
// sales-informed one — and it needs no eBay call, no scope we do not hold, and
// carries no other seller's phrasing into our listing.
//
// It learns the SHAPE, never the words: "9 in 10 Custom Gaming PC titles name
// the GPU" is a fact about which KIND of detail belongs, and the value filled in
// comes from this listing's own spec table. That is also why shape survives dead
// listings where wording does not — a gaming PC that never sold still names its
// GPU.
type Bucket = { n: number; keys: Map<string, { has: number; inTitle: number }> };
type Convention = Map<string, Bucket>;

// Thresholds: a collection needs 8 products before its habits mean anything, a
// field needs to exist on 8 of them, and 70% of those must put it in the title.
// Below that it is one person's preference, not a convention.
// ⚠️⚠️ OFF BY DEFAULT. MEASURED AT ~60% PRECISION OVER ALL FIVE STORES, AND
// TWO OF THE 55 WOULD HAVE MADE A CORRECT TITLE WRONG:
//
//   "Nikon Z 6 24.5MP Mirrorless Camera"  + "Digital SLR DSLR Camera"
//   "Milwaukee 3485-20 M12 Right Angle Die Grinder"
//                                        + "3/8\" Stubby Impact Wrench"
//
// The first is the exact severity-3 error CONFLICTS exists to catch, proposed
// by us. A check that can turn a correct listing into a misdescribed one is
// worse than no check, whatever its hit rate elsewhere.
//
// WHAT IT GOT RIGHT, and why it is kept rather than deleted: it is very good on
// titles that say almost nothing — "JVC XL-R86BK" -> + Compact Disc Player,
// "Nikon SB-600" -> + Camera Flash, "Mophie JP-SGS8P" -> + Battery Case,
// "649532018505" (a bare barcode) -> + Bosch Laser Level, and every bare-part-
// number RAM listing at MPL gaining its capacity. It is also the only check that
// found the motherboard chipsets (AMD B550, Intel B560, AMD X870), which are
// real search terms nothing else proposes.
//
// WHERE IT FAILS is the mirror image: titles that are ALREADY rich, where the
// category habit adds something redundant ("Soundbar" + "Bluetooth Sound Bar"),
// contradictory (the Nikon), or simply wrong for the item (the Milwaukee). The
// mechanism has no idea what the product IS — it knows only that listings on
// this shelf usually name their Type, and a Type field can be wrong.
//
// The next version needs the value checked against the item, not just against
// the shelf: run the proposed title back through CONFLICTS and refuse anything
// that would raise one, and never propose a product noun into a title that
// already names its own. Both are real work, not tuning, so it ships off.
const CONV_ENABLED = false;

const CONV_MIN_PRODUCTS = 8;
const CONV_MIN_SHARE = 0.7;

// ⚠️ MEASURED, THEN TIGHTENED. The first version of this check produced 25
// findings at OVL of which about four were real — the same shape of failure the
// TITLE_SPECS header warns about, re-created under a new name. Every rule below
// comes from one of those bad rows, and the check is worth nothing without them.
//
// 1. NEVER APPEND A BARE NUMBER. "New Diablo III (PC, 2012) 1989" and
//    "SpongeBob … Rehydrated - Disc Only 2020". Games conventionally carry the
//    year INSIDE the parenthetical, so co-occurrence made Release Year look like
//    a house convention — and then appended it bare, in the wrong place, and on
//    Diablo with the wrong year. A convention about PLACEMENT cannot be honoured
//    by sticking the value on the end.
// 2. NEVER APPEND A VALUE THAT FIGHTS THE TITLE'S OWN NUMBERS.
//    "Micron … 16GB (1x16GB) RAM DDR4 2666MHz" + "32GB (2x16GB) RAM" put two
//    different capacities in one title. Same unit, different number, from the
//    spec-conflict check — that row needs a person, not an append.
// 3. NEVER APPEND WHEN EVERYTHING NEW IS SHORT OR GENERIC.
//    "Polaroid OneStep 600 …" + "Polaroid PDC", "Canon mini dv …" + "Canon ZR
//    Series", "Kaypro …" + "MODEL C", "… Solid State Drive" + "SSD". In each the
//    only genuinely new token is an abbreviation or a filler word, so the title
//    gets longer and says nothing more.
//
// Fields that are never title material whatever the corpus says. These are the
// same ones that took the lazy-title check from 224 findings to 6: they belong
// in eBay's own item specifics, or nowhere ("Acceptable" in a title repels a
// buyer).
const CONV_NEVER = /^(release\s*year|year|publisher|developer|genre|condition|rating|esrb|region|country|serial|sku|upc|ean|isbn|weight|dimensions|notes?)$/i;
const CONV_FILLER = new Set(["series", "model", "type", "edition", "version",
  "system", "device", "unit", "item", "gen", "generation", "the", "and", "with"]);

// At least one genuinely new word that is long enough to be a search term.
function convWorthAdding(title: string, v: string): boolean {
  const have = new Set(tokens(title));
  const fresh = tokens(v).filter(t => !have.has(t) && !CONV_FILLER.has(t));
  return fresh.some(t => t.length >= 4 && /[a-z]/.test(t));
}

// Same unit, different number, in the title and in the value.
function convContradicts(title: string, v: string): boolean {
  const units = (text: string) => {
    const out = new Map<string, Set<string>>();
    for (const m of String(text).matchAll(/\b(\d+(?:\.\d+)?)\s?(w|watt|watts|gb|tb|mb|mhz|ghz|mp|in|inch|hz)\b/gi)) {
      const u = m[2].toLowerCase().replace(/^watts?$/, "w").replace(/^inch$/, "in");
      if (!out.has(u)) out.set(u, new Set());
      out.get(u)!.add(m[1]);
    }
    return out;
  };
  const a = units(title), b = units(v);
  for (const [u, vals] of b) {
    const mine = a.get(u);
    if (mine && mine.size && ![...vals].some(x => mine.has(x))) return true;
  }
  return false;
}

function learnConvention(cands: Row[], extras: Record<string, Extra>): Convention {
  const out: Convention = new Map();
  for (const row of cands) {
    const specs = extras[row.product_id]?.specs;
    if (!specs) continue;
    const coll = String(specs["Collection"] || "").trim().toLowerCase();
    if (!coll) continue;
    let b = out.get(coll);
    if (!b) { b = { n: 0, keys: new Map() }; out.set(coll, b); }
    b.n += 1;
    for (const [k, raw] of Object.entries(specs)) {
      const v = String(raw || "").trim();
      if (!titleWorthy(k, v, specs)) continue;
      const c = b.keys.get(k) || { has: 0, inTitle: 0 };
      c.has += 1;
      if (valuePresent(row.title || "", v)) c.inTitle += 1;
      b.keys.set(k, c);
    }
  }
  return out;
}

// ⚠️ A CARRIER NAME IS A LOCK STATUS. Ethan, 2026-08-31: "Verizon and T-Mobile
// are in fact stating it is a T-Mobile device." He is right, and we were scoring
// those titles as though they had left the fact out — "Verizon Apple iPhone 13
// 128GB Midnight" was being counted as MISSING `Lock Status: Network Locked`,
// which drags its strength down and makes a complete title look lazy.
//
// Only satisfies a LOCKED status. A title that says "Verizon" over a spec
// reading `Unlocked` is a contradiction, not a statement, and stays missing.
//
// ⚠️ MVNOs COUNT AND THE OBVIOUS LIST MISSES THEM. The first version had the
// four big networks and would have failed on BAL's real row, "Consumer Cellular
// Apple iPad 1st Gen". Written against the raw title rather than norm() because
// norm turns "AT&T" into "at t".
const CARRIERS = /\b(verizon|t\s*-?\s*mobile|at\s*&\s*t|at\s*and\s*t|\bat&t\b|sprint|metro\s*by\s*t|metro\s*pcs|metropcs|boost\s*(mobile|infinite)?|cricket|us\s*cellular|consumer\s*cellular|straight\s*talk|tracfone|net\s*10|simple\s*mobile|total\s*(wireless|by\s*verizon)|page\s*plus|xfinity|spectrum|visible|mint\s*mobile|google\s*fi|h2o|lycamobile|ultra\s*mobile|red\s*pocket|safelink|assurance)\b/i;

function lockStatedByCarrier(title: string, v: string): boolean {
  return /lock/i.test(v) && !/unlock/i.test(v) && CARRIERS.test(title);
}

// ================== THE SCREEN A PHONE OR TABLET IS SOLD BY ==================
// Ethan, 2026-08-31, on the measured gap: "If you feel it is important to add the
// screen size for things like tablets and mobile devices, then we should."
//
// This is the one field that earns a rule of its own, because the lazy-title
// RATIO can never reach it: a phone title carrying brand, model, capacity and
// colour and omitting only the screen scores 80%, and 80% is a title we leave
// alone by policy. Measured over all five storefronts, Screen Size is recorded
// on 181 in-scope products and the omission is not spread evenly:
//
//   Monitor                     53 recorded,  0 omitted   <- already perfect
//   Laptops / MacBooks / AIO    66 recorded,  4 omitted
//   Apple iPhone                12 recorded, 11 omitted   <- the gap
//   Android Phones               8 recorded,  7 omitted
//   iPad / Android Tablet       22 recorded,  6 omitted
//
// So this fires on roughly 30 rows estate-wide, ~6 a store, and almost all of
// them are phones and tablets. Monitors and laptops are gated IN deliberately
// even though they are near-perfect: including a shelf that is already complete
// costs nothing and means a regression there is caught.
const SCREEN_SHELVES = /\b(iphones?|phones?|smartphones?|ipads?|tablets?|laptops?|notebooks?|chromebooks?|macbook|imac|monitors?|aio|all[\s-]?in[\s-]?one|televisions?|tvs?|handheld\s+gaming)\b/i;
// ⚠️ A SHELF OF PARTS IS NOT A SHELF OF SCREENS. "Phone Cases" and "Laptop
// Chargers" both satisfy the list above, and a replacement screen assembly can
// legitimately carry a Screen Size spec — but nobody wants 6.1" welded onto the
// title of a case. Checked second so it always wins.
const SCREEN_NOT = /\b(case|cover|charger|cable|adapter|protector|stand|mount|dock|bag|sleeve|part|parts|repair|replacement|accessor)/i;

// ⚠️ "6.1" IS TWO CHARACTERS AFTER squash(), AND TWO CHARACTERS FIND THEMSELVES
// ANYWHERE. valuePresent() squashes both sides and asks for a substring, so it
// reported 6.1" as ALREADY PRESENT in "Factory Unlocked Apple iPhone 16 128GB
// Black MYAP3LL/A" — the "61" it found is the tail of "16" and the head of
// "128". Two live rows at two stores. A measurement is only worth as much as
// its presence test, so this one is written for numbers.
//
// ⚠️ AND IT DELIBERATELY ACCEPTS A BARE NUMBER. `13` matching "iPhone 13" is a
// false PRESENT, which costs us one quiet row; demanding the inch mark would
// give a false MISSING, which puts a wrong suggestion in front of a manager.
// Between a rule that stays quiet and a rule that is wrong out loud, take quiet.
function screenSizePresent(title: string, v: string): boolean {
  const m = String(v).match(/(\d+(?:\.\d+)?)/);
  if (!m) return true;                       // no number to look for: say nothing
  const n = m[1].replace(".", "\\.");
  return new RegExp(`(^|[^\\d.])${n}\\s*(?:"|”|''|-?\\s*in(ch(es)?)?\\b)`, "i").test(title)
      || new RegExp(`(^|[^\\d.])${n}(?![\\d.])`).test(title);
}

// ⚠️ A TITLE THAT ALREADY STATES A SCREEN SIZE IS NOT MISSING ONE. OVL's HP
// Pavilion 14M-BA013DX (KS01-7857A-R3R3, denied 2026-11-05) said 14" twice and
// its Screen Size field said 15.6"; the rule only asked "is 15.6 here?", so it
// put 15.6" in front of the 14" and suggested a title naming two screens. The
// field was the wrong one — the 14M-BA013DX is a 14" laptop. When title and field
// disagree that is a conflict for a person to settle, never a gap to fill, so
// any inch-marked measurement already in the title keeps this rule quiet. Only
// an inch-MARKED number counts here: a bare "13" is as likely "iPhone 13".
function titleStatesScreen(title: string): boolean {
  return /(^|[^\d.])\d{1,3}(?:\.\d+)?\s*(?:"|”|''|-?\s*in(ch(es)?)?\b)/i.test(title);
}

// ⚠️ THE NUMBER IS THE LISTING'S, THE UNIT MARK IS OURS. BAL's HP Chromebook
// records `14in`, and "HP Chromebook … 14in" reads like a typo next to every
// other title on the shelf. Normalising the unit to an inch mark is the only
// liberty taken with a spec value anywhere in this file, and it is confined to
// the unit — the digits are never touched, so the tool still cannot invent a
// measurement it was not given.
function screenSizeText(v: string): string | null {
  const m = String(v).match(/(\d+(?:\.\d+)?)/);
  if (!m) return null;
  const n = Number(m[1]);
  if (!isFinite(n) || n < 3 || n > 120) return null;   // not a screen measurement
  return `${m[1]}"`;
}

type Strength = { pct: number; present: number; total: number;
                  missing: { k: string; v: string }[] };

function strengthOf(title: string, specs: Record<string, string> | undefined): Strength | null {
  if (!specs) return null;
  const t = squash(title);
  const present: string[] = [], missing: { k: string; v: string }[] = [];
  for (const k of TITLE_SPECS) {
    const v = String(specs[k] || "").trim();
    if (!titleWorthy(k, v, specs)) continue;
    if (t.includes(squash(v))) { present.push(k); continue; }
    // A carrier name in the title already says the device is locked. See CARRIERS.
    if (k === "Lock Status" && lockStatedByCarrier(title, v)) { present.push(k); continue; }
    // ⚠️ MOSTLY-PRESENT IS PRESENT. The exact-substring test treats a value as
    // wholly missing when nearly all of it is already in the title, and the
    // suggestions it produced were embarrassing:
    //   "HP Prodesk 600 G5 Mini i5-9500T 8GB 500GB"
    //        + "HP Prodesk 600 G5 Desktop Mini 8GB RAM"
    //   "Skullcandy Push True Wireless Earbuds"
    //        + "Push True Wireless in-Ear Earbud Black"
    // Both restate the title inside itself. A value counts as present when most
    // of its words are already there, so only a genuinely NEW detail — the
    // iPhone's 6.1" and Pink, the Higround's HG68 — is ever proposed.
    // ⚠️ STEM THE PLURAL. "Skullcandy Push True Wireless Earbuds" versus the spec
    // "Push True Wireless in-Ear Earbud" overlapped at only 50% because earbuds
    // and earbud are different strings — so the tool proposed appending the title
    // to itself. One trailing "s" was the entire difference.
    if (valuePresent(title, v)) { present.push(k); continue; }
    // ⚠️ A DEPARTMENT NAME IS NOT A DETAIL. Shopify's Collection leaks into Model
    // and Type for some products — a Roku's read "Audio & Video", a custom build's
    // "Custom PC" — and appending those gives a title a shelf label rather than a
    // fact ("New Roku Streaming Stick 4K Audio & Video Black 2160p (4K)"). The
    // ampersand is the tell: PayMore's shelves are named that way, products are not.
    missing.push({ k, v });
  }
  const total = present.length + missing.length;
  if (!total) return null;
  return { pct: Math.round(100 * present.length / total), present: present.length, total, missing };
}

// ⚠️ THE LISTING CAN SETTLE ITS OWN ARGUMENT. Ethan, 2026-08-28: "remember to
// read the HTML, meta fields, etc. to determine if our title is correct to our
// listing then we compare to eBay."
//
// He is right, and the row that prompted it proves it. BAL MO04-1726A-E10:
//     Shopify   "…1TB SSD GeForce RTX 3050"
//     eBay      "…1TB SSD GeForce GTX 1060"
//     spec table `GPU/Graphics Card Model: GeForce RTX 3050`   <- settles it
// The GPU was upgraded, the title and the spec table were both updated, and TWO
// stale copies were left behind — the eBay listing, and the `whats_include`
// metafield, which still reads "…Nvidia GeForce GTX 1060". eBay is not
// disagreeing at random; it is showing the same stale string the metafield has.
//
// Asking a manager "one of these is wrong, you pick" when the listing already
// answers is work we are creating, not work we are finding.
//
// ⚠️ ONLY ADJUDICATES A REAL CONFLICT, never a truncation. Both sides must carry
// words the other does not: "…16GB RAM 1TB SSD" versus a shortened "…16GB RAM"
// is one title being cut off, and declaring the longer one "backed by the spec
// table" would be true and useless. A spec value counts only when it is made of
// the words actually in dispute.
type Verdict = { side: "ours" | "theirs"; field: string; value: string } | null;

function adjudicate(ours: string, theirs: string,
                    specs: Record<string, string> | undefined): Verdict {
  if (!specs) return null;
  const a = new Set(tokens(ours)), b = new Set(tokens(theirs));
  const ourOnly = [...a].filter(t => !b.has(t));
  const theirOnly = [...b].filter(t => !a.has(t));
  if (!ourOnly.length || !theirOnly.length) return null;
  const so = squash(ours), st = squash(theirs);
  let backsUs: Verdict = null, backsThem: Verdict = null;
  // EVERY spec key, not just the title-worthy ones. This is not proposing an
  // edit — it is asking which side the listing's own record agrees with — and
  // the deciding field is often one nobody would put in a title
  // ("GPU/Graphics Card Model", "Storage Type 1").
  for (const [k, raw] of Object.entries(specs)) {
    const v = String(raw || "").trim();
    if (!v || PLACEHOLDER.test(v) || squash(v).length < 3) continue;
    const vt = tokens(v);
    if (!vt.length) continue;
    const inOurs = so.includes(squash(v)), inTheirs = st.includes(squash(v));
    if (inOurs === inTheirs) continue;
    if (inOurs && vt.some(t => ourOnly.includes(t)) && !backsUs) {
      backsUs = { side: "ours", field: k, value: v };
    }
    if (inTheirs && vt.some(t => theirOnly.includes(t)) && !backsThem) {
      backsThem = { side: "theirs", field: k, value: v };
    }
  }
  // Both supported means the spec table is inconsistent with itself and is no
  // longer a referee — fall back to asking the person.
  if (backsUs && backsThem) return null;
  return backsUs || backsThem;
}

const MODEL_MIN_CORPUS = 8;
// A brand is named by thousands of listings or it is not a brand. Raised from the
// model's threshold because this one carries a severity-3 accusation.
const BRAND_MIN_CORPUS = 10;

// ⚠️ FINDINGS ONLY THE MARKET HALF CAN PRODUCE, AND WHICH A RULES-ONLY SWEEP MUST
// THEREFORE NOT ERASE.
//
// Caught by testing the cron body rather than the endpoint: the twice-daily
// rules-only sweep upserts the same primary key, so it overwrote every row the
// market pass had found and `model-not-found` went 12 -> 0. OVL's $1,499.99
// "Sony OX 7 IV" — the whole reason the market half exists — dropped out of the
// queue completely and was stamped clean. Twice a day, silently, forever.
//
// A rules-only pass is not evidence that a market finding is resolved; it is
// evidence that nobody asked. So it carries them forward untouched for as long as
// the title has not changed — and the moment it HAS changed the market answer is
// about a title that no longer exists and is dropped, which is the same staleness
// rule the queue view enforces.
// ⚠️ THE NAME CHECKS ARE NOT IN HERE, and must not be added back while they are
// off by default: preserving a finding the analyser will no longer produce would
// freeze the low-precision rows into the queue permanently, which is the exact
// opposite of switching them off. Only the keyword half (short-title, built from
// category comps) is carried forward.
// Nothing left to carry forward: the name checks are gated off and the
// comps-keyword finding is retired. Kept (empty) rather than deleted because the
// merge it feeds is the right shape the moment a market-only finding earns its
// place again — and because an empty set makes the intent explicit.
const MARKET_CODES = new Set<string>([]);

function modelNamed(model: string, hits: any[]): boolean {
  const want = norm(model).replace(/ /g, "");
  if (want.length < 2) return true;
  // Separators removed, so "Z 6" matches "Z6" and "Z-6" — how sellers actually
  // write them. Without it every spaced model in the estate looks fabricated.
  return hits.some(h => norm(String(h?.title || "")).replace(/ /g, "").includes(want));
}

// ⚠️ A QUERY CAN BE TOO SPECIFIC TO JUDGE BY, and the one case this check exists
// for is the case that proves it: "Sony OX 7 IV" returns exactly ONE live
// listing — ours — so after excluding our own there is nothing left to compare
// against and the check has to abstain. Broadening to "Sony OX 7" returns other
// sellers, none of whom mention it, which is the actual finding.
//
// So the model is shortened a token at a time until enough OTHER sellers answer,
// and the full model string is what we then look for. Returns null for "could
// not tell" — never false on a thin corpus.
// Returns an EXAMPLE of what other sellers call it alongside the verdict, because
// "this model name looks wrong" is a puzzle and "the market calls it X" is an
// errand. It also keeps the finding honest about what it really detects: not only
// invented models but near-misses, which turn out to be the common case. Our
// "Mesa/Boogie Simul 395 Stereo" is a real amplifier — the market spells it
// "Simul-Class 395", and our title is missing the word that buyers search.
// ⚠️ THE BRAND IS THE PRECISE HALF OF THIS CHECK, AND THE MODEL IS THE VAGUE ONE.
// Discovered by finally running the market pass over a WHOLE store instead of a
// sample: 798 items at OVL produced 25 severity-3 model findings of which most
// were plainly wrong — "Xbox Elite Controller Series 2", "HoverAir X1 Travel
// Combo", "Minolta 100-300 f/4.5-5.6" are all real products that eBay simply has
// few or no other listings of. The earlier 75–85% precision came from a lucky
// 350-item sample. A tier full of wrong severity-3 rows is exactly the
// credibility drain every other rule in this file is written to avoid.
//
// But the TRUE positives had one thing in common — a misspelled BRAND:
//   "New Vivant outdoor camera pro"      -> Vivint
//   "Steeleseries Apex 3 TKL"            -> SteelSeries
//   "Bose Waves Music System III"        -> Wave
//   "nemko Focusrite MOSC0012"           -> nemko is a CERTIFICATION MARK
// A brand is named by thousands of listings or it is not a brand, so absence
// from a healthy sample is strong evidence. A model can legitimately be absent
// because we own the only one on the site.
//
// So they are separate findings with separate severities: a wrong brand is
// severity 3 (the listing is wrong), an unconfirmable model is severity 2 (it
// cannot be found) and says out loud that it might just be rare.
async function brandIsReal(brand: string, browse: Browse, ownIds: Set<string>,
                           ourTitle: string): Promise<boolean | null> {
  const b = brand.trim();
  if (norm(b).replace(/ /g, "").length < 3) return null;   // too short to judge
  const hits = await browse(b, undefined, 20);
  if (hits === null) return null;
  const others = otherSellers(hits, ownIds, ourTitle);
  // A real brand brings back a full page. Anything less and eBay is telling us
  // about its own catalogue, not about the brand.
  if (others.length < BRAND_MIN_CORPUS) return null;
  return modelNamed(b, others);
}

async function modelIsReal(brand: string, model: string, browse: Browse, ownIds: Set<string>,
                           ourTitle: string): Promise<{ real: boolean | null; example: string | null }> {
  const parts = model.trim().split(/\s+/);
  for (let take = parts.length; take >= 1; take--) {
    const q = `${brand} ${parts.slice(0, take).join(" ")}`.trim();
    const hits = await browse(q, undefined, 20);
    if (hits === null) return { real: null, example: null };   // could not ask at all
    const others = otherSellers(hits, ownIds, ourTitle);
    if (others.length < MODEL_MIN_CORPUS) continue;            // too thin — broaden
    // ⚠️ ONLY QUOTE AN EXAMPLE FROM A QUERY THAT BARELY BROADENED. The verdict
    // survives heavy broadening — the model still is not named by anybody — but
    // the EXAMPLE stops being about our product. Two rungs down, "Sony OX 7 IV"
    // became the query "Sony OX", whose first result is a laptop DC power jack;
    // quoting that as what the market calls our camera makes a correct finding
    // look ridiculous, and a finding nobody believes is worse than none.
    const dropped = parts.length - take;
    return { real: modelNamed(model, others),
             example: dropped <= 1 ? (String(others[0]?.title || "").slice(0, 90) || null) : null };
  }
  return { real: null, example: null };
}

// Words that must never be lifted out of a comp title into ours. Seller
// boilerplate, condition claims we have not verified, and shipping promises we
// cannot keep — copying any of these would be a claim about OUR item made on
// somebody else's authority.
const COMP_STOPWORDS = new Set([
  ...("the a an and or for with of in on to from by is are be new used open box "
    + "excellent very good fair poor mint sealed refurbished refurb renewed "
    + "tested working works fully functional untested as parts repair broken "
    + "read description see photos pictures fast free shipping ship returns "
    + "warranty guaranteed genuine original authentic oem lot bundle set kit "
    + "great condition nice clean perfect excellent+ pristine flawless top "
    + "rare htf vintage retro collectible must see look wow l k no reserve "
    + "same day usa us ca uk eu bin buy now sale deal cheap best price").split(" "),
]);

// ======================= THE NAME CHECK (Claude) ============================
// The ONE question in this file that code cannot answer, and the reason is
// written down in five failed designs above: eBay Browse is a fuzzy SEARCH, not
// a product catalogue, and half our estate is items we own the only copy of. So
// "no results" proves nothing and "some results" proves nothing.
//
// ⚠️ AND THE SPEC TABLE CANNOT SETTLE IT EITHER. OVL's $1,499.99
// "Sony OX 7 IV 33MP Mirrorless Digital Camera" is an α7 IV whose α was mangled
// into "OX" — and the spec table says "OX 7 IV" too, because PayMore's listing
// software made the same mistake in both fields. The listing agrees with itself
// perfectly. Every offline rule passes it. Nobody will ever search for it.
//
// Ethan, 2026-08-31: "If doing the same sweep can be systematic/coded, let's not
// use usage." Agreed, and that is why this is the ONLY model-backed check —
// everything else in this file stays rules, which are free, repeatable and
// auditable. This is scoped to names and nothing else.
//
// Known real ones this exists to catch, all found by hand: "Sony OX 7 IV"
// (α7 IV), "Vivant" (Vivint), "Steeleseries" (SteelSeries), "Bose Waves Music
// System" (Wave), and an AsRock B650M titled Intel when B650M is AMD.

const NAME_MODEL = "claude-opus-5";
// ⚠️ THIS IS THE COST DIAL. Thinking tokens bill as OUTPUT, at $25 per million,
// and on Opus 5 thinking is on by default at effort "high" — which is what this
// call used to run at, by saying nothing. Ethan, 2026-09-08: three $10 recharges
// in the first eight days, and ~90% of that was the model deliberating over
// 25 titles at a time.
//
// "low" because of what the task actually is. The system prompt below is a list
// of rules with an explicit abstention default, and it says the test outright:
// whether a word is MISSPELLED, not whether the model recognises the product.
// That is a shallow judgement made 25 times, not one deep one.
//
// HOW TO TELL IF THIS IS TOO LOW. The baseline at effort "high" was 52 findings
// from 3,534 titles asked — 1.47 per 100 (12 garbled, 31 wrong, 9 disputed, on
// 2026-09-08). Compare against that:
//   * near zero  -> it has stopped looking. Raise to "medium".
//   * far above  -> it has started guessing, and the findings are junk a
//                   reviewer has to wade through. Raise to "medium".
// Either way ai_usage_log says what the change cost, so the trade is visible in
// both directions. Query: findings per 100 asked, before and after this date.
const NAME_EFFORT = "low";
// Per store per run. Mirrors MARKET_MAX and exists for the same reason: the
// 150s edge wall cuts the RESPONSE while the function keeps executing, so an
// over-long run reports IDLE_TIMEOUT and nobody can tell how much was saved.
const NAME_MAX = 100;
// 50, not 25: the 840-token system prompt is re-sent with every request and
// nothing caches it (it is under Opus 5's minimum cacheable prefix), so halving
// the request count halves that overhead. Input is only about a tenth of the
// bill, so this is the small saving — but it costs nothing to take, and a failed
// batch of 50 is not lost work: those rows keep no stamp and the next run picks
// them up again.
const NAME_BATCH = 50;          // products per request
const NAME_CONCURRENCY = 4;     // batches in flight — 100 items in one round trip

// ⚠️ BUMP THIS WHEN WHAT WE SEND CHANGES. It is stored next to every answer, so
// changing it re-asks about every listing automatically instead of leaving old
// answers that were given less to look at. This is the whole reason the column
// exists: adding metafields later costs one backfill, not a wiped table.
const ASK_RECIPE = "v2:title+fields";
// ⚠️ v1 ANSWERS ARE KEPT, EXCEPT THE DISPUTED ONES. Bumping the recipe re-asks
// the whole estate, and at ~3,500 listings that is a bill for answers that were
// almost all "ok" and would be "ok" again. v2 adds the listing's fields, which
// changes only what a dispute can be settled by — so only rows holding a
// name-disputed finding are re-asked (candidatesFor), plus anything new or
// retitled, which never had an answer to keep.
const ASK_RECIPE_V1 = "v1:title+brand+model";

// Carried forward on a rules-only pass, exactly as MARKET_CODES is — otherwise
// the twice-daily cron shares a primary key with these rows and stamps them
// `clean`, which is precisely how the market's findings were erased twice a day
// until 2026-08-28.
const NAME_CODES = new Set<string>(["name-garbled", "name-wrong", "name-disputed"]);

// The fields a listing uses to say what it IS. The name check is allowed to
// disagree with a title; it is not allowed to quietly overwrite one of these,
// because they are the listing's own account of its identity and a person put
// them there. Anything outside this list (Color, Condition, Screen Size…) is
// not an identity claim and does not block a correction.
//
// ⚠️ NOT ALL SPECS. Matching on every field would let an incidental value veto a
// real fix — "Extreme" appearing in a Model field should not protect the word
// "Extreme" everywhere in the title.
//
// ⚠️ FOR SOME THINGS THE SPEC IS THE NAME, AND A LENS IS THE CLEAREST CASE.
// MPL's Rokinon (MO03-2519C-E10, denied 2026-09-04) is the same bug as the
// T43WD-40 and Xbox One denials, on a field this list had not reached:
//
//   Maximum Aperture = f/2.2, title says f/2.2  →  we proposed f/2.0
//   note: "This is a 2.2 lens. Shown in the pictures"
//
// Our knowledge was not even unreasonable — the 16mm ED AS UMC CS everyone
// knows IS f/2.0. But Samyang/Rokinon also sell the CINE version of that same
// optic marked T2.2, so "2.2" on the barrel is a real marking on a real
// variant, not a mangling of 2.0. Nothing available from here settles which one
// is in the box; the person holding it settled it in a second.
//
// A lens is NAMED by its focal length and maximum aperture — "16mm f/2.0" is
// the product name, not a description of it — so both belong here for the same
// reason Model does. Focal Length is included by symmetry rather than from a
// denial: the identical failure is available on "16mm should be 14mm", and
// waiting for someone to be told their lens is the wrong length first is not a
// good reason to leave it out.
//
// Both values are specific measurements ("f/2.2", "16mm"), so neither can veto
// a fix by coincidence the way a Color of "Red" would.
//
// ⚠️ FORM FACTOR, FOR THE SAME REASON — LEE's WD Blue SN570 (MO01-5532A2-E15,
// denied 2026-09-15): Form Factor = 2280mm, title says 2280mm, and name-garbled
// proposed "2280" as a typo fix. "2280mm" is not strictly millimetres (it is
// 22 x 80), but it is how this shop writes the size in the field AND the title,
// and it is a size, not a mangled name. Approving would have rewritten the Form
// Factor field too (name-garbled is a CORRECTING_CODE). An M.2 drive, a
// motherboard (ATX / Micro-ATX) and a desktop (SFF) are all named by their form
// factor, and its values are specific enough not to veto by coincidence.
// ⚠️ …EXCEPT "2280mm" ITSELF, reversed 2026-09-30 (Ethan, on LEE's SN580,
// MO01-5700A3-E15: "you are the super computer here — we can assume something
// as humans and be wrong"). The point of the tool is to say what to change it
// TO. An M.2 size is a code (2280 = 22mm × 80mm); "2280mm" reads as 2.28 metres
// and a buyer searching "2280" never matches it. Form Factor stays an identity
// field for everything else — see isM2Misnomer, which lets exactly that one
// correction through as an ordinary fix, field included.
//
// ⚠️ PROCESSOR AND MEMORY SIZE, 2026-09-30 — two name-wrong denials in a week,
// both the listing right and our knowledge wrong, both read off the item:
//   OVL Dell Precision 5520 (KS01-B2B325-QTY7-R6R3): Processor = i7-6820HQ, and
//     photo 3 is Windows reporting exactly that. We "corrected" it to the
//     7820HQ because the 5520 is a Kaby Lake machine — some shipped Skylake.
//   LEE Kingston HyperX Fury (MO01-5580B-E15): Memory Size = 8GB (2x4GB), and
//     the photos show two HX424C15FB/4 sticks. We shrank it to one stick's 4GB.
// A CPU or a memory total is the machine's own account of what is inside it,
// read off the machine; outside knowledge of what a model "shipped with" does
// not overrule it.
//
// ⚠️ AND STORAGE, 2026-11-05 — the same lesson twice more, both name-wrong,
// both one click, both overruling a field that said otherwise in so many words:
//   WSP PS5 Slim Digital CFI-2115 (MO02-5245A-E10): Storage Capacity = 825GB,
//     we said "Slim models have 1TB".
//   BAL Samsung T7 (MO04-2527B-E5): Capacity = 2TB; we read 1TB off a part
//     number in the title that turned out to be the wrong one (a T7 Shield's).
// A capacity field is the drive's own account of itself. Disagreeing with it is
// a dispute for the photos, never a one-click swap.
const IDENTITY_FIELDS = [
  "MPN", "Model", "Platform", "Type", "Brand", "Release Year",
  "Maximum Aperture", "Focal Length", "Form Factor", "Processor", "Memory Size",
  "Storage Capacity", "Capacity", "Storage", "Storage 1",
];

// "2280mm" -> "2280": the one form-factor correction that is always right.
function isM2Misnomer(wrong: string, right: string): boolean {
  const m = /^(.*?)\b(22(?:30|42|60|80|110))\s?mm\b(.*)$/i.exec(wrong.trim());
  return !!m && `${m[1]}${m[2]}${m[3]}`.replace(/\s+/g, " ").trim().toLowerCase()
    === right.replace(/\s+/g, " ").trim().toLowerCase();
}

// ⚠️ TWO THINGS A PHOTO CANNOT TELL, from the 2026-11 denials (Ethan reviewed
// them 11-16). Both were a clean, confident read of something real — and both
// answered a question the photo does not answer:
//
//   WSP Corsair Vengeance Pro (MO02-5426B-E7, denied 11-14 "Its only one stick
//     and not two"): the label reads CMH32GX4M2D3600C18 DDR4 32GB(2X16GB), and
//     we turned "16GB (1x16GB)" into "32GB (2x16GB)". Kit makers print the KIT's
//     label on every stick (M2 = a two-module kit), so one stick carries it too.
//     A label can say how big a stick is; it cannot say how many are for sale.
//     Our own sentence even said "only one stick is shown".
//   BAL Oura Ring Gen 2 Air (MO04-2512A-E7, denied 11-10 "it shows a 6"): the
//     size is stamped inside the band, side-on in photo 2. With OURA upright it
//     is a 6; we read it upside down as a 9. A lone 6/9 has no "up".
//
// So a photo-only correction that does nothing but add sticks of the same size,
// or nothing but swap 6s and 9s, is not settled by the photo. analyse drops it.
function photoCannotSee(wrong: string, right: string): boolean {
  if (wrong.length === right.length && wrong !== right) {
    let diff = 0, flips = 0;
    for (let i = 0; i < wrong.length; i++) {
      if (wrong[i] === right[i]) continue;
      diff++;
      if (wrong[i] + right[i] === "69" || wrong[i] + right[i] === "96") flips++;
    }
    if (diff === flips) return true;
  }
  // ⚠️ A SYSTEM SCREEN SHOWS WHAT IS LEFT, NOT WHAT WAS FITTED (Eli, 2026-12-02,
  // WSP Valve Steam Deck MO02-5496A-R2R3: "It is 16Gb, it cannot have 14GB"). The
  // Deck has 16GB; its info screen reports 14 because the GPU takes a share. A
  // "correction" that only lowers an advertised memory size by under 15% is that.
  {
    const a = /^(\d+)\s?GB(?:\s+RAM)?$/i.exec(wrong.trim()), b = /^(\d+)\s?GB(?:\s+RAM)?$/i.exec(right.trim());
    if (a && b && [4, 6, 8, 12, 16, 24, 32, 48, 64, 128].includes(Number(a[1]))
        && Number(b[1]) < Number(a[1]) && Number(b[1]) >= Number(a[1]) * 0.85) return true;
  }
  const kit = (s: string) => {
    const m = /(\d+)\s*GB\s*\(\s*(\d+)\s*x\s*(\d+)\s*GB\s*\)/i.exec(s);
    return m ? { n: Number(m[2]), per: Number(m[3]) } : null;
  };
  const to = kit(right);
  if (to && to.n > 1) {
    const from = kit(wrong);
    if (from && from.per === to.per && from.n < to.n) return true;
    const plain = /(\d+)\s*GB/i.exec(wrong);
    if (!from && plain && Number(plain[1]) === to.per) return true;
  }
  return false;
}

// ⚠️ WINDOWS COUNTS A DRIVE IN BINARY UNITS. BAL's HP 15-CS3055WM (MO04-2376A-R4R1,
// denied 11-11 "500GB is correct"): photo 5 is Task Manager showing Disk 0 at
// 477 GB, and we offered "477GB SSD". Windows' "GB" is 2^30 bytes, so 477 GB is
// a 512GB drive — the store's 500GB was wrong too, and the reviewer was right to
// refuse ours. A title says the size on the box, so a figure that is exactly
// Windows' reading of an advertised size is written as that size. Sizes that
// are themselves advertised (120, 250, 500…) are never touched.
const ADVERTISED_GB = [16, 32, 64, 120, 128, 240, 250, 256, 480, 500, 512, 960, 1000, 2000, 4000];
const ADVERTISED_TB = [1, 2, 4, 8, 16];
function advertisedSize(text: string): string {
  return text.replace(/\b(\d+(?:\.\d+)?)(\s?)(GB|TB)\b/gi, (all: string, num: string, sp: string, unit: string) => {
    const n = Number(num), tb = unit.toUpperCase() === "TB";
    if ((tb ? ADVERTISED_TB : ADVERTISED_GB).includes(n)) return all;
    const real = n * (tb ? 1.099511627776 : 1.073741824);
    const hit = (tb ? ADVERTISED_TB : ADVERTISED_GB).find(s => Math.abs(real - s) / s < 0.01);
    if (!hit) return all;
    return !tb && hit >= 1000 ? `${hit / 1000}${sp}TB` : `${hit}${sp}${tb ? "TB" : "GB"}`;
  });
}

// ⚠️ HP'S "#ABA" IS A REGION CODE, NOT PART OF THE PART NUMBER. LEE's ProDesk
// 600 G5 Mini (MO01-6285UV-QTY2-R3R4, denied 11-17 "#ABA is not needed for model
// number"): photo 6's base label reads "Product No. 8TM81UC#ABA" and we offered
// that whole string. The reviewer was right about the suffix — #ABA (US), #ABL
// (Canada), #ABU (UK) is HP's localisation option, nobody types it, and it costs
// 4 of 80 characters — and because it was the visible difference, the REAL fix
// (85M→8TM, a T misread as a 5) was refused along with it. So a correction drops
// the suffix unless the title already wrote one.
function dropRegionSuffix(wrong: string, right: string): string {
  if (/#[A-Z0-9]{3}\b/i.test(wrong)) return right;
  return right.replace(/\b([A-Z0-9]{5,})#[A-Z0-9]{3}\b/gi, "$1");
}

// ⚠️ "WIFI ONLY" ON CELLULAR HARDWARE IS A SALES DECISION, NOT A MISTAKE. LEE's
// iPad Pro 11" M5 (MO01-6239A-F1R1, denied 11-19 "Tablet is purposely being sold
// as Wifi only"): photo 2 really does show an IMEI and a Cellular Data Number.
// Ethan: a cellular tablet with a bad IMEI is sold as WiFi only, on purpose. A
// photo can prove the modem is there; it can never prove the IMEI is clean, so
// nothing we can see settles that the title is wrong. NAME_SYSTEM already tells
// the name check not to report "WiFi Only" — this holds the photo and label
// paths to the same rule, which never read that line.
function soldWifiOnly(wrong: string): boolean {
  return /\bwi-?\s?fi\s*only\b/i.test(wrong);
}

// ⚠️ A CORRECTION THAT IS THE TITLE AGAIN, OR A GUESS, IS NOT A CORRECTION.
// LEE's Peavey DM 112 (MO01-6404A-E10, denied 12-01 "it uses the exact model
// information of this speaker"): photo 4's label reads "Item#03614480", the
// title says "03614480", and the label check offered "Item#03614480... label
// shows 03614480 with possible digit difference" — the same number with the
// label's own prefix, then its doubt written into the title. A correction is
// junk when, with a label prefix taken off, it IS the text it replaces, or when
// it hedges ("possible", "appears", an ellipsis): nobody types a doubt into a
// title. analyse drops it; labelVerdict never makes one.
function nameFixJunk(wrong: string, right: string): boolean {
  const fix = String(right || "").trim();
  if (!fix) return false;
  if (/\.\.\.|…|\b(possibl[ey]|probably|perhaps|maybe|appears?|seems?|likely|unclear|smudged|illegible|hard to read)\b/i.test(fix)) return true;
  const squash = (s: string) => s.toLowerCase().replace(/[\s\-_.#:]/g, "");
  const bare = fix.replace(/^(item|model|part|p\/n|pn|mpn|sku|s\/n|serial|cat|product)\s*(no\.?|number|#|:)?\s*[#:]?\s*/i, "");
  return squash(bare) === squash(wrong) || squash(fix) === squash(wrong);
}

// ⚠️ COLOUR IS NOT A NAME, AND A DESCRIPTION IS NOT A CORRECTION. MPL's Lenovo
// ThinkPad Thunderbolt 4 dock (MO03-3488A-R2R3, denied 11-25 "its black"): the
// dock is black with a red plate underneath (photo 10), and the name check
// offered to replace "Black" with "Black top with red bottom panel". The title's
// colour was right; the "fix" only described the item at more length. So when
// the text in question is nothing but colour words and the correction keeps it
// and adds to it, there is nothing wrong to report. (A real colour error —
// "Blue" for a black one — does not keep the wrong word, and still reports.)
const COLOR_WORDS = /^(black|white|silver|gr[ae]y|space|red|blue|navy|green|gold|rose|pink|purple|violet|yellow|orange|brown|beige|tan|graphite|midnight|starlight|charcoal|titanium|natural|bronze|copper|teal|cream|ivory|clear|transparent|matte|glossy|dark|light|and|\/|&)$/i;
function colorElaboration(wrong: string, right: string): boolean {
  const w = String(wrong || "").trim().split(/\s+/).filter(Boolean);
  if (!w.length || !w.every(t => COLOR_WORDS.test(t))) return false;
  const r = String(right || "").toLowerCase();
  return r.includes(String(wrong).toLowerCase()) && r.trim().split(/\s+/).length > w.length;
}

// ⚠️ THE MODEL'S OWN JSON LEAKS INTO ITS SENTENCES. Two denials of 11-26/11-30
// carried it to the store verbatim: the Samsung T9's "…T9 is Samsung's portable
// external SSD model name.','check':''." and the Asus's "…inside the laptop.ate."
// A sentence is cut at the first piece of serialised JSON, and a stray lowercase
// fragment after its last full stop is dropped.
function cleanModelText(s: string): string {
  let t = String(s ?? "").trim();
  const cut = t.search(/['"]\s*[,:]\s*['"]?\s*(check|why|mixup|evidence_\w+|correct_text|wrong_text|verdict|id)['"]?\s*:|['"],\s*['"]/i);
  if (cut > 0) t = t.slice(0, cut);
  t = t.replace(/([a-z]{3,})\.\s*[a-z]{1,4}\.?$/, "$1.").replace(/['",\s]+$/, "").trim();
  return t;
}

// ⚠️ SAY WHICH CHARACTER. A part number corrected by one character reads as two
// unrelated codes side by side ("85M81UC" → "8TM81UC"), and the reviewer either
// hunts for the difference or does not. Naming it is what makes it checkable
// against the label in a glance.
function oneCharSwap(wrong: string, right: string): string {
  if (wrong.length !== right.length || wrong.length < 5 || !/\d/.test(wrong)) return "";
  let diffs = 0, at = -1;
  for (let i = 0; i < wrong.length; i++) {
    if (wrong[i].toLowerCase() !== right[i].toLowerCase()) { diffs++; at = i; }
  }
  return diffs === 1
    ? ` Only one character changes: the "${wrong[at]}" should be "${right[at]}".`
    : "";
}

function identityFields(specs: Record<string, string> | undefined) {
  const out: Record<string, string> = {};
  for (const k of IDENTITY_FIELDS) if (specs && specs[k]) out[k] = specs[k];
  return out;
}

type NameVerdict = {
  verdict: "ok" | "garbled" | "wrong";
  wrong_text?: string;
  correct_text?: string;
  why?: string;
  evidence_field?: string;
  evidence_text?: string;
  check?: string;
  mixup?: string;
  // Attached by the sweep, never by the name check: what the listing's own
  // photos said when the listing's fields could not settle it. Absent means
  // nobody looked.
  photo?: PhotoAnswer | null;
  // "label": built by the label check from the photos alone, never by the name
  // check (see LABEL_SYSTEM). The photo IS the evidence, so analyse uses it even
  // when no field repeats the title.
  source?: "label";
};
type PhotoAnswer = {
  answer: "ours" | "listing" | "other" | "cannot_tell";
  photo?: number; seen?: string; should_say?: string;
  // Attached in code, never by the model: the photo it pointed at, so the
  // reviewer can open the evidence instead of taking the sentence on trust.
  url?: string;
};

// What the name check is shown of the listing, beyond its title. Identity
// fields plus Color — Color cannot veto anything (see IDENTITY_FIELDS) but it is
// often the tell: a Galaxy Watch6 in "Graphite" is the aluminum model.
function nameCheckFields(specs: Record<string, string> | undefined) {
  const out: Record<string, string> = {};
  for (const k of [...IDENTITY_FIELDS, "Color"]) {
    const v = String(specs?.[k] || "").trim();
    if (v && !PLACEHOLDER.test(v)) out[k] = v;
  }
  return out;
}

// ⚠️ A SECOND FIELD SETTLES A DISPUTE ONLY IF IT SAYS SO IN SO MANY WORDS.
// MPL's Kospet (MO03-1704B-E3, denied 2026-10-05 "it's fine"): Model = "Tank
// MK3 Ultra", the title copied it, and we were withheld as name-disputed — while
// the MPN on the same listing, TANKM3ULT-SE-BK, spells out M3. Two of the
// listing's own fields disagreed and one of them agreed with us; "nothing here
// settles it" was simply false.
//
// But "the part number says so" is also how the worst denial ever written was
// argued: SanDisk, Type = microSD Card, "the part number SDSSDE61 is a Portable
// SSD". That was the model's KNOWLEDGE of the part number, and it was wrong. So
// the test is literal and done here, not by the model: the corrected words
// (with the word before them, so a two-character "M3" cannot match by accident)
// must appear inside the other field's value, letters and digits only, and the
// wrong version must not. TANKM3ULT contains "tankm3" and not "tankmk3" — it
// passes. SDSSDE61 contains no "portablessd" — it never could.
function fieldBacksCorrection(wrong: string, right: string,
                              specs: Record<string, string>, echoField: string,
                              claimed?: string): { field: string; value: string } | null {
  const alnum = (s: string) => norm(s).replace(/ /g, "");
  const a = tokens(wrong), b = tokens(right);
  let head = 0;
  while (head < a.length && head < b.length && a[head] === b[head]) head++;
  let tail = 0;
  while (tail < a.length - head && tail < b.length - head
         && a[a.length - 1 - tail] === b[b.length - 1 - tail]) tail++;
  const ours = b.slice(Math.max(0, head - 1), b.length - tail).join("");
  const theirs = a.slice(Math.max(0, head - 1), a.length - tail).join("");
  if (ours.length < 5 || ours === theirs) return null;
  const fields = identityFields(specs);
  // The field the model named goes first; any other identity field may still
  // carry it, and a literal match is the same evidence whoever pointed at it.
  const order = [claimed || "", ...Object.keys(fields)].filter((k, i, all) =>
    k && k !== echoField && fields[k] && all.indexOf(k) === i);
  for (const k of order) {
    const v = alnum(fields[k]);
    if (v.includes(ours) && !(theirs && v.includes(theirs))) return { field: k, value: fields[k] };
  }
  return null;
}

// ⚠️ A PART-NUMBER FAMILY THAT NAMES ITS OWN TYPE IS A FACT, NOT A GUESS (Ethan,
// 2026-12-05, four denials whose note said the change was right and asked "why
// no recommended button"): Cisco Meraki MX80 typed as a Network Switch (MX is the
// security-appliance line; the switches are MS), three Brother TN433 cartridges
// typed as Ink (TN is Brother toner), and an Apple Watch SE whose MPN A2352 is the
// 44mm GPS 1st gen while its Model said 2nd Gen. All were withheld as
// name-disputed because the only thing contradicting the listing was the model's
// KNOWLEDGE — the shape that overruled SanDisk's microSD (see fieldBacksCorrection).
//
// So this is not the model's knowledge: it is a SHORT TABLE kept in code, matched
// literally. An identifier field (MPN / Model, never the one being corrected) must
// be exactly the family, and the correction must say what the family is. Anything
// not in the table stays a recommendation with no button. Add a row here when a
// family is certain; never add one that is only usually true.
// `collection`: the PayMore Collection value the family belongs in, when it is
// certain. Approving fixes the TITLE and the field that repeats the wrong words;
// it does not move the Collection (that is the Details Check's Re-List, which
// owns collections), so the finding says so when the Collection disagrees —
// the three Brother cartridges (WSP, 2026-12-05) said Collection = Ink.
const KNOWN_FAMILIES: { id: RegExp; says: string; collection?: string }[] = [
  { id: /^TN\d{3,4}[A-Z]{0,3}$/, says: "toner", collection: "Toner" }, // Brother TN-433M, TN-760 …
  { id: /^MERAKIMX\d{2,3}[A-Z]?$/, says: "securityappliance" }, // Meraki MX = appliance, MS = switch
  { id: /^A235[12]$/, says: "se1stgen" },                        // Apple Watch SE 1st gen, 40/44mm GPS
];
// ⚠️ THE FAMILY CAN LIVE IN THE TITLE ALONE (2026-12-05, after the first sweep): the
// three Brother TN433 cartridges, the Meraki MX80 and the Watch SE all carry the part
// number only in the title — their MPN/Model fields are empty or say N/A — so the
// spec-field loop never found the family and every one stayed "not one click", the
// exact rows Ethan denied for that reason. The family code is not what is in dispute
// (the dispute is "Ink" vs "Toner", "Switch" vs "Appliance"), so a code the TITLE
// itself prints, as a word or two adjacent words ("Meraki MX80"), backs it too. It is
// reported as the Title, so the finding says where it was read.
function knownFamilyBacks(wrong: string, right: string, specs: Record<string, string>,
                          echoField: string, title = ""): { field: string; value: string; collection?: string } | null {
  const flat = (x: string) => x.replace(/[^A-Za-z0-9]/g, "").toLowerCase();
  const r = flat(right), w = flat(wrong);
  const fields = identityFields(specs);
  for (const k of Object.keys(fields)) {
    if (k === echoField) continue;
    const id = flat(fields[k]).toUpperCase();
    for (const f of KNOWN_FAMILIES) {
      if (f.id.test(id) && r.includes(f.says) && !w.includes(f.says)) {
        const have = String(specs["Collection"] || "").trim();
        return { field: k, value: fields[k],
          ...(f.collection && have && flat(have) !== flat(f.collection) ? { collection: `The Collection still says "${have}"; it belongs in ${f.collection}. Approving does not move it — use Re-List in the Details Check.` } : {}) };
      }
    }
  }
  if (title) {
    const words = title.split(/[^A-Za-z0-9]+/).filter(Boolean);
    for (let i = 0; i < words.length; i++) {
      for (const span of [words[i], i + 1 < words.length ? words[i] + " " + words[i + 1] : ""]) {
        if (!span) continue;
        const id = flat(span).toUpperCase();
        for (const f of KNOWN_FAMILIES) {
          if (f.id.test(id) && r.includes(f.says) && !w.includes(f.says)) {
            const have = String(specs["Collection"] || "").trim();
            return { field: "Title", value: span,
              ...(f.collection && have && flat(have) !== flat(f.collection) ? { collection: `The Collection still says "${have}"; it belongs in ${f.collection}. Approving does not move it — use Re-List in the Details Check.` } : {}) };
          }
        }
      }
    }
  }
  return null;
}

// ⚠️ EVERY FAILED DESIGN FAILED THE SAME WAY: it flagged real products that are
// merely rare. "Xbox Elite Controller Series 2", "HoverAir X1 Travel Combo" and
// "Minolta 100-300 f/4.5-5.6" are all real, and a check that cannot tell rare
// from wrong produces 25 findings per 798 of which almost none are true. The
// abstention rules below are that lesson written as instructions.
const NAME_SYSTEM = `You are checking product titles for a used-electronics and
video-game reseller. Each title was written by store staff and may contain a
mangled product name.

Report a title ONLY when one of these is true:

  "garbled" — the product name as written is not a real product name. It is a
  typo, a misspelling, or a mangled rendering of a real product. Example: a
  camera titled "Sony OX 7 IV" where the real product is the Sony a7 IV.

  "wrong"   — the title states something factually untrue about the product it
  names. Example: a motherboard titled "AsRock B650M ... LGA1700 Intel" when the
  B650M is an AMD board.

Otherwise return "ok".

ABSTAIN unless you are confident. Returning "ok" is always the safe answer and
is never penalised. In particular:

- This inventory is USED and often obscure, rare, regional, discontinued, or
  low-volume. A product being unfamiliar or rarely sold is NOT an error. If you
  are not sure a product exists, return "ok".
- YOUR KNOWLEDGE HAS A CUTOFF AND THIS SHOP SELLS THINGS RELEASED AFTER IT.
  THE TEST IS WHETHER A WORD IS MISSPELLED, NOT WHETHER YOU RECOGNISE IT.

    * An unfamiliar but WELL-FORMED variant in a line you know — "MacBook Neo",
      a Galaxy model you have not seen, a GeForce number you do not recognise —
      is almost certainly a product released after your cutoff. Return "ok", and
      NEVER correct it to the nearest variant you do know. "Neo" is a real word
      spelled correctly; it is not a mangling of "Air".

    * A word that is MISSPELLED — letters wrong, transposed, doubled or missing
      — is still an error however new the product is, and you should still
      report it: "Harmon Kardon" for Harman Kardon, "Assasins Creed" for
      Assassin's Creed, "Steeleseries" for SteelSeries, "Vivant" for Vivint,
      "Amaxon" for Amazon, "DGI" for DJI.

  And a stated specification that contradicts a part number in the same title is
  always reportable — "PC3-14900" is 1866MHz whatever the title says. That is
  arithmetic, not recognition. BUT a memory part number names ONE module: a
  title selling two of them as "8GB (2x4GB)" with the single-module part number
  (HX424C15FB/4) is two 4GB sticks and is correct. Never shrink a kit size to
  one module's size.
- Do NOT correct a CPU, GPU, RAM amount or storage size to what you believe a
  model shipped with. One model ships in several configurations and used units
  get parts swapped; the shop reads the spec off the machine.
- Do NOT report a title for being short, vague, incomplete, badly punctuated,
  oddly capitalised, or for missing details. Other checks handle all of that.
- Do NOT report condition or handling words: Broken, For Parts, Read, No Power,
  Cracked, Scratched, New, Refurbished, Factory Unlocked, WiFi Only, GSM.
- Do NOT report manufacturer part numbers, SKUs, or model codes that look like
  gibberish (MK8F3LL/A, SM-A156U, GA10052-US). Those are real and correct.
  Apple part numbers do NOT all start with M: M is new retail, F is Apple
  refurbished, N is a warranty replacement unit and P is engraved. NNPX3LL/A
  and FNPX3LL/A are as real as MNPX3LL/A — never report the first letter.
- Do NOT report carrier names, storage sizes, colours, or screen sizes.
- A brand written in the wrong case ("google Pixel", "AsRock") is NOT an error.

When you do report one, you must quote the wrong text EXACTLY as it appears in
the title, character for character, in "wrong_text" — and give the correction in
"correct_text" as it should replace that exact text. Quote the smallest span
that contains the error. If you cannot quote the error verbatim from the title,
return "ok" instead.

Each listing comes with "fields": what the listing's own spec table says (MPN,
Model, Color, Maximum Aperture and so on). Staff fill these by hand and often
copy the same mistake into the title, so a field repeating the title is not
proof the title is right. But when one field CONTRADICTS another and backs your
correction — a Model of "Tank MK3 Ultra" next to an MPN of "TANKM3ULT-SE-BK" —
say so: put that field's name in "evidence_field" and copy the exact part of its
value that shows it in "evidence_text". Only when the words are literally there;
your knowledge of what a part number means is not evidence.

And whenever you report, put in "check" the one thing on the item itself that
would settle it, in a few words a person holding it can act on: "the model
number engraved on the back of the watch", "the aperture printed on the lens
barrel (1:4-5.6 or 1:1.4)", "the label on the bottom of the box".

Keep "why" to one short sentence a shop manager can act on.

When the wrong text is itself a REAL thing — another product's model number, a
different marking printed on the item — say what it really is in "mixup", in one
short sentence, so a reviewer who believes the title can see why it looks right:
"PCH-1001 is the PS Vita's model number", "1.5m/4.9ft is the closest focusing
distance printed on the barrel, not the aperture", "NUS-005 is the Nintendo 64
controller". Leave it out when the wrong text is simply a typo.`;

// A stable, human-readable stamp of the exact title we asked about. Compared
// against the live title to decide whether a listing still has an answer.
// ⚠️ Deliberately NOT a hash — the value is readable in the table, and when a
// verdict looks wrong you can see what it was given.
const askedStamp = (title: string) => `${ASK_RECIPE}|${(title || "").trim()}`;

async function checkNamesBatch(
  client: any,
  items: { id: string; title: string; brand: string; model: string; shelf: string;
           fields: Record<string, string> }[],
): Promise<{ verdicts: Record<string, NameVerdict>; input: number; output: number }> {
  const out: Record<string, NameVerdict> = {};
  if (!items.length) return { verdicts: out, input: 0, output: 0 };

  const res = await client.messages.parse({
    model: NAME_MODEL,
    max_tokens: 8000,
    system: NAME_SYSTEM,
    messages: [{
      role: "user",
      content: "Check these listings:\n\n" + JSON.stringify(
        items.map(i => ({
          id: i.id, title: i.title,
          spec_brand: i.brand || undefined,
          spec_model: i.model || undefined,
          shelf: i.shelf || undefined,
          fields: Object.keys(i.fields).length ? i.fields : undefined,
        })), null, 1),
    }],
    // effort sits beside format in output_config, not at the top level. See
    // NAME_EFFORT — leaving it unset meant "high", which is where the bill was.
    output_config: { effort: NAME_EFFORT, format: zodOutputFormat(NameReportSchema) },
  });

  const parsed = res?.parsed_output;
  // ⚠️ NULL MEANS THE ANSWER DID NOT VALIDATE. Treat it as "did not ask", never
  // as "everything is fine" — a silent all-clear is the one answer this check
  // must never invent, and the caller declines to stamp the clock on a throw.
  if (!parsed || !Array.isArray(parsed.results)) {
    throw new Error("the name check returned nothing that matched its schema");
  }
  for (const r of parsed.results) {
    if (r && typeof r.id === "string") {
      // Cleaned on the way in, so no sentence a store reads carries serialised
      // JSON (see cleanModelText).
      const v = { ...r } as NameVerdict;
      for (const k of ["why", "mixup", "check", "correct_text"] as const) if (v[k]) (v as any)[k] = cleanModelText(v[k]);
      out[r.id] = v;
    }
  }
  // Reported all the way out to the sweep response so the bill is a number
  // somebody can read after a run, not an estimate in a commit message.
  return {
    verdicts: out,
    input: Number(res?.usage?.input_tokens || 0),
    output: Number(res?.usage?.output_tokens || 0),
  };
}

// ===================== THE PHOTO TIEBREAK ==================================
// When the name check and one of the listing's own fields disagree and no other
// field settles it, the photos usually can: the aperture is printed on the lens
// barrel, the model number is engraved on the back of the watch, the box has a
// label. One look per disputed listing, asked ONE question — never a general
// review, which is picture-quality's job.
//
// ⚠️ THE PHOTO WINS OVER OUTSIDE KNOWLEDGE, IN BOTH DIRECTIONS. Ethan,
// 2026-09-30: when the listing's own photo shows the spec, the photo is right.
// The Rokinon's "T2.2" was settled in a second by the person holding it and
// would have been settled the same way by its photos. So "listing" drops our
// finding just as surely as "ours" turns it into a fix.
//
// ⚠️ ONLY A QUOTED SIGHTING COUNTS. An answer without `seen` (what was read or
// seen, and where) is treated as cannot_tell. The reviewer is shown that
// sentence, and a recommendation they cannot check against a photo is the kind
// that got dismissed on 2026-10-05.
const PHOTO_MODEL = "claude-sonnet-5";
// medium, as picture-quality settled on: "low" wandered run to run on small
// visual calls during its calibration (2026-09-25).
const PHOTO_EFFORT = "medium";
const PHOTO_PRICE: [number, number] = [2, 10];   // $ per million in / out
const PHOTO_PX = 800;
const PHOTO_PER_LISTING = 10;
// Per store per run. A dispute is ~1 in 400 titles, so this is rarely reached;
// it exists because the 150s edge wall cuts the response, not the work. Rows
// over it keep their old stamp and are re-asked, and looked at, next run.
const PHOTO_MAX = 8;
const PHOTO_CONCURRENCY = 4;

const PHOTO_SYSTEM = `You settle one disagreement about a used-electronics
listing by looking at the listing's own photos of the unit being sold.

You are told what the title says, which of the listing's fields agrees with it,
and what our product knowledge says instead. Decide what THIS unit is:

  "ours"        — the photos clearly show what our product knowledge says
  "listing"     — the photos clearly show what the title says
  "other"       — the photos clearly show that NEITHER is right. Put in
                  "should_say" the words that should replace the quoted title
                  text, written the way the title writes things.
  "cannot_tell" — the photos do not clearly show it. This is always the safe
                  answer and is never penalised.

Count only what the photos clearly show: printed or engraved text (a model
number on a caseback or a label, the aperture marked on a lens barrel, a box
label, a settings or About screen), or a physical feature that on its own tells
the variants apart. Do not use the listing's words, and do not use a stock or
manufacturer image — it is not this unit.

Three readings that look clear and are not:
  - A RAM kit's label ("32GB (2x16GB)") is printed on EVERY stick of the kit,
    so it says how big one stick is, never how many are being sold. Count the
    sticks in the photos.
  - Windows (Task Manager, File Explorer, Disk Management) shows drive sizes in
    binary units: 477 GB is a 512GB drive, 931 GB is a 1TB drive. Answer with
    the drive's advertised size, never the number on the screen.
  - A lone 6 or 9 stamped on a ring, a dial or anything round has no "up". Read
    it only with the text beside it upright; if you cannot, "cannot_tell".

In "seen", write exactly what you read or saw and where, in a few words a store
manager can check: "the caseback reads SM-R930", "the barrel reads 1:4-5.6".
In "photo", give that photo's number. If you cannot point at it, answer
"cannot_tell".`;

// Fetched here, with a retry, and sent as bytes — picture-quality's lesson: a
// URL handed to the API timed out on Anthropic's side on a slow CDN and lost the
// whole listing. A slow CDN is our problem to retry.
async function photoBlock(url: string) {
  let last = "";
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const r = await fetch(url);
      if (!r.ok) throw new Error(`HTTP ${r.status}`);
      const type = (r.headers.get("content-type") || "image/jpeg").split(";")[0];
      const bytes = new Uint8Array(await r.arrayBuffer());
      let bin = "";
      for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
      const media = ["image/jpeg", "image/png", "image/webp", "image/gif"].includes(type) ? type : "image/jpeg";
      return { type: "image", source: { type: "base64", media_type: media, data: btoa(bin) } };
    } catch (e) { last = String((e as Error).message || e); await new Promise(r => setTimeout(r, 400 * (attempt + 1))); }
  }
  throw new Error(`could not fetch a photo (${last}): ${url.slice(0, 80)}`);
}

async function photoUrlsFor(shop: string, token: string, ids: string[]): Promise<Record<string, string[]>> {
  const out: Record<string, string[]> = {};
  if (!ids.length) return out;
  const data = await shopifyGql(shop, token, `
    query($ids: [ID!]!) { nodes(ids: $ids) { ... on Product {
      id
      media(first: ${PHOTO_PER_LISTING}) { nodes { ... on MediaImage { image {
        url(transform: { maxWidth: ${PHOTO_PX}, maxHeight: ${PHOTO_PX} }) } } } }
    } } }`, { ids });
  // Keyed by the gid, exactly as extrasFor keys its answer.
  for (const n of (data?.nodes || [])) {
    if (!n?.id) continue;
    out[n.id] = (n.media?.nodes || []).map((m: any) => m?.image?.url).filter(Boolean);
  }
  return out;
}

async function photoTiebreak(client: any, ask: {
  title: string; wrong: string; right: string; field: string; value: string;
  why: string; check: string; urls: string[];
}): Promise<{ answer: PhotoAnswer; input: number; output: number }> {
  const blocks: any[] = [{ type: "text", text:
    `TITLE: ${ask.title}\n`
    + `THE TITLE SAYS: "${ask.wrong}"\n`
    + `THE LISTING'S ${ask.field.toUpperCase()} FIELD AGREES: "${ask.value}"\n`
    + `OUR PRODUCT KNOWLEDGE SAYS IT SHOULD BE: "${ask.right}"`
    + (ask.why ? ` — ${ask.why}` : "") + "\n"
    + (ask.check ? `WHAT WOULD SETTLE IT: ${ask.check}\n` : "")
    + `\nThe listing's photos, in order:` }];
  const photos = await Promise.all(ask.urls.map(u => photoBlock(u).catch(() => null)));
  let n = 0;
  photos.forEach((b, i) => {
    if (!b) return;
    n++;
    blocks.push({ type: "text", text: `Photo ${i + 1}` });
    blocks.push(b);
  });
  if (!n) return { answer: { answer: "cannot_tell" }, input: 0, output: 0 };
  const res = await client.messages.parse({
    model: PHOTO_MODEL, max_tokens: 8000, system: PHOTO_SYSTEM,
    messages: [{ role: "user", content: blocks }],
    output_config: { effort: PHOTO_EFFORT, format: zodOutputFormat(PhotoAnswerSchema) },
  } as any);
  const p = res?.parsed_output as PhotoAnswer | null;
  // Null is "did not answer", never "cannot tell" — the caller retries next run.
  if (!p) throw new Error("the photo tiebreak returned nothing that matched its schema");
  // ⚠️ A SIGHTING MUST POINT AT A PHOTO THAT EXISTS AND SAY WHAT WAS SEEN.
  const pointed = !!String(p.seen || "").trim()
    && Number.isInteger(p.photo) && p.photo! >= 1 && p.photo! <= ask.urls.length
    && !!photos[p.photo! - 1];
  return {
    answer: p.answer === "cannot_tell" || !pointed ? { answer: "cannot_tell" }
      : { ...p, url: ask.urls[p.photo! - 1] },
    input: Number(res?.usage?.input_tokens || 0),
    output: Number(res?.usage?.output_tokens || 0),
  };
}

// ===================== THE LABEL CHECK ======================================
// Ethan, 2026-11-05 ("lets go option b"): every NEWLY name-checked listing that
// carries a part number has its own photos read for the label, and a title code
// or capacity the label contradicts becomes a fix.
//
// Why: the 2026-11-05 denials were all one shape — a title code the name check
// could not judge from knowledge, and the label in the photos could:
//   BAL ADATA (MO04-2525B-E3): AD4U2666 38 G19-B on the stick; MPN said 28.
//   BAL Samsung T7 (MO04-2527B-E5): the label says 2TB and MU-PC2T0T.
//   OVL HP Pavilion (KS01-7857A): the base label reads 14M-BA013DX.
// The tiebreak only ever looked at rows the name check had already DISPUTED, so
// a title the name check passed as "ok" was never looked at, however wrong its
// code. This looks at those.
//
// ⚠️ IT ONLY EVER READS. The answer becomes an ordinary name verdict with the
// photo attached as "ours" (source "label"), and analyse runs it through every
// guard a model's verdict gets: the quoted span must be in the title, the
// replacement cannot be a placeholder, a field that repeats the title is
// corrected with it, and the reviewer is sent to the photo.
//
// ⚠️ ONLY NEW TITLES. It rides the name pass, which takes only titles it has not
// asked about (candidatesFor), so the bill is per new listing, not per sweep.
// ~$0.015 a listing on Sonnet (the tiebreak's measured rate, Oct 7 - Nov 4).
const LABEL_MAX = 16;          // per store per run — see the deferral note at the call
// ⚠️ THE DETAILS CHECK TAKES OVER (listing-details, 0218; Ethan, 2026-11-30): it
// asks each new listing's photos about the title AND every spec field, so once
// it is on (DETAILS_ON=1) the label check and the photo tiebreak here stop —
// one switch launches the one and retires the other two. The name check
// (text, no photos) keeps running.
const DETAILS_TAKES_OVER = () => Deno.env.get("DETAILS_ON") === "1";
// ⚠️ A DISPUTE'S "RECOMMENDED TITLE" IS THE TITLE AFTER EVERY OTHER FIX (Ethan,
// 2026-12-06, WSP MO02-1451A-R6R4, a Bose Companion 3 listed as "Boss Audio").
// It was built from the raw title inside the name block, which runs before the
// repeated-phrase rule, so the same card offered "Boss Audio Companion 3
// Multimedia Speaker System Silver" as the one-click and "Bose Companion 3
// Multimedia Speaker Multimedia Speaker System Silver" as the recommendation —
// two titles for one listing, the second still carrying the duplicate. Rebuilt
// at the end of analyse from the final title; read off the finding's own words.
function composeDisputeRecommendations(findings: any[], finalTitle: string) {
  const t = String(finalTitle || "").replace(/\s+/g, " ").trim();
  for (const f of findings) {
    if (f?.code !== "name-disputed" || typeof f.says !== "string") continue;
    const m = /We recommend "([^"]+)" in place of "([^"]+)"/.exec(f.says);
    if (!m) continue;
    const at = t.indexOf(m[2]);
    if (at < 0) continue;
    const rec = (t.slice(0, at) + m[1] + t.slice(at + m[2].length)).replace(/\s+/g, " ").trim();
    const line = rec.length <= EBAY_TITLE_MAX ? ` Recommended title: "${rec}".` : "";
    f.says = f.says.replace(/\s*Recommended title: "[^"]*"\./, () => line);
  }
}
const LABEL_CONCURRENCY = 8;

const LabelAnswerSchema = z.object({
  mismatches: z.array(z.object({
    title_text: z.string(),
    label_text: z.string(),
    photo: z.number().int(),
    seen: z.string(),
  })),
});
type LabelMismatch = { title_text: string; label_text: string; photo: number; seen: string };

const LABEL_SYSTEM = `You check a used-electronics listing's title against the
printed labels in the listing's own photos of the unit being sold.

Look for printed or engraved text on THE ITEM ITSELF or its own box: a model or
part number on a sticker, a caseback, a base label, a RAM stick, a drive label,
a box label, or a settings / About / BIOS screen. Then compare it with the
title. Report a mismatch ONLY when the title states a part number, model number
or capacity, and a photo clearly shows a DIFFERENT value for that same thing on
this unit.

Never report:
  - anything you cannot read clearly — a blurry or partly hidden digit is not a
    mismatch
  - serial numbers, dates, batch or lot codes, FCC / regulatory ids, barcode
    digits, or a retailer's own sticker
  - a value the title does not state at all (a missing detail is not a mismatch)
  - the same value written differently (spaces, dashes, case)
  - a label on an accessory, a charger, or a different item in the photo
  - anything, if the photos show several different units or a stock /
    manufacturer image rather than this unit
  - a stick count from a RAM label: a kit's label ("32GB (2x16GB)") is printed
    on every stick of the kit, so one stick for sale still carries it. Count
    the sticks in the photos instead.
  - the size Windows shows for a drive (Task Manager, File Explorer, Disk
    Management) as if it were the drive's size: Windows counts in binary units,
    so 477 GB is a 512GB drive and 931 GB a 1TB drive. Report the advertised
    size.
  - a lone 6 or 9 you cannot read with the text beside it upright

For each mismatch:
  title_text — the title's words for it, copied EXACTLY as they appear in the
               title, character for character
  label_text — what should replace them, written the way the title writes
               things (the label's value, not a sentence)
  photo      — the photo number it is printed in
  seen       — what you read and where, in a few words a store manager can
               check: "the stick's label reads AD4U266638G19-B"

Almost every listing has no mismatch. An empty list is the normal answer and is
never penalised.`;

// Does this listing name a part to check? A token with two or more digits and a
// letter (AD4U266638G19-B, MU-PC2T0T, 14M-BA013DX, CFI-2115), or a filled MPN.
// A bare size or speed (512GB, 2666MHz, 1080p) is not a part code on its own.
function hasPartCode(title: string, specs: Record<string, string> | undefined): boolean {
  const mpn = String(specs?.["MPN"] || "").trim();
  if (mpn && !PLACEHOLDER.test(mpn) && /\d/.test(mpn)) return true;
  for (const tok of title.split(/[\s,/()]+/)) {
    const t = tok.replace(/^[^A-Za-z0-9]+|[^A-Za-z0-9]+$/g, "");
    if (t.length < 5) continue;
    if ((t.match(/\d/g) || []).length < 2 || !/[A-Za-z]/.test(t)) continue;
    if (/^\d+(\.\d+)?(gb|tb|mb|mhz|ghz|hz|w|mah|mm|cm|in|k|p|fps|rpm|wh|v|ft|oz|lbs?)$/i.test(t)) continue;
    return true;
  }
  return false;
}

// The label answer, verified, as a name verdict analyse already knows how to
// judge — or null. The first mismatch that survives wins; one name finding per
// row is all analyse makes.
//   ⚠️ THE QUOTE IS RE-FOUND IN THE TITLE (case-insensitive) AND THE TITLE'S OWN
//   SPELLING IS USED, so analyse's exact indexOf finds the span it checks.
//   ⚠️ "THE SAME VALUE WRITTEN DIFFERENTLY" IS CHECKED HERE TOO, not trusted to
//   the prompt: MU-PC2T0T and MUPC2T0T is not a correction.
function labelVerdict(title: string, ms: LabelMismatch[], urls: string[],
                      fetched: boolean[]): NameVerdict | null {
  const squash = (s: string) => s.toLowerCase().replace(/[\s\-_.]/g, "");
  for (const m of ms || []) {
    const quote = String(m?.title_text || "").trim();
    const fix = String(m?.label_text || "").trim();
    const seen = String(m?.seen || "").trim().replace(/[.;,]$/, "");
    const n = Number(m?.photo);
    if (!quote || !fix || !seen) continue;
    if (!Number.isInteger(n) || n < 1 || n > urls.length || !fetched[n - 1]) continue;
    if (squash(quote) === squash(fix)) continue;
    if (/[\[\]<>{}]|\b(actual|correct|real|proper|insert|unknown|tbd|xxx+|serial)\b/i.test(fix)) continue;
    // The label's own prefix or a doubt is not a correction (see nameFixJunk).
    if (nameFixJunk(quote, fix)) continue;
    const at = title.toLowerCase().indexOf(quote.toLowerCase());
    if (at < 0) continue;
    const wrong = title.slice(at, at + quote.length);
    return {
      verdict: "wrong", wrong_text: wrong, correct_text: fix,
      why: `Photo ${n} shows ${seen}`, source: "label",
      photo: { answer: "ours", photo: n, seen, url: urls[n - 1] },
    };
  }
  return null;
}

// ===================== THE 80-CHARACTER TITLE (see FIT_SYSTEM) ==============
// A Shopify title over 80 reaches eBay cut at 80 (PayMore's tool sends the one
// title to both). Ethan, 2026-12-03: "both titles should be the same, it just
// needs to be good on both", with a one-click Approve. Rules could not write
// that title — measured on all 22 live long titles, word-dropping rules turned
// "GeForce GTX 950" into "GeForce 950", "Xbox Series X" into "Xbox X" and
// "Broken Sony PlayStation 5" into "Broken 5". Which word can go is judgement,
// so Sonnet writes it ("We can use Sonnet to pick").
//
// ⚠️ PAID ONCE PER TITLE, NEVER PER SWEEP. The answer is stored on the finding
// (`fit`) and reused for as long as the Shopify title is unchanged, so the
// twice-daily rules cron — which is what grades NEW listings — asks only about
// titles it has not seen. ~$0.002 a title.
//
// ⚠️ THE MODEL'S TITLE IS CHECKED, NOT TRUSTED. fitAccept() refuses it unless
// every token carrying a digit (serial, capacity, model number) and every
// condition word in the original is still there. Refused or unanswered → the
// finding is report-only and says to write it by hand; nothing is invented.
const FIT_MODEL = PHOTO_MODEL;
const FIT_PRICE = PHOTO_PRICE;
const FIT_MAX = 40;            // per store per run; the rest are asked next run
const FIT_CONCURRENCY = 6;
const FIT_CONDITION = /\b(no|not|broken|parts|repair|cracked|damaged|untested|read|as-?is|locked|unclaimed|power|missing|only|new|used|refurbished|sealed|open|working|output)\b/gi;
const FIT_SYSTEM = `You shorten one product title for a used-electronics store.
The same title is shown on the store's website and on eBay, and eBay cuts every
title at 80 characters, so the title must be 80 characters or fewer.

Write the best title of 80 characters or fewer for this exact item:
- Keep the brand, the product line and model ("Xbox Series X", "GeForce GTX 950",
  "PlayStation 5 Disc"), and keep every number, capacity, model number and
  serial number exactly as written.
- Keep every condition word exactly ("Broken", "No Power", "No HDMI Output",
  "Not For Resale", "CHARGER ONLY", "New"). A buyer must still see the condition.
- Keep what is included, but you may write it more compactly ("2x Joy-Con",
  "w/", dropping a repeated "Genuine", folding duplicate words).
- Remove repetition and filler first; drop the least useful words last.
- Use the room: remove only as much as it takes to get to 80 or fewer, so the
  result is usually 72–80 characters. Never cut words out of a product's own
  name (a set, game or collection title such as "Theme Selection: History of
  Vegeta" or "The Jungle Book") — shorten the other words around it instead.
- Never abbreviate a brand, platform or product-line name — buyers search for
  them in full: "Nintendo Switch" never "NS", "PlayStation" never "PS",
  "Microsoft" may be dropped before "Xbox" but "Xbox" stays.
- Keep the title's own capitalisation and style. Do not add anything that is
  not already in the title or the listing's fields.`;
// Stored beside each answer. Bump it when FIT_SYSTEM changes so every long
// title is asked again under the new instructions (once — then cached again).
// fit-3 (2026-12-03): fit-2 wrote "(Nintendo Switch)" as "(NS)".
// fit-4: answers over 80 are sent back with their length (see fitTitle).
// fit-5: platform names enforced by fitAccept (FIT_PLATFORM).
// fit-6: roman-numeral versions ("Charger II") enforced too.
const FIT_RECIPE = "fit-6";
const FitSchema = z.object({ title: z.string() });

// Why a draft is not acceptable, in words the model can act on; null when it is.
function fitProblem(original: string, fit: string): string | null {
  const t = String(fit || "").replace(/\s+/g, " ").trim();
  if (!t) return "The title is empty.";
  if (t.length > EBAY_TITLE_MAX) {
    return `That title is ${t.length} characters — ${t.length - EBAY_TITLE_MAX} over the ${EBAY_TITLE_MAX} limit. Shorten it by at least ${t.length - EBAY_TITLE_MAX} more characters.`;
  }
  const have = new Set(t.toLowerCase().split(/[\s,()\[\]+]+/));
  const tl = t.toLowerCase();
  for (const w of original.split(/[\s,()\[\]+]+/)) {
    const k = w.toLowerCase().replace(/^[^a-z0-9]+|[^a-z0-9"]+$/g, "");
    if (/\d/.test(k) && !have.has(k) && !tl.includes(k)) return `It lost "${w}" — keep every number, capacity, model and serial exactly as written.`;
    // A version written as a roman numeral is a number too: fit-5 turned the
    // Signia "Inductive Charger II" into a plain "Charger".
    if (/^(II|III|IV|VI|VII|VIII|IX|XI|XII)$/.test(w.replace(/[^A-Za-z]/g, "")) && !new RegExp(`\\b${w.replace(/[^A-Za-z]/g, "")}\\b`).test(t)) {
      return `It lost "${w}" — that is the model's version; keep it.`;
    }
  }
  for (const m of original.matchAll(FIT_CONDITION)) {
    if (!new RegExp(`\\b${m[0]}\\b`, "i").test(t)) return `It lost the condition word "${m[0]}" — keep it.`;
  }
  // Platform and product-line names buyers type in full. fit-3 was told so and
  // still wrote "(Nintendo Switch)" as "(Switch)", so it is enforced here.
  for (const m of original.matchAll(FIT_PLATFORM)) {
    if (!new RegExp(`\\b${m[0]}\\b`, "i").test(t)) return `It lost "${m[0]}" — brand and platform names stay in full; shorten other words instead.`;
  }
  return null;
}
function fitAccept(original: string, fit: string): string | null {
  return fitProblem(original, fit) ? null : String(fit).replace(/\s+/g, " ").trim();
}
const FIT_PLATFORM = /\b(nintendo|playstation|xbox|geforce|radeon|iphone|ipad|macbook|thinkpad|galaxy|pixel|surface|chromebook)\b/gi;

async function fitTitle(client: any, title: string, specs: Record<string, string> | undefined)
    : Promise<{ fit: string | null; raw: string | null; input: number; output: number }> {
  const fields = Object.entries(nameCheckFields(specs)).map(([k, v]) => `${k}: ${v}`).join("\n");
  // ⚠️ THE MODEL CANNOT COUNT CHARACTERS. First live run (fit-3, LEE): three of
  // four answers came back at 81, 82 and 84. So the count is ours: an answer
  // over 80 goes back with its exact length, up to two more times.
  const messages: any[] = [{ role: "user", content: `TITLE (${title.length} characters): ${title}\n`
    + (fields ? `THE LISTING'S FIELDS (context only):\n${fields}\n` : "") }];
  let input = 0, output = 0, raw: string | null = null;
  for (let attempt = 0; attempt < 3; attempt++) {
    const res = await client.messages.parse({
      model: FIT_MODEL, max_tokens: 2000, system: FIT_SYSTEM, messages,
      output_config: { effort: "low", format: zodOutputFormat(FitSchema) },
    } as any);
    input += Number(res?.usage?.input_tokens || 0);
    output += Number(res?.usage?.output_tokens || 0);
    const p = res?.parsed_output as { title: string } | null;
    raw = p?.title ?? null;
    if (!raw) break;
    const why = fitProblem(title, raw);
    if (!why) break;
    messages.push({ role: "assistant", content: JSON.stringify({ title: raw }) });
    messages.push({ role: "user", content: `${why} Write it again, following the same rules.` });
  }
  return { fit: raw ? fitAccept(title, raw) : null, raw, input, output };
}

async function labelCheck(client: any, title: string, specs: Record<string, string> | undefined,
                          urls: string[]): Promise<{ verdict: NameVerdict | null; input: number; output: number; photos: number }> {
  const fields = Object.entries(nameCheckFields(specs))
    .map(([k, v]) => `${k}: ${v}`).join("\n");
  const blocks: any[] = [{ type: "text", text:
    `TITLE: ${title}\n` + (fields ? `THE LISTING'S FIELDS (for context only — the photos decide):\n${fields}\n` : "")
    + `\nThe listing's photos, in order:` }];
  const photos = await Promise.all(urls.map(u => photoBlock(u).catch(() => null)));
  let n = 0;
  photos.forEach((b, i) => {
    if (!b) return;
    n++;
    blocks.push({ type: "text", text: `Photo ${i + 1}` });
    blocks.push(b);
  });
  if (!n) return { verdict: null, input: 0, output: 0, photos: 0 };
  const res = await client.messages.parse({
    model: PHOTO_MODEL, max_tokens: 8000, system: LABEL_SYSTEM,
    messages: [{ role: "user", content: blocks }],
    output_config: { effort: PHOTO_EFFORT, format: zodOutputFormat(LabelAnswerSchema) },
  } as any);
  const p = res?.parsed_output as { mismatches: LabelMismatch[] } | null;
  // Null is "did not answer", never "no mismatch" — the caller retries next run.
  if (!p) throw new Error("the label check returned nothing that matched its schema");
  return {
    verdict: labelVerdict(title, p.mismatches, urls, photos.map(b => !!b)),
    input: Number(res?.usage?.input_tokens || 0),
    output: Number(res?.usage?.output_tokens || 0),
    photos: n,
  };
}

type Row = {
  store_code: string; product_id: string; sku: string; title: string;
  product_handle: string | null; price: number | null; quantity: number;
  category_id?: string | null; category_name?: string | null;
  ebay_title?: string | null;
  // When the product was first listed (ebay_catalog.product_created_at). Only
  // read to route the restricted-word findings — see goesToBackfill.
  listed_at?: string | null;
  // A listing at zero stock found by oosSweep, not read from ebay_catalog.
  outOfStock?: boolean;
  // Whether the (low-precision, opt-in) brand/model name checks may report.
  wantNames?: boolean;
  // When our eBay snapshot for this SKU was taken. The drift finding quotes it,
  // because the sweeps that fill ebay_live are paused and a stale comparison
  // presented as current is worse than no comparison.
  ebay_seen_at?: string | null;
  // The last title WE applied to this listing, if any. Present so the drift
  // finding can tell "these two systems disagree" apart from "we corrected this
  // and eBay has not caught up yet" — opposite errands with the same symptom.
  ourMove?: { after_title: string; applied_at: string } | null;
  // Sonnet's 80-character title for a longer one (see FIT_SYSTEM), already
  // checked by fitAccept. Undefined: not asked. Null: asked, nothing usable.
  fit?: string | null;
};

// ⚠️ HOW LONG EBAY GETS TO CATCH UP BEFORE WE CALL IT A PROBLEM.
// Approving a title makes eBay stale by definition — that is a CONSEQUENCE of
// the fix, not a discovery, and reporting it the next morning made the tool
// manufacture its own backlog: three of the seven drift rows in the queue on
// 2026-09-01 were titles we had corrected ourselves. So the first few days are
// silent. After that the silence would be the lie — Marketplace Connect owns
// these listings now, and one that never syncs is a real problem wearing a
// title-drift costume, which is why the message changes rather than staying off.
const DRIFT_GRACE_DAYS = 5;

type Analysis = {
  findings: Finding[];
  suggested: string | null;
  basis: string;
  confidence: string;
  comps: { title: string; price: string | null; itemId: string | null }[];
};

// Cut on a word boundary so a listing never ends mid-word. eBay refuses over 80
// outright, and Shopify would happily store a 140-character title that then
// fails to publish — so the cap is applied here, not left to the channel.
function capTitle(raw: string): string {
  const t = raw.replace(/\s+/g, " ").trim();
  if (t.length <= EBAY_TITLE_MAX) return t;
  const cut = t.slice(0, EBAY_TITLE_MAX);
  const lastSpace = cut.lastIndexOf(" ");
  return (lastSpace > 40 ? cut.slice(0, lastSpace) : cut).trim();
}

// The house rule: every word capitalised. Applied only to words the fixer
// ITSELF adds — an author-typed title is left exactly as the person wrote it,
// and acronyms are already upper case in the sources we draw from.
const titleWord = (w: string) =>
  /^[A-Z0-9/-]+$/.test(w) ? w : w.charAt(0).toUpperCase() + w.slice(1).toLowerCase();

// ======================= RESTRICTED WORDS (PayMore / eBay) ==================
// Ethan, 2026-12-05: "PayMore/eBay has restricted words that can't be in our
// listings. They actually take those listings out of stock … until we can fix
// it." The list is PayMore's own Restricted Words screen; `why` is its wording,
// kept verbatim so the reviewer reads the same sentence they would there.
//
// ⚠️ THIS IS THE LIST AS SEEN ON 2026-12-05 — TEN WORDS ON TWO SCREENSHOTS, NOT
// NECESSARILY ALL OF THEM. Add a row here when PayMore adds one; nothing else
// needs to change. Every row is a WHOLE-WORD match.
//
// `to` is a replacement ("Cracked" → "Damaged": eBay reads Cracked as meaning
// jailbroken, and PayMore says to use Damaged); null means the word just goes.
// Removing a word never changes what the item IS, so for the three that are
// really a CONDITION problem (Bad Battery, Bad IMEI, Untested) the finding says
// so — the title can lose the words, but the unit still has to be listed the way
// PayMore's note says.
//
// ⚠️ XXX IS NOT HERE. It is a PARTIAL-word restriction that only applies to the
// HP Laptop collection and means "the MPN is incomplete — run the HP warranty
// checker". It is a field problem, and stripping "XXX" out of a title would hide
// the very thing it is warning about.
//
// ⚠️ "TESTED" IS THE SAME SHAPE AS "UNTESTED": "All devices sold by PayMore
// Stores are tested … If you cannot test, you should list as broken."
const RESTRICTED_WORDS: { re: RegExp; label: string; to: string | null; why: string; condition?: boolean }[] = [
  { re: /(?<![A-Za-z0-9])AT\s?&\s?T(?![A-Za-z0-9])/gi, label: "AT&T", to: null,
    why: "There is no such thing as a clean AT&T device, it is always Bad IMEI if it cannot be unlocked." },
  { re: /(?<![A-Za-z0-9])Bad\s+Battery(?![A-Za-z0-9])/gi, label: "Bad Battery", to: null, condition: true,
    why: "Bad Battery devices are broken. They are not allowed to be on your online store or on the megastore." },
  { re: /(?<![A-Za-z0-9])Bad\s+IMEI(?![A-Za-z0-9])/gi, label: "Bad IMEI", to: null, condition: true,
    why: "Should either be checkout (Phones), PayMore Marketplace only (Phones), or listed as Wifi/GPS Only (Tablets and Smart Watches)." },
  { re: /(?<![A-Za-z0-9])Cracked(?![A-Za-z0-9])/gi, label: "Cracked", to: "Damaged",
    why: "eBay has flagged this word as possibly meaning \"jailbroken\" and will put strikes on your account. Please use \"Damaged\" instead or \"Read\"." },
  { re: /(?<![A-Za-z0-9])GameStop(?![A-Za-z0-9])/gi, label: "GameStop", to: null,
    why: "Only sell on eBay and PM Marketplace." },
  { re: /(?<![A-Za-z0-9])Genuine(?![A-Za-z0-9])/gi, label: "Genuine", to: null,
    why: "All devices sold by PayMore Stores are genuine as part of our guarantee. Please remove this word." },
  { re: /(?<![A-Za-z0-9])Sealed(?![A-Za-z0-9])/gi, label: "Sealed", to: null,
    why: "If an item is \"Sealed\" it is New. We already add \"New\" to the front of the titles. This word is not necessary." },
  { re: /(?<![A-Za-z0-9])Tested(?![A-Za-z0-9])/gi, label: "Tested", to: null, condition: true,
    why: "All devices sold by PayMore Stores are tested as part of our guarantee. If you cannot test, you should list as broken." },
  { re: /(?<![A-Za-z0-9])Untested(?![A-Za-z0-9])/gi, label: "Untested", to: null, condition: true,
    why: "All devices sold by PayMore Stores are tested as part of our guarantee. If you cannot test, you should list as broken." },
];

// The title with every restricted word taken out (or swapped), and which ones
// were there. Tidies what the removal leaves behind: doubled spaces, and a
// dangling "-", "/", "," or "(" ")" with nothing inside.
function stripRestricted(t: string): { title: string; hits: typeof RESTRICTED_WORDS } {
  let out = t;
  const hits: typeof RESTRICTED_WORDS = [];
  for (const w of RESTRICTED_WORDS) {
    w.re.lastIndex = 0;
    if (!w.re.test(out)) continue;
    w.re.lastIndex = 0;
    hits.push(w);
    // Never write "Damaged Damaged": if the swap word is already there, just drop.
    const swap = w.to && !new RegExp(`(?<![A-Za-z0-9])${w.to}(?![A-Za-z0-9])`, "i").test(out) ? w.to : "";
    out = out.replace(w.re, swap);
  }
  // ⚠️ AN EMPTIED [ ] GOES TOO (Ethan, 2026-12-05, OVL + LEE Assassin's Creed II
  // "[GameStop]" -> "[]": "Change is correct but it should also get rid of the
  // []"). Game titles carry the retailer edition in square brackets, so removing
  // the word leaves the pair standing empty. Only an EMPTY pair is removed.
  out = out.replace(/\[\s*\]/g, " ").replace(/\(\s*\)/g, " ").replace(/\s+[-/,]\s+(?=[-/,]|$)/g, " ")
    .replace(/\s+[-/,]$/g, "").replace(/^[-/,]\s+/g, "").replace(/\s+/g, " ").trim();
  return { title: out, hits };
}

// ⚠️ WHERE A RESTRICTED-WORD FINDING GOES (Ethan, 2026-12-05: "add all of the
// restricted words listing fixes to my backfill, but going forward any new ones
// … get the titles fixed in this tool"). The rule shipped on 2026-12-05, so every
// listing made BEFORE that already carries whatever it carries: those are the
// DM's backfill (0226 — no flags, store-facing lists leave them out). A listing
// made after is a normal finding for the store, like any other title rule.
//
// It only ever SETS backfill, never clears it, and it leaves a row alone that is
// already an open store-facing finding about something else — that is a store's
// work in progress, and moving it would make it vanish from their list.
const RESTRICTED_BACKFILL_CODES = new Set(["restricted-word", "incomplete-model"]);
const RESTRICTED_BACKFILL_BEFORE = "2026-12-05T22:00:00Z";
// ⚠️ LISTING FACTS GO THE SAME WAY (Ethan, 2026-12-05: "backfill any titles from
// before today that will get re-flagged or newly flagged since this change is going
// to start going forward"). A condition-missing / condition-conflict finding on a
// listing made BEFORE the rule shipped is the DM's backfill, not the store's list;
// a listing made after is a normal finding for the store. The cutoff is the moment
// of deploy, set below.
const FACTS_BACKFILL_CODES = new Set(["condition-missing", "condition-conflict", "condition-metafield"]);
const FACTS_BACKFILL_BEFORE = "2026-12-05T23:32:37Z";

function goesToBackfill(prior: any, codes: string[], listedAt: string | null | undefined): boolean {
  if (prior?.backfill === true) return true;
  // An out-of-stock row (oosSweep) is routed once, when it is made, and then stays
  // where it was put. Ethan moved the XXX ones whose model is not in the photos to
  // their stores (2026-12-05), and the next sweep must not pull them back: their
  // only finding is the restricted code, which is exactly what moves a row here.
  if (prior?.out_of_stock === true) return false;
  // A row the DM sent back to the store stays with the store: the next sweep must
  // not pull it into the backfill again (it would, for a restricted or facts code).
  if (prior?.returned_at) return false;
  const isOld = !!listedAt && (codes.some(c => RESTRICTED_BACKFILL_CODES.has(c)) && listedAt < RESTRICTED_BACKFILL_BEFORE
    || codes.some(c => FACTS_BACKFILL_CODES.has(c)) && listedAt < FACTS_BACKFILL_BEFORE);
  if (!isOld) return false;
  const storeWork = prior?.status === "open" && prior?.backfill !== true
    && (prior?.findings || []).some((f: any) => !RESTRICTED_BACKFILL_CODES.has(String(f?.code || ""))
                                              && !FACTS_BACKFILL_CODES.has(String(f?.code || "")));
  return !storeWork;
}

// modelReal: true it exists, false the market has never heard of it, null not
// asked. Null and false must never be conflated — silence is not evidence.
function analyse(row: Row, extra: Extra | undefined, comps: any[] | null,
                 modelReal: boolean | null, modelExample?: string | null,
                 brandReal?: boolean | null, convention?: Convention,
                 nameVerdict?: NameVerdict | null): Analysis {
  const findings: Finding[] = [];
  const original = (row.title || "").trim();
  let title = original;
  let fixable = false;

  // ⚠️ NEVER TRUNCATE TO MAKE ROOM FOR AN ADDITION.
  // capTitle cuts on a word boundary, which is right when a title arrives too
  // long — and catastrophic as a way of fitting an addition in. Appending
  // " Bundle" to a 79-character Asus title produced
  // "…32GB RAM 1TB SSD GeForce RTX", silently dropping the 4050 to buy room for
  // a word we chose to add. The suggestion was different from the original, so
  // it shipped as a proposal to make the listing worse.
  //
  // An addition that does not fit is simply not made: the finding still reports
  // (it is true — the title really does not say it is a bundle) but as
  // report-only, so the reviewer decides what to shorten. Never a silent trade.
  const tryAppend = (word: string): boolean => {
    if (title.length + 1 + word.length > EBAY_TITLE_MAX) return false;
    title = `${title} ${word}`; fixable = true; return true;
  };
  // The length rule is the closure's; WHERE the word goes is placeAfter, which
  // lives at module scope so the estate's own titles can be asserted against it.
  // Colour goes before the part number; see placeBeforePartCode for the census
  // that decided it. Falls back to appending when the title has no part number,
  // which is the other 29% of the estate.
  const tryPlaceColour = (word: string): boolean => {
    if (title.length + 1 + word.length > EBAY_TITLE_MAX) return false;
    const placed = placeBeforePartCode(title, word);
    if (placed === null) return tryAppend(word);
    title = placed; fixable = true; return true;
  };

  const tryPlace = (word: string, after: string): boolean => {
    if (title.length + 1 + word.length > EBAY_TITLE_MAX) return false;
    const placed = placeAfter(title, word, after);
    if (placed === null) return tryAppend(word);
    title = placed; fixable = true; return true;
  };


  // --- 3: the listing is wrong ---------------------------------------------

  if (NOT_A_LISTING.some(re => re.test(original))) {
    findings.push({
      code: "not-a-listing",
      says: "This does not look like a product for sale — it reads as internal equipment or a placeholder, and it is live on the online store. Unpublish it in Shopify rather than renaming it.",
      severity: 3, fixable: false,
    });
    // Nothing else is worth saying about a title that should not exist, and a
    // suggestion here would invite somebody to Approve their way past the real
    // problem.
    return { findings, suggested: null, basis: "rules", confidence: "high", comps: [] };
  }

  // eBay's live title disagrees with Shopify's. Entities and whitespace are
  // normalised away first: 25 of the 29 differences measured across the estate
  // were only `&` vs `&amp;` from our own sweep, and reporting those would bury
  // the three real ones.
  // ⚠️ A LOW-OVERLAP PAIR IS NOT A TITLE PROBLEM — IT IS TWO DIFFERENT ITEMS.
  // Ethan, seeing the first queue: "the 1st and 3rd one are different entirely.
  // one is 8Gb when you show 16Gb and the games aren't the same at all."
  // He is right, and "one of these titles is wrong, pick one" was the wrong
  // question: nobody should retitle either. Measured on all six drift pairs the
  // split is clean —
  //     18%  Nuvo AM/FM Tuner        vs Six-Zone Audio Distribution System
  //     44%  SK Hynix 8GB            vs 16GB, different part number
  //     50%  Super C (NES 1990)      vs Tecmo Super Bowl (NES 1991)
  //   -------------------------------- 65% cut ------------------------------
  //     69%  same part number, "PC4-2666V-SE1-11" vs "SODIMM"
  //     85%  "Factory Unlocked"      vs "T-Mobile"
  //     86%  "GeForce RTX 3050"      vs "GTX 1060"
  // Above the cut it is one item whose listings disagree about a detail, which is
  // worth a manager's attention. Below it the eBay item mapped to this SKU is a
  // DIFFERENT PRODUCT — a mapping problem for the dupe/order tooling, not a title
  // to rewrite — so it is counted and reported by the sweep, never queued here.
  const driftOverlap = (a: string, b: string): number => {
    const wa = norm(a).split(" ").filter(w => w.length > 1);
    const wb = new Set(norm(b).split(" ").filter(w => w.length > 1));
    if (!wa.length || !wb.size) return 0;
    const shared = wa.filter(w => wb.has(w)).length;
    return Math.round(100 * shared / Math.max(wa.length, wb.size));
  };
  // ⚠️ AN 81-CHARACTER SHOPIFY TITLE IS NOT DRIFT — IT IS EBAY'S 80-CHARACTER CAP.
  // Shopify stores any length; Marketplace Connect sends the title on and eBay
  // keeps the first 80, so eBay's copy is simply OUR title with the tail cut
  // off. Read as drift it said "one of the two is wrong, check which is the real
  // item" — a question with no answer, because both are the same item. Ethan,
  // 2026-12-03, on OVL's "…8GB RAM GeForce GTX 950" vs eBay's "…GeForce GTX":
  // "Wouldn't this have just been due to eBay's 80 character limit?" It was, and
  // so were 3 more of the 5 over-80 drift rows that day (the 5th had different
  // wording, so it stays drift).
  //
  // ONE TITLE, GOOD ON BOTH CHANNELS. Ethan, same day: "both titles should be
  // the same, it just needs to be good on both. The motherboard combo one doesn't
  // help when it's missing the GPU on eBay." So the fix is a single title of 80
  // or fewer that keeps everything that matters, approved like any other: it
  // goes on Shopify and PayMore's tool carries it to eBay overnight.
  //
  // It fires on LENGTH, not on our eBay snapshot: eBay cuts every title over 80,
  // and the snapshot (ebay_live) is paused and patchy — 22 live titles were over
  // 80 that day and only 4 had a snapshot to compare. Where we have eBay's copy
  // it is quoted; otherwise the cut is worked out, because it is mechanical.
  //
  // The words eBay drops are quoted, because sometimes they are the whole point:
  // OVL's Mercury board lost "NO POWER" on eBay, a condition disclosure no buyer
  // saw — severity 3 when the lost words describe condition, 2 otherwise.
  //
  // The ready title is Sonnet's (row.fit, see FIT_SYSTEM), checked by
  // fitAccept. Rules tried first and were worse than the long title — see the
  // block above fitTitle for what they did to GTX, Series X and PlayStation.
  // It becomes the row's suggestion, so the store's Approve is one click: it
  // goes on Shopify and PayMore's tool carries the same title to eBay.
  const cutOff = original.length > EBAY_TITLE_MAX;
  const ebayIsCut = cutOff && !!row.ebay_title
    && norm(row.ebay_title).length < norm(original).length
    && norm(original).startsWith(norm(row.ebay_title));
  if (cutOff) {
    const flat = original.replace(/\s+/g, " ");
    const shown = ebayIsCut ? row.ebay_title!.replace(/\s+/g, " ").trim() : flat.slice(0, EBAY_TITLE_MAX).trim();
    const lost = flat.slice(shown.length).replace(/^[\s,\-–—]+/, "").trim();
    const ready = row.fit ? fitAccept(original, row.fit) : null;
    if (ready) { title = ready; fixable = true; }
    findings.push({
      code: "ebay-cut-off",
      says: `This title is ${original.length} characters and eBay only shows ${EBAY_TITLE_MAX}, so on eBay it ends "…${shown.split(" ").slice(-3).join(" ")}" and buyers never see "${lost}".`
        + (ready
          ? ` Ready title for both Shopify and eBay: "${ready}". Approve puts it on Shopify and eBay picks it up overnight.`
          : ` Write one title of ${EBAY_TITLE_MAX} characters or fewer that keeps the model, specs and condition, so Shopify and eBay show the same thing.`),
      severity: new RegExp(FIT_CONDITION.source, "i").test(lost) ? 3 : 2, fixable: !!ready,
      // Carried so the next sweep reuses it instead of paying again; only
      // trusted while the Shopify title is the one it was written for.
      ...(row.fit !== undefined ? { fit: row.fit ?? null, fitRecipe: FIT_RECIPE } : {}),
    } as Finding);
  }
  const sameItem = row.ebay_title
    ? driftOverlap(original, row.ebay_title) >= 65 : false;
  if (!ebayIsCut && row.ebay_title && norm(row.ebay_title) !== norm(original) && sameItem) {
    // ⚠️ THIS IS THE ONE FINDING THAT DOES NOT READ LIVE DATA, and it has to say
    // so. `ebay_live` is filled by the five `ebay-live-sweep-*` crons, which are
    // PAUSED (see [[ebay-exposure-false-positives]]) — 73 hours stale when this
    // was written, and getting staler. Every other finding here reads
    // ebay_catalog, which a Shopify sweep refreshes six times a day.
    //
    // So the age goes in the sentence. Without it the row reads as "eBay is
    // showing this right now", which is a claim we cannot make: the listing may
    // have been fixed since, and NEW drift is invisible until the sweeps resume.
    // Saying "as of N days ago" costs nothing and is the difference between a
    // finding somebody can act on and one that quietly misleads.
    const age = row.ebay_seen_at ? _daysAgo(row.ebay_seen_at) : null;
    const when = age === null ? "when we last looked"
      : age < 1 ? "as of today"
      : `as of our last eBay snapshot, ${age} day${age === 1 ? "" : "s"} ago`;
    // The listing's own record decides it wherever it can, and the sentence
    // changes completely with the answer — because so does WHO FIXES IT and
    // WHERE. "Correct the eBay listing" and "correct Shopify" are opposite
    // errands, and the old copy sent somebody to work it out for themselves.
    // Did WE put this title here, and is eBay still showing what it replaced?
    // Then this is not two systems disagreeing about the truth — we know the
    // truth, we wrote it — it is one system that has not been told yet.
    const mine = row.ourMove && norm(row.ourMove.after_title) === norm(original)
      ? row.ourMove : null;
    const mineAge = mine ? _daysAgo(mine.applied_at) : null;
    if (mine && mineAge !== null && mineAge < DRIFT_GRACE_DAYS) {
      // Silent, and deliberately not even a low-severity note: there is nothing
      // for a reviewer to decide while the sync still has time to happen.
    } else if (mine) {
      findings.push({
        code: "ebay-not-synced",
        says: `We corrected this title on ${new Date(mine.applied_at).toLocaleDateString("en-US",
                { month: "short", day: "numeric" })} and eBay is still showing the old one ${when} `
          + `— "${row.ebay_title}". ${mineAge} days is past any normal sync, so this is not a title `
          + `to rewrite: the Shopify title here is already right. The eBay listing is the copy that `
          + `needs correcting, and it is owned by Marketplace Connect.`,
        severity: 3, fixable: false,
      });
    } else {
    const verdict = adjudicate(original, row.ebay_title, extra?.specs);
    const stale = age !== null && age >= 2
      ? ` ⚠️ Our eBay snapshot is ${age} days old, so confirm on eBay itself rather than trusting this line.`
      : "";
    findings.push({
      code: "title-drift",
      says: verdict?.side === "ours"
        ? `eBay is showing "${row.ebay_title}" ${when}, but this listing's own ${verdict.field} field says "${verdict.value}" — which is what the Shopify title says. OUR TITLE IS RIGHT AND THE EBAY ONE IS STALE, so do not change anything here: the eBay listing is the copy that needs correcting.`
        : verdict?.side === "theirs"
          ? `eBay is showing "${row.ebay_title}" ${when}, and this listing's own ${verdict.field} field says "${verdict.value}" — which agrees with eBay, not with the Shopify title. THE SHOPIFY TITLE LOOKS LIKE THE WRONG ONE. Check the unit, then correct the title here.`
          : `eBay showed "${row.ebay_title}" ${when}, while Shopify says "${original}". One of the two is wrong in front of a buyer, and this listing's spec table does not settle which. Check which is the real item before changing anything — a wrong title here is a misdescribed sale, not a missed one.`,
      severity: 3, fixable: false,
    });
    if (stale) findings[findings.length - 1].says += stale;
    }
  }

  // THE TITLE CONTRADICTS THE LISTING'S OWN SPEC TABLE. Severity 3: this is not
  // a missing keyword, it is the listing disagreeing with itself, and one of the
  // two numbers is being shown to a buyer as fact.
  //
  // Real, from OVL: "ANTEC 520W HIGH CURRENT GAMER POWER SUPPLY" whose spec table
  // says Brand PowerSpec and MPN "PS 650BSM" — wrong maker AND wrong wattage.
  // "Lot of 21 HMT42GR7BFR4A-PB" whose Brand field reads "15x SK Hynix".
  //
  // Matched on NUMBER + UNIT so it cannot fire on wording: the same unit carrying
  // a different number in the two places is a factual disagreement, whereas a
  // spec the title simply omits is laziness and handled below.
  {
    const sp = extra?.specs || {};
    const unitsIn = (text: string) => {
      const out = new Map<string, Set<string>>();
      for (const m of String(text).matchAll(/\b(\d+(?:\.\d+)?)\s?(w|watt|watts|gb|tb|mb|mhz|ghz|mp|in|inch|"|hz)\b/gi)) {
        const unit = m[2].toLowerCase().replace(/^watts?$/, "w").replace(/^inch$/, "in").replace(/^"$/, "in");
        if (!out.has(unit)) out.set(unit, new Set());
        out.get(unit)!.add(m[1]);
      }
      return out;
    };
    const tUnits = unitsIn(original);
    // ⚠️ A NUMBER THE TITLE CALLS RAM IS NOT A DRIVE. BAL's Azpen X1160
    // (MO04-2532C-R3R2, denied 2026-11-05): "New Azpen X1160 4GB RAM" was flagged
    // as contradicting Storage 1 = 128GB. The title never stated a drive at all.
    // Storage-type fields are compared against the title with its RAM sizes
    // taken out.
    const tDriveUnits = unitsIn(original.replace(
      /\b\d+(?:\.\d+)?\s?gb\s*(?:\(\s*\d+\s*x\s*\d+\s?gb\s*\)\s*)?(?:ddr\d\w*\s+)?(?:ram|memory)\b/gi, " "));
    // ⚠️ A PC WITH TWO DRIVES IS TITLED BY THE TOTAL. OVL's Cooler Master
    // (KS01-7824A-E10), denied 2026-09-22, "there are multiple storage
    // devices": Storage 1 = 1TB SSD, Storage 2 = 2TB HDD, title "3TB Storage".
    // Only Storage 1 was ever compared, so every two-drive build was flagged
    // severity 3 as contradicting itself — and, being a spec-conflict, it also
    // blocked every append below. The drives are summed (1TB = 1000GB, as they
    // are sold) and the title may state any one drive or the total.
    const drives = Object.keys(sp).filter(k => /^storage\s*\d+$/i.test(k))
      .map(k => String(sp[k] || "").trim())
      .filter(v => v && !PLACEHOLDER.test(v));
    const driveTotal = new Map<string, Set<string>>();
    if (drives.length > 1) {
      let gb = 0, readable = true;
      for (const v of drives) {
        const m = v.match(/(\d+(?:\.\d+)?)\s?(gb|tb)\b/i);
        if (!m) { readable = false; break; }
        gb += Number(m[1]) * (m[2].toLowerCase() === "tb" ? 1000 : 1);
      }
      if (readable) {
        const fmt = (n: number) => String(Math.round(n * 100) / 100);
        driveTotal.set("gb", new Set([fmt(gb)]));
        driveTotal.set("tb", new Set([fmt(gb / 1000), fmt(Math.round(gb / 100) / 10)]));
      }
    }
    for (const k of TITLE_SPECS) {
      const v = String(sp[k] || "").trim();
      if (!v || PLACEHOLDER.test(v)) continue;
      const isDrive = drives.length > 1 && /^storage\s*\d+$/i.test(k);
      for (const [unit, vals] of unitsIn(v)) {
        const mine = (/storage|capacity/i.test(k) ? tDriveUnits : tUnits).get(unit);
        if (!mine || !mine.size) continue;
        // Only when they share NO value for that unit at all. A title listing
        // both 8GB RAM and 512GB storage must not fight a spec naming one.
        const agrees = [...vals].some(x => mine.has(x));
        if (agrees) continue;
        // One drive of several: the title may be stating the total, or a
        // different drive, in either unit.
        if (isDrive) {
          const other = drives.some(d => [...(unitsIn(d).get(unit) || [])].some(x => mine.has(x)));
          const total = ["gb", "tb"].some(u =>
            [...(driveTotal.get(u) || [])].some(x => tUnits.get(u)?.has(x)));
          if (other || total) continue;
        }
        // ⚠️ BOTH ANSWERS, READY (Ethan, 2026-12-02: "two one-click buttons").
        // We cannot tell which side is wrong, so there is still no suggested
        // title — but when it is one number against one number, the card offers
        // The Title Is Right (the field takes the title's number) and The Spec
        // Table Is Right (the title takes the field's), each a single write.
        let pick: Record<string, string> | undefined;
        if (!isDrive && mine.size === 1 && vals.size === 1) {
          const tNum = [...mine][0], sNum = [...vals][0];
          const uAlt = unit === "in" ? 'in|inch|"' : unit === "w" ? "w|watt|watts" : unit;
          const numRe = (n: string) => new RegExp(`(?<![\\d.])${n.replace(/\./g, "\\.")}(\\s?)(${uAlt})(?![a-z0-9])`, "i");
          const titleIfSpec = original.replace(numRe(tNum), (_m, gap, u) => sNum + gap + u);
          const specIfTitle = v.replace(numRe(sNum), (_m, gap, u) => tNum + gap + u);
          if (titleIfSpec !== original && specIfTitle !== v && titleIfSpec.length <= EBAY_TITLE_MAX)
            pick = { field: k, specSays: v, specIfTitle, titleSays: tNum + unit.toUpperCase(), titleIfSpec };
        }
        findings.push({
          ...(pick ? { pick } : {}),
          code: "spec-conflict",
          says: `The title says ${[...mine].join("/")}${unit === "in" ? '"' : unit.toUpperCase()} but this listing's own ${isDrive
              ? `drives say ${drives.join(" + ")}${driveTotal.size ? ` (${[...driveTotal.get("tb")!][0]}TB together)` : ""}`
              : `${k} field says ${v}`}. One of the two is wrong, and a buyer is being shown a number the listing does not agree with. Check the unit and correct whichever is wrong.`,
          severity: 3, fixable: false,
        });
        break;
      }
      if (findings.some(f => f.code === "spec-conflict")) break;
    }
  }

  // A TITLE THAT STOPS MID-PHRASE. "Minecraft: Story Mode Complete Adventure
  // (Nintendo Wii U," and "Batman: The Enemy Within (Playstation 4," are both
  // live — an unclosed bracket is a title somebody's tooling truncated, and it
  // reads as broken to a shopper.
  {
    const opens = (original.match(/[([]/g) || []).length;
    const closes = (original.match(/[)\]]/g) || []).length;
    const dangling = /[,\-–/(]\s*$/.test(original.trim());
    // ⚠️ A TITLE CAN BE CUT OFF WITH ITS BRACKETS BALANCED. "Nintendo Switch
    // OLED The Legend of Zelda Tears of the" ends on a joining word — there is
    // no punctuation to notice, and it was reaching the queue as a title worth
    // ADDING WORDS TO rather than one that had lost them.
    // WARN: REQUIRE A SPACE, AND NEVER SINGLE LETTERS. The first version used a
    // word boundary and matched the "A" in every Apple part number - a slash is
    // a word boundary, so "MFXH4LL/A", "MYL92LL/A" and even "N/A" read as titles
    // cut off mid-phrase. 48 of the 49 it caught were false; the one real one was
    // "...Zelda Tears of the". Dropped "a", "an" and "plus" as well: "Atari 2600
    // Console System CX-2600 A" is a model number and "Wii Fit Plus" is a name.
    const hanging = /\s(of|the|and|for|with|in|on|to|by|from)\s*$/i
      .test(original.trim());
    if (opens !== closes || dangling || hanging) {
      // ⚠️ A READY REPAIR WHEN THERE IS ONE (Ethan, 2026-12-02). Every live case
      // stops inside PayMore's "(Platform, Year)" bracket — "Batman: The Enemy
      // Within (Playstation 4," — and the handle was cut at the same place, so
      // it cannot supply the rest. The repair drops the dangling comma or dash,
      // puts the Release Year back from the spec table when the bracket stopped
      // at its comma, and closes the bracket. A title cut on a joining word ("…
      // Tears of the") has lost words nobody can guess: no suggestion.
      if (!hanging) {
        let fix = original.trim();
        const yr = String(extra?.specs?.["Release Year"] || "").trim();
        const atComma = /,\s*$/.test(fix);
        fix = fix.replace(/[,\-–/(]\s*$/, "").trim();
        const open: string[] = [];
        for (const ch of fix) { if (ch === "(" || ch === "[") open.push(ch); else if ((ch === ")" || ch === "]") && open.length) open.pop(); }
        if (open.length && atComma && /^(19|20)\d\d$/.test(yr) && open[open.length - 1] === "(" && !fix.includes(yr)) fix += `, ${yr}`;
        fix += open.reverse().map(ch => ch === "(" ? ")" : "]").join("");
        if (fix !== original && fix.length <= EBAY_TITLE_MAX) { title = fix; fixable = true; }
      }
      findings.push({
        code: "truncated-title",
        says: opens !== closes
          ? "The title has an unclosed bracket, so it was cut off before it finished. A shopper sees a title that stops mid-phrase."
          : hanging
            ? "The title ends on a joining word, so it was cut off mid-phrase — the rest of the name is missing."
            : "The title ends on a comma or dash, so something was meant to follow it and did not.",
        severity: 2, fixable: false,
      });
    }
  }

  // ⚠️ ONE FLAG, COMPUTED HERE, GUARDING EVERY APPEND BELOW.
  // A title that is broken or that contradicts its own spec table must be
  // repaired by a person before anything is added to it: appending to it produces
  // a suggestion strictly worse than the title it replaces, and this file's whole
  // premise is that a suggestion can be trusted.
  // ================== THE NAME THE LISTING GOT WRONG ========================
  // The only model-backed finding in the file. See NAME_SYSTEM for why code
  // cannot reach it and what the model is told to abstain on.
  //
  // ⚠️⚠️ THE QUOTE IS VERIFIED, NEVER TRUSTED. The model must hand back the
  // wrong text exactly as it appears in the title; we find that span ourselves
  // and swap it. If the span is not in the title character for character the
  // finding is DROPPED ENTIRELY — not downgraded, not reported without a fix.
  // That is what keeps the house rule intact: every suggestion is the current
  // title plus NAMED edits, and a model cannot write a title here even if it
  // tries. It is also the only defence against a confident wrong answer.
  //
  // ⚠️ A REPLACEMENT, NEVER AN APPEND. capTitle is not involved and tryAppend is
  // not used: a name fix substitutes one span for another, so it cannot push a
  // title past 80 characters unless the correction is longer than the error —
  // and in that one case it goes report-only rather than truncating, for the
  // same reason "…GeForce RTX" was never acceptable.
  if (nameVerdict && nameVerdict.verdict !== "ok") {
    const wrong = String(nameVerdict.wrong_text || "");
    // A raw Windows figure becomes the advertised size here, once, so every
    // branch below — disputed, fix, the "already correct" drop — sees the real
    // one. See advertisedSize: 477GB is a 512GB drive.
    const rawRight = String(nameVerdict.correct_text || "").trim();
    const right = dropRegionSuffix(wrong, advertisedSize(rawRight));
    const at = wrong ? title.indexOf(wrong) : -1;
    // ⚠️ A CORRECTION CAN BE A PLACEHOLDER, AND THE QUOTE CHECK CANNOT SEE IT.
    // WSP's truncated `"v (Neo Geo MVS,"` came back with the replacement
    // "[actual game title]" — the quoted wrong text really was in the title, so
    // every existing guard passed, and approving it would have written the
    // literal words "[actual game title]" onto a live storefront. The quote
    // check proves the model read the title; it proves nothing about whether the
    // model KNOWS the answer. This is the other half.
    const placeholder = /[\[\]<>{}]|\b(actual|correct|real|proper|insert|unknown|tbd|xxx+)\b/i
      .test(right) || nameFixJunk(wrong, rawRight);
    // No finding is pushed, so the sweep's own check — a non-ok verdict that
    // produced no name finding — counts it as `unverified`, exactly like a quote
    // that could not be located. Same failure, same counter, one rate to watch.
    // ⚠️ THE LISTING GETS THE LAST WORD ON ITS OWN IDENTITY.
    //
    // This check judges "against outside product knowledge, not against your own
    // listing" — by design, because that is the only way to catch a name that is
    // wrong everywhere. But it was never shown the listing's own fields, so it
    // confidently proposed overwriting them. All three of the first denials
    // people wrote notes about were this:
    //
    //   MPN = T43WD-40      → "not a real product name, it means T34w-40"
    //   Platform = Xbox One → "there is no Xbox One release, use Xbox 360"
    //   Type = microSD Card → "the part number says Portable SSD"
    //
    // ⚠️ AND APPROVING WOULD HAVE MADE IT WORSE. name-wrong is in
    // CORRECTING_CODES, so a fix rewrites the spec fields that "still state
    // something false" — it would have overwritten the very MPN and Platform
    // that were right, in the description a customer reads.
    //
    // ⚠️ DOWNGRADED, NOT SUPPRESSED. Going silent here would lose the real
    // catches — the Sony a7 IV mangled to "OX 7 IV" is exactly the case where a
    // lister typed the same error into every field, and a rule that goes quiet
    // whenever the listing agrees with itself would never see it. So the finding
    // stays and says what is actually true: two sources disagree, and a person
    // has to look. What it stops doing is proposing the swap.
    const echoed = listingSaysItself(wrong, identityFields(extra?.specs),
      changedSpan(wrong, right));
    // A label read is never "a typo": AD4U266628G19-B → …38… is one character,
    // and calling it a misspelling would word it as "not a real product name".
    const fromLabel = nameVerdict.source === "label";
    const respelling = !fromLabel && !!right
      && (isMisspelling(wrong, right) || isM2Misnomer(wrong, right));
    const saidBy = respelling ? null : echoed;
    // ⚠️ A DISPUTE IS A QUESTION, AND IT IS OURS TO ANSWER, NOT THE REVIEWER'S.
    // MPL, 2026-10-05: five name-disputed rows dismissed "it's fine" in under a
    // minute, three or four seconds each. Every one of them said "nothing here
    // settles it" and offered nothing to approve, so the title matching its own
    // spec field looked like the listing being right — and on four of the five
    // the title was wrong. A finding that hands the question back gets
    // dismissed, because dismissing is what it asked for.
    //
    // So before giving up, two things that CAN settle it are tried, in order:
    //   1. another of the listing's own fields saying the correction in so many
    //      words (fieldBacksCorrection — the Kospet's MPN), and
    //   2. the listing's own photos (the sweep's photo tiebreak, attached as
    //      nameVerdict.photo) — the lens barrel, the caseback, the box label.
    // Either one makes this an ordinary fix, field correction included. Only
    // when neither can is it still disputed, and then it still says what we
    // recommend and exactly what to look at.
    // ⚠️ ONE CHARACTER APART IN A PART CODE IS A COIN TOSS, NOT A SECOND OPINION.
    // BAL's ADATA (MO04-2525B-E3, denied 2026-11-05 "MPN field on listing was
    // wrong"): Model = AD4U266638G19-B, MPN = AD4U266628G19-B. We let the MPN
    // "back" the correction and rewrote the Model — and the MPN was the typo;
    // the 38 part is the real one. When two of the listing's own fields differ
    // by a single character of a code, either could be the slip, so neither
    // settles it: the row stays disputed and goes to the photos (the label).
    // A NAME backed by another field (the Kospet) is unaffected.
    const oneCharCode = !!right && wrong.length === right.length && /\d/.test(wrong)
      && [...wrong].filter((ch, i) => ch.toLowerCase() !== right[i].toLowerCase()).length === 1;
    const literalBack = saidBy && right && !placeholder && !oneCharCode
      ? fieldBacksCorrection(wrong, right, extra?.specs || {}, saidBy.field,
                             nameVerdict.evidence_field)
      : null;
    // See KNOWN_FAMILIES: a certain family in another identity field is a one-click.
    const familyBack = !literalBack && saidBy && right && !placeholder
      ? knownFamilyBacks(wrong, right, extra?.specs || {}, saidBy.field, title) : null;
    const backedBy = literalBack || familyBack;
    // ⚠️ A LABEL READ IS ONE READER AGAINST THE LISTING, NOT A TIEBREAK. BAL and
    // LEE, denied 2026-11-20/21 — four in two days, every one a part code:
    //   Denon AVR-S760H → "S720H"   (photo 4 reads S760H, plainly)
    //   Crucial CT16G56C46S5 → "66" (the same label says DDR5-5600)
    //   Dell U2412MB → "U2412Hb"    (a blurry label; the store is retaking it)
    //   Anker A2820 → "A2206"       (unreadable at 800px — invented)
    // labelVerdict hands its own read back as the photo answer ("ours"), so
    // photoSaysOurs called each of them settled, made it one click, and would
    // have rewritten the listing's correct Model / MPN field to match. The 11-05
    // rule sends a one-character dispute "to the photos" — and a one-character
    // misread of small print is exactly what a photo read gets wrong.
    // So when the listing's own field says what the title says, a label read of
    // a PART CODE settles it only if another of the listing's fields backs the
    // label (BAL's ADATA: MPN 28, Model 38, label 38 — two sources against one).
    // On its own it is a recommendation with the photo beside it, never a button.
    // Sizes and capacities are not codes and keep their one click (the T7's 2TB);
    // a knowledge verdict the tiebreak confirmed (WD's WDBB, also 11-20) is two
    // readers and is untouched.
    const labelBacked = fromLabel && saidBy && right && !placeholder
      ? fieldBacksCorrection(wrong, right, extra?.specs || {}, saidBy.field,
                             nameVerdict.evidence_field)
      : null;
    const labelAlone = fromLabel && !!saidBy && !labelBacked && hasPartCode(wrong, undefined);
    // A label verdict's photo counts with or without a field repeating the title:
    // it is the only evidence there is, and the reviewer must be sent to it.
    const photo = (saidBy && !backedBy) || (fromLabel && !backedBy)
      ? (nameVerdict.photo || null) : null;
    const seen = String(photo?.seen || "").trim().replace(/[.;,]$/, "");
    const shot = photo?.photo ? `Photo ${photo.photo}` : "The photos";
    // ⚠️ "Neither" is an answer too. MPL's Watch6 titled "Classic Aluminum" is a
    // contradiction in the title itself — if the photos show a plain Watch6, it
    // is "Classic" that has to go, not "Aluminum". The photo's wording replaces
    // the same quoted span and goes through every guard the model's does.
    const rawShould = String(photo?.should_say || "").trim();
    const should = dropRegionSuffix(wrong, advertisedSize(rawShould));
    // nameFixJunk applies to the photo's wording too (LEE Peavey MO01-6404A-E10, 2026-12-05:
    // the photo "answer" was a note — "Item#03614480... label shows 03614480 with possible
    // digit difference" — for a title that already said 03614480; it passed because only the
    // model's own wording was screened).
    const photoFix = !!seen && photo?.answer === "other" && !!should && should !== wrong
      && !nameFixJunk(wrong, rawShould)
      && !/[\[\]<>{}]|\b(actual|correct|real|proper|insert|unknown|tbd|xxx+)\b/i.test(should)
      ? should : "";
    const photoSaysOurs = !!seen && photo?.answer === "ours";
    const settled = !!backedBy || photoSaysOurs || !!photoFix;
    const fixTo = photoFix || right;
    // ⚠️ A PHOTO READ OF SOMETHING A PHOTO CANNOT SHOW SETTLES NOTHING — a 6/9
    // swap, or more sticks of the same size (photoCannotSee). Dropped outright,
    // not downgraded to disputed: the photo was the only reason to doubt the
    // listing, and a "we recommend Size 9" left on the row is the same wrong
    // answer with the button taken off. The sweep counts it as unverified.
    const photoBlind = (photoSaysOurs || !!photoFix) && photoCannotSee(wrong, fixTo);
    // Said when we rewrote Windows' figure, or the reviewer sees "477 GB" in the
    // photo, "512GB" in the fix, and reasonably thinks we misread it.
    const sizesIn = (s = "") => s.match(/\d+(?:\.\d+)?\s?[GT]B/gi) || [];
    const shown = sizesIn(photoFix ? rawShould : rawRight), real = sizesIn(fixTo);
    const resized = shown.findIndex((s, i) => real[i] && s !== real[i]);
    const fromWindows = resized >= 0
      ? ` Windows counts drive sizes in binary units, so the ${shown[resized]} it shows is a ${real[resized]} drive.`
      : "";
    // ⚠️ SAY WHY THE WRONG VALUE LOOKS RIGHT. LEE, 2026-10-08 to 10-19: the
    // PSP's "PCH-1001" and the Canon's "f/1.5-4.9" were both denied by a
    // reviewer who believed them, and both were real markings — a PS Vita model
    // number, and the 1.5m/4.9ft close-focus distance printed on the barrel.
    // "Should be X" read as our word against theirs; naming what the wrong
    // value actually IS is what lets them see how it got there.
    const mixup = String(nameVerdict.mixup || "").trim().replace(/[.;,]$/, "");
    // ⚠️ THE PHOTO IS THE EVIDENCE, SO THE REVIEWER IS SENT TO IT. Ethan,
    // 2026-10-22: "tell the user to look at pictures when the pictures give the
    // correct answer so they can see your evidence." A sentence quoting photo 7
    // was still our word; the photo itself is not. Carried on the finding so the
    // panel can put the picture beside the sentence.
    const evidence = (photoSaysOurs || photoFix) && photo?.photo
      ? { n: photo.photo, url: photo.url || null } : null;
    if (photoBlind || soldWifiOnly(wrong) || colorElaboration(wrong, fixTo)) {
      // See photoBlind, soldWifiOnly and colorElaboration. Nothing to report.
    } else if (saidBy && seen && photo?.answer === "listing") {
      // The photos show what the listing says, so the listing was right and our
      // knowledge was not. Nothing to report — counted by the sweep instead, so
      // how often this happens stays visible.
    } else if (labelAlone && saidBy && !placeholder && at >= 0 && right && right !== wrong) {
      // See labelAlone. Said in full, photo attached, nothing written.
      const own = saidBy;
      const recommended = (title.slice(0, at) + right + title.slice(at + wrong.length))
        .replace(/\s+/g, " ").trim();
      findings.push({
        code: "name-disputed",
        severity: 1,
        fixable: false,
        says: `In ${shot.toLowerCase()}, ${seen || "the label"} — so we recommend "${right}" in place of "${wrong}".`
          + oneCharSwap(wrong, right)
          + (recommended.length <= EBAY_TITLE_MAX ? ` Recommended title: "${recommended}".` : "")
          + ` It is not one click because the listing's own ${own.field} says "${own.value}",`
          + ` the same as the title, and nothing else in the listing backs the photo`
          + (oneCharCode ? ` — one character of small print is easy to misread.` : `.`),
        warn: `Zoom in on ${shot.toLowerCase()}. If it clearly reads "${right}", change the title and the`
          + ` ${own.field} field in Shopify. If it reads "${wrong}", or you cannot tell, dismiss this.`,
        ...(photo?.photo ? { photo: { n: photo.photo, url: photo.url || null } } : {}),
      });
    } else if (!placeholder && at >= 0 && right && right !== wrong && saidBy && !settled) {
      const recommended = (title.slice(0, at) + right + title.slice(at + wrong.length))
        .replace(/\s+/g, " ").trim();
      const why = String(nameVerdict.why || "").trim().replace(/[.;,]$/, "");
      const check = String(nameVerdict.check || "").trim().replace(/[.;,]$/, "");
      findings.push({
        code: "name-disputed",
        // Lowest, deliberately. It is not a claim the title is wrong — it is a
        // claim that we cannot tell from here, and a queue of those at the top
        // of the Wrong tab is how a reviewer learns to skim past everything.
        severity: 1,
        // ⚠️ NEVER FIXABLE. Outside knowledge alone has overruled a right
        // listing too often (T43WD-40, Xbox One, the Rokinon's T2.2, an
        // NNPX3LL/A Apple Watch) to put a one-click button on it. But the
        // recommendation is SAID, title and all, so the reviewer is deciding
        // whether to make a named change — not being asked to work it out.
        fixable: false,
        says: `We recommend "${right}" in place of "${wrong}"`
          + (why ? ` — ${why}.` : ".")
          + (mixup ? ` ${mixup}.` : "")
          + (recommended.length <= EBAY_TITLE_MAX ? ` Recommended title: "${recommended}".` : "")
          + ` It is not one click because the listing's own ${saidBy.field} says`
          + ` "${saidBy.value}"`
          + (photo ? ", and its photos do not show it either way." : ", and nothing else in the listing settles it."),
        warn: `To settle it, check ${check || "the item itself"}. If it shows "${right}",`
          + ` change the title and the ${saidBy.field} field in Shopify — correcting the`
          + ` title alone would leave it saying "${saidBy.value}". If it shows "${wrong}",`
          + ` dismiss this.`,
      });
    } else if (!placeholder && at >= 0 && fixTo && fixTo !== wrong) {
      const right = fixTo;
      const swapped = (title.slice(0, at) + right + title.slice(at + wrong.length))
        .replace(/\s+/g, " ").trim();
      // A respelling is a typo whatever the model called it. A correction the
      // photos or a second field settled is a fact, not a typo.
      const wrongIsWrong = (nameVerdict.verdict === "wrong" || settled) && !respelling;
      // The model's reason argued for ITS correction; when the photos chose a
      // different one, what the photo shows is the reason.
      // A label verdict's reason IS the photo sentence, which is said below —
      // leading with it too made the finding say the same thing twice.
      const why = photoFix ? `${shot} shows ${seen}`
        : fromLabel ? "" : String(nameVerdict.why || "").trim();
      const fits = swapped.length <= EBAY_TITLE_MAX;
      if (fits) { title = swapped; fixable = true; }
      // ⚠️ THE REASON LEADS WITH THE FACT, and the instruction is a SEPARATE
      // line. This used to be one four-sentence paragraph — what the title
      // says, what it should say, why, where the judgement came from, and what
      // to do about it — and a reviewer working through a hundred rows read
      // the first clause and skipped the rest. The `why` is the part that
      // settles it ("Hero11 Black is not a 360 camera"), so it goes first and
      // the correction follows; everything about HOW we know moves to `warn`,
      // which the page renders as its own red bullet underneath.
      const tidyWhy = why ? why.replace(/\s+$/, "").replace(/[.;,]$/, "") : "";
      findings.push({
        code: wrongIsWrong ? "name-wrong" : "name-garbled",
        severity: wrongIsWrong ? 3 : 2,
        fixable: fits,
        says: (wrongIsWrong
          ? (tidyWhy
              ? `${tidyWhy} — "${wrong}" should be "${right}".`
              : `The title says "${wrong}"; it should be "${right}".`)
          : `"${wrong}" is not a real product name — it looks like "${right}" typed wrong`
            + (tidyWhy ? `. ${tidyWhy}.` : `, so nobody searching for it will find this listing.`))
          + (mixup ? ` ${mixup}.` : "")
          + oneCharSwap(wrong, right)
          // Say so, or the reviewer sees the same typo in the Type field and
          // reads it as the listing disagreeing with us.
          + (respelling && echoed
              ? ` The listing's own ${echoed.field} has the same ${isM2Misnomer(wrong, right) ? "mistake" : "misspelling"} ("${echoed.value}"), and approving corrects it there too.`
              : "")
          // ⚠️ THE EVIDENCE IS QUOTED, NOT ASSERTED. The reviewer who dismissed
          // the Kospet had the MPN on screen and no reason to read it; this
          // sentence is that reason.
          + (backedBy && saidBy
              ? ` The listing's own ${backedBy.field} says "${backedBy.value}", which agrees; only its ${saidBy.field} ("${saidBy.value}") says otherwise, and approving corrects that field too.`
              : "")
          + (photoSaysOurs && saidBy
              ? ` Look at ${shot.toLowerCase()}: ${seen}. The ${saidBy.field} field ("${saidBy.value}") says otherwise, and approving corrects that field too.`
              : photoFix && saidBy
                ? ` The ${saidBy.field} field says "${saidBy.value}"; approving corrects it where it repeats the title.`
                : photoSaysOurs && fromLabel
                  ? ` Look at ${shot.toLowerCase()}: ${seen}.`
                  : "")
          + fromWindows
          + (fits ? "" : ` The correction does not fit in 80 characters, so it needs editing by hand.`),
        // Only where we genuinely cannot settle it from the listing. Every other
        // finding on this page is read off the title and the spec table, and
        // saying so on those rows too would train people to ignore the line.
        warn: familyBack
          ? `Settled by this listing's own ${familyBack.field} (${familyBack.value}), a part-number family that names its own type — check the title and the ${saidBy?.field || "field"} read right after you approve.${familyBack.collection ? " " + familyBack.collection : ""}`
          : backedBy
          ? `Settled by this listing's own ${backedBy.field}, not by outside knowledge.`
          : (photoSaysOurs || photoFix)
            ? `Settled by ${shot.toLowerCase()} of this listing, not by outside knowledge — look at ${photo?.photo ? "it" : "them"} before you decide.`
            : "Checked against outside product knowledge, not against your own listing — verify this one against the product before approving.",
        ...(evidence ? { photo: evidence } : {}),
      });
    }
    // Quote not found in the title: the model described an error it could not
    // point at. Silently dropped, and counted by the sweep as `unverified` so
    // the rate is visible rather than invisible.
  }

  const brokenTitle = findings.some(f =>
    f.code === "truncated-title" || f.code === "spec-conflict");

  for (const c of CONFLICTS) {
    if (!c.when.test(original) || !c.claims.test(original)) continue;
    findings.push({ code: "hardware-conflict", says: c.says, severity: 3, fixable: !!c.replace });
    if (c.replace) { title = title.replace(c.replace[0], c.replace[1]); fixable = true; }
  }

  // --- 2: the listing cannot be found --------------------------------------

  // A MODEL NAME THE MARKET HAS NEVER HEARD OF. This is the finding that pays
  // for the eBay half. OVL's $1,499.99 KS01-7548G-E7 was "Sony OX 7 IV 33MP
  // Mirrorless Digital Camera" — the alpha of an a7 IV mangled into "OX". There
  // is no Sony OX 7, so nobody will ever search for it, and no rule that reads
  // only our own catalogue can know that.
  //
  // The test is a Browse query for brand + the model token: an existing model
  // returns hundreds of live listings, a nonexistent one returns nothing. We
  // only trust a zero when the control query proved Browse was answering —
  // `modelSeen` is undefined for "never asked", which is not the same as false.
  const sm = specModel(extra?.specs);

  // ⚠️⚠️ THE NAME CHECKS ARE OFF BY DEFAULT AND MUST STAY OFF UNTIL SOMEBODY
  // IMPROVES THEIR PRECISION. `names=1` on the sweep turns them on.
  //
  // FIVE designs were measured against real data and none reached a precision
  // this queue can carry:
  //   1. "Browse returned nothing"      — Browse is FUZZY; a fabricated model
  //                                       still returns listings
  //   2. corpus test, model from title  — 13 findings per 450 items, ~2 real
  //                                       (brand read as "New"/"WiFi", MPNs
  //                                       checked as models, "RMx 80" invented)
  //   3. corpus test, model from specs  — clean on a 350-item sample, then 25
  //                                       findings per 798 at OVL of which most
  //                                       were real products eBay just has few
  //                                       listings of (Xbox Elite Controller
  //                                       Series 2, HoverAir X1, Minolta 100-300)
  //   4. brand check instead            — Browse's fuzzy match returns *Vivint*
  //                                       listings for the query "Vivant", so it
  //                                       CONFIRMS the typo it exists to catch
  //   5. brand + bigger corpus          — abstains on the real cases
  //                                       ("Steeleseries" -> corpus too thin)
  //
  // The root cause is not fixable by tuning: absence from a sample is weak
  // evidence when the search is fuzzy AND the catalogue has a long tail of items
  // we own the only copy of. It needs a different source — an actual product
  // catalogue to match against, or eBay's own catalogue/EPID lookup.
  //
  // The reasoning is KEPT, and `?peek=…&market=1` still reports both verdicts,
  // because it is genuinely useful for investigating ONE suspicious title by
  // hand. What it may not do is write rows into a review queue whose only asset
  // is that every row is worth reading. The real ones it did find are worth
  // fixing directly: "Sony OX 7 IV" (an a7 IV), "Vivant" (Vivint),
  // "Steeleseries" (SteelSeries), "Bose Waves" (Wave), "nemko Focusrite".
  const wantNames = !!row.wantNames;

  // THE BRAND IS NOT A BRAND. Severity 3: a misspelled maker is wrong on the
  // listing, not merely unhelpful, and it is the worst thing for findability
  // because brand is the first filter most buyers touch.
  if (wantNames && brandReal === false && sm) {
    findings.push({
      code: "brand-not-found",
      says: `No other seller's live eBay listing uses the brand "${sm.brand}", and a real brand appears on thousands of them. It is probably misspelled, or it is not the maker's name at all — a certification mark, or a reseller. Brand is the first thing most buyers filter on, so this hides the item completely. Check the name printed on the unit.`,
      severity: 3, fixable: false,
    });
  }

  // ⚠️ A MODEL WE CANNOT CONFIRM IS SEVERITY 2, NOT 3, AND IT SAYS SO.
  // Over a WHOLE store this fires on plenty of real products that eBay simply
  // has few listings of, so it is framed as "could not confirm" rather than "is
  // wrong", and it sits in Hard To Find, where an unsearchable title belongs.
  //
  // Suppressed when the BRAND is the thing that is wrong: blaming the model for
  // a misspelled maker sends somebody to check the wrong field.
  if (wantNames && modelReal === false && sm && brandReal !== false) {
    const m = sm.model;
    findings.push({
      code: "model-not-found",
      says: `We could not confirm the model "${m}" — no other live eBay listing for this brand mentions it.`
        + (modelExample ? ` One of them is titled "${modelExample}".` : "")
        + ` That is often a mistyped or in-house name, in which case nobody searching for the real one will find this. It can also just mean we have the only one on eBay, so check the model printed on the unit before changing anything.`,
      severity: 2, fixable: false,
    });
  }

  // THE TITLE NEVER SAYS WHAT THE ITEM IS. Real example: "Codi 34" MO34H-UC 4K
  // LED Mini-LED Ultra Wide" — a monitor with no "Monitor" in it, invisible to
  // the search that would have bought it.
  //
  // The noun comes from the listing's own filing (`Type`, then
  // `Sub-Collection`, then `Collection`), so the
  // finding can PROPOSE the missing word instead of only complaining that it is
  // missing — and so a category we have never thought about is handled without a
  // new rule.
  //
  // ⚠️ VIDEO GAMES ARE EXEMPT. "Asura's Wrath (Microsoft Xbox 360, 2012)" has no
  // product noun and needs none: title-then-platform-in-parentheses is eBay's
  // own convention for games and is exactly what buyers type. The first dry run
  // flagged every game at OVL, which is how this exemption got written.
  const collection = (extra?.specs?.["Collection"] || "").trim();
  const isGame = /video\s*game|\btcg\b|trading\s+card/i.test(collection);
  const specType = (extra?.specs?.["Type"] || "").trim();
  // ⚠️ THE SPEC TABLE IS THE SECOND OPINION, AND IT IS THE ONE THAT MATTERS.
  // A hand-kept noun list will never be complete — the first version missed
  // "Power Supply", "Glasses", "Subwoofer" and "Equalizer" inside eighty rows,
  // and every miss is a false accusation against a title that is fine. So a
  // title that already contains its own Type or Collection word passes, whatever
  // the list thinks. The list only has to catch the case where BOTH are silent.
  const saysItsOwnType = [specType, collection]
    .filter(v => v && !PLACEHOLDER.test(v))
    .some(v => {
      const words = tokens(v).filter(w => w.length > 2);
      return words.length > 0 && words.some(w => tokens(original).includes(w));
    });
  // ⚠️ COMPOUND NOUNS ARE ONE TOKEN, AND SHELF WORDS ARE OFTEN PLURAL —
  // `isProductNoun` owns both rules so the accusation and the proposal cannot
  // drift apart.
  const namesItself = tokens(original).some(isProductNoun);
  if (!brokenTitle && !isGame && !saysItsOwnType && !namesItself) {
    // ⚠️ MOST SPECIFIC FIRST, AND EVERY SOURCE IS ALLOWED TO SAY NO.
    // Type is what a lister typed about this unit, Sub-Collection is the shelf,
    // Collection is the department. `shelfNoun` is the gauntlet — a department
    // name reaching a live suggestion is the failure this whole path guards.
    let noun: string | null = null;
    let shelfSaid = "";
    for (const [v, shelfLevel] of [[specType, false],
                                   [extra?.specs?.["Sub-Collection"], true],
                                   [collection, false]] as [unknown, boolean][]) {
      const n = shelfNoun(String(v || "").trim(), title, shelfLevel);
      if (n) { noun = n; shelfSaid = String(v).trim(); break; }
    }
    // ⚠️ SEVERITY DEPENDS ON WHETHER ANYTHING ELSE MAKES IT FINDABLE.
    // "Codi 34\" MO34H-UC 4K LED Mini-LED Ultra Wide" carries a model number, so a
    // buyer CAN reach it — adding "Monitor" is an improvement, not a rescue. A
    // title with neither a product word nor a model is genuinely unreachable.
    // Grading these the same put 156 rows in Hard To Find, most of which were
    // findable, and that is what makes a tier stop being read.
    // Only ever read when we HAVE a word and it will not fit; computing it
    // there and then would bury the message in a nested conditional.
    const cuttable = noun ? alsoInSpecs(original, extra?.specs) : [];
    const findableAnyway = findableByModel(original, extra?.specs);
    // ⚠️ THE 90% RULE APPLIES HERE TOO. Ethan, 2026-08-28: "if we believe the
    // title is like 90%+ strength we don't need to change anything." A title that
    // already carries every searchable detail the listing knows AND can be found
    // by its model number is not one anybody needs to open — the generic noun is
    // the last five percent, and queueing 156 rows for it buries the work that
    // matters. It still reports when the title is thin, or when nothing else
    // makes the item reachable at all.
    // ⚠️ ONLY WHERE NOTHING ELSE MAKES THE ITEM FINDABLE.
    // Ethan: "Don't need the missing noun at least for common items. Most people
    // know what phone brands they are, but some items definitely could use a
    // missing noun." Exactly right — nobody searches "Google Pixel 10 Pro XL
    // Android Phone", they search the model, so appending the noun is dead weight
    // on a title the listing software already built from what sells. But
    // "Thrustmaster TS-XW Servo Base" or "Mobile Pixels Duex Pro" name nothing a
    // shopper would type.
    //
    // `findableAnyway` already separates the two: a title carrying a real model
    // number can be reached, so the noun is polish. Only the unreachable case is
    // queued now, which is the severity-2 half — the severity-1 half (24 rows of
    // phones and the like) is dropped entirely rather than demoted.
    const strong = strengthOf(original, extra?.specs);
    const alreadyStrong = (!!strong && strong.pct >= 90 && findableAnyway) || findableAnyway;
    // ⚠️ APPEND ONLY IF WE ARE GOING TO REPORT. tryAppend mutates the title and
    // sets `fixable`, so calling it before this gate produced a suggested title
    // with no finding beside it — a diff on the row that nothing explained.
    let applied = !alreadyStrong && !!noun && tryAppend(noun);
    // ⚠️ ONLY WHEN APPENDING OUTRIGHT HAS ALREADY FAILED. The straight append is
    // always preferred — a title that loses nothing is better than one that
    // trades, however good the trade.
    let trimmed: string[] = [];
    if (!alreadyStrong && !applied && noun) {
      const room = trimToFit(title, noun, extra?.specs);
      if (room) {
        title = room.title; trimmed = room.gone;
        applied = tryAppend(noun);
        // Belt and braces: if the append still refuses, put the title back. A
        // suggestion that only DELETED words would be a title made worse.
        if (!applied) { title = original; trimmed = []; }
      }
    }
    if (!alreadyStrong) findings.push({
      code: "missing-noun",
      // ⚠️ THE TRADE IS NAMED IN FULL OR IT IS NOT OFFERED. The reviewer is
      // approving a DELETION as well as an addition, so the sentence has to say
      // what went, why it was safe, and where it still lives.
      ...(trimmed.length ? { trimmed } : {}),
      says: (applied && trimmed.length
        ? `The title never says what the item IS. This listing is filed under "${shelfSaid}", so "${noun}" is the word a buyer would type. There was no room for it, so ${trimmed.join(" and ")} ${trimmed.length === 1 ? "comes" : "come"} out to make space — `
          + (impliedByCpu(original, trimmed)
              ? `every ${impliedByCpu(original, trimmed)} is a ${[...trimmed].sort((a, b) => Number(/hz/i.test(a)) - Number(/hz/i.test(b))).join(", ")} chip, so the model number in the title still says it, and the spec table still states ${trimmed.length === 1 ? "it" : "them"}.`
              : `the spec table still states ${trimmed.length === 1 ? "it" : "them"}, so the listing keeps ${trimmed.length === 1 ? "it" : "them"} and only the title is shorter.`)
        : applied
        ? `The title never says what the item IS. This listing is filed under "${shelfSaid}", so "${noun}" is the word a buyer would type — most people search for the kind of thing they want, and those words never match this listing.`
        // ⚠️ WE KNOW THE WORD, AND EVEN TRADING WOULD NOT FIT IT. The last
        // resort, reached only when trimToFit refused: nothing in the title is a
        // fact the spec table also holds, or three removals still were not
        // enough. Saying "no safe automatic fix" here would throw away the
        // answer the listing was holding all along, so name the word instead and
        // let the reviewer decide what a machine may not.
        : noun
          ? `The title never says what the item IS. This listing is filed under "${shelfSaid}", so "${noun}" is the missing word — but the title is already ${original.length} of ${EBAY_TITLE_MAX} characters, so something has to come out before it will fit.`
            // Name what is safe to lose. Every value here is stated in the
            // spec table, so the title is the only place it would disappear
            // from — the fact a reviewer would otherwise go and check by hand.
            // On this branch trimToFit has already declined to spend them, so
            // this is a shortlist for a person, not a plan we could not execute.
            + (cuttable.length
                ? ` The spec table already states ${cuttable.join(", ")}, so cutting ${cuttable.length === 1 ? "that" : "any of those"} from the title takes nothing out of the listing.`
                : "")
          : "The title never says what the item IS. Most buyers type the kind of thing they want, so the words they use never match this listing.")
        + (findableAnyway ? " It can still be found by its model number, so this is an improvement rather than a rescue." : ""),
      severity: findableAnyway ? 1 : 2, fixable: applied,
    });
  }

  // --- 1: money on the table ----------------------------------------------

  for (const [re, to] of ([] as [RegExp, string][])) {   // see REDUNDANT_RETIRED
    if (!re.test(title)) continue;
    findings.push({
      code: "redundant-phrase",
      says: `"${(title.match(re) || [""])[0]}" says the same thing twice and spends characters doing it. Shortening it frees room for a word a buyer might actually search.`,
      severity: 1, fixable: true,
    });
    title = title.replace(re, to); fixable = true;
  }

  // An exactly repeated run: "18-55mm f/5.6 18-55mm f/5.6", or a brand typed
  // twice at the front ("3DR 3DR Solo S110A"). Longest run first, so a two-word
  // repeat is one finding rather than two single-word ones.
  //
  // ⚠️ THE SINGLE-WORD RULE IS ANCHORED TO THE START OF THE TITLE, and it has to
  // be. Unanchored, it proposed turning "Disney Tsum Tsum Festival (Nintendo
  // Switch, 2019)" into "Disney Tsum Festival" — the repetition IS the product's
  // name. Anchoring it targets the artifact this was written for, a brand
  // prepended twice by the listing tool, and leaves real names alone.
  // WARN: A REPEAT FOLLOWED BY AN APOSTROPHE IS PART OF THE NAME, NOT A MISTAKE.
  // "Pokemon TCG The Glory of Team Rocket Team Rocket's Mewtwo EX" is a SET
  // called The Glory of Team Rocket holding a CARD called Team Rocket's Mewtwo.
  // Collapsing it produced "The Glory of Team Rocket's Mewtwo EX" - a different,
  // non-existent set, on a PSA 10 graded card. Caught in a dry run, never shipped.
  const dupRaw = original.match(/\b(\S+\s+\S+(?:\s+\S+)?)\s+\1\b/i)
    || original.match(/^(\S{2,})\s+\1\b/i);
  // ⚠️ AND A REPEAT THE LISTING'S OWN FIELDS ALSO SAY IS THE NAME. LEE's "Dance
  // Dance Revolution Max (Sony PlayStation 2 PS2, 2002)", denied 2026-11-19 "the
  // dance always appears twice in each game in this series": a doubled first word
  // is exactly the brand-typed-twice shape, and its Game Name field said "Dance
  // Dance Revolution Max" all along. Tsum Tsum, Duran Duran and Bora Bora are the
  // same — a field spelling the repeat out is the listing telling us it is real.
  const saidInSpecs = (run: string) => Object.values(extra?.specs || {}).some(v =>
    new RegExp(`\\b${run.replace(/[.*+?^${}()|[\]\\]/g, "\\$&").replace(/\s+/g, "\\s+")}\\b`, "i")
      .test(String(v || "")));
  const dup = dupRaw && !/^['’]/.test(
    original.slice((dupRaw.index || 0) + dupRaw[0].length))
    && !saidInSpecs(dupRaw[0]) ? dupRaw : null;
  if (dup) {
    findings.push({
      code: "repeated-phrase",
      says: `"${dup[1]}" appears twice in a row. It reads as a mistake to a buyer and costs ${dup[1].length + 1} characters.`,
      severity: 1, fixable: true,
    });
    title = title.replace(new RegExp(`\\b(${dup[1].replace(/[.*+?^${}()|[\]\\]/g, "\\$&")})\\s+\\1\\b`, "i"), "$1");
    fixable = true;
  }

  // ⚠️ A CONDITION WORD AT BOTH ENDS SAYS IT TWICE. Ethan, 2026-12-05, going
  // through the backfill: "Broken Unlocked Apple iPhone 13 Pro Max 128GB 27.2.1
  // MLEG3LL/A BROKEN" — "no reason for the title to say Broken twice." The
  // repeated-phrase rule above only sees a repeat side by side, so a first word
  // that comes round again as the LAST word went unflagged (five in stock that
  // day: three MPL iPhones, a BAL iPad, an OVL 3DO). The leading one stays — it
  // is where a buyer looks for the condition — and the trailing one goes.
  // Only these words, only when the title STARTS with the word and ENDS with it,
  // and only with a real title between them. "Broken Screen … No Power" and
  // "Parts Only … For Parts" are different words or different claims; they are
  // not touched.
  // (Untested, Cracked and Sealed are NOT here: they are restricted words and
  // the rule below takes every one of them out, so a pair is moot.)
  const COND_ENDS = /^(broken|damaged|locked|refurbished)$/i;
  const endsMatch = original.trim().match(/^(\S+)\s+(.+?)\s+(\S+)$/);
  if (endsMatch && COND_ENDS.test(endsMatch[1].replace(/[^A-Za-z]/g, ""))
      && endsMatch[1].replace(/[^A-Za-z]/g, "").toLowerCase()
         === endsMatch[3].replace(/[^A-Za-z]/g, "").toLowerCase()
      && endsMatch[2].split(/\s+/).length >= 3) {
    findings.push({
      code: "repeated-condition",
      says: `"${endsMatch[1]}" is at the start of the title and again at the end ("${endsMatch[3]}"). Once is enough — the start is where a buyer looks for the condition — and the second one costs ${endsMatch[3].length + 1} characters.`,
      severity: 1, fixable: true,
    });
    title = title.trim().replace(/\s+\S+$/, "");
    fixable = true;
  }

  // ⚠️ RESTRICTED WORDS — SEVERITY 3 BECAUSE PAYMORE / EBAY TAKE THE LISTING DOWN.
  // See RESTRICTED_WORDS. Runs on `title`, after the rules above, so what is
  // suggested is the normal best title with the words gone, not the original
  // with a hole in it. One finding names every restricted word found.
  // A -CheckOut SKU is exempt: it carries those words on purpose (isCheckoutSku).
  const restricted = isCheckoutSku(row.sku)
    ? { title: "", hits: [] as typeof RESTRICTED_WORDS }
    : stripRestricted(title);
  // ⚠️ A TITLE THAT SAYS BROKEN NEEDS A CONDITION THAT SAYS BROKEN (Ethan, 2026-12-05:
  // "we need to make sure the condition in the listing, both the HTML and the actual
  // Shopify listing, are under broken conditions … it'll error on eBay if it doesn't
  // line up"). ebay-sync's own note: eBay refuses it with 25019 — the title says broken,
  // the condition says working. The Condition row of the description is what the catalog
  // reads (and PayMore writes the ebay_condition metafield from the same grade), so a
  // suggestion may put Broken in the title only when that row already says Broken.
  const condText = String(extra?.specs?.["Condition"] || "").trim();
  const condBroken = /broken|for\s+parts/i.test(condText);
  const restrictedTitle = condBroken ? withBrokenForBattery(restricted.title, restricted.hits) : restricted.title;
  if (restricted.hits.length) {
    const said = restricted.hits.map(h => `"${h.label}"${h.to ? ` (use "${h.to}")` : ""}`).join(", ");
    const notes = [...new Set(restricted.hits.map(h => h.why))].join(" ");
    const cond = restricted.hits.filter(h => h.condition).map(h => `"${h.label}"`);
    findings.push({
      code: "restricted-word",
      says: `The title uses ${restricted.hits.length === 1 ? "a word" : "words"} PayMore and eBay restrict: ${said}. `
        + `A listing that uses one can be taken out of stock until it is fixed. PayMore's note: ${notes}`
        + (cond.length ? ` Taking ${cond.join(" / ")} out of the title does not change the item — it still has to be handled the way that note says.` : "")
        + (restrictedTitle !== restricted.title ? ` "Broken" goes at the front because the title says the battery is bad, and PayMore treats a bad battery as broken.` : ""),
      severity: 3, fixable: restricted.title.length > 0,
    });
    if (restricted.title) { title = restrictedTitle; fixable = true; }
  }

  // ⚠️ THE THREE PLACES A LISTING SAYS "BROKEN" MUST AGREE (Ethan, 2026-12-05: "make sure that
  // in Shopify, in the meta fields, the condition also changes to match the condition that's in
  // the HTML [and] the title"). They are: the title, the Condition row of the description
  // (what the catalog shows), and PayMore's `ebay_condition` metafield — eBay's own numeric id,
  // and the one ebay-sync trusts FIRST, ahead of the HTML (conditionFrom). So a Broken title and
  // a Broken Condition row over an ebay_condition of 5000 still goes to eBay as USED_GOOD and is
  // refused (25019), and the reverse sends a working item out as For Parts (7000).
  // This tool never writes a condition: PayMore's POS writes the row and the metafield together,
  // and the Details tool deliberately never types one. So this only REPORTS, on the listing,
  // exactly which of the three disagree, and the store fixes the condition in the POS. Silent
  // when the metafield is absent (ebay-sync then reads the HTML) or the SKU is a -CheckOut.
  if (!isCheckoutSku(row.sku) && extra?.ebayCondition) {
    const mid = String(extra.ebayCondition).trim();
    const midLabel: Record<string, string> = { "1000": "New", "1500": "New Other", "2000": "Refurbished", "3000": "Used", "4000": "Very Good", "5000": "Good", "6000": "Acceptable", "7000": "For Parts / Broken" };
    const titleBroken = BROKEN_WORD.test(original) || /(?<![A-Za-z0-9])no\s+power(?![A-Za-z0-9])/i.test(original);
    const metaBroken = mid === "7000";
    const says = [titleBroken ? "the title" : "", condBroken ? "the Condition row" : ""].filter(Boolean).join(" and ");
    if ((titleBroken || condBroken) && !metaBroken) {
      findings.push({
        code: "condition-metafield",
        says: `The listing says it is broken (${says}), but its eBay condition setting is ${mid}${midLabel[mid] ? ` (${midLabel[mid]})` : ""}. eBay uses that setting first, so it lists this as working and then refuses it (error 25019: the title says broken, the condition says working). Set the condition to Broken in the POS so the title, the Condition row and the eBay setting all say Broken.`,
        severity: 3, fixable: false, condFix: true,
      });
    } else if (metaBroken && !titleBroken && !condBroken) {
      findings.push({
        code: "condition-metafield",
        says: `The listing's eBay condition setting is 7000 (For Parts / Broken), so eBay will list it as broken, but neither the title nor the Condition row (${condText || "empty"}) says so. Check the item: if it is working, set the condition in the POS; if it is broken, add Broken to the title.`,
        severity: 3, fixable: false,
      });
    }
  }

  // ⚠️ THE LISTING'S OWN FUNCTIONALITY TEXT AGAINST THE TITLE (Listing Facts,
  // docs/plans/listing-facts.md, slice 1; Ethan, 2026-12-05: "all of the tools
  // will feed off one another"). OVL's iPhone XS Max (KS01-KS01-5457B-E3) said BATT
  // in its title and "bad battery" in its Functionality text, and nothing joined
  // the two: the title had no word saying the phone is broken.
  //
  // STATED ONLY. functionalityFacts reads the listing's own words by code; an
  // ambiguous text writes no fact, so this stays silent on it. A stated bad
  // battery / no power is a confident one-click ("Broken" at the front, the
  // evidence quoted). A stated GOOD battery against a title that says BATT or Bad
  // Battery is a disagreement between two parts of the listing: reported, never
  // rewritten. A stated lock the title never mentions is reported too — what a
  // locked unit's title should say is not settled, so no button.
  // A -CheckOut SKU is exempt, as for the restricted words.
  if (!isCheckoutSku(row.sku)) {
    const fx = functionalityFacts(extra?.functionality);
    // A text that says "does not power on" AND "fully functional" cannot make a title Broken:
    // the Details check puts the contradiction to the store, and the title follows its answer.
    const contra = functionalityContradicts(extra?.functionality);
    const broke = contra ? undefined : fx.find(f => f.value === "bad" && (f.fact === "battery" || f.fact === "power"));
    if (broke && !BROKEN_WORD.test(title) && !/(?<![A-Za-z0-9])no\s+power(?![A-Za-z0-9])/i.test(title)) {
      const next = `Broken ${title}`;
      const fits = next.length <= EBAY_TITLE_MAX;
      // See condBroken above: Broken in the title with a working Condition is an eBay 25019.
      // So the one-click is only offered when the Condition row already says Broken; otherwise
      // the store sets the Condition in the POS first, and then the title.
      const oneClick = fits && condBroken;
      findings.push({
        code: "condition-missing",
        says: `The Functionality condition says "${broke.evidence}", but the title does not say the item is broken.`
          + (broke.fact === "battery" ? " PayMore treats a bad battery as broken." : "")
          + (condBroken ? "" : ` The listing's Condition says "${condText || "nothing"}", and eBay refuses a title that says Broken over a Condition that does not (error 25019), so both must change: set the Condition to Broken in the POS, then put Broken at the front of the title.`)
          + (fits ? "" : " It does not fit in 80 characters with Broken in front, so it needs editing by hand."),
        severity: 2, fixable: oneClick,
        ...(condBroken ? {} : { condFix: true }),
      });
      if (oneClick) { title = next; fixable = true; }
    }
    const okBatt = fx.find(f => f.fact === "battery" && f.value === "ok");
    if (okBatt && /(?<![A-Za-z0-9])(?:batt|bad\s+batt(?:ery)?)(?![A-Za-z0-9])/i.test(original)) {
      findings.push({
        code: "condition-conflict",
        says: `The title says the battery is bad, but the Functionality condition says "${okBatt.evidence}". One of them is wrong — check the phone, then fix whichever is.`,
        severity: 2, fixable: false,
      });
    }
    const locked = fx.find(f => f.fact === "locked" && f.value === "bad");
    if (locked && !/(?<![A-Za-z0-9])(?:icloud|activation|frp|locked|lock)(?![A-Za-z0-9])/i.test(original)) {
      findings.push({
        code: "condition-conflict",
        says: `The Functionality condition says "${locked.evidence}", but the title never mentions it. A buyer needs to know before they bid — check the phone and say it in the title.`,
        severity: 2, fixable: false,
      });
    }
  }

  // ⚠️ A MODEL NUMBER WITH "XXX" IN IT IS NOT FINISHED. PayMore's Restricted Words
  // screen lists XXX as a PARTIAL-word restriction on the HP Laptop collection:
  // "The MPN is incomplete. Please run the HP warranty checker." HP's own System
  // Information shows the family — "HP Laptop 17-cp2xxx", "TP01-3XXX" — with the
  // X's standing for the digits that make it one exact model. BAL, 2026-12-05:
  // HP LAPTOP 17-CP2XXX (MO04-2727A-R5R3) and HP Pavilion TP01-3XXX (MO04-2479A-E10).
  //
  // ⚠️ REPORT-ONLY, NEVER A SUGGESTED TITLE. Stripping "XXX" would hide the very
  // thing it warns about, and the real digits are not in the title — they are on
  // the bottom label (Model No.) or implied by the Product No. / System SKU, which
  // is a person's (or the photo check's) read. The finding says where to look.
  // A token must have something BEFORE the X's ("2XXX", "3XXX") so a bare "XXX"
  // and clothing sizes ("XXXL") are left alone.
  const xxxTok = original.match(/(?<![A-Za-z0-9])[A-Za-z0-9][A-Za-z0-9-]*XXX(?![A-Za-z0-9])/i);
  if (xxxTok) {
    findings.push({
      code: "incomplete-model",
      says: `"${xxxTok[0]}" has XXX standing in for part of the model number, so the title names a family, not this exact model. `
        + `PayMore's note: The MPN is incomplete. Please run the HP warranty checker. `
        + `The full number is printed on the BOTTOM of the device — on the label or etched into the case, next to the serial number ("Model" or the line like 16-cc0013dx). `
        + `Look at the bottom of the device and read it from there. `
        + `If your photos don't show the bottom label clearly, take a close-up of it and add it to the listing. `
        + `Don't use the Windows About or System Information screen: on these HP laptops Windows shows the model with XXX masked too. `
        + `Then put the full model number in the title and in the MPN field.`,
      severity: 3, fixable: false,
    });
  }

  // UNDECLARED BUNDLE — two distinct MAJOR product categories named in one
  // title, and no word that says so. See MAJOR_CATEGORIES for why this reads the
  // title rather than the accessory metafield.
  let cats = MAJOR_CATEGORIES.filter(([, re]) => re.test(original)).map(([n]) => n);
  // ⚠️ A COMPUTER RECITING ITS OWN PARTS IS ONE PRODUCT, NOT A BUNDLE. "Dell
  // Inspiron 3910 D32M Core i5-12400 2.50GHz 12GB RAM 256GB SSD 1TB HDD" names
  // three component categories and is a single desktop; the first version of
  // this rule offered to call it a bundle. So a component only counts as a
  // separate product when there is no HOST device in the title to belong to.
  //
  // That is what leaves the real ones standing: "GeForce RTX 4060 Ti 1TB SSD
  // MSI" has no host, so the GPU and the SSD really are two things, and "Core
  // i9-13900k and 2x16GB DDR5 FlareX" is a CPU and RAM sold together.
  const COMPONENTS = ["storage", "processor", "memory", "graphics card"];
  const HOSTS = ["laptop", "console", "phone", "tablet", "camera body", "printer", "monitor"];
  // The SPEC TABLE decides this wherever it can, for the same reason
  // missing-noun defers to it: a keyword list will never know every device that
  // recites its own RAM. The first version missed a Lenovo Legion Go, a
  // Minisforum mini PC, a Yoga laptop and a Valve Steam Deck — four single
  // devices it offered to call bundles. Shopify already files all four under a
  // computing Collection.
  // ⚠️ `s?` IS LOAD-BEARING. Shopify's collections are plural — a gaming laptop's
  // is literally "Windows Laptops" — so `\blaptop\b` matched none of them and
  // every RTX gaming laptop in the estate came back as a bundle.
  // ⚠️ A SERVER IS A COMPUTER TOO. WSP, 2026-10-21: three Dell PowerEdge
  // R510/R530s ("Dell PowerEdge 2x Xeon E5-2630V3 64GB RAM R530") were offered
  // " Bundle" and all three denied "Not a bundle". Neither list knew a server:
  // the Collection was "General/Other" and one Type was the spec line itself.
  // `server` is only a host when it is not describing a PART — "Server RAM" and
  // "Server CPU" are components sold for one, and a Xeon with server memory is
  // exactly the CPU-and-RAM pair this rule exists for.
  const hostSpec = `${collection} ${specType}`;
  const SERVER_HOST = /\b(server(?!\s+(ram|memory|cpu|processor|ssd|hdd|drive|psu|power|rail|caddy|tray))s?|poweredge|proliant)\b/i;
  const hasHost = cats.some(c => HOSTS.includes(c))
    || /\b(laptop|notebook|computer|desktop|handheld|console|tablet|phone|monitor|camera|printer|pc)s?\b/i.test(hostSpec)
    || SERVER_HOST.test(hostSpec)
    || /\b(desktop|inspiron|optiplex|thinkpad|thinkcentre|pavilion|elitedesk|prodesk|imac|mac\s*mini|mac\s*pro|all-?in-?one|tower|workstation|custom\s+pc|gaming\s+pc|mini\s*pc|steam\s*deck|legion\s+go|rog\s+ally|yoga\s+\d|\bpc\b)\b/i.test(original)
    || SERVER_HOST.test(original);
  // ⚠️ A HOST DEVICE MEANS THIS IS ONE PRODUCT, FULL STOP — not merely that its
  // components do not count. The intermediate version only dropped components
  // and still called a "Graphics/Drawing Tablet" a bundle (tablet + display) and
  // a "Laptop Screen Extender" a bundle (laptop + monitor): several device nouns
  // describing ONE device. All eight bundle findings in the first five-store
  // sweep were false, and seven of the eight were filed by Shopify under a
  // device collection that said so ("Custom Gaming PC", "Graphics/Drawing
  // Tablet").
  //
  // So the rule now fires ONLY where there is no host at all, which is exactly
  // the shape of the real ones: "GeForce RTX 4060 Ti 1TB SSD MSI" (a graphics
  // card and a drive, filed under neither) and "Core i9-13900k and 2x16GB DDR5
  // FlareX" (a processor and memory). A genuine two-DEVICE bundle would be
  // missed; that is the right trade at this precision, and the reviewer can
  // still add the word by hand.
  if (hasHost) cats = cats.slice(0, 1);
  // A camera body and a lens together is simply how a camera is sold.
  const oneProduct = (a: string[]) =>
    a.length === 2 && a.includes("camera body") && a.includes("lens");
  if (!brokenTitle && cats.length >= 2 && !oneProduct(cats) && !BUNDLE_WORDS.test(title)) {
    const room = tryAppend("Bundle");
    findings.push({
      code: "undeclared-bundle",
      says: `The title names ${cats.length} separate things (${cats.join(" + ")}) but never says it is a bundle. "Bundle" is a word buyers search for, and it sets the expectation that justifies the price of two items in one listing.`
        + (room ? "" : ` There is no room for the word without cutting something — shorten the title first.`),
      severity: 1, fixable: room,
    });
  }

  // ⚠️⚠️ RETIRED 2026-08-28, AND NOT BECAUSE IT WAS INACCURATE.
  // Ethan, after seeing the retro-only version: "I think we ditch the CIB. Too
  // many variables there." He is right, and the variables are worth writing down
  // because they are what a future version has to beat:
  //
  //   1. THE TERM IS PLATFORM-DEPENDENT. Solved — see the retro/modern split
  //      below, which cut 106 of 368 rows. But solving it proved the check needs
  //      a judgement call the DATA cannot make, which is the real problem.
  //   2. `Inserts` IS ONE CHECKBOX standing in for the dust sleeve, poster,
  //      registration card and tray. A collector's definition of CIB is stricter
  //      than three ticks can express, and nothing anywhere writes down what the
  //      tick is supposed to mean — so the claim is only as good as five stores'
  //      unwritten intake habits. BAL alone produced 88 of the 257 rows off 574
  //      products, roughly double everyone else's rate: either a more retro
  //      catalogue or one person's ticking, and we cannot tell which.
  //   3. GETTING IT WRONG COSTS MORE THAN GETTING IT RIGHT EARNS. An
  //      over-claimed CIB is an INAD return eBay decides against us; a missing
  //      CIB is only a listing that sells slower.
  //   4. IT WAS 257 OF THE 334 QUEUED ROWS — 77% of the workload for the one
  //      finding a reviewer could not settle from the screen, against Ethan's
  //      whole constraint: "I don't want to add a ton of daily work to the
  //      managers' plates … but I do want to catch all the bad titles."
  //
  // THE FIX BELONGS UPSTREAM, not in a review queue: PayMore's listing software
  // already has the three fields, so it can append CIB itself at the moment of
  // listing, where the person is holding the game. Same shape as the retired
  // redundant-phrase rule (see REDUNDANT_RETIRED) — a corp vocabulary change
  // reaching thousands of titles beats a manager approving them one at a time.
  //
  // Everything below is KEPT AND CORRECT, gated off by one constant, so the day
  // that conversation happens this is a one-word change rather than a rebuild.
  // The `warn` field it introduced stays in the Finding type and the panel: it is
  // the right home for any future finding that asserts something about the
  // physical item rather than about the words. NOTHING PRODUCES ONE TODAY.
  const CIB_ENABLED = false;

  // COMPLETE IN BOX, for games. `Case/Box`, `Manual` and `Inserts` all Yes is
  // what CIB means, so the keyword is earned by the data rather than added as a
  // garnish — and "CIB" is one of the highest-intent searches there is for a
  // used game. The accessory metafield finally pays for itself here.
  //
  // ⚠️ RETRO ONLY, and never silently. Ethan, 2026-08-28: "even if it has manual,
  // case/box, and inserts, in the gaming community would that always mean CIB?"
  // No — the term does not carry the same meaning on every platform:
  //
  //   • Retro (carts, PS1/PS2, Sega, GameCube, PC big box, TG16, handhelds):
  //     the box is scarce, CIB is the searched term and it carries a premium.
  //     150 of our rows. A loose cart fails Case/Box and is never stamped, which
  //     is why NES/SNES/N64 produced ZERO rows — we hold those loose.
  //   • Modern (PS4/PS5, Xbox One/Series, Switch): the case shipped with every
  //     copy so "complete in box" claims almost nothing, and MOST OF THOSE GAMES
  //     NEVER HAD A PRINTED MANUAL. A Manual:Yes there is a DLC code slip, an ad
  //     insert or a mis-tick — a claim in the title with nothing behind it, and
  //     an INAD return eBay decides against us. 106 rows, all cut.
  //
  // The platform is read from the trailing parenthetical the listing software
  // writes — "(Sony PlayStation 4, 2016)" — because a bare word match is unsafe:
  // "Switch" is a plausible substring of a game NAME, and 4 of 368 titles carry
  // the parenthetical with no year at all, so the year is not required.
  const MODERN_CONSOLE =
    /\b(playstation\s?[45]\b|ps\s?[45]\b|xbox\s+one|xbox\s+series|nintendo\s+switch|\bswitch\b)/i;
  const platformSaid = (t: string) => {
    const parens = [...t.matchAll(/\(([^)]*)\)/g)].map(m => m[1]);
    return parens.length ? parens[parens.length - 1] : t;
  };
  if (CIB_ENABLED && !brokenTitle && isGame && !/\b(cib|complete\s+in\s+box)\b/i.test(title)
      && !MODERN_CONSOLE.test(platformSaid(original))) {
    const yes = (k: string) => /^y(es)?$/i.test((extra?.specs?.[k] || "").trim());
    if (yes("Case/Box") && yes("Manual") && yes("Inserts")) {
      // Both spellings when they fit — buyers search "CIB" and "Complete In Box"
      // in roughly equal measure — and just the acronym when they do not.
      const room = tryAppend("CIB Complete In Box") || tryAppend("CIB");
      findings.push({
        code: "game-complete",
        says: `Shopify says this game has its case, manual and inserts — that is Complete In Box, and "CIB" is one of the highest-intent things a game buyer searches. The title does not say it.`
          + (room ? "" : ` There is no room for it without cutting something.`),
        // ⚠️ THE ONLY EDIT IN THIS FILE THAT MAKES A CLAIM ABOUT THE PHYSICAL
        // ITEM rather than about the words. Everything else is checkable from
        // the screen; this one is three ticks somebody made at intake standing
        // in for a collector's definition — and "Inserts: Yes" is a SINGLE box
        // covering the dust sleeve, poster, registration card and tray. If the
        // ticks are optimistic the buyer opens an INAD case and eBay finds for
        // them. So the reviewer confirms against the item, not against us.
        warn: "Confirm this one is actually CIB before approving — check the case, manual and all inserts are really with the game. These three ticks were made at intake, and \"Inserts\" is one box covering the sleeve, poster and card. If it is not complete, Deny.",
        severity: 1, fixable: room,
      });
    }
  }

  // --- the market half: words the comps agree on ---------------------------

  const compRows = (comps || []).slice(0, 25).map((c: any) => ({
    title: String(c?.title || ""),
    price: c?.price?.value ? String(c.price.value) : null,
    itemId: c?.itemId ? String(c.itemId) : null,
  })).filter(c => c.title);

  let basis = "rules";
  let confidence: string = findings.length ? "high" : "low";

  if (compRows.length >= 6) {
    basis = "category";
    // A word only counts if MOST of the market uses it. Below that it is one
    // seller's habit, and importing it is how a title starts sounding like
    // somebody else's listing.
    const mine = new Set(tokens(title));
    const freq = new Map<string, number>();
    for (const c of compRows) {
      for (const t of new Set(tokens(c.title))) {
        if (t.length < 3 || COMP_STOPWORDS.has(t) || mine.has(t)) continue;
        freq.set(t, (freq.get(t) || 0) + 1);
      }
    }
    // ⚠️ RETIRED, 2026-08-28. Superseded by lazy-title, which reads the
    // listing's OWN spec table: a value we already recorded beats a word other
    // sellers happen to share, it needs no eBay call, and it cannot import
    // somebody else's phrasing. The tally is kept because the comps themselves
    // are still shown on the row as evidence, and because a future check may want
    // it — but it no longer produces a finding, so `agreed` stays empty.
    const agreed: string[] = [];
    void freq;

    // ⚠️ SUPERSEDED AS THE PRIMARY "this title is thin" CHECK by lazy-title
    // below, which reads the listing's own spec table instead of other sellers'
    // wording. Kept because a word MOST of the category uses and we do not is
    // still worth offering — but it now only runs on a title that is already
    // strong, so it adds polish and never competes with a concrete missing spec.
    const room = EBAY_TITLE_MAX - title.length;
    if (agreed.length && room >= 12) {
      const add: string[] = [];
      let used = 0;
      for (const w of agreed) {
        if (used + w.length + 1 > room - 2) continue;
        add.push(titleWord(w)); used += w.length + 1;
      }
      if (add.length) {
        findings.push({
          code: "short-title",
          says: `The title uses ${original.length} of eBay's 80 characters. ${add.length === 1 ? "This word appears" : "These words appear"} in most live listings for the same kind of item and ${add.length === 1 ? "is" : "are"} missing here: ${add.join(", ")}.`,
          severity: 1, fixable: true,
        });
        title = `${title} ${add.join(" ")}`; fixable = true;
        confidence = "medium";
      }
    }
  } else if (comps === null) {
    // Said out loud rather than silently degrading to rules-only. A reader
    // seeing no market words should know whether the market was asked.
    basis = "rules";
  }

  // ======================= THE LAZY TITLE =================================
  // The check Ethan actually asked for: the listing already knows something
  // searchable and the title does not say it. The fix is never invented — it is
  // the value out of the spec table — so this is both the highest-precision and
  // the most actionable finding in the file.
  //
  // Thresholds are measured, not chosen (see TITLE_SPECS): under 60% strength
  // with two or more missing values that FIT and 12+ characters spare gives 6
  // findings across 831 OVL products, all six real. 734 of those products are at
  // 100% and are never touched, which is the "90%+ means leave it alone" rule
  // expressed as data rather than a character count.
  // ⚠️ NEVER APPEND WHEN THE LISTING CONTRADICTS ITSELF. "ANTEC 520W HIGH
  // CURRENT GAMER POWER SUPPLY" plus its spec Brand gave
  // "…POWER SUPPLY PowerSpec PS 650BSM" — a title carrying TWO brands and two
  // wattages, worse than the one it replaced. Where a spec-conflict has fired the
  // row already says the listing disagrees with itself, and the fix is to correct
  // one side by hand, not to bolt the other side on the end.
  // Which fields lazy-title has already spent, so the category check below
  // cannot propose the same value twice under a different sentence.
  const lazyUsed = new Set<string>();
  // ⚠️ NEVER APPEND A SPEC VALUE ONTO A NAME WE ARE MID-WAY THROUGH CORRECTING.
  // OVL's "Philips Shockbox … Speaker" got both rules at once and came out as
  // "Philips ShoqBox Wireless Portable Bluetooth Speaker Shockbox 7200 Black" —
  // the name fix corrected the spelling at the front while lazy-title appended
  // the Model field, which still carries the OLD spelling. One title, both
  // spellings, and it reads like nonsense.
  //
  // This is the same rule the convention check already obeys ("never stack a
  // convention on top of a repair"); lazy-title was the one append site without
  // it. The spec table is not a second opinion on a name the listing itself got
  // wrong — fix the name, let the next sweep add the detail.
  const conflicted = brokenTitle || findings.some(f => NAME_CODES.has(f.code));
  const strength = strengthOf(original, extra?.specs);
  if (!conflicted && strength && strength.pct < 60) {
    const room = EBAY_TITLE_MAX - title.length;
    const fits = strength.missing.filter(m => m.v.length + 1 <= room);
    if (fits.length >= 2 && room >= 12) {
      const added: string[] = [];
      for (const m of fits) {
        // ⚠️ THE SCREEN SIZE GOES AFTER THE MODEL HERE TOO. Two rules can add
        // this same fact — the dedicated one below, and this one when a SECOND
        // detail happens to be missing as well — and only one of them placed it.
        // So an iPhone 11 missing just its screen got "iPhone 11 6.1" 64GB…"
        // while an iPhone 15 Plus missing screen AND colour got them both bolted
        // on the end, past the part number. Same fact, same listing shape, two
        // different places, decided by whether an unrelated field was also
        // blank. (Ethan, 2026-09-04: "why is the screen size and color for this
        // one at the end and the one beneath it where it should be in the
        // middle?") Every title in the estate that already carries one puts it
        // after the model; tryPlace falls back to appending when there is no
        // model to anchor to, so this can only improve the position.
        //
        // ⚠️ AND THROUGH screenSizeText, for the same reason. That is what turns
        // a spec of `6.7` or `6.7 in` into `6.7"`. Appending m.v raw meant the
        // two rules could write the same measurement two different ways.
        const isScreen = m.k === "Screen Size";
        // See titleStatesScreen: a title with a different screen is a conflict.
        if (isScreen && titleStatesScreen(title)) continue;
        const text = isScreen ? (screenSizeText(m.v) || m.v) : m.v;
        const placed = isScreen
          ? tryPlace(text, String(extra?.specs?.["Model"] || "").trim())
          : m.k === "Color" ? tryPlaceColour(text)
            : tryAppend(text);
        if (placed) { added.push(`${m.k} ${text}`); lazyUsed.add(m.k); }
      }
      if (added.length) {
        findings.push({
          code: "lazy-title",
          says: `The title uses only ${strength.present} of the ${strength.total} searchable details this listing already records, and there are ${room} characters spare. Missing: ${added.join(", ")}. These are the words a buyer filters on, taken from the listing's own spec table — not invented.`,
          severity: 1, fixable: true,
        });
      }
    }
  }

  // ==================== THE SCREEN SIZE, ON ITS OWN =========================
  // The one field allowed to fire without the ratio. See SCREEN_SHELVES for the
  // measurement that earned it and for why monitors and laptops are in the gate
  // even though they are already clean.
  //
  // ⚠️ NOT ON A TITLE THAT IS ALREADY WRONG. Same house rule the convention
  // check obeys: a row with something WRONG with it gets that fixed and nothing
  // else, or the reviewer is reading a diff that repairs and polishes at once.
  // Polish can wait for the next sweep, when the title is sound.
  const shelf = `${collection} ${extra?.specs?.["Sub-Collection"] || ""}`.trim();
  const screenSpec = String(extra?.specs?.["Screen Size"] || "").trim();
  if (!brokenTitle && !findings.some(f => f.severity >= 2) && !lazyUsed.has("Screen Size")
      && screenSpec && !PLACEHOLDER.test(screenSpec)
      && SCREEN_SHELVES.test(shelf) && !SCREEN_NOT.test(shelf)
      && !screenSizePresent(title, screenSpec) && !titleStatesScreen(title)) {
    const text = screenSizeText(screenSpec);
    // After the model, which is where every title in the estate that already
    // carries one puts it. See tryPlace.
    if (text && tryPlace(text, String(extra?.specs?.["Model"] || "").trim())) {
      findings.push({
        code: "missing-screen-size",
        says: `This listing records a ${text} screen and the title does not say so. Screen size is one of the first things a buyer filters by, so a title without it is missing from those results entirely. The measurement is the listing's own — only the inch mark is ours.`,
        severity: 1, fixable: true,
      });
    }
  }

  // ============ THE DETAIL THIS KIND OF THING NORMALLY CARRIES =============
  // See learnConvention for why the corpus is our own storefront and not eBay.
  // This is the "comparable by type" check: not "copy these words" but "titles
  // for this kind of item name the GPU, and this one does not."
  //
  // ⚠️ AT MOST TWO, MOST-CONVENTIONAL FIRST. A title carrying five appended
  // fields is not a better title, and the reviewer stops reading a diff that
  // long. Whatever the category names most consistently gets the room.
  // ⚠️ NEVER STACK A CONVENTION ON TOP OF A REPAIR. WSP's "Canon EOS R100
  // 24.1MP Digital SLR DSLR Camera" had already been corrected to "Mirrorless
  // Camera" by the hardware-conflict rule; the convention check then appended
  // its Type field on the end and produced "…24.1MP Mirrorless Camera Digital
  // SLR DSLR Camera" — a suggestion worse than either fix alone. A row that
  // already has something WRONG with it gets that fixed and nothing else; the
  // polish can wait for the next sweep, when the title is sound.
  const beingRepaired = findings.some(f => f.severity >= 2);
  const convBucket = convention?.get(collection.trim().toLowerCase());
  if (CONV_ENABLED && !brokenTitle && !beingRepaired && convBucket
      && convBucket.n >= CONV_MIN_PRODUCTS && extra?.specs) {
    const gaps: { k: string; v: string; share: number }[] = [];
    for (const [k, c] of convBucket.keys) {
      if (c.has < CONV_MIN_PRODUCTS) continue;
      const share = c.inTitle / c.has;
      if (share < CONV_MIN_SHARE) continue;
      if (lazyUsed.has(k)) continue;
      if (CONV_NEVER.test(k.trim())) continue;
      const v = String(extra.specs[k] || "").trim();
      if (!titleWorthy(k, v, extra.specs)) continue;
      // Against the WORKING title, not the original — an earlier fix may have
      // added it already.
      if (valuePresent(title, v)) continue;
      // A value with no letters in it is a year or a bare measurement, and the
      // convention that produced it was about placement, not presence.
      if (!/[A-Za-z]/.test(v)) continue;
      if (convContradicts(title, v)) continue;
      if (!convWorthAdding(title, v)) continue;
      gaps.push({ k, v, share });
    }
    gaps.sort((a, b) => b.share - a.share);
    const added: string[] = [];
    for (const g of gaps.slice(0, 2)) {
      if (tryAppend(g.v)) {
        added.push(`${g.k} ${g.v} — ${Math.round(g.share * 100)}% of our ${collection} titles say it`);
      }
    }
    if (added.length) {
      findings.push({
        code: "missing-for-category",
        says: `Nearly every ${collection} listing we write names ${added.length === 1 ? "this detail" : "these details"} in the title, and this one does not: ${added.join("; ")}. The values come from this listing's own spec table — nothing is invented and no wording is copied from another seller.`,
        severity: 1, fixable: true,
      });
    }
  }

  // ⚠️ "THIS TITLE IS SHORT" WITH NOTHING TO ADD IS NOT A QUEUE ROW.
  // The first dry run put 16 of 44 rows on the queue saying only that, with no
  // suggestion — a fact the reviewer can read off the title themselves, padding
  // out a list whose whole value is that every row is worth acting on. So bare
  // headroom is only reported when the market half actually ran and still had
  // nothing to offer, which is a different and much rarer statement.
  //
  // The consequence, stated plainly: a rules-only sweep finds DEFECTS. Finding
  // the unused 28 characters an average title is carrying needs market=1.
  if (!findings.length && comps !== null && comps.length >= 6 && original.length <= 45
      && (!strength || strength.pct < 100)) {
    findings.push({
      code: "short-title",
      says: `The title uses only ${original.length} of eBay's 80 characters, and no word the live market agrees on is missing. There may still be room for the capacity, colour or condition buyers filter on.`,
      severity: 1, fixable: false,
    });
  }

  // THE LAST LINE OF DEFENCE AGAINST A LOSSY SUGGESTION. tryAppend keeps every
  // addition inside the cap, but a REPLACEMENT can still grow a title — "DSLR"
  // becoming "Mirrorless" adds six characters — so a title that was already near
  // 80 can end up over it. Truncating here would drop a real word to fit a fix,
  // so an over-length result withdraws the suggestion instead and leaves the
  // findings to be read. capTitle stays for the genuinely-too-long original,
  // where cutting is the only option there has ever been.
  composeDisputeRecommendations(findings, title);
  const tidy = title.replace(/\s+/g, " ").trim();
  const suggested = fixable && tidy.length <= EBAY_TITLE_MAX && tidy !== original
    ? tidy : null;
  return {
    findings, suggested, basis,
    confidence: findings.some(f => f.severity === 3) ? "high" : confidence,
    comps: compRows.slice(0, 8),
  };
}

// --- the sweep --------------------------------------------------------------

// Oldest-looked-at first, so repeated cron runs walk the whole estate instead of
// re-examining the same head of the list forever. A product with no review row
// has never been looked at and sorts first.
// ⚠️ TWO CLOCKS, AND THE MARKET PASS MUST USE ITS OWN.
// `swept_at` is stamped by the twice-daily rules-only cron on every row, so it
// says nothing about when eBay was last asked — ordering the market pass by it
// made it re-examine the SAME 120 rows every run while ~680 products per store
// were never asked about at all. `market_at` (migration 0068b) is the market's
// own clock, nulls first, so "run it again to walk further" is actually true.
// ⚠️ THE NAME PASS HAS A THIRD CLOCK, AND IT IS NOT A TIMESTAMP. `asked_title`
// stores the exact title the model was shown, prefixed by ASK_RECIPE. A listing
// needs asking when that stamp does not match the title it has now — which
// makes the ordering self-managing: a new listing has no stamp and sorts first,
// an edited title stops matching and comes back round, and an untouched listing
// is never asked about twice however often the sweep runs. It is also why
// bumping ASK_RECIPE re-asks the whole estate on its own.
async function candidatesFor(store: string, limit: number, byMarket = false,
                             byNames = false): Promise<Row[]> {
  // Paged, and ORDERED — an unordered paged read can repeat or skip rows
  // between pages, because Postgres makes no promise about row order without it.
  // ⚠️ ONLINE STORE *OR* eBAY (Ethan, 2026-12-02). This read used to take
  // online_published only, while listing_title_queue (0189) shows a finding for
  // a listing live on EITHER channel — so ~170 eBay-only listings (WSP had 60)
  // were never swept or name-checked at all, and the queue could never show
  // them anything. Same rule as the queue now: in stock, and live on the online
  // store or on eBay (ebay_live by SKU — and since a product is one title,
  // any of its SKUs being live on eBay brings the whole product in).
  const [allCat, liveSkus]: [any[], any[]] = await Promise.all([
    allRows(`ebay_catalog?store_code=eq.${store}&quantity=gt.0`
      + `&select=store_code,sku,product_id,title,price,quantity,online_published,product_created_at&order=sku`),
    allRows(`ebay_live?store_code=eq.${store}&select=sku&order=sku`),
  ]);
  const onEbay = new Set<string>(liveSkus.map((r: any) => r.sku));
  const liveProducts = new Set<string>(allCat.filter((c: any) => c.online_published || onEbay.has(c.sku))
    .map((c: any) => c.product_id));
  const cat = allCat.filter((c: any) => liveProducts.has(c.product_id));
  const seen: any[] = await allRows(
    `listing_title_reviews?store_code=eq.${store}`
    + `&select=product_id,swept_at,market_at,asked_at,asked_title,status,current_title`
    + (byNames ? `,findings` : "")
    + `&order=product_id`);
  const bySeen = new Map(seen.map(r => [r.product_id, r]));
  const scored = cat.map(c => {
    const s = bySeen.get(c.product_id);
    // A row whose title has CHANGED since we looked is new work again, whatever
    // it was decided last time — which is how a denial stops being permanent.
    const stale = s && s.current_title !== c.title;
    // The name pass asks a different question: not "how long since we looked"
    // but "has this exact title ever been shown to the model". Anything whose
    // stamp does not match is unasked, whenever it was last swept.
    // A v1 answer still stands unless it was a dispute — see ASK_RECIPE_V1.
    const keptV1 = s?.asked_title === `${ASK_RECIPE_V1}|${(c.title || "").trim()}`
      && !(s?.findings || []).some((f: any) => f?.code === "name-disputed");
    const unasked = byNames && s?.asked_title !== askedStamp(c.title || "") && !keptV1;
    const clock = byNames ? s?.asked_at : byMarket ? s?.market_at : s?.swept_at;
    // Never looked at, or looked at under a title that no longer exists: first.
    return { c, at: !s || stale || unasked || !clock ? 0 : Date.parse(clock) || 0,
             unasked: byNames ? !!unasked : true };
  });
  scored.sort((a, b) => a.at - b.at);
  // ⚠️ THE NAME PASS TAKES ONLY WHAT IT HAS NOT ASKED. Every other pass re-walks
  // the whole estate oldest-first, which is right for a free rules check and
  // wrong for a paid one: without this it would re-ask about the same 100
  // listings every morning and bill for an answer it already has.
  const pool = byNames ? scored.filter(s => s.unasked) : scored;
  // ⚠️ ONE PRODUCT CAN HOLD SEVERAL SKUs. ebay_catalog is keyed (store_code, sku)
  // and a multi-variant product contributes one row per variant, so without this
  // the upsert sends two rows with the same product_id and Postgres refuses the
  // whole batch: "ON CONFLICT DO UPDATE command cannot affect row a second
  // time". It killed WSP's save while the other four stores succeeded, which is
  // exactly how a bug like this hides.
  //
  // Deduping is also the CORRECT shape, not just a workaround: a title belongs
  // to the product, not the variant, so there is one decision to make however
  // many SKUs hang off it. The kept SKU is the first — it is what the row shows
  // somebody so they can find the unit, and any variant leads to the same
  // product page.
  const byProduct = new Map<string, typeof scored[number]>();
  for (const s of pool) if (!byProduct.has(s.c.product_id)) byProduct.set(s.c.product_id, s);
  return [...byProduct.values()].slice(0, limit).map(s => ({
    store_code: s.c.store_code, product_id: s.c.product_id, sku: s.c.sku,
    title: s.c.title || "", product_handle: null,
    price: s.c.price == null ? null : Number(s.c.price),
    quantity: s.c.quantity || 0,
    listed_at: s.c.product_created_at || null,
  }));
}

// ⚠️ A CHECKOUT LISTING IS EXEMPT (Ethan, 2026-12-05, WSP MO02-2621A-CheckOut,
// "This is checkout and should not appear in this tool"). The AT&T / Bad IMEI
// note itself names Checkout as where those phones are supposed to go, and a
// checkout listing carries those words on purpose. PayMore marks one by the SKU
// ending in -CheckOut.
function isCheckoutSku(sku: string | null | undefined): boolean {
  return /[-_ ]check-?out$/i.test(String(sku || "").trim());
}

// ⚠️ BAD BATTERY MEANS BROKEN (Ethan, 2026-12-05, OVL KS01-KS01-5457B-E3 "AT&T
// Apple iPhone XS Max … A1921 BAD IMEI BATT": "since it is broken with a bad
// batt, we probably need to add in Broken at the front"). The original title
// already said BATT; the rule took out AT&T and Bad IMEI and left a bare BATT with
// no word saying what is wrong. PayMore's own note says Bad Battery devices are
// broken. So when a restricted-word fix leaves a battery tag (BATT / Bad Batt) or
// removed "Bad Battery", and no Broken/Parts/Damaged word is at the front, the
// suggestion starts with "Broken". Only runs where the restricted rule already did.
const BROKEN_WORD = /(?<![A-Za-z0-9])(?:broken|for\s+parts|parts|damaged)(?![A-Za-z0-9])/i;
function withBrokenForBattery(title: string, hits: { label: string }[]): string {
  if (!title) return title;
  const bad = hits.some(h => h.label === "Bad Battery");
  if (!bad && !/(?<![A-Za-z0-9])batt(?![A-Za-z0-9])/i.test(title)) return title;
  if (BROKEN_WORD.test(title)) return title;
  const next = `Broken ${title}`;
  return next.length <= 80 ? next : title;
}

// ======================= LISTING FACTS (Functionality text) =================
// docs/plans/listing-facts.md, slice 1 (Ethan, 2026-12-05). A fact is what the
// listing's OWN Functionality condition text says in so many words — read by
// code, no model, no cost. "Stated" only: anything ambiguous writes NOTHING
// (null is always safe), and a percentage is never a fact — "battery health 82%"
// is something a buyer wants in a title, not what makes a phone broken.
//
// ⚠️ THIS BLOCK IS IDENTICAL IN listing-details AND listing-titles (the two
// functions that write facts); scripts/listing-facts-check.js fails if the copies
// drift. Edit both together.
type FuncFact = { fact: "battery" | "power" | "locked"; value: "bad" | "ok"; evidence: string };
const FACT_RULES: { fact: FuncFact["fact"]; value: FuncFact["value"]; re: RegExp }[] = [
  { fact: "battery", value: "bad", re: /\b(?:bad|dead|weak|failing|swollen|bloated)\s+batt(?:ery)?\b/gi },
  { fact: "battery", value: "bad", re: /\bbatt(?:ery)?\s+(?:is\s+|has\s+|was\s+)?(?:bad|dead|weak|failing|swollen|bloated)\b/gi },
  { fact: "battery", value: "bad", re: /\bbatt(?:ery)?\s+(?:needs?|requires?)\s+(?:to be\s+)?replac\w*/gi },
  { fact: "battery", value: "bad", re: /\b(?:needs?|requires?)\s+(?:a\s+)?(?:new\s+)?batt(?:ery)?\s+replac\w*/gi },
  { fact: "battery", value: "bad", re: /\bneeds?\s+a\s+new\s+batt(?:ery)?\b/gi },
  { fact: "battery", value: "bad", re: /\b(?:won'?t|will not|does(?:n'?t| not)|cannot|can'?t)\s+hold\s+(?:a\s+)?charge\b/gi },
  { fact: "power", value: "bad", re: /\bno\s+power\b(?!\s+(?:button|issue|problem|loss))/gi },
  { fact: "power", value: "bad", re: /\b(?:won'?t|will not|does(?:n'?t| not)|cannot|can'?t)\s+(?:power|turn)\s+on\b/gi },
  { fact: "locked", value: "bad", re: /\b(?:icloud|activation|google|frp|passcode|mdm|knox)\s+lock(?:ed)?\b/gi },
  { fact: "battery", value: "ok", re: /\b(?:good|great|excellent|healthy|strong)\s+batt(?:ery)?\b/gi },
  { fact: "battery", value: "ok", re: /\bbatt(?:ery)?\s+(?:is\s+)?(?:good|fine|great|excellent|healthy)\b/gi },
];
const FACT_NEG = /(?:\bno|\bnot|\bwithout|\bnever|n't)\s+(?:a\s+|any\s+|\w+\s+)?$/i;
function functionalityFacts(text: string | null | undefined): FuncFact[] {
  const t = String(text || "").replace(/\s+/g, " ").trim();
  if (!t) return [];
  const out: FuncFact[] = [];
  for (const r of FACT_RULES) {
    if (out.some(o => o.fact === r.fact && (o.value === r.value || (r.value === "ok" && o.value === "bad")))) continue;
    r.re.lastIndex = 0;
    let m: RegExpExecArray | null;
    while ((m = r.re.exec(t))) {
      const before = t.slice(Math.max(0, m.index - 24), m.index);
      const after = t.slice(m.index + m[0].length, m.index + m[0].length + 24);
      if (FACT_NEG.test(before)) continue;
      if (r.fact === "locked" && /^\s*(?:removed|off|cleared|free|disabled)/i.test(after)) continue;
      out.push({ fact: r.fact, value: r.value, evidence: t.slice(Math.max(0, m.index - 30), Math.min(t.length, m.index + m[0].length + 30)).trim() });
      break;
    }
  }
  return out;
}
// A changed text must drop what was read from it: compared on read, never trusted stale.
function factsTextHash(s: string): string {
  let h = 5381;
  for (let i = 0; i < s.length; i++) h = ((h * 33) ^ s.charCodeAt(i)) >>> 0;
  return h.toString(36) + "-" + s.length.toString(36);
}

// ⚠️ A FUNCTIONALITY TEXT THAT CONTRADICTS ITSELF IS NOT A FACT (Ethan, 2026-12-05, LEE Peavey
// DM 112 PA speaker MO01-6404A-E10: "does not power on, so I'm unable to fully test" followed by
// "the audio is fully functional"; then "anything that says something and then says something
// else that immediately contradicts it should be a flag"). One of the two statements is wrong
// and nothing here can tell which, so a Broken title built on either would be a guess.
// Stated only, two shapes:
//   1. the unit "does not power on / has no power" AND the text says something is fully
//      functional / works fine anywhere else (a dead unit cannot have a working part);
//   2. ONE part (battery, screen, camera, speaker …) called both working and not working,
//      clause by clause ("The camera works." … "The camera does not work.").
// A bad BATTERY beside a working DISPLAY is two parts and is not a contradiction. Used by the
// title rule (no Broken suggestion built from a text that contradicts itself) and the Details
// check (the store settles the text; the title follows on the re-check). Identical in
// listing-titles and listing-details.
const CONTRA_WORKS = /\b(?:fully\s+functional|(?:works?|working|functions?)\s+(?:great|fine|perfectly|well|properly|correctly)|(?:is|are)\s+(?:fully\s+)?(?:functional|working))\b/i;
const CONTRA_PARTS = /\b(batter(?:y|ies)|screen|display|touch(?:\s*screen)?|camera|speakers?|audio|sound|microphone|mic|charging\s+port|charger\s+port|port|wi-?fi|bluetooth|buttons?|keyboard|trackpad|fingerprint|face\s*id|cellular|signal|hinge)\b/i;
const CONTRA_BAD = /\b(?:not\s+work(?:ing)?|(?:does(?:n'?t| not)|do(?:n'?t| not)|did(?:n'?t| not))\s+(?:work|function|turn\s+on|power\s+on|charge)|(?:won'?t|will\s+not|cannot|can'?t)\s+(?:work|function|turn\s+on|power\s+on|charge)|stopped\s+working|dead|broken|fails?|failed|failing|no\s+(?:sound|display|signal|power|picture)|bad|defective|inoperable)\b/i;
const CONTRA_OK = /\b(?:works?|working|functions?|functional|functioning|good|fine|great|excellent|perfect(?:ly)?|no\s+(?:issues?|problems?))\b/i;
function functionalityContradicts(text: string | null | undefined): string | null {
  const t = String(text || "").replace(/\s+/g, " ").trim();
  if (!t) return null;
  const off = functionalityFacts(t).find(f => f.fact === "power" && f.value === "bad");
  if (off) {
    const w = CONTRA_WORKS.exec(t);
    if (w) return off.evidence + " … " + t.slice(Math.max(0, w.index - 20), Math.min(t.length, w.index + w[0].length + 20)).trim();
  }
  const seen: Record<string, { bad?: string; ok?: string }> = {};
  for (const raw of t.split(/[.;!?]|\bbut\b|\bhowever\b/i)) {
    const c = raw.trim();
    const part = CONTRA_PARTS.exec(c);
    if (!c || !part) continue;
    const key = part[1].toLowerCase().replace(/ies$/, "y").replace(/s$/, "").replace(/^(display|screen|touch.*)$/, "screen").replace(/^(audio|sound|speaker|microphone|mic)$/, "audio");
    const noNotBad = c.replace(/\b(?:not|never|isn'?t|no)\s+(?:a\s+)?bad\b/gi, "good");
    const slot = seen[key] || (seen[key] = {});
    if (CONTRA_BAD.test(noNotBad)) slot.bad = slot.bad || c;
    else if (CONTRA_OK.test(noNotBad) && !/\b(?:not|never|isn'?t|aren'?t|no)\s+\w*\s*(?:work|function|good|fine)/i.test(noNotBad)) slot.ok = slot.ok || c;
    if (slot.bad && slot.ok) return slot.ok + " … " + slot.bad;
  }
  return null;
}

// ⚠️ PHOTO READS (Listing Facts slice 2). The Details check pays to look at the
// photos; where it found a value that differs from the listing, it wrote it down
// (read:<Field>, value = what the photo shows). This is how the title tool uses
// that instead of its own paid tiebreak — which is switched off while Details
// has taken over (DETAILS_ON), leaving a knowledge-only verdict with no photo
// evidence at all (the Maplewood PS4, the Watch SE, the Lenovo).
//
//   the photo read equals OUR correction  -> "ours": settled by the photo, so the
//                                            existing photo guards decide (a 6/9 or
//                                            usable-memory read is still dropped)
//   the photo read equals the TITLE's text -> "listing": the title is right and our
//                                            knowledge was not; nothing reported
//   both, or neither                       -> nothing; the verdict stands as it was
// A read counts only while the title is the one it was read against (the hash).
type PhotoRead = { fact: string; value: string; evidence: string; source: string; content_hash: string };
function photoAnswerFromFacts(wrong: string, right: string, reads: PhotoRead[] | undefined, title: string) {
  const sq = (x: string) => String(x || "").toLowerCase().replace(/[^a-z0-9]/g, "");
  const w = sq(wrong), r = sq(right), th = factsTextHash(title);
  // A read matches a target when it CONTAINS it (whole or part of a longer value);
  // never the reverse, or "PlayStation 4" would match inside "PlayStation 4 Pro".
  // When it contains both the correction and the title's words, the longer, more
  // specific one is what the photo shows ("PlayStation 4 Pro" over "PlayStation 4").
  const hit = (v: string, t: string) => t.length >= 4 && v.includes(t);
  let ours: PhotoRead | null = null, listing: PhotoRead | null = null;
  for (const x of reads || []) {
    if (x.content_hash !== th || !x.fact.startsWith("read:")) continue;
    const v = sq(x.value), forOurs = hit(v, r), forListing = hit(v, w);
    if (forOurs && forListing && r.length === w.length) continue;
    const winsOurs = forOurs && (!forListing || r.length > w.length);
    const winsListing = forListing && (!forOurs || w.length > r.length);
    if (winsOurs && !ours) ours = x;
    else if (winsListing && !listing) listing = x;
  }
  if (ours && !listing) return { answer: "ours" as const, photo: Number(String(ours.source).replace(/\D/g, "")) || undefined, seen: ours.evidence };
  if (listing && !ours) return { answer: "listing" as const, photo: Number(String(listing.source).replace(/\D/g, "")) || undefined, seen: listing.evidence };
  return null;
}
async function loadPhotoReads(store: string): Promise<Record<string, PhotoRead[]>> {
  const rows = await allRows(`listing_facts?store_code=eq.${encodeURIComponent(store)}&fact=like.read%3A*`
    + "&select=product_id,fact,value,evidence,source,content_hash&order=product_id.asc,fact.asc,source.asc");
  const by: Record<string, PhotoRead[]> = {};
  for (const r of rows) (by[r.product_id] ||= []).push(r);
  return by;
}

// The Functionality section of a description: the text after "Functionality
// condition:" up to the next heading. The same reading listing-details does
// (condText there); null when the section is not there at all.
function functionalityText(html: string): string | null {
  const i = html.search(/Functionality condition:/i);
  if (i < 0) return null;
  const after = html.slice(i), close = after.indexOf("</h2>");
  if (close < 0) return "";
  const rest = after.slice(close + 5), end = rest.search(/<h2|<\/div>\s*$/i);
  return stripTags(end >= 0 ? rest.slice(0, end) : rest);
}
// Replace what this source wrote for a batch of products, then write what each
// text says now. Best-effort: the sweep never fails over it.
async function saveFactsFor(store: string, ids: string[], extras: Record<string, Extra>) {
  try {
    for (const pid of ids) {
      const text = extras[pid]?.functionality ?? null;
      const q = `store_code=eq.${encodeURIComponent(store)}&product_id=eq.${encodeURIComponent(pid)}&source=eq.functionality-text`;
      await sb(`listing_facts?${q}`, { method: "DELETE" });
      const facts = functionalityFacts(text);
      if (!facts.length) continue;
      const hash = factsTextHash(String(text || ""));
      await sb("listing_facts", { method: "POST", headers: { Prefer: "return=minimal" },
        body: JSON.stringify(facts.map(f => ({ store_code: store, product_id: pid, fact: f.fact, source: "functionality-text",
          value: f.value, evidence: f.evidence, confidence: "stated", content_hash: hash }))) });
    }
  } catch (e) { console.error("listing_facts write failed (the sweep itself is fine):", String(e)); }
}

// ======================= OUT-OF-STOCK RESTRICTED WORDS ======================
// Ethan, 2026-12-05: "PayMore/eBay … take those listings out of stock when they
// aren't sold or anything until we can fix it … add the rule to search for out of
// stock restricted words listings so we can fix those."
//
// THE TITLE CHECK ONLY EVER READS IN-STOCK LISTINGS (ebay_catalog holds what is
// for sale; a pulled listing drops out of it), so a listing PayMore has already
// pulled is invisible to every other pass here. This pass goes to Shopify for
// them: ACTIVE products at zero stock whose title carries a restricted word or an
// XXX model, updated in the last 60 days.
//
// ⚠️ "ZERO STOCK" IS MOSTLY "SOLD". 1,716 products across the five stores had
// zero stock and a restricted word on 2026-12-05; nearly all were simply sold
// (903 were last touched on 09-17 and 716 on 08-03, bulk edits that say nothing
// about when anything was pulled). The only evidence there is for "pulled, not
// sold" is the ABSENCE of an order for the SKU, and Shopify's order history stops
// at 60 days — so this looks back 60 days and no further, and drops anything with
// an order. What is left is a SHORTLIST ("no sale found"), not proof. 17 of 61 on
// the first run.
//
// What it does with a listing it keeps: runs the ordinary title rules on it
// (rules only, free), saves a queue row flagged out_of_stock, and the queue view
// (0234) shows it with a ready "Use This Title" like any other. Old listings go
// to the DM's backfill (goesToBackfill), newer ones to the store. A row whose title
// has since been fixed — or that sold, or came back in stock — is closed.
const OOS_DAYS = 60;
function titleHasRestricted(title: string): boolean {
  return RESTRICTED_WORDS.some(w => { w.re.lastIndex = 0; return w.re.test(title); })
    || /(?<![A-Za-z0-9])[A-Za-z0-9][A-Za-z0-9-]*XXX(?![A-Za-z0-9])/i.test(title);
}
async function oosGql(shop: string, token: string, query: string, variables?: unknown) {
  for (let i = 0; ; i++) {
    try { return await shopifyGql(shop, token, query, variables); }
    catch (e) {
      // Throttling comes back as a 200 with errors (see shopifyGql); wait it out.
      if (i >= 4 || !String(e).includes("THROTTLED")) throw e;
      await new Promise(r => setTimeout(r, 2000 * (i + 1)));
    }
  }
}
async function oosSweep(store: string, save: boolean) {
  const { shop, token } = await shopFor(store);
  const sinceMs = Date.now() - OOS_DAYS * 86400e3;
  const day = new Date(sinceMs).toISOString().slice(0, 10);
  const found = new Map<string, any>();
  // Every active zero-stock product touched in the window, checked locally.
  // ⚠️ NOT a title search: Shopify's `title:*xxx*` only matches from the start
  // of a word, so it missed "17-CP2XXX" (BAL laptop, 2026-12-05) while finding
  // nothing wrong. ~1,400 products a store, six pages of 250.
  {
    let after: string | null = null;
    for (let page = 0; page < 40; page++) {
      const d: any = await oosGql(shop, token, `query($q:String!,$a:String){products(first:250,after:$a,query:$q){
          pageInfo{hasNextPage endCursor}
          nodes{id title handle status totalInventory createdAt updatedAt variants(first:1){nodes{sku price}}}}}`,
        { q: `status:active inventory_total:<=0 updated_at:>=${day}`, a: after });
      for (const p of d.products.nodes) {
        if (p.status === "ACTIVE" && Number(p.totalInventory) <= 0 && titleHasRestricted(p.title || "")) found.set(p.id, p);
      }
      if (!d.products.pageInfo.hasNextPage) break;
      after = d.products.pageInfo.endCursor;
    }
  }
  // No order for the SKU in the window → "no sale found".
  const keep: Row[] = [];
  let sold = 0;
  for (const p of found.values()) {
    const v = p.variants?.nodes?.[0] || {};
    const sku = String(v.sku || "");
    if (!sku) continue;
    const o: any = await oosGql(shop, token, `query($q:String!){orders(first:1,query:$q){nodes{name}}}`,
      { q: `sku:${sku} created_at:>=${day}` });
    if (o.orders.nodes.length) { sold++; continue; }
    keep.push({ store_code: store, product_id: p.id, sku, title: String(p.title || ""),
      product_handle: p.handle || null, price: v.price == null ? null : Number(v.price),
      quantity: 0, listed_at: p.createdAt || null, outOfStock: true });
  }
  let queued = 0;
  if (save && keep.length) {
    const res: any = await sweep(store, keep.length, false, true, false, false, keep, null);
    queued = res?.queued ?? 0;
  }
  // Close what is no longer true: fixed, sold, restocked, or no longer found.
  let closed = 0;
  if (save) {
    const live = new Set(keep.map(k => k.product_id));
    const open: any[] = await rows(
      `listing_title_reviews?store_code=eq.${store}&out_of_stock=is.true&status=eq.open&select=product_id`);
    for (const r of open) {
      if (live.has(r.product_id)) continue;
      await sb(`listing_title_reviews?store_code=eq.${store}&product_id=eq.${encodeURIComponent(r.product_id)}`, {
        method: "PATCH", headers: { Prefer: "return=minimal" }, body: JSON.stringify({ status: "clean" }) });
      closed++;
    }
  }
  return { store, withRestrictedWord: found.size, soldInWindow: sold, noSaleFound: keep.length, queued, closed,
    titles: keep.map(k => ({ sku: k.sku, title: k.title })) };
}

async function sweep(store: string, limit: number, wantMarket: boolean, save: boolean,
                     wantNames = false, wantLlm = false, only: Row[] | null = null, by: string | null = null) {
  // `only`: exactly these rows (the store's Recheck It, 2026-12-01) instead of
  // the oldest-first walk.
  const cands = only || await candidatesFor(store, limit, wantMarket, wantLlm);
  if (!cands.length) return { store, examined: 0, queued: 0, rows: [] as any[] };
  // ONE stamp for the whole run. Stamping per row made the findings batch land a
  // few milliseconds before the clean batch, so the next run's "least recently
  // swept" ordering put the queue back at the head of the list every time.
  const stampedAt = new Date().toISOString();
  // ⚠️ ONE STAFF READ PER SWEEP. The index is built once and handed to every
  // row; looking a tag up per product would be a query per listing for a value
  // that changes when somebody is hired.
  const staff: any[] = await rows("users?select=name,role,store").catch(() => []);
  const listerIx = listerIndex(staff || []);

  // What eBay is showing right now, for the drift finding. One read, not one per
  // item; ebay_live is keyed (store_code, sku) exactly as ebay_catalog is.
  const live: any[] = await rows(
    `ebay_live?store_code=eq.${store}&select=sku,title,item_id,seen_at`);
  const liveBy = new Map(live.map(r => [r.sku, r]));
  // Every title this tool has applied in this store, newest first, so the drift
  // finding can recognise its own handiwork. One read for the store, not one
  // per row.
  const moveRows: any[] = await allRows(
    `listing_title_moves?store_code=eq.${store}`
    + `&select=product_id,after_title,applied_at&order=applied_at.desc`);
  const moveBy = new Map<string, any>();
  for (const m of moveRows) if (!moveBy.has(m.product_id)) moveBy.set(m.product_id, m);
  // What the LAST sweep concluded, so a rules-only run can carry the market's
  // half forward instead of stamping over it. Keyed by product_id, and only
  // trusted while current_title still matches.
  const priorRows: any[] = await allRows(
    `listing_title_reviews?store_code=eq.${store}`
    + `&select=product_id,current_title,suggested_title,findings,basis,confidence,comps,severity`
    + `,asked_title,asked_at,status,ebay_title,decided_at,backfill,out_of_stock,returned_at`
    + `&order=product_id`);
  const prior = new Map(priorRows.map(r => [r.product_id, r]));

  // ⚠️ EVERY OBJECT IN A POSTGREST BULK UPSERT MUST CARRY THE SAME KEYS — a
  // mixed batch is refused outright with "All object keys must match", which
  // would kill the whole save, not the one row. So on a name pass every row gets
  // both columns: the new stamp if the model answered for it, and otherwise the
  // stamp it already had, so a failed batch neither wipes an old answer nor
  // claims a new one. On any other pass the keys are absent entirely, which
  // leaves the stored values alone.
  const askedCols = (productId: string, title: string) => {
    if (!wantLlm) return {};
    // A dispute whose photos were not looked at this run is not finished: it
    // keeps the old stamp so the next run asks again, and looks.
    if (nameBy[productId] && !photoDeferred.has(productId)) {
      return { asked_title: askedStamp(title), asked_at: stampedAt };
    }
    const p = prior.get(productId);
    return { asked_title: p?.asked_title ?? null, asked_at: p?.asked_at ?? null };
  };

  // ⚠️ A DENIAL HAS TO SURVIVE THE NEXT SWEEP, OR IT IS NOT A DECISION.
  // The rules cron re-walks the whole estate twice a day and the upsert wrote
  // status:"open" unconditionally, so every Deny came back within hours — a
  // reviewer's afternoon undone by a cron. candidatesFor already documents the
  // rule this restores: "a row whose title has CHANGED since we looked is new
  // work again, whatever it was decided last time".
  //
  // What makes it new work again, precisely:
  //   * the Shopify title changed — it is a different title, never decided
  //   * for a drift finding, the EBAY title changed — the disagreement the
  //     reviewer looked at is not the disagreement we have now
  //   * a finding code appeared that was not on the row when it was denied —
  //     they dismissed what they were shown, not everything we might ever find
  // Anything else keeps the decision, and decided_by/at/note are untouched
  // because the upsert does not carry those columns.
  const deniedStill = (productId: string, title: string, ebayTitle: string | null,
                       codes: string[]): boolean => {
    const p = prior.get(productId);
    if (!p || p.status !== "denied") return false;
    if (p.current_title !== title) return false;
    // ⚠️ THE THREE NAME CODES ARE ONE QUESTION. BAL's Anker Prime dock
    // (MO04-2540A-R4R2): Justin dismissed a name finding on 2026-12-02 with
    // "A83B5 is the MPN for this product". Two days later the same unchanged
    // title came back as name-disputed — a different code for the same "is the
    // model in this title right?" — so "a code appeared that was not on the row"
    // reopened it, a label misread "A2X06" went to the store, and the store
    // retitled a correct listing. A dismissal with a note says the NAME is
    // right; the model rewording its doubt (garbled → wrong → disputed) is not
    // new work. Only a title change, or a non-name code, reopens it.
    const family = (c: string) => NAME_CODES.has(c) ? "name" : c;
    const priorCodes = new Set((p.findings || []).map((f: any) => family(String(f?.code || ""))));
    // Note the test is on the drift we have NOW, not the drift it had then: a
    // listing whose eBay copy has since CAUGHT UP has lost its drift finding,
    // and nothing new has happened for a reviewer to look at.
    if ((codes.includes("title-drift") || codes.includes("ebay-not-synced"))
        && String(p.ebay_title ?? "") !== String(ebayTitle ?? "")) {
      return false;
    }
    return codes.every(c => priorCodes.has(family(c)));
  };

  // Our OWN live eBay item ids, for the model check's corpus exclusion. Every
  // active listing on the shared account is in here whoever put it there, which
  // is exactly what is needed — an MC copy of our product is no more evidence
  // that a model exists than our own listing is.
  const ownIds = new Set<string>(live.map(r => String(r.item_id || "")).filter(Boolean));

  // The stored category per listing, which is what keeps comp sampling inside
  // the right leaf. Absent for anything never uploaded through SPEEKS Connect,
  // and in that case the market half is skipped rather than sampled blind.
  const listed: any[] = await rows(
    `ebay_listings?store_code=eq.${store}&select=sku,category_id,category_name`);
  const catBy = new Map(listed.map(r => [r.sku, r]));

  let extras: Record<string, Extra> = {};
  let extrasNote: string | null = null;
  try {
    const { shop, token } = await shopFor(store);
    extras = await extrasFor(shop, token, cands.map(c => c.product_id));
  } catch (e) {
    // Bundle detection is a nice-to-have; a Shopify hiccup must not stop the
    // correctness findings, which need nothing but the title.
    extrasNote = `Shopify extras unavailable: ${String(e).slice(0, 160)}`;
  }

  // ===================== THE NAME PASS ====================================
  // Runs BEFORE the per-row loop so the whole page goes out in a few parallel
  // requests instead of one round trip per listing — 100 listings in roughly one
  // round trip's latency, which is what keeps this inside the 150s wall.
  const nameBy: Record<string, NameVerdict> = {};
  const nameUnverified: { sku: string; title: string; claimed: string; correction: string }[] = [];
  let nameNote: string | null = null;
  let nameUsage = { input: 0, output: 0, asked: 0, batches: 0 };
  if (wantLlm) {
    const apiKey = Deno.env.get("ANTHROPIC_API_KEY");
    if (!apiKey) {
      // Plain English, and it names who fixes it — the house rule for anything
      // alert-shaped. A missing key must never read as "no bad names found".
      nameNote = "ANTHROPIC_API_KEY is not set on this project, so no titles were "
        + "checked for mangled product names. Nothing is wrong with the listings; "
        + "the check did not run. Claude fixes this by setting the key.";
    } else {
      const client = new Anthropic({ apiKey });
      const items = cands.map(c => ({
        id: c.product_id,
        title: c.title,
        brand: String(extras[c.product_id]?.specs?.["Brand"] || "").trim(),
        model: String(extras[c.product_id]?.specs?.["Model"] || "").trim(),
        shelf: [extras[c.product_id]?.specs?.["Collection"],
                extras[c.product_id]?.specs?.["Sub-Collection"]]
          .filter(Boolean).join(" / "),
        fields: nameCheckFields(extras[c.product_id]?.specs),
      }));
      const batches: typeof items[] = [];
      for (let i = 0; i < items.length; i += NAME_BATCH) batches.push(items.slice(i, i + NAME_BATCH));
      const failed: string[] = [];
      for (let i = 0; i < batches.length; i += NAME_CONCURRENCY) {
        const wave = batches.slice(i, i + NAME_CONCURRENCY);
        const settled = await Promise.allSettled(
          wave.map(b => checkNamesBatch(client, b).then(r => ({ r, n: b.length }))));
        for (const s of settled) {
          if (s.status === "fulfilled") {
            Object.assign(nameBy, s.value.r.verdicts);
            nameUsage.asked += s.value.n;
            nameUsage.batches += 1;
            nameUsage.input += s.value.r.input;
            nameUsage.output += s.value.r.output;
          } else {
            // ⚠️ A FAILED BATCH IS NOT A CLEAN BATCH. Its listings keep no stamp,
            // so the next run picks them up again rather than recording silence
            // as an all-clear.
            failed.push(String(s.reason).slice(0, 120));
          }
        }
      }
      if (failed.length) {
        nameNote = `${failed.length} of ${batches.length} name-check batches failed and `
          + `those listings were left unasked, so the next run will pick them up. `
          + `First error: ${failed[0]}`;
      }
    }
  }

  // Which model tokens the market has heard of. Cached across the whole sweep —
  // the same brand and model recur, and this is the expensive call.
  const modelSeen: Record<string, { real: boolean | null; example: string | null }> = {};
  const brandSeen: Record<string, boolean> = {};
  let browse: Browse = async () => null;
  let marketNote: string | null = null;
  if (wantMarket) {
    browse = await browseFor(store);
    const control = await browse("laptop", undefined, 1);
    if (control === null) {
      marketNote = "eBay Browse did not answer, so nothing here used market data.";
      browse = async () => null;
    }
  }

  // ⚠️ LEARNED FROM THE WHOLE RUN, BEFORE ANY ROW IS JUDGED. The convention is
  // a fact about a COLLECTION, so it needs every product in it — which is why
  // the default sweep limit covers a whole store. A small `limit` gives a
  // convention learned from a slice, and the thresholds (8 products, 8 with the
  // field) are what stop that slice inventing a house style from three items.
  const convention = learnConvention(cands, extras);

  // ===================== A MODEL NUMBER THE TITLE CONTRADICTS (no model call) =====
  // MPL's Apple Watch SE (MO03-1819A-E3): "SE 2nd Gen … A2352". Apple's own numbers:
  // A2351/A2352 are the SE 1st generation (40/44mm GPS); the 2nd generation is
  // A2722/A2723 (GPS) and A2726/A2727 (cellular). The name check flagged it once,
  // then answered "fine" on the next run (a model's answer moves; Ethan, 2026-12-05:
  // "that watch one should be able to be fixed automatically because a picture shows
  // the correct model number"). A printed model number is not a matter of opinion, so
  // this is a verdict made by code — it never asks, never costs, never changes its
  // mind — and it then goes through the same analyse path as any name correction, so
  // the Model field that repeats "2nd Gen" is corrected with the title.
  for (const c of cands) {
    const m = /\b(?:watch\s+)?se\s+(?:2nd|second)\s+gen(?:eration)?\b/i.exec(c.title || "");
    if (!m || !/\bA235[12]\b/i.test(c.title || "")) continue;
    const prev = nameBy[c.product_id];
    if (prev && prev.verdict !== "ok") continue;
    nameBy[c.product_id] = { verdict: "wrong", wrong_text: m[0], correct_text: m[0].replace(/\b(?:2nd|second)\s+gen(?:eration)?\b/i, "1st Gen"),
      why: "A2351 and A2352 are the Apple Watch SE 1st generation's model numbers; the 2nd generation is A2722 / A2723 / A2726 / A2727." };
  }

  // ===================== PHOTO READS FROM THE DETAILS CHECK ================
  // See photoAnswerFromFacts. Free (one read of listing_facts), and it runs BEFORE
  // the paid tiebreak so a row a stored read already settles never pays for one.
  if (Object.keys(nameBy).length) {
    try {
      const reads = await loadPhotoReads(store);
      for (const c of cands) {
        const nv = nameBy[c.product_id];
        if (!nv || nv.verdict === "ok" || nv.photo || nv.source === "label") continue;
        const a = photoAnswerFromFacts(String(nv.wrong_text || ""), String(nv.correct_text || ""), reads[c.product_id], c.title);
        if (a) nv.photo = a;
      }
    } catch (e) { console.error("listing_facts photo read failed (the sweep itself is fine):", String(e)); }
  }

  // ===================== THE PHOTO TIEBREAK (see PHOTO_SYSTEM) ==============
  // Which name verdicts would end up name-disputed is decided by analyse itself,
  // asked here with nothing but the listing — the same block the per-row loop
  // will run, so the two cannot disagree about which rows are disputes. The
  // answer is attached to the verdict, and the loop's analyse reads it.
  const photoDeferred = new Set<string>();
  const photoUsage = { looked: 0, input: 0, output: 0, ours: 0, listing: 0, other: 0,
                       cannotTell: 0, noPhotos: 0, deferred: 0, failed: [] as string[] };
  if (wantLlm && Object.values(nameBy).some(v => v?.verdict !== "ok")) {
    const disputed = cands.filter(c => {
      const nv = nameBy[c.product_id];
      if (!nv || nv.verdict === "ok") return false;
      const a = analyse({ ...c, wantNames }, extras[c.product_id], null, null, null, null,
                        convention, nv);
      return a.findings.some(f => f.code === "name-disputed");
    });
    const now = DETAILS_TAKES_OVER() ? [] : disputed.slice(0, PHOTO_MAX);
    // ⚠️ OVER THE CAP IS NOT "NO PHOTOS". Those rows keep their old stamp (see
    // askedCols), so tomorrow asks about them again and looks this time.
    // ⚠️ NOT WHILE THE DETAILS CHECK HAS TAKEN OVER (2026-12-02): no look will
    // ever come, so a held-back row kept no stamp and was re-asked (and billed)
    // every night for good — 95 titles found that way on 12-02. The name
    // verdict stands as it is; the Details check reads the photos instead.
    if (!DETAILS_TAKES_OVER()) for (const c of disputed.slice(PHOTO_MAX)) photoDeferred.add(c.product_id);
    photoUsage.deferred = disputed.length - now.length;
    const apiKey = Deno.env.get("ANTHROPIC_API_KEY");
    let urls: Record<string, string[]> = {};
    try {
      if (now.length) {
        const { shop, token } = await shopFor(store);
        urls = await photoUrlsFor(shop, token, now.map(c => c.product_id));
      }
    } catch (e) {
      for (const c of now) photoDeferred.add(c.product_id);
      photoUsage.failed.push(`Shopify photos: ${String(e).slice(0, 120)}`);
      now.length = 0;
    }
    const client = apiKey ? new Anthropic({ apiKey }) : null;
    for (let i = 0; client && i < now.length; i += PHOTO_CONCURRENCY) {
      await Promise.all(now.slice(i, i + PHOTO_CONCURRENCY).map(async c => {
        const nv = nameBy[c.product_id];
        const wrong = String(nv.wrong_text || "");
        const right = String(nv.correct_text || "").trim();
        const said = listingSaysItself(wrong, identityFields(extras[c.product_id]?.specs),
                                       changedSpan(wrong, right));
        const list = urls[c.product_id] || [];
        if (!said || !list.length) {
          // Nothing to look at is an answer: the finding says so, and there is
          // nothing tomorrow would see that today did not.
          nv.photo = null; photoUsage.noPhotos++;
          return;
        }
        try {
          const r = await photoTiebreak(client, {
            title: c.title, wrong, right, field: said.field, value: said.value,
            why: String(nv.why || "").trim(), check: String(nv.check || "").trim(), urls: list,
          });
          nv.photo = r.answer;
          photoUsage.looked++;
          photoUsage.input += r.input; photoUsage.output += r.output;
          const k = r.answer.answer;
          if (k === "ours") photoUsage.ours++;
          else if (k === "listing") photoUsage.listing++;
          else if (k === "other") photoUsage.other++;
          else photoUsage.cannotTell++;
        } catch (e) {
          // A failed look is not a "cannot tell" — retry it next run.
          photoDeferred.add(c.product_id);
          photoUsage.failed.push(`${c.sku}: ${String(e).slice(0, 120)}`);
        }
      }));
    }
  }

  // ===================== THE LABEL CHECK (see LABEL_SYSTEM) =================
  // Every listing the name check just passed as "ok" that names a part. Rows the
  // name check flagged are left to it and the tiebreak — one name finding a row.
  const labelUsage = { looked: 0, input: 0, output: 0, found: 0, noPhotos: 0,
                       deferred: 0, failed: [] as string[] };
  if (wantLlm) {
    const due = cands.filter(c => nameBy[c.product_id]?.verdict === "ok"
      && !/\blot\s+of\b/i.test(c.title)
      && hasPartCode(c.title, extras[c.product_id]?.specs));
    const now = DETAILS_TAKES_OVER() ? [] : due.slice(0, LABEL_MAX);
    // ⚠️ OVER THE CAP KEEPS THE OLD STAMP, exactly as the tiebreak's does, so the
    // 5am run (and tomorrow's) asks again and looks. BAL put 67 new titles
    // through one run on 2026-11-04; at ~15s a look, all of them would not fit
    // the 150s wall beside the name pass. The re-ask costs the name check again
    // (~$0.002 a title), which is cheaper than a sweep that dies mid-save.
    // Not while the Details check has taken over — see the tiebreak's note above.
    if (!DETAILS_TAKES_OVER()) for (const c of due.slice(LABEL_MAX)) photoDeferred.add(c.product_id);
    labelUsage.deferred = due.length - now.length;
    const apiKey = Deno.env.get("ANTHROPIC_API_KEY");
    const client = apiKey ? new Anthropic({ apiKey }) : null;
    let urls: Record<string, string[]> = {};
    try {
      if (client && now.length) {
        const { shop, token } = await shopFor(store);
        urls = await photoUrlsFor(shop, token, now.map(c => c.product_id));
      }
    } catch (e) {
      for (const c of now) photoDeferred.add(c.product_id);
      labelUsage.failed.push(`Shopify photos: ${String(e).slice(0, 120)}`);
      now.length = 0;
    }
    for (let i = 0; client && i < now.length; i += LABEL_CONCURRENCY) {
      await Promise.all(now.slice(i, i + LABEL_CONCURRENCY).map(async c => {
        const list = urls[c.product_id] || [];
        if (!list.length) { labelUsage.noPhotos++; return; }
        try {
          const r = await labelCheck(client, c.title, extras[c.product_id]?.specs, list);
          labelUsage.looked++;
          labelUsage.input += r.input; labelUsage.output += r.output;
          if (r.verdict) { nameBy[c.product_id] = r.verdict; labelUsage.found++; }
        } catch (e) {
          // A failed look is not "no mismatch" — retry it next run.
          photoDeferred.add(c.product_id);
          labelUsage.failed.push(`${c.sku}: ${String(e).slice(0, 120)}`);
        }
      }));
    }
  }

  // ===================== THE 80-CHARACTER TITLE (see FIT_SYSTEM) ============
  // Every pass, rules-only included — the twice-daily rules cron is what grades
  // new listings, and Ethan wants them graded the same way. Reused from the last
  // sweep while the Shopify title is unchanged, so each title is paid for once.
  const fitBy = new Map<string, string | null>();
  const fitUsage = { asked: 0, input: 0, output: 0, refused: 0, deferred: 0, failed: [] as string[],
                     refusedSamples: [] as string[] };
  {
    const long = cands.filter(c => (c.title || "").trim().length > EBAY_TITLE_MAX);
    const ask: Row[] = [];
    for (const c of long) {
      const p = prior.get(c.product_id);
      const was = p && p.current_title === c.title
        ? (p.findings || []).find((f: any) => f?.code === "ebay-cut-off" && "fit" in f
                                   && f.fitRecipe === FIT_RECIPE) : null;
      if (was) fitBy.set(c.product_id, was.fit ?? null);
      else ask.push(c);
    }
    const apiKey = Deno.env.get("ANTHROPIC_API_KEY");
    const client = apiKey && ask.length ? new Anthropic({ apiKey }) : null;
    const now = client ? ask.slice(0, FIT_MAX) : [];
    fitUsage.deferred = ask.length - now.length;
    for (let i = 0; i < now.length; i += FIT_CONCURRENCY) {
      await Promise.all(now.slice(i, i + FIT_CONCURRENCY).map(async c => {
        try {
          const r = await fitTitle(client, c.title.trim(), extras[c.product_id]?.specs);
          fitUsage.asked++; fitUsage.input += r.input; fitUsage.output += r.output;
          if (!r.fit) { fitUsage.refused++; fitUsage.refusedSamples.push(`${c.title.trim()} => ${r.raw}`); }
          fitBy.set(c.product_id, r.fit);
        } catch (e) {
          // Not asked is not "nothing usable": no `fit` is stored, so the next
          // run asks again.
          fitUsage.failed.push(`${c.sku}: ${String(e).slice(0, 120)}`);
        }
      }));
    }
  }

  const out: any[] = [];
  // Pairs where the eBay listing mapped to this SKU is a DIFFERENT PRODUCT. Not
  // queued (they are not titles to rewrite) but counted, because silently
  // dropping them would hide a real mapping problem.
  const mismatched: { sku: string; shopify: string; ebay: string }[] = [];
  for (const row of cands) {
    row.wantNames = wantNames;
    const lv = liveBy.get(row.sku);
    row.ebay_title = lv?.title || null;
    row.ebay_seen_at = lv?.seen_at || null;
    row.ourMove = moveBy.get(row.product_id) || null;
    if (fitBy.has(row.product_id)) row.fit = fitBy.get(row.product_id);
    const c = catBy.get(row.sku);
    row.category_id = c?.category_id || null;
    row.category_name = c?.category_name || null;

    let comps: any[] | null = null;
    let modelReal: boolean | null = null;
    let modelExample: string | null = null;
    let brandReal: boolean | null = null;
    if (wantMarket && !marketNote) {
      // One question per brand+model, cached across the sweep — the same model
      // recurs (two identical WONDERBOOMs at OVL) and this is the expensive call.
      // No point paying for up to four Browse calls per row to compute a verdict
      // nothing may report.
      const sm = wantNames ? specModel(extras[row.product_id]?.specs) : null;
      if (sm) {
        // One question per BRAND across the whole sweep — brands repeat far more
        // than models do, so this is nearly free after the first few rows.
        const bkey = sm.brand.toLowerCase();
        if (bkey in brandSeen) {
          brandReal = brandSeen[bkey];
        } else {
          brandReal = await brandIsReal(sm.brand, browse, ownIds, row.title);
          if (brandReal !== null) brandSeen[bkey] = brandReal;
        }
        const key = `${sm.brand}|${sm.model}`.toLowerCase();
        if (key in modelSeen) {
          modelReal = modelSeen[key].real;
          modelExample = modelSeen[key].example;
        } else {
          // Null is "could not tell" and must never be cached or read as "not
          // found" — modelIsReal broadens the query itself and abstains rather
          // than judging on a thin corpus.
          const v = await modelIsReal(sm.brand, sm.model, browse, ownIds, row.title);
          modelReal = v.real; modelExample = v.example;
          if (v.real !== null) modelSeen[key] = v;
        }
      }
      if (row.category_id) {
        const q = marketQuery(row.title);
        comps = await browse(q, row.category_id, 25);
      }
    }

    if (row.ebay_title) {
      const wa = norm(row.title).split(" ").filter(w => w.length > 1);
      const wb = new Set(norm(row.ebay_title).split(" ").filter(w => w.length > 1));
      const shared = wa.filter(w => wb.has(w)).length;
      const pct = wa.length && wb.size
        ? Math.round(100 * shared / Math.max(wa.length, wb.size)) : 100;
      if (pct < 65) mismatched.push({ sku: row.sku, shopify: row.title, ebay: row.ebay_title });
    }
    const nv = nameBy[row.product_id] || null;
    const a = analyse(row, extras[row.product_id], comps, modelReal, modelExample,
                      brandReal, convention, nv);
    // The model claimed an error it could not quote out of the title, so analyse
    // dropped it. Counted rather than hidden: this rate is how we find out the
    // check has started inventing, and it is the number to watch after any
    // change to NAME_SYSTEM.
    // A verdict the PHOTOS overruled is not one the model invented; it is
    // counted as photoTiebreak.listing instead.
    if (nv && nv.verdict !== "ok" && nv.photo?.answer !== "listing" && nv.source !== "label"
        && !a.findings.some(f => NAME_CODES.has(f.code))) {
      nameUnverified.push({ sku: row.sku, title: row.title,
                            claimed: String(nv.wrong_text || ""),
                            correction: String(nv.correct_text || "") });
    }

    // Carry the market's findings forward on a rules-only pass. Not merged when
    // the market DID run — then the fresh answer is the whole answer, including
    // a market finding that has stopped applying.
    if (!wantMarket || !wantLlm) {
      const p = prior.get(row.product_id);
      if (p && p.current_title === row.title) {
        const codes = new Set<string>([
          ...(wantMarket ? [] : [...MARKET_CODES]),
          // ⚠️ SAME TRAP, DIFFERENT CHECK. The twice-daily rules cron shares a
          // primary key with these rows, so without carrying them it would stamp
          // a paid-for verdict `clean` every morning — exactly what happened to
          // the market's findings until 2026-08-28. A rules pass is not evidence
          // a name is fine, only that nobody asked.
          ...(wantLlm ? [] : [...NAME_CODES]),
        ]);
        const keep = (p.findings || []).filter((f: any) => codes.has(f?.code));
        if (keep.length) {
          const have = new Set(a.findings.map(f => f.code));
          for (const f of keep) if (!have.has(f.code)) a.findings.push(f);
          // ⚠️ A NAME FIX LIVES INSIDE THE SUGGESTION, NOT BESIDE IT. Carrying
          // the finding forward without the suggestion that contains it leaves a
          // row saying "this name is wrong" next to a suggested title that does
          // not fix the name — and worse, a rules-only suggestion computed from
          // the WRONG name. The earlier pass had both halves, so its suggestion
          // is strictly better than anything the rules can produce alone.
          if (keep.some((f: any) => NAME_CODES.has(f?.code)) && p.suggested_title) {
            a.suggested = p.suggested_title;
            a.basis = p.basis || a.basis;
            a.confidence = p.confidence || a.confidence;
          }
          // The market's suggestion outranks a rules-only one only where the
          // rules had nothing to offer — a rules fix is a named edit to this
          // exact title and is never worth discarding for a keyword list.
          if (!a.suggested && p.suggested_title && p.basis === "category") {
            a.suggested = p.suggested_title;
            a.basis = p.basis;
            a.confidence = p.confidence || a.confidence;
            a.comps = p.comps || a.comps;
          } else if (a.basis === "rules" && p.basis === "category" && (p.comps || []).length) {
            // Keep the evidence on the row even when the suggestion is ours, so
            // the reviewer can still see what the market said.
            a.comps = p.comps;
          }
        }
      }
    }

    if (!a.findings.length) continue;
    out.push({
      store_code: store, product_id: row.product_id, sku: row.sku,
      product_handle: row.product_handle,
      current_title: row.title, suggested_title: a.suggested,
      findings: a.findings, basis: a.basis, confidence: a.confidence,
      comps: a.comps,
      category_id: row.category_id, category_name: row.category_name,
      price: row.price, quantity: row.quantity,
      // Only stored when it actually disagrees — the column IS the finding.
      ebay_title: a.findings.some(f => f.code === "title-drift" || f.code === "ebay-not-synced"
                                    || f.code === "ebay-cut-off")
        ? row.ebay_title : null,
      severity: Math.max(...a.findings.map(f => f.severity)),
      status: deniedStill(row.product_id, row.title,
                          a.findings.some(f => f.code === "title-drift" || f.code === "ebay-not-synced")
                            ? row.ebay_title ?? null : null,
                          a.findings.map(f => f.code)) ? "denied" : "open",
      swept_at: stampedAt,
      // Every row in this batch carries the key (PostgREST refuses a mixed batch),
      // and it only ever stays or turns on — see goesToBackfill.
      backfill: goesToBackfill(prior.get(row.product_id), a.findings.map(f => f.code), row.listed_at),
      // Zero-stock listings found by oosSweep (see there). Same rule: only ever on.
      out_of_stock: row.outOfStock === true || prior.get(row.product_id)?.out_of_stock === true,
      // Who listed it, from the product's own Shopify tags. Null when no tag
      // matched a person — a leaver, a typo, or a product listed before the
      // convention — and that is deliberately indistinguishable from "not swept
      // since the column existed", because neither is an accusation.
      lister_tag: listerFrom(extras[row.product_id]?.tags, listerIx, store)?.tag ?? null,
      // Only the market pass may move the market's clock. A rules-only run that
      // stamped it would make eBay look freshly asked when it was not.
      ...(wantMarket ? { market_at: stampedAt } : {}),
      ...askedCols(row.product_id, row.title),
    });
  }

  if (save) await saveFactsFor(store, cands.map(c => c.product_id), extras);
  if (save) {
    // Stamp everything examined, not just what had a finding — otherwise a
    // clean product is re-examined on every single run and the sweep never
    // walks past the first `limit` items.
    const withFinding = new Set(out.map(o => o.product_id));
    const clean = cands.filter(c => !withFinding.has(c.product_id)).map(c => ({
      store_code: store, product_id: c.product_id, sku: c.sku,
      current_title: c.title, suggested_title: null, findings: [],
      basis: "rules", confidence: "high", comps: [],
      price: c.price, quantity: c.quantity,
      severity: 1, status: "clean", swept_at: stampedAt,
      lister_tag: listerFrom(extras[c.product_id]?.tags, listerIx, store)?.tag ?? null,
      ...(wantMarket ? { market_at: stampedAt } : {}),
      ...askedCols(c.product_id, c.title || ""),
    }));
    for (const batch of [out, clean]) {
      if (!batch.length) continue;
      await sb("listing_title_reviews", {
        method: "POST",
        headers: { Prefer: "resolution=merge-duplicates,return=minimal" },
        body: JSON.stringify(batch),
      });
    }

    // ⚠️ A TITLE THE STORE REWROTE BY HAND, AND THAT NOW PASSES, GOES TO THE DM'S
    // CONFIRM FIXES (Ethan, 2026-12-01: "make sure in the confirm fixes, you show
    // me enough detail to understand what we wanted changed and what got changed
    // and passed after recheck"). The rules only look for certain mistakes, so a
    // hand rewrite they pass can still be wrong ("…256GB SSD 1943 Read"). A
    // one-click Use This Title never lands here: its row is "applied", not open,
    // and it wrote exactly what was suggested. The card carries the whole story
    // in `regrade`: the title we flagged, why, what we suggested, what it was
    // changed to, and when the check passed it. A listing already holding an
    // unfinished card (photos, a send-back) is left to that card.
    //
    // ⚠️ `clean` ROWS ARE listing_title_reviews ROWS: the title is `current_title`
    // and there is no `title` on them (2026-12-05). Reading `c.title` left every
    // card's After line blank, and made the "was it edited" test always true, so
    // a flag that cleared on its own — eBay catching up to a drift — became a
    // hand fix nobody made. An unchanged title is not a fix: no card.
    const handFixed = clean.filter(c => {
      const p = prior.get(c.product_id);
      return p && p.status === "open" && (c.current_title || "").trim()
        && p.current_title !== c.current_title && (p.findings || []).length;
    });
    if (handFixed.length) {
      const have: any[] = await rows(`listing_review_cards?store_code=eq.${store}&product_id=in.(${handFixed.map(c => `"${c.product_id}"`).join(",")})&select=product_id,status`).catch(() => []);
      const busy = new Set(have.filter((h: any) => h.status !== "done").map((h: any) => h.product_id));
      const cards = handFixed.filter(c => !busy.has(c.product_id)).map(c => {
        const p = prior.get(c.product_id);
        return {
          store_code: store, product_id: c.product_id, sku: c.sku, title: c.current_title, price: c.price,
          lister_tag: listerFrom(extras[c.product_id]?.tags, listerIx, store)?.tag ?? null,
          status: "confirm", round: 0, ticks: null,
          returned_kind: null, returned_note: null, returned_by: null, returned_at: null,
          fixed_by: by, fixed_at: stampedAt, regrade_batch: null,
          regrade: { kind: "title", was: p.current_title, now: c.current_title, severity: p.severity ?? null,
                     suggested: p.suggested_title || null, findings: p.findings || [], passedAt: stampedAt,
                     how: by ? "recheck" : "sweep" },
          regraded_at: stampedAt, confirmed_by: null, confirmed_at: null,
          assigned_to: null, assignee_seen_at: null, updated_at: stampedAt,
        };
      });
      if (cards.length) await sb("listing_review_cards?on_conflict=store_code,product_id", {
        method: "POST", headers: { Prefer: "resolution=merge-duplicates,return=minimal" },
        body: JSON.stringify(cards) });
    }
  }

  // ⚠️ WRITE THE BILL DOWN. This block already knew what the run cost and threw
  // it away with the response, which is why "is this tool using too much?"
  // could only be answered by estimating from the source. One row per run, and
  // never on a dry run — a dry run asked the model nothing.
  //
  // Fire-and-forget: a logging table must never be able to fail a sweep that
  // has already paid for its answers and saved them.
  if (wantLlm && save && nameUsage.batches) {
    try {
      await sb("ai_usage_log", {
        method: "POST",
        headers: { Prefer: "return=minimal" },
        body: JSON.stringify({
          tool: "listing-titles:names",
          store_code: store,
          model: NAME_MODEL,
          effort: NAME_EFFORT,
          batches: nameUsage.batches,
          items: nameUsage.asked,
          input_tokens: nameUsage.input,
          output_tokens: nameUsage.output,
          cost_usd: nameUsage.input / 1e6 * 5 + nameUsage.output / 1e6 * 25,
        }),
      });
    } catch (e) {
      console.error("ai_usage_log write failed (the sweep itself is fine):", String(e));
    }
  }
  // The photo tiebreak's bill, as its own row: a different model at a different
  // price, and the number to watch if disputes ever stop being rare.
  if (wantLlm && save && photoUsage.looked) {
    try {
      await sb("ai_usage_log", {
        method: "POST",
        headers: { Prefer: "return=minimal" },
        body: JSON.stringify({
          tool: "listing-titles:photo-tiebreak",
          store_code: store,
          model: PHOTO_MODEL,
          effort: PHOTO_EFFORT,
          batches: photoUsage.looked,
          items: photoUsage.looked,
          input_tokens: photoUsage.input,
          output_tokens: photoUsage.output,
          cost_usd: photoUsage.input / 1e6 * PHOTO_PRICE[0] + photoUsage.output / 1e6 * PHOTO_PRICE[1],
        }),
      });
    } catch (e) {
      console.error("ai_usage_log write failed (the sweep itself is fine):", String(e));
    }
  }
  // The 80-character title's bill — any pass, since the rules cron asks too.
  if (save && fitUsage.asked) {
    try {
      await sb("ai_usage_log", {
        method: "POST",
        headers: { Prefer: "return=minimal" },
        body: JSON.stringify({
          tool: "listing-titles:fit-80",
          store_code: store,
          model: FIT_MODEL,
          effort: "low",
          batches: fitUsage.asked,
          items: fitUsage.asked,
          input_tokens: fitUsage.input,
          output_tokens: fitUsage.output,
          cost_usd: fitUsage.input / 1e6 * FIT_PRICE[0] + fitUsage.output / 1e6 * FIT_PRICE[1],
        }),
      });
    } catch (e) {
      console.error("ai_usage_log write failed (the sweep itself is fine):", String(e));
    }
  }
  // The label check's bill, its own row — the number Ethan approved at ~$30 a
  // month (2026-11-05). If it runs well past that, LABEL_MAX or hasPartCode is
  // letting too much through.
  if (wantLlm && save && labelUsage.looked) {
    try {
      await sb("ai_usage_log", {
        method: "POST",
        headers: { Prefer: "return=minimal" },
        body: JSON.stringify({
          tool: "listing-titles:label-check",
          store_code: store,
          model: PHOTO_MODEL,
          effort: PHOTO_EFFORT,
          batches: labelUsage.looked,
          items: labelUsage.looked,
          input_tokens: labelUsage.input,
          output_tokens: labelUsage.output,
          cost_usd: labelUsage.input / 1e6 * PHOTO_PRICE[0] + labelUsage.output / 1e6 * PHOTO_PRICE[1],
        }),
      });
    } catch (e) {
      console.error("ai_usage_log write failed (the sweep itself is fine):", String(e));
    }
  }

  return {
    store, examined: cands.length, queued: out.length,
    ...(mismatched.length ? { differentItemOnEbay: mismatched } : {}),
    ...(extrasNote ? { extrasNote } : {}),
    ...(marketNote ? { marketNote } : {}),
    ...(nameNote ? { nameNote } : {}),
    ...(wantLlm ? { nameCheck: {
      asked: nameUsage.asked, batches: nameUsage.batches,
      inputTokens: nameUsage.input, outputTokens: nameUsage.output,
      // Claude Opus 5 list price, $5/M in and $25/M out. Rounded to cents so a
      // run that "felt expensive" can be checked instead of argued about.
      estCostUsd: Math.round(
        (nameUsage.input / 1e6 * 5 + nameUsage.output / 1e6 * 25) * 100) / 100,
      flagged: Object.values(nameBy).filter(v => v?.verdict !== "ok" && v?.source !== "label").length,
      // The rate to watch. A model that starts quoting text which is not in the
      // title is a model that has started inventing, and these are the rows that
      // were dropped for it.
      unverified: nameUnverified.length,
      ...(nameUnverified.length ? { unverifiedRows: nameUnverified.slice(0, 10) } : {}),
      // How disputes ended. `listing` is the photos proving our knowledge wrong
      // — if that climbs, the name check is overreaching again.
      photoTiebreak: {
        looked: photoUsage.looked, ours: photoUsage.ours, listing: photoUsage.listing,
        other: photoUsage.other, cannotTell: photoUsage.cannotTell,
        noPhotos: photoUsage.noPhotos, deferred: photoUsage.deferred,
        estCostUsd: Math.round((photoUsage.input / 1e6 * PHOTO_PRICE[0]
          + photoUsage.output / 1e6 * PHOTO_PRICE[1]) * 100) / 100,
        ...(photoUsage.failed.length ? { failed: photoUsage.failed.slice(0, 5) } : {}),
      },
      // `found` is labels that contradicted a title the name check passed.
      labelCheck: {
        looked: labelUsage.looked, found: labelUsage.found,
        noPhotos: labelUsage.noPhotos, deferred: labelUsage.deferred,
        estCostUsd: Math.round((labelUsage.input / 1e6 * PHOTO_PRICE[0]
          + labelUsage.output / 1e6 * PHOTO_PRICE[1]) * 100) / 100,
        ...(labelUsage.failed.length ? { failed: labelUsage.failed.slice(0, 5) } : {}),
      },
    } } : {}),
    // The 80-character titles Sonnet was asked for on this run (cached ones are
    // not counted — they cost nothing). `refused` failed fitAccept.
    ...(fitUsage.asked || fitUsage.deferred || fitUsage.failed.length ? { fit80: {
      asked: fitUsage.asked, refused: fitUsage.refused, deferred: fitUsage.deferred,
      estCostUsd: Math.round((fitUsage.input / 1e6 * FIT_PRICE[0] + fitUsage.output / 1e6 * FIT_PRICE[1]) * 1000) / 1000,
      ...(fitUsage.failed.length ? { failed: fitUsage.failed.slice(0, 5) } : {}),
      ...(fitUsage.refusedSamples.length ? { refusedSamples: fitUsage.refusedSamples.slice(0, 10) } : {}),
    } } : {}),
    saved: save,
    rows: out.map(o => ({
      sku: o.sku, current: o.current_title, suggested: o.suggested_title,
      severity: o.severity, basis: o.basis,
      findings: o.findings.map((f: Finding) => f.code),
    })),
  };
}

// Browse rewards a short query and returns nothing past about eight words.
// Condition words, carrier and lock status are noise here for the same reason
// ebay-sync strips them.
const MARKET_NOISE =
  /\b(new|used|open\s*box|sealed|refurb(ished)?|renewed|tested|working|works|for\s+parts|broken|flawless|good|fair|mint|excellent|unlocked|factory\s+unlocked|locked|verizon|at&t|t-?mobile|sprint|gsm|cdma|bundle|lot|kit|read|see\s+photos)\b/gi;

function marketQuery(title: string): string {
  const cleaned = title
    .replace(MARKET_NOISE, " ")
    // A precise model number returns nothing at all, which is the opposite of
    // what a market sample needs. The model gets its OWN query, above.
    .replace(/\b[A-Z0-9]{3,}[-/][A-Z0-9-/]{2,}\b/g, " ")
    .replace(/[^\w\s.&'-]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  return cleaned.split(" ").slice(0, 8).join(" ") || title.split(" ").slice(0, 6).join(" ");
}

// --- the panel --------------------------------------------------------------

async function queueFor(store: string) {
  const q: any[] = await rows(
    `listing_title_queue?store_code=eq.${store}&backfill=is.false`
    + `&select=product_id,sku,current_title,suggested_title,findings,basis,confidence,`
    + `comps,category_name,ebay_title,severity,price,quantity,swept_at,lister_tag,`
    + `returned_note,returned_by,returned_at`
    + `&order=severity.desc,price.desc.nullslast&limit=250`);
  return q.map(r => ({
    productId: r.product_id, sku: r.sku,
    current: r.current_title, suggested: r.suggested_title,
    findings: r.findings || [], basis: r.basis, confidence: r.confidence,
    comps: r.comps || [], category: r.category_name, ebayTitle: r.ebay_title,
    severity: r.severity, price: r.price, quantity: r.quantity,
    sweptAt: r.swept_at, shop: SHOP_BY_STORE[store],
    // The Shopify tag verbatim. The panel resolves it to a name; see listerFrom
    // for why nothing is resolved on the way in.
    listerTag: r.lister_tag || null,
    // Sent back from the rule review with a note for the store (0156).
    returned: r.returned_note
      ? { note: r.returned_note, by: r.returned_by || null, at: r.returned_at || null } : null,
  }));
}

// WHAT WAS DISMISSED, AND WHY — the half of Deny that never existed.
//
// The dialog told reviewers their reason "is how we find out a rule is wrong",
// and then wrote it to a column nothing read. A note nobody reads is worse than
// no note: it asks somebody to do work and quietly discards it.
//
// Two things come back. The rows, so a dismissal can be seen and taken back —
// a decision you cannot undo is one people hesitate over, and hesitation is how
// a review queue stops being worked. And a tally BY FINDING CODE, which is the
// actual feedback loop: one dismissal is a listing, four dismissals of the same
// code is a rule that needs looking at.
//
// ⚠️ ONLY 'not-a-problem' COUNTS TOWARDS THE TALLY. An 'ebay-stale' dismissal
// says the rule was RIGHT and the fix lives in Marketplace Connect, so folding
// those in would make title-drift look like our worst rule precisely when it
// was doing its job.
async function deniedFor(store: string) {
  const d: any[] = await rows(
    `listing_title_reviews?store_code=eq.${store}&status=eq.denied`
    + `&select=product_id,sku,current_title,ebay_title,findings,severity,lister_tag,`
    + `decided_by,decided_at,decided_as,decided_note,feedback_triaged_at`
    + `&order=decided_at.desc&limit=100`);
  const tally: Record<string, number> = {};
  for (const r of d) {
    if (r.decided_as === "ebay-stale") continue;
    for (const f of (r.findings || [])) {
      const c = String(f?.code || "");
      if (c) tally[c] = (tally[c] || 0) + 1;
    }
  }
  return {
    rows: d.map(r => ({
      productId: r.product_id, sku: r.sku,
      current: r.current_title, ebayTitle: r.ebay_title,
      findings: r.findings || [], severity: r.severity,
      by: r.decided_by, at: r.decided_at,
      as: r.decided_as, note: r.decided_note, listerTag: r.lister_tag || null,
      // So the drawer's "N dismissals explained a rule was wrong" counts what is
      // still un-answered rather than everything ever written.
      triagedAt: r.feedback_triaged_at || null,
    })),
    // Sorted so the rule most often dismissed is the first thing read.
    tally: Object.entries(tally).sort((a, b) => b[1] - a[1])
      .map(([code, n]) => ({ code, n })),
  };
}

// --- rule feedback: the denials that carry a note ---------------------------
// A denial with a note is the ONLY evidence a rule is wrong, and until now it
// landed in a drawer that nobody reads on a schedule. This turns that pile into
// one thing to ask for: grouped by the RULE that fired, with the listing's own
// fields beside each note, and the mechanical half of the triage already done.
//
// ⚠️ GROUPED BY RULE, NOT BY ROW. One denial is an anecdote; three of the same
// code is a rule to go and fix. A per-row list hands over the same amount of
// text and none of the signal.
//
// ⚠️ 'ebay-stale' IS NOT FEEDBACK ABOUT A RULE. It says the rule was RIGHT and
// the stale copy is on eBay. deniedFor's tally already refuses to count those,
// and folding them in here would ask for a fix to the one thing working.
//
// ⚠️ THE MECHANICAL HALF ONLY. `saysItself` compares the words the suggestion
// CHANGED against the values the listing already records, which is a lookup and
// not a reading of the note. Nothing here interprets the reviewer's English:
// free text written fast at a counter is not a safe input to a rule change, and
// a tool that quietly rewrote its own rules from a misread sentence would get
// worse in a way nobody could see.

// The fields that identify an item, in the order a person would check them.
// Anything else is pulled in only when it holds the words under dispute.
const IDENTITY_SPECS = [
  "Brand", "Model", "MPN", "Platform", "Type", "Sub-Collection", "Collection",
  "Release Year", "Storage Capacity", "Screen Size", "Processor", "Color",
];

// ⚠️ MIRRORS _LT_CODE_SAYS IN speeks.js. Same words the panel shows a reviewer,
// so the ask names a rule the way the person denying it saw it named. A code
// missing from here still works: the heading falls back to the code itself.
//
// ⚠️ NOT THE FINDING'S OWN `says`. That is written per ROW — the name checks
// produce a paragraph about one product ("Black Ops II released on Xbox 360 in
// 2012…") — so using it as the heading named the whole rule after whichever row
// happened to be first. It belongs under the row, which is where it now goes.
const CODE_LABEL: Record<string, string> = {
  "name-wrong": "Name checked against outside knowledge",
  "name-garbled": "Name looks misspelled",
  "name-disputed": "The listing and our knowledge disagree",
  "missing-screen-size": "Screen size missing from the title",
  "repeated-phrase": "A phrase repeated in the title",
  "repeated-condition": "The condition is said at both ends",
  "restricted-word": "A word PayMore and eBay restrict",
  "condition-missing": "The Functionality text says it is broken, the title does not",
  "condition-conflict": "The title and the Functionality text disagree",
  "condition-metafield": "The title, the Condition row and the eBay condition setting disagree",
  "incomplete-model": "Model number is unfinished (XXX)",
  "title-drift": "Shopify and eBay disagree",
  "ebay-not-synced": "eBay has not picked up our fix",
  "ebay-cut-off": "Too long — eBay cuts it at 80",
  "missing-noun": "No noun saying what the thing is",
  "truncated-title": "Title cut off mid-word",
  "lazy-title": "Specs in the listing but not the title",
  "spec-conflict": "Title contradicts the spec table",
  "hardware-conflict": "Two impossible specs together",
  "brand-not-found": "Brand not found on eBay",
  "model-not-found": "Model not confirmed on eBay",
};

type FbRow = {
  store: string; sku: string | null; productId: string; link?: string | null;
  current: string; suggested: string | null;
  note: string; by: string | null; at: string | null;
  codes: string[]; said: string[]; was: string; now: string; takenAt?: string | null;
  photos?: { n: number; url: string }[];
  // The findings exactly as stored on the row when it was denied — the same
  // objects the store's panel drew (says, warn, photo). The DM view renders
  // them through the store's own _ltWhy so the two can never drift apart.
  findings?: { code: string; says: string; warn?: string; photo?: { n: number; url: string | null } }[];
  specs: Record<string, string>;
  saysItself: { field: string; value: string } | null;
};

// The run a denied row changed, for the ask.
// ⚠️ NO SUGGESTION IS NOT AN EMPTY TITLE. A report-only finding (name-disputed)
// stores no suggested_title, and diffing against "" made the WHOLE title the
// removed run — the ask printed `"TeamGroup Trident Z …" -> "(removed)"` for
// LEE's two G.Skill kits (2026-09-16), then matched "8GB (2x4GB) RAM" out of
// that run against Memory Size and offered it as evidence the rule overruled
// the listing. Nothing was proposed, so nothing was changed.
function feedbackRun(current: string | null, suggested: string | null) {
  return suggested
    ? titleRun(String(current || ""), String(suggested))
    : { was: "", now: "" };
}

// Does the listing itself already state the words the suggestion took out?
//
// ⚠️ NOT A WHOLE-RUN TEST. The changed run is whatever sits between the matching
// head and tail, and that is regularly TWO FACTS GLUED TOGETHER by punctuation:
// "Black Ops II (Xbox One, 2018)" against "(Xbox 360, 2012)" leaves a run of
// `One, 2018)`, which no single field can contain even though the listing states
// both halves (Platform = Microsoft Xbox One, Release Year = 2018). Testing the
// whole run found the Lenovo case, whose run happened to be one token, and
// silently missed the Xbox one. So every contiguous window of the run is tried,
// longest first, and the longest fragment any field states wins.
//
// ⚠️ WHOLE TOKENS, NOT SUBSTRINGS. A normalised `includes` makes "one" match
// "iPhone" and "pro" match "processor" — every short window would find a field
// somewhere and the hint would fire on coincidences. The comparison is a
// contiguous run of whole tokens inside the field's own tokens.
//
// ⚠️ A ONE-TOKEN WINDOW MUST BE 3+ CHARACTERS. "4K" or "II" alone is in half the
// catalogue and is never evidence that a rule overruled the listing.
//
// ⚠️ `cover` IS THE PART BEING CHANGED, and a window must reach into it. LEE's
// Anne Pro, denied 2026-09-19: the name check quoted "Anne Pro 01" and meant
// "01 should be 2". The longest window any field held was "Anne Pro" — the
// Brand — so the listing was read as vouching for the title, the fix was
// withheld as name-disputed, and the row named Brand as the field to doubt.
// Brand was never in question; the Model field says II, which AGREES with the
// correction. A field only vouches for the error if it states the error.
// Token indexes into `was`, [from, to). Omitted by the feedback hint, which
// has no correction to measure against.
function listingSaysItself(was: string, specs: Record<string, string>,
                           cover?: [number, number]) {
  const w = tokens(was);
  if (!w.length) return null;
  const reaches = (i: number, len: number) =>
    !cover || cover[1] <= cover[0] || (i < cover[1] && i + len > cover[0]);
  const fields = Object.entries(specs)
    .map(([field, value]) => ({ field, value: String(value || ""), t: tokens(String(value || "")) }))
    .filter(f => f.t.length);
  if (!fields.length) return null;
  const holds = (hay: string[], needle: string[]) => {
    for (let i = 0; i + needle.length <= hay.length; i++) {
      let hit = true;
      for (let j = 0; j < needle.length; j++) if (hay[i + j] !== needle[j]) { hit = false; break; }
      if (hit) return true;
    }
    return false;
  };
  for (let len = w.length; len >= 1; len--) {
    for (let i = 0; i + len <= w.length; i++) {
      const frag = w.slice(i, i + len);
      // ⚠️ A SHORT WORD COUNTS ONLY WHEN IT IS THE WHOLE FIELD. Two-letter words
      // are skipped ("4K", "II" turn up everywhere), which is how LEE's Samsung
      // T9 microSD (MO01-6316C-QTY2-E8, denied 11-30) lost its own Model = T9:
      // the name check, not knowing the 2025 T9 card, called it an SSD and the
      // listing never got its say. A field whose entire value is that word is
      // the listing stating it outright.
      const short = len === 1 && frag[0].length < 3;
      if (!reaches(i, len)) continue;
      for (const f of fields) {
        if (short ? (f.t.length === 1 && f.t[0] === frag[0]) : holds(f.t, frag)) {
          return { field: f.field, value: f.value, matched: frag.join(" ") };
        }
      }
    }
  }
  return null;
}

// The tokens of `wrong` that the correction actually replaces, as [from, to) —
// what is left once the words both sides share at either end are set aside.
// "Anne Pro 01" -> "Anne Pro 2" is [2, 3): only "01" is in question.
function changedSpan(wrong: string, right: string): [number, number] {
  const a = tokens(wrong), b = tokens(right);
  let head = 0;
  while (head < a.length && head < b.length && a[head] === b[head]) head++;
  let tail = 0;
  while (tail < a.length - head && tail < b.length - head
         && a[a.length - 1 - tail] === b[b.length - 1 - tail]) tail++;
  return [head, a.length - tail];
}

// Optimal string alignment distance: Levenshtein plus one adjacent swap, which
// is the commonest typing error there is ("Reviever" has one).
function typoDistance(a: string, b: string): number {
  const d: number[][] = [];
  for (let i = 0; i <= a.length; i++) d.push([i]);
  for (let j = 1; j <= b.length; j++) d[0][j] = j;
  for (let i = 1; i <= a.length; i++) {
    for (let j = 1; j <= b.length; j++) {
      const c = a[i - 1] === b[j - 1] ? 0 : 1;
      d[i][j] = Math.min(d[i - 1][j] + 1, d[i][j - 1] + 1, d[i - 1][j - 1] + c);
      if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1])
        d[i][j] = Math.min(d[i][j], d[i - 2][j - 2] + 1);
    }
  }
  return d[a.length][b.length];
}

// ⚠️ A MISSPELLED WORD IS NOT AN IDENTITY CLAIM. OVL's "Sansui … Stereo
// Reviever" and "Analogue Super NT Super Famicon", both denied 2026-09-22 with
// "Looks good to me" — the reviewer saw a finding with no suggestion under it
// and nothing to approve. They were held back because the Type and Model fields
// carry the same typo, which is the whole point of name-disputed: the listing
// gets the last word on WHAT the item is. But a lister who types "Reviever"
// once types it in every field they fill; the field echoing it is the same
// hand, not a second source. Nobody's product is called a Reviever.
//
// So a correction that is only a respelling goes through as an ordinary fix,
// and approving it corrects the echoing field too (a replacement always does —
// see planEchoes). "Only a respelling" is decided narrowly, and every real
// name-disputed denial is on the far side of it:
//   - LETTERS ONLY on both sides. T43WD-40, 2280mm, Xbox One -> 360, f/2.2 and
//     16mm all carry a digit, and a digit is a fact, not a spelling
//   - the same number of words changed, each 4+ letters, each ONE typing error
//     away — or two, in a word of 8+ letters ("Reviever"). Two real words sit
//     two edits apart all the time (Widget / Gadget); in a long word they
//     almost never do. "microSD Card" -> "Portable SSD" is nowhere near
function isMisspelling(wrong: string, right: string): boolean {
  const [from, to] = changedSpan(wrong, right);
  const a = tokens(wrong).slice(from, to);
  const bs = changedSpan(right, wrong);
  const b = tokens(right).slice(bs[0], bs[1]);
  if (!a.length || a.length !== b.length) return false;
  return a.every((x, i) => {
    const y = b[i];
    if (!/^[a-z]+$/.test(x) || !/^[a-z]+$/.test(y)) return false;
    if (x.length < 4 || y.length < 4 || x === y) return false;
    const dist = typoDistance(x, y);
    return dist <= 1 || (dist === 2 && Math.min(x.length, y.length) >= 8);
  });
}

// How many notes nobody has carried into an ask yet. The deck's card is built
// on this and nothing else, so it must stay a single cheap count.
async function notedCount(stores: string[]) {
  let n = 0;
  for (const store of stores) {
    const d: any[] = await rows(
      `listing_title_reviews?store_code=eq.${store}&status=eq.denied`
      + `&decided_as=eq.not-a-problem&decided_note=not.is.null`
      + `&feedback_triaged_at=is.null&select=product_id&limit=200`);
    n += d.length;
  }
  return n;
}

async function feedbackFor(stores: string[], days: number) {
  const since = new Date(Date.now() - days * 86400e3).toISOString();
  const out: FbRow[] = [];
  // Notes already carried into an ask. They are NOT thrown away when they are
  // taken: a note that vanishes cannot be re-copied when a paste is lost, cannot
  // be matched to the answer that eventually comes back, and tells the person
  // who wrote it that explaining themselves led nowhere. Ethan asked whether
  // removing them was right (2026-09-04); this is the answer — they move, they
  // do not disappear.
  const done: FbRow[] = [];
  // The rule's own sentence, kept from the first finding that carries it, so the
  // ask names the rule the way the panel named it to the person who denied it.
  for (const store of stores) {
    const d: any[] = await rows(
      `listing_title_reviews?store_code=eq.${store}&status=eq.denied`
      + `&decided_as=eq.not-a-problem&decided_note=not.is.null`
      + `&decided_at=gte.${since}`
      + `&select=product_id,sku,current_title,suggested_title,findings,`
      + `decided_by,decided_at,decided_note,feedback_triaged_at`
      + `&order=decided_at.desc&limit=60`);
    if (!d.length) continue;
    // The listing's own fields, which is the whole point — the note says "it is
    // an Xbox One version" and the answer is sitting in the spec table.
    let extras: Record<string, Extra> = {};
    // The admin link, built from the domain map rather than the shopFor read so
    // a failed token lookup still leaves the reader a way to go and look.
    const admin = SHOP_BY_STORE[store]
      ? `https://admin.shopify.com/store/${SHOP_BY_STORE[store].replace(".myshopify.com", "")}/products/` : "";
    try {
      const { shop, token } = await shopFor(store);
      extras = await extrasFor(shop, token, d.map((r: any) => r.product_id));
    } catch (_e) { /* the notes are still worth reading without them */ }
    for (const r of d) {
      const specs = extras[r.product_id]?.specs || {};
      const run = feedbackRun(r.current_title, r.suggested_title);
      const keep: Record<string, string> = {};
      for (const k of IDENTITY_SPECS) if (specs[k]) keep[k] = specs[k];
      // Plus whatever field holds the words in dispute, wherever it lives.
      for (const [k, v] of Object.entries(specs)) {
        if (keep[k]) continue;
        const nv = norm(String(v || ""));
        if (!nv) continue;
        if ((run.was && nv.includes(norm(run.was)))
            || (run.now && nv.includes(norm(run.now)))) keep[k] = v;
      }
      // ⚠️ ONE QUERY, PARTITIONED HERE. Fetching the taken ones separately would
      // double the Shopify read this route already pays for per store.
      (r.feedback_triaged_at ? done : out).push({
        store, sku: r.sku, productId: r.product_id,
        link: admin && /^\d+$/.test(String(r.product_id || "").split("/").pop() || "")
          ? admin + String(r.product_id).split("/").pop() : null,
        takenAt: r.feedback_triaged_at || null,
        current: String(r.current_title || ""),
        suggested: r.suggested_title || null,
        note: String(r.decided_note || ""), by: r.decided_by, at: r.decided_at,
        codes: (r.findings || []).map((f: any) => String(f?.code || "")).filter(Boolean),
        // What the tool told the reviewer about THIS row, which is the half of
        // the disagreement the note is answering.
        said: (r.findings || []).map((f: any) => String(f?.says || "")).filter(Boolean),
        photos: (r.findings || []).filter((f: any) => f?.photo?.url)
          .map((f: any) => ({ n: Number(f.photo.n), url: String(f.photo.url) })),
        // ⚠️ WHAT THE STORE SAW, NOT A SUMMARY OF IT. Ethan, 2026-11-19: "so I
        // can see exactly what you show them." `said` flattens away the caution
        // line and the photo; these are the objects the panel drew.
        findings: (r.findings || []).filter((f: any) => f && f.says).map((f: any) => ({
          code: String(f.code || ""), says: String(f.says),
          ...(f.warn ? { warn: String(f.warn) } : {}),
          ...(f.photo && f.photo.n ? { photo: { n: Number(f.photo.n), url: f.photo.url ? String(f.photo.url) : null } } : {}),
        })),
        was: run.was, now: run.now,
        specs: keep,
        saysItself: listingSaysItself(run.was, specs),
      });
    }
  }
  // Group by the rule that fired. A row with two findings appears under both:
  // which of them the reviewer was answering cannot be known from here, and
  // dropping it from one would hide the evidence under the other.
  const groups: Record<string, FbRow[]> = {};
  for (const r of out) {
    for (const c of (r.codes.length ? r.codes : ["(no code)"])) {
      (groups[c] = groups[c] || []).push(r);
    }
  }
  return {
    days, stores,
    // What to stamp when the ask is taken. Exactly the rows that were shown —
    // stamping by a time window instead would swallow a note written while the
    // reviewer was reading.
    keys: out.map(r => ({ store: r.store, productId: r.productId })),
    total: out.length,
    settled: out.filter(r => r.saysItself).length,
    // Already taken, newest first, so the tool can show them without letting
    // them crowd out the ones still waiting.
    done: done.sort((a, b) => String(b.takenAt || "").localeCompare(String(a.takenAt || ""))).slice(0, 25),
    groups: Object.entries(groups)
      .sort((a, b) => b[1].length - a[1].length)
      .map(([code, rws]) => ({ code, n: rws.length, rows: rws })),
  };
}

// The ask itself — plain text, built HERE rather than in the panel so the
// wording lives in one place and can be improved without a cache bust.
//
// ⚠️ IT HAS TO STAND ON ITS OWN. This gets pasted into a fresh session that has
// never seen this function, so it says what tool it is about, what is being
// asked, and what every line of evidence means. A prompt that assumes context
// is a prompt that gets a confident answer about the wrong thing.
function buildAsk(fb: Awaited<ReturnType<typeof feedbackFor>>): string {
  const L: string[] = [];
  const when = (t: string | null) => {
    const d = t ? new Date(t) : null;
    return d && !isNaN(d.getTime())
      ? d.toLocaleDateString("en-US", { month: "short", day: "numeric" }) : "";
  };
  L.push(`SPEEKS Listing Titles — rule feedback from the review queue`);
  L.push(`${fb.stores.join(", ")} · last ${fb.days} days · ${fb.total} denial${fb.total === 1 ? "" : "s"} with a note`);
  L.push(``);
  L.push(`A reviewer read each of these titles, decided our suggestion was wrong,`);
  L.push(`and wrote why. For each RULE below, read the notes against the listing's`);
  L.push(`own fields and tell me which it is:`);
  L.push(``);
  L.push(`  A. THE RULE IS WRONG — change it in supabase/functions/listing-titles/`);
  L.push(`     index.ts, add the case to the offline harness, and deploy.`);
  L.push(`  B. THE LISTING CONTRADICTS ITSELF — two of its own fields disagree, or`);
  L.push(`     the photos show something the title and fields do not (a different`);
  L.push(`     box, a different unit), so no rule can settle it. Say which, and when`);
  L.push(`     it is the PHOTOS that mislead, write a NEEDS NEW PHOTOS note — one or`);
  L.push(`     two sentences to the store saying what to retake and why. The DM sends`);
  L.push(`     it with Needs New Photos on that note: a card on the store's list, not`);
  L.push(`     a flag against the lister.`);
  L.push(`  C. THE REVIEWER WAS MISTAKEN — the rule was right. Say so plainly and`);
  L.push(`     say what would have made the suggestion easier to trust. The listing`);
  L.push(`     is still wrong, so it goes BACK TO THE STORE: for each such row write`);
  L.push(`     a SEND BACK note — one or two sentences to the person who denied it,`);
  L.push(`     with the evidence they can check (the photo number, what the wrong`);
  L.push(`     value really is). The DM pastes it into Send Back on that note.`);
  L.push(`     Do the same for any row a rule change in A still leaves wrong.`);
  L.push(``);
  L.push(`The "THE LISTING ITSELF ALREADY SAYS THIS" line is a mechanical check already`);
  L.push(`run for you: the words the suggestion took OUT, found as whole words in one`);
  L.push(`of the listing's own spec fields. Where it appears, the rule very likely`);
  L.push(`overruled the listing from outside knowledge — but it is a hint, not a verdict.`);
  L.push(``);
  L.push(`Nothing here has been changed. Do not approve or write any title.`);
  for (const g of fb.groups) {
    L.push(``);
    L.push(`${"=".repeat(72)}`);
    L.push(`RULE: ${g.code}${CODE_LABEL[g.code] ? ` — ${CODE_LABEL[g.code]}` : ""}`);
    L.push(`${g.n} denial${g.n === 1 ? "" : "s"}`);
    L.push(`${"=".repeat(72)}`);
    let i = 0;
    for (const r of g.rows) {
      i++;
      L.push(``);
      L.push(`${i}. ${r.store} · ${r.sku || "(no sku)"}${r.by ? ` · denied by ${r.by}` : ""}${r.at ? ` on ${when(r.at)}` : ""}`);
      if (r.link) L.push(`   SHOPIFY:    ${r.link}`);
      L.push(`   NOTE:       "${r.note}"`);
      for (const said of (r.said || [])) L.push(`   WE SAID:    ${said}`);
      for (const p of (r.photos || [])) L.push(`   PHOTO ${p.n}:${" ".repeat(Math.max(1, 5 - String(p.n).length))}${p.url}`);
      L.push(`   TITLE NOW:  ${r.current}`);
      if (r.suggested) L.push(`   SUGGESTED:  ${r.suggested}`);
      if (r.was || r.now) {
        L.push(`   CHANGED:    "${r.was || "(nothing)"}" -> "${r.now || "(removed)"}"`);
      }
      if (r.saysItself) {
        L.push(`   ⚠ THE LISTING ITSELF ALREADY SAYS THIS — ${r.saysItself.field} = ${r.saysItself.value}`);
      } else if (r.was) {
        L.push(`   (no field in the listing states "${r.was}" — nothing here settles it)`);
      }
      const keys = Object.keys(r.specs);
      if (keys.length) {
        L.push(`   THE LISTING'S OWN FIELDS:`);
        const pad = Math.min(Math.max(...keys.map(k => k.length)), 20);
        for (const k of keys) L.push(`     ${k.padEnd(pad)} = ${r.specs[k]}`);
      } else {
        L.push(`   THE LISTING'S OWN FIELDS: none readable (no spec table on this product)`);
      }
    }
  }
  L.push(``);
  L.push(`${"=".repeat(72)}`);
  L.push(`When you have decided, say which bucket each rule fell in before changing`);
  L.push(`anything, so the call can be argued with.`);
  return L.join("\n");
}

// ⚠️ THE QUEUE'S THIRD SCOPE RULE IS CONDITIONAL, AND THE PANEL HAS TO SAY SO.
// listing_title_queue (migration 0070) requires in stock + published + LIVE ON
// EBAY — but only while the store's `ebay_live` snapshot is fresh, because the
// five sweeps that fill it are paused and a hard filter on a decaying snapshot
// empties the queue instead of narrowing it. A filter that silently stopped
// filtering is a lie about coverage, so the panel reads this and prints which
// state it is in.
//
// ⚠️ 36 HOURS IS DUPLICATED IN MIGRATION 0070 AND MUST NOT DRIFT. If they
// disagree the panel describes a scope the view is not applying. Same class of
// two-places rule as the NET PROFIT close calendar.
const EBAY_LIVE_MAX_AGE_H = 36;

async function ebayScope(store: string) {
  const r: any[] = await rows(
    `ebay_live?store_code=eq.${store}&select=seen_at&order=seen_at.desc&limit=1`);
  const lastSeen = r[0]?.seen_at || null;
  const hours = lastSeen
    ? Math.floor((Date.now() - Date.parse(lastSeen)) / 3600000) : null;
  return {
    active: hours !== null && hours < EBAY_LIVE_MAX_AGE_H,
    lastSeen, hours, maxAgeHours: EBAY_LIVE_MAX_AGE_H,
  };
}

async function totals(stores: string[]): Promise<Record<string, number>> {
  const out: Record<string, number> = {};
  for (const s of stores) {
    // Head-only count: the queue payload is up to 250 rows and this runs on a
    // timer on every dashboard load.
    const res = await sb(`listing_title_queue?store_code=eq.${s}&backfill=is.false&select=product_id`, {
      headers: { Prefer: "count=exact", Range: "0-0" },
    });
    const cr = res.headers.get("content-range") || "";
    out[s] = Number(cr.split("/")[1] || 0) || 0;
  }
  return out;
}

// Worst-first is the whole point of the number: a store with one wrong listing
// and forty short ones should not read the same as a store with forty short ones.
async function worstFor(stores: string[]): Promise<Record<string, number>> {
  const out: Record<string, number> = {};
  for (const s of stores) {
    const r: any[] = await rows(
      `listing_title_queue?store_code=eq.${s}&backfill=is.false&select=severity&order=severity.desc&limit=1`);
    out[s] = r[0]?.severity || 0;
  }
  return out;
}

// --- the description's own copy of the title -------------------------------

// HTML SPELLS THE TITLE DIFFERENTLY THAN SHOPIFY DOES, and that quietly broke
// the description swap for a fifth of the queue. The title field holds the
// characters a person typed; descriptionHtml holds them ENTITY-ENCODED, so
// "Zoom Lens,Auto & Manual Lens" is stored as "Zoom Lens,Auto &amp; Manual
// Lens". A literal includes() of the title therefore found nothing, wrote
// nothing, and reported nothing — the title changed and the heading two
// paragraphs below it did not. Caught on OVL KS01-7548N-E6, where the title
// was fixed to f/4-5.6 and the <h1> and the included-items list both kept
// saying f/1.4-5.6.
//
// Rather than guess which entities a title might contain (&amp; today, &quot;
// the moment a screen size like 10.5" is added, &#39; on any possessive), we
// decode the document ONCE, keeping a map from each decoded character back to
// the span of source it came from. A match in the decoded text can then be
// spliced out of the ORIGINAL html by offset. One mechanism, every entity
// form, and the markup around the match is never touched.
const HTML_ENTITY = /&(#x[0-9a-fA-F]+|#[0-9]+|[a-zA-Z][a-zA-Z0-9]{1,31});/g;
const NAMED_ENTITY: Record<string, string> = {
  amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: "\u00a0",
};

function decodeWithMap(html: string): { text: string; from: number[]; to: number[] } {
  const text: string[] = []; const from: number[] = []; const to: number[] = [];
  let i = 0;
  while (i < html.length) {
    if (html[i] === '&') {
      HTML_ENTITY.lastIndex = i;
      const m = HTML_ENTITY.exec(html);
      if (m && m.index === i) {
        const body = m[1];
        let ch: string | null = null;
        if (body[0] === '#') {
          const code = body[1] === 'x' || body[1] === 'X'
            ? parseInt(body.slice(2), 16) : parseInt(body.slice(1), 10);
          // Only the Basic Multilingual Plane, and never a lone surrogate: a
          // half character in the decoded stream would misalign every offset
          // after it, and offsets are the whole point of this map.
          if (Number.isFinite(code) && code > 0 && code <= 0xffff
              && !(code >= 0xd800 && code <= 0xdfff)) ch = String.fromCharCode(code);
        } else {
          ch = NAMED_ENTITY[body] ?? NAMED_ENTITY[body.toLowerCase()] ?? null;
        }
        if (ch !== null) {
          text.push(ch); from.push(i); to.push(i + m[0].length);
          i += m[0].length;
          continue;
        }
      }
    }
    text.push(html[i]); from.push(i); to.push(i + 1);
    i++;
  }
  return { text: text.join(''), from, to };
}

// What goes BACK in is escaped, because it is being written into markup. The
// new title arrives as plain text off a form field; dropping a bare & into a
// document is how the next reader of this html inherits the same bug.
//
// ⚠️ THE QUOTES ARE ESCAPED TOO, and that is not fussiness. A match can land
// inside an ATTRIBUTE — an alt= or title= on the listing image — and a raw "
// written there ends the attribute early and spills the rest of the title into
// the markup as junk attributes. Thirteen of the titles waiting in the queue
// right now carry an inch mark, so this is the common case, not the exotic one.
// Inside a text node &quot; renders exactly as a quote does, so escaping costs
// nothing and closes the only way this function could damage a page.
function escapeHtml(t: string): string {
  return t.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
          .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}

// Every occurrence, not the first: the listing template writes the title twice
// (the <h1> and the first line of "Items included in this sale"), and a fix
// that repaired one of them would be harder to notice than one that repaired
// neither. Spliced back to front so the earlier offsets stay valid.
function swapTitleInHtml(html: string, oldTitle: string, newTitle: string):
    { html: string; hits: number } {
  if (!html || !oldTitle || oldTitle === newTitle) return { html, hits: 0 };
  const d = decodeWithMap(html);
  const at: number[] = [];
  for (let i = d.text.indexOf(oldTitle); i >= 0; i = d.text.indexOf(oldTitle, i + oldTitle.length)) {
    at.push(i);
  }
  if (!at.length) return { html, hits: 0 };
  const rep = escapeHtml(newTitle);
  let out = html;
  for (let k = at.length - 1; k >= 0; k--) {
    const i = at[k];
    out = out.slice(0, d.from[i]) + rep + out.slice(d.to[i + oldTitle.length - 1]);
  }
  return { html: out, hits: at.length };
}

// --- THE REST OF THE LISTING SAYS IT TOO -------------------------------------
//
// Ethan, 2026-09-03: "if we change something in the title and that change is
// something in the HTML spec table or the listing metafields, that needs to be
// changed there too so the listing remains consistent from the title to the
// rest. Example would be if we change the model number in the title, we need to
// change it everywhere in the listing."
//
// A title is not the only place a listing states a fact about itself. MPL's
// Sony ZV-E10 says "L-Mount" in FOUR places: the title, the Mount Type row of
// the description's spec table, the `custom.mount_type` metafield, and again
// inside `custom.title_attributes` — the JSON array PayMore's lister BUILDS the
// title from. Correcting the title alone leaves three copies of the error
// standing, and the spec table is exactly where a buyer looks to check what the
// title just told them.
//
// ⚠️ IT ONLY EVER CHANGES THE WORDS THE REVIEWER SAW MARKED. The changed run is
// computed with the SAME word-level head/tail diff the row draws on screen
// (`_ltRun` in speeks.js), so what this rewrites can never be wider than the
// green words somebody just read and approved. Nothing is inferred from the
// product and nothing is guessed: a title edit whose words cannot be found in a
// spec field changes the title and nothing else, and says so.
//
// ⚠️ ONE RUN, NOT A WORD-BY-WORD ALIGNMENT. "8 Core SR3QR 8 Thread" becomes
// "6 Core SR3QR 12 Thread" as ONE run with an unchanged middle, and it will not
// match the short value "8" that a Core Count field holds. That miss is
// deliberate: pairing "8"->"6" and "8"->"12" onto separate fields means deciding
// which bare number belongs to which key, and a bare number matches everything.
// A missed propagation is reported as "still says"; a wrong one is silent damage
// to the only description a buyer reads.

type SpecField = { k: string; v: string; at: string[] };
type Echo = { field: string; was: string; now: string; where: string[] };

// Prose, checklists and identifiers — none of them a statement of spec, and all
// three are ways to damage a listing quietly. A serial number that happens to
// contain the changed run is not a claim about the model, it is the identity of
// the unit in the box; `whats_include` is the accessory checklist (already
// carried, where it quotes the title, by the whole-title swap above); the
// condition fields are two paragraphs of English about scratches.
const ECHO_SKIP_KEY =
  /serial|barcode|\bupc\b|\bean\b|\bsku\b|\bqty\b|quantit|condition|descript|cosmetic|functional|includ|\bnote|categor|handle|\btag|image|photo|price|weight/i;

// A spec value is short, flat, and not a stand-in. The length cap keeps a
// paragraph out; the tag test keeps markup out of a string we are about to
// compare and rewrite; PLACEHOLDER is the same list the suggestion builder uses
// to refuse "VARIOUS" as a model.
function specish(v: string): boolean {
  const t = (v || "").trim();
  return !!t && t.length <= 120 && !/[<>\r\n]/.test(t) && !PLACEHOLDER.test(t);
}

const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

// ⚠️ NOT \b. The runs this matches start and end on punctuation as often as not
// — "f/3.5-5.6", "(2x8GB)", "24.2MP" — and \b in front of "(" is a boundary in
// the wrong place. The rule actually wanted is: not glued to a letter or a
// digit, so "SATA" never matches inside "eSATA" and "8GB" never inside "128GB".
//
// ⚠️ NOR HALF OF A DECIMAL. "." and "," are not letters or digits, so a run of
// "4" matched the front of "4.00GHz" — LEE's i7-6700K (MO01-5210A-E15, denied
// 2026-09-07) fixed "4 Thread" to "8 Thread" and the preview told the reviewer
// Processor Speed would become 8.00GHz. A number followed by ".00" or preceded
// by "1," is part of a bigger number, not a value of its own.
const runRe = (was: string) =>
  new RegExp(`(?<![A-Za-z0-9])(?<!\\d[.,])${escapeRe(was)}(?![A-Za-z0-9])(?![.,]\\d)`, "gi");

// ============ WHICH WORDS THE TITLE IS *NOT* THE ONLY PLACE FOR ==============
// Ethan, on a CPU/motherboard combo with no room for the words that name it:
// *"can you not safely give a recommendation on what can be subbed out — clock
// speed might not be as important as CPU Motherboard combo right?"*
//
// Right about the ranking, and the tool already holds it: `TITLE_SPECS` is the
// measured list of what earns title space, and Processor Speed is not on it.
// ⚠️ BUT ABSENCE FROM `TITLE_SPECS` MEANS "NOBODY MEASURED THAT FIELD", NOT
// "WORTHLESS". That list was built against phones, laptops and cameras; "LGA
// 1700 motherboard" is a real search. Deleting everything not on it would cut
// the socket to buy room — a worse title wearing a fix's clothes. And on the row
// that raised the question the trade does not even work: the gap is 22
// characters and the clock speed is 8.
//
// So this NAMES CANDIDATES AND EDITS NOTHING. The reviewer has to decide what
// comes out; the one thing they would otherwise go and check by hand is which of
// these words the LISTING still says on its own, and that is exactly what this
// answers. Cutting one of these loses it from the title only.
//
// ⚠️ AN ALLOW-LIST, NOT A DENY-LIST — the same one-directional safety as the
// noun gate. A field missing from here means we name one fewer candidate; a
// deny-list with a gap would name the BRAND. ("Motherboard Brand" and "CPU
// Model" do not appear in TITLE_SPECS verbatim, so "not in TITLE_SPECS" would
// have offered up "Gigabyte" and "Core I5-13600KF" as things to cut.)
const SECONDARY_SPEC =
  /^((processor|clock|memory|bus|write|read)\s+)?speed$|^socket$|^chipset$|^form\s+factor$|^cores?$|^thread\s+count$|^cache$|^interface$|^voltage$|^rpm$|^memory\s+(type|slots?)$|^expansion|^bus$/i;

// ⚠️ THE ORDER IS THE ONLY OPINION IN HERE, SO IT IS WRITTEN DOWN.
// Dropped cheapest-first and THE SOCKET IS LAST: "LGA 1700 motherboard" is a
// real search, while a clock speed is implied by the CPU model number standing
// next to it and a core count by the same. Ethan's own hand-typed fix for the
// OVL combo dropped the speed and the form factor and kept the socket, which is
// what this order produces.
const TRIM_RANK: [RegExp, number][] = [
  [/speed$/i, 1], [/^cores?$/i, 2], [/^thread\s+count$/i, 3], [/^cache$/i, 4],
  [/^voltage$/i, 5], [/^rpm$/i, 6], [/^memory\s+(type|slots?)$/i, 7],
  [/^interface$/i, 8], [/^expansion/i, 9], [/^bus$/i, 10],
  [/^form\s+factor$/i, 11], [/^chipset$/i, 12], [/^socket$/i, 13],
];
const trimRank = (k: string) =>
  (TRIM_RANK.find(([re]) => re.test(k.trim())) || [null, 99])[1] as number;

// Values the spec table states AND the title repeats, limited to the fields
// above, CHEAPEST FIRST. Uses `runRe` so the boundary rule is the one the rest
// of the tool uses — "ATX" must not match inside "microATX", "8GB" not inside
// "128GB".
// ⚠️ WHERE A MEASUREMENT GOES IS PART OF WHETHER IT WORKS.
// Ethan, on three phones with the size stuck on the end: *"do you think this
// is the best spot in the title for them?"* No — and PayMore's own catalogue
// settles it without ambiguity. EVERY phone and tablet title in the estate
// that already carries a screen size puts it IMMEDIATELY AFTER THE MODEL, and
// so does every laptop and every monitor:
//     WiFi Only Apple iPad Pro 12.9" 6th Gen 128GB Space Gray MP5X3LL/A
//     T-Mobile Samsung Galaxy Tab S9 FE 10.9" 128GB Gray SM-X518U
//     Dell Inspiron 3521 15.6" i3-3227U 1.9GHz 6GB RAM 500GB HDD
//
// Appending put it after the PART NUMBER — behind the one string in the title
// nobody searches, first to be cut when a search result truncates, and reading
// like a piece of the SKU. The rows it was actually producing:
//     Broken Unlocked Apple iPhone 14 128GB 26.2 MPUX3LL/A (Bad Battery 77%) 6.1"
//     T-Mobile Google Pixel 10a 128GB Obsidian GA10052-US NO SIM TRAY 6.3"
//     Apple MacBook Air L2RN2LDT9 Gold 15"
//
// ⚠️ NOT "BEFORE THE STORAGE", which looks equivalent on an iPhone and is not:
// "TracFone Samsung Galaxy A14 5G 4GB RAM 64GB" has TWO capacities and the
// Storage one is the second, so that rule lands the screen size in the middle
// of the memory. The model is the anchor, and the spec table's `Model` matches
// these titles verbatim ("iPhone Air", "Galaxy A14 5G", "iPad 1st Gen",
// "Kindle Colorsoft") because the same lister writes both.
//
// Falls back to appending — what it has always done — when there is no model
// to anchor to. Same length rule either way: an addition that does not fit is
// not made.
// ⚠️ A MEASUREMENT IS NOT A PART NUMBER, and titleWorthy's version of this test
// cannot tell them apart — "128GB" passes it (letters, digits, no vowel in "GB")
// which is harmless when the job is REJECTING a value for a title, and wrong
// when the job is finding a position IN one. This is the stricter reading, for
// placement only.
const TITLE_UNIT =
  /^\d+(\.\d+)?\s*(gb|tb|mb|kb|mm|cm|in|ft|hz|khz|mhz|ghz|mp|mah|w|wh|v|k|p|x|xl)$/i;

function isTitlePartCode(w: string): boolean {
  const v = String(w || "").trim();
  if (v.length < 5) return false;
  if (!/[A-Za-z]/.test(v) || !/\d/.test(v)) return false;
  if (TITLE_UNIT.test(v)) return false;
  if (!/^[A-Za-z0-9][A-Za-z0-9_\-/.]*$/.test(v)) return false;
  const letters = v.replace(/[^A-Za-z]/g, "");
  // ⚠️ THE VOWEL TEST NEEDS ENOUGH LETTERS TO BE A WORD. "A3140" (a real Beats
  // part number) and "A2727" are one letter and four digits, and that letter is
  // a vowel — so "has no vowel" said "not a part code" about the clearest part
  // codes in the sample. One or two letters IS the code.
  if (letters.length <= 2) return true;
  return squash(v).length >= 7 || !/[aeiou]/i.test(letters);
}

// WHERE A COLOUR GOES, measured rather than guessed — the same way the screen
// size was settled. Of the 207 titles across the estate that already carry their
// Color value, only 59 (29%) end on it; of the 148 that do not, 82 are followed
// by a PART NUMBER, which is the single dominant shape at nearly 7:1:
//
//   Google Nest Hub 1st Gen Smart Speaker White 10395A-H0A
//   Apple AirPods Max Wireless Over-Ear Headphones Silver MGYJ3AM/A
//   Beats Solo4 Wireless On-Ear Bluetooth Headphones Cloud Pink A3140
//
// (Ethan, 2026-09-04: "Color should probably also not be the last word as other
// listings have it in the middle I believe." It is not the middle — it is
// immediately before the part number.)
//
// ⚠️ THE MINORITY PATTERN IS REAL AND THIS RULE GETS IT SLIGHTLY WRONG. Twelve
// titles read "New HP 902XL T0A39AN Black Ink Cartridge", with the colour AFTER
// the part number and before the noun. 82 against 12 decides it, and the cost is
// a colour one word out of place on a row a person reads before approving.
function placeBeforePartCode(title: string, word: string): string | null {
  const w = title.trim().split(/\s+/);
  for (let i = w.length - 1; i >= 1; i--) {
    if (isTitlePartCode(w[i])) {
      return w.slice(0, i).concat(word, w.slice(i)).join(" ");
    }
  }
  return null;
}

function placeAfter(title: string, word: string, after: string): string | null {
  const m = after ? runRe(after).exec(title) : null;
  if (!m) return null;
  const end = m.index + m[0].length;
  return `${title.slice(0, end)} ${word}${title.slice(end)}`;
}

function alsoInSpecs(title: string, specs: Record<string, string> | undefined): string[] {
  if (!specs) return [];
  const hits: { v: string; rank: number }[] = [];
  for (const [k, raw] of Object.entries(specs)) {
    if (!SECONDARY_SPEC.test(String(k).trim())) continue;
    const v = String(raw || "").trim();
    // Long values are I/O port lists and the like — never a word somebody would
    // trim by hand, and they are not in the title anyway.
    if (!v || PLACEHOLDER.test(v) || v.length < 3 || v.length > 24) continue;
    if (!runRe(v).test(title)) continue;
    if (!hits.some(h => h.v === v)) hits.push({ v, rank: trimRank(k) });
  }
  return hits.sort((a, b) => a.rank - b.rank).map(h => h.v).slice(0, 4);
}

// ⚠️ MAKING ROOM IS ALLOWED ONLY BY DELETING A NAMED FACT THE LISTING STILL
// STATES — NEVER BY TRUNCATING.
// Ethan, having typed the fix by hand rather than being handed it: *"Can you
// give the actual recommended title to approve. I still feel for something I
// want simple and easy, stuff like this is too complicated and manual."* He is
// right — a finding that describes the edit and leaves you to make it is a
// worksheet, not a tool.
//
// The distinction from the old banned behaviour is the whole safety argument.
// `capTitle` cut on a word boundary from the END and once dropped the "4050"
// out of an Asus title to buy room for " Bundle" — it did not know what it was
// deleting. This deletes a value the SPEC TABLE STATES, chosen by name, in a
// fixed published order, the fewest that will do, and reports every one of them
// back so the row can print them in red. Nothing leaves the LISTING; the words
// leave the TITLE only, and the spec-echo subtraction rule already refuses to
// follow a trim into the fields (shortening is not correcting).
//
// Returns the shortened title and what came out, or null when it cannot be done
// inside the rules — in which case the finding goes back to naming the word and
// letting the reviewer choose.
function trimToFit(title: string, add: string,
                   specs: Record<string, string> | undefined) {
  const want = EBAY_TITLE_MAX - (add.length + 1);
  if (title.length <= want) return null;          // it already fits; not our job
  let t = title;
  const gone: string[] = [];
  for (const v of alsoInSpecs(title, specs)) {
    // ⚠️ THREE IS THE CAP. A title needing four facts removed to name itself is
    // not a title with a spacing problem, it is a listing somebody should look
    // at — and a suggestion that deletes half a title is one nobody will trust
    // enough to read the next one.
    if (gone.length >= 3) break;
    const next = t.replace(runRe(v), " ").replace(/\s+/g, " ").trim();
    if (!next || next.length >= t.length) continue;
    // Never leave a stub. Brand plus model is the floor.
    if (next.split(" ").length < 3) continue;
    t = next; gone.push(v);
    if (t.length <= want) return { title: t, gone };
  }
  return null;
}

// Matched case-insensitively, but what goes IN is written exactly as the
// reviewer approved it. The title is the sentence somebody just checked, and a
// spec table quietly Title-Casing it differently is a third version of the truth.
function replaceRun(v: string, was: string, now: string): string | null {
  if (!v || !was || !now) return null;
  if (!runRe(was).test(v)) return null;
  const out = v.replace(runRe(was), now).replace(/\s+/g, " ").trim();
  if (!out || out === v.trim() || PLACEHOLDER.test(out)) return null;
  return out;
}

// ⚠️ "THE SPEC TABLE STILL STATES THEM" WAS TRUE AND DID NOT PERSUADE. LEE,
// 2026-10-10, on an i9-12900K combo that lost "16 Core 3.20GHz" to fit "CPU
// Motherboard Combo": "Removing the core and speed for the cpu removes important
// info". It removes nothing a buyer needs — every i9-12900K is 16 cores at
// 3.20GHz — but the sentence pointed at the spec table, which a reviewer reading
// the TITLE does not think of. Naming the model number that still says it does.
// Returns that model number only when EVERY trimmed value is a clock, core or
// thread count; anything else has no CPU standing in for it.
function impliedByCpu(title: string, trimmed: string[]): string | null {
  if (!trimmed.length || !trimmed.every(v => /ghz|mhz|\bcores?\b|\bthreads?\b/i.test(v))) return null;
  const m = title.match(/\b(?:Core\s+)?(i[3579]-\d{4,5}[A-Z]{0,3}|Ultra\s+[579]\s+\d{3}[A-Z]{0,2}|Ryzen\s+(?:[3579]|Threadripper)\s+(?:PRO\s+)?\d{4}[A-Z0-9]{0,3}|Xeon\s+(?:[A-Z]+\s+)?(?:E[357]-)?[A-Z]?\d{4,5}[A-Z0-9-]*)\b/i);
  return m ? m[0] : null;
}

// ⚠️ TAKING WORDS OUT IS ONLY SAFE WHEN THEY WERE WRONG.
// Ethan, 2026-09-03: "subtraction only needs to occur if it's truly changing
// something to be correct. If we are just shortening the title, but not
// correcting a mistake, we shouldn't subtract from within the listing."
//
// That is the whole rule, and it is decidable from the finding that raised the
// row rather than guessed at. A name-wrong deletion means the words were untrue
// of the item — the Dell that says IPS when the panel is TN, the Micron whose
// (4x1GB) contradicts its own part number — and a field still stating them is
// stating something false. A repeated-phrase or truncated-title deletion means
// the words were merely redundant IN A TITLE; the spec field that holds them
// once is correct, and cutting them there would delete real information to make
// a title fit. "Factory Unlocked" trimmed off an 80-character title must never
// disappear out of the Network field where it belongs.
const CORRECTING_CODES = new Set<string>([
  "name-wrong", "name-garbled", "spec-conflict", "hardware-conflict",
]);

// The field with the run taken out, or null when what is left is not a value.
// ⚠️ A FIELD MUST NEVER BE EMPTIED. "Canon" removed from a Brand of "Canon" is
// not a correction, it is a deletion of the field, and the reviewer would have
// no way of knowing it happened from a line that says "Brand: Canon -> ".
function subtractRun(v: string, was: string): string | null {
  if (!v || !was || !runRe(was).test(v)) return null;
  const out = v.replace(runRe(was), " ")
    .replace(/\s+/g, " ").trim()
    // The spacing the removal left behind, not a rewrite: a run cut from inside
    // "For Canon MFT Mount" must not leave "For  MFT Mount" or " ,".
    .replace(/\s+([,;:)\]])/g, "$1").replace(/([(\[])\s+/g, "$1")
    .replace(/^[,;:\-\s]+|[,;:\-\s]+$/g, "").trim();
  if (!out || out === v.trim() || out.length < 2) return null;
  if (PLACEHOLDER.test(out)) return null;
  // Two adjacent alphanumerics somewhere: "(" or "-" alone is not a value.
  if (!/[A-Za-z0-9]{2}/.test(out)) return null;
  return out;
}

// The lister's JSON attribute arrays: [{key,value}, ...]. ⚠️ ANY OTHER SHAPE IS
// LEFT ALONE. `custom.condition` is a list of bare strings, and other fields may
// hold objects nobody here has seen; a shape we do not understand is one we do
// not edit.
function jsonPairs(raw: string): { key: string; value: string }[] | null {
  const t = (raw || "").trim();
  if (!t.startsWith("[")) return null;
  let j: unknown;
  try { j = JSON.parse(t); } catch { return null; }
  if (!Array.isArray(j) || !j.length) return null;
  const out: { key: string; value: string }[] = [];
  for (const e of j) {
    if (!e || typeof e !== "object" || Array.isArray(e)) return null;
    const o = e as Record<string, unknown>;
    if (typeof o.value !== "string" || typeof o.key !== "string") return null;
    out.push({ key: o.key, value: o.value });
  }
  return out;
}

// Every <td> pair in the description, with the VALUE cell's span in the original
// html. parseSpecs answers "what does it say"; this answers "where does it say
// it", which is what a rewrite needs. Same two-cell rule, so the two can never
// disagree about which rows are spec rows.
function specCells(html: string):
    { key: string; value: string; start: number; end: number }[] {
  const out: { key: string; value: string; start: number; end: number }[] = [];
  const tr = /<tr\b[\s\S]*?<\/tr>/gi;
  let m: RegExpExecArray | null;
  while ((m = tr.exec(html))) {
    const rowHtml = m[0], base = m.index;
    const td = /<td\b[^>]*>([\s\S]*?)<\/td>/gi;
    const cells: { inner: string; start: number; end: number }[] = [];
    let c: RegExpExecArray | null;
    while ((c = td.exec(rowHtml))) {
      const openLen = c[0].length - c[1].length - "</td>".length;
      cells.push({ inner: c[1],
                   start: base + c.index + openLen,
                   end: base + c.index + openLen + c[1].length });
    }
    if (cells.length !== 2) continue;
    const key = stripTags(cells[0].inner).replace(/[?:]+$/, "").trim();
    const value = stripTags(cells[1].inner);
    if (key && value) out.push({ key, value, start: cells[1].start, end: cells[1].end });
  }
  return out;
}

// Everywhere this listing writes a fact down, grouped by the VALUE rather than
// by the field name — the spec table calls it "Mount Type" and the metafield
// calls it `mount_type`, and they are one fact in two places. The name shown is
// the spec table's when it has one, because that is the name on the page the
// reviewer is looking at.
function collectSpecFields(html: string, mf: Record<string, string>): SpecField[] {
  const by = new Map<string, SpecField>();
  const add = (k: string, v: string, at: string, tabled: boolean) => {
    if (!k || ECHO_SKIP_KEY.test(k) || !specish(v)) return;
    const id = v.trim().toLowerCase();
    const f = by.get(id) || { k, v: v.trim(), at: [] };
    if (tabled) f.k = k;
    if (!f.at.includes(at)) f.at.push(at);
    by.set(id, f);
  };
  for (const cell of specCells(html)) add(cell.key, cell.value, "spec table", true);
  for (const [key, raw] of Object.entries(mf || {})) {
    if (ECHO_SKIP_KEY.test(key)) continue;
    const pairs = jsonPairs(raw);
    if (pairs) { for (const p of pairs) add(p.key || key, p.value, key, false); continue; }
    add(key, raw, key, false);
  }
  return [...by.values()];
}

// Mirror of `_ltRun` in speeks.js — deliberately the same diff, so the words
// this goes looking for are the words the reviewer saw marked.
function titleRun(from: string, to: string): { was: string; now: string } {
  const a = String(from || "").trim().split(/\s+/);
  const b = String(to || "").trim().split(/\s+/);
  let head = 0;
  while (head < a.length && head < b.length && a[head] === b[head]) head++;
  let tail = 0;
  while (tail < a.length - head && tail < b.length - head
         && a[a.length - 1 - tail] === b[b.length - 1 - tail]) tail++;
  return { was: a.slice(head, a.length - tail).join(" "),
           now: b.slice(head, b.length - tail).join(" ") };
}

// The run to carry into the rest of the listing. titleRun, widened by one
// unchanged neighbour when the change is a BARE NUMBER on both sides.
//
// ⚠️ "4" -> "8" IS NOT A FACT, "4 Thread" -> "8 Thread" IS. The i7-6700K's fix
// was a single digit, and a single digit is in every field that counts anything:
// Thread Count "4 Thread" was right to change, but a Core Count of "4" would have
// become 8 as well. Taking the next word from the title ("Thread") makes the run
// say which count it is, and only a field saying the same thing matches.
// A replacement only: a deletion is subtracted from fields solely when it
// corrects something (CORRECTING_CODES), and widening it would turn it into a
// replacement that skips that rule.
function echoRun(from: string, to: string): { was: string; now: string } {
  const a = String(from || "").trim().split(/\s+/);
  const b = String(to || "").trim().split(/\s+/);
  let head = 0;
  while (head < a.length && head < b.length && a[head] === b[head]) head++;
  let tail = 0;
  while (tail < a.length - head && tail < b.length - head
         && a[a.length - 1 - tail] === b[b.length - 1 - tail]) tail++;
  const run = () => ({ was: a.slice(head, a.length - tail).join(" "),
                       now: b.slice(head, b.length - tail).join(" ") });
  const bare = () => { const r = run();
    return !!r.was && !!r.now && !/[A-Za-z]/.test(r.was + r.now); };
  if (bare() && tail > 0) tail--;
  if (bare() && head > 0) head--;
  return run();
}

type EchoPlan = {
  html: string;
  cellHits: number;
  mfUpdates: { id: string; value: string }[];
  echoes: Echo[];
  stillSays: { field: string; value: string; where: string[] }[];
};

// What the rest of the listing should say once this title lands — and what it
// will go on saying that the title no longer does.
//
// ⚠️ THE DESCRIPTION IS SPLICED, NEVER REBUILT. Each write is bounded to the
// inside of one value <td>, and inside that cell the entity-aware map from
// swapTitleInHtml does the work — so a cell reading `Sony<div style="color:
// red"><br></div>` keeps its marker div, its attributes and its bytes, and only
// the run changes. A cell whose value is broken across a tag ("Alpha
// <span>A7C</span>") simply does not match, and is reported as still saying it.
// Whether the words being cut were WRONG, rather than merely surplus in a
// title. Read off the findings that raised the row — see CORRECTING_CODES.
function isCorrecting(findings: unknown): boolean {
  return Array.isArray(findings)
    && findings.some((f: any) => CORRECTING_CODES.has(String(f?.code || "")));
}

function planEchoes(html: string, mfs: { id: string; key: string; value: string }[],
                    was: string, now: string, nextTitle = "",
                    correcting = false): EchoPlan {
  const plan: EchoPlan = { html, cellHits: 0, mfUpdates: [], echoes: [], stillSays: [] };
  if (!was) return plan;
  const found = new Map<string, Echo>();
  const note = (field: string, oldV: string, newV: string, at: string) => {
    const id = oldV.trim().toLowerCase();
    const e = found.get(id) || { field, was: oldV.trim(), now: newV.trim(), where: [] };
    if (!e.where.includes(at)) e.where.push(at);
    found.set(id, e);
  };
  // ⚠️ A DELETION IS USUALLY A DE-DUPLICATION, AND THE SPEC FIELD IS RIGHT.
  // The commonest fix this tool makes is cutting a phrase the title said twice
  // — "PENTAX 50-200mm f/4-5.6 50-200mm f/4-5.6 DAL" — and the Model field says
  // it exactly ONCE, which is correct and must not be touched. Measured over the
  // live queue, reporting every deletion put 22 rows on the leftover list of
  // which 19 were de-duplications; the reviewer would have learned to ignore the
  // line, which is the same as not printing it. So a field is only "still
  // saying" it when the new title HAS STOPPED saying it.
  const lost = !!was && !runRe(was).test(nextTitle || "");
  // now === "" is a deletion. It is applied to the fields ONLY when the row was
  // raised by a finding that says the words were wrong (see CORRECTING_CODES);
  // otherwise the field keeps them and the reviewer is told, which is the
  // difference between fixing a listing and trimming one to fit.
  const nextFor = (v: string) =>
    now ? replaceRun(v, was, now)
        : (correcting && lost ? subtractRun(v, was) : null);
  // ⚠️ EVERY PLACE, NOT THE FIRST ONE. A leftover is grouped by value exactly as
  // a rewrite is, because it is the same fact in the same several places — the
  // Canon T2i states its Type in the spec table AND `custom.type` AND
  // `filter_attributes` AND `title_attributes`, and a line naming only the spec
  // table understates the work by three fields.
  const left = (field: string, value: string, at: string) => {
    if (!lost) return;
    const v = value.trim();
    const had = plan.stillSays.find(s => s.value.toLowerCase() === v.toLowerCase());
    if (had) { if (!had.where.includes(at)) had.where.push(at); return; }
    plan.stillSays.push({ field, value: v, where: [at] });
  };

  // The description, back to front so the earlier offsets stay valid — the same
  // reason swapTitleInHtml splices in reverse.
  const cells = specCells(plan.html);
  for (let i = cells.length - 1; i >= 0; i--) {
    const cell = cells[i];
    if (ECHO_SKIP_KEY.test(cell.key) || !specish(cell.value)) continue;
    if (!runRe(was).test(cell.value)) continue;
    const next = nextFor(cell.value);
    if (!next) { left(cell.key, cell.value, "spec table"); continue; }
    // Locate the run INSIDE the cell, entity-aware, and splice by offset.
    const inner = plan.html.slice(cell.start, cell.end);
    const d = decodeWithMap(inner);
    const at: number[] = [];
    const re = runRe(was);
    let mm: RegExpExecArray | null;
    while ((mm = re.exec(d.text))) at.push(mm.index);
    if (!at.length) { left(cell.key, cell.value, "spec table"); continue; }
    let outInner = inner;
    for (let k = at.length - 1; k >= 0; k--) {
      const s = at[k];
      // ⚠️ A SUBTRACTION TAKES ONE SPACE WITH IT. Splicing "" out of
      // "Digital SLR DSLR Camera" otherwise leaves " DSLR Camera" in the cell —
      // invisible in a browser, but it is what the next sweep reads back and
      // compares, and a value that gains a leading space every time it is edited
      // is a value that stops matching itself.
      let end = s + was.length - 1;
      if (!now && d.text[end + 1] === " ") end += 1;
      else if (!now && s > 0 && d.text[s - 1] === " ") {
        outInner = outInner.slice(0, d.from[s - 1]) + escapeHtml(now)
                 + outInner.slice(d.to[end]);
        continue;
      }
      outInner = outInner.slice(0, d.from[s])
               + escapeHtml(now)
               + outInner.slice(d.to[end]);
    }
    plan.html = plan.html.slice(0, cell.start) + outInner + plan.html.slice(cell.end);
    plan.cellHits += at.length;
    note(cell.key, cell.value, next, "spec table");
  }

  for (const f of mfs) {
    if (!f.id || ECHO_SKIP_KEY.test(f.key)) continue;
    const pairs = jsonPairs(f.value);
    if (pairs) {
      let touched = false;
      const outPairs = pairs.map(p => {
        if (ECHO_SKIP_KEY.test(p.key) || !specish(p.value)) return p;
        if (!runRe(was).test(p.value)) return p;
        const next = nextFor(p.value);
        if (!next) { left(p.key || f.key, p.value, f.key); return p; }
        touched = true;
        note(p.key || f.key, p.value, next, f.key);
        return { ...p, value: next };
      });
      if (touched) plan.mfUpdates.push({ id: f.id, value: JSON.stringify(outPairs) });
      continue;
    }
    if (!specish(f.value) || !runRe(was).test(f.value)) continue;
    const next = nextFor(f.value);
    if (!next) { left(f.key, f.value, f.key); continue; }
    plan.mfUpdates.push({ id: f.id, value: next });
    note(f.key, f.value, next, f.key);
  }

  plan.echoes = [...found.values()];
  return plan;
}

// The changed bytes and nothing else, for reading a splice back. A whole
// description is 6KB of markup nobody will check by eye, which is the same as
// not checking it.
function htmlDelta(a: string, b: string): { before: string; after: string } | null {
  if (a === b) return null;
  let i = 0;
  while (i < a.length && i < b.length && a[i] === b[i]) i++;
  let j = 0;
  while (j < a.length - i && j < b.length - i
         && a[a.length - 1 - j] === b[b.length - 1 - j]) j++;
  const pad = 60;
  return { before: a.slice(Math.max(0, i - pad), a.length - j + pad),
           after: b.slice(Math.max(0, i - pad), b.length - j + pad) };
}

// WHAT THE ECHOES WOULD DO TO THE WHOLE QUEUE, WITHOUT TOUCHING ANYTHING.
// ?echoes=1&store=ALL&secret= — every open row that has a suggestion, with the
// spec fields that suggestion would carry the change into and the ones it would
// leave saying the old thing.
//
// The sweep has been dry by default since the day it was written, and the spec
// echoes are the half that writes into the description a customer reads. This is
// how a rule change gets measured over 100 real listings before a reviewer meets
// it, which is exactly how the eight false-positive classes were found.
async function echoSweep(store: string, limit: number) {
  const q: any[] = await allRows(
    `listing_title_queue?store_code=eq.${store}&suggested_title=not.is.null`
    + `&select=sku,product_id,current_title,suggested_title,findings&limit=${limit}`);
  if (!q.length) return { store, examined: 0, rows: [] as any[] };
  const { shop, token } = await shopFor(store);
  const ids = [...new Set(q.map(r => String(r.product_id)))];
  const raw: Record<string, { html: string; mfs: { id: string; key: string; value: string }[] }> = {};
  const CHUNK = 25;
  for (let i = 0; i < ids.length; i += CHUNK) {
    const data = await shopifyGql(shop, token, `
      query($ids: [ID!]!) { nodes(ids: $ids) { ... on Product {
        id descriptionHtml
        metafields(first: 60) { edges { node { id key value } } }
      } } }`, { ids: ids.slice(i, i + CHUNK) });
    for (const n of (data?.nodes || [])) {
      if (!n?.id) continue;
      raw[String(n.id)] = {
        html: String(n.descriptionHtml || ""),
        mfs: (n.metafields?.edges || []).map((e: any) => ({
          id: String(e?.node?.id || ""), key: String(e?.node?.key || ""),
          value: String(e?.node?.value ?? ""),
        })),
      };
    }
  }
  const rows = q.map(r => {
    const x = raw[String(r.product_id)];
    if (!x) return { sku: r.sku, error: "product not readable in Shopify" };
    const run = echoRun(r.current_title || "", r.suggested_title || "");
    const plan = planEchoes(x.html, x.mfs, run.was, run.now, r.suggested_title || "",
                            isCorrecting(r.findings));
    return {
      sku: r.sku, from: r.current_title, to: r.suggested_title, run,
      specRows: plan.cellHits, metafields: plan.mfUpdates.length,
      alsoUpdated: plan.echoes, stillSays: plan.stillSays,
    };
  });
  return {
    store, examined: rows.length,
    withEcho: rows.filter((r: any) => (r.alsoUpdated || []).length).length,
    withLeftover: rows.filter((r: any) => (r.stillSays || []).length).length,
    rows,
  };
}

// ============ FIELD CORRECTIONS: THE LISTING, NOT JUST THE TITLE ==============
// Ethan, 2026-09-30, after three feedback fixes landed as titles only: "the idea
// of this system is the beginning parts of listing review by fixing titles and
// adjusting parts of the listing that reflected the poor title."
//
// planEchoes carries the WORDS the title changed into fields stating the same
// words. That works for a swap ("Point & Shoot" -> "SLR") and cannot work for a
// rewrite: "Might and Magic II Book One (PC, 1986)" -> "…Book One Secret of the
// Inner Sanctum (Apple II, 1986)" is one run from "II" to "PC,", which no field
// holds, so Platform went on saying PC, Game Name "II Book One", and the Meraki's
// Type "10 Gigabit" — under titles that had stopped saying so.
//
// So a fix can now name the FIELD and the value it should hold, and this writes
// that value everywhere the listing states that field:
//   - the spec-table row of that name in the description
//   - the metafield of that name (Game Name <-> custom.game_name)
//   - the entry of that name inside filter_attributes / title_attributes /
//     other_attributes, the arrays PayMore's lister builds from
//   - and, for a field with no spec-table row (What's Included), a literal copy
//     of its old value in the description — the "Items included in this sale"
//     line is that field printed.
// ⚠️ SET, NEVER CREATE. A field the listing does not have is reported back as
// not found, never invented: a new metafield needs a type and a definition this
// function has no business choosing.
// ⚠️ THE WHOLE VALUE IS REPLACED, because the reviewer approved a value, not a
// run. Inside a spec cell the old value is spliced out entity-aware (a cell's
// marker <div> survives); a cell whose text is broken across tags is left and
// reported, never rebuilt.
type FieldFix = { field: string; value: string };

const FIELD_ALIAS: Record<string, string> = {
  whatsincluded: "whatsinclude", included: "whatsinclude", notincluded: "notincluded",
};
const fieldId = (s: string) => {
  const k = String(s || "").toLowerCase().replace(/[^a-z0-9]/g, "");
  return FIELD_ALIAS[k] || k;
};

function parseFieldFixes(raw: unknown): FieldFix[] | string {
  if (raw == null) return [];
  if (!Array.isArray(raw)) return "fields must be a list of {field, value}";
  if (raw.length > 12) return "at most 12 field corrections at once";
  const out: FieldFix[] = [];
  for (const r of raw) {
    const field = String((r as any)?.field || "").trim();
    const value = String((r as any)?.value || "").replace(/\s+/g, " ").trim();
    if (!field || !value) return "every field correction needs a field and a value";
    if (value.length > 200 || /[<>]/.test(value)) return `the value for ${field} is not a plain value`;
    if (PLACEHOLDER.test(value)) return `"${value}" is a placeholder, not a value, for ${field}`;
    out.push({ field, value });
  }
  return out;
}

function planFieldFixes(html: string, mfs: { id: string; key: string; value: string }[],
                        fixes: FieldFix[]) {
  let out = html;
  let cellHits = 0;
  const mfUpdates = new Map<string, string>();
  const echoes: Echo[] = [];
  const notFound: string[] = [];
  const cur = (f: { id: string; value: string }) => mfUpdates.get(f.id) ?? f.value;
  for (const fix of fixes) {
    const id = fieldId(fix.field);
    const e: Echo = { field: fix.field, was: "", now: fix.value, where: [] };
    const saw = (v: string, at: string) => { if (!e.was) e.was = v.trim(); if (!e.where.includes(at)) e.where.push(at); };

    let tabled = false, already = false;
    const cells = specCells(out);
    for (let i = cells.length - 1; i >= 0; i--) {
      const c = cells[i];
      if (fieldId(c.key) !== id) continue;
      tabled = true;
      if (c.value.trim() === fix.value) { already = true; continue; }
      const inner = out.slice(c.start, c.end);
      const d = decodeWithMap(inner);
      const at = d.text.indexOf(c.value.trim());
      let next: string | null = null;
      if (at >= 0) next = inner.slice(0, d.from[at]) + escapeHtml(fix.value) + inner.slice(d.to[at + c.value.trim().length - 1]);
      else if (!/[<>]/.test(inner)) next = escapeHtml(fix.value);
      if (next === null) { notFound.push(`${fix.field} (spec table cell has markup inside it — edit by hand)`); continue; }
      out = out.slice(0, c.start) + next + out.slice(c.end);
      cellHits++;
      saw(c.value, "spec table");
    }

    let oldPlain = "";
    for (const f of mfs) {
      const pairs = jsonPairs(cur(f));
      if (pairs) {
        let touched = false;
        const np = pairs.map(p => {
          if (fieldId(p.key) !== id || p.value.trim() === fix.value) return p;
          touched = true; saw(p.value, f.key);
          return { ...p, value: fix.value };
        });
        if (touched) mfUpdates.set(f.id, JSON.stringify(np));
        continue;
      }
      if (fieldId(f.key) !== id) continue;
      if (cur(f).trim() === fix.value) { already = true; continue; }
      oldPlain = oldPlain || cur(f).trim();
      saw(cur(f), f.key);
      mfUpdates.set(f.id, fix.value);
    }

    // No row of its own in the spec table: the description prints the old value
    // somewhere else (What's Included is the "Items included in this sale" line).
    // Long values only — a literal swap of "PC" would find it inside other words.
    let swapped = false;
    if (!tabled && oldPlain.length >= 20) {
      const swap = swapTitleInHtml(out, oldPlain, fix.value);
      if (swap.hits) { out = swap.html; cellHits += swap.hits; saw(oldPlain, "description"); swapped = true; }
    }
    // ⚠️ WHAT'S INCLUDED IS PRINTED ONE ITEM PER LINE, not as the field's text.
    // BAL's Canon AE-1 (2026-09-30): whats_include "Shoulder/Neck Strap, Camera
    // Body Cap" is on the page as <span><div>Shoulder/Neck Strap</div></span>
    // <span><div>Camera Body Cap</div></span> under the title's own line — no
    // literal copy to swap. So the item lines are rewritten, in exactly that
    // shape, and ONLY when the lines after the title are the old field's items,
    // one for one. Anything else is a list somebody edited by hand, and it is
    // reported rather than overwritten.
    if (!tabled && !swapped && id === "whatsinclude" && oldPlain) {
      const box = /(Items included in this sale:[\s\S]*?<div\b[^>]*>)(\s*(?:<span><div>[\s\S]*?<\/div><\/span>\s*)+)(<\/div>)/i.exec(out);
      const items = box ? [...box[2].matchAll(/<span><div>([\s\S]*?)<\/div><\/span>/gi)].map(m => m[1]) : [];
      const oldItems = oldPlain.split(/\s*,\s*/).filter(Boolean);
      const tail = items.slice(items.length - oldItems.length).map(s => stripTags(s));
      if (box && items.length >= oldItems.length
          && tail.every((s, i) => s.toLowerCase() === oldItems[i].toLowerCase())) {
        const lead = items.slice(0, items.length - oldItems.length);
        const lines = [...lead, ...fix.value.split(/\s*,\s*/).filter(Boolean).map(escapeHtml)]
          .map(s => `<span><div>${s}</div></span>`).join("");
        // The whitespace either side of the lines is kept byte for byte.
        const indent = (/^\s*/.exec(box[2]) || [""])[0];
        const trail = (/\s*$/.exec(box[2]) || [""])[0];
        out = out.slice(0, box.index) + box[1] + indent + lines + trail + out.slice(box.index + box[0].length - box[3].length);
        cellHits++;
        saw(oldPlain, "description");
      } else {
        notFound.push(`${fix.field} (the description's item list does not match the field — edit it by hand)`);
      }
    }
    if (e.where.length) echoes.push(e);
    else if (!already) notFound.push(fix.field);
  }
  return { html: out, cellHits, mfUpdates, echoes, notFound };
}

async function handlePost(req: Request, scope: Scope) {
  const body = await req.json().catch(() => ({}));
  const action = String(body.action || "");
  // --- the notes have been carried into an ask ------------------------------
  // ⚠️ BEFORE THE store / productId GATES BELOW, because this acts on a LIST
  // spanning every store the reviewer holds — one ask covers the whole estate,
  // which is the point of grouping by rule rather than by row.
  //
  // ⚠️ IT MARKS THE NOTE READ, NOT THE RULE FIXED. Whether the rule then changed
  // is decided in a conversation this function cannot see. Stamping anything
  // stronger would let the panel claim a fix that never happened.
  if (action === "triaged") {
    const keys = Array.isArray(body.keys) ? body.keys : [];
    if (!keys.length) return json({ error: "keys required" }, 400);
    const stamp = { feedback_triaged_at: new Date().toISOString(),
                    feedback_triaged_by: scope.name };
    let n = 0;
    for (const k of keys.slice(0, 60)) {
      const st = String(k?.store || "").toUpperCase();
      const pid = String(k?.productId || "");
      // A store outside the reviewer's scope is skipped rather than refused: the
      // ask they were shown was built from their own scope, so a mismatch means
      // a stale tab, and failing the whole batch would leave the card up with no
      // way to clear it.
      if (!st || !pid || !scope.stores.includes(st)) continue;
      await sb(`listing_title_reviews?store_code=eq.${st}&product_id=eq.${encodeURIComponent(pid)}`
               + `&status=eq.denied`, {
        method: "PATCH", headers: { Prefer: "return=minimal" },
        body: JSON.stringify(stamp),
      });
      n++;
    }
    return json({ ok: true, triaged: n });
  }

  const store = String(body.store || "").toUpperCase();
  if (!scope.stores.includes(store)) {
    return json({ error: "forbidden", detail: `not your store: ${store}` }, 403);
  }
  const productId = String(body.productId || "");
  if (!productId) return json({ error: "productId required" }, 400);

  // --- RECHECK IT: the store fixed the title in Shopify by hand ---------------
  // Ethan, 2026-12-01: "When fixing titles via Shopify (SPEEKS Connect says to)
  // we should have those go back through the recheck like photos do." Before
  // this, a hand fix never met the check: listing_title_queue only shows a row
  // while ebay_catalog's title still equals the one we reviewed, so the hourly
  // catalog refresh quietly took the row OFF the list — right or wrong — and
  // nothing looked at the new title until the twice-daily sweep came round.
  // Now the store presses Recheck It: the LIVE Shopify title is read, the
  // catalogue row is brought up to date (so the queue and the next sweep agree
  // with what we just saw), and the RULES are run on it — the free half, never
  // the paid name check, which asks about the new title on its own nightly
  // pass. Still wrong: it stays on the list with what is wrong now.
  if (action === "recheck") {
    const was = (await rows(`listing_title_reviews?store_code=eq.${store}&product_id=eq.${encodeURIComponent(productId)}`
      + `&select=current_title,status,severity&limit=1`))[0];
    if (!was) return json({ error: "not reviewed", detail: "The title check has not looked at this listing yet." }, 409);
    const { shop, token } = await shopFor(store);
    const d = await shopifyGql(shop, token, `query($id: ID!) { product(id: $id) { id title handle totalInventory
        variants(first: 1) { nodes { sku price } } } }`, { id: productId });
    const p = d?.product;
    if (!p) return json({ error: "gone", detail: "This listing is no longer in Shopify." }, 409);
    const v = p.variants?.nodes?.[0] || {};
    const title = String(p.title || "");
    await sb(`ebay_catalog?store_code=eq.${store}&product_id=eq.${encodeURIComponent(productId)}`, {
      method: "PATCH", headers: { Prefer: "return=minimal" }, body: JSON.stringify({ title }) });
    await sweep(store, 1, false, true, false, false, [{
      store_code: store, product_id: productId, sku: String(v.sku || ""), title,
      product_handle: p.handle || null, price: v.price == null ? null : Number(v.price),
      quantity: Number(p.totalInventory || 0) }], scope.name);
    const now = (await rows(`listing_title_reviews?store_code=eq.${store}&product_id=eq.${encodeURIComponent(productId)}`
      + `&select=current_title,status,severity,findings,suggested_title&limit=1`))[0] || {};
    // Any open row is a line on the store's list (Could Be Better included).
    const flagged = now.status === "open";
    return json({ ok: true, changed: was.current_title !== title, title, passed: !flagged,
      status: now.status, severity: now.severity,
      findings: flagged ? (now.findings || []).map((f: any) => ({ code: f?.code, says: f?.says || "" })) : [] });
  }

  // ⚠️ ONLY EVER ACT ON WHAT THE QUEUE SAYS. A product id posted by a browser is
  // a request to act on a queued row, not a licence to retitle anything in the
  // catalogue. The view already refuses a row whose title moved under us.
  // ⚠️ REOPEN READS THE TABLE, NOT THE QUEUE VIEW. The view is status='open' by
  // definition, so looking a denied row up in it always fails — the one row
  // reopen exists to act on is the one row the queue cannot see.
  // ⚠️ FIELDS-ONLY READS THE TABLE TOO, at any status: its whole use is the
  // listing whose title was ALREADY fixed (status applied) and whose spec fields
  // were left saying the old thing. It still needs a row — this tool reviewed
  // the listing — so it is never a licence to edit an arbitrary product.
  const fieldsOnly = action === "fields" || action === "fields-preview";
  const fromTable = action === "reopen" || action === "send-back";
  const q: any[] = fromTable || fieldsOnly
    ? await rows(
        `listing_title_reviews?store_code=eq.${store}&product_id=eq.${encodeURIComponent(productId)}`
        // ⚠️ SEND BACK ALSO TAKES A BACKFILL ROW THAT IS STILL OPEN (Ethan, 2026-12-05:
        // "I can't confirm whether these are correct … I need to be able to send these to
        // the store … so it pops up on their feed"). A backfill row nobody has answered has
        // no denial to overrule, but the DM still needs to hand it to the store: same action,
        // same note, same mail — it just starts from open + backfill instead of denied.
        + (fieldsOnly ? "" : action === "send-back" ? "&or=(status.eq.denied,and(status.eq.open,backfill.is.true))" : `&status=eq.denied`)
        + `&select=product_id,sku,current_title,suggested_title,findings,basis&limit=1`)
    : await rows(
        `listing_title_queue?store_code=eq.${store}&product_id=eq.${encodeURIComponent(productId)}`
        + `&select=product_id,sku,current_title,suggested_title,findings,basis&limit=1`);
  const item = q[0];
  if (!item) {
    return json({ error: "not in the queue",
                  detail: "This row is no longer waiting on a decision — its title may have been changed in Shopify since the list was drawn. Reload the queue." }, 409);
  }

  if (action === "deny") {
    // ⚠️ WHICH ANSWER, NOT JUST THAT ONE WAS GIVEN. "The rule is wrong" and
    // "our title is right, eBay's copy is stale" both empty the row out of the
    // queue and mean opposite things about this tool. Counted together, every
    // rule would look broken in proportion to how often Marketplace Connect
    // failed to sync. The client says which; anything it does not recognise
    // falls back to the ordinary reading rather than being refused, because a
    // decision a reviewer has already made should never be lost to a typo.
    const asRaw = String(body.as || "").trim();
    const decidedAs = asRaw === "ebay-stale" ? "ebay-stale" : "not-a-problem";
    // ⚠️ "NOT A PROBLEM" NEEDS ITS WHY (Ethan, 2026-09-30): the note is the only
    // thing that says what to fix. "Ours Is Fine" is exempt — it says the rule
    // was right, and its note is never read into an ask.
    if (decidedAs === "not-a-problem" && !String(body.reason || "").trim()) {
      return json({ error: "reason required", detail: "Say why the title is fine — that note is how a wrong rule gets fixed." }, 400);
    }
    // ⚠️ A REASON IS A SENTENCE (Ethan, 2026-12-02) — same test as every tool
    // (reasonProblem in picture-quality / listing-review / listing-details).
    if (decidedAs === "not-a-problem") {
      const t = String(body.reason || "").trim();
      if (t.length < 15 || t.split(/\s+/).filter(w => /[a-z0-9]/i.test(w)).length < 3)
        return json({ error: "reason too short", detail: "Write a real reason — a short sentence (3 words or more) saying what the photo or the item shows. One-word answers like “Accurate” can’t be checked." }, 400);
    }
    await sb(`listing_title_reviews?store_code=eq.${store}&product_id=eq.${encodeURIComponent(productId)}`, {
      method: "PATCH", headers: { Prefer: "return=minimal" },
      body: JSON.stringify({
        status: "denied", decided_by: scope.name, decided_at: new Date().toISOString(),
        decided_as: decidedAs,
        decided_note: String(body.reason || "").slice(0, 300) || null,
        // ⚠️ A NEW DENIAL IS A NEW NOTE. The "read into an ask" stamp from an
        // earlier denial stayed on the row, so a row reopened or sent back
        // (0156) and then denied again went straight to Cleared — the second
        // note, the one answering our explanation, never reached the DM.
        feedback_triaged_at: null, feedback_triaged_by: null,
      }),
    });
    return json({ ok: true, denied: productId, decidedAs });
  }

  // Undo. A denial that cannot be taken back is a decision people hesitate over,
  // and hesitation is how a review queue stops being worked. Clearing the whole
  // decision rather than only the status: a row put back in the queue carrying
  // somebody's old note and timestamp would read as still decided.
  if (action === "reopen") {
    await sb(`listing_title_reviews?store_code=eq.${store}&product_id=eq.${encodeURIComponent(productId)}`, {
      method: "PATCH", headers: { Prefer: "return=minimal" },
      body: JSON.stringify({
        status: "open", decided_by: null, decided_at: null,
        decided_as: null, decided_note: null,
      }),
    });
    return json({ ok: true, reopened: productId });
  }

  // ⚠️ SENT BACK IS NOT UNDO. Ethan, 2026-10-22: when the rule review finds the
  // reviewer was mistaken, "put this back in the queue for the teams to fix on
  // SPEEKS Connect". Undo (reopen, above) erases the decision so the row reads
  // as never decided — right for a mis-click, wrong here, where the store needs
  // to be told WHY the row is back or the same person denies it again for the
  // same reason. So a note is required, it is shown on the row (returned_note,
  // migration 0156), and the original denial stays on the row as history.
  // DM and CEO only: it overrules a store's decision.
  if (action === "send-back") {
    if (!scope.corp) return json({ error: "forbidden", detail: "Only the DM or CEO can send a row back." }, 403);
    const note = String(body.note || "").trim().slice(0, 500);
    if (!note) return json({ error: "note required", detail: "Say why the suggestion was right — the store reads this on the row." }, 400);
    const back = await (await sb(`listing_title_reviews?store_code=eq.${store}&product_id=eq.${encodeURIComponent(productId)}&or=(status.eq.denied,and(status.eq.open,backfill.is.true))&select=current_title`, {
      method: "PATCH", headers: { Prefer: "return=representation" },
      body: JSON.stringify({
        // ⚠️ backfill: false (Ethan, 2026-12-05: "since those were backfill, those
        // should be sent to the stores' current piles"). A row sent back was the
        // DM's backfill until now and STAYED in it, so a store never saw what was
        // sent. Sending back is the DM handing it over: it joins the store's list.
        status: "open", backfill: false, returned_note: note, returned_by: scope.name,
        returned_at: new Date().toISOString(),
      }),
    })).json().catch(() => []);
    // The row went back into the store's queue silently until 2026-11-03 — no
    // card, no mail — so a store only found it by opening Listing Health. Mailed
    // to the store side of ec-view-titles (STORE_ROLES + EXTRA_ROLES above). Best-effort: the send-back already landed.
    if (Array.isArray(back) && back.length) {
      try {
        await sb("notify_queue", {
          method: "POST", headers: { Prefer: "return=minimal" },
          body: JSON.stringify({
            category: "categories", kind: "title_sent_back",
            title: `A title was sent back to ${store}`,
            body: `${String(back[0].current_title || "").slice(0, 120)} — ${note}`.slice(0, 300),
            link: "operations.html", store,
            audience_stores: [store],
            audience_roles: ["manager", "owner (manager)", "owner manager", "assistant manager"],
            audience_feature: TITLES_KEY,
            exclude_user: String(scope.name || "").trim().toLowerCase() || null,
            priority: "normal",
          }),
        });
      } catch (_) { /* best-effort */ }
    }
    return json({ ok: true, sentBack: productId });
  }

  // "preview" is approve's own reading half, stopped one line before it writes.
  // It exists so the confirm box can name the OTHER fields this will rewrite —
  // and it runs the same code the write runs, against the same live listing, a
  // second before it. A preview computed from a stored snapshot, or by a second
  // implementation on the client, would eventually describe a change that is not
  // the change being made, which is worse than showing nothing.
  if (action !== "approve" && action !== "preview" && !fieldsOnly) {
    return json({ error: `unknown action: ${action}` }, 400);
  }
  const fixes = parseFieldFixes(body.fields);
  if (typeof fixes === "string") return json({ error: "bad field corrections", detail: fixes }, 400);
  if (fieldsOnly && !fixes.length) return json({ error: "fields required" }, 400);

  const { shop, token } = await shopFor(store);

  // Fields-only keeps the title it has NOW — read live, because the row's
  // current_title is whatever the last sweep saw, which is the OLD title on
  // exactly the rows this exists for.
  if (fieldsOnly) {
    const live = await shopifyGql(shop, token,
      `query($id: ID!) { product(id: $id) { title } }`, { id: productId });
    item.current_title = String(live?.product?.title || "");
    if (!item.current_title) return json({ error: "product not readable in Shopify" }, 404);
  }

  // An edited title beats the suggestion always — the person is holding the
  // item. A row that arrived with no suggestion can ONLY be approved with one
  // typed, which is the point of leaving it null.
  const typed = String(body.title || "").replace(/\s+/g, " ").trim();
  const next = fieldsOnly ? item.current_title : (typed || String(item.suggested_title || ""));
  if (!next) {
    return json({ error: "a title is required",
                  detail: "This row has no suggested title — it needs one typed in before it can be approved." }, 400);
  }
  if (next.length > EBAY_TITLE_MAX) {
    return json({ error: "title too long",
                  detail: `eBay refuses a title over ${EBAY_TITLE_MAX} characters; this one is ${next.length}.` }, 400);
  }
  if (!fieldsOnly && next === item.current_title) {
    return json({ error: "nothing to change",
                  detail: "That is the title the listing already has." }, 400);
  }

  // ⚠️ THE DESCRIPTION CARRIES ITS OWN COPY OF THE TITLE.
  // PayMore's listing tool writes the title into the description body too — as
  // an <h1> at the top and again under "Items included in this sale". Caught on
  // the very first real approve: the product page showed the corrected title in
  // the title field and the old one in its own heading, two paragraphs apart.
  // Marketplace Connect renders that description verbatim inside its eBay
  // wrapper, so the stale copy would be on the eBay listing as well.
  //
  // The replacement is a LITERAL string swap of the exact old title, never HTML
  // surgery: we know precisely which characters to look for, so there is no
  // parsing to get wrong and no way to touch markup that does not contain it.
  // If the old title does not appear, nothing is written.
  // ⚠️ AND A THIRD COPY LIVES IN A METAFIELD. `whats_include` on BAL
  // MO04-1726A-E10 reads "Fractal Custom PC … Nvidia GeForce GTX 1060" — the
  // whole title, one GPU out of date, in a field the description swap below
  // cannot reach because it is not in descriptionHtml at all. Left alone, a
  // manager fixes the title and the tool's own `included` list still quotes the
  // old one back at them.
  let descriptionHtml: string | null = null;
  let descHits = 0;
  let specRows = 0;
  let html = "";
  const mfList: { id: string; key: string; namespace: string; type: string;
                  value: string }[] = [];
  // id -> the value to write. One map, so the title swap and the spec echoes
  // below cannot each send their own half of the same metafield.
  const mfChanged = new Map<string, string>();
  let alsoUpdated: Echo[] = [];
  let stillSays: EchoPlan["stillSays"] = [];
  // ⚠️ TWO READS, NOT ONE. These used to share a query, and shopifyGql throws on
  // ANY error in the response — so a metafields half that failed for its own
  // reasons (a throttle, a permission, a product with an awkward field) took the
  // descriptionHtml half down with it, into a catch that says nothing. The
  // description is the copy a customer reads; it does not get to depend on the
  // metafields call succeeding. Same lesson the Live Dashboard learned when one
  // store's ShopifyQL fault silently killed its orders query too.
  try {
    const cur = await shopifyGql(shop, token,
      `query($id: ID!) { product(id: $id) { descriptionHtml } }`, { id: productId });
    html = String(cur?.product?.descriptionHtml || "");
    if (html && item.current_title) {
      const swap = swapTitleInHtml(html, item.current_title, next);
      if (swap.hits) { html = swap.html; descHits = swap.hits; }
    }
  } catch {
    // A title fix that lands is worth more than one that fails over its own
    // footnote. The description staying stale is visible and recoverable; a
    // refused title change is the thing somebody came here to do.
  }
  try {
    // ⚠️ NAMESPACE AND TYPE ARE READ BECAUSE THE WRITE NEEDS THEM, NOT FOR
    // information. `metafieldsSet` identifies a metafield by ownerId +
    // namespace + key — there is NO `id` field on MetafieldsSetInput (asked of
    // the live API: ownerId, namespace, key, value, compareDigest, type). We
    // were sending `id`, which is a GraphQL VALIDATION error, so Shopify
    // rejected the whole mutation before touching anything and the catch below
    // swallowed it. Every metafield write this tool has ever made silently did
    // nothing until 2026-09-03.
    const cur = await shopifyGql(shop, token,
      `query($id: ID!) { product(id: $id) {
         metafields(first: 60) { edges { node { id namespace key type value } } }
       } }`, { id: productId });
    for (const e of (cur?.product?.metafields?.edges || [])) {
      const id = String(e?.node?.id || "");
      if (!id) continue;
      mfList.push({ id, key: String(e?.node?.key || ""),
                    namespace: String(e?.node?.namespace || ""),
                    type: String(e?.node?.type || ""),
                    value: String(e?.node?.value ?? "") });
    }
    if (item.current_title) {
      for (const f of mfList) {
        // A LITERAL swap here, deliberately unlike the description's. A
        // metafield holds plain text or JSON, not markup: there are no entities
        // to decode, and escaping what goes back in would write a literal
        // "&amp;" into a field that should hold an ampersand.
        if (f.value.includes(item.current_title)) {
          f.value = f.value.split(item.current_title).join(next);
          mfChanged.set(f.id, f.value);
        }
      }
    }
  } catch { /* the footnote's footnote */ }

  // ⚠️ AND THE SAME FACT IS WRITTEN DOWN AGAIN IN FIELDS THAT NEVER QUOTE THE
  // TITLE. The two swaps above only find a WHOLE copy of the old title. When a
  // title says "L-Mount" and so do the Mount Type row of the spec table, the
  // `mount_type` metafield and the `title_attributes` array the lister builds
  // titles from, fixing the title leaves the listing arguing with itself — and
  // the spec table is where a buyer goes to check what the title told them.
  // planEchoes carries the reviewer's own changed words into every field that
  // states them. Computed AFTER the swaps above so the two never write the same
  // field twice, and reported either way: what it changed, and what it could not
  // place and has left saying the old thing.
  {
    const run = echoRun(item.current_title || "", next);
    const plan = planEchoes(html, mfList, run.was, run.now, next,
                            isCorrecting(item.findings));
    if (plan.cellHits) { html = plan.html; specRows = plan.cellHits; }
    for (const u of plan.mfUpdates) mfChanged.set(u.id, u.value);
    alsoUpdated = plan.echoes;
    stillSays = plan.stillSays;
  }
  // The reviewer's named field corrections, LAST, on top of everything above —
  // an explicit "Platform = Apple II" beats whatever the run-carry did to the
  // same field, and a field it corrects is no longer "still saying" anything.
  let fieldsNotFound: string[] = [];
  if (fixes.length) {
    const ff = planFieldFixes(html, mfList.map(f => ({ ...f, value: mfChanged.get(f.id) ?? f.value })), fixes);
    if (ff.cellHits) { html = ff.html; specRows += ff.cellHits; }
    for (const [id, v] of ff.mfUpdates) mfChanged.set(id, v);
    const fixed = new Set(ff.echoes.map(e => fieldId(e.field)));
    alsoUpdated = [...alsoUpdated.filter(e => !fixed.has(fieldId(e.field))), ...ff.echoes];
    stillSays = stillSays.filter(s => !fixed.has(fieldId(s.field)));
    fieldsNotFound = ff.notFound;
  }
  // ⚠️ SET CONDITION TO BROKEN (Ethan, 2026-12-05, MPL Dell Inspiron MO03-3630A-R3R4: a Broken
  // title over an eBay setting of 3000 — "there should be a one click fix for this if it's just
  // changing condition"). The Condition row is written by the field correction above
  // ("Condition" = "Broken", with its own spec-row and echo rules). This adds the two settings
  // ebay-sync reads BEFORE that row: PayMore's ebay_condition (eBay's numeric id, 7000 = for
  // parts / not working) and, if somebody chose one in the Fix prompt, speeks.condition. Each is
  // written in its own namespace and type, as read. Only ever toward Broken: the opposite
  // direction (a working item) needs the item in hand and stays a store decision.
  if (String(body.resolve || "").startsWith("condition-")) {
    for (const f of mfList) {
      if (f.key === "ebay_condition" && f.value.trim() !== "7000") mfChanged.set(f.id, "7000");
      else if (f.namespace === "speeks" && f.key === "condition" && !/broken|for\s+parts/i.test(f.value)) mfChanged.set(f.id, "Broken");
    }
  }
  if (descHits || specRows) descriptionHtml = html;
  // Back to the field the id belongs to, because the write is addressed by
  // namespace + key. `type` is passed through unchanged: a metafield that has a
  // definition will be validated against it, and re-stating the type it already
  // has is the only way to be sure we are not proposing a new one.
  const mfById = new Map(mfList.map(f => [f.id, f]));
  // ⚠️ A JSON METAFIELD TAKES JSON (Ethan, 2026-12-05, MPL Dell: "Value is invalid JSON:
  // unexpected character: 'Broken'"). The Condition field correction found a json-typed
  // metafield holding the condition and offered it the bare word Broken. Shopify refused it —
  // and because metafieldsSet is ONE batch, it also refused the eBay setting (7000) sent beside
  // it, which was fine. A value that is not already valid JSON is wrapped in the shape the field
  // already has: a list type or an existing array gets [value], anything else gets "value".
  const forType = (type: string, was: string, value: string): string => {
    if (!/^json$|^list\./.test(type)) return value;
    try { JSON.parse(value); return value; } catch { /* wrap below */ }
    let arr = /^list\./.test(type);
    if (!arr) { try { arr = Array.isArray(JSON.parse(was)); } catch { /* not an array */ } }
    return JSON.stringify(arr ? [value] : value);
  };
  const staleMetafields = [...mfChanged].map(([id, value]) => {
    const f = mfById.get(id);
    return f ? { namespace: f.namespace, key: f.key, type: f.type, value: forType(f.type, f.value, value) } : null;
  }).filter(Boolean) as { namespace: string; key: string; type: string; value: string }[];

  if (action === "preview" || action === "fields-preview") {
    return json({ ok: true, preview: true, title: next,
                  descriptionCopies: descHits, specRows,
                  metafields: staleMetafields.length,
                  alsoUpdated, stillSays,
                  ...(fieldsNotFound.length ? { fieldsNotFound } : {}) });
  }
  // ⚠️ BROKEN MEANS EBAY ONLY (Ethan, 2026-12-05: "if it ever switches something to broken, we
  // need to take it off of the online store and keep it just for eBay … the sales channel
  // online store needs to be turned off, and then the no tag needs to be applied to take it off
  // of PayMore's Megastore"; the tag is literally "no", for every store). It runs FIRST, before
  // the condition is written, and a refusal stops everything with its reason: a listing must not
  // end up with the condition changed and still on the storefront (or the reverse) without the
  // store being told. Both calls are safe to repeat. The opposite direction — Broken back to
  // working — re-publishes and removes "no", but only a person with the item in hand can say
  // what grade it is now, so no button writes that.
  const toBroken = fieldsOnly && (body.resolve === "condition-metafield" || body.resolve === "condition-broken");
  let offStore: { channel: boolean; tag: boolean } | null = null;
  if (toBroken) {
    try {
      const pubs = await shopifyGql(shop, token, `{ publications(first: 25) { nodes { id name } } }`);
      const online = (pubs?.publications?.nodes || []).find((n: any) => /^online store$/i.test(String(n?.name || "").trim()));
      if (!online) return json({ error: "could not take it off the online store",
        detail: "Shopify showed no Online Store sales channel for this shop, so nothing was changed." }, 422);
      const un = await shopifyGql(shop, token, `
        mutation($id: ID!, $input: [PublicationInput!]!) {
          publishableUnpublish(id: $id, input: $input) { userErrors { field message } }
        }`, { id: productId, input: [{ publicationId: online.id }] });
      const ue1 = un?.publishableUnpublish?.userErrors || [];
      if (ue1.length) return json({ error: "could not take it off the online store",
        detail: ue1.map((e: any) => e.message).join("; ").slice(0, 300) + " Nothing else was changed." }, 422);
      const tg = await shopifyGql(shop, token, `
        mutation($id: ID!, $tags: [String!]!) { tagsAdd(id: $id, tags: $tags) { userErrors { field message } } }`,
        { id: productId, tags: ["no"] });
      const ue2 = tg?.tagsAdd?.userErrors || [];
      if (ue2.length) return json({ error: "took it off the online store but could not add the no tag",
        detail: ue2.map((e: any) => e.message).join("; ").slice(0, 300) + " The condition was not changed yet." }, 422);
      offStore = { channel: true, tag: true };
    } catch (e) {
      return json({ error: "could not take it off the online store",
        detail: `${String((e as Error)?.message || e).slice(0, 260)} — Shopify may need to allow this app to manage sales channels and tags. Nothing was changed.` }, 422);
    }
  }
  if (fieldsOnly && !descriptionHtml && !staleMetafields.length && !offStore) {
    return json({ error: "nothing to change",
                  detail: fieldsNotFound.length
                    ? `No field of these names on this listing: ${fieldsNotFound.join(", ")}.`
                    : "Every field already says that." }, 400);
  }

  // Fields-only with nothing in the description to change sends no
  // productUpdate at all — re-sending an unchanged title is a write for nothing.
  let saved = next;
  if (!fieldsOnly || descriptionHtml) {
    const data = await shopifyGql(shop, token, `
      mutation($input: ProductInput!) {
        productUpdate(input: $input) {
          product { id title }
          userErrors { field message }
        }
      }`, { input: { id: productId, ...(fieldsOnly ? {} : { title: next }),
                     ...(descriptionHtml ? { descriptionHtml } : {}) } });
    const errs = data?.productUpdate?.userErrors || [];
    if (errs.length) {
      return json({ error: "shopify refused the change",
                    detail: errs.map((e: any) => `${(e.field || []).join(".")}: ${e.message}`).join("; ") }, 422);
    }
    saved = data?.productUpdate?.product?.title || next;
  }

  // ⚠️ A SEPARATE MUTATION, AFTER the title has landed, and its failure is
  // swallowed. Same rule the descriptionHtml read follows: a title fix that
  // lands is worth more than one that fails over its own footnote. Folding these
  // into the productUpdate input would let a metafield the API refuses take the
  // title change down with it.
  let metafieldsFixed = 0;
  // ⚠️ AND WHEN IT DOES NOT LAND, SAY SO. The reviewer was shown these fields in
  // the confirm box and clicked yes to all of them; a swallowed failure would
  // leave the listing half-corrected while the screen said it was done, which is
  // the silent no-op that hid the &amp; bug for a week.
  let metafieldsLeft = 0;
  // ⚠️ AND THE REASON IS KEPT. "Could not be saved" with no cause is how the
  // `id` bug survived: the message read as bad luck rather than as a mutation
  // that had never been valid.
  let metafieldsWhy = "";
  if (staleMetafields.length) {
    try {
      const res = await shopifyGql(shop, token, `
        mutation($mf: [MetafieldsSetInput!]!) {
          metafieldsSet(metafields: $mf) { userErrors { field message } }
        }`, {
        mf: staleMetafields.map(m => ({ ownerId: productId, namespace: m.namespace,
                                        key: m.key, type: m.type, value: m.value })),
      });
      const ue = res?.metafieldsSet?.userErrors || [];
      if (!ue.length) {
        metafieldsFixed = staleMetafields.length;
      } else {
        // The batch is all-or-nothing, so one refused field refused them all. Try each on its
        // own: the ones Shopify accepts land, and only the refused ones are reported.
        const whys: string[] = [];
        for (const m of staleMetafields) {
          try {
            const one = await shopifyGql(shop, token, `
              mutation($mf: [MetafieldsSetInput!]!) {
                metafieldsSet(metafields: $mf) { userErrors { field message } }
              }`, { mf: [{ ownerId: productId, namespace: m.namespace, key: m.key, type: m.type, value: m.value }] });
            const e1 = one?.metafieldsSet?.userErrors || [];
            if (e1.length) { metafieldsLeft++; whys.push(`${m.key}: ${e1.map((e: any) => e.message).join("; ")}`); }
            else metafieldsFixed++;
          } catch (e) { metafieldsLeft++; whys.push(`${m.key}: ${String((e as Error)?.message || e)}`); }
        }
        metafieldsWhy = whys.join(" | ").slice(0, 300);
      }
    } catch (e) {
      metafieldsLeft = staleMetafields.length;
      metafieldsWhy = String((e as Error)?.message || e).slice(0, 300);
    }
  }

  // The ledger first, then the queue row. `current_title` is overwritten by the
  // next sweep, so without the move row there would be no record anywhere of
  // what the listing used to be called.
  await sb("listing_title_moves", {
    method: "POST", headers: { Prefer: "return=minimal" },
    body: JSON.stringify({
      store_code: store, product_id: productId, sku: item.sku,
      before_title: item.current_title, after_title: saved,
      // A fields-only correction is recorded as an edit with an unchanged
      // title: the ledger is where "who changed Platform, and when" lives.
      edited: fieldsOnly || (!!typed && typed !== String(item.suggested_title || "")),
      basis: item.basis, findings: item.findings || [], applied_by: scope.name,
      // Which spec fields moved with the title. Without this the ledger says
      // a title changed on Sep 3 and nothing about the four other places on
      // the same listing that changed with it.
      spec_changes: alsoUpdated,
    }),
  });
  // A fields-only correction decides nothing about the title, so it leaves the
  // queue row exactly where it was.
  if (!fieldsOnly) {
    await sb(`listing_title_reviews?store_code=eq.${store}&product_id=eq.${encodeURIComponent(productId)}`, {
      method: "PATCH", headers: { Prefer: "return=minimal" },
      body: JSON.stringify({
        status: "applied", applied_title: saved,
        decided_by: scope.name, decided_at: new Date().toISOString(),
      }),
    });
    // ebay_catalog still holds the old title until the next catalogue sweep, and
    // the queue view keys off it — so patch it here too, or the row sits in the
    // queue looking undone until that sweep runs.
    await sb(`ebay_catalog?store_code=eq.${store}&product_id=eq.${encodeURIComponent(productId)}`, {
      method: "PATCH", headers: { Prefer: "return=minimal" },
      body: JSON.stringify({ title: saved, updated_at: new Date().toISOString() }),
    }).catch(() => { /* cosmetic only; the next sweep fixes it */ });
  } else if ((body.resolve === "spec-conflict" || body.resolve === "condition-metafield") && (specRows || metafieldsFixed || offStore)) {
    // THE TITLE IS RIGHT (Ethan, 2026-12-02): a spec-conflict answered by fixing
    // the field to match the title. The row is done — the title stays, so a
    // recheck against the catalogue's day-old description would only flag it
    // again. Still a flag (it was wrong when listed), the same as an approve.
    await sb(`listing_title_reviews?store_code=eq.${store}&product_id=eq.${encodeURIComponent(productId)}`, {
      method: "PATCH", headers: { Prefer: "return=minimal" },
      body: JSON.stringify({ status: "applied", applied_title: saved, decided_by: scope.name, decided_at: new Date().toISOString(),
        decided_note: body.resolve === "condition-metafield" ? "the Condition row and the eBay condition setting were set to Broken to match the title"
          : "the title was right — the spec table was changed to match it" }),
    });
  }

  // descHits is reported because a SILENT no-op is what hid this for weeks: the
  // approve said ok, the title changed, and nobody could tell from the answer
  // whether the description had been carried along or quietly skipped.
  return json({ ok: true, applied: productId, title: saved,
                ...(offStore ? { offStore } : {}),
                descriptionCopies: descHits,
                ...(specRows ? { specRows } : {}),
                ...(metafieldsFixed ? { metafieldsFixed } : {}),
                ...(metafieldsLeft ? { metafieldsLeft, metafieldsWhy } : {}),
                ...(alsoUpdated.length ? { alsoUpdated } : {}),
                ...(fieldsNotFound.length ? { fieldsNotFound } : {}),
                // ⚠️ REPORTED EVEN THOUGH NOTHING WAS DONE ABOUT IT. A field
                // still stating what the title just stopped stating is the one
                // outcome a reviewer has to hear about — it is the case this
                // whole feature exists to end, and the case it cannot settle
                // on its own (a deletion has no replacement value to write).
                ...(stillSays.length ? { stillSays } : {}) });
}

// --- routing ----------------------------------------------------------------

Deno.serve(async (req: Request) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: corsHeaders });
  try {
    const url = new URL(req.url);
    const pin = req.headers.get("x-user-pin") || "";
    const view = url.searchParams.get("view") || "";

    if (req.method === "POST" || view === "review" || view === "counts"
        || view === "feedback") {
      const scope = await scopeFor(pin, req.method === "GET");
      // A stale sessionStorage PIN outlives a PIN change and lands exactly here.
      if (!scope) {
        return json({ error: "unauthorized",
                      detail: "no matching user, or title review is not switched on for you" }, 401);
      }
      if (req.method === "POST") return await handlePost(req, scope);

      if (view === "counts") {
        // ⚠️ COUNT ONLY, NO SHOPIFY READ. This runs on a timer on the deck; the
        // gathering half (?view=feedback) costs a product read per store and is
        // fetched only when somebody asks for the ask.
        const [open, worst, noted] = await Promise.all([
          totals(scope.stores), worstFor(scope.stores), notedCount(scope.stores)]);
        return json({
          scope: { name: scope.name, role: scope.role, stores: scope.stores, corp: scope.corp },
          titles: open, titlesWorst: worst, noted,
        });
      }

      // ?view=feedback — the denials that carry a note, grouped by rule, with
      // the listing's own fields and a ready-to-paste ask. Read-only, and
      // deliberately NOT part of the review payload: it costs a Shopify read per
      // store and the panel loads it only when somebody asks for it.
      if (view === "feedback") {
        const days = Math.min(Math.max(Number(url.searchParams.get("days") || 30), 1), 180);
        const fb = await feedbackFor(scope.stores, days);
        return json({ scope: { name: scope.name, role: scope.role, stores: scope.stores },
                      ...fb, ask: buildAsk(fb) });
      }

      const asked = (url.searchParams.get("store") || "").toUpperCase();
      const store = scope.stores.includes(asked) ? asked : scope.stores[0];
      const [queue, counts, ebay, denied, staff] = await Promise.all([
        queueFor(store), totals(scope.stores), ebayScope(store), deniedFor(store),
        rows("users?select=name,role,store").catch(() => [])]);
      // ⚠️ RESOLVED HERE, NOT ON THE WAY IN. The tag is the fact Shopify holds;
      // the person is a lookup that changes when somebody is renamed or leaves,
      // and writing it down would freeze it wrong. The panel falls back to the
      // tag itself, which still tells you who a leaver was.
      const listerIx = listerIndex(staff || []);
      const listers: Record<string, string> = {};
      for (const r of [...queue, ...(denied?.rows || [])]) {
        const t = (r as any).listerTag;
        if (t && !(t in listers)) listers[t] = listerFrom([String(t)], listerIx, store)?.name || String(t);
      }
      return json({
        scope: { name: scope.name, role: scope.role, stores: scope.stores, corp: scope.corp },
        store, queue, counts, ebayScope: ebay, denied, listers,
      });
    }

    // --- what the analyser actually sees, for one SKU ------------------------
    // ?peek=1&store=OVL&sku=...&secret= — the spec table and the What's Included
    // list exactly as parseIncluded resolves them, plus the analysis.
    //
    // This exists because the FIRST dry run of this function proposed adding
    // "Bundle" to 21 of 25 titles, including a single video game. Reading the
    // real metafield is the only way to tell a bundle from a box that mentions
    // its own charging cable, and guessing at it from the outside is what
    // produced the bad rule.
    // --- CARRY A CHANGE INTO THE SPEC FIELDS OF A TITLE ALREADY CHANGED ------
    // ?respec=1&store=OVL&sku=…&was=1TB&now=960GB&secret=   (dry run)
    // …&apply=1                                             (writes)
    //
    // The approve does this as part of saving a title. This is the same work for
    // a title that has ALREADY moved — because the approve's metafield half
    // failed (the `id` bug above), or because somebody edited the title in
    // Shopify by hand, which happens constantly. Without it a half-corrected
    // listing has no route back: the row has left the queue, and approve refuses
    // a title the product already has.
    //
    // ⚠️ DRY BY DEFAULT, like every other sweep in this function. `apply=1` is
    // the only thing here that writes, and it never touches the title.
    // ⚠️ ALIGN NAMED BROKEN LISTINGS (Ethan, 2026-12-06, after the audit: "fix all of those
    // listings and align all of them … our system should cover this going forward"). A one-off
    // for the SKUs passed in ?skus=, toward Broken only: the Condition row, the eBay settings,
    // the tag "no" and the Online Store channel off, and Broken at the front of the title when
    // it fits in 80 characters (else the title is left and reported). DRY unless apply=1, and
    // each listing is re-read live first, so a listing that is already aligned is untouched
    // and the whole run can be repeated.
    if (url.searchParams.get("fixbroken") === "1") {
      if (url.searchParams.get("secret") !== SECRET) return json({ error: "forbidden" }, 403);
      const st = (url.searchParams.get("store") || "").toUpperCase();
      const skus = (url.searchParams.get("skus") || "").split(",").map(x => x.trim()).filter(Boolean);
      const apply = url.searchParams.get("apply") === "1";
      if (!STORES.includes(st) || !skus.length) return json({ error: "store and skus are required" }, 400);
      const { shop, token } = await shopFor(st);
      const results: any[] = [];
      for (const sku of skus) {
        const r: any = { sku, did: [], skipped: [], errors: [] };
        results.push(r);
        try {
          const cat: any[] = await rows(`ebay_catalog?store_code=eq.${st}&sku=eq.${encodeURIComponent(sku)}&select=product_id`);
          const pid = cat[0]?.product_id;
          if (!pid) { r.errors.push("not in the catalogue"); continue; }
          const d = await shopifyGql(shop, token, `
            query($id: ID!) { product(id: $id) {
              title descriptionHtml tags
              metafields(first: 60) { edges { node { id namespace key type value } } }
              resourcePublicationsV2(first: 20) { nodes { isPublished publication { id name } } }
            } }`, { id: pid });
          const pr = d?.product;
          if (!pr) { r.errors.push("not found in Shopify"); continue; }
          r.title = pr.title;
          const mfs = (pr.metafields?.edges || []).map((e: any) => ({ id: String(e.node.id), namespace: String(e.node.namespace), key: String(e.node.key),
            type: String(e.node.type), value: String(e.node.value ?? "") }));
          // 1. channel and tag
          const online = (pr.resourcePublicationsV2?.nodes || []).find((x: any) => x?.isPublished && /^online store$/i.test(String(x?.publication?.name || "").trim()));
          if (online) {
            r.did.push("take off the Online Store channel");
            if (apply) {
              const un = await shopifyGql(shop, token, `mutation($id: ID!, $input: [PublicationInput!]!) { publishableUnpublish(id: $id, input: $input) { userErrors { message } } }`,
                { id: pid, input: [{ publicationId: online.publication.id }] });
              const ue = un?.publishableUnpublish?.userErrors || [];
              if (ue.length) { r.errors.push("channel: " + ue.map((e: any) => e.message).join("; ")); continue; }
            }
          }
          if (!(pr.tags || []).some((t: string) => String(t).toLowerCase() === "no")) {
            r.did.push('add the tag "no"');
            if (apply) {
              const tg = await shopifyGql(shop, token, `mutation($id: ID!, $tags: [String!]!) { tagsAdd(id: $id, tags: $tags) { userErrors { message } } }`, { id: pid, tags: ["no"] });
              const ue = tg?.tagsAdd?.userErrors || [];
              if (ue.length) { r.errors.push("tag: " + ue.map((e: any) => e.message).join("; ")); continue; }
            }
          }
          // 2. the Condition row, the eBay settings, and the title
          let html = String(pr.descriptionHtml || "");
          const mfNew = new Map<string, string>();
          const cond = String(parseSpecs(html)["Condition"] || "").trim();
          if (!/broken|for\s+parts/i.test(cond)) {
            const ff = planFieldFixes(html, mfs, [{ field: "Condition", value: "Broken" }]);
            if (ff.cellHits) { html = ff.html; r.did.push(`set the Condition row to Broken (was "${cond || "empty"}")`); }
            for (const [id, v] of ff.mfUpdates) mfNew.set(id, v);
          }
          for (const f of mfs) {
            if (f.key === "ebay_condition" && f.value.trim() !== "7000") mfNew.set(f.id, "7000");
            else if (f.namespace === "speeks" && f.key === "condition" && !/broken|for\s+parts/i.test(f.value)) mfNew.set(f.id, "Broken");
          }
          let newTitle = "";
          if (!BROKEN_WORD.test(pr.title)) {
            // ?settitle= (one SKU per call): the exact title to use instead of Broken + the old one,
            // for a listing whose old title is too long to take the prefix.
            const forced = skus.length === 1 ? (url.searchParams.get("settitle") || "").replace(/\s+/g, " ").trim() : "";
            const next = forced || `Broken ${pr.title}`.replace(/\s+/g, " ").trim();
            if (next.length <= EBAY_TITLE_MAX) {
              newTitle = next;
              const sw = swapTitleInHtml(html, pr.title, next);
              if (sw.hits) html = sw.html;
              r.did.push(`title -> "${next}"`);
            } else r.skipped.push(`title not changed: Broken in front is ${next.length} characters, over ${EBAY_TITLE_MAX}`);
          }
          const htmlChanged = html !== String(pr.descriptionHtml || "");
          if (apply && (newTitle || htmlChanged)) {
            const up = await shopifyGql(shop, token, `mutation($input: ProductInput!) { productUpdate(input: $input) { userErrors { field message } } }`,
              { input: { id: pid, ...(newTitle ? { title: newTitle } : {}), ...(htmlChanged ? { descriptionHtml: html } : {}) } });
            const ue = up?.productUpdate?.userErrors || [];
            if (ue.length) { r.errors.push("product: " + ue.map((e: any) => e.message).join("; ")); continue; }
          }
          for (const [id, value] of mfNew) {
            const f = mfs.find(m => m.id === id)!;
            const v = /^json$|^list\./.test(f.type) ? (() => { try { JSON.parse(value); return value; } catch { return JSON.stringify(/^list\./.test(f.type) || /^\[/.test(f.value.trim()) ? [value] : value); } })() : value;
            r.did.push(`metafield ${f.namespace}.${f.key}: ${f.value} -> ${v}`);
            if (apply) {
              const m1 = await shopifyGql(shop, token, `mutation($mf: [MetafieldsSetInput!]!) { metafieldsSet(metafields: $mf) { userErrors { message } } }`,
                { mf: [{ ownerId: pid, namespace: f.namespace, key: f.key, type: f.type, value: v }] });
              const ue = m1?.metafieldsSet?.userErrors || [];
              if (ue.length) r.errors.push(`metafield ${f.key}: ` + ue.map((e: any) => e.message).join("; "));
            }
          }
          if (apply && newTitle) {
            await sb(`ebay_catalog?store_code=eq.${st}&product_id=eq.${encodeURIComponent(pid)}`, { method: "PATCH", headers: { Prefer: "return=minimal" },
              body: JSON.stringify({ title: newTitle, updated_at: new Date().toISOString() }) }).catch(() => {});
          }
          if (!r.did.length && !r.skipped.length) r.did.push("already aligned");
        } catch (e) { r.errors.push(String((e as Error)?.message || e).slice(0, 300)); }
      }
      return json({ ok: true, store: st, applied: apply, results });
    }

    // ⚠️ BROKEN-LISTING AUDIT — READ ONLY (Ethan, 2026-12-06: "are there any other listings with
    // the wrong conditions, tags or channels activated based on conditions set?"). A Broken
    // listing must say Broken in the title or the Condition row, carry eBay condition 7000,
    // have the tag "no", and be OFF the Online Store channel (eBay only). Reads Shopify for
    // every catalogue row whose title starts "Broken" or whose Condition is Broken, and lists
    // what disagrees. Writes nothing, asks no model, costs nothing.
    if (url.searchParams.get("audit") === "broken") {
      if (url.searchParams.get("secret") !== SECRET) return json({ error: "forbidden" }, 403);
      const out: any = {};
      for (const st of STORES) {
        const only = (url.searchParams.get("store") || "").toUpperCase();
        if (only && only !== st) continue;
        const cat: any[] = [];
        for (let off = 0; ; off += 1000) {
          const page: any[] = await rows(`ebay_catalog?store_code=eq.${st}&or=(title.ilike.Broken*,condition.eq.Broken)&select=product_id,sku,title,condition&order=sku&limit=1000&offset=${off}`);
          cat.push(...page);
          if (page.length < 1000) break;
        }
        const { shop, token } = await shopFor(st);
        const problems: any[] = [];
        let checked = 0, fine = 0;
        for (let i = 0; i < cat.length; i += 25) {
          const chunk = cat.slice(i, i + 25);
          const data = await shopifyGql(shop, token, `
            query($ids: [ID!]!) { nodes(ids: $ids) { ... on Product {
              id tags
              metafields(first: 60) { edges { node { key value } } }
              resourcePublicationsV2(first: 20) { nodes { isPublished publication { name } } }
            } } }`, { ids: chunk.map(c => c.product_id) });
          const by = new Map<string, any>((data?.nodes || []).filter(Boolean).map((n: any) => [n.id, n]));
          for (const c of chunk) {
            const n = by.get(c.product_id);
            if (!n) { problems.push({ sku: c.sku, title: String(c.title || "").slice(0, 60), issues: ["not found in Shopify (gone or unpublished from the catalogue)"] }); continue; }
            checked++;
            const mf: Record<string, string> = {};
            for (const e of (n.metafields?.edges || [])) { const k = String(e?.node?.key || ""); if (k && !mf[k]) mf[k] = String(e?.node?.value ?? ""); }
            const tags: string[] = (n.tags || []).map((t: unknown) => String(t));
            const online = (n.resourcePublicationsV2?.nodes || []).some((x: any) => x?.isPublished && /^online store$/i.test(String(x?.publication?.name || "").trim()));
            const checkout = isCheckoutSku(c.sku);
            const issues: string[] = [];
            const titleBroken = BROKEN_WORD.test(String(c.title || ""));
            const condBroken = c.condition === "Broken";
            if (!checkout) {
              if (titleBroken && !condBroken) issues.push(`title says Broken, Condition says ${c.condition || "nothing"}`);
              if (condBroken && !titleBroken) issues.push("Condition says Broken, title does not");
              if ((mf["ebay_condition"] || "").trim() !== "7000") issues.push(`eBay condition setting is ${mf["ebay_condition"] || "missing"}, not 7000`);
            }
            if (online) issues.push("still on the Online Store channel");
            if (!tags.some(t => t.toLowerCase() === "no")) issues.push('missing the "no" tag');
            if (issues.length) problems.push({ sku: c.sku, title: String(c.title || "").slice(0, 60), checkout, issues });
            else fine++;
          }
        }
        out[st] = { broken: cat.length, readInShopify: checked, allCorrect: fine, problems };
      }
      return json({ ok: true, audit: "broken", note: "read only; -CheckOut SKUs are only held to the channel and tag rules", ...out });
    }

    if (url.searchParams.get("respec")) {
      if (url.searchParams.get("secret") !== SECRET) return json({ error: "forbidden" }, 403);
      const st = (url.searchParams.get("store") || "").toUpperCase();
      const sku = url.searchParams.get("sku") || "";
      const was = (url.searchParams.get("was") || "").trim();
      const now = (url.searchParams.get("now") || "").trim();
      if (!STORES.includes(st) || !sku || !was) {
        return json({ error: "store, sku and was are required" }, 400);
      }
      const cat: any[] = await rows(
        `ebay_catalog?store_code=eq.${st}&sku=eq.${encodeURIComponent(sku)}`
        + `&select=product_id,title&limit=1`);
      if (!cat[0]) return json({ error: `no catalog row for ${st} ${sku}` }, 404);
      const { shop, token } = await shopFor(st);
      const productId = String(cat[0].product_id);
      const d = await shopifyGql(shop, token,
        `query($id: ID!) { product(id: $id) { title descriptionHtml
           metafields(first: 60) { edges { node { id namespace key type value } } } } }`,
        { id: productId });
      const html = String(d?.product?.descriptionHtml || "");
      const mfs = (d?.product?.metafields?.edges || []).map((e: any) => ({
        id: String(e?.node?.id || ""), key: String(e?.node?.key || ""),
        namespace: String(e?.node?.namespace || ""), type: String(e?.node?.type || ""),
        value: String(e?.node?.value ?? ""),
      }));
      const byId = new Map(mfs.map((f: any) => [f.id, f]));
      const plan = planEchoes(html, mfs, was, now, String(d?.product?.title || ""),
                              url.searchParams.get("correcting") === "1");
      const writes = plan.mfUpdates.map(u => {
        const f: any = byId.get(u.id);
        return f ? { namespace: f.namespace, key: f.key, type: f.type, value: u.value } : null;
      }).filter(Boolean) as any[];
      const out: Record<string, unknown> = {
        store: st, sku, title: d?.product?.title,
        was, now, specRows: plan.cellHits, metafields: writes.length,
        alsoUpdated: plan.echoes, stillSays: plan.stillSays,
        applied: false,
      };
      if (url.searchParams.get("apply") === "1") {
        if (plan.cellHits) {
          const r1 = await shopifyGql(shop, token, `
            mutation($input: ProductInput!) {
              productUpdate(input: $input) { userErrors { field message } }
            }`, { input: { id: productId, descriptionHtml: plan.html } });

          out.descriptionErrors = r1?.productUpdate?.userErrors || [];
        }
        if (writes.length) {
          const r2 = await shopifyGql(shop, token, `
            mutation($mf: [MetafieldsSetInput!]!) {
              metafieldsSet(metafields: $mf) { userErrors { field message } }
            }`, { mf: writes.map(w => ({ ownerId: productId, ...w })) });
          out.metafieldErrors = r2?.metafieldsSet?.userErrors || [];
        }
        out.applied = true;
      }
      return json(out);
    }

    // --- WHAT SHOPIFY WILL ACTUALLY ACCEPT FOR A METAFIELD WRITE -------------
    // ?mfschema=1&store=OVL&secret= — introspection, writes nothing.
    //
    // Here because the metafield half of an approve failed on the first real one
    // and a swallowed error tells nobody WHY. `MetafieldsSetInput` identifies a
    // metafield by ownerId + namespace + key, and whether it also takes an `id`
    // has changed between API versions — which is exactly the kind of thing to
    // ask the API rather than remember.
    if (url.searchParams.get("mfschema")) {
      if (url.searchParams.get("secret") !== SECRET) return json({ error: "forbidden" }, 403);
      const st = (url.searchParams.get("store") || "OVL").toUpperCase();
      const { shop, token } = await shopFor(st);
      const d = await shopifyGql(shop, token,
        `{ __type(name: "MetafieldsSetInput") { inputFields {
             name type { kind name ofType { kind name } } } } }`);
      return json({ apiVersion: SHOPIFY_API_VERSION, shop,
                    inputFields: (d?.__type?.inputFields || []).map((f: any) => ({
                      name: f.name,
                      type: f.type?.name || f.type?.ofType?.name,
                      required: f.type?.kind === "NON_NULL",
                    })) });
    }

    // --- what the spec echoes would do, over the whole queue ----------------
    if (url.searchParams.get("echoes")) {
      if (url.searchParams.get("secret") !== SECRET) {
        return json({ error: "forbidden" }, 403);
      }
      const asked = (url.searchParams.get("store") || "").toUpperCase();
      const list = asked === "ALL" ? STORES : STORES.includes(asked) ? [asked] : [];
      if (!list.length) return json({ error: "store required" }, 400);
      const limit = Math.min(Number(url.searchParams.get("limit") || 300), 1000);
      const out = [];
      for (const st of list) out.push(await echoSweep(st, limit));
      return json({ stores: out });
    }

    // ?nouns=1&store=ALL&secret=[&limit=400][&offset=0] — READ-ONLY CENSUS
    // behind the missing-noun check. It answers one question: when the tool says
    // "the title never says what the item IS" and then offers no fix, IS THE
    // WORD SITTING IN THE LISTING ALL ALONG? `Collection` is the DEPARTMENT
    // ("Computer Part") and is deliberately barred as a suggestion;
    // `Sub-Collection` is the SHELF ("CPU & Motherboard Combos"), and the shelf
    // is where PayMore keeps the product word. This prints the whole
    // Sub-Collection vocabulary per store so that answer is measured across five
    // catalogues rather than inferred from the one row that raised the question.
    // --- the same ask, dry, without a PIN -----------------------------------
    // ?feedback=1&store=OVL,LEE&secret=[&days=]  — READ ONLY, and deliberately
    // separate from ?view=feedback: the panel route is what a reviewer presses
    // and it STAMPS the notes as read afterwards. This one never writes, so the
    // gathering half can be dry-run against live data the way every other half
    // of this function was measured before it was allowed near a catalogue.
    if (url.searchParams.get("feedback")) {
      if (url.searchParams.get("secret") !== SECRET) {
        return json({ error: "forbidden" }, 403);
      }
      const asked = (url.searchParams.get("store") || "").toUpperCase();
      const stores = asked && asked !== "ALL"
        ? asked.split(",").map(x => x.trim()).filter(Boolean)
        : ["OVL", "LEE", "WSP", "MPL", "BAL"];
      const days = Math.min(Math.max(Number(url.searchParams.get("days") || 30), 1), 180);
      const fb = await feedbackFor(stores, days);
      // &text=1 prints the ask itself rather than the JSON around it, which is
      // the whole thing being checked.
      if (url.searchParams.get("text")) {
        return new Response(buildAsk(fb),
          { headers: { ...corsHeaders, "Content-Type": "text/plain; charset=utf-8" } });
      }
      return json({ ...fb, ask: buildAsk(fb) });
    }

    // --- WHERE DOES A COLOUR ACTUALLY GO IN A TITLE? ------------------------
    // ?colors=1&store=ALL&secret=[&limit=][&offset=]  — READ ONLY.
    //
    // Ethan, 2026-09-04: "Color should probably also not be the last word as
    // other listings have it in the middle I believe." The screen-size
    // placement was settled by measuring the estate rather than by either of us
    // guessing, and the same question deserves the same answer: of the titles
    // that ALREADY carry their colour, where do the people who wrote them put
    // it, and what follows it when it is not last?
    //
    // Only titles that already contain the Color value count. A title without
    // one says nothing about the convention.
    if (url.searchParams.get("colors")) {
      if (url.searchParams.get("secret") !== SECRET) {
        return json({ error: "forbidden" }, 403);
      }
      const asked = (url.searchParams.get("store") || "").toUpperCase();
      const list = asked === "ALL" ? STORES : STORES.includes(asked) ? [asked] : [];
      if (!list.length) return json({ error: "store required" }, 400);
      const limit = Math.min(Number(url.searchParams.get("limit") || 400), 600);
      const offset = Math.max(Number(url.searchParams.get("offset") || 0), 0);
      let withColor = 0, inTitle = 0, last = 0;
      const after: Record<string, number> = {};
      const tailShapes: Record<string, number> = {};
      const samples: any[] = [];
      for (const st of list) {
        const cat: any[] = await rows(
          `ebay_catalog?store_code=eq.${st}&select=sku,product_id,title`
          + `&order=sku&limit=${limit}&offset=${offset}`);
        const { shop, token } = await shopFor(st);
        const ids = [...new Set(cat.map(c => String(c.product_id)).filter(Boolean))];
        const extras = await extrasFor(shop, token, ids);
        for (const c of cat) {
          const e = extras[String(c.product_id)];
          const col = String(e?.specs?.["Color"] || "").trim();
          if (!col || PLACEHOLDER.test(col)) continue;
          withColor++;
          const title = String(c.title || "");
          const words = title.trim().split(/\s+/);
          // Where the colour's LAST word sits, so a two-word colour ("Space
          // Grey") is measured by where it ends rather than where it starts.
          const colWords = col.trim().split(/\s+/).map(w => norm(w)).filter(Boolean);
          let at = -1;
          for (let i = 0; i + colWords.length <= words.length; i++) {
            let hit = true;
            for (let j = 0; j < colWords.length; j++) {
              if (norm(words[i + j]) !== colWords[j]) { hit = false; break; }
            }
            if (hit) { at = i + colWords.length - 1; break; }
          }
          if (at < 0) continue;
          inTitle++;
          const rest = words.slice(at + 1);
          if (!rest.length) { last++; continue; }
          // What FOLLOWS a colour that is not last. This is the half that says
          // where a colour should be INSERTED, rather than only that it is not
          // always at the end.
          after[norm(rest[0])] = (after[norm(rest[0])] || 0) + 1;
          // And the shape of the tail, because "a part number" matters more
          // than which part number.
          const shape = rest.map(w =>
            /^\d+(\.\d+)?("|in|gb|tb|mp|hz)?$/i.test(w) ? "<num>"
              : /^[A-Z0-9][A-Z0-9\-\/]{4,}$/.test(w) ? "<partno>"
                : w.toLowerCase()).join(" ");
          tailShapes[shape] = (tailShapes[shape] || 0) + 1;
          if (samples.length < 40) samples.push({ store: st, sku: c.sku, color: col, title });
        }
      }
      const top = (o: Record<string, number>, n: number) =>
        Object.entries(o).sort((a, b) => b[1] - a[1]).slice(0, n)
          .map(([k, v]) => `${v} x ${k}`);
      return json({
        withColorSpec: withColor,
        colourInTitle: inTitle,
        lastWord: last,
        notLast: inTitle - last,
        pctLast: inTitle ? Math.round((last / inTitle) * 100) : null,
        // The two questions that decide a placement rule.
        wordAfterColour: top(after, 25),
        tailShape: top(tailShapes, 25),
        samples,
      });
    }

    if (url.searchParams.get("nouns")) {
      if (url.searchParams.get("secret") !== SECRET) {
        return json({ error: "forbidden" }, 403);
      }
      const asked = (url.searchParams.get("store") || "").toUpperCase();
      const list = asked === "ALL" ? STORES : STORES.includes(asked) ? [asked] : [];
      if (!list.length) return json({ error: "store required" }, 400);
      // ⚠️ Bounded on purpose. OVL alone is 1376 products = 56 Shopify calls at
      // CHUNK 25, and the runtime kills a request long before the catalogue ends.
      // Page it with &offset= rather than raising this.
      const limit = Math.min(Number(url.searchParams.get("limit") || 400), 600);
      const offset = Math.max(Number(url.searchParams.get("offset") || 0), 0);
      const out = [];
      for (const st of list) {
        const cat: any[] = await rows(
          `ebay_catalog?store_code=eq.${st}&select=sku,product_id,title`
          + `&order=sku&limit=${limit}&offset=${offset}`);
        const { shop, token } = await shopFor(st);
        const ids = [...new Set(cat.map(c => String(c.product_id)).filter(Boolean))];
        const extras = await extrasFor(shop, token, ids);
        const vocab: Record<string, number> = {};
        const flagged: any[] = [];
        for (const c of cat) {
          const e = extras[String(c.product_id)];
          const sub = String(e?.specs?.["Sub-Collection"] || "").trim();
          if (sub) vocab[sub] = (vocab[sub] || 0) + 1;
          // The REAL analyser, on the rules basis — a census that reimplemented
          // the predicate would measure something the product does not do.
          const a = analyse({
            store_code: st, product_id: String(c.product_id), sku: String(c.sku),
            title: String(c.title || ""), product_handle: null, price: null,
            quantity: 0,
          } as Row, e, null, null);
          const f = a.findings.find(x => x.code === "missing-noun");
          if (!f) continue;
          flagged.push({
            sku: c.sku, title: c.title, severity: f.severity, fixable: f.fixable,
            suggested: a.suggested,
            collection: String(e?.specs?.["Collection"] || ""),
            sub, type: String(e?.specs?.["Type"] || ""),
          });
        }
        out.push({
          store: st, examined: cat.length,
          missingNoun: flagged.length,
          noFixOffered: flagged.filter(f => !f.fixable).length,
          subCollectionKnown: Object.values(vocab).reduce((a, b) => a + b, 0),
          subCollections: Object.entries(vocab).sort((a, b) => b[1] - a[1])
            .map(([v, n]) => `${n} x ${v}`),
          flagged,
        });
      }
      return json({ stores: out });
    }

    if (url.searchParams.get("peek")) {
      if (url.searchParams.get("secret") !== SECRET) {
        return json({ error: "forbidden" }, 403);
      }
      const store = (url.searchParams.get("store") || "").toUpperCase();
      const sku = url.searchParams.get("sku") || "";
      const cat: any[] = await rows(
        `ebay_catalog?store_code=eq.${store}&sku=eq.${encodeURIComponent(sku)}`
        + `&select=store_code,sku,product_id,title,price,quantity&limit=1`);
      if (!cat[0]) return json({ error: `no catalog row for ${store} ${sku}` }, 404);
      const { shop, token } = await shopFor(store);
      const extras = await extrasFor(shop, token, [cat[0].product_id]);
      const e = extras[cat[0].product_id];
      // ?peek=…&raw=1 — the metafields and the description verbatim, which
      // extrasFor deliberately throws away (it keeps only what the analyser
      // needs). This is the view for "where else does this value live", which
      // is a different question from "what does the analyser think".
      //
      // ?peek=…&echo=<a title> — WHAT APPROVING THAT TITLE WOULD REWRITE in the
      // rest of the listing, and what it would leave saying the old thing.
      // Reads only: it runs the same planEchoes the approve runs and prints the
      // plan. Dry running is how every other half of this tool was measured
      // before it was allowed near a live catalogue, and the spec echoes are the
      // half that writes to the description a customer reads.
      let rawMf: Record<string, string> | null = null;
      let rawDesc = "";
      let echoPlan: Record<string, unknown> | null = null;
      const wantEcho = (url.searchParams.get("echo") || "").trim();
      if (url.searchParams.get("raw") || wantEcho) {
        const d = await shopifyGql(shop, token,
          `query($id: ID!) { product(id: $id) { descriptionHtml
             metafields(first: 60) { edges { node { id namespace key type value } } } } }`,
          { id: cat[0].product_id });
        const html = String(d?.product?.descriptionHtml || "");
        const mfs: { id: string; key: string; value: string }[] = [];
        rawMf = {};
        for (const eg of (d?.product?.metafields?.edges || [])) {
          const n = eg?.node; if (!n) continue;
          rawMf[`${n.namespace}.${n.key} (${n.type})`] = String(n.value ?? "").slice(0, 600);
          if (n.id) mfs.push({ id: String(n.id), key: String(n.key || ""),
                               value: String(n.value ?? "") });
        }
        if (url.searchParams.get("raw")) rawDesc = html;
        if (wantEcho) {
          const cur = String(cat[0].title || "");
          const run = echoRun(cur, wantEcho);
          const plan = planEchoes(html, mfs, run.was, run.now, wantEcho,
            url.searchParams.get("correcting") === "1"
              || isCorrecting(analyse({
                   store_code: store, product_id: cat[0].product_id, sku: cat[0].sku,
                   title: cur, product_handle: null,
                   price: cat[0].price == null ? null : Number(cat[0].price),
                   quantity: cat[0].quantity || 0, wantNames: true,
                 }, e, null, null, null, null).findings));
          echoPlan = {
            from: cur, to: wantEcho, run,
            alsoUpdated: plan.echoes,
            stillSays: plan.stillSays,
            specRows: plan.cellHits,
            metafields: plan.mfUpdates.length,
            // The bytes that would change in the description, so a splice can be
            // read rather than trusted.
            descriptionDiff: plan.cellHits
              ? htmlDelta(html, plan.html) : null,
          };
        }
      }
      // &market=1 exercises the eBay half for ONE item, which the sweep cannot
      // be aimed at (it walks oldest-swept-first by design). This is how the
      // model-not-found check gets tested against a known-bad title rather than
      // against whatever happened to be at the head of the queue.
      const wantMkt = url.searchParams.get("market") === "1";
      let modelReal: boolean | null = null;
      let modelExample: string | null = null;
      let brandReal: boolean | null = null;
      const probe: Record<string, unknown> = {};
      if (wantMkt) {
        const browse = await browseFor(store);
        const ownRows: any[] = await rows(
          `ebay_live?store_code=eq.${store}&select=item_id`);
        const ownIds = new Set<string>(
          ownRows.map((r: any) => String(r.item_id || "")).filter(Boolean));
        const sm = specModel(e?.specs);
        const title = cat[0].title || "";
        if (!sm) {
          probe.skipped = "no Brand + Model in the Shopify spec table, so nothing to ask about";
        } else {
          brandReal = await brandIsReal(sm.brand, browse, ownIds, title);
          const v = await modelIsReal(sm.brand, sm.model, browse, ownIds, title);
          modelReal = v.real; modelExample = v.example;
          // Every rung of the broadening ladder, so a verdict can be argued with
          // rather than just believed.
          const ladder: unknown[] = [];
          const parts = sm.model.trim().split(/\s+/);
          for (let take = parts.length; take >= 1; take--) {
            const q = `${sm.brand} ${parts.slice(0, take).join(" ")}`.trim();
            const hits = await browse(q, undefined, 20);
            const others = hits === null ? [] : otherSellers(hits, ownIds, title);
            ladder.push({ q, hits: hits === null ? "could not ask" : hits.length,
                          others: others.length,
                          enough: others.length >= MODEL_MIN_CORPUS,
                          named: others.length ? modelNamed(sm.model, others) : null,
                          sample: others.slice(0, 3).map((h: any) => String(h?.title || "").slice(0, 70)) });
            if (others.length >= MODEL_MIN_CORPUS) break;
          }
          probe[`${sm.brand} ${sm.model}`] = { modelVerdict: modelReal, brandVerdict: brandReal, ladder };
        }
      }
      return json({
        store, sku, title: cat[0].title,
        ...(rawMf && rawDesc ? { metafields: rawMf, descriptionHtml: rawDesc } : rawMf && !wantEcho ? { metafields: rawMf } : {}),
        ...(echoPlan ? { echo: echoPlan } : {}),
        // The product's Shopify tags, so a lister_tag that resolved to nobody
        // can be looked at rather than guessed about.
        tags: e?.tags || [],
        specKeys: Object.keys(e?.specs || {}),
        specs: e?.specs || {},
        included: e?.included || [],
        ...(wantMkt ? { modelProbe: probe } : {}),
        analysis: analyse({
          store_code: store, product_id: cat[0].product_id, sku: cat[0].sku,
          title: cat[0].title || "", product_handle: null,
          price: cat[0].price == null ? null : Number(cat[0].price),
          quantity: cat[0].quantity || 0,
          // peek is the investigation route, so the name checks always report
          // here — that is what it is for.
          wantNames: true,
        }, e, null, modelReal, modelExample, brandReal),
      });
    }

    // --- the sweep ----------------------------------------------------------
    // DRY RUN IS THE DEFAULT. `save=1` writes queue rows and needs the secret;
    // no path here ever writes a listing.
    if (url.searchParams.get("sweep")) {
      const save = url.searchParams.get("save") === "1";
      if (save && url.searchParams.get("secret") !== SECRET) {
        return json({ error: "forbidden", detail: "saving the queue needs the sweep secret" }, 403);
      }
      const asked = (url.searchParams.get("store") || "").toUpperCase();
      const list = asked === "ALL" ? STORES : STORES.includes(asked) ? [asked] : [];
      if (!list.length) {
        return json({ error: "store required", detail: `one of ${STORES.join(", ")}, or ALL` }, 400);
      }
      // The biggest store holds 798 in-scope products and a rules-only pass over
      // 400 of them takes ~6 seconds, so a cap that cannot cover one store in one
      // run only means half a store is always out of date for no saving. 1500
      // leaves room for growth and is still well inside the function's wall.
      // (market=1 is far slower — a Browse call per model — so a cron using it
      // should pass a small limit explicitly.)
      const limit = Math.min(Math.max(Number(url.searchParams.get("limit")) || 60, 1), 1500);
      // ⚠️ THE MARKET PASS CANNOT COVER A WHOLE STORE IN ONE REQUEST, and letting
      // it try is worse than refusing: the edge runtime cuts the response at 150
      // seconds while the function KEEPS EXECUTING, so the caller sees
      // IDLE_TIMEOUT and has no idea how much was saved. `market=1&limit=1200`
      // did exactly that here — a run that looked like it had covered 798 items
      // and had not. A rules pass over 798 takes ~10s; the market pass makes up
      // to three Browse calls per distinct model, which is the whole difference.
      //
      // So the limit is CLAMPED and the clamp is REPORTED. The sweep walks
      // oldest-swept-first, so repeated small market runs still cover the estate
      // — that is the intended way to use it.
      const MARKET_MAX = 120;
      const market = url.searchParams.get("market") === "1";
      // ⚠️ THE ONLY PASS THAT SPENDS MONEY. Capped for the same reason market=1
      // is — the 150s wall truncates the RESPONSE while the function keeps
      // running, so an over-long run reports a timeout and nobody can tell how
      // much was saved or how much was billed.
      const llm = url.searchParams.get("llm") === "1";
      const used = llm ? Math.min(limit, NAME_MAX)
                 : market ? Math.min(limit, MARKET_MAX) : limit;
      const clamped = used !== limit;
      // Opt-in, and only meaningful with market=1 since both verdicts come from
      // eBay. See the block in analyse() for the five measured designs and why
      // this is not on.
      const names = url.searchParams.get("names") === "1";
      const out = [];
      for (const s of list) out.push(await sweep(s, used, market, save, names && market, llm));
      return json({
        ok: true, market, llm, saved: save, limit: used,
        nameChecks: (url.searchParams.get("names") === "1" && market)
          ? "ON — brand/model name checks are opt-in and LOW PRECISION; see analyse() in the source"
          : "off (default)",
        // Said out loud. A silently reduced limit reads as full coverage, which
        // is the same class of lie as a queue that stops refreshing.
        ...(clamped ? { limitClamped: llm
          ? `llm=1 is capped at ${NAME_MAX} listings per store per run so the request finishes inside the 150s function limit; asked for ${limit}. Run it again to walk further — the name pass takes only listings whose exact title it has never been shown, so repeated runs move forward and a finished store returns 0 examined.`
          : `market=1 is capped at ${MARKET_MAX} items per store per run so the request finishes inside the 150s function limit; asked for ${limit}. Run it again to walk further — the sweep takes the least-recently-checked items first.` } : {}),
        stores: out,
      });
    }

    // --- out-of-stock restricted words (see oosSweep) -------------------------
    // Reads Shopify and writes queue rows, so it always needs the secret.
    // `save=1` writes; without it this only reports what it would queue.
    if (url.searchParams.get("oos")) {
      if (url.searchParams.get("secret") !== SECRET) {
        return json({ error: "forbidden", detail: "the out-of-stock search needs the sweep secret" }, 403);
      }
      const asked = (url.searchParams.get("store") || "").toUpperCase();
      const list = asked === "ALL" ? STORES : STORES.includes(asked) ? [asked] : [];
      if (!list.length) return json({ error: "store required", detail: `one of ${STORES.join(", ")}, or ALL` }, 400);
      const save = url.searchParams.get("save") === "1";
      const out = [];
      for (const s of list) out.push(await oosSweep(s, save));
      return json({ ok: true, saved: save, days: OOS_DAYS, stores: out });
    }

    return json({ error: "nothing to do",
                  detail: "try ?view=review&store=OVL, ?view=counts, or ?sweep=1&store=OVL" }, 400);
  } catch (e) {
    return json({ error: "failed", detail: String(e).slice(0, 600) }, 500);
  }
});

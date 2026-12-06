// ============================================================================
// listing-review — the Fix Queue, Ethan's Spot Check, the overnight re-grade
// loop and the per-lister flag rate. Design: docs/listing-review-flow-design.md,
// approved by Ethan 2026-11-18. Tables: migration 0189.
//
// WHAT THIS FUNCTION OWNS AND WHAT IT DOES NOT. It owns the CARD (one per
// listing, listing_review_cards), the daily ten (listing_spot_checks), who
// listed what (listing_listers) and the flag ledger (listing_flags). It does
// NOT own a single finding: photo lines are picture_quality_reviews rows, title
// and label lines are listing_title_queue rows, category lines are the three
// collection_* views. The one-click fixes and the dismissals go to the tool
// that owns the line (picture-quality, listing-titles, shopify-recat) straight
// from the browser, so each keeps writing its own notes the way it always has.
// This function only READS those lines, to draw the card and to decide whether
// a fixed card is really fixed.
//
// ⚠️ THE SPOT CHECK IS BACK, MIXED (Ethan, 2026-12-01: "turn spot check back on
// for DM and have to be a spot check of maybe 10 total passed listings every day
// but mix and match the passes (title passes, details passes, photos, etc.)").
// It retired 2026-11-30 as ten PHOTO passes PER STORE. Now: ten a day IN ALL,
// picked at 6am by pickSpotMixed, taking turns between the checks that passed
// something (photos, title, details, category) and spreading across stores. Each
// row (0221) says which check passed it (kind) and what that check said (said).
// The DM answers each one Agree, or Should Have Flagged with a note (spot-miss):
// the listing goes back to its store with the note, it counts against the lister
// and as a miss for that check, and the note waits in Spot Check Notes for Claude.
// A Full Listing Review of a photo-check pass still writes its own row (rank 0).
// SPOT_OFF=1 stops the 6am picks.
//
// TWO WAYS IN, the house posture (see shopify-recat):
//   PANEL, x-user-pin:
//     GET  ?view=queue&store=OVL        one store's cards
//     GET  ?view=counts                 open cards per store (the pill / card)
//     GET  ?view=spot                   the DM's daily ten, mixed (0221)  (spot key)
//     GET  ?view=confirm                re-graded and passed           (spot key)
//     GET  ?view=flags&weeks=8          lister flag rate                (spot key)
//     POST {action:"mark-fixed"|"undo-fixed", store, productId}
//     POST {action:"mark-sold", store, productId}   it sold before it was fixed (0213)
//     POST {action:"mine-dismiss", store, productId, reason}   a lister's Not Wrong on their photo flag
//     POST {action:"spot-agree"|"spot-grade", id, ticks?, note?}       (spot key)
//     POST {action:"spot-miss", id, note}   a mixed pick the check should have flagged (spot key)
//     POST {action:"retake", store, productId, note}   Needs New Photos: a card, never a flag (spot key)
//     POST {action:"photo-back", store, productId, note}   a photo Not Wrong overruled: a card, and the flag stands (spot key)
//     POST {action:"confirm"|"send-back", store, productId, note?}     (spot key)
//   SCHEDULE, ?secret= :
//     ?daily=1     6am CT — listers, flags, the Full Listing Review's daily ten. Free.
//     ?regrade=1   3:20am CT — submit fixed cards to the overnight Batch. PAID,
//                  so it does nothing unless LR_REGRADE_ON=1 (Ethan: confirm
//                  before it starts). ~5c a listing.
//     ?settle=1    4–10am CT — read what the re-grade said and move each card.
//     ?settle=1&fake=pass|fail&store=X&productId=… — TEST ONLY: settle one
//                  card as if the re-grade had answered. No model call.
// ============================================================================

const SUPABASE_URL = Deno.env.get("SUPABASE_URL") || "";
const SERVICE_KEY = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") || "";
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
// ⚠️ Must match FEATURE_CATALOG's `def` for these keys in speeks.js — a backend
// that says yes while the button says no is a tool reachable by URL nobody sees.
const FIX_KEY = "ec-view-fix-queue";
const FIX_ROLES = ["district manager", "ceo", "manager", "owner (manager)", "owner manager", "assistant manager"];
// ⚠️ ASMs KEEP THE STORE LIST but see only THEIR OWN full listing reviews
// (Ethan, 2026-11-24: "ASM's can still help with title, category and picture
// tool, but they should only see full listing reviews that pertain to just
// them"). A full-review card (Notes Only included) is hidden from an ASM unless
// it was sent to them; only managers see every one. See fullHidden().
const OWN_FULL_ONLY = ["assistant manager"];
const SPOT_KEY = "ec-view-spot-check";
const SPOT_ROLES = ["district manager", "ceo"];
// FULL LISTING REVIEW (0197): "let's just start with DM being the only person"
// (Ethan, 2026-11-21). ⚠️ Must match FEATURE_CATALOG's def for ec-view-full-review.
const FULL_KEY = "ec-view-full-review";
const FULL_ROLES = ["district manager"];
// MY FIXES (0204, Ethan 2026-11-23): a full-review send-back also goes to the
// team member who listed it. Employees by default — managers and ASMs already
// see every card on the store's list. ⚠️ Must match FEATURE_CATALOG's def for
// ec-view-my-fixes.
const MINE_KEY = "ec-view-my-fixes";
const MINE_ROLES = ["employee", "assistant manager"];
// The parts of a listing a full review can flag, besides its photos.
const FULL_PARTS = new Set(["Title", "Price", "Condition", "Category", "Cosmetic Notes", "Functionality",
  "What’s Included", "Not Included", "Description & Specs", "Listing Description"]);
const CORP_ROLES = ["district manager", "ceo", "mocd"];
// ⚠️ KEEP IN STEP with picture-quality's RECIPE: only the current recipe's
// verdicts are lines, the same rule the photo tool's own queue applies.
const PQ_RECIPE = "pq-v18";
const LISTER_DAYS = 3;     // the daily job reads tags for listings this new

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type, x-user-pin",
  "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
};
const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body, null, 2), { status, headers: { ...corsHeaders, "Content-Type": "application/json" } });

async function sb(path: string, init: RequestInit = {}) {
  const res = await fetch(`${SUPABASE_URL}/rest/v1/${path}`, {
    ...init,
    headers: { "Content-Type": "application/json", apikey: SERVICE_KEY, Authorization: `Bearer ${SERVICE_KEY}`, ...(init.headers || {}) },
  });
  if (!res.ok) throw new Error(`supabase ${path}: ${res.status} ${await res.text()}`);
  return res;
}
const rows = async (path: string) => await (await sb(path)).json();
// PostgREST stops at 1,000 rows whatever limit says — page it. `path` carries its own order.
async function allRows(path: string) {
  const out: any[] = [];
  for (let offset = 0; ; offset += 1000) {
    const page = await rows(`${path}&limit=1000&offset=${offset}`);
    if (!Array.isArray(page)) throw new Error(`read failed: ${path}`);
    out.push(...page);
    if (page.length < 1000) return out;
  }
}
const enc = encodeURIComponent;
const inList = (ids: string[]) => `(${ids.map(i => `"${String(i).replace(/"/g, "")}"`).join(",")})`;

function secretOk(url: URL): boolean {
  const given = url.searchParams.get("secret") || "";
  if (given.length !== SECRET.length) return false;
  let diff = 0;
  for (let i = 0; i < SECRET.length; i++) diff |= given.charCodeAt(i) ^ SECRET.charCodeAt(i);
  return diff === 0;
}

// The CT calendar day, as YYYY-MM-DD. The pick is "today's ten" in Kansas City.
function ctDay(d = new Date()): string {
  return new Intl.DateTimeFormat("en-CA", { timeZone: "America/Chicago", year: "numeric", month: "2-digit", day: "2-digit" }).format(d);
}
// The Monday (CT) of the week a moment falls in — the flag ledger's week.
function ctMonday(at: string | Date): string {
  const day = ctDay(new Date(at));
  const d = new Date(day + "T12:00:00Z");
  const back = (d.getUTCDay() + 6) % 7;
  d.setUTCDate(d.getUTCDate() - back);
  return d.toISOString().slice(0, 10);
}

// --- who is asking -------------------------------------------------------------

type Scope = { name: string; role: string; stores: string[]; corp: boolean; mayFix: boolean; maySpot: boolean; mayFull: boolean; mayMine: boolean; test: boolean };

async function featureSays(key: string, role: string, name: string): Promise<boolean | null> {
  const list = await rows(`feature_overrides?feature_key=eq.${enc(key)}&select=subject_type,subject,enabled`);
  const lc = (v: unknown) => String(v || "").toLowerCase().trim();
  const slug = lc(role).replace(/[^a-z0-9\s]/g, "").replace(/\s+/g, "-");
  const forUser = list.find((r: any) => lc(r.subject_type) === "user" && lc(r.subject) === lc(name));
  if (forUser) return !!forUser.enabled;
  const forRole = list.find((r: any) => lc(r.subject_type) === "role" && lc(r.subject) === slug);
  if (forRole) return !!forRole.enabled;
  return null;
}

// A TEST ACCOUNT (0160) may read with its own role and store; every write from
// one is refused (`test` on the scope), the same as everywhere else.
// ⚠️ A REASON IS A SENTENCE (Ethan, 2026-12-02): a Not Wrong reading "ACCURATE"
// can't be checked, so it can't change a rule or clear a flag. The same test in
// every tool and in the browser (_reasonOk in speeks.js).
function reasonProblem(s: unknown): string | null {
  const t = String(s || "").trim();
  const words = t.split(/\s+/).filter(w => /[a-z0-9]/i.test(w));
  return t.length < 15 || words.length < 3
    ? "Write a real reason — a short sentence (3 words or more) saying what the photo or the item shows. One-word answers like “Accurate” can’t be checked." : null;
}
async function scopeFor(pin: string): Promise<Scope | null> {
  if (!pin) return null;
  let test = false;
  let user = (await rows(`users?pin=eq.${enc(pin)}&select=name,role,store&limit=1`))?.[0];
  if (!user) { user = (await rows(`test_users?pin=eq.${enc(pin)}&select=name,role,store&limit=1`))?.[0]; test = !!user; }
  if (!user) return null;
  const role = String(user.role || "").toLowerCase().trim();
  const name = String(user.name || "");
  const [saidFix, saidSpot, saidFull, saidMine] = await Promise.all([featureSays(FIX_KEY, role, name), featureSays(SPOT_KEY, role, name),
    featureSays(FULL_KEY, role, name), featureSays(MINE_KEY, role, name)]);
  const mayMine = saidMine === null ? MINE_ROLES.includes(role) : saidMine;
  const mayFull = saidFull === null ? FULL_ROLES.includes(role) : saidFull;
  const mayFix = saidFix === null ? FIX_ROLES.includes(role) : saidFix;
  const maySpot = saidSpot === null ? SPOT_ROLES.includes(role) : saidSpot;
  if (!mayFix && !maySpot && !mayFull && !mayMine) return null;
  const corp = CORP_ROLES.includes(role);
  const stores = corp ? STORES : [String(user.store || "").toUpperCase()].filter(s => STORES.includes(s));
  if (!stores.length) return null;
  return { name, role, stores, corp, mayFix, maySpot, mayFull, mayMine, test };
}

// --- shopify ---------------------------------------------------------------------

async function shopFor(store: string) {
  const all = await rows(`shopify_stores?select=shop,store_code,access_token`);
  const t = all.find((r: any) => r.store_code === store) || all.find((r: any) => r.shop === SHOP_BY_STORE[store]);
  if (!t) throw new Error(`no shopify_stores row for ${store}`);
  return { shop: t.shop as string, token: t.access_token as string };
}
async function gql(shop: string, token: string, query: string, variables?: unknown) {
  const res = await fetch(`https://${shop}/admin/api/${SHOPIFY_API_VERSION}/graphql.json`, {
    method: "POST", headers: { "Content-Type": "application/json", "X-Shopify-Access-Token": token },
    body: JSON.stringify(variables ? { query, variables } : { query }),
  });
  const body = await res.json();
  if (body.errors) throw new Error(`shopify: ${JSON.stringify(body.errors).slice(0, 300)}`);
  return body.data;
}

type Mini = { id: string; title: string; handle: string; sku: string; price: number; tags: string[]; createdAt: string;
              photos: { thumb: string; url: string }[] };
// What a card needs from Shopify, 25 at a time: the photos in their CURRENT
// order (a card about photo order is useless with stale thumbnails), the price
// and the tags. Read live, never stored, like the photo tool's own queue.
async function minis(store: string, ids: string[], withPhotos = true): Promise<Map<string, Mini>> {
  const out = new Map<string, Mini>();
  if (!ids.length) return out;
  const { shop, token } = await shopFor(store);
  const media = withPhotos ? `media(first: 30) { nodes { ... on MediaImage { image {
      thumb: url(transform: { maxWidth: 240, maxHeight: 240 })
      big: url(transform: { maxWidth: 1200, maxHeight: 1200 }) } } } }` : "";
  const q = `query($ids: [ID!]!) { nodes(ids: $ids) { ... on Product {
      id title handle tags createdAt variants(first: 1) { nodes { sku price } } ${media} } } }`;
  for (let i = 0; i < ids.length; i += 25) {
    const data = await gql(shop, token, q, { ids: ids.slice(i, i + 25) });
    for (const p of (data?.nodes || []).filter(Boolean)) {
      out.set(p.id, {
        id: p.id, title: p.title || "", handle: p.handle || "",
        sku: p.variants?.nodes?.[0]?.sku || "", price: Number(p.variants?.nodes?.[0]?.price || 0),
        tags: Array.isArray(p.tags) ? p.tags.map(String) : [], createdAt: p.createdAt || "",
        photos: (p.media?.nodes || []).filter((n: any) => n?.image).map((n: any) => ({ thumb: n.image.thumb, url: n.image.big })),
      });
    }
  }
  return out;
}

// THE WHOLE LISTING (Ethan, 2026-11-21): photos, every field, the category and
// the description — for View Listing on every tool, and for Full Listing Review.
// The description goes back as Shopify holds it; the browser cleans it to an
// allow-list of tags before showing it (_lrCleanHtml), never as raw HTML.
const asList = (v: unknown) => { const t = String(v || "").trim();
  if (t.startsWith("[")) { try { return (JSON.parse(t) as unknown[]).join(", "); } catch { /* as is */ } } return t; };
const plain = (v: unknown) => String(v || "").replace(/<[^>]*>/g, " ").replace(/&nbsp;/g, " ").replace(/&amp;/g, "&")
  .replace(/\s+/g, " ").trim();
async function fullListing(store: string, pid: string) {
  const { shop, token } = await shopFor(store);
  const q = `query($id: ID!) { product(id: $id) {
      id title handle tags createdAt descriptionHtml onlineStoreUrl
      variants(first: 1) { nodes { sku price } }
      collections(first: 12) { nodes { title } }
      condition: metafield(namespace: "custom", key: "condition") { value }
      cosmetic: metafield(namespace: "custom", key: "cosmetic_condition") { value }
      functional: metafield(namespace: "custom", key: "functionality_condition") { value }
      included: metafield(namespace: "custom", key: "whats_include") { value }
      notIncluded: metafield(namespace: "custom", key: "not_included") { value }
      media(first: 40) { nodes { ... on MediaImage { image {
        thumb: url(transform: { maxWidth: 240, maxHeight: 240 })
        big: url(transform: { maxWidth: 1200, maxHeight: 1200 }) } } } } } }`;
  const p = (await gql(shop, token, q, { id: pid }))?.product;
  if (!p) return null;
  // ⚠️ ALREADY FLAGGED (Ethan, 2026-11-23): "if the system ever misses a flag … it
  // shouldn't let me flag it if it's already been flagged, just so things don't
  // get confused." A title the Title Check has open (Wrong / Hard To Find) is
  // not flagged twice. A store's dismissal re-opens it to him — his send-back
  // then keeps the flag. Photos: the Photo Check's open lines are shown, but
  // his eye tags (angle, framing, a dirty table) are not what it checks, so
  // photos stay flaggable.
  const [tq, pq, pqState, guides] = await Promise.all([
    rows(`listing_title_reviews?store_code=eq.${store}&product_id=eq.${enc(pid)}&status=eq.open&severity=gte.2&select=severity,suggested_title&limit=1`),
    rows(`picture_quality_reviews?store_code=eq.${store}&product_id=eq.${enc(pid)}&status=eq.open&verdict=in.(retake,fix,reorder)&select=verdict,findings&limit=1`),
    pqStates(store, [pid]).then(m => m.get(pid) || null),
    sheetGuides(),
  ]);
  const already = {
    title: tq[0] ? `The Title Check already flagged this title (${tq[0].severity === 3 ? "The Title Is Wrong" : "Hard To Find"}) — it is on the store's list.` : null,
    photos: pq[0] ? `The Photo Check already flagged these photos: ${(pq[0].findings || []).map((f: any) => String(f.text || "")).filter(Boolean).join(" ") || pq[0].verdict}` : null,
  };
  const ix = await loadListerIx();
  const hit = listerFrom(Array.isArray(p.tags) ? p.tags : [], ix, store);
  return {
    store, productId: p.id, title: p.title || "", handle: p.handle || "", live: !!p.onlineStoreUrl,
    sku: p.variants?.nodes?.[0]?.sku || "", price: Number(p.variants?.nodes?.[0]?.price || 0),
    createdAt: p.createdAt || null, lister: hit?.name || rawListerTag(p.tags || []) || null,
    photos: (p.media?.nodes || []).filter((n: any) => n?.image).map((n: any) => ({ thumb: n.image.thumb, url: n.image.big })),
    category: (p.collections?.nodes || []).map((c: any) => c.title).filter((t: string) => t && !/^(all|home ?page|new arrivals?|newly listed( devices)?)$/i.test(t)),
    condition: asList(p.condition?.value), cosmetic: plain(p.cosmetic?.value), functional: plain(p.functional?.value),
    included: asList(p.included?.value), notIncluded: asList(p.notIncluded?.value),
    descriptionHtml: String(p.descriptionHtml || "").slice(0, 60000),
    shop: SHOP_BY_STORE[store], already,
    // The guide to compare the photos against, and what the photo check said
    // (2026-11-30). A pass makes this review the photo check's audit too.
    pq: pqState?.pq || null, sheet: pqState?.sheet || null,
    guide: guides.get(pqState?.sheetSlug || "") || guides.get(pqState?.sheet || "") || [],
  };
}

// WHAT THE PHOTO CHECK SAID, per listing (2026-11-30, the Spot Check folded into
// the full review): "pass" is an open pass on the current recipe — the same rows
// the old Spot Check picked from — and "flag" an open retake/fix/reorder. Anything
// else (never graded, an old recipe, dismissed) is null: Not Checked Yet. Also
// the guide sheet the check matched, for the Guide strip.
async function pqStates(store: string, ids: string[]) {
  const out = new Map<string, { pq: "pass" | "flag" | null; sheetSlug: string | null; sheet: string | null }>();
  for (let i = 0; i < ids.length; i += 150) {
    const got = await rows(`picture_quality_reviews?store_code=eq.${store}&product_id=in.${inList(ids.slice(i, i + 150))}`
      + `&select=product_id,status,verdict,stamp,sheet_slug,sheet_name`);
    for (const r of got) {
      const open = r.status === "open";
      const pq = open && r.verdict === "pass" && String(r.stamp || "").startsWith(`${PQ_RECIPE}:`) ? "pass"
        : open && ["retake", "fix", "reorder"].includes(r.verdict) ? "flag" : null;
      out.set(String(r.product_id), { pq, sheetSlug: r.sheet_slug || null, sheet: r.sheet_name || null });
    }
  }
  return out;
}

// HOW MANY FULL REVIEWS ARE WAITING, per store (Ethan, 2026-11-30: "I will want
// to know how many listing reviews are ready for me at a given time"). The same
// list fullList shows with no search — the newest day's ten plus older picks not
// reviewed — counting only the ones not reviewed yet.
// ⚠️ PAUSED (Ethan, 2026-11-30: "The DM full review section can be cleared and
// grayed out for now because these most recent additions to the listing review
// stuff should help automate a lot of my manual reviews"). No daily ten is
// picked and nothing counts as ready; the picks and reviews already made stay
// in their tables. FULL_REVIEW_ON=1 brings it back.
const FULL_PAUSED = () => Deno.env.get("FULL_REVIEW_ON") !== "1";
async function fullReady(stores: string[], test = false) {
  if (FULL_PAUSED()) return Object.fromEntries(stores.map(s => [s, { ready: 0, missed: 0, passed: 0 }]));
  const since = ctDay(new Date(Date.now() - 14 * 86400000));
  const picks = await rows(`listing_full_picks?store_code=in.(${stores.join(",")})&day=gte.${since}&select=store_code,day,product_id&limit=2000`);
  const done = new Set<string>();
  for (let i = 0; i < picks.length; i += 150) {
    const ids = picks.slice(i, i + 150).map((p: any) => p.product_id);
    for (const r of await rows(`listing_full_reviews?test=is.${test}&product_id=in.${inList(ids)}&select=store_code,product_id`)) done.add(`${r.store_code}|${r.product_id}`);
  }
  const out: Record<string, { ready: number; missed: number; passed: number }> = {};
  for (const st of stores) {
    const mine = picks.filter((p: any) => p.store_code === st);
    const newest = mine.reduce((d: string, p: any) => p.day > d ? p.day : d, "");
    const left = mine.filter((p: any) => !done.has(`${st}|${p.product_id}`));
    const pq = left.length ? await pqStates(st, left.map((p: any) => p.product_id)) : new Map();
    out[st] = { ready: left.length, missed: left.filter((p: any) => p.day !== newest).length,
                passed: left.filter((p: any) => pq.get(String(p.product_id))?.pq === "pass").length };
  }
  return out;
}

// The listings a full review picks from: a store's newest first (or a search),
// each with when it was last reviewed and whether it is sent back now.
async function fullList(store: string, q: string, test = false) {
  const term = q.replace(/[^\w\s.-]/g, " ").trim().slice(0, 60);
  let list: any[];
  let pickDay: string | null = null;
  if (term) {
    const cat = await rows(`ebay_catalog?store_code=eq.${store}&quantity=gt.0&or=(sku.ilike.*${enc(term)}*,title.ilike.*${enc(term)}*)`
      + `&select=product_id,sku,title,price,product_created_at&order=product_created_at.desc&limit=120`);
    list = [...new Map(cat.map((c: any) => [c.product_id, c])).values()].slice(0, 60) as any[];
  } else {
    // THE DAILY TEN (0202): the newest day's picks, then any older pick not yet
    // reviewed (two weeks back at most) — "whatever I might have missed".
    const since = ctDay(new Date(Date.now() - 14 * 86400000));
    const picks = await rows(`listing_full_picks?store_code=eq.${store}&day=gte.${since}`
      + `&select=day,product_id,sku,title,price,rank&order=day.desc,rank.asc&limit=200`);
    pickDay = picks[0]?.day || null;
    const done = new Set((picks.length ? await rows(`listing_full_reviews?store_code=eq.${store}&test=is.${test}&product_id=in.${inList(picks.map((x: any) => x.product_id))}&select=product_id`) : [])
      .map((r: any) => r.product_id));
    list = picks.filter((x: any) => x.day === pickDay || !done.has(x.product_id))
      .map((x: any) => ({ product_id: x.product_id, sku: x.sku, title: x.title, price: x.price, day: x.day, missed: x.day !== pickDay }));
    const made = list.length ? await rows(`ebay_catalog?store_code=eq.${store}&product_id=in.${inList(list.map(c => c.product_id))}&select=product_id,product_created_at`) : [];
    const at = new Map<string, string>(made.map((m: any) => [m.product_id, m.product_created_at]));
    for (const c of list) c.product_created_at = at.get(c.product_id) || null;
  }
  const ids = list.map(c => c.product_id);
  const [reviews, cards, listers, pqOf] = ids.length ? await Promise.all([
    rows(`listing_full_reviews?store_code=eq.${store}&test=is.${test}&product_id=in.${inList(ids)}&select=product_id,result,reviewed_at&order=reviewed_at.desc`),
    rows(`${CARDS(test)}?store_code=eq.${store}&product_id=in.${inList(ids)}&status=neq.done&select=product_id,status`),
    rows(`listing_listers?store_code=eq.${store}&product_id=in.${inList(ids)}&select=product_id,lister_name,lister_tag`),
    pqStates(store, ids),
  ]) : [[], [], [], new Map()];
  const last = new Map<string, any>(); for (const r of reviews) if (!last.has(r.product_id)) last.set(r.product_id, r);
  const open = new Set(cards.map((c: any) => c.product_id));
  const who = new Map<string, any>(listers.map((l: any) => [l.product_id, l]));
  // First photo of each, in one light read.
  const thumbs = new Map<string, string>();
  try {
    const { shop, token } = await shopFor(store);
    for (let i = 0; i < ids.length; i += 50) {
      const d = await gql(shop, token, `query($ids: [ID!]!) { nodes(ids: $ids) { ... on Product { id
        media(first: 1) { nodes { ... on MediaImage { image { url(transform: { maxWidth: 120, maxHeight: 120 }) } } } } } } }`, { ids: ids.slice(i, i + 50) });
      for (const n of (d?.nodes || []).filter(Boolean)) { const u = n.media?.nodes?.[0]?.image?.url; if (u) thumbs.set(n.id, u); }
    }
  } catch { /* rows still list without a picture */ }
  return { store, q: term, pickDay, items: list.map(c => ({
    productId: c.product_id, sku: c.sku, title: c.title, price: c.price, createdAt: c.product_created_at,
    day: c.day || null, missed: !!c.missed,
    lister: who.get(c.product_id)?.lister_name || who.get(c.product_id)?.lister_tag || null,
    thumb: thumbs.get(c.product_id) || null,
    reviewed: last.get(c.product_id) ? { result: last.get(c.product_id).result, at: last.get(c.product_id).reviewed_at } : null,
    onList: open.has(c.product_id),
    pq: pqOf.get(String(c.product_id))?.pq || null,
  })) };
}

// --- who listed it -----------------------------------------------------------------
// ⚠️ COPIED from picture-quality (which copied it from listing-titles) — the
// functions share no module. Read the long comments there; keep all three in step.
const squashName = (v: string) => v.toLowerCase().replace(/[^a-z0-9]+/g, "");
type ListerIx = { byStore: Record<string, Record<string, string>>; all: Record<string, string> };
function listerIndex(users: { name: string; role?: string; store?: string }[]): ListerIx {
  const up = (u: any) => String(u?.store || "").trim().toUpperCase();
  const byStore: Record<string, Record<string, string>> = {};
  for (const st of new Set(users.map(up).filter(s => s && s !== "CORP"))) {
    byStore[st] = indexOf(users.filter(u => up(u) === st || up(u) === "CORP"), st);
  }
  return { byStore, all: indexOf(users, null) };
}
function indexOf(users: { name: string; role?: string; store?: string }[], home: string | null) {
  const ix: Record<string, string> = {}, local: Record<string, boolean> = {};
  for (const u of users) {
    const full = String(u?.name || "").trim();
    if (String(u?.role || "").trim().toLowerCase() === "store" || /\bteam$/i.test(full)) continue;
    const parts = full.split(/\s+/).filter(Boolean);
    if (parts.length < 2) continue;
    const first = parts[0], last = parts[parts.length - 1];
    for (const form of [first[0] + last, first + last, first + last[0]]) {
      const k = squashName(form);
      if (k.length < 3) continue;
      const isLocal = home !== null && String(u?.store || "").trim().toUpperCase() === home;
      if (!(k in ix)) { ix[k] = full; local[k] = isLocal; continue; }
      if (ix[k] === full) continue;
      if (isLocal && !local[k]) { ix[k] = full; local[k] = true; }
      else if (isLocal === local[k]) ix[k] = "";
    }
  }
  return ix;
}
// + checkout: a workflow tag seen on LEE listings 2026-11-18, read as a lister. Only here so far.
const NOT_A_PERSON = /^(ebay|inv|market|pickuponly|pendingoffer|b2b|rcy|new|used|sale|read|no|yes|local|shipped|hold|checkout)$/i;
function rawListerTag(tags: string[]): string | null {
  return tags.map(t => String(t || "").trim()).find(t => /^[a-z][a-z'.-]{2,}$/i.test(t) && !NOT_A_PERSON.test(t)) || null;
}
function listerFrom(tags: string[], ix: ListerIx, store: string): { tag: string; name: string } | null {
  for (const table of [ix.byStore[store], ix.all]) {
    if (!table) continue;
    for (const t of tags) {
      const raw = String(t || "").trim();
      const hit = raw && table[squashName(raw)];
      if (hit) return { tag: raw, name: hit };
    }
  }
  return null;
}
const loadListerIx = async () => listerIndex(await rows("users?select=name,role,store").catch(() => []) || []);

// --- the lines -------------------------------------------------------------------------
// Everything open against a store's listings, from the three tools, keyed by
// product id. One read per source per store.

type Line = { kind: "photos" | "title" | "label" | "category" | "ethan" | "details" | "relist"; [k: string]: unknown };

async function photoLines(store: string): Promise<Map<string, any>> {
  const pq = await rows(`picture_quality_reviews?store_code=eq.${store}&status=eq.open`
    + `&verdict=in.(retake,fix,reorder)&stamp=like.${PQ_RECIPE}:*`
    + `&select=product_id,sku,title,verdict,findings,reorder,deletion,sheet_name,sheet_slug,reviewed_at,lister_name&limit=1000`);
  return new Map(pq.map((r: any) => [r.product_id, r]));
}
// ⚠️ THE BACKFILL (0226, Ethan 2026-12-02): a finding on an OLD listing that
// the December backfill turned up goes to the DM's Full Listing Review only —
// "Only go to me in place of the full listing review section". Every store
// read ("store", the default) leaves those rows out; the DM's backfill list
// ("backfill") reads only them. Never a flag (see listing-details, 0226).
type Mode = "store" | "backfill";
const bfFilter = (mode: Mode) => `&backfill=is.${mode === "backfill"}`;
async function titleLines(store: string, mode: Mode = "store"): Promise<Map<string, any>> {
  const lt = await rows(`listing_title_queue?store_code=eq.${store}${bfFilter(mode)}`
    + `&select=product_id,sku,current_title,suggested_title,findings,severity,ebay_title,lister_tag,basis,price,returned_note,returned_by,returned_at&limit=1000`);
  return new Map(lt.map((r: any) => [r.product_id, r]));
}
async function categoryLines(store: string): Promise<Map<string, any>> {
  const [other, misfiled, unmatched, shelves] = await Promise.all([
    rows(`collection_proposals?store_code=eq.${store}&select=product_id,sku,title,keyword,target_handle&limit=1000`),
    rows(`collection_misfiled?store_code=eq.${store}&select=product_id,sku,title,keyword,target_handle,wrong_handles&limit=1000`),
    rows(`collection_unmatched?store_code=eq.${store}&select=product_id,sku,title&limit=1000`),
    rows(`shopify_collections?select=handle,title,matchable`),
  ]);
  const name = new Map<string, string>(shelves.map((s: any) => [s.handle, s.title]));
  const movable = new Set<string>(shelves.filter((s: any) => s.matchable && s.handle !== "other").map((s: any) => s.handle));
  const out = new Map<string, any>();
  for (const p of other) out.set(p.product_id, { mode: "other", sku: p.sku, title: p.title, rule: p.keyword, to: p.target_handle,
    toTitle: name.get(p.target_handle) || p.target_handle, from: ["Other"] });
  for (const p of misfiled) out.set(p.product_id, { mode: "misfiled", sku: p.sku, title: p.title, rule: p.keyword, to: p.target_handle,
    toTitle: name.get(p.target_handle) || p.target_handle, from: (p.wrong_handles || []).map((h: string) => name.get(h) || h) });
  for (const p of unmatched) if (!out.has(p.product_id)) {
    const guess = await shelfGuess(p.title, movable).catch(() => null);
    out.set(p.product_id, { mode: "unmatched", sku: p.sku, title: p.title, from: ["Other"],
      ...(guess ? { guess, guessTitle: name.get(guess) || guess } : {}) });
  }
  return out;
}

// ⚠️ A BEST GUESS FOR "NO CATEGORY PICKED" (Ethan, 2026-12-02: "the more the
// system can give them a recommended one click fix … they will still review").
// No keyword rule knows the item, so the dropdown used to start empty. Now it
// starts on a category only when one clearly owns a word of its title: for
// each word (whole word, all five stores, our filed listings), the category
// holding the most of them must hold 70% or more, with three or more behind it
// ("Drone" → Drones, 18 of 19). Common words split across categories and never
// win ("Controller" is 60% video-game accessories — a drone controller is not).
// Checked 2026-12-02 on the four open cases: one good guess, no wrong ones; the
// others start empty, as before. Free: catalogue reads only, and only for the
// few listings in this state. Only a category the store could pick itself.
const GUESS_SKIP = /^(with|series|model|edition|black|white|silver|gray|grey|used|works|tested|great|condition|bundle|only|new|pro|plus|mini|max|ultra|gen|generation|version|system|device|unit|item|for|the|and)$/i;
async function shelfGuess(title: string, movable: Set<string>): Promise<string | null> {
  const words = [...new Set(String(title || "").split(/[^A-Za-z]+/).filter(w => w.length >= 4 && !GUESS_SKIP.test(w)))].slice(0, 6);
  let best: { h: string; share: number } | null = null;
  for (const w of words) {
    const got = await rows(`ebay_catalog?title=imatch.${enc("\\m" + w + "\\M")}&collections=not.is.null&select=collections&limit=300`);
    if (got.length < 3) continue;
    const votes = new Map<string, number>();
    for (const r of got) for (const h of new Set<string>(r.collections || [])) if (movable.has(h)) votes.set(h, (votes.get(h) || 0) + 1);
    const top = [...votes.entries()].sort((x, y) => y[1] - x[1])[0];
    if (!top || top[1] < 3) continue;
    const share = top[1] / got.length;
    if (share >= 0.7 && (!best || share > best.share)) best = { h: top[0], share };
  }
  return best ? best.h : null;
}

// THE DETAILS CHECK (listing-details, 0218): wrong / blank spec values, What's
// Included and the condition sections, or a re-list into the right collection.
// Its own card with its own Save and Not Wrong — deciding it never touches the
// Photos, Title or Category card on the same listing.
// ⚠️ TEST ROWS (Ethan's examples before launch) show only to the DM / CEO and
// to test accounts, never to the store's real manager and ASM.
async function detailLines(store: string, scope: Scope, mode: Mode = "store"): Promise<Map<string, any>> {
  const showTest = scope.corp || scope.test;
  // A TEST RUN that found nothing still shows (to the DM only), so every listing
  // in the run can be found and judged (Ethan, 2026-11-30: "mark them so I know
  // which ones got graded").
  const d = await rows(`listing_details?store_code=eq.${store}${bfFilter(mode)}${showTest
      ? "&or=(status.in.(open,waiting,fixed),and(test.is.true,status.eq.clean))" : "&status=in.(open,waiting,fixed)&test=is.false"}`
    + `&select=product_id,sku,title,price,kind,status,findings,decisions,test,checked_at,decided_by,decided_at&limit=1000`).catch(() => []);
  return new Map(d.map((r: any) => [r.product_id, r]));
}

// A title row whose name finding came from the LABEL CHECK (listing-titles,
// source "label") is a label catch: same approve, its own word on the card.
const isLabel = (t: any) => (t?.findings || []).some((f: any) => f?.source === "label" || f?.photo?.source === "label");

function linesFor(pid: string, pq: any, lt: any, cat: any, card: any, dt: any = null): Line[] {
  const out: Line[] = [];
  if (pq) out.push({ kind: "photos", verdict: pq.verdict, findings: pq.findings || [], reorder: pq.reorder || null,
                     deletion: pq.deletion || null, sheet: pq.sheet_name || null, sheetSlug: pq.sheet_slug || null,
                     // PHOTO FIXES GO TO THE LISTER TOO (Ethan, 2026-11-24: "treated the
                     // exact same way as the manual listing review") — who, for the
                     // manager's "Also sent to …" line. Null: the manager's alone.
                     sentTo: pq.lister_name || null });
  if (lt) out.push({ kind: isLabel(lt) ? "label" : "title", severity: lt.severity, current: lt.current_title,
                     suggested: lt.suggested_title, findings: lt.findings || [], ebayTitle: lt.ebay_title || null,
                     // The DM's Send Back note (listing-titles send-back, incl. a backfill row handed to the store):
                     // it was on the row and never on the card, so the store read the finding without it.
                     returned: lt.returned_note || null, returnedBy: lt.returned_by || null, returnedAt: lt.returned_at || null });
  if (cat) out.push({ kind: "category", ...cat });
  if (card?.ticks && card.status !== "done") out.push({ kind: "ethan", ticks: card.ticks });
  // A Details card being rechecked (0219: a manual fix waiting for its re-grade)
  // rides along as a line too, so a listing with other open boxes still shows it.
  if (dt) out.push(dt.kind === "relist"
    ? { kind: "relist", relist: dt.findings?.relist || null, waiting: dt.status === "waiting", test: !!dt.test,
        returned: dt.decisions?.returned || null, returnedBy: dt.decisions?.returnedBy || null }
    : { kind: "details", findings: dt.findings || {}, test: !!dt.test, recheck: dt.status === "fixed", clean: dt.status === "clean",
        returned: dt.decisions?.returned || null, returnedBy: dt.decisions?.returnedBy || null, fixedBy: dt.decided_by || null, fixedAt: dt.decided_at || null });
  return out;
}

// ======================= LISTING FACTS: WHAT THE LISTING CONTRADICTS =================
// Slice 3 of docs/plans/listing-facts.md (Ethan, 2026-12-05: "get the functionality
// between tools setup and working"). Each tool's line on a card is that tool's own
// opinion; this is the other half — where two parts of the listing disagree, read
// from the facts the tools wrote (listing_facts), joined at READ time. Nothing is
// stored and nothing is fixable from here: it is evidence on a card that already
// exists. It never makes a card of its own (a listing with no other line gets none),
// and it never shows what a tool already says on the card (see conflictsFor).
//
// ⚠️ factsTextHash and BROKEN_WORD are copies of listing-titles' (the title hash
// that stamps a photo read, the word that says "broken"). scripts/listing-conflicts-check.js
// asserts the hash is the same function, so a change in one fails the check.
function factsTextHash(s: string): string {
  let h = 5381;
  for (let i = 0; i < s.length; i++) h = ((h * 33) ^ s.charCodeAt(i)) >>> 0;
  return h.toString(36) + "-" + s.length.toString(36);
}
const BROKEN_WORD = /(?<![A-Za-z0-9])(?:broken|for\s+parts|parts|damaged)(?![A-Za-z0-9])/i;
type FactRow = { product_id: string; fact: string; value: string; evidence: string; source: string; content_hash: string; seen_at?: string };
type Conflict = { with: "Title" | "Details" | "Photos"; says: string; against: string; evidence: string; strength: "stated" | "inferred"; owner: string; when?: string };

// What the card's own lines already say, so a conflict is not shown twice.
function conflictsFor(title: string, sku: string, facts: FactRow[] | undefined, lt: any, dt: any): Conflict[] {
  const out: Conflict[] = [];
  if (!facts?.length || !title) return out;
  const titleCodes = new Set<string>((lt?.findings || []).map((f: any) => String(f?.code || "")));
  const checkout = /[-_ ]check-?out$/i.test(String(sku || "").trim());
  const when = (f: FactRow) => (f.seen_at ? String(f.seen_at).slice(0, 10) : undefined);
  const has = (re: RegExp) => re.test(title);
  if (!checkout) {
    for (const f of facts) {
      if (f.fact === "battery" && f.value === "bad" && !BROKEN_WORD.test(title) && !has(/(?<![A-Za-z0-9])no\s+power(?![A-Za-z0-9])/i) && !titleCodes.has("condition-missing"))
        out.push({ with: "Title", says: "Functionality: " + f.evidence, against: "The title has no word for broken",
          evidence: f.evidence, strength: "stated", owner: "Title", when: when(f) });
      if (f.fact === "power" && f.value === "bad" && !BROKEN_WORD.test(title) && !has(/(?<![A-Za-z0-9])no\s+power(?![A-Za-z0-9])/i) && !titleCodes.has("condition-missing"))
        out.push({ with: "Title", says: "Functionality: " + f.evidence, against: "The title has no word for broken",
          evidence: f.evidence, strength: "stated", owner: "Title", when: when(f) });
      if (f.fact === "battery" && f.value === "ok" && has(/(?<![A-Za-z0-9])(?:batt|bad\s+batt(?:ery)?)(?![A-Za-z0-9])/i) && !titleCodes.has("condition-conflict"))
        out.push({ with: "Title", says: "Functionality: " + f.evidence, against: "The title says the battery is bad",
          evidence: f.evidence, strength: "stated", owner: "Title", when: when(f) });
      if (f.fact === "locked" && f.value === "bad" && !has(/(?<![A-Za-z0-9])(?:icloud|activation|frp|locked|lock)(?![A-Za-z0-9])/i) && !titleCodes.has("condition-conflict"))
        out.push({ with: "Title", says: "Functionality: " + f.evidence, against: "The title never mentions the lock",
          evidence: f.evidence, strength: "stated", owner: "Title", when: when(f) });
    }
  }
  // A photo read counts only against the title it was read from, and only when the
  // Details line is not already carrying it (an open Details card lists its wrong rows).
  const th = factsTextHash(title);
  const detailsOpen = !!dt && !dt.clean && !dt.recheck;
  const sq = (x: string) => String(x || "").toLowerCase().replace(/[^a-z0-9]/g, "");
  const tsq = sq(title);
  if (!detailsOpen) {
    for (const f of facts) {
      if (!f.fact.startsWith("read:") || f.content_hash !== th) continue;
      const v = sq(f.value);
      if (v.length < 3 || tsq.includes(v)) continue;
      out.push({ with: "Photos", says: "Photo " + (String(f.source).replace(/\D/g, "") || "?") + " shows " + f.value, against: "The title says something else",
        evidence: f.evidence, strength: "stated", owner: "Details", when: when(f) });
    }
  }
  return out;
}
async function loadFacts(store: string, ids: string[]): Promise<Map<string, FactRow[]>> {
  const by = new Map<string, FactRow[]>();
  for (let i = 0; i < ids.length; i += 150) {
    const part = ids.slice(i, i + 150);
    const got = await rows(`listing_facts?store_code=eq.${store}&product_id=in.${inList(part)}&select=product_id,fact,value,evidence,source,content_hash,seen_at&limit=1000`).catch(() => []);
    for (const r of got as FactRow[]) { if (!by.has(r.product_id)) by.set(r.product_id, []); by.get(r.product_id)!.push(r); }
  }
  return by;
}

// --- views ---------------------------------------------------------------------------------

// TITLES BEING RECHECKED (Ethan, 2026-12-01: "The titles and other tools that
// need recheck, should also show in the Being rechecked tab"). A title the store
// changed in Shopify leaves listing_title_queue the moment the catalogue sees the
// new title (the view only shows a row while its title is the one reviewed), and
// until the title check's next pass nothing had said so anywhere. These are
// those rows: open, in stock, and the catalogue's title is not the one we
// reviewed. They show under Being Rechecked with the old and the new title.
async function titleRechecking(store: string): Promise<any[]> {
  const open = await rows(`listing_title_reviews?store_code=eq.${store}&status=eq.open&select=product_id,sku,current_title,severity,price,lister_tag&limit=1000`).catch(() => []);
  const out: any[] = [];
  for (let i = 0; i < open.length; i += 150) {
    const part = open.slice(i, i + 150);
    const cat = await rows(`ebay_catalog?store_code=eq.${store}&quantity=gt.0&product_id=in.${inList(part.map((r: any) => r.product_id))}&select=product_id,title`).catch(() => []);
    const now = new Map<string, string>();
    for (const c of cat) if (!now.has(c.product_id)) now.set(c.product_id, String(c.title || ""));
    for (const r of part) {
      const t = now.get(r.product_id);
      if (t && t !== r.current_title) out.push({ ...r, now: t });
    }
  }
  return out;
}

async function queueView(scope: Scope, asked: string, backfill = false) {
  const store = scope.stores.includes(asked) ? asked : scope.stores[0];
  // THE BACKFILL LIST (0226): the same list a store sees, holding only the old
  // listings' title and details findings — no photos (those need the store),
  // no category lines, no cards, no Being Rechecked titles.
  const none = async () => new Map<string, any>();
  const [pq, lt, cat, cardsRaw, noPhotos, dt] = await Promise.all([
    backfill ? none() : photoLines(store), titleLines(store, backfill ? "backfill" : "store"), backfill ? none() : categoryLines(store),
    backfill ? Promise.resolve([] as any[]) : rows(`${CARDS(scope.test)}?store_code=eq.${store}&status=neq.done&select=*`),
    backfill ? Promise.resolve([] as any[]) : rows(`listing_no_photos?store_code=eq.${store}&select=product_id,sku,title,price,product_handle,product_created_at&order=product_created_at.desc&limit=200`).catch(() => []),
    detailLines(store, scope, backfill ? "backfill" : "store"),
  ]);
  const titleRe = scope.test || backfill ? [] : await titleRechecking(store);
  const cards = new Map<string, any>(cardsRaw.filter((c: any) => !fullHidden(scope, c)).map((c: any) => [c.product_id, c]));
  const ids = [...new Set([...pq.keys(), ...lt.keys(), ...cat.keys(), ...cards.keys(), ...dt.keys(), ...titleRe.map((r: any) => r.product_id)])];
  const shop = await minis(store, ids).catch(() => new Map<string, Mini>());
  const ix = await loadListerIx();
  const factsBy = await loadFacts(store, ids).catch(() => new Map<string, FactRow[]>());
  const open: any[] = [], waiting: any[] = [];
  for (const pid of ids) {
    const card = cards.get(pid) || null;
    const lines = linesFor(pid, pq.get(pid), lt.get(pid), cat.get(pid), card, dt.get(pid));
    const m = shop.get(pid);
    // Being Rechecked: a card the store marked fixed, OR a listing whose only
    // line is a Details card waiting for its re-grade (0219).
    const dtOnlyRecheck = lines.length > 0 && lines.every((l: any) => l.kind === "details" && l.recheck);
    const waitingNow = (card && ["fixed", "regrading", "confirm"].includes(card.status)) || dtOnlyRecheck;
    // A card nothing is wrong with and nobody is waiting on is not a card.
    if (!lines.length && !waitingNow) continue;
    const lister = m ? listerFrom(m.tags, ix, store) : null;
    const c = {
      productId: pid,
      sku: m?.sku || pq.get(pid)?.sku || lt.get(pid)?.sku || cat.get(pid)?.sku || card?.sku || dt.get(pid)?.sku || "",
      title: m?.title || pq.get(pid)?.title || lt.get(pid)?.current_title || cat.get(pid)?.title || card?.title || dt.get(pid)?.title || "",
      price: m?.price ?? lt.get(pid)?.price ?? card?.price ?? dt.get(pid)?.price ?? null,
      handle: m?.handle || "", createdAt: m?.createdAt || null,
      lister: lister?.name || (m ? rawListerTag(m.tags) : null) || lt.get(pid)?.lister_tag || card?.lister_tag || null,
      photos: m?.photos || [],
      lines,
      // Slice 3: where two parts of the listing disagree (read-only, see conflictsFor).
      conflicts: conflictsFor(m?.title || pq.get(pid)?.title || lt.get(pid)?.current_title || '', pq.get(pid)?.sku || lt.get(pid)?.sku || dt.get(pid)?.sku || m?.sku || '', factsBy.get(pid), lt.get(pid), dt.get(pid)),
      card: !card && dtOnlyRecheck ? { status: "fixed", round: 1, returnedKind: null, returnedNote: null, returnedBy: null, returnedAt: null,
                     fixedBy: dt.get(pid)?.decided_by || null, fixedAt: dt.get(pid)?.decided_at || null, regrade: null, assignedTo: null, assigneeSeenAt: null }
          : card ? { status: card.status, round: card.round, returnedKind: card.returned_kind, returnedNote: card.returned_note,
                     returnedBy: card.returned_by, returnedAt: card.returned_at, fixedBy: card.fixed_by, fixedAt: card.fixed_at,
                     regrade: card.regrade, assignedTo: card.assigned_to || null, assigneeSeenAt: card.assignee_seen_at || null } : null,
    };
    (waitingNow ? waiting : open).push(c);
  }
  // Titles changed in Shopify, waiting on the title check (see titleRechecking).
  // A listing already on either list keeps its card; this only adds the rest.
  const listed = new Set([...open, ...waiting].map(c => c.productId));
  for (const r of titleRe) {
    if (listed.has(r.product_id)) continue;
    const m = shop.get(r.product_id);
    const lister = m ? listerFrom(m.tags, ix, store) : null;
    waiting.push({ productId: r.product_id, sku: m?.sku || r.sku || "", title: m?.title || r.now, price: m?.price ?? r.price ?? null,
      handle: m?.handle || "", createdAt: m?.createdAt || null,
      lister: lister?.name || (m ? rawListerTag(m.tags) : null) || r.lister_tag || null, photos: m?.photos || [],
      lines: [{ kind: "title", rechecking: true, severity: r.severity, was: r.current_title, current: r.now, suggested: null, findings: [] }],
      card: { status: "title-recheck", round: 1, returnedKind: null, returnedNote: null, returnedBy: null, returnedAt: null,
              fixedBy: null, fixedAt: null, regrade: null, assignedTo: null, assigneeSeenAt: null } });
  }
  // THE WHOLE GUIDE under a photo fix, as the example to shoot against (Ethan,
  // 2026-11-20: "show the whole guide underneath as an example for the user,
  // just like it used to"). One read of the guide for the whole store.
  if ([...open, ...waiting].some(c => c.lines.some((l: any) => l.kind === "photos"))) {
    const guides = await sheetGuides();
    for (const c of [...open, ...waiting]) for (const l of c.lines as any[]) {
      if (l.kind === "photos") l.guide = guides.get(l.sheetSlug) || guides.get(l.sheet) || [];
    }
  }
  // Sent back first (Ethan's, then a failed re-grade), then HIGHEST PRICE FIRST
  // (Ethan picked the list-and-detail design, 2026-11-18: the list reads
  // "Highest price first" — the expensive listing is the one worth fixing now).
  const rank = (c: any) => c.card?.status === "open" && c.card?.returnedKind
    ? ({ spot: 0, confirm: 1, regrade: 2 } as any)[c.card.returnedKind] ?? 3 : 4;
  open.sort((a, b) => rank(a) - rank(b) || (Number(b.price) || 0) - (Number(a.price) || 0));
  waiting.sort((a, b) => String(b.card?.fixedAt || "").localeCompare(String(a.card?.fixedAt || "")));
  return {
    scope: { name: scope.name, role: scope.role, stores: scope.stores, corp: scope.corp, mayFix: scope.mayFix, maySpot: scope.maySpot },
    store, open, waiting, backfill,
    fixedToday: (await fixedTodayFor([store], scope.test))[store] || 0,
    // The categories a listing in "Other" can be moved to — shopify-recat's own
    // list (matchable collections), so the move it is asked to make is one it
    // will accept.
    shelves: open.some((c: any) => c.lines.some((l: any) => l.kind === "category"))
      ? (await rows(`shopify_collections?matchable=is.true&select=handle,title&order=title`)).map((c: any) => ({ handle: c.handle, title: c.title }))
      : [],
    // createdAt so the store's Most Recent / Oldest sort can place them (2026-12-05).
    noPhotos: noPhotos.map((r: any) => ({ productId: r.product_id, sku: r.sku, title: r.title, price: r.price, handle: r.product_handle, createdAt: r.product_created_at || null })),
    shop: SHOP_BY_STORE[store],
    // The 5-minute picture check (0206) re-grades a re-shot listing by itself, so
    // with it on, a card marked fixed is rechecked without the overnight batch.
    regradeOn: Deno.env.get("LR_REGRADE_ON") === "1" || Deno.env.get("PQ_QUICK_ON") === "1",
  };
}

// Open cards per store, for the Listing Health pill and the All Stores card.
// The same rule as the queue (a listing with any open line, or a returned card),
// without the Shopify read.
async function countsView(scope: Scope) {
  const counts: Record<string, number> = {};
  await Promise.all(scope.stores.map(async st => {
    const [pq, lt, cat, cardsAll, dt] = await Promise.all([photoLines(st), titleLines(st), categoryLines(st),
      rows(`${CARDS(scope.test)}?store_code=eq.${st}&status=neq.done&select=product_id,status,ticks,returned_kind,assigned_to`),
      detailLines(st, scope)]);
    const cards = cardsAll.filter((c: any) => !fullHidden(scope, c));
    const waiting = new Set(cards.filter((c: any) => c.status !== "open").map((c: any) => c.product_id));
    const ids = new Set([...pq.keys(), ...lt.keys(), ...cat.keys(), ...[...dt].filter(([, v]: any) => !["fixed", "clean"].includes(v.status)).map(([k]) => k),
      ...cards.filter((c: any) => c.status === "open" && c.ticks).map((c: any) => c.product_id)]);
    counts[st] = [...ids].filter(id => !waiting.has(id)).length;
  }));
  return { scope: { stores: scope.stores }, counts };
}

// Midnight in Kansas City, as an instant — "today" on every count below.
function ctMidnightIso(): string {
  const now = new Date();
  const p = Object.fromEntries(new Intl.DateTimeFormat("en-US", { timeZone: "America/Chicago", hour12: false,
    hour: "2-digit", minute: "2-digit", second: "2-digit" }).formatToParts(now).map(x => [x.type, x.value]));
  const into = ((Number(p.hour) % 24) * 3600 + Number(p.minute) * 60 + Number(p.second)) * 1000;
  return new Date(now.getTime() - into - now.getMilliseconds()).toISOString();
}

// FIXED TODAY, per store: listings any of the four ways a fix happens touched
// since midnight CT — a card marked fixed, a title approved, a photo order or
// deletion approved, a category filed. One listing counts once.
async function fixedTodayFor(stores: string[], test = false): Promise<Record<string, number>> {
  const since = ctMidnightIso(), sIn = `store_code=in.(${stores.join(",")})`;
  const [cards, titles, photos, cats] = await Promise.all([
    rows(`${CARDS(test)}?${sIn}&fixed_at=gte.${since}&select=store_code,product_id&limit=1000`),
    rows(`listing_title_moves?${sIn}&applied_at=gte.${since}&select=store_code,product_id&limit=1000`),
    rows(`picture_quality_reviews?${sIn}&status=eq.applied&decided_at=gte.${since}&select=store_code,product_id&limit=1000`),
    rows(`collection_moves?${sIn}&applied_at=gte.${since}&undone_at=is.null&select=store_code,product_id&limit=1000`),
  ]);
  const seen: Record<string, Set<string>> = {};
  for (const r of [...cards, ...titles, ...photos, ...cats]) (seen[r.store_code] ||= new Set()).add(r.product_id);
  return Object.fromEntries(stores.map(s => [s, seen[s]?.size || 0]));
}

// The backfill listings waiting on the DM, per store: any open backfill title
// row or details card (0226). A Details card being rechecked is not waiting.
async function backfillCounts(scope: Scope): Promise<Record<string, number>> {
  const out: Record<string, number> = {};
  await Promise.all(scope.stores.map(async st => {
    const [lt, dt] = await Promise.all([titleLines(st, "backfill"), detailLines(st, scope, "backfill")]);
    out[st] = new Set([...lt.keys(), ...[...dt].filter(([, v]: any) => !["fixed", "clean"].includes(v.status)).map(([k]) => k)]).size;
  }));
  return out;
}

// THE DM'S TODAY PAGE (Ethan picked design "DM · Today", 2026-11-18): one tile
// per store, the two jobs (Spot Check, Confirm Fixes) with their counts, the
// most-flagged listers this week and how the checks are doing. One request.
async function todayView(scope: Scope) {
  // The Full Listing Review's waiting count, per store, and (2026-12-01) the
  // mixed Spot Check's ten — left and total, for the latest day picked.
  const [counts, fixed, cards, ready, confirm, flags, spot] = await Promise.all([
    countsView(scope), fixedTodayFor(scope.stores, scope.test),
    rows(`${CARDS(scope.test)}?store_code=in.(${scope.stores.join(",")})&status=eq.open&returned_kind=not.is.null&select=store_code`),
    scope.mayFull ? fullReady(scope.stores, scope.test) : Promise.resolve({} as Record<string, any>),
    rows(`${CARDS(scope.test)}?store_code=in.(${scope.stores.join(",")})&status=eq.confirm&select=store_code`),
    flagsView(scope, 1),
    scope.maySpot ? spotLatest(scope.stores) : Promise.resolve([] as any[]),
  ]);
  const bfLeft = scope.corp ? await backfillCounts(scope) : {} as Record<string, number>;
  const stores = scope.stores.map(st => ({
    backfillLeft: bfLeft[st] || 0,
    store: st, toFix: counts.counts[st] || 0, fixedToday: fixed[st] || 0,
    sentBack: cards.filter((c: any) => c.store_code === st).length,
    fullLeft: ready[st]?.ready || 0, fullMissed: ready[st]?.missed || 0, fullPassed: ready[st]?.passed || 0,
    spotLeft: spot.filter((p: any) => p.store_code === st && p.result === "pending").length,
    spotTotal: spot.filter((p: any) => p.store_code === st).length,
  }));
  const listers = flags.rows.filter((r: any) => r.listed >= 5 && r.lister !== "Unknown")
    .sort((a: any, b: any) => (b.rate ?? 0) - (a.rate ?? 0)).slice(0, 8);
  return { scope: { name: scope.name, stores: scope.stores }, day: ctDay(), stores,
           fullLeft: stores.reduce((n, s) => n + s.fullLeft, 0), fullMissed: stores.reduce((n, s) => n + s.fullMissed, 0),
           fullPassed: stores.reduce((n, s) => n + s.fullPassed, 0),
           backfillLeft: stores.reduce((n, s) => n + s.backfillLeft, 0),
           spotLeft: spot.filter((p: any) => p.result === "pending").length, spotTotal: spot.length,
           spotKinds: spot.reduce((o: any, p: any) => { o[p.kind] = (o[p.kind] || 0) + 1; return o; }, {}),
           confirm: confirm.length,
           listers, checkers: flags.checkers,
           spotNotes: (await spotNotesWaiting(scope.stores)).length };
}

// ⚠️ ONLY SEND-BACKS THE PHOTO CHECK MISSED (Ethan, 2026-11-19, on his first
// real one — angle and a dirty table: "should that even be in there? … I'm not
// copying that one for Claude, since it just had to do with stuff that you
// don't check for"). A send-back made only of Angle / Framing / Dirty Table is
// not a rule to fix; it comes back to him through Confirm Fixes as Check By
// Eye once the store marks it fixed. So it never waits here, never counts, and
// never raises the feed card.
async function spotNotesWaiting(stores: string[]): Promise<any[]> {
  const all = await rows(`listing_spot_checks?store_code=in.(${stores.join(",")})&result=eq.graded&triaged_at=is.null&select=*&order=decided_at.desc&limit=500`);
  return all.filter((w: any) => missedBy(w.ticks).length > 0);
}

// SPOT CHECK NOTES (0190): every listing Ethan sent back from the spot check,
// waiting until he clears it, plus the last 30 days of cleared ones — the same
// shape as Listing Health Notes. The ask is built here, next to the data it
// quotes, so the popup only copies it.
async function spotNotesView(scope: Scope) {
  const sIn = `store_code=in.(${scope.stores.join(",")})`;
  const [waiting, done] = await Promise.all([
    spotNotesWaiting(scope.stores),
    rows(`listing_spot_checks?${sIn}&result=eq.graded&triaged_at=gte.${new Date(Date.now() - 30 * 86400000).toISOString()}&select=id,store_code,product_id,sku,title,note,triaged_at&order=triaged_at.desc&limit=100`),
  ]);
  const pq = waiting.length ? await rows(`picture_quality_reviews?product_id=in.${inList(waiting.map((w: any) => w.product_id))}`
    + `&select=product_id,sheet_name,verdict,findings,stamp,reviewed_at`) : [];
  const pqOf = new Map<string, any>(pq.map((r: any) => [r.product_id, r]));
  const items = waiting.map((w: any) => {
    const r = pqOf.get(w.product_id);
    return { id: w.id, store: w.store_code, productId: w.product_id, sku: w.sku, title: w.title, price: w.price,
             lister: w.lister_tag, ticks: w.ticks, note: w.note, by: w.decided_by, at: w.decided_at,
             missed: missedBy(w.ticks), sheet: r?.sheet_name || null, recipe: String(r?.stamp || "").split(":")[0] || null,
             kind: w.kind || "photos",
             checkerSaid: (w.kind && w.kind !== "photos") ? [w.said].filter(Boolean)
               : (r?.findings || []).map((f: any) => f?.text).filter(Boolean) };
  });
  // Grouped by which check missed it — three photo misses on one sheet is a
  // rule to go and write; one is an anecdote.
  const groups: Record<string, any[]> = { photos: [] };
  for (const it of items) for (const m of it.missed) (groups[m] ||= []).push(it);
  const label: Record<string, string> = { photos: "Photo check (picture-quality, rules.ts)",
    title: "Title check (listing-titles)", details: "Details check (listing-details)",
    category: "Category check (collection_rules, shopify-recat)" };
  const ask = !items.length ? "" : [
    "These listings PASSED SPEEKSNET's automatic listing checks, and on my daily spot check I disagreed: each one should have been flagged.",
    "For each group, work out WHY the check passed it — read the listing in Shopify (link given) and the rule that should have caught it — and say what rule change would catch it without flagging good listings.",
    "Give the reasoning and the proposed change before changing any rule. Do not re-grade anything (paid) without asking me first.",
    "",
    ...Object.entries(groups).filter(([, g]) => g.length).flatMap(([k, g]) => [
      `## ${label[k]} — ${g.length} missed`,
      ...g.map((it: any) => [
        `- ${it.store} ${it.sku || ""} — ${it.title || ""} (${it.price != null ? "$" + it.price : "no price"})`,
        `  Shopify: https://admin.shopify.com/store/${(SHOP_BY_STORE[it.store] || "").replace(".myshopify.com", "")}/products/${String(it.productId).split("/").pop()}`,
        it.sheet ? `  Guide sheet: ${it.sheet}${it.recipe ? " (graded " + it.recipe + ")" : ""}` : "",
        `  What I found: ${ticksSay(it.ticks) || "—"}`,
        // Each tagged photo's own picture, so Claude looks at what Ethan looked at.
        ...((it.ticks?.photos || []).filter((ph: any) => ph.thumb).map((ph: any) => `  Photo ${ph.n} image: ${ph.thumb}`)),
        it.note ? `  My note: "${it.note}"` : "",
        it.checkerSaid.length ? `  The ${SPOT_KIND_SAY[it.kind] || "photo check"} said: ${it.checkerSaid.join(" ")}` : `  The ${SPOT_KIND_SAY[it.kind] || "photo check"} said nothing was wrong.`,
      ].filter(Boolean).join("\n")),
      "",
    ]),
  ].join("\n");
  return { scope: { stores: scope.stores }, total: items.length, items,
           done: done.map((d: any) => ({ id: d.id, store: d.store_code, productId: d.product_id, sku: d.sku, title: d.title, note: d.note, takenAt: d.triaged_at })),
           ask };
}

// The sheet's required shots, by sheet name or slug — the ticks on Grade It Myself.
async function sheetShots(): Promise<Map<string, string[]>> {
  const cats = await rows(`pg_categories?active=eq.true&select=id,slug,name`);
  const shots = await rows(`pg_shots?select=category_id,label,sort_order&order=sort_order`);
  const out = new Map<string, string[]>();
  for (const c of cats) {
    // A repeatable shot (Extra Accessories) appears once per slot; one tick is enough.
    const mine = [...new Set<string>(shots.filter((s: any) => s.category_id === c.id).map((s: any) => String(s.label)))];
    out.set(c.slug, mine); out.set(c.name, mine);
  }
  return out;
}

// The guide itself, slot by slot, with its example photo — the Guide Order strip
// on the spot check (Ethan, 2026-11-18: "I like the guide order having the
// pictures like before"). Public object URLs, never the image-transform
// endpoint: Pro has 100 transforms a cycle and a 10-11 script tripped the cap.
async function sheetGuides(): Promise<Map<string, { label: string; img: string | null; cond: string | null }[]>> {
  const cats = await rows(`pg_categories?active=eq.true&select=id,slug,name`);
  const shots = await rows(`pg_shots?select=category_id,label,cond_label,image_path,sort_order&order=sort_order`);
  const out = new Map<string, { label: string; img: string | null; cond: string | null }[]>();
  for (const c of cats) {
    const mine = shots.filter((x: any) => x.category_id === c.id).map((x: any) => ({
      label: String(x.label), cond: x.cond_label || null,
      img: x.image_path ? `${SUPABASE_URL}/storage/v1/object/public/picture-guide/${encodeURIComponent(x.image_path)}` : null }));
    out.set(c.slug, mine); out.set(c.name, mine);
  }
  return out;
}

// ---- THE MIXED SPOT CHECK (0221, Ethan 2026-12-01) ---------------------------------
// Ten passes a day IN ALL, not ten per store, and not only photos: "mix and
// match the passes (title passes, details passes, photos, etc.)". Picked at 6am
// (pickSpotMixed), answered by the DM on the Spot Check screen.
const SPOT_N = 10;
const SPOT_DAYS = 7;   // a listing made this recently can be picked
const SPOT_KIND_SAY: Record<string, string> = {
  photos: "photo check", title: "title check", details: "details check", category: "category check" };

// The latest mixed day's picks (rank > 0 — a full review's own row is rank 0).
async function spotLatest(stores: string[]): Promise<any[]> {
  // Mixed picks only (`said` is set by pickSpotMixed): the retired per-store
  // photo picks of 11-30 and before never count (Ethan, 2026-12-01: "Start me
  // off at 0 for today and have it give me my first 10 tomorrow").
  const recent = await rows(`listing_spot_checks?store_code=in.(${stores.join(",")})&rank=gt.0&said=not.is.null`
    + `&day=gte.${ctDay(new Date(Date.now() - 6 * 86400000))}&select=*&order=day.desc,rank.asc&limit=200`);
  const day = recent[0]?.day;
  return day ? recent.filter((p: any) => p.day === day) : [];
}

async function spotView(scope: Scope, _asked: string) {
  const picks = await spotLatest(scope.stores);
  const [guides, pqRows] = picks.length ? await Promise.all([sheetGuides(),
    rows(`picture_quality_reviews?product_id=in.${inList(picks.map((p: any) => p.product_id))}&select=product_id,sheet_slug,sheet_name`)])
    : [new Map<string, any>(), []];
  const sheetOf = new Map<string, any>(pqRows.map((r: any) => [String(r.product_id), r]));
  const shopOf = new Map<string, Map<string, Mini>>();
  for (const st of [...new Set(picks.map((p: any) => p.store_code))] as string[]) {
    shopOf.set(st, await minis(st, picks.filter((p: any) => p.store_code === st).map((p: any) => p.product_id)).catch(() => new Map<string, Mini>()));
  }
  const items = picks.map((p: any) => {
    const m = shopOf.get(p.store_code)?.get(p.product_id), pr = sheetOf.get(String(p.product_id));
    return {
      id: p.id, store: p.store_code, productId: p.product_id, kind: p.kind || "photos", said: p.said || null,
      sku: m?.sku || p.sku, title: m?.title || p.title, price: p.price, handle: m?.handle || "",
      lister: p.lister_tag, rank: p.rank, result: p.result, note: p.note, decidedBy: p.decided_by, decidedAt: p.decided_at,
      photos: m?.photos || [], gone: !m,
      sheet: pr?.sheet_name || null, guide: (p.kind || "photos") === "photos" ? (guides.get(pr?.sheet_slug) || guides.get(pr?.sheet_name) || []) : [],
    };
  });
  return { scope: { name: scope.name, stores: scope.stores }, day: picks[0]?.day || null, items, shops: SHOP_BY_STORE };
}

// 6am: today's ten. Takes turns between the checks with a pass to offer, highest
// price first within each, and spreads across stores (the store with the fewest
// picks so far goes first). Never a listing that has had a spot check before, of
// any kind (one row per listing — the table's unique key). Free: reads only.
async function pickSpotMixed(day: string): Promise<Record<string, unknown>> {
  if (Deno.env.get("SPOT_OFF") === "1") return { off: true };
  const have = await rows(`listing_spot_checks?day=eq.${day}&rank=gt.0&select=id&limit=1`);
  if (have.length) return { kept: true };
  const since = new Date(Date.now() - SPOT_DAYS * 86400000).toISOString();
  const cat = await allRows(`ebay_catalog?quantity=gt.0&product_created_at=gte.${since}`
    + `&select=store_code,product_id,sku,title,price,collections,online_published&order=product_id`);
  const seen = new Set((await allRows(`listing_spot_checks?select=store_code,product_id&order=id`)).map((r: any) => `${r.store_code}|${r.product_id}`));
  const live = new Map<string, any>();
  for (const c of cat) {
    const k = `${c.store_code}|${c.product_id}`;
    if (STORES.includes(c.store_code) && !seen.has(k) && !live.has(k)) live.set(k, c);
  }
  const byStore = new Map<string, string[]>();
  for (const c of live.values()) (byStore.get(c.store_code) || byStore.set(c.store_code, []).get(c.store_code)!).push(c.product_id);
  const cand: Record<string, { k: string; said: string }[]> = { photos: [], title: [], details: [], category: [] };
  // Photos: an open pass on the current recipe — what the photo check said yes to.
  for (const r of await allRows(`picture_quality_reviews?status=eq.open&verdict=eq.pass&stamp=like.${PQ_RECIPE}:*&select=store_code,product_id,sheet_name&order=product_id`)) {
    const k = `${r.store_code}|${r.product_id}`;
    if (live.has(k)) cand.photos.push({ k, said: `Passed against the ${r.sheet_name || "picture"} guide — nothing missing, nothing out of order` });
  }
  // Titles and details: a clean row. Categories: on a real shelf (not Other),
  // live on the online store, and not on the misfiled list.
  const shelves = new Map<string, string>((await rows(`shopify_collections?select=handle,title`)).map((c: any) => [c.handle, c.title]));
  for (const [st, ids] of byStore) {
    for (let i = 0; i < ids.length; i += 150) {
      const chunk = inList(ids.slice(i, i + 150));
      for (const t of await rows(`listing_title_reviews?store_code=eq.${st}&product_id=in.${chunk}&status=eq.clean&select=product_id`)) {
        cand.title.push({ k: `${st}|${t.product_id}`, said: "The title check found nothing to change in this title" });
      }
      for (const d of await rows(`listing_details?store_code=eq.${st}&product_id=in.${chunk}&status=eq.clean&test=is.false&backfill=is.false&select=product_id`)) {
        cand.details.push({ k: `${st}|${d.product_id}`, said: "The details check found every field matching the photos" });
      }
      const mis = new Set((await rows(`collection_misfiled?store_code=eq.${st}&product_id=in.${chunk}&select=product_id`)).map((m: any) => m.product_id));
      for (const pid of ids.slice(i, i + 150)) {
        const c = live.get(`${st}|${pid}`);
        const real = (c.collections || []).filter((h: string) => h !== "newly-listed-devices");
        if (!c.online_published || !real.length || real.includes("other") || mis.has(pid)) continue;
        cand.category.push({ k: `${st}|${pid}`, said: `Filed under ${real.map((h: string) => shelves.get(h) || h).join(", ")} — the category check raised nothing` });
      }
    }
  }
  const price = (k: string) => Number(live.get(k)?.price || 0);
  for (const list of Object.values(cand)) list.sort((a, b) => price(b.k) - price(a.k));
  const picked: { k: string; kind: string; said: string }[] = [];
  const taken = new Set<string>(), perStore: Record<string, number> = {};
  const kinds = Object.keys(cand).filter(kd => cand[kd].length);
  for (let turn = 0; picked.length < SPOT_N && kinds.length; turn++) {
    const kind = kinds[turn % kinds.length];
    const open = cand[kind].filter(c => !taken.has(c.k));
    if (!open.length) { kinds.splice(kinds.indexOf(kind), 1); continue; }
    // The store with the fewest picks so far; highest price within it.
    const low = Math.min(...open.map(c => perStore[c.k.split("|")[0]] || 0));
    const c = open.find(x => (perStore[x.k.split("|")[0]] || 0) === low)!;
    taken.add(c.k); perStore[c.k.split("|")[0]] = (perStore[c.k.split("|")[0]] || 0) + 1;
    picked.push({ k: c.k, kind, said: c.said });
  }
  if (!picked.length) return { picked: 0, candidates: Object.fromEntries(Object.entries(cand).map(([k, v]) => [k, v.length])) };
  const who = new Map<string, any>();
  for (const st of [...new Set(picked.map(p => p.k.split("|")[0]))]) {
    const ids = picked.filter(p => p.k.startsWith(st + "|")).map(p => p.k.split("|")[1]);
    for (const l of await rows(`listing_listers?store_code=eq.${st}&product_id=in.${inList(ids)}&select=product_id,lister_tag,lister_name`)) who.set(`${st}|${l.product_id}`, l);
  }
  await sb("listing_spot_checks?on_conflict=store_code,product_id", {
    method: "POST", headers: { Prefer: "resolution=ignore-duplicates,return=minimal" },
    body: JSON.stringify(picked.map((p, i) => {
      const c = live.get(p.k), w = who.get(p.k);
      return { day, store_code: c.store_code, product_id: c.product_id, sku: c.sku || null, title: c.title || null,
        price: c.price ?? null, lister_tag: w?.lister_name || w?.lister_tag || null, rank: i + 1, result: "pending",
        kind: p.kind, said: p.said, checker_passed: [p.kind] };
    })) });
  return { picked: picked.length, kinds: picked.reduce((o: any, p) => { o[p.kind] = (o[p.kind] || 0) + 1; return o; }, {}),
           candidates: Object.fromEntries(Object.entries(cand).map(([k, v]) => [k, v.length])) };
}

async function confirmView(scope: Scope) {
  const cards = await rows(`${CARDS(scope.test)}?status=eq.confirm&store_code=in.(${scope.stores.join(",")})&select=*&order=regraded_at.desc&limit=200`);
  const byStore: Record<string, any[]> = {};
  for (const c of cards) (byStore[c.store_code] ||= []).push(c);
  // THE GUIDE NEXT TO THE FIX (Ethan, 2026-11-30: "I'd like to see what the
  // picture guide actually shows, so I know to compare and make sure they
  // actually made the correct fixes"). Same strip as the Spot Check: the
  // listing's guide sheet from its picture check, slot by slot with examples.
  const [guides, pqRows] = cards.length ? await Promise.all([sheetGuides(),
    rows(`picture_quality_reviews?product_id=in.${inList(cards.map((c: any) => c.product_id))}&select=product_id,sheet_slug,sheet_name`)])
    : [new Map<string, any>(), []];
  const sheetOf = new Map<string, any>(pqRows.map((r: any) => [String(r.product_id), r]));
  const items: any[] = [];
  for (const [st, list] of Object.entries(byStore)) {
    const shop = await minis(st, list.map(c => c.product_id)).catch(() => new Map<string, Mini>());
    for (const c of list) {
      const m = shop.get(c.product_id), pr = sheetOf.get(String(c.product_id));
      items.push({ store: st, productId: c.product_id, sku: m?.sku || c.sku, title: m?.title || c.title, price: c.price,
        handle: m?.handle || "", lister: c.lister_tag, round: c.round, ticks: c.ticks, returnedNote: c.returned_note,
        returnedKind: c.returned_kind, fixedBy: c.fixed_by, fixedAt: c.fixed_at, regrade: c.regrade, regradedAt: c.regraded_at,
        photos: m?.photos || [], gone: !m, manualOnly: !!(c.regrade && c.regrade.manualOnly),
        sheet: pr?.sheet_name || null, guide: guides.get(pr?.sheet_slug) || guides.get(pr?.sheet_name) || [] });
    }
  }
  return { scope: { name: scope.name, stores: scope.stores }, items, shops: SHOP_BY_STORE };
}

async function flagsView(scope: Scope, weeks: number) {
  const since = ctMonday(new Date(Date.now() - (weeks - 1) * 7 * 86400000));
  const sIn = `store_code=in.(${scope.stores.join(",")})`;
  const [listedAll, flags, spots] = await Promise.all([
    allRows(`listing_listers?${sIn}&created_at=gte.${since}&select=store_code,product_id,lister_tag,lister_name,created_at&order=product_id`),
    allRows(`listing_flags?${sIn}&week=gte.${since}&select=week,store_code,product_id,lister_tag,source,checker_miss,missed_by,dismissed&order=id`),
    allRows(`listing_spot_checks?${sIn}&day=gte.${since}&result=neq.pending&result=neq.cleared&select=day,store_code,result,checker_passed,ticks,kind&order=id`),
  ]);
  // THROUGH YESTERDAY (Ethan, 2026-11-18: "show the current week and the through
  // date (yesterday)"): today's listings have not been through tonight's checks,
  // so counting them would only drag every rate down until morning.
  const until = new Date(ctMidnightIso()).getTime();
  // ⚠️ "LISTED" IS WHAT A CHECK LOOKED AT (Ethan, 2026-12-02: "Yes"). Every new
  // Shopify product used to count, including POS checkout items (KS01-…-CheckOut,
  // KS01-SWJC: no tag, never on the online store or eBay) and listings that sold
  // or went out of stock before a check reached them. Nothing can ever flag
  // those, so they only dragged rates down (OVL's Unknown row was 51 of them).
  // Each tool reads its own record of what it checked — picture_quality_reviews,
  // listing_title_reviews, listing_details — so each tool's rate is over the
  // listings THAT tool checked, and Listed is the ones any tool checked. The
  // date filters are only there to keep the reads small: every check happens
  // after the listing exists, so nothing in the window is cut off.
  const sinceIso = new Date(since + "T00:00:00Z").toISOString();
  const [pqDone, tiDone, deDone] = await Promise.all([
    allRows(`picture_quality_reviews?${sIn}&reviewed_at=gte.${sinceIso}&select=store_code,product_id&order=product_id`),
    allRows(`listing_title_reviews?${sIn}&created_at=gte.${sinceIso}&select=store_code,product_id&order=product_id`),
    allRows(`listing_details?${sIn}&test=is.false&checked_at=gte.${sinceIso}&select=store_code,product_id&order=product_id`),
  ]);
  const ids = (xs: any[]) => new Set(xs.map((x: any) => `${x.store_code}|${x.product_id}`));
  const checkedBy: Record<string, Set<string>> = { photos: ids(pqDone), title: ids(tiDone), details: ids(deDone) };
  const flaggedAt = new Set(flags.map((f: any) => `${f.store_code}|${f.product_id}`));
  const listed = listedAll.filter((l: any) => {
    if (new Date(l.created_at).getTime() >= until) return false;
    const k = `${l.store_code}|${l.product_id}`;
    return flaggedAt.has(k) || Object.values(checkedBy).some(s => s.has(k));
  });
  const nameOf = new Map<string, string>();
  for (const l of listed) if (l.lister_tag) nameOf.set(`${l.store_code}|${l.lister_tag}`, l.lister_name || l.lister_tag);
  // ⚠️ A FLAG COUNTS ONLY ON A LISTING THAT IS IN "LISTED" (Ethan, 2026-12-02:
  // 333% for a lister with 3 listings and 10 flags). The photo check flags a
  // listing minutes after it goes up, from Shopify; "Listed" is the morning job's
  // list. A flag with no listing under it — listed today (after the through
  // date), or one the list missed — made the rate climb past 100%. So a flag is
  // bucketed by ITS LISTING's week and lister, never by what the flag row says,
  // and a flag on a listing that is not counted is not counted either. The rate
  // can no longer pass 100%; a missed listing waits for the morning list.
  const where = new Map<string, any>();
  for (const l of listed) where.set(`${l.store_code}|${l.product_id}`, l);
  // PER TOOL (Ethan, 2026-12-02: "show flag rate per lister per tool"). The
  // label check reads the title's part number, so it is the title's; Relist is
  // part of the Details check. A category is never a flag (2026-11-23).
  const TOOL_OF: Record<string, string> = { photos: "photos", title: "title", label: "title", details: "details", relist: "details", ethan: "ethan" };
  type Bucket = { week: string; store: string; lister: string; listed: number; checked: Record<string, number>; tools: Record<string, Set<string>>; dismissedOnly: Set<string> };
  const t = new Map<string, Bucket>();
  const get = (w: string, st: string, tag: string | null) => {
    const k = `${w}|${st}|${tag || ""}`;
    if (!t.has(k)) t.set(k, { week: w, store: st, lister: tag ? (nameOf.get(`${st}|${tag}`) || tag) : "Unknown",
                              listed: 0, checked: { photos: 0, title: 0, details: 0 }, tools: { photos: new Set(), title: new Set(), details: new Set(), ethan: new Set() }, dismissedOnly: new Set() });
    return t.get(k)!;
  };
  for (const l of listed) {
    const b = get(ctMonday(l.created_at), l.store_code, l.lister_tag), k = `${l.store_code}|${l.product_id}`;
    b.listed++;
    for (const tool of Object.keys(b.checked)) if (checkedBy[tool].has(k)) b.checked[tool]++;
  }
  // A flag is proof the tool looked, even if its review row is gone since.
  const live = new Set<string>();
  for (const f of flags) if (!f.dismissed && TOOL_OF[f.source]) live.add(`${f.store_code}|${f.product_id}`);
  let unmatched = 0;
  for (const f of flags) {
    const tool = TOOL_OF[f.source];
    if (!tool) continue;
    const l = where.get(`${f.store_code}|${f.product_id}`);
    if (!l) { if (!f.dismissed) unmatched++; continue; }
    const b = get(ctMonday(l.created_at), l.store_code, l.lister_tag);
    if (tool === "ethan" || !f.dismissed) b.tools[tool].add(f.product_id);
    else if (!live.has(`${f.store_code}|${f.product_id}`)) b.dismissedOnly.add(f.product_id);
  }
  const pct = (n: number, d: number) => d ? Math.round(n / d * 100) : null;
  const out = [...t.values()].map(b => {
    const any = new Set(Object.values(b.tools).flatMap(x => [...x]));
    const tools: Record<string, number> = {};
    for (const [k, v] of Object.entries(b.tools)) tools[k] = v.size;
    return { week: b.week, store: b.store, lister: b.lister, listed: b.listed, flagged: any.size,
             checkerFlags: new Set([...b.tools.photos, ...b.tools.title, ...b.tools.details]).size,
             ethanSendBacks: b.tools.ethan.size, dismissed: b.dismissedOnly.size, tools,
             checked: Object.fromEntries(Object.entries(b.checked).map(([k, n]) => [k, Math.max(n, b.tools[k].size)])),
             rate: pct(any.size, b.listed) };
  }).sort((a, b) => b.week.localeCompare(a.week) || a.store.localeCompare(b.store) || (b.rate ?? -1) - (a.rate ?? -1));
  // Checker accuracy from the spot checks: a graded pass is a miss for every
  // checker Ethan's ticks say got it wrong.
  // Per check (0221): a spot row audits the one check that passed it (kind).
  const checkers: Record<string, { checked: number; misses: number }> = {
    photos: { checked: 0, misses: 0 } };
  for (const s of spots) {
    const k = String(s.kind || "photos");
    (checkers[k] ||= { checked: 0, misses: 0 }).checked++;
    if (s.result === "graded" && missedBy(s.ticks).includes(k)) checkers[k].misses++;
  }
  return { scope: { stores: scope.stores }, since, weeks, through: ctDay(new Date(until - 12 * 3600000)), rows: out, checkers, unmatched };
}

// ⚠️ THE SPOT CHECK IS PICTURES ONLY, FOR NOW (Ethan, 2026-11-19: "keep that
// just for pictures … I do want to bridge this out to full listing review").
// Its ticks are the guide's missing shots and the order — what the photo check
// looks at — plus `eye`: angle, framing, a dirty table, which it does not look
// at yet. `eye` is NOT a miss (a pass cannot have got wrong what nothing
// checked); it still counts against the lister and goes to Claude as an idea.
function missedBy(ticks: any): string[] {
  if (!ticks) return [];
  // A mixed spot check's miss (0221) names the check that passed it.
  if (ticks.kind) return [String(ticks.kind)];
  return (ticks.missing || []).length || ticks.order ? ["photos"] : [];
}
const EYE_OK = new Set(["Angle", "Framing", "Dirty Table"]);
// Only something the overnight photo recheck can actually see is worth paying
// it to look: a missing guide shot or the order.
const photoCheckable = (t: any) => !!t && (((t.missing || []).length > 0) || !!t.order);
// The ticks, as the sentence a manager reads and the note Claude reads.
function ticksSay(ticks: any): string {
  if (!ticks) return "";
  const out: string[] = [];
  if ((ticks.missing || []).length) out.push(`Missing: ${ticks.missing.join(", ")}`);
  if (ticks.order) out.push("Photos out of the guide's order");
  if (ticks.title) out.push("Title wrong");
  if ((ticks.fields || []).length) out.push(`Wrong field: ${ticks.fields.join(", ")}`);
  if (ticks.category) out.push("Wrong category");
  if (ticks.kind) out.push(`The ${SPOT_KIND_SAY[ticks.kind] || ticks.kind} passed it, and should have flagged it`);
  if (ticks.retake) out.push("Retake the photos (see the note)");
  if (ticks.photoBack) out.push("The photo check was right — fix what the note says");
  // A full review's parts (0197): the part, then Ethan's note on it.
  for (const pt of (ticks.parts || [])) out.push(`${pt.part}: "${pt.note || ""}"`);
  // Per photo (Ethan, 2026-11-19): what is wrong with EACH photo, and a note
  // for it — "photo 3 is the angle and a dirty table, photo 4 only the table".
  for (const ph of (ticks.photos || [])) {
    out.push(`Photo ${ph.n}: ${(ph.tags || []).join(", ") || "see note"}${ph.note ? ` — "${ph.note}"` : ""}`);
  }
  const loose = (ticks.eye || []).filter((x: string) => !(ticks.photos || []).some((ph: any) => (ph.tags || []).includes(x)));
  if (loose.length) out.push(`Only checked by eye: ${loose.join(", ")}`);
  return out.join(". ");
}

// --- writes ------------------------------------------------------------------------------------

// ⚠️ TEST CARDS (0203): a test account's cards live in listing_review_cards_test,
// never the real table — a card is keyed by (store, listing), so a test send on
// a real listing would otherwise overwrite that listing's real card. Every read
// and write of cards goes through CARDS(test). The re-grade and settle jobs only
// ever read the real table.
const CARDS = (test = false) => test ? "listing_review_cards_test" : "listing_review_cards";
async function cardOf(store: string, pid: string, test = false) {
  return (await rows(`${CARDS(test)}?store_code=eq.${store}&product_id=eq.${enc(pid)}&select=*&limit=1`))?.[0] || null;
}
async function upsertCard(row: Record<string, unknown>, test = false) {
  await sb(`${CARDS(test)}?on_conflict=store_code,product_id`, {
    method: "POST", headers: { Prefer: "resolution=merge-duplicates,return=minimal" },
    body: JSON.stringify({ ...row, updated_at: new Date().toISOString() }) });
}
async function patchCard(store: string, pid: string, patch: Record<string, unknown>, test = false) {
  await sb(`${CARDS(test)}?store_code=eq.${store}&product_id=eq.${enc(pid)}`, {
    method: "PATCH", headers: { Prefer: "return=minimal" }, body: JSON.stringify({ ...patch, updated_at: new Date().toISOString() }) });
}
async function addFlag(f: Record<string, unknown>, update = false) {
  await sb("listing_flags?on_conflict=store_code,product_id,source", {
    method: "POST", headers: { Prefer: `resolution=${update ? "merge" : "ignore"}-duplicates,return=minimal` },
    body: JSON.stringify(f) });
}
// WHO A SEND-BACK GOES TO (0204): the lister, by the Shopify tag the daily job
// already reads (listing_listers) — but only when that name is somebody's
// SPEEKSNET account at this store. No tag, or a tag that is nobody's account
// (Ethan, 2026-11-23: SBuggs is a temp — "just send that to the manager and
// just have him delegate that"), leaves it unassigned: the manager's alone.
// A test send is assigned to the store's test employee, so Test DM → Test
// Employee can be tried without reaching a real person.
// ⚠️ listing_listers only holds listings the daily job has seen (recent ones).
// An older listing has no row there, yet View Listing shows its lister from the
// live Shopify tags — so a send-back read only the table and went to the manager
// while the header said "Rorie" (2026-11-24). Fall back to the same live read.
async function assigneeFor(store: string, pid: string, test: boolean): Promise<string | null> {
  if (test) {
    const t = await rows(`test_users?store=eq.${store}&select=name,role`);
    return (t.find((x: any) => /^employee$/i.test(String(x.role || "").trim()))
      || t.find((x: any) => /^assistant manager$/i.test(String(x.role || "").trim())))?.name || null;
  }
  let who = (await rows(`listing_listers?store_code=eq.${store}&product_id=eq.${enc(pid)}&select=lister_name&limit=1`))?.[0]?.lister_name || null;
  if (!who) {
    try {
      const { shop, token } = await shopFor(store);
      const tags = (await gql(shop, token, `query($id: ID!) { product(id: $id) { tags } }`, { id: pid }))?.product?.tags || [];
      who = listerFrom(tags, await loadListerIx(), store)?.name || null;
    } catch { who = null; }
  }
  if (!who) return null;
  const u = (await rows(`users?name=ilike.${enc(who)}&select=name,store,role&limit=5`))
    .find((x: any) => String(x.store || "").toUpperCase() === store && String(x.role || "").toLowerCase().trim() !== "store");
  return u ? String(u.name) : null;
}
// A full-review card: kind full/notes, or a later round of one (Fix Not Accepted,
// a failed recheck) — full-review ticks always carry `parts`, spot ticks never do.
const isFullCard = (c: any) => !!c && (c.returned_kind === "full" || c.returned_kind === "notes" || Array.isArray(c.ticks?.parts));
const fullHidden = (scope: Scope, c: any) => OWN_FULL_ONLY.includes(scope.role) && isFullCard(c) && !sameName(c.assigned_to, scope.name);
const sameName = (a: unknown, b: unknown) => String(a || "").trim().toLowerCase() === String(b || "").trim().toLowerCase() && !!String(a || "").trim();
// THE LISTER'S OWN OPEN PHOTO FIXES (0206): picture_quality_reviews rows the
// grader saved with this person as lister_name (their Shopify tag matched their
// account at grading time). Test accounts list nothing, so they get none.
async function minePhotos(scope: Scope): Promise<any[]> {
  if (scope.test) return [];
  const pq = await rows(`picture_quality_reviews?store_code=eq.${scope.stores[0]}&status=eq.open&verdict=in.(retake,fix,reorder)`
    + `&stamp=like.${PQ_RECIPE}:*&lister_name=ilike.${enc(scope.name)}`
    + `&select=product_id,sku,title,verdict,findings,reorder,deletion,sheet_name,sheet_slug,reviewed_at,lister_name&limit=200`);
  return pq.filter((r: any) => sameName(r.lister_name, scope.name));
}
async function mineCards(scope: Scope) {
  const all = await rows(`${CARDS(scope.test)}?store_code=eq.${scope.stores[0]}&status=eq.open&assigned_to=not.is.null&select=*&order=returned_at.desc&limit=200`);
  return all.filter((c: any) => sameName(c.assigned_to, scope.name) && c.returned_kind !== "notes");
}
// May this person mark this listing fixed or sold as its lister? (2026-11-27)
async function ownPhotoRow(scope: Scope, store: string, pid: string): Promise<boolean> {
  if (scope.test || store !== scope.stores[0]) return false;
  const r = (await rows(`picture_quality_reviews?store_code=eq.${store}&product_id=eq.${enc(pid)}&status=eq.open`
    + `&verdict=in.(retake,fix,reorder)&select=lister_name&limit=1`))?.[0];
  return !!r && sameName(r.lister_name, scope.name);
}
// MY FIXES — the open list, plus what is waiting on the recheck. A photo fix the
// lister (or the manager) marked fixed leaves the open list at once and waits
// under Being Rechecked until the picture check grades the new photos (Ethan,
// 2026-11-27). Both readers below share this split, so the count matches.
async function mineSplit(scope: Scope) {
  const [cards, photos, waitingAll] = await Promise.all([mineCards(scope), minePhotos(scope),
    rows(`${CARDS(scope.test)}?store_code=eq.${scope.stores[0]}&status=in.(fixed,regrading)&select=*&order=fixed_at.desc&limit=200`)]);
  const myPhoto = new Set(photos.map((r: any) => String(r.product_id)));
  const waiting = waitingAll.filter((c: any) => sameName(c.assigned_to, scope.name) || myPhoto.has(String(c.product_id)));
  const skip = new Set([...cards, ...waiting].map((c: any) => String(c.product_id)));
  return { cards, waiting, photoOnly: photos.filter((r: any) => !skip.has(String(r.product_id))) };
}
// MY FIXES: the send-backs on listings this person made, with the photos.
async function mineView(scope: Scope) {
  const store = scope.stores[0];
  const { cards, waiting, photoOnly } = await mineSplit(scope);
  const shop = await minis(store, [...cards, ...waiting].map((c: any) => c.product_id).concat(photoOnly.map((r: any) => r.product_id)))
    .catch(() => new Map<string, Mini>());
  const guides = photoOnly.length ? await sheetGuides() : new Map<string, any>();
  return {
    scope: { name: scope.name, stores: scope.stores }, store, shop: SHOP_BY_STORE[store],
    // Photo fixes from the picture check. The fix is re-shooting or reordering in
    // Shopify; I Fixed It moves it to Being Rechecked (2026-11-27), and the
    // 5-minute check re-grades it as soon as the photos change. It Sold takes a
    // sold one off (it still counts).
    photoItems: photoOnly.map((r: any) => {
      const m = shop.get(r.product_id);
      const line: any = linesFor(r.product_id, r, null, null, null)[0];
      line.guide = guides.get(line.sheetSlug) || guides.get(line.sheet) || [];
      return { productId: r.product_id, sku: m?.sku || r.sku, title: m?.title || r.title, price: m?.price ?? null,
               handle: m?.handle || "", createdAt: m?.createdAt || null, photos: m?.photos || [], gradedAt: r.reviewed_at,
               lines: [line] };
    }),
    items: cards.map((c: any) => {
      const m = shop.get(c.product_id);
      return { productId: c.product_id, sku: m?.sku || c.sku, title: m?.title || c.title, price: m?.price ?? c.price,
               handle: m?.handle || "", createdAt: m?.createdAt || null, photos: m?.photos || [],
               lines: [{ kind: "ethan", ticks: c.ticks }],
               card: { status: c.status, round: c.round, returnedKind: c.returned_kind, returnedNote: c.returned_note,
                       returnedBy: c.returned_by, returnedAt: c.returned_at, assignedTo: c.assigned_to, assigneeSeenAt: c.assignee_seen_at } };
    }),
    waiting: waiting.map((c: any) => {
      const m = shop.get(c.product_id);
      return { productId: c.product_id, sku: m?.sku || c.sku, title: m?.title || c.title, photos: (m?.photos || []).slice(0, 1),
               status: c.status, fixedBy: c.fixed_by, fixedAt: c.fixed_at };
    }),
  };
}

async function listingWeek(store: string, pid: string, fallback = new Date()) {
  const l = (await rows(`listing_listers?store_code=eq.${store}&product_id=eq.${enc(pid)}&select=created_at,lister_tag&limit=1`))?.[0];
  if (l?.created_at) return { week: ctMonday(l.created_at), lister: l.lister_tag || null };
  const c = (await rows(`ebay_catalog?store_code=eq.${store}&product_id=eq.${enc(pid)}&select=product_created_at&limit=1`))?.[0];
  return { week: ctMonday(c?.product_created_at || fallback), lister: null };
}

async function handlePost(req: Request, scope: Scope) {
  const body = await req.json().catch(() => ({}));
  const action = String(body.action || "");
  // ⚠️ TEST ACCOUNTS (Ethan, 2026-11-23: "from the test DM to the test manager for
  // that store, just so I don't accidentally send one"): the full-review loop
  // only — send, mark fixed, Got It, confirm or send back — on their own cards
  // (CARDS(true)), with no flag written. Everything else stays read-only.
  const TEST_OK = ["full-review", "full-clear", "mark-fixed", "undo-fixed", "notes-seen", "confirm", "send-back", "mine-seen"];
  if (scope.test && !TEST_OK.includes(action)) return json({ error: "forbidden", detail: "Test accounts can only try the Full Listing Review loop." }, 403);
  const T = scope.test;
  const now = new Date().toISOString();

  // The lister opened it (0204): the manager sees "Seen" beside the card.
  if (action === "mine-seen") {
    const pid = String(body.productId || ""), store = scope.stores[0];
    const card = await cardOf(store, pid, T);
    if (!card || !sameName(card.assigned_to, scope.name)) return json({ error: "forbidden" }, 403);
    if (!card.assignee_seen_at) await patchCard(store, pid, { assignee_seen_at: now }, T);
    return json({ ok: true });
  }

  // NOTES ONLY, read (0203): the manager has seen Ethan's notes. Nothing to fix,
  // nothing to confirm, never a flag — the card is simply done.
  if (action === "notes-seen") {
    const store = String(body.store || "").toUpperCase(), pid = String(body.productId || "");
    if (!scope.stores.includes(store) || !pid) return json({ error: "forbidden" }, 403);
    const card = await cardOf(store, pid, T);
    if (card && fullHidden(scope, card)) return json({ error: "forbidden" }, 403);
    if (!card || card.status !== "open" || card.returned_kind !== "notes") return json({ error: "conflict", detail: "These notes are already done." }, 409);
    await patchCard(store, pid, { status: "done", confirmed_by: scope.name, confirmed_at: now }, T);
    return json({ ok: true });
  }

  if (action === "mark-fixed" || action === "undo-fixed") {
    if (!scope.mayFix && !scope.mayMine) return json({ error: "forbidden", detail: "The Fix Queue is not switched on for you." }, 403);
    const store = String(body.store || "").toUpperCase(), pid = String(body.productId || "");
    if (!scope.stores.includes(store)) return json({ error: "forbidden", detail: `not your store: ${store}` }, 403);
    if (!pid) return json({ error: "productId required" }, 400);
    const card = await cardOf(store, pid, T);
    // A team member without the store's list may fix only what was sent to them.
    // A LISTER MAY FIX THEIR OWN PHOTO FLAG (Ethan, 2026-11-27: "when photos get
    // selected as fixed it should remove from the list and put in the getting
    // rechecked" thing) — the picture check's row names them as its lister.
    const minePhoto = !scope.mayFix && scope.mayMine && await ownPhotoRow(scope, store, pid);
    if ((!scope.mayFix || fullHidden(scope, card)) && !(card && sameName(card.assigned_to, scope.name)) && !minePhoto) {
      return json({ error: "forbidden", detail: "This listing was not sent to you." }, 403);
    }
    if (action === "undo-fixed") {
      // Only before tonight's re-grade has taken it — after that the answer is coming.
      if (!card || card.status !== "fixed") return json({ error: "conflict", detail: "This card is already being rechecked." }, 409);
      await patchCard(store, pid, { status: "open", fixed_by: null, fixed_at: null }, T);
      return json({ ok: true });
    }
    if (card?.returned_kind === "notes" && card.status === "open") {
      return json({ error: "conflict", detail: "These are notes only — tap Got It." }, 409);
    }
    // A test card is only ever a full review's: no paid recheck, straight to Confirm.
    if (T) {
      if (!card || card.status !== "open" || !card.ticks) return json({ error: "conflict", detail: "Nothing on this test card is waiting on a fix." }, 409);
      await patchCard(store, pid, { status: "confirm", regrade: { manualOnly: true }, regraded_at: now, fixed_by: scope.name, fixed_at: now }, true);
      return json({ ok: true, status: "confirm" });
    }
    // Mark Fixed is for what only a person can fix — the photos, and Ethan's own
    // lines. The title and category lines each have Approve and Dismiss, and a
    // card marked fixed over an open one would only come back tomorrow.
    const [pq, lt, cat] = await Promise.all([photoLines(store), titleLines(store), categoryLines(store)]);
    if (lt.has(pid) || cat.has(pid)) {
      return json({ error: "conflict", detail: "Approve or dismiss the title and category lines first — Mark Fixed is for the photos." }, 409);
    }
    if (!pq.has(pid) && !(card?.status === "open" && card?.ticks)) {
      return json({ error: "conflict", detail: "Nothing on this listing is waiting on a fix any more." }, 409);
    }
    const r = pq.get(pid);
    // ⚠️ CHECK BY EYE (Ethan, 2026-11-18): when everything open on the card is
    // something the photo recheck cannot see — only Ethan's "Only You Check"
    // ticks, or a title/category tick — paying the overnight Batch to look would
    // buy a pass that means nothing. It goes straight to his Confirm Fixes,
    // marked manualOnly, and he checks it himself.
    const eyeOnly = !pq.has(pid) && !photoCheckable(card?.ticks);
    await upsertCard({ store_code: store, product_id: pid, sku: r?.sku || card?.sku || null, title: r?.title || card?.title || null,
      fixed_by: scope.name, fixed_at: now, ...(card ? {} : { round: 0 }),
      ...(eyeOnly ? { status: "confirm", regrade: { manualOnly: true }, regraded_at: now } : { status: "fixed" }) });
    return json({ ok: true, status: eyeOnly ? "confirm" : "fixed" });
  }

  // ⚠️ IT SOLD (Ethan, 2026-11-27: "give an option for users to mark sold if the
  // pictures got flagged but the item has sold. This should still count against
  // the lister, but should be able to be removed from the list"). A flagged
  // listing that sells is no longer graded (the 5-minute check takes in-stock
  // listings only), so its open row sat on the list for good with nothing anyone
  // could fix. Mark Sold:
  //  - takes the photo row off every list (status 'sold', 0213) and closes any
  //    card on it (a send-back, or one waiting in Being Rechecked);
  //  - KEEPS THE FLAG: the listing_flags row is written here if the grade never
  //    wrote one, and the morning ledger counts a 'sold' row like an open one;
  //  - is refused while Shopify still shows stock, so it cannot be used to skip
  //    a fix on something still for sale.
  // BACK IN STOCK (a return): picture-quality's 5-minute check grades a sold row
  // again when the listing is in stock, whatever its age or stamp — and never
  // flags it a second time (sold_at stays on the row; recordFlags skips it).
  if (action === "mark-sold") {
    if (!scope.mayFix && !scope.mayMine) return json({ error: "forbidden", detail: "The Fix Queue is not switched on for you." }, 403);
    const store = String(body.store || "").toUpperCase(), pid = String(body.productId || "");
    if (!scope.stores.includes(store) || !pid) return json({ error: "forbidden" }, 403);
    const [card, pqRow] = await Promise.all([cardOf(store, pid),
      rows(`picture_quality_reviews?store_code=eq.${store}&product_id=eq.${enc(pid)}&select=status,verdict,lister_name,sku,title&limit=1`).then((r: any) => r?.[0] || null)]);
    const photoOpen = pqRow?.status === "open" && ["retake", "fix", "reorder"].includes(pqRow.verdict);
    const cardOpen = card && ["open", "fixed", "regrading"].includes(card.status) && card.returned_kind !== "notes";
    if (!photoOpen && !cardOpen) return json({ error: "conflict", detail: "Nothing on this listing is waiting on a fix any more." }, 409);
    const mayThis = (scope.mayFix && !fullHidden(scope, card))
      || (card && sameName(card.assigned_to, scope.name)) || (photoOpen && sameName(pqRow.lister_name, scope.name));
    if (!mayThis) return json({ error: "forbidden", detail: "This listing was not sent to you." }, 403);
    let stock: number | null = null;
    try {
      const { shop, token } = await shopFor(store);
      const p = (await gql(shop, token, `query($id: ID!) { product(id: $id) { totalInventory status } }`, { id: pid }))?.product;
      stock = p ? Number(p.totalInventory) : 0;   // gone from Shopify = sold
    } catch (e) {
      return json({ error: "shopify", detail: `Could not check the stock in Shopify: ${String((e as Error).message || e)}` }, 502);
    }
    if (stock !== null && stock > 0) {
      return json({ error: "conflict", code: "in-stock",
        detail: `Shopify still shows ${stock} in stock. Mark it sold once the sale has gone through — or fix the photos if it is still for sale.` }, 409);
    }
    if (photoOpen) {
      await sb(`picture_quality_reviews?store_code=eq.${store}&product_id=eq.${enc(pid)}&status=eq.open`, {
        method: "PATCH", headers: { Prefer: "return=minimal" },
        body: JSON.stringify({ status: "sold", decided_by: scope.name, decided_at: now, decided_note: "Sold before it was fixed",
                               sold_at: now, sold_by: scope.name }) });
      // Still a flag: the grade normally wrote it; this covers one that did not.
      const lw = await listingWeek(store, pid);
      await addFlag({ week: lw.week, store_code: store, product_id: pid, source: "photos", lister_tag: lw.lister || null });
    }
    if (cardOpen) await patchCard(store, pid, { status: "done", confirmed_by: `${scope.name} (Sold)`, confirmed_at: now });
    return json({ ok: true, status: "sold" });
  }

  // NOT WRONG, FROM MY LISTING CORRECTIONS (Ethan, 2026-11-27: "all roles can
  // dismiss photo stuff as well to leave a note like titles and categories, so I
  // can take those notes and feed it to you so we can continue to improve the
  // rules"). The Fix Queue's Not Wrong calls picture-quality, which a lister
  // cannot reach — so the lister's own answer lands here, and writes exactly
  // what picture-quality's dismiss writes ("dismissed: why" / "reorder denied:
  // why"). That is the row Listing Health Notes reads, so the note reaches the
  // same pile as a manager's. Their own photo flag only, like Mark Fixed; the
  // note is required, as it is everywhere a rule can be called wrong.
  // ⚠️ Like a manager's dismissal, it takes the line off the flag count (a
  // dismissed photo row is not a flag in the morning ledger). The note is the
  // check on that — every one reaches Ethan.
  if (action === "mine-dismiss") {
    if (!scope.mayFix && !scope.mayMine) return json({ error: "forbidden", detail: "The Fix Queue is not switched on for you." }, 403);
    const store = String(body.store || "").toUpperCase(), pid = String(body.productId || "");
    if (!scope.stores.includes(store) || !pid) return json({ error: "forbidden" }, 403);
    const note = String(body.reason || "").trim().slice(0, 300);
    if (!note) return json({ error: "reason required", detail: "Say why the photos are fine — that note is how a wrong rule gets fixed." }, 400);
    const bad = reasonProblem(note);
    if (bad) return json({ error: "reason too short", detail: bad }, 400);
    const r = (await rows(`picture_quality_reviews?store_code=eq.${store}&product_id=eq.${enc(pid)}&status=eq.open`
      + `&verdict=in.(retake,fix,reorder)&select=verdict,lister_name&limit=1`))?.[0];
    if (!r) return json({ error: "conflict", detail: "Nothing on this listing's photos is waiting on a fix any more." }, 409);
    if (!scope.mayFix && !sameName(r.lister_name, scope.name)) return json({ error: "forbidden", detail: "This listing was not sent to you." }, 403);
    await sb(`picture_quality_reviews?store_code=eq.${store}&product_id=eq.${enc(pid)}&status=eq.open`, {
      method: "PATCH", headers: { Prefer: "return=minimal" },
      body: JSON.stringify({ status: "dismissed", decided_by: scope.name, decided_at: now,
        decided_note: `${r.verdict === "reorder" ? "reorder denied" : "dismissed"}: ${note}` }) });
    return json({ ok: true, dismissed: pid });
  }

  // CLEAR MISSED (0215, Ethan 2026-11-30: "a clear button to clear old listings
  // if I miss a couple of days"). Every older day's pick not reviewed yet — the
  // ones the list marks Missed — gets a 'cleared' row. Not a review: no card,
  // no flag, no photo-check verdict. The newest day's ten are never cleared.
  if (action === "full-clear") {
    if (!scope.mayFull) return json({ error: "forbidden", detail: "Full Listing Review is not switched on for you." }, 403);
    const asked = (Array.isArray(body.stores) ? body.stores : [body.store]).map((x: any) => String(x || "").toUpperCase());
    const stores = asked.filter((s: string) => scope.stores.includes(s));
    if (!stores.length) return json({ error: "forbidden" }, 403);
    const since = ctDay(new Date(Date.now() - 14 * 86400000));
    let cleared = 0;
    for (const st of stores) {
      const picks = await rows(`listing_full_picks?store_code=eq.${st}&day=gte.${since}&select=day,product_id,sku,title,price,lister_tag&order=day.desc&limit=500`);
      const newest = picks[0]?.day;
      const older = picks.filter((p: any) => p.day !== newest);
      if (!older.length) continue;
      const done = new Set((await rows(`listing_full_reviews?store_code=eq.${st}&test=is.${T}&product_id=in.${inList(older.map((p: any) => p.product_id))}&select=product_id`))
        .map((r: any) => String(r.product_id)));
      const left = older.filter((p: any) => !done.has(String(p.product_id)));
      if (!left.length) continue;
      await sb("listing_full_reviews", { method: "POST", headers: { Prefer: "return=minimal" },
        body: JSON.stringify(left.map((p: any) => ({ store_code: st, product_id: p.product_id, sku: p.sku || null, title: p.title || null,
          price: p.price ?? null, lister_tag: p.lister_tag || null, result: "cleared", parts: [], photos: [], note: null,
          reviewed_by: scope.name, reviewed_at: now, test: T }))) });
      cleared += left.length;
    }
    return json({ ok: true, cleared });
  }

  if (action === "full-review") {
    if (!scope.mayFull) return json({ error: "forbidden", detail: "Full Listing Review is not switched on for you." }, 403);
    const store = String(body.store || "").toUpperCase(), pid = String(body.productId || "");
    if (!scope.stores.includes(store) || !pid) return json({ error: "forbidden" }, 403);
    // Notes Only (0203): sent to the manager to read, never a flag.
    const result = body.result === "back" ? (body.notesOnly ? "notes" : "back") : "good";
    const parts = (Array.isArray(body.parts) ? body.parts : []).slice(0, 20)
      .map((x: any) => ({ part: String(x?.part || ""), note: String(x?.note || "").trim().slice(0, 600) }))
      .filter((x: any) => FULL_PARTS.has(x.part) && x.note);
    const photos = (Array.isArray(body.photos) ? body.photos : []).slice(0, 40).map((ph: any) => ({
      n: Math.max(1, Math.min(99, Number(ph?.n) || 0)),
      tags: (Array.isArray(ph?.tags) ? ph.tags : []).map(String).filter((x: string) => EYE_OK.has(x)),
      note: String(ph?.note || "").trim().slice(0, 500),
      thumb: /^https:\/\/[^\s"']{1,600}$/.test(String(ph?.thumb || "")) ? String(ph.thumb) : null,
    })).filter((ph: any) => ph.n && (ph.tags.length || ph.note));
    const note = String(body.note || "").trim().slice(0, 1000);
    // The two things the photo check looks for (from the Spot Check, 2026-11-30):
    // guide shots missing, by label, and the order.
    const missing = (Array.isArray(body.missing) ? body.missing : []).map((x: any) => String(x).slice(0, 120)).filter(Boolean).slice(0, 30);
    const order = !!body.order;
    // Already flagged by the Title Check: never twice (see fullListing's `already`).
    if (parts.some((x: any) => x.part === "Title")) {
      const open = await rows(`listing_title_reviews?store_code=eq.${store}&product_id=eq.${enc(pid)}&status=eq.open&severity=gte.2&select=product_id&limit=1`);
      if (open.length) return json({ error: "already flagged", detail: "The Title Check already flagged this title — it is on the store's list." }, 409);
    }
    if (result === "back" && !parts.length && !photos.length && !missing.length && !order) {
      return json({ error: "nothing flagged", detail: "Flag a part or a photo, a missing guide shot, or Wrong Order, to send it back." }, 400);
    }
    if (result === "notes" && !note && !parts.length && !photos.some((ph: any) => ph.note)) {
      return json({ error: "note required", detail: "Write the note the manager should read." }, 400);
    }
    const card = await cardOf(store, pid, T);
    // A notes-only send never replaces a card the store still has to fix.
    if (result === "notes" && card && card.status !== "done" && card.returned_kind !== "notes") {
      return json({ error: "conflict", detail: "This listing already has an open fix on the store's list — send it back as a flag instead." }, 409);
    }
    const info = (await rows(`ebay_catalog?store_code=eq.${store}&product_id=eq.${enc(pid)}&select=sku,title,price&limit=1`))?.[0] || {};
    const lw = await listingWeek(store, pid);
    await sb("listing_full_reviews", { method: "POST", headers: { Prefer: "return=minimal" },
      body: JSON.stringify({ store_code: store, product_id: pid, sku: info.sku || null, title: info.title || null, price: info.price ?? null,
        lister_tag: lw.lister, result, parts, photos, note: note || null, reviewed_by: scope.name, reviewed_at: now, test: T }) });
    const ticks = { missing: result === "notes" ? [] : missing, order: result !== "notes" && order, parts, photos,
      eye: [...new Set<string>(photos.flatMap((ph: any) => ph.tags))] };
    // ⚠️ THE SPOT CHECK'S JOB, DONE HERE (Ethan, 2026-11-30: combine them). On a
    // listing the photo check PASSED, this review is also the verdict on the
    // check: a row in listing_spot_checks exactly as the Spot Check wrote one —
    // "agree", or "graded" with the missing shots / order — so checker accuracy
    // and Spot Check Notes for Claude keep working unchanged. Only a missing shot
    // or the order is a miss (missedBy): the check never looked at a title, a
    // price, or an angle. One row per listing, ever (unique store + product).
    const pqNow = (await pqStates(store, [pid])).get(pid);
    const missed = result === "back" ? missedBy(ticks) : [];
    if (!T && pqNow?.pq === "pass") {
      await sb("listing_spot_checks?on_conflict=store_code,product_id", {
        method: "POST", headers: { Prefer: "resolution=merge-duplicates,return=minimal" },
        body: JSON.stringify({ day: ctDay(), store_code: store, product_id: pid, sku: info.sku || null, title: info.title || null,
          price: info.price ?? null, lister_tag: lw.lister, rank: 0, checker_passed: ["photos"],
          result: missed.length ? "graded" : "agree", ticks: missed.length ? ticks : null,
          note: missed.length ? (note || null) : null, decided_by: scope.name, decided_at: now }) });
    }
    // ⚠️ LOOKS GOOD COUNTS FOR NOTHING AGAINST ANYONE (Ethan, 2026-11-21: "if it
    // looks good … that lister should not get flagged"). Only a send-back goes
    // on the store's list and into the flag ledger.
    if (result === "good") return json({ ok: true, result });
    // Notes Only is for management, never the lister (Ethan, 2026-11-23).
    const assigned = result === "notes" ? null : await assigneeFor(store, pid, T);
    await upsertCard({ store_code: store, product_id: pid, sku: info.sku || null, title: info.title || null, price: info.price ?? null,
      lister_tag: lw.lister, status: "open", round: (card?.round || 0) + (card ? 1 : 0), ticks,
      assigned_to: assigned, assignee_seen_at: null,
      returned_kind: result === "notes" ? "notes" : "full", returned_note: note || null, returned_by: scope.name, returned_at: now,
      fixed_by: null, fixed_at: null, regrade: null, regrade_batch: null, confirmed_by: null, confirmed_at: null }, T);
    // Notes only and test sends: no flag against anyone.
    if (result === "notes" || T) return json({ ok: true, result, test: T });
    await addFlag({ week: lw.week, store_code: store, product_id: pid, lister_tag: lw.lister,
      source: "ethan", checker_miss: missed.length > 0 && pqNow?.pq === "pass", missed_by: pqNow?.pq === "pass" ? missed : [],
      dismissed: false, at: now }, true);
    return json({ ok: true, result });
  }

  if (!scope.maySpot) return json({ error: "forbidden", detail: "The Spot Check is not switched on for you." }, 403);

  if (action === "spot-agree" || action === "spot-grade") {
    const id = Number(body.id || 0);
    const s = (await rows(`listing_spot_checks?id=eq.${id}&select=*&limit=1`))?.[0];
    if (!s) return json({ error: "not found" }, 404);
    if (!scope.stores.includes(s.store_code)) return json({ error: "forbidden" }, 403);
    if (action === "spot-agree") {
      await sb(`listing_spot_checks?id=eq.${id}`, { method: "PATCH", headers: { Prefer: "return=minimal" },
        body: JSON.stringify({ result: "agree", decided_by: scope.name, decided_at: now, ticks: null, note: null }) });
      return json({ ok: true });
    }
    const ticks = {
      missing: (Array.isArray(body.ticks?.missing) ? body.ticks.missing : []).map(String).slice(0, 30),
      order: !!body.ticks?.order,
      eye: [] as string[],
      // One entry per photo Ethan tapped: its number, the problems, a note for
      // that photo, and its thumbnail AS IT LOOKED — the number can move once
      // the store reorders, the picture cannot.
      photos: (Array.isArray(body.ticks?.photos) ? body.ticks.photos : []).slice(0, 40).map((ph: any) => ({
        n: Math.max(1, Math.min(99, Number(ph?.n) || 0)),
        tags: (Array.isArray(ph?.tags) ? ph.tags : []).map(String).filter((x: string) => EYE_OK.has(x)),
        note: String(ph?.note || "").trim().slice(0, 500),
        thumb: /^https:\/\/[^\s"']{1,600}$/.test(String(ph?.thumb || "")) ? String(ph.thumb) : null,
      })).filter((ph: any) => ph.n && (ph.tags.length || ph.note)),
    };
    // The eye-only rule (no paid recheck) reads `eye`: the union of every
    // photo's tags, plus any listing-wide ones an older client sent.
    const older = (Array.isArray(body.ticks?.eye) ? body.ticks.eye : []).map(String).filter((x: string) => EYE_OK.has(x));
    ticks.eye = [...new Set<string>([...older, ...ticks.photos.flatMap((ph: any) => ph.tags)])];
    const note = String(body.note || "").trim().slice(0, 1000);
    // A note is needed somewhere: overall, or on a photo.
    if (!note && !ticks.photos.some((ph: any) => ph.note)) {
      return json({ error: "note required", detail: "Add a note — on a photo or for the whole listing. The store reads it." }, 400);
    }
    const missed = missedBy(ticks);
    if (!missed.length && !ticks.eye.length && !ticks.photos.length) return json({ error: "ticks required", detail: "Mark at least one thing that is wrong." }, 400);
    await sb(`listing_spot_checks?id=eq.${id}`, { method: "PATCH", headers: { Prefer: "return=minimal" },
      body: JSON.stringify({ result: "graded", decided_by: scope.name, decided_at: now, ticks, note }) });
    // (a) back to the store's Fix Queue, Ethan's note on top.
    const card = await cardOf(s.store_code, s.product_id);
    await upsertCard({ store_code: s.store_code, product_id: s.product_id, sku: s.sku, title: s.title, price: s.price,
      lister_tag: s.lister_tag, status: "open", round: (card?.round || 0) + (card ? 1 : 0), ticks,
      returned_kind: "spot", returned_note: note, returned_by: scope.name, returned_at: now,
      // Pictures stay the manager's for now (Ethan, 2026-11-23) — never assigned.
      assigned_to: null, assignee_seen_at: null,
      fixed_by: null, fixed_at: null, regrade: null, regrade_batch: null });
    // (b) + (c) against the lister, and a miss for the checkers that passed it.
    const lw = await listingWeek(s.store_code, s.product_id);
    await addFlag({ week: lw.week, store_code: s.store_code, product_id: s.product_id, lister_tag: s.lister_tag || lw.lister,
      source: "ethan", checker_miss: missed.length > 0, missed_by: missed, dismissed: false, at: now }, true);
    // (d) the note stays on THIS row and waits in Spot Check Notes (0190).
    // ⚠️ NOT in Listing Health Notes any more. It used to be written onto the
    // photo row as a "should flag" dismissal; Ethan, 2026-11-18: "keep the
    // passes that I regrade to its own thing" — a missed rule and a too-strict
    // rule are opposite asks, and his are the missed ones.
    return json({ ok: true });
  }

  // SHOULD HAVE FLAGGED, on a mixed pick (0221). One note, whatever the check:
  // (a) the listing goes back to its store with the note on top, (b) it counts
  // against the lister, (c) it is a miss for the check that passed it, and (d)
  // the note waits in Spot Check Notes for Claude. Photos included — the note
  // says what is wrong, and the store's fix comes back to Confirm Fixes by eye.
  if (action === "spot-miss") {
    const id = Number(body.id || 0);
    const s = (await rows(`listing_spot_checks?id=eq.${id}&select=*&limit=1`))?.[0];
    if (!s) return json({ error: "not found" }, 404);
    if (!scope.stores.includes(s.store_code)) return json({ error: "forbidden" }, 403);
    const note = String(body.note || "").trim().slice(0, 1000);
    if (!note) return json({ error: "note required", detail: "Say what the check missed — the store reads it, and so does Claude." }, 400);
    const kind = String(s.kind || "photos");
    const ticks = { kind, note };
    await sb(`listing_spot_checks?id=eq.${id}`, { method: "PATCH", headers: { Prefer: "return=minimal" },
      body: JSON.stringify({ result: "graded", decided_by: scope.name, decided_at: now, ticks, note }) });
    const card = await cardOf(s.store_code, s.product_id);
    await upsertCard({ store_code: s.store_code, product_id: s.product_id, sku: s.sku, title: s.title, price: s.price,
      lister_tag: s.lister_tag, status: "open", round: (card?.round || 0) + (card ? 1 : 0), ticks,
      returned_kind: "spot", returned_note: note, returned_by: scope.name, returned_at: now,
      assigned_to: null, assignee_seen_at: null,
      fixed_by: null, fixed_at: null, regrade: null, regrade_batch: null });
    const lw = await listingWeek(s.store_code, s.product_id);
    await addFlag({ week: lw.week, store_code: s.store_code, product_id: s.product_id, lister_tag: s.lister_tag || lw.lister,
      source: "ethan", checker_miss: true, missed_by: [kind], dismissed: false, at: now }, true);
    return json({ ok: true });
  }

  // ⚠️ NEEDS NEW PHOTOS — TO THE STORE, NEVER A FLAG (Ethan, 2026-12-01: "for a
  // situation like the new photos, can we link a rule where like that it gets
  // sent to the photo tool and flags it there (not a new flag towards the
  // lister)"). MPL's Origin Audio LS44 (MO03-2038A-QTY2-R2R4): the title and
  // fields say LS44 and are right, but the photos show the speakers in LS64
  // boxes, so the title check flagged a correct title. No title rule can fix
  // that; the photos have to change. From a title note in Listing Health Notes,
  // the DM sends it here: a card on the store's Fix Queue headed Retake The
  // Photos, with his note on top. I Fixed It takes it straight to his Confirm
  // Fixes (nothing for the photo recheck to see — mark-fixed's eyeOnly). It is
  // NOT a flag: no listing_flags row is written, here or later, because the
  // lister listed it correctly — it is the photos that mislead.
  // A listing already holding an unfinished card is refused rather than
  // overwritten: that card's own lines would be lost.
  if (action === "retake") {
    const store = String(body.store || "").toUpperCase(), pid = String(body.productId || "");
    if (!scope.stores.includes(store) || !pid) return json({ error: "forbidden" }, 403);
    const note = String(body.note || "").trim().slice(0, 1000);
    if (!note) return json({ error: "note required", detail: "Say what is wrong with the photos — the store reads it on the card." }, 400);
    const card = await cardOf(store, pid, T);
    if (card && card.status !== "done") {
      return json({ error: "conflict", detail: "This listing already has a card open on the store's list. Add the photo note to that one instead." }, 409);
    }
    const m = (await minis(store, [pid], false).catch(() => new Map<string, Mini>())).get(pid);
    if (!m) return json({ error: "gone", detail: "This listing is no longer in Shopify." }, 409);
    const lw = await listingWeek(store, pid);
    await upsertCard({ store_code: store, product_id: pid, sku: m.sku || null, title: m.title || null, price: m.price ?? null,
      lister_tag: lw.lister, status: "open", round: card ? (card.round || 0) + 1 : 0,
      ticks: { retake: true, missing: [], order: false, eye: [], photos: [] },
      returned_kind: "retake", returned_note: note, returned_by: scope.name, returned_at: now,
      assigned_to: null, assignee_seen_at: null, fixed_by: null, fixed_at: null,
      regrade: null, regrade_batch: null, regraded_at: null, confirmed_by: null, confirmed_at: null }, T);
    return json({ ok: true, card: "open" });
  }

  // ⚠️ SEND BACK, FROM A PHOTO NOTE — THE STORE'S NOT WRONG IS OVERRULED (Ethan,
  // 2026-12-01, bucket C of the 32 photo notes: the flag was right and the
  // listing still needs work — OVL Razer Core X with no bottom photo, MPL Garmin
  // with the box's bottom for the watch's). A card on the store's list headed
  // "Photo Note Not Accepted" with the DM's note on top; I Fixed It takes it to
  // his Confirm Fixes by eye (the photo row stays dismissed, so mark-fixed's
  // eyeOnly). Unlike Needs New Photos it COUNTS: the photo row's note becomes
  // "overruled: …", which the morning ledger does not read as a dismissal, and
  // the note leaves Listing Health Notes (it has had its answer).
  if (action === "photo-back") {
    const store = String(body.store || "").toUpperCase(), pid = String(body.productId || "");
    if (!scope.stores.includes(store) || !pid) return json({ error: "forbidden" }, 403);
    const note = String(body.note || "").trim().slice(0, 1000);
    if (!note) return json({ error: "note required", detail: "Say what still needs fixing — the store reads it on the card." }, 400);
    const card = await cardOf(store, pid, T);
    if (card && card.status !== "done") {
      return json({ error: "conflict", detail: "This listing already has a card open on the store's list. Add the photo note to that one instead." }, 409);
    }
    const pqRow = (await rows(`picture_quality_reviews?store_code=eq.${store}&product_id=eq.${enc(pid)}&status=eq.dismissed&select=decided_note,lister_name&limit=1`))?.[0];
    if (!pqRow) return json({ error: "conflict", detail: "This photo note is no longer a dismissal — the listing may have been graded again." }, 409);
    const m = (await minis(store, [pid], false).catch(() => new Map<string, Mini>())).get(pid);
    if (!m) return json({ error: "gone", detail: "This listing is no longer in Shopify." }, 409);
    const lw = await listingWeek(store, pid);
    await upsertCard({ store_code: store, product_id: pid, sku: m.sku || null, title: m.title || null, price: m.price ?? null,
      lister_tag: lw.lister, status: "open", round: card ? (card.round || 0) + 1 : 0,
      ticks: { photoBack: true, missing: [], order: false, eye: [], photos: [] },
      returned_kind: "photo-back", returned_note: note, returned_by: scope.name, returned_at: now,
      assigned_to: null, assignee_seen_at: null, fixed_by: null, fixed_at: null,
      regrade: null, regrade_batch: null, regraded_at: null, confirmed_by: null, confirmed_at: null }, T);
    if (!T) {
      const was = String(pqRow.decided_note || "").replace(/^(dismissed|reorder denied):\s*/i, "");
      await sb(`picture_quality_reviews?store_code=eq.${store}&product_id=eq.${enc(pid)}&status=eq.dismissed`, {
        method: "PATCH", headers: { Prefer: "return=minimal" },
        body: JSON.stringify({ decided_note: `overruled: ${was}`.slice(0, 600), feedback_triaged_at: now, feedback_triaged_by: scope.name }) });
      // The flag stands now, not at 6am.
      await sb(`listing_flags?store_code=eq.${store}&product_id=eq.${enc(pid)}&source=eq.photos`, {
        method: "PATCH", headers: { Prefer: "return=minimal" }, body: JSON.stringify({ dismissed: false }) }).catch(() => {});
    }
    return json({ ok: true, card: "open" });
  }

  // Clear: Claude has been through these. A person's assertion, never a copy's.
  if (action === "spot-notes-clear") {
    const ids = (Array.isArray(body.ids) ? body.ids : []).map(Number).filter(n => n > 0).slice(0, 500);
    if (!ids.length) return json({ error: "ids required" }, 400);
    await sb(`listing_spot_checks?id=in.(${ids.join(",")})&result=eq.graded&triaged_at=is.null&store_code=in.(${scope.stores.join(",")})`, {
      method: "PATCH", headers: { Prefer: "return=minimal" },
      body: JSON.stringify({ triaged_at: now, triaged_by: scope.name }) });
    return json({ ok: true, cleared: ids.length });
  }

  if (action === "confirm" || action === "send-back") {
    const store = String(body.store || "").toUpperCase(), pid = String(body.productId || "");
    if (!scope.stores.includes(store)) return json({ error: "forbidden" }, 403);
    const card = await cardOf(store, pid, T);
    if (!card || card.status !== "confirm") return json({ error: "conflict", detail: "This card is not waiting on you any more." }, 409);
    if (action === "confirm") {
      await patchCard(store, pid, { status: "done", confirmed_by: scope.name, confirmed_at: now }, T);
      return json({ ok: true });
    }
    const note = String(body.note || "").trim().slice(0, 1000);
    if (!note) return json({ error: "note required", detail: "Say what is still wrong — the store reads it on the card." }, 400);
    // Back to the store, headed Fix Not Accepted. NOT a second flag against the
    // lister: it is still the same flag.
    await patchCard(store, pid, { status: "open", round: (card.round || 0) + 1, returned_kind: "confirm", assignee_seen_at: null,
      returned_note: note, returned_by: scope.name, returned_at: now, fixed_by: null, fixed_at: null,
      // A hand-fixed TITLE card (listing-titles, 2026-12-01) has no ticks of its
      // own; marking the title wrong is what puts it back on the store's list.
      ticks: card.ticks || { missing: [], order: false, title: card.regrade?.kind === "title", category: false, fields: [] } }, T);
    return json({ ok: true });
  }
  return json({ error: `unknown action: ${action}` }, 400);
}

// --- the schedule ----------------------------------------------------------------------------------

// 6am CT: who listed yesterday's listings, the flag ledger, and the day's ten. Free.
// ⚠️ NEW LISTINGS COME FROM SHOPIFY, NOT ebay_catalog (Ethan, 2026-12-02: flag
// rates of 333% and 147%). ebay_catalog only holds what went to eBay, so a
// Shopify-only listing — RAM, SSDs, server memory, half of OVL's week — was never
// "Listed", while the photo check (which reads Shopify) flagged it all the same:
// a flag with no listing under it. Shopify is read first; the catalog still adds
// anything Shopify's search missed. Active or archived (a sold listing archived
// overnight still counts); never drafts — nothing grades a draft.
async function shopifyNew(st: string, since: string): Promise<any[]> {
  const { shop, token } = await shopFor(st);
  const q = `query($q: String!, $after: String) { products(first: 250, after: $after, query: $q, sortKey: CREATED_AT, reverse: true) {
      nodes { id title tags createdAt variants(first: 1) { nodes { sku price } } } pageInfo { hasNextPage endCursor } } }`;
  const out: any[] = [];
  let after: string | null = null;
  for (let page = 0; page < 20; page++) {
    const d: any = await gql(shop, token, q, { q: `created_at:>='${since}' (status:active OR status:archived)`, after });
    out.push(...(d?.products?.nodes || []));
    if (!d?.products?.pageInfo?.hasNextPage) break;
    after = d.products.pageInfo.endCursor;
  }
  return out;
}

async function syncListers(st: string, ix: ListerIx, days: number): Promise<number> {
  const since = new Date(Date.now() - days * 86400000).toISOString();
  const now = new Date().toISOString();
  const byId = new Map<string, any>();
  for (const p of await shopifyNew(st, since)) {
    const hit = listerFrom(p.tags || [], ix, st);
    byId.set(p.id, { store_code: st, product_id: p.id, sku: p.variants?.nodes?.[0]?.sku || null, title: p.title || null,
      price: p.variants?.nodes?.[0]?.price != null ? Number(p.variants.nodes[0].price) : null,
      lister_tag: hit?.tag || rawListerTag(p.tags || []) || null, lister_name: hit?.name || null, created_at: p.createdAt, seen_at: now });
  }
  // One row per PRODUCT: a product with two variants has two catalog rows (MPL,
  // 2026-11-18), and an upsert carrying both is refused outright.
  const cat = (await allRows(`ebay_catalog?store_code=eq.${st}&product_created_at=gte.${since}&select=product_id,sku,title,price,product_created_at&order=product_id`))
    .filter((f: any) => !byId.has(f.product_id));
  const extra = [...new Map(cat.map((f: any) => [f.product_id, f])).values()];
  const m = await minis(st, extra.map((f: any) => f.product_id), false);
  for (const f of extra) {
    const p = m.get(f.product_id), hit = p ? listerFrom(p.tags, ix, st) : null;
    byId.set(f.product_id, { store_code: st, product_id: f.product_id, sku: f.sku, title: f.title, price: f.price,
      lister_tag: hit?.tag || (p ? rawListerTag(p.tags) : null), lister_name: hit?.name || null, created_at: f.product_created_at, seen_at: now });
  }
  const up = [...byId.values()];
  for (let i = 0; i < up.length; i += 500) await sb("listing_listers?on_conflict=store_code,product_id", {
    method: "POST", headers: { Prefer: "resolution=merge-duplicates,return=minimal" }, body: JSON.stringify(up.slice(i, i + 500)) });
  return up.length;
}

// listersOnly + days: the back-fill (?listers=1&days=N) — steps 1 and 2 only,
// so it never re-picks a day's reviews.
async function daily(onlyStore?: string, opt: { listersOnly?: boolean; days?: number } = {}) {
  const ix = await loadListerIx();
  const report: Record<string, unknown> = {};
  for (const st of onlyStore ? [onlyStore] : STORES) {
    const r: Record<string, unknown> = {};
    // 1. Listers for new listings.
    r.listers = await syncListers(st, ix, opt.days || LISTER_DAYS);

    // 2. The flag ledger, for listings listed in the last three weeks. A source
    // is a flag once anything from it was raised; `dismissed` follows the store's
    // answer (every line from it dismissed = shown greyed, not counted).
    const known = await allRows(`listing_listers?store_code=eq.${st}&created_at=gte.${new Date(Date.now() - 21 * 86400000).toISOString()}`
      + `&select=product_id,lister_tag,created_at&order=product_id`);
    const who = new Map<string, any>(known.map((k: any) => [k.product_id, k]));
    const flags: any[] = [];
    const add = (pid: string, source: string, dismissed: boolean) => {
      const k = who.get(pid); if (!k) return;
      flags.push({ week: ctMonday(k.created_at), store_code: st, product_id: pid, lister_tag: k.lister_tag, source, dismissed });
    };
    const ids = [...who.keys()];
    for (let i = 0; i < ids.length; i += 150) {
      const chunk = inList(ids.slice(i, i + 150));
      const pq = await rows(`picture_quality_reviews?store_code=eq.${st}&product_id=in.${chunk}&verdict=in.(retake,fix,reorder)&select=product_id,status,decided_note`);
      // An "overruled" Not Wrong (photo-back, 2026-12-01) is not a dismissal: the flag stands.
      for (const p of pq) add(p.product_id, "photos", p.status === "dismissed" && !/^(should flag|overruled)/i.test(String(p.decided_note || "")));
      // ⚠️ WHAT A TITLE FLAG IS (Ethan, 2026-11-23): coaching, not polish — "flag
      // just people who need coaching on misspellings, the cutting off titles".
      // So only The Title Is Wrong (3) and Hard To Find (2). Could Be Better (1)
      // is opportunity, not a mistake ("PayMore does draft titles"), and a CLEAN
      // row is a title that passed: counting every reviewed title (606 of 647
      // flags in the week of 11-16) was a bug.
      const lt = await rows(`listing_title_reviews?store_code=eq.${st}&product_id=in.${chunk}&status=neq.clean&severity=gte.2&select=product_id,status,findings`);
      for (const t of lt) add(t.product_id, isLabel(t) ? "label" : "title", t.status === "denied");
    }
    // ⚠️ CATEGORIES ARE NEVER A FLAG (Ethan, 2026-11-23): "that's not really our
    // fault, we're kind of limited to it" — the category lines stay on the card
    // to fix, they just never count against the lister.
    // One per (listing, source): if a source has both kinds, an undismissed line wins.
    const best = new Map<string, any>();
    for (const f of flags) {
      const k = `${f.product_id}|${f.source}`, was = best.get(k);
      if (!was || (was.dismissed && !f.dismissed)) best.set(k, f);
    }
    if (best.size) await sb("listing_flags?on_conflict=store_code,product_id,source", {
      method: "POST", headers: { Prefer: "resolution=merge-duplicates,return=minimal" },
      body: JSON.stringify([...best.values()]) });
    r.flags = best.size;
    if (opt.listersOnly) { report[st] = r; continue; }

    // 3. (The Spot Check's ten — RETIRED 2026-11-30. The Full Listing Review's
    // daily ten below covers the same high-priced listings, and its verdict on a
    // photo-check pass is written to listing_spot_checks instead.)
    // 4. The Full Listing Review's ten, from yesterday's listings.
    r.fullPicks = FULL_PAUSED() ? "paused" : await pickFull(st, ctDay(new Date(Date.now() - 86400000)));
    report[st] = r;
  }
  if (opt.listersOnly) return report;
  // The mixed Spot Check's ten (0221) — once, across every store.
  try { report.spot = await pickSpotMixed(ctDay()); } catch (e) { report.spot = { error: String((e as Error).message || e) }; }
  return report;
}

// The Full Listing Review's daily ten (0202): the ten highest-priced listings a
// store MADE on `day` (CT), in stock. Recomputed until one is reviewed, so a
// preview run mid-day is replaced by the whole day's ten next morning.
function ctStartOf(day: string): string {
  const noon = new Date(day + "T12:00:00Z");
  const h = Number(new Intl.DateTimeFormat("en-US", { timeZone: "America/Chicago", hour12: false, hour: "2-digit" }).format(noon)) % 24;
  return new Date(Date.parse(day + "T00:00:00Z") + (12 - h) * 3600000).toISOString();
}
const FULL_N = 10;
async function pickFull(st: string, day: string): Promise<number | string> {
  const was = await rows(`listing_full_picks?store_code=eq.${st}&day=eq.${day}&select=product_id`);
  if (was.length) {
    const reviewed = await rows(`listing_full_reviews?store_code=eq.${st}&test=is.false&product_id=in.${inList(was.map((w: any) => w.product_id))}&select=id&limit=1`);
    if (reviewed.length) return "kept (already being reviewed)";
    await sb(`listing_full_picks?store_code=eq.${st}&day=eq.${day}`, { method: "DELETE", headers: { Prefer: "return=minimal" } });
  }
  const next = new Date(Date.parse(day + "T12:00:00Z") + 86400000).toISOString().slice(0, 10);
  const cat = await rows(`ebay_catalog?store_code=eq.${st}&quantity=gt.0&product_created_at=gte.${ctStartOf(day)}&product_created_at=lt.${ctStartOf(next)}`
    + `&select=product_id,sku,title,price&order=price.desc&limit=200`);
  const top = ([...new Map(cat.map((c: any) => [c.product_id, c])).values()] as any[])
    .sort((a, b) => Number(b.price || 0) - Number(a.price || 0)).slice(0, FULL_N);
  if (!top.length) return 0;
  const who = new Map<string, any>((await rows(`listing_listers?store_code=eq.${st}&product_id=in.${inList(top.map(t => t.product_id))}&select=product_id,lister_tag,lister_name`))
    .map((l: any) => [l.product_id, l]));
  await sb("listing_full_picks?on_conflict=store_code,product_id", {
    method: "POST", headers: { Prefer: "resolution=ignore-duplicates,return=minimal" },
    body: JSON.stringify(top.map((t, i) => ({ day, store_code: st, product_id: t.product_id, sku: t.sku, title: t.title,
      price: t.price, lister_tag: who.get(t.product_id)?.lister_name || who.get(t.product_id)?.lister_tag || null, rank: i + 1 }))) });
  return top.length;
}

// 3:20am CT, after the nightly grade: every card the stores marked fixed goes to
// the photo check's overnight Batch (~5c a listing). PAID — off unless
// LR_REGRADE_ON=1, which Ethan turns on himself.
async function regrade() {
  if (Deno.env.get("LR_REGRADE_ON") !== "1") {
    return { paused: true, note: "Re-grade is off (LR_REGRADE_ON is not 1) — nothing submitted, nothing spent." };
  }
  const fixed = await rows(`listing_review_cards?status=eq.fixed&select=store_code,product_id&limit=1000`);
  const out: Record<string, unknown> = {};
  for (const st of STORES) {
    const ids = fixed.filter((c: any) => c.store_code === st).map((c: any) => c.product_id);
    if (!ids.length) continue;
    const res = await fetch(`${SUPABASE_URL}/functions/v1/picture-quality?sweep=${ids.length}&batch=1&force=1&regrade=1`
      + `&store=${st}&ids=${enc(ids.join(","))}&secret=${SECRET}`, { headers: { Authorization: `Bearer ${SERVICE_KEY}` } });
    // picture-quality streams spaces to keep the line open, then the JSON.
    const body = JSON.parse((await res.text()).trim() || "{}");
    if (body.error || !body.batch) { out[st] = { error: body.error || "no batch id", ids: ids.length }; continue; }
    await sb(`listing_review_cards?store_code=eq.${st}&status=eq.fixed&product_id=in.${inList(ids)}`, {
      method: "PATCH", headers: { Prefer: "return=minimal" },
      body: JSON.stringify({ status: "regrading", regrade_batch: body.batch, updated_at: new Date().toISOString() }) });
    out[st] = { submitted: body.submitted, batch: body.batch };
  }
  return out;
}

// Every 15 minutes (0207): read what the re-grade wrote. A card whose listing has
// been graded again since it was marked fixed goes to Ethan's Confirm Fixes if
// nothing on it is open any more, and back to the store if anything is.
// ⚠️ 'fixed' AS WELL AS 'regrading' (2026-11-24): with the overnight re-grade off
// and the 5-minute check on, a card marked fixed never became 'regrading' — the
// 5-minute check re-graded the re-shot listing, but nothing read that grade back,
// so the card sat in Tonight's Recheck for good. Any grade newer than fixed_at
// settles it, whichever job wrote it.
async function settle(fake?: { result: string; store: string; productId: string }) {
  const cards = fake
    ? [await cardOf(fake.store, fake.productId)].filter(Boolean)
    : await rows(`listing_review_cards?status=in.(fixed,regrading)&select=*&limit=1000`);
  const moved = { confirm: 0, back: 0, waiting: 0 };
  for (const c of cards) {
    const st = c.store_code, pid = c.product_id;
    const pq = (await rows(`picture_quality_reviews?store_code=eq.${st}&product_id=eq.${enc(pid)}&select=verdict,findings,reviewed_at,status&limit=1`))?.[0];
    let verdict = pq?.verdict, findings = pq?.findings || [];
    if (fake) { verdict = fake.result === "pass" ? "pass" : "fix";
                findings = fake.result === "pass" ? [] : [{ code: "missing_shot", text: "Missing: (test) the shot that was asked for." }]; }
    else if (!pq || !c.fixed_at || new Date(pq.reviewed_at) <= new Date(c.fixed_at)) { moved.waiting++; continue; }
    const [lt, cat] = await Promise.all([titleLines(st), categoryLines(st)]);
    const still = verdict !== "pass" || lt.has(pid) || cat.has(pid);
    const now = new Date().toISOString();
    const regradeSaid = { verdict, findings, titleOpen: lt.has(pid), categoryOpen: cat.has(pid) };
    if (!still) {
      await patchCard(st, pid, { status: "confirm", regrade: regradeSaid, regraded_at: now });
      moved.confirm++;
    } else {
      const why = verdict !== "pass"
        ? (findings || []).map((f: any) => f?.text).filter(Boolean).join(" ") || "The recheck still found a problem with the photos."
        : "The recheck passed the photos, but a title or category line is still open.";
      await patchCard(st, pid, { status: "open", round: (c.round || 0) + 1, regrade: regradeSaid, regraded_at: now,
        returned_kind: "regrade", returned_note: why, returned_by: "Overnight Recheck", returned_at: now,
        fixed_by: null, fixed_at: null });
      moved.back++;
    }
  }
  return moved;
}

// --- routing ---------------------------------------------------------------------------------------

Deno.serve(async (req: Request) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: corsHeaders });
  try {
    const url = new URL(req.url);
    const view = url.searchParams.get("view") || "";
    if (req.method === "POST" || view) {
      const scope = await scopeFor(req.headers.get("x-user-pin") || "");
      if (!scope) return json({ error: "unauthorized", detail: "no matching user, or the Fix Queue is not switched on for you" }, 401);
      if (req.method === "POST") return await handlePost(req, scope);
      const store = (url.searchParams.get("store") || "").toUpperCase();
      // MY FIXES (0204) — the lister's own send-backs, and the feed card's count.
      if (view === "mine") return json(await mineView(scope));
      if (view === "mine-count") {
        const { cards, photoOnly } = await mineSplit(scope);
        return json({ n: cards.length + photoOnly.length });
      }
      // THE POP-UP FEED (Ethan, 2026-11-24): "they finish a listing, it grades,
      // they come back and there's just a notification" — every picture grade
      // of this person's listings since `since` (at most 3 hours back), pass or
      // not. The browser shows each one once as a desktop notification.
      if (view === "pq-news") {
        if (scope.test) return json({ items: [] });
        const floor = Date.now() - 3 * 3600000;
        const since = Math.max(floor, Date.parse(url.searchParams.get("since") || "") || floor);
        const got = await rows(`picture_quality_reviews?store_code=eq.${scope.stores[0]}&lister_name=ilike.${enc(scope.name)}`
          + `&reviewed_at=gt.${encodeURIComponent(new Date(since).toISOString())}&stamp=like.${PQ_RECIPE}:*`
          // A listing that sold and came back (a return) is graded again but never
          // re-flagged (0213) — so no pop-up for it either: nobody did anything new.
          + `&sold_at=is.null`
          + `&select=product_id,sku,title,verdict,findings,reorder,photo_count,reviewed_at,lister_name&order=reviewed_at.asc&limit=20`);
        const mine = got.filter((r: any) => sameName(r.lister_name, scope.name));
        // WHICH LISTING, AT A GLANCE (Ethan, 2026-11-24: "give them an idea on
        // what listing they did"): its first photo as the pop-up's picture, plus
        // SKU and price. One Shopify read, and only when there is news.
        const shop = mine.length ? await minis(scope.stores[0], mine.map((r: any) => r.product_id)).catch(() => new Map<string, Mini>())
          : new Map<string, Mini>();
        return json({ items: mine.map((r: any) => ({
          productId: r.product_id, title: shop.get(r.product_id)?.title || r.title, sku: shop.get(r.product_id)?.sku || r.sku || "",
          price: shop.get(r.product_id)?.price ?? null, thumb: shop.get(r.product_id)?.photos?.[0]?.thumb || null,
          verdict: r.verdict, photoCount: r.photo_count, at: r.reviewed_at,
          missing: (r.findings || []).filter((f: any) => f.code === "missing_shot").map((f: any) => f.shot || f.text),
          reorder: !!r.reorder, findings: (r.findings || []).map((f: any) => String(f.text || "")).filter(Boolean).slice(0, 4) })) });
      }
      if (view === "counts") return json(await countsView(scope));
      if (view === "queue") {
        if (!scope.mayFix && !scope.maySpot) return json({ error: "forbidden" }, 403);
        const bf = url.searchParams.get("backfill") === "1";
        if (bf && !scope.corp) return json({ error: "forbidden", detail: "The backfill list is the DM's." }, 403);
        return json(await queueView(scope, store, bf));
      }
      // VIEW LISTING — every role with the queue or the spot check, its own stores.
      if (view === "listing") {
        const pid = url.searchParams.get("productId") || "";
        if (!scope.stores.includes(store) || !pid) return json({ error: "forbidden" }, 403);
        const l = await fullListing(store, pid);
        return l ? json(l) : json({ error: "not found", detail: "That listing is no longer on Shopify." }, 404);
      }
      if (view === "full-list") {
        if (!scope.mayFull) return json({ error: "forbidden", detail: "Full Listing Review is not switched on for you." }, 403);
        const st = scope.stores.includes(store) ? store : scope.stores[0];
        return json(await fullList(st, url.searchParams.get("q") || "", scope.test));
      }
      // FLAG RATES FOR EVERY ROLE (Ethan, 2026-11-24): the DM sees every store;
      // a manager or ASM sees their own store (scope.stores is just theirs); a
      // team member with only My Listing Corrections sees ONLY their own rows.
      if (view === "flags") {
        const weeks = Math.min(Math.max(Number(url.searchParams.get("weeks") || 8), 1), 26);
        const fv: any = await flagsView(scope, weeks);
        if (scope.maySpot) return json(fv);
        if (scope.mayFix) return json({ ...fv, checkers: {}, mode: "store" });
        return json({ ...fv, checkers: {}, mode: "mine", rows: fv.rows.filter((r: any) => sameName(r.lister, scope.name)) });
      }
      if (!scope.maySpot) return json({ error: "forbidden", detail: "The Spot Check is not switched on for you." }, 403);
      if (view === "today") return json(await todayView(scope));
      if (view === "spot-notes") return json(await spotNotesView(scope));
      // Just the number, for the feed card's 30-minute poll.
      if (view === "spot-notes-count") return json({ waiting: (await spotNotesWaiting(scope.stores)).length });
      if (view === "spot") return json(await spotView(scope, store));
      if (view === "confirm") return json(await confirmView(scope));
      return json({ error: `unknown view: ${view}` }, 400);
    }
    if (!secretOk(url)) return json({ error: "unauthorized" }, 401);
    const st = (url.searchParams.get("store") || "").toUpperCase();
    if (url.searchParams.get("daily") === "1") {
      return json(await daily(STORES.includes(st) ? st : undefined));
    }
    // ?listers=1&days=N[&store=] — re-read who listed what from Shopify, back N days (max 21: the ledger's window).
    if (url.searchParams.get("listers") === "1") {
      const days = Math.min(Math.max(Number(url.searchParams.get("days") || LISTER_DAYS), 1), 21);
      return json(await daily(STORES.includes(st) ? st : undefined, { listersOnly: true, days }));
    }
    if (url.searchParams.get("regrade") === "1") return json(await regrade());
    // ?fullpick=1&day=YYYY-MM-DD[&store=] — the daily ten for one day, by hand (a preview).
    if (url.searchParams.get("fullpick") === "1") {
      const day = url.searchParams.get("day") || ctDay(new Date(Date.now() - 86400000));
      if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) return json({ error: "day=YYYY-MM-DD" }, 400);
      const out: Record<string, unknown> = {};
      for (const x of STORES.includes(st) ? [st] : STORES) out[x] = await pickFull(x, day);
      return json({ day, picks: out });
    }
    if (url.searchParams.get("settle") === "1") {
      const fake = url.searchParams.get("fake");
      if (fake) {
        if (!STORES.includes(st) || !url.searchParams.get("productId")) return json({ error: "fake needs &store= and &productId=" }, 400);
        return json(await settle({ result: fake, store: st, productId: url.searchParams.get("productId") || "" }));
      }
      return json(await settle());
    }
    return json({ error: "pass ?daily=1, ?regrade=1 or ?settle=1" }, 400);
  } catch (e) {
    return json({ error: String((e as Error).message || e) }, 500);
  }
});

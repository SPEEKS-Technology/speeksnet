// listing-details — THE DETAILS CHECK (Ethan, 2026-11-30; migration 0218)
// ============================================================================
// One photo call per NEW listing that reads the title, the photos, the
// description's spec table and PayMore's attribute lists, and finds:
//   wrong   title / spec values a photo proves wrong, and every place they sit
//   blanks  empty spec rows — a value read off a label, or his N/A rules
//   cond    a missing Cosmetic / Functionality condition (code, no model)
//   items   What's Included to add or remove
//   self    places that disagree and the photos don't settle (code)
//   relist  a listing in the wrong PayMore collection (his 237-name list)
// It replaces the title tool's label check and photo tiebreak (both asked the
// photos about the title only); the picture check stays its own tool.
//
// Designed with Ethan over two photo tests and a clickable demo
// (prototypes/details-check-demo.html). What he decided, and where it lives:
//   - the card goes to the MANAGER and ASM only — never assigned to the lister.
//   - ⚠️ THE FLAG LANDS WHEN THE CHECK FINDS IT (Ethan, 2026-12-02: "this should
//     be flagged when the system flags it and not wrong has the same system as
//     the other tools"). Until then a card left alone until the item sold was
//     never a flag — ignoring it was the cheapest answer. Now: the check writes
//     listing_flags (source 'details' / 'relist') at once; a Not Wrong (the whole
//     box, or every flag-worthy row unticked on Save) marks it dismissed, which
//     un-counts it while the DM reads the note; the DM's Send Back (send-back)
//     reopens the card with the note and the flag counts again. If the store was
//     right, the rule changes and the flag stays off — the photo tool's system.
//     A found UPC / FCC ID, a warranty or a second drive is a card, never a flag.
//   - the store's Save makes every change, everywhere the listing says it — the
//     title, the spec-table cell, the attribute lists, the field's own
//     metafield, the Items Included line, the condition section. Nobody edits
//     Shopify by hand. ROWS ARE DECIDED ONE BY ONE: an unticked row is a Not
//     Wrong for that row only, with a required note (Listing Health Notes), so
//     a card that is only partly wrong is partly fixed. Each OTHER card on the
//     same listing (Photos, Title, Category) keeps its own Not Wrong.
//   - blank rows (planBlank): Warranty, a second drive / display mode, UPC and
//     FCC ID become N/A with no card when the photos show nothing; Serial, IMEI
//     and Password must be filled — read off the photos, or the store finds it.
//   - collections: an old or short name counts as its list name (collMatch);
//     only a different kind of collection is a re-list card. A re-list cannot be
//     fixed in place (the collection decides PayMore's spec fields).
//   - a MISSING Cosmetic / Functionality condition is never typed here (Ethan,
//     2026-11-30: "the user should go fix this on the POS because PayMore has
//     good built in language to select from"). The card says so, and like every
//     MANUAL fix it is re-graded: Save moves the card to Being Rechecked
//     (status "fixed"), and ?recheck=1 (every 15 min in store hours, free) reads
//     the listing again — the condition shows: done and a flag; still missing:
//     back on the list with what is still missing.
//   - runs with the title tool's name check (3:30 and 4:30am CT), on listings
//     made after go-live only (DETAILS_SINCE). OFF until DETAILS_ON=1.
//
// ⚠️ TEST ROWS. `test` rows are examples for Ethan to try one store before
// launch: Save on one is a DRY RUN — it returns exactly what it would write and
// changes nothing on Shopify, and it is never a flag. Clear them with
// `delete from listing_details where test`.
//
// Routes:
//   GET  ?view=feedback&days=30   (PIN) Listing Health Notes — the Not Wrong notes
//   GET  ?view=counts              (PIN) how many notes are waiting
//   POST {action:"save"|"not-wrong"|"relisted"|"triaged"|"reopen"} (PIN)
//   POST {action:"send-back", store, productId, keys[], note}  (DM) a Not Wrong overruled
//   GET  ?run=1&store=X            (secret, cron) check new listings — PAID
//   GET  ?check=1&store=X&ids=a,b[&test=1][&dry=1]  (secret) check these — PAID
//   GET  ?settle=1                 (secret, cron) close re-lists / sold cards — free
//   GET  ?peek=1&store=X&id=…      (secret) what a save would write — free

import Anthropic from "npm:@anthropic-ai/sdk";
import { z } from "npm:zod";
import { zodOutputFormat } from "npm:@anthropic-ai/sdk/helpers/zod";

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
const FIX_KEY = "ec-view-fix-queue";
const FIX_ROLES = ["district manager", "ceo", "manager", "owner (manager)", "owner manager", "assistant manager"];
const CORP_ROLES = ["district manager", "ceo", "mocd"];

// The Label Check's settings (listing-titles), measured on both photo tests:
// ~$0.03 a listing live.
const MODEL = "claude-sonnet-5";
const EFFORT = "medium";
const PRICE: [number, number] = [2, 10];   // $ per million in / out
const PX = 800;                           // labels need it; the picture check uses 512
const PER_LISTING = 10;
const RUN_MAX = 40;                       // per store per run — the edge wall is 150s
const CONCURRENCY = 4;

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
// ⚠️ PostgREST STOPS AT 1,000 ROWS whatever `limit=` says. Every read that can
// pass that (a store's in-stock catalogue, eBay's live list, this table once
// the December backfill filled it — 0226) pages through Range. The path must
// carry an `order=` so pages neither repeat nor skip rows.
async function allRows(path: string, size = 1000): Promise<any[]> {
  const out: any[] = [];
  for (let from = 0; ; from += size) {
    const page = await (await sb(path, { headers: { Range: `${from}-${from + size - 1}`, "Range-Unit": "items" } })).json();
    if (!Array.isArray(page) || !page.length) break;
    out.push(...page);
    if (page.length < size) break;
  }
  return out;
}
const enc = encodeURIComponent;

function secretOk(url: URL): boolean {
  const given = url.searchParams.get("secret") || "";
  if (given.length !== SECRET.length) return false;
  let diff = 0;
  for (let i = 0; i < SECRET.length; i++) diff |= given.charCodeAt(i) ^ SECRET.charCodeAt(i);
  return diff === 0;
}
function ctDay(d = new Date()): string {
  return new Intl.DateTimeFormat("en-CA", { timeZone: "America/Chicago", year: "numeric", month: "2-digit", day: "2-digit" }).format(d);
}
function ctMonday(at: string | Date): string {
  const d = new Date(ctDay(new Date(at)) + "T12:00:00Z");
  d.setUTCDate(d.getUTCDate() - (d.getUTCDay() + 6) % 7);
  return d.toISOString().slice(0, 10);
}

// --- who is asking (the Fix Queue's own rule: the same key, the same roles) ---------

type Scope = { name: string; role: string; stores: string[]; corp: boolean; test: boolean };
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
async function scopeFor(pin: string): Promise<Scope | null> {
  if (!pin) return null;
  let test = false;
  let user = (await rows(`users?pin=eq.${enc(pin)}&select=name,role,store&limit=1`))?.[0];
  if (!user) { user = (await rows(`test_users?pin=eq.${enc(pin)}&select=name,role,store&limit=1`))?.[0]; test = !!user; }
  if (!user) return null;
  const role = String(user.role || "").toLowerCase().trim(), name = String(user.name || "");
  const said = await featureSays(FIX_KEY, role, name);
  if (!(said === null ? FIX_ROLES.includes(role) : said)) return null;
  const corp = CORP_ROLES.includes(role);
  const stores = corp ? STORES : [String(user.store || "").toUpperCase()].filter(s => STORES.includes(s));
  return stores.length ? { name, role, stores, corp, test } : null;
}

// --- shopify --------------------------------------------------------------------------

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

type Mf = { namespace: string; key: string; type: string; value: string };
type Listing = { id: string; title: string; html: string; mfs: Mf[]; photos: string[]; createdAt: string;
                 tags: string[]; sku: string; price: number; qty: number; online: boolean };
async function readListing(shop: string, token: string, id: string): Promise<Listing | null> {
  const d = await gql(shop, token, `query($id: ID!) { product(id: $id) {
      id title descriptionHtml createdAt tags totalInventory onlineStoreUrl
      variants(first: 1) { nodes { sku price } }
      metafields(first: 60) { nodes { namespace key type value } }
      media(first: ${PER_LISTING}) { nodes { ... on MediaImage { image { url(transform: { maxWidth: ${PX}, maxHeight: ${PX} }) } } } } } }`, { id });
  const p = d?.product;
  if (!p) return null;
  return { id: p.id, title: String(p.title || ""), html: String(p.descriptionHtml || ""), createdAt: p.createdAt,
           mfs: (p.metafields?.nodes || []).map((m: any) => ({ namespace: m.namespace, key: m.key, type: m.type, value: String(m.value ?? "") })),
           photos: (p.media?.nodes || []).map((n: any) => n?.image?.url).filter(Boolean),
           tags: (p.tags || []).map(String), sku: p.variants?.nodes?.[0]?.sku || "", price: Number(p.variants?.nodes?.[0]?.price || 0),
           qty: Number(p.totalInventory || 0), online: !!p.onlineStoreUrl };
}

// --- reading the listing ------------------------------------------------------------

const strip = (s: string) => String(s || "")
  .replace(/<div style="color:red; font-weight: bold;">[\s\S]*?<\/div>/gi, "")   // PayMore's note div under each value
  .replace(/<[^>]*>/g, " ").replace(/&nbsp;/g, " ").replace(/&quot;/g, '"')
  .replace(/&#0*39;|&apos;/g, "'").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&")
  .replace(/\s+/g, " ").trim();
const fid = (s: string) => String(s || "").toLowerCase().replace(/[^a-z0-9]/g, "");
const squash = (s: string) => String(s || "").toLowerCase().replace(/[\s\-_.,/()"]/g, "");
const escHtml = (s: string) => String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
const splitList = (v: string): string[] => {
  const t = String(v || "").trim();
  if (t.startsWith("[")) { try { const j = JSON.parse(t); if (Array.isArray(j)) return j.map(String).map(s => s.trim()).filter(Boolean); } catch { /* text */ } }
  return t.split(/\s*(?:,|\n|;|\|)\s*/).map(s => s.trim()).filter(Boolean);
};

// Facts the photos are never asked to CORRECT: identifiers of THIS unit, prose,
// condition (out of scope by Ethan's say), and bookkeeping. A BLANK row of any
// of these is still asked about — planBlank decides what happens to it.
const SKIP = /serial|upc|ean|fcc|password|imei|cycle count|battery|condition|cosmetic|functional|warranty|applecare|collection|this will|quantity|qty|operating system|software version|rating|genre|publisher|release year/i;
const BLANK_SKIP = /condition|cosmetic|functional|collection|this will|quantity|qty|replaced parts|absolute|computrace|notes?$/i;
// List-like fields are compared as sets of words ("2x HDMI 1.4" vs "HDMI 1.4").
const LISTY = /connection|port|i\/o|input|output|feature/i;
const toks = (v: string) => strip(v).toLowerCase().replace(/\b\d+x\b/g, " ").split(/[^a-z0-9.]+/).filter(Boolean).sort().join(" ");
function sameWords(a: string, b: string): boolean {
  if (squash(a) === squash(b)) return true;
  const wa = strip(a).toLowerCase().split(/[^a-z0-9]+/).filter(Boolean), wb = strip(b).toLowerCase().split(/[^a-z0-9]+/).filter(Boolean);
  const [short, long] = wa.length <= wb.length ? [wa, wb] : [wb, wa];
  if (!short.length) return false;
  // ⚠️ ONLY WORDS ADDED IN FRONT (a brand): "Sony E-Mount" = "E-Mount", but
  // "Pixel 11 Pro" is NOT "Pixel 11" — words added at the END change the model
  // (WSP test run, 2026-11-30). So the short value must be the long one's tail.
  const off = long.length - short.length;
  return short.every((x, j) => long[off + j] === x);
}
// "Sony E-Mount" and "E-Mount" say the same thing (WSP test run, 2026-11-30).
const sameVal = (key: string, a: string, b: string) => LISTY.test(key) ? toks(a) === toks(b) : sameWords(a, b);

type Cell = { key: string; value: string; start: number; end: number };
function specCells(html: string): Cell[] {
  const out: Cell[] = [];
  const tr = /<tr\b[\s\S]*?<\/tr>/gi;
  let m: RegExpExecArray | null;
  while ((m = tr.exec(html))) {
    const rowHtml = m[0], base = m.index;
    const td = /<td\b[^>]*>([\s\S]*?)<\/td>/gi;
    const cells: { inner: string; start: number; end: number }[] = [];
    let c: RegExpExecArray | null;
    while ((c = td.exec(rowHtml))) {
      const open = c[0].length - c[1].length - "</td>".length;
      cells.push({ inner: c[1], start: base + c.index + open, end: base + c.index + open + c[1].length });
    }
    if (cells.length !== 2) continue;
    const key = strip(cells[0].inner).replace(/[?:]+$/, "").trim();
    if (key) out.push({ key, value: strip(cells[1].inner), start: cells[1].start, end: cells[1].end });
  }
  return out;
}
const LISTS = ["filter_attributes", "title_attributes", "other_attributes"];
function listEntries(mfs: Mf[]) {
  const out: { where: string; key: string; value: string }[] = [];
  for (const m of mfs) {
    if (m.namespace !== "custom" || !LISTS.includes(m.key)) continue;
    try { for (const e of JSON.parse(m.value)) if (e && typeof e.key === "string") out.push({ where: m.key, key: e.key, value: String(e.value ?? "") }); }
    catch { /* a list that is not JSON is skipped, never guessed at */ }
  }
  return out;
}
type Fact = { name: string; at: { where: string; value: string }[] };
function facts(l: Listing): Fact[] {
  const by = new Map<string, Fact>();
  const add = (key: string, where: string, value: string) => {
    if (SKIP.test(key) || !value.trim()) return;
    const k = fid(key), f = by.get(k) || { name: key, at: [] };
    f.at.push({ where, value: value.trim() }); by.set(k, f);
  };
  for (const c of specCells(l.html)) add(c.key, "spec", c.value);
  for (const e of listEntries(l.mfs)) add(e.key, e.where, e.value);
  return [...by.values()];
}
const mfOf = (l: Listing, key: string) => l.mfs.find(m => m.namespace === "custom" && m.key === key);
function condText(html: string, name: "Cosmetic" | "Functionality"): string | null {
  const i = html.search(new RegExp(name + " condition:", "i"));
  if (i < 0) return null;
  const after = html.slice(i), close = after.indexOf("</h2>");
  if (close < 0) return "";
  const rest = after.slice(close + 5), end = rest.search(/<h2|<\/div>\s*$/i);
  return strip(end >= 0 ? rest.slice(0, end) : rest);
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

// Functionality facts for one listing: replace what this source wrote before (a
// changed text must not leave a stale fact behind), then write what the text
// says now. Best-effort — a failure here never fails the check.
async function saveFunctionalityFacts(store: string, pid: string, text: string | null) {
  try {
    const q = `store_code=eq.${encodeURIComponent(store)}&product_id=eq.${encodeURIComponent(pid)}&source=eq.functionality-text`;
    await sb(`listing_facts?${q}`, { method: "DELETE" });
    const facts = functionalityFacts(text);
    if (!facts.length) return;
    const hash = factsTextHash(String(text || ""));
    await sb("listing_facts", { method: "POST", headers: { Prefer: "return=minimal" },
      body: JSON.stringify(facts.map(f => ({ store_code: store, product_id: pid, fact: f.fact, source: "functionality-text",
        value: f.value, evidence: f.evidence, confidence: "stated", content_hash: hash }))) });
  } catch (e) { console.error("listing_facts write failed (the check itself is fine):", String(e)); }
}
// ⚠️ PHOTO READS (Listing Facts slice 2): where the Details check's photo look
// found a value that DIFFERS from the listing's, that read is kept so the title
// tool can use it instead of paying for its own look. Only rows the guards already
// accepted (a loaded photo, a quoted reading) — never a bare model claim. The hash
// is the title as it was read; the title tool drops a read once the title moves.
function photoReadFacts(wrong: { field: string; listing_says: string; photo_shows: string; photo: number; seen: string }[] | undefined,
                        photosOk: boolean[], titleHash: string) {
  const out: { fact: string; source: string; value: string; evidence: string; content_hash: string }[] = [];
  for (const w of wrong || []) {
    const n = Number(w?.photo), value = String(w?.photo_shows || "").trim(), seen = String(w?.seen || "").trim();
    if (!Number.isInteger(n) || n < 1 || n > photosOk.length || !photosOk[n - 1]) continue;
    if (!value || !seen || !String(w?.field || "").trim()) continue;
    if (out.some(o => o.fact === "read:" + w.field.trim() && o.source === "photo:" + n)) continue;
    out.push({ fact: "read:" + w.field.trim(), source: "photo:" + n, value: value.slice(0, 200), evidence: seen.slice(0, 300), content_hash: titleHash });
  }
  return out;
}
async function savePhotoReads(store: string, pid: string, rows: ReturnType<typeof photoReadFacts>) {
  try {
    await sb(`listing_facts?store_code=eq.${encodeURIComponent(store)}&product_id=eq.${encodeURIComponent(pid)}&source=like.photo%3A*`, { method: "DELETE" });
    if (!rows.length) return;
    await sb("listing_facts", { method: "POST", headers: { Prefer: "return=minimal" },
      body: JSON.stringify(rows.map(r => ({ store_code: store, product_id: pid, confidence: "stated", ...r }))) });
    await reaskOpenDispute(store, pid);
  } catch (e) { console.error("listing_facts photo write failed (the check itself is fine):", String(e)); }
}
// ⚠️ A NEW PHOTO READ RE-OPENS THE TITLE TOOL'S DISPUTE ON THE SAME LISTING (2026-12-06).
// The title tool uses a stored read (photoAnswerFromFacts) only for titles it has not asked
// about yet. A row already open as name-disputed keeps its asked_title stamp, so a read
// written AFTER the dispute — which is every listing the backfill checks — was never seen:
// the listing carried a Details card ("the box reads Prime B560M-A") and a title card
// ("nothing here settles it") for the same fact. Clearing the stamp makes the next name
// pass ask again (a small text call, only for rows that are an open dispute), and that
// pass now finds the read and turns the dispute into the one-click fix. Rows that are not
// an open dispute are untouched: their findings do not depend on a photo.
async function reaskOpenDispute(store: string, pid: string) {
  await sb(`listing_title_reviews?store_code=eq.${encodeURIComponent(store)}&product_id=eq.${encodeURIComponent(pid)}`
    + `&status=eq.open&findings=cs.${encodeURIComponent('[{"code":"name-disputed"}]')}`,
    { method: "PATCH", headers: { Prefer: "return=minimal" }, body: JSON.stringify({ asked_title: null }) });
}
const collOf = (l: Listing) => {
  const c = specCells(l.html);
  return { coll: (c.find(x => fid(x.key) === "collection") || { value: "" }).value,
           sub: (c.find(x => fid(x.key) === "subcollection") || { value: "" }).value };
};

// --- PayMore's collections (Ethan's list, 2026-11-30: Listing_Collections.xlsx) ----------

const COLLECTIONS: string[] = ["Apple AirPods/Beats - CheckOut Program",
  "Apple iPad - CheckOut Program",
  "Apple iPhone - PayMore CheckOut Bad IMEI",
  "Apple iPhone - PayMore CheckOut Broken Unlocked Clean IMEI",
  "Apple Pencil-PayMore CheckOut Program",
  "Apple Watch - CheckOut Program",
  "Cameras/Lenses - CheckOut Program",
  "Graphing Calculator - CheckOut Program",
  "Headphones - CheckOut Program",
  "Meta Quest - PayMore CheckOut Program",
  "Microsoft Surface - CheckOut Program",
  "Pixel Phone - PayMore CheckOut Bad IMEI",
  "Samsung Phone - PayMore CheckOut Bad IMEI",
  "Video Gaming - CheckOut Program",
  "35mm Film Camera",
  "3D Printers",
  "A/V Media Players/Streamers",
  "Accessory Only",
  "Acer Laptop",
  "Action Camera",
  "Aftermarket Apple Accessories",
  "Aftermarket Gaming",
  "Alienware Laptop",
  "Amplifiers/PreAmps",
  "Android Phones",
  "Android Smart Watch",
  "Android Tablet",
  "Apple AirPods",
  "Apple AirPods Max",
  "Apple Computers",
  "Apple Headphones",
  "Apple iMac (Intel)",
  "Apple iMac (M-Chip)",
  "Apple iPad - eBay",
  "Apple iPad - Retail",
  "Apple iPad Accessories",
  "Apple iPhone - eBay",
  "Apple iPhone - Retail",
  "Apple iPod",
  "Apple Mac Accessories",
  "Apple Mac Mini (Intel)",
  "Apple Mac Mini (M-Chip)",
  "Apple Mac Pro Desktop (Intel)",
  "Apple Mac Pro Desktop (M-Chip)",
  "Apple Mac Studio",
  "Apple MacBook (Intel)",
  "Apple MacBook (M-Chip and A-Chip)",
  "Apple Studio Display",
  "Apple TV",
  "Apple Vision Pro",
  "Apple Watch - eBay",
  "Apple Watch - Retail",
  "Asus Laptop",
  "Audio & Video",
  "Audio Interfaces/Recorders",
  "Beats Headphones",
  "Boating Electronics",
  "Bose Headphones",
  "Bose Speaker",
  "Camcorders",
  "Camera Accessories",
  "Camera Lens",
  "Canon Camera Lens",
  "Canon Digital Camera",
  "Car Audio",
  "Car Equipment",
  "Car Scanners",
  "Charging/Power Accessories",
  "Coffee Machines",
  "Computer Part",
  "Console Only",
  "Controller Only",
  "CPU & Motherboard Combos",
  "Custom Gaming PC",
  "Dell Laptop",
  "Device Cases",
  "Device Protection",
  "Dewalt Tool",
  "Die Cut & Embossing Machines",
  "Digital Camera",
  "DJ Controller",
  "DJ Equipment",
  "DJ/Audio Mixer",
  "DJI Drone",
  "Docks/Docking Stations",
  "Drone Accessories",
  "Drones",
  "Firewalls",
  "Gaming Controller Lots",
  "Gaming Headsets",
  "General/Other",
  "Google Phone - eBay",
  "Google Phone - Retail",
  "GPS Tracking Device",
  "Graphics Card (GPU)",
  "Graphics/Drawing Tablet",
  "Graphing Calculator",
  "Hand Tools",
  "Handheld Gaming PC",
  "Hard Drive (HDD, SSD)",
  "Headphones/Headsets",
  "Health & Beauty",
  "HP Laptop",
  "Ink",
  "Instruments",
  "JBL Speaker",
  "Keyboard/Mouse",
  "Lenovo Laptop",
  "Lights",
  "Major TCG - Packs/Boxes",
  "Major TCG Card - Lot",
  "Major TCG Card - Single",
  "Microphones",
  "Microsoft Consoles",
  "Microsoft Controllers",
  "Microsoft Gaming",
  "Microsoft Gaming Accessories",
  "Microsoft Laptop",
  "Milwaukee Tool",
  "Mixed Used LEGO",
  "Mobile Gaming Accessories",
  "Monitor",
  "Motherboard",
  "MSI Laptop",
  "Music Equipment",
  "NAS Enclosures",
  "Nest Smart Speaker",
  "Network Switches",
  "Networking",
  "New LEGO",
  "Nikon Camera Lens",
  "Nikon Digital Camera",
  "Nintendo Accessories",
  "Nintendo Consoles",
  "Nintendo Controllers",
  "Nintendo Gaming",
  "Nintendo Handheld Consoles",
  "Office Equipment",
  "Office/VoIP Phones",
  "Optics",
  "Other A/V Equipment & Accessories",
  "Other Android Phone Brands",
  "Other Android Smart Watch",
  "Other Android Tablet",
  "Other Apple Accessories",
  "Other Appliances",
  "Other Camera Lens",
  "Other Car Equipment",
  "Other Digital Camera",
  "Other Drone",
  "Other Gaming",
  "Other Headphones Brands",
  "Other Laptop",
  "Other PC Parts",
  "Other PC/USB Accessories",
  "Other Speaker",
  "Other TCG - Packs/Boxes",
  "Other TCG Card - Lot",
  "Other TCG Card - Single",
  "Other Tool Brands",
  "Other Wearables",
  "Outdoor Equipment",
  "PC Part Enclosures (HDD/GPU)",
  "PC Part Lots",
  "PC/USB Peripherals",
  "Phone Cases & Attachments",
  "Physical Media (DVD, VHS, CD, ETC.)",
  "Physical Media Players",
  "Pokémon TCG Card - Retail",
  "Pokémon TCG Card Lot",
  "Pokémon TCG Packs/Boxes",
  "Portable Music/Audio Players",
  "POS/Terminal Systems",
  "Power Supply",
  "Power Supply Only",
  "Printer/Scanner",
  "Processor (CPU)",
  "Projectors",
  "Radios/Communication Devices",
  "RAM",
  "Raspberry Pi/SBCs",
  "Razer Laptop",
  "Remote Controlled RC Vehicles",
  "Routers/Modems",
  "Samsung Galaxy Ring",
  "Samsung Headphones",
  "Samsung Laptop",
  "Samsung Phone - eBay",
  "Samsung Phone - Retail",
  "Samsung Smart Watch",
  "Samsung Tablet",
  "Screen Protectors",
  "SD/SDXC/Thumb Drives",
  "Security Cameras",
  "Sega Accessories",
  "Sega Consoles",
  "Sega Controllers",
  "Sega Gaming",
  "Sewing Machines",
  "Smart Door Locks",
  "Smart Glasses",
  "Smart Home",
  "Smart Home Devices",
  "Smart Rings",
  "Sonos Speaker",
  "Sony Camera Lens",
  "Sony Consoles",
  "Sony Controllers",
  "Sony Digital Camera",
  "Sony Gaming",
  "Sony Gaming Accessories",
  "Sony Handheld Consoles",
  "Speakers",
  "Speed Tracking Device",
  "Toner",
  "Tool Accessories",
  "Tools",
  "Tracking Devices",
  "TV",
  "TV Accessories",
  "TVs + Accessories",
  "Unique Computers",
  "Vacuums",
  "Valve Gaming",
  "Video Game",
  "Video Game Lots",
  "Video Game Series",
  "Virtual Reality VR",
  "VR Accessories",
  "VR Headsets and Accessories",
  "Wearables",
  "Webcam",
  "Windows AIO",
  "Windows Desktop/AIO",
  "Windows Desktop/Mini PC",
  "Windows Laptops",
  "Wireless Access Points"];
// ⚠️ NEVER SAY "RE-LIST IT UNDER A CHECKOUT PROGRAM COLLECTION" (Ethan, 2026-12-05,
// LEE Meta Quest 3: "This does not need to be relisted. Checkout should not be an
// option to switch to"). Those collections are POS stock with no photos and no
// description (see the skip in the check below) — a store lists a headset under
// the product's own collection, never a program one. They stay in COLLECTIONS so
// a listing already in one still matches itself; they are not offered as a place
// to move TO.
const TARGET_COLLECTIONS: string[] = COLLECTIONS.filter(c => !/check ?out/i.test(c));
// ⚠️ AN OLD OR SHORT NAME IS THE SAME COLLECTION (Ethan, 2026-11-30: "Yes, they
// match"). Listings carry "Apple iPhone" where the list has "Apple iPhone -
// eBay" / "- Retail", "Hard Drive" for "Hard Drive (HDD, SSD)", "Switches" for
// "Network Switches". So two names match when, with the channel suffix and any
// parenthesis dropped, one contains the other.
const collKey = (s: string) => fid(String(s || "").replace(/\s*-\s*(ebay|retail|paymore checkout.*|checkout program)$/i, "").replace(/\(.*?\)/g, ""));
function collMatch(a: string, b: string): boolean {
  const x = collKey(a), y = collKey(b);
  if (!x || !y) return false;
  return x === y || (x.length >= 4 && y.includes(x)) || (y.length >= 4 && x.includes(y));
}

// --- the question -------------------------------------------------------------------

const Answer = z.object({
  wrong: z.array(z.object({ field: z.string(), listing_says: z.string(), photo_shows: z.string(), photo: z.number().int(), seen: z.string() })),
  blanks: z.array(z.object({ field: z.string(), value: z.string(), has_none: z.boolean(), photo: z.number().int(), seen: z.string() })),
  included: z.array(z.object({ item: z.string(), change: z.enum(["remove", "add"]), photo: z.number().int(), seen: z.string() })),
  collection: z.object({ belongs: z.string(), why: z.string() }),
  power: z.object({ runs_without_power: z.boolean(), photo: z.number().int(), seen: z.string() }),
});

const SYSTEM = () => `You check a used-electronics listing against the listing's own photos of the unit being sold. You answer four things.

1) wrong — the listing states facts in its TITLE and its FIELDS; each field line names every place it is written (the spec table a buyer reads, and the attribute lists the listing software keeps) and what each says. Report ONLY when a photo clearly shows a DIFFERENT value for that same thing on this unit.
  field        — "Title" for the title, otherwise the field's name as given
  listing_says — the wrong value, copied exactly as the listing writes it: the WORDS that are wrong, never the whole title
  photo_shows  — what it should be, written the way the listing writes things: the value only, never a note or a parenthesis
  photo, seen  — the photo number, and what you read and where in a few words a store manager can check ("the base label reads 14M-BA013DX")

2) blanks — for EVERY row under BLANK ROWS, one entry: value = what a photo clearly shows for it, written the way a listing would, or "" if no photo shows it; has_none = true only when the item plainly has none of it (a GPS-only watch has no IMEI, a one-drive laptop no second storage, a game no serial) — never a guess. A serial number, IMEI, UPC or FCC ID is read character by character from a label or screen; never write one you cannot read completely. photo = 0 when no photo shows it.

3) included — compare ITEMS INCLUDED and NOT INCLUDED with the photos. "remove": an item listed as included that the photos clearly show is NOT there — only when the photos show everything in the sale together (an open case with its contents, items laid out side by side). "add": an item clearly part of what is sold (laid out with it, in its open case or box, or listed on the sealed packaging it is sold in) that is not listed as included. Never the item itself; never something used only for testing or display; never a lens mounted, a battery fitted or a cable plugged in to show it working — the NOT INCLUDED list is the store's decision.

4) collection — the ONE name from COLLECTIONS this item belongs in, copied exactly, and why in a few words. Pick the most specific name that fits (a Dell laptop is "Dell Laptop", not "Windows Laptops"); "General/Other" only when nothing closer fits. Its current collection is given; if it already fits, give that one.

5) power — ONLY when the input has a FUNCTIONALITY CLAIM line (the listing says the unit needs a charger, must stay plugged in, or has a bad / dead / removed battery). runs_without_power = true when ONE photo clearly shows THIS unit powered on (a lit screen, a booted desktop, a lit status light) AND no power cable or charger is visible connected to it or lying beside it in that photo. photo = that photo, seen = what you see in a few words ("screen on at the Windows desktop, no cable in the charging port"). Otherwise false, photo 0, seen "". A unit shown off, a closed lid, or a photo where a cable is plugged in or plainly leads into the unit is false. If the unit is on and you can see no cable at all, say so (true). This is only a report that the photos disagree with the claim — never a verdict on whether the unit works.

Look for what the photos PROVE about this unit: printed or engraved text on THE ITEM ITSELF or its own box (a model or part number on a sticker, a caseback, a base label, a RAM stick, a drive label, a box label), or a settings / About / BIOS / system-information screen. Plain visual facts count only when unmistakable.

Never report:
  - the item's condition, wear, damage or whether it works — out of scope (the one exception is question 5, and only when asked)
  - anything you cannot read clearly — a blurry or partly hidden digit is not a mismatch
  - in "wrong": serial numbers, dates, batch or lot codes, FCC / regulatory ids, barcode digits, or a retailer's or reseller's own sticker (an Amazon / ASIN / store SKU label)
  - the same value written differently (spaces, dashes, case, "GB" vs " GB")
  - "Custom PC" as a Model: that is the store's own word for a built or prebuilt PC
  - a label on an accessory, a charger, or a different item in the photo
  - anything, if the photos show several different units or a stock / manufacturer image rather than this unit
  - a part's BRAND from a Windows / system screen: it names the chip maker (AMD, NVIDIA, Intel), not the company that made the card (XFX, EVGA, ASUS, MSI)
  - a stick count from a RAM label: a kit's label ("32GB (2x16GB)") is printed on every stick of the kit, so one stick for sale still carries it. Count the sticks in the photos.
  - the size Windows shows for a drive as if it were the drive's size: 477 GB is a 512GB drive, 931 GB a 1TB drive. Report the advertised size.
  - a COLOR between two shades of one family, or a named factory color (Midnight, Sky Blue, Space Gray), judged from how the item looks — studio lighting changes shades. Correct a color only when it is plainly a different color (white vs gray, silver vs a rainbow band) or a label / box names it.
  - a lone 6 or 9 you cannot read with the text beside it upright

Most listings have nothing wrong. Empty lists are the normal answer and are never penalised.

COLLECTIONS (PayMore's list):
${TARGET_COLLECTIONS.join("\n")}`;

function listingText(l: Listing) {
  const f = facts(l), blanks = blankRows(l), { coll, sub } = collOf(l);
  return `TITLE: ${l.title}\n\nFIELDS:\n` + f.map(x => `- ${x.name}: ` + x.at.map(a => `${placeName(a.where)} "${a.value}"`).join("; ")).join("\n")
    + `\n\nBLANK ROWS (empty in the spec table):\n` + (blanks.length ? blanks.map(b => `- ${b}`).join("\n") : "(none)")
    + `\n\nITEMS INCLUDED: ${included(l).join(", ") || "(nothing besides the item itself)"}`
    + `\nNOT INCLUDED: ${notIncluded(l).join(", ") || "(not stated)"}`
    + `\n\nCURRENT COLLECTION: ${coll || "(none)"}${sub ? " › " + sub : ""}`
    + (powerClaim(l) ? `\n\nFUNCTIONALITY CLAIM: ${powerClaim(l)}` : "");
}
// ⚠️ A POWER / BATTERY CLAIM THE PHOTOS CAN CONTRADICT (Ethan, 2026-12-05, WSP HP Envy x360
// MO02-5478A-R2R2: the Functionality text said the battery was bad, so the unit had to stay
// plugged in — and the photos showed it running with nothing plugged in. "That's a contradiction",
// and a Broken title built on it would have marked a working laptop broken). The claim is put to
// the photo question only when the text makes one, so most listings pay nothing extra.
const PLUG_CLAIM = /\b(?:plugged\s*in|plug(?:ged)?\s+in|charger|ac\s+adapter|power\s+(?:cable|cord|adapter)|wall\s+power)\b/i;
function powerClaim(l: Listing): string {
  const t = String(condText(l.html, "Functionality") || "").replace(/\s+/g, " ").trim();
  if (!t) return "";
  const bat = functionalityFacts(t).find(f => f.fact === "battery" && f.value === "bad");
  if (bat) return t.slice(0, 300);
  const m = PLUG_CLAIM.exec(t);
  return m ? t.slice(0, 300) : "";
}
const placeName = (w: string) => w === "spec" ? "spec table" : w;
const blankRows = (l: Listing) => specCells(l.html).filter(c => !c.value && !BLANK_SKIP.test(c.key)).map(c => c.key);
const included = (l: Listing) => splitList(mfOf(l, "whats_include")?.value || "");
const notIncluded = (l: Listing) => splitList(mfOf(l, "not_included")?.value || "");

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
  throw new Error(`could not fetch a photo (${last})`);
}

async function ask(client: Anthropic, l: Listing) {
  const blocks: any[] = [{ type: "text", text: listingText(l) + "\n\nThe listing's photos, in order:" }];
  const photos = await Promise.all(l.photos.map(u => photoBlock(u).catch(() => null)));
  photos.forEach((b, i) => { if (!b) return; blocks.push({ type: "text", text: `Photo ${i + 1}` }); blocks.push(b); });
  if (!photos.some(Boolean)) return { answer: null, cost: 0, photosOk: [] as boolean[] };
  const res: any = await client.messages.parse({
    model: MODEL, max_tokens: 8000,
    // The collection list is the same on every call: cached, it costs a tenth.
    system: [{ type: "text", text: SYSTEM(), cache_control: { type: "ephemeral" } }],
    messages: [{ role: "user", content: blocks }],
    output_config: { effort: EFFORT, format: zodOutputFormat(Answer) },
  } as any);
  const u = res?.usage || {};
  const cost = ((u.input_tokens || 0) + (u.cache_creation_input_tokens || 0) * 1.25 + (u.cache_read_input_tokens || 0) * 0.1) / 1e6 * PRICE[0]
    + (u.output_tokens || 0) / 1e6 * PRICE[1];
  if (res?.stop_reason === "refusal") return { answer: null, cost, photosOk: photos.map(Boolean) };
  return { answer: res?.parsed_output as z.infer<typeof Answer> | null, cost, photosOk: photos.map(Boolean) };
}

// --- the code guards and his rules: the answer -> the card ----------------------------

// ⚠️ ETHAN'S BLANK-ROW RULES (2026-11-30), applied here, never by the model.
//   "auto"   written with no card     "card"  a suggestion for the store to approve
//   "manual" the store must fill it   (Serial / IMEI / Password never become N/A
//            unless the item plainly has none)
function planBlank(field: string, ans: any, hidden: string, ok: (n: number) => boolean) {
  const v = ans && String(ans.value || "").trim() && ok(ans.photo) ? String(ans.value).trim() : "";
  const fromPhoto = v ? { mode: "photo", value: v, photo: ans.photo, seen: ans.seen } : null;
  if (/warranty|applecare/i.test(field)) return fromPhoto ? { field, ...fromPhoto } : { field, mode: "auto", value: "N/A" };
  if (/storage( type)? ?2|secondary/i.test(field)) return fromPhoto ? { field, ...fromPhoto } : { field, mode: "auto", value: "N/A" };
  if (/^upc$|fcc/i.test(field)) return fromPhoto ? { field, ...fromPhoto } : { field, mode: "auto", value: "N/A" };
  if (/serial|imei|password/i.test(field)) {
    if (fromPhoto) return { field, ...fromPhoto };
    if (ans && ans.has_none) return { field, mode: "hasnone", value: "N/A", note: ans.seen };
    return { field, mode: "manual", note: field + " isn't shown in the photos — find it on the item." };
  }
  if (fromPhoto) return { field, ...fromPhoto };
  if (hidden) return { field, mode: "hidden", value: hidden, source: "this listing’s own hidden fields" };
  if (ans && ans.has_none) return { field, mode: "hasnone", value: "N/A", note: ans.seen };
  return { field, mode: "manual", note: "Nothing to suggest — type it from the item." };
}

// ⚠️ A BAD IMEI MAKES A CELLULAR WATCH OR TABLET WI-FI ONLY (Ethan, 2026-12-05, LEE
// MO01-6366A-E2 Galaxy Watch6 SM-R935U: the caseback reads LTE and prints an IMEI, the
// store listed it "WiFi Only" because "the device IMEI is not good" — "Yes, Wi-Fi
// Only"). The photo is right about the hardware; PayMore sells a unit whose cellular
// side cannot be activated as Wi-Fi Only. So when the LISTING ITSELF says the IMEI is
// bad (Functionality text, by code), a Wi-Fi-Only -> LTE/Cellular correction is
// dropped. Stated only: if the listing does not say it, the finding stands and the
// store adds the line to the Functionality text instead.
const BAD_IMEI = /\b(?:bad|blacklisted|blocked|unclean|financed)\s+imei\b|\bnot\s+(?:a\s+)?(?:clean|good)\s+imei\b|\bimei\b[^.\n]{0,30}\b(?:bad|blacklisted|blocked|not\s+(?:clean|good))\b/i;
const wifiToCellular = (says: string, shows: string) => /wi-?\s?fi/i.test(says) && /\b(?:lte|cellular|[345]g)\b/i.test(shows);

function toFindings(l: Listing, a: z.infer<typeof Answer> | null, photosOk: boolean[]) {
  const ok = (k: number) => Number.isInteger(k) && k >= 1 && k <= photosOk.length && photosOk[k - 1];
  const fs = facts(l), le = listEntries(l.mfs);
  const badImei = BAD_IMEI.test(condText(l.html, "Functionality") || "");
  const out: any = { wrong: [], blanks: [], auto: [], cond: [], items: [], self: [], relist: null, dropped: [] };
  // Hand-made listings (no PayMore spec table: the PayMore Certified cables,
  // the bargain bins) are not PayMore's template — nothing here applies.
  if (!collOf(l).coll) return out;

  // WRONG — "where" is worked out HERE (photo test 1 missed the title and a
  // wrong spec cell when the model was trusted with it): every place that
  // states the field and does not say what the photo shows, plus the title
  // when it holds one of those wrong values.
  for (const w of a?.wrong || []) {
    const isTitle = fid(w.field) === "title", f = fs.find(x => fid(x.name) === fid(w.field));
    // ⚠️ WHOLE WORDS, NOT LETTERS. "Alpha A7 II" already says "Sony Alpha A7 II"
    // (a brand added in front), but CX1500CN does NOT say CX1500CNA — a part
    // number one letter short is a different part (LEE Chromebook, 2026-11-30).
    const same = (v: string) => sameWords(v, w.photo_shows);
    const why = !ok(w.photo) ? "photo number not a loaded photo" : !String(w.seen || "").trim() ? "no quoted sighting"
      : squash(w.listing_says) === squash(w.photo_shows) ? "same value written differently"
      : /\(|\b(lighter|darker|ish)\b/i.test(w.photo_shows) ? "a description, not a value"
      : badImei && wifiToCellular(String(w.listing_says), String(w.photo_shows)) ? "the listing says the IMEI is bad, so Wi-Fi Only is right"
      // Photo test 3, the Nacon: a Title finding that replaces the WHOLE title.
      : isTitle && squash(w.listing_says).length >= squash(l.title).length * 0.6 ? "replaces the whole title"
      : isTitle && !squash(l.title).includes(squash(w.listing_says)) ? "the title does not say that"
      : /^custom pc$/i.test(String(w.listing_says).trim()) ? "Custom PC is the house word"
      : !isTitle && !f ? "the listing has no such field"
      : out.wrong.some((k: any) => fid(k.field) === fid(w.field)) ? "said twice" : "";
    if (why) { out.dropped.push({ ...w, why }); continue; }
    const at = isTitle ? [] : f!.at.filter(x => !same(x.value));
    const where = at.map(x => x.where), was = [...new Set(at.map(x => x.value))];
    if (isTitle) was.push(w.listing_says);
    if (was.some(v => squash(l.title).includes(squash(v)))) where.unshift("title");
    if (!where.length) { out.dropped.push({ ...w, why: "every place already says it" }); continue; }
    out.wrong.push({ field: isTitle ? "Title" : f!.name, was, now: w.photo_shows.trim(), where: [...new Set(where)], photo: w.photo, seen: w.seen });
  }

  // SELF — places that disagree with each other, that the photos did not
  // settle: the store picks the one on the item. Free; identifiers and prose
  // are skipped (SKIP) and list-like fields compare as word sets.
  for (const f of fs) {
    if (out.wrong.some((w: any) => fid(w.field) === fid(f.name))) continue;
    const vals: { where: string; value: string }[] = [];
    for (const x of f.at) if (!vals.some(v => sameVal(f.name, v.value, x.value))) vals.push(x);
    if (vals.length < 2) continue;
    // Title Case, the way the rest of the site labels things (Ethan, 2026-11-30).
    const PLACE: Record<string, string> = { spec: "Spec Table", filter_attributes: "Filter List", title_attributes: "Title List", other_attributes: "Other List" };
    const picks: [string, string][] = vals.map(v => [PLACE[v.where] || v.where, v.value]);
    out.self.push({ field: f.name, picks });
  }

  // BLANKS — his rules.
  const hiddenOf = (field: string) => (le.find(e => fid(e.key) === fid(field) && e.value.trim()) || { value: "" }).value.trim();
  for (const field of blankRows(l)) {
    const plan: any = planBlank(field, (a?.blanks || []).find(b => fid(b.field) === fid(field)), hiddenOf(field), ok);
    if (plan.mode === "auto") out.auto.push([field, plan.value]); else out.blanks.push(plan);
  }

  // COND — a missing condition section (free). Trading cards are never tested.
  const { coll, sub } = collOf(l);
  const cos = condText(l.html, "Cosmetic"), fun = condText(l.html, "Functionality");
  if (!cos || cos.length <= 15) out.cond.push("Cosmetic Condition");
  if ((!fun || fun.length <= 15) && !/tcg|trading card/i.test(coll + " " + sub)) out.cond.push("Functionality Condition");
  // A Functionality text that says it does not power on AND that it is fully functional is
  // put to the store as a text to settle (Ethan, 2026-12-05, LEE Peavey MO01-6404A-E10). Free,
  // by code; it is a POS fix like a missing section, so it rides the same row and the same
  // re-check. The title tool stays silent on it and follows the store's answer.
  else { const clash = functionalityContradicts(fun); if (clash) out.cond.push("Functionality Condition contradicts itself: \"" + clash + "\""); }
  // The photos against a power / battery claim (see powerClaim). Only a code-checked answer
  // counts: a photo number that was loaded and a quoted sighting. It rides the same POS row;
  // the re-check closes it once the Functionality text has been reworded (compared by hash).
  const pw = a?.power, claim = powerClaim(l);
  if (claim && pw?.runs_without_power && ok(pw.photo) && String(pw.seen || "").trim()) {
    out.cond.push(`Functionality Condition contradicts the photos: \"${claim.slice(0, 160)}\" — but photo ${pw.photo} shows ${String(pw.seen).trim()}`);
    out.claimHash = factsTextHash(String(fun || ""));
  }

  // ⚠️ A QUANTITY LISTING SELLS ONE AT A TIME, so its details match the TITLE (Ethan, 2026-12-05,
  // OVL Logitech controller: SKU …QTY3, title one controller, INCLUDED said "Lot of 3x …" and the
  // photos showed one — "saying lot somewhere when it is not a lot is confusing"). Free, by code:
  // the SKU's QTYn is the signal; lot wording in INCLUDED (or the title-less fields) against a
  // title that is not a lot rides the same POS row as a missing section and clears on re-check.
  if (/(?:^|-)QTY\d*(?:-|$)/i.test(String(l.sku || "")) && !/\blot\b|\b\d+\s*x\b|\bx\s*\d+\b|\bset of\b|\bpair\b/i.test(l.title)) {
    const lotty = included(l).find(i => /\blot\s+of\b|\b\d+\s*x\b|\bx\s*\d+\b/i.test(i));
    if (lotty) out.cond.push(`Included says "${lotty.slice(0, 80)}" but this is a quantity listing — it sells one at a time. Change Included to match the title`);
  }

  // ITEMS — a removal must name something listed; an addition must not be.
  const inc = included(l), inList = (x: string) => inc.some(i => squash(i).includes(squash(x)) || squash(x).includes(squash(i)));
  for (const it of a?.included || []) {
    const why = !ok(it.photo) ? "photo number not a loaded photo" : it.change === "remove" && !inList(it.item) ? "not on the list"
      : it.change === "add" && inList(it.item) ? "already listed" : "";
    if (why) out.dropped.push({ ...it, why }); else out.items.push({ item: it.item.trim(), move: it.change, photo: it.photo, seen: it.seen });
  }

  // RELIST — a name on his list, and a genuinely different kind of collection.
  const belongs = a?.collection?.belongs ? TARGET_COLLECTIONS.find(c => fid(c) === fid(a.collection.belongs)) : null;
  if (belongs && coll && !collMatch(belongs, coll) && !collMatch(belongs, sub)
      && !(fid(belongs) === "generalother")) {
    out.relist = { from: [coll, sub], to: [belongs], why: a!.collection.why };
  }
  return out;
}
const rowCount = (f: any) => (f.wrong?.length || 0) + (f.blanks?.length || 0) + (f.cond?.length || 0) + (f.items?.length || 0) + (f.self?.length || 0);
// Blank rows that are housekeeping, not a lister's miss (Ethan, 2026-12-02: a
// UPC or FCC ID read off the photos must be put in, but "I'm good with the no
// flag"). Warranty and a second drive follow the same rule they do for N/A.
const NO_FLAG_BLANK = /^upc$|fcc|warranty|applecare|storage( type)? ?2|secondary/i;
const flagBlank = (b: any) => !NO_FLAG_BLANK.test(String(b?.field || ""));
// Does this card count against the lister at all?
const flagWorthy = (f: any) => (f.wrong?.length || 0) + (f.blanks || []).filter(flagBlank).length + (f.cond?.length || 0)
  + (f.items?.length || 0) + (f.self?.length || 0) > 0;
// Is the row behind a Save key (w0, b2, c0, i1, s0) one that counts?
const keyFlags = (f: any, k: string) => k[0] !== "b" || flagBlank((f.blanks || [])[Number(k.slice(1))]);

// --- writing it to Shopify ---------------------------------------------------------------

// ⚠️ EVERY WRITE IS PLANNED AGAINST THE LISTING AS IT IS NOW, read fresh at Save
// — another tool may have changed the title since the check ran. A wrong value
// the title no longer holds is left alone and reported, never forced in.
type Plan = { title?: string; html?: string; mf: Mf[]; did: string[]; skipped: string[] };
function setCell(html: string, field: string, value: string): { html: string; hit: boolean } {
  const cells = specCells(html).filter(c => fid(c.key) === fid(field));
  if (!cells.length) return { html, hit: false };
  let out = html;
  for (const c of [...cells].reverse()) {
    const inner = out.slice(c.start, c.end);
    // PayMore's red note <div> under the value is kept as it was.
    const note = (inner.match(/<div style="color:red; font-weight: bold;">[\s\S]*?<\/div>/i) || [""])[0];
    out = out.slice(0, c.start) + `\n                          ${escHtml(value)}\n\n                          ${note}\n                        ` + out.slice(c.end);
  }
  return { html: out, hit: true };
}
function setField(l: Listing, plan: Plan, html: string, field: string, value: string): string {
  const cell = setCell(html, field, value);
  html = cell.html;
  const touched: string[] = cell.hit ? ["spec table"] : [];
  for (const key of LISTS) {
    const m = plan.mf.find(x => x.key === key) || mfOf(l, key);
    if (!m) continue;
    let arr: any[]; try { arr = JSON.parse(m.value); } catch { continue; }
    let hit = false;
    for (const e of arr) if (e && fid(e.key) === fid(field) && String(e.value) !== value) { e.value = value; hit = true; }
    if (hit) { upsertMf(plan, { ...m, value: JSON.stringify(arr) }); touched.push(key.replace("_attributes", " list")); }
  }
  // The field's own metafield, when PayMore made one ("FCC ID" <-> custom.fcc_id).
  // Where PayMore's metafield name is not the row's name: "Serial#" is custom.serial_number.
  const MF_ALIAS: Record<string, string> = { serial: "serialnumber", serialnumber: "serialnumber", manufacturewarranty: "manufacturerwarranty", mfgwarranty: "manufacturerwarranty" };
  const want = MF_ALIAS[fid(field)] || fid(field);
  const own = l.mfs.find(m => m.namespace === "custom" && !LISTS.includes(m.key) && fid(m.key) === want);
  if (own && own.value !== value) { upsertMf(plan, { ...own, value }); touched.push(own.key); }
  plan.did.push(`${field} = "${value}"` + (touched.length ? ` (${touched.join(", ")})` : " — not found anywhere on the listing"));
  if (!touched.length) plan.skipped.push(field);
  return html;
}
function upsertMf(plan: Plan, m: Mf) { const i = plan.mf.findIndex(x => x.key === m.key && x.namespace === m.namespace); if (i >= 0) plan.mf[i] = m; else plan.mf.push(m); }
// The title also prints twice in the description: the heading and the first
// Items Included line. Both follow it.
function swapTitleInHtml(html: string, from: string, to: string) {
  return html.split(escHtml(from)).join(escHtml(to)).split(from).join(escHtml(to));
}
// "Items included in this sale": the title line, then one line per item, or the
// red "Sorry, no box or anything else included" when there are none.
function rewriteItems(html: string, title: string, items: string[]): string {
  const box = /(Items included in this sale:[\s\S]*?<div\b[^>]*>)([\s\S]*?)(<\/div>\s*<p>)/i.exec(html);
  if (!box) return html;
  const first = (box[2].match(/^\s*<span><div>[\s\S]*?<\/div><\/span>/i) || [`<span><div>${escHtml(title)}</div></span>`])[0].trim();
  const lines = items.length ? items.map(i => `<span><div>${escHtml(i)}</div></span>`).join("")
    : `<span style="color: red"><div><b>Sorry, no box or anything else included</b></div></span>`;
  return html.slice(0, box.index) + box[1] + "\n                " + first + lines + "\n              " + html.slice(box.index + box[1].length + box[2].length);
}
function setCondition(html: string, name: "Cosmetic" | "Functionality", text: string): string {
  const para = `<p>${escHtml(text)}</p>`;
  const i = html.search(new RegExp(name + " condition:", "i"));
  if (i >= 0) {
    const close = html.indexOf("</h2>", i);
    const rest = html.slice(close + 5), end = rest.search(/<h2|<br>|<\/div>\s*$/i);
    return html.slice(0, close + 5) + "\n                      " + para + "\n                      " + rest.slice(end >= 0 ? end : 0);
  }
  const section = `\n    <h2>\n                      <span style="color: #64bc46;">\n                        ${name} condition:\n                      </span>\n                      </h2>\n                      ${para}\n                      <br>\n`;
  // After the cosmetic section when adding Functionality, else at the end of
  // PayMore's own block.
  if (name === "Functionality") {
    const c = html.search(/Cosmetic condition:/i);
    if (c >= 0) { const br = html.indexOf("<br>", html.indexOf("</p>", c)); if (br >= 0) return html.slice(0, br + 4) + section + html.slice(br + 4); }
  }
  const auto = html.indexOf('<div class="shopify-auto">');
  if (auto >= 0) { const last = html.lastIndexOf("</div>"); const prev = html.lastIndexOf("</div>", last - 1); if (prev > auto) return html.slice(0, prev) + section + html.slice(prev); }
  return html + section;
}

// decisions.rows: { w0: {action:"apply", value}, b1: {action:"not_wrong", note}, s0: {action:"apply", value} ... }
function planSave(l: Listing, f: any, rowsIn: Record<string, any>, auto: boolean): Plan | string {
  const plan: Plan = { mf: [], did: [], skipped: [] };
  let html = l.html, title = l.title;
  const val = (k: string, d?: string) => String((rowsIn[k] && rowsIn[k].value != null) ? rowsIn[k].value : (d ?? "")).trim();
  const act = (k: string) => rowsIn[k]?.action;
  // Every row needs an answer; Not Wrong needs a note; must-fill rows need a value.
  if (!auto) {
    const need: string[] = [];
    (f.wrong || []).forEach((w: any, i: number) => { const a = act("w" + i); if (a === "not_wrong" ? !String(rowsIn["w" + i]?.note || "").trim() : a !== "apply" || !val("w" + i, w.now)) need.push(w.field); });
    (f.blanks || []).forEach((b: any, i: number) => { const a = act("b" + i); const must = ["manual", "choices"].includes(b.mode);
      if (a === "not_wrong" ? (must || !String(rowsIn["b" + i]?.note || "").trim()) : a !== "apply" || !val("b" + i, b.value)) need.push(b.field); });
    (f.items || []).forEach((it: any, i: number) => { const a = act("i" + i); if (a === "not_wrong" ? !String(rowsIn["i" + i]?.note || "").trim() : a !== "apply") need.push(it.item); });
    (f.self || []).forEach((s: any, i: number) => { if (act("s" + i) !== "apply" || !val("s" + i)) need.push(s.field); });
    if (need.length) return `Still needs an answer: ${need.join(", ")}.`;
  }
  // Title first: its wrong words, swapped in the title and the description.
  const titleRows = (f.wrong || []).map((w: any, i: number) => ({ w, i })).filter(({ w, i }: any) => act("w" + i) === "apply" && w.where.includes("title"));
  for (const { w, i } of titleRows) for (const v of w.was) if (title.includes(v)) title = title.split(v).join(val("w" + i, w.now));
    else plan.skipped.push(`title no longer says "${v}"`);
  if (title !== l.title) { html = swapTitleInHtml(html, l.title, title); plan.title = title; plan.did.push(`Title = "${title}"`); }
  (f.wrong || []).forEach((w: any, i: number) => { if (act("w" + i) === "apply" && fid(w.field) !== "title") html = setField(l, plan, html, w.field, val("w" + i, w.now)); });
  (f.self || []).forEach((s: any, i: number) => { if (act("s" + i) === "apply") html = setField(l, plan, html, s.field, val("s" + i)); });
  (f.blanks || []).forEach((b: any, i: number) => { if (act("b" + i) === "apply") html = setField(l, plan, html, b.field, val("b" + i, b.value)); });
  (f.auto || []).forEach((a: any) => { if (auto) html = setField(l, plan, html, a[0], a[1]); });
  // A missing condition is fixed in PayMore's POS, never here — it is re-graded.
  if ((f.cond || []).length) plan.did.push(`Fix in PayMore's POS: ${f.cond.join(", ")} — rechecked once it shows on the listing`);
  const adds = (f.items || []).filter((it: any, i: number) => act("i" + i) === "apply");
  if (adds.length) {
    let inc = included(l), not = notIncluded(l);
    for (const it of adds) {
      const same = (x: string) => squash(x).includes(squash(it.item)) || squash(it.item).includes(squash(x));
      if (it.move === "add") { if (!inc.some(same)) inc.push(it.item); not = not.filter(x => !same(x)); }
      else { inc = inc.filter(x => !same(x)); if (!not.some(same)) not.push(it.item); }
    }
    const fmt = (old: string | undefined, list: string[]) => String(old || "").trim().startsWith("[") ? JSON.stringify(list) : list.join(", ");
    upsertMf(plan, { namespace: "custom", key: "whats_include", type: mfOf(l, "whats_include")?.type || "single_line_text_field", value: fmt(mfOf(l, "whats_include")?.value, inc) });
    if (not.length || mfOf(l, "not_included")) upsertMf(plan, { namespace: "custom", key: "not_included", type: mfOf(l, "not_included")?.type || "single_line_text_field", value: fmt(mfOf(l, "not_included")?.value, not) });
    html = rewriteItems(html, title, inc);
    plan.did.push(`Items Included = ${inc.join(", ") || "(none)"}` + (not.length ? `; Not Included = ${not.join(", ")}` : ""));
  }
  if (html !== l.html) plan.html = html;
  return plan;
}
async function writePlan(shop: string, token: string, id: string, plan: Plan) {
  if (plan.title || plan.html) {
    const d = await gql(shop, token, `mutation($input: ProductInput!) { productUpdate(input: $input) { product { id } userErrors { field message } } }`,
      { input: { id, ...(plan.title ? { title: plan.title } : {}), ...(plan.html ? { descriptionHtml: plan.html } : {}) } });
    const ue = d?.productUpdate?.userErrors || [];
    if (ue.length) throw new Error("Shopify refused the change: " + ue.map((e: any) => e.message).join("; "));
  }
  if (plan.mf.length) {
    const d = await gql(shop, token, `mutation($mf: [MetafieldsSetInput!]!) { metafieldsSet(metafields: $mf) { userErrors { field message } } }`,
      { mf: plan.mf.map(m => ({ ownerId: id, namespace: m.namespace, key: m.key, type: m.type, value: m.value })) });
    const ue = d?.metafieldsSet?.userErrors || [];
    if (ue.length) throw new Error("Shopify refused a field: " + ue.map((e: any) => e.message).join("; "));
  }
}

async function addFlag(store: string, pid: string, source: string, lister: string | null, createdAt: string) {
  await sb("listing_flags?on_conflict=store_code,product_id,source", {
    method: "POST", headers: { Prefer: "resolution=merge-duplicates,return=minimal" },
    body: JSON.stringify({ week: ctMonday(createdAt || new Date()), store_code: store, product_id: pid, lister_tag: lister, source, dismissed: false }) });
}
// Not Wrong un-counts a flag; a Send Back counts it again. Never deletes the row.
async function setFlagDismissed(store: string, pid: string, dismissed: boolean) {
  await sb(`listing_flags?store_code=eq.${store}&product_id=eq.${enc(pid)}&source=in.(details,relist)`, {
    method: "PATCH", headers: { Prefer: "return=minimal" }, body: JSON.stringify({ dismissed }) });
}
// ⚠️ A REASON IS A SENTENCE (Ethan, 2026-12-02): a Not Wrong reading "ACCURATE"
// can't be checked, so it can't change a rule. Same test in every tool.
function reasonProblem(s: unknown): string | null {
  const t = String(s || "").trim();
  const words = t.split(/\s+/).filter(w => /[a-z0-9]/i.test(w));
  return t.length < 15 || words.length < 3
    ? "Write a real reason — a short sentence (3 words or more) saying what the photo or the item shows. One-word answers like “Accurate” can’t be checked." : null;
}
const NOT_A_PERSON = /^(ebay|inv|market|pickuponly|pendingoffer|b2b|rcy|new|used|sale|read|no|yes|local|shipped|hold|checkout)$/i;
const listerTag = (tags: string[]) => tags.find(t => /^[A-Z][a-z]*[A-Z][A-Za-z]+$/.test(t) && !NOT_A_PERSON.test(t)) || null;

// --- checking listings ----------------------------------------------------------------

async function check(store: string, ids: string[], opts: { test?: boolean; dry?: boolean; autofill?: boolean; backfill?: boolean } = {}) {
  const apiKey = Deno.env.get("ANTHROPIC_API_KEY");
  if (!apiKey) throw new Error("ANTHROPIC_API_KEY is not set");
  const client = new Anthropic({ apiKey });
  const { shop, token } = await shopFor(store);
  let spent = 0;
  const results: any[] = [];
  const one = async (id: string) => {
    try {
      const l = await readListing(shop, token, id);
      if (!l) return results.push({ id, error: "not found" });
      // ⚠️ NOTHING TO READ IS NOT "NOTHING WRONG" (WSP test run, 2026-11-30: six
      // CheckOut Program items — POS stock with no photos and no description —
      // came back "clean"). A listing with no photos, or no PayMore spec table,
      // is reported as skipped and never saved.
      if (!l.photos.length || !collOf(l).coll) return results.push({ id: l.id, sku: l.sku, title: l.title, kind: "skipped",
        why: !l.photos.length ? "no photos" : "not a PayMore listing (no spec table)" });
      // Listing Facts (docs/plans/listing-facts.md): what the Functionality text says, free.
      if (!opts.dry && !opts.test) await saveFunctionalityFacts(store, l.id, condText(l.html, "Functionality"));
      const { answer, cost, photosOk } = await ask(client, l);
      spent += cost;
      if (!opts.dry && !opts.test && answer) await savePhotoReads(store, l.id, photoReadFacts(answer.wrong, photosOk, factsTextHash(l.title)));
      const f = toFindings(l, answer, photosOk);
      const kind = f.relist ? "relist" : rowCount(f) ? "details" : "clean";
      const row = { store_code: store, product_id: l.id, sku: l.sku, title: l.title, price: l.price, kind,
        status: kind === "clean" ? "clean" : "open", findings: f, lister_tag: listerTag(l.tags), test: !!opts.test, backfill: !!opts.backfill,
        stamp: JSON.stringify([l.title, l.photos.map(p => p.split("?")[0])]).slice(0, 2000), model: MODEL,
        cost_usd: Math.round(cost * 1e5) / 1e5, checked_at: new Date().toISOString(),
        decisions: null, note: null, decided_by: null, decided_at: null, triaged_at: null, triaged_by: null };
      if (!opts.dry) {
        await sb("listing_details?on_conflict=store_code,product_id", { method: "POST",
          headers: { Prefer: "resolution=merge-duplicates,return=minimal" }, body: JSON.stringify(row) });
        // The flag, now — not when (or if) the store answers. See the header.
        // ⚠️ NEVER FOR THE BACKFILL (0226, Ethan 2026-12-02: "no flags on these
        // since these are way in the past") — those cards are the DM's alone.
        if (!opts.test && !opts.backfill && (kind === "relist" || (kind === "details" && flagWorthy(f))))
          await addFlag(store, l.id, kind === "relist" ? "relist" : "details", row.lister_tag, l.createdAt);
        // ⚠️ THE AUTOMATIC N/As ARE WRITTEN WITH NO CARD (his rule), on real
        // rows only, and only while DETAILS_AUTOFILL_ON=1.
        if (opts.autofill && !opts.test && f.auto.length) {
          const plan = planSave(l, { auto: f.auto }, {}, true);
          if (typeof plan !== "string" && (plan.html || plan.mf.length)) await writePlan(shop, token, l.id, plan);
        }
      }
      results.push({ id: l.id, sku: l.sku, title: l.title, kind, rows: rowCount(f), auto: f.auto.length, cost: row.cost_usd, ...(opts.dry ? { findings: f, power: answer?.power ?? null, claim: powerClaim(l) || null } : {}) });
    } catch (e) { results.push({ id, error: String((e as Error).message || e).slice(0, 300) }); }
  };
  for (let i = 0; i < ids.length; i += CONCURRENCY) await Promise.all(ids.slice(i, i + CONCURRENCY).map(one));
  if (ids.length && !opts.dry) {
    await sb("ai_usage_log", { method: "POST", headers: { Prefer: "return=minimal" }, body: JSON.stringify({
      tool: opts.test ? "listing-details:test" : opts.backfill ? "listing-details:backfill" : "listing-details", store_code: store, model: MODEL, effort: EFFORT,
      batches: 1, items: ids.length, input_tokens: 0, output_tokens: 0, cost_usd: Math.round(spent * 1e4) / 1e4 }) }).catch(() => {});
  }
  return { store, checked: results.length, cost_usd: Math.round(spent * 1e4) / 1e4, results };
}

// New listings since go-live, on sale (in stock; on the online store or eBay —
// the title queue's rule), never checked. Newest first.
async function candidates(store: string): Promise<string[]> {
  // Go-live date (YYYY-MM-DD, set with DETAILS_ON); two days back if unset, so a
  // 3:30am run still sees yesterday's listings.
  const since = Deno.env.get("DETAILS_SINCE") || ctDay(new Date(Date.now() - 2 * 864e5));
  const cat = await rows(`ebay_catalog?store_code=eq.${store}&quantity=gt.0&product_created_at=gte.${enc(since)}`
    + `&select=product_id,sku,online_published&order=product_created_at.desc&limit=500`);
  if (!cat.length) return [];
  const live = new Set((await allRows(`ebay_live?store_code=eq.${store}&select=sku&order=sku`)).map((r: any) => r.sku));
  const done = new Set((await allRows(`listing_details?store_code=eq.${store}&select=product_id&order=product_id`)).map((r: any) => r.product_id));
  return [...new Set(cat.filter((c: any) => (c.online_published || live.has(c.sku)) && !done.has(c.product_id)).map((c: any) => c.product_id as string))].slice(0, RUN_MAX);
}

// Re-lists the store says are done close once the old listing is off sale;
// open cards whose listing sold or ended close too (nothing left to fix).
async function settle() {
  const open = await allRows(`listing_details?status=in.(open,waiting,fixed)&test=is.false&select=store_code,product_id,status,kind,lister_tag&order=store_code,product_id`);
  let closed = 0;
  for (const st of STORES) {
    const mine = open.filter((r: any) => r.store_code === st);
    if (!mine.length) continue;
    // Paged: LEE alone holds more than 1,000 in-stock rows, and a short read
    // here closes real cards as "sold".
    const cat = await allRows(`ebay_catalog?store_code=eq.${st}&quantity=gt.0&select=product_id&order=sku`);
    if (!cat.length) continue;   // a failed or empty read never closes a store's cards
    const onSale = new Set(cat.map((c: any) => c.product_id));
    for (const r of mine) {
      if (onSale.has(r.product_id)) continue;
      await sb(`listing_details?store_code=eq.${st}&product_id=eq.${enc(r.product_id)}`, { method: "PATCH",
        body: JSON.stringify({ status: "done", decided_at: new Date().toISOString(),
          decided_by: r.status === "waiting" ? "Re-listed (old listing gone)" : "Sold or ended before it was fixed" }) });
      if (r.status === "waiting") await addFlag(st, r.product_id, "relist", r.lister_tag, new Date().toISOString());
      closed++;
    }
  }
  return { closed };
}

// The re-grade of manual fixes: every card in Being Rechecked has its listing
// read again (free — code only). A condition that now shows closes the card
// (a flag: it was missing when listed); one still missing sends it back.
async function recheck() {
  const fixed = await rows(`listing_details?status=eq.fixed&select=*&limit=500`);
  let done = 0, back = 0;
  const shops = new Map<string, { shop: string; token: string }>();
  for (const r of fixed) {
    try {
      if (!shops.has(r.store_code)) shops.set(r.store_code, await shopFor(r.store_code));
      const { shop, token } = shops.get(r.store_code)!;
      const l = await readListing(shop, token, r.product_id);
      if (!l) continue;   // gone: settle closes it
      const still = (r.findings?.cond || []).filter((c: string) => {
        // The quantity-listing lot wording is settled when INCLUDED no longer carries it.
        if (/^Included says/.test(c)) return included(l).some(i => /\blot\s+of\b|\b\d+\s*x\b|\bx\s*\d+\b/i.test(i));
        const t = condText(l.html, /cosmetic/i.test(c) ? "Cosmetic" : "Functionality");
        return !t || t.length <= 15 || (/contradicts itself/i.test(c) && !!functionalityContradicts(t))
          || (/contradicts the photos/i.test(c) && !!r.findings?.claimHash && factsTextHash(t) === r.findings.claimHash);
      });
      const at = new Date().toISOString();
      if (!still.length) {
        await sb(`listing_details?store_code=eq.${r.store_code}&product_id=eq.${enc(r.product_id)}`, { method: "PATCH",
          body: JSON.stringify({ status: "done", decisions: { ...(r.decisions || {}), rechecked: at, returned: null } }) });
        if (!r.test) await addFlag(r.store_code, r.product_id, "details", r.lister_tag, l.createdAt);
        done++;
      } else {
        await sb(`listing_details?store_code=eq.${r.store_code}&product_id=eq.${enc(r.product_id)}`, { method: "PATCH",
          body: JSON.stringify({ status: "open", findings: { ...r.findings, wrong: [], blanks: [], items: [], self: [] },
            decisions: { ...(r.decisions || {}), rechecked: at, returned: `Rechecked — still missing on the listing: ${still.join(", ")}. Fix it in PayMore's POS.` } }) });
        back++;
      }
    } catch (e) { console.error("recheck", r.store_code, r.product_id, String(e)); }
  }
  return { checked: fixed.length, done, back };
}

// --- Listing Health Notes: the Not Wrong notes ------------------------------------------


// The listing's photos as they are now, for a note on Listing Health Notes
// (Ethan, 2026-12-01: "I need to see more information on these notes to know
// if what the user said is actually correct"). Small and large, in order, so
// "photo 4" in a note can be looked at. Best-effort: a failure shows no photos.
async function notePhotos(store: string, ids: string[]): Promise<Map<string, { thumb: string; url: string }[]>> {
  const out = new Map<string, { thumb: string; url: string }[]>();
  if (!ids.length) return out;
  try {
    const { shop, token } = await shopFor(store);
    for (let i = 0; i < ids.length; i += 25) {
      const d = await gql(shop, token, `query($ids: [ID!]!) { nodes(ids: $ids) { ... on Product { id
          media(first: 30) { nodes { ... on MediaImage { image {
            thumb: url(transform: { maxWidth: 240, maxHeight: 240 })
            big: url(transform: { maxWidth: 1200, maxHeight: 1200 }) } } } } } } }`, { ids: ids.slice(i, i + 25) });
      for (const p of (d?.nodes || []).filter(Boolean)) {
        out.set(p.id, (p.media?.nodes || []).filter((n: any) => n?.image).map((n: any) => ({ thumb: n.image.thumb, url: n.image.big })));
      }
    }
  } catch (_) { /* no photos rather than no notes */ }
  return out;
}

async function feedback(days: number) {
  const since = new Date(Date.now() - days * 864e5).toISOString();
  const all = await rows(`listing_details?test=is.false&decided_at=gte.${since}&status=in.(done,dismissed)&select=*&order=decided_at.desc&limit=500`);
  const notes: any[] = [];
  for (const r of all) {
    const f = r.findings || {}, d = (r.decisions && r.decisions.rows) || {};
    const base = { store: r.store_code, sku: r.sku, title: r.title, productId: r.product_id, by: r.decided_by, at: r.decided_at, triaged: !!r.triaged_at };
    if (r.status === "dismissed") notes.push({ ...base, key: `${r.store_code}|${r.product_id}|all`, kind: r.kind === "relist" ? "relist" : "all", note: r.note,
      // ⚠️ EVERY ROW THE WHOLE-CARD ANSWER DROPPED, NOT JUST THE ONE THE STORE ARGUED WITH
      // (Ethan, 2026-12-05, the two BAL Blinks: the note said only "Belongs under Security
      // Cameras" while the card also held a 4K-vs-2K row and two What's Included rows, all
      // dropped with it — and the note, being all the DM reads, hid that). A whole-card
      // System Is Wrong applies nothing and starts no recheck, so the DM needs to see
      // everything that is still unfixed on the listing before clearing it.
      said: [...(f.relist ? [`Belongs under ${(f.relist.to || []).join(" › ")} (listed under ${(f.relist.from || []).filter(Boolean).join(" › ")})`] : []),
        ...(f.wrong || []).map((w: any) => `${w.field}: "${(w.was || [])[0]}" should be "${w.now}" — photo ${w.photo}, ${w.seen}`),
        ...(f.items || []).map((it: any) => `${it.move === "add" ? "Add" : "Remove"} ${it.item} — photo ${it.photo}, ${it.seen}`),
        ...(f.blanks || []).map((b: any) => `${b.field} is empty${b.value ? ` — should be "${b.value}"` : ""}`),
        ...(f.cond || []).map((c: string) => `Missing from the description: ${c}`)] });
    for (const [k, v] of Object.entries(d) as [string, any][]) {
      if (v?.action !== "not_wrong") continue;
      const i = Number(k.slice(1)), t = k[0];
      const said = t === "w" ? `${f.wrong[i]?.field}: "${f.wrong[i]?.was?.[0]}" should be "${f.wrong[i]?.now}" — photo ${f.wrong[i]?.photo}, ${f.wrong[i]?.seen}`
        : t === "i" ? `${f.items[i]?.move === "add" ? "Add" : "Remove"} ${f.items[i]?.item} — photo ${f.items[i]?.photo}, ${f.items[i]?.seen}`
        : t === "b" ? `${f.blanks[i]?.field} should be "${f.blanks[i]?.value}"` : k;
      notes.push({ ...base, key: `${r.store_code}|${r.product_id}|${k}`, kind: t === "w" ? "wrong" : t === "i" ? "items" : "blank", note: v.note, said: [said] });
    }
  }
  const waiting = notes.filter(n => !n.triaged && String(n.note || "").trim());
  for (const st of [...new Set(waiting.map(n => n.store))]) {
    const ph = await notePhotos(st, [...new Set(waiting.filter(n => n.store === st).map(n => n.productId))] as string[]);
    for (const n of waiting) if (n.store === st) n.photos = ph.get(n.productId) || [];
  }
  const label: Record<string, string> = { wrong: "Said A Detail Was Wrong", items: "Said What's Included Was Wrong", blank: "Suggested A Blank Row", all: "Whole Card Marked System Is Wrong", relist: "Said To Re-List" };
  const groups = Object.keys(label).map(k => ({ code: k, label: label[k], rows: waiting.filter(n => n.kind === k), n: waiting.filter(n => n.kind === k).length })).filter(g => g.n);
  const ask = waiting.length ? `The SPEEKSNET Details Check (listing-details) said these listings had wrong or missing details, and a store manager said it was wrong. For each: work out whether the check or the store is right, quote the evidence, and propose the rule change before changing anything.\n\n`
    + waiting.map(n => `- ${n.store} ${n.sku} "${n.title}"\n  We said: ${n.said.join(" | ")}\n  The store said: "${n.note}" (${n.by})`).join("\n") : "";
  return { total: waiting.length, groups, keys: waiting.map(n => n.key), ask,
           done: notes.filter(n => n.triaged).slice(0, 50).map(n => ({ sku: n.sku, note: n.note, takenAt: n.at, store: n.store, productId: n.productId })) };
}

// --- requests ----------------------------------------------------------------------------

async function handlePost(req: Request, scope: Scope) {
  const b = await req.json().catch(() => ({}));
  const store = String(b.store || "").toUpperCase(), pid = String(b.productId || "");
  if (b.action === "triaged") {
    if (!scope.corp || scope.test) return json({ error: "only the DM clears notes" }, 403);
    const keys: string[] = Array.isArray(b.keys) ? b.keys : [];
    // A key is store|product|row; the row's triage stamp is the whole card's.
    const pairs = [...new Set(keys.map(k => k.split("|").slice(0, 2).join("|")))];
    for (const p of pairs) { const [st, id] = p.split("|");
      await sb(`listing_details?store_code=eq.${st}&product_id=eq.${enc(id)}`, { method: "PATCH", body: JSON.stringify({ triaged_at: new Date().toISOString(), triaged_by: scope.name }) }); }
    return json({ ok: true, cleared: pairs.length });
  }
  if (!scope.stores.includes(store) || !pid) return json({ error: "not your store" }, 403);
  const r = (await rows(`listing_details?store_code=eq.${store}&product_id=eq.${enc(pid)}&select=*&limit=1`))?.[0];
  if (!r) return json({ error: "no Details card for that listing" }, 404);
  // Test PINs may only touch test rows; a real PIN may try a test row (it is a dry run).
  if (scope.test && !r.test) return json({ error: "test accounts cannot change real listings" }, 403);
  const stamp = { decided_by: scope.name, decided_at: new Date().toISOString() };
  const patch = (body: any) => sb(`listing_details?store_code=eq.${store}&product_id=eq.${enc(pid)}`, { method: "PATCH", body: JSON.stringify(body) });

  if (b.action === "reopen") {
    if (!scope.corp) return json({ error: "only the DM can reopen" }, 403);
    await patch({ status: "open", decisions: null, note: null, decided_by: null, decided_at: null, triaged_at: null });
    return json({ ok: true });
  }
  // ⚠️ SEND BACK IS FOR AN ANSWERED CARD. This guard used to sit above it and answer 409 "already
  // answered" to every send-back (Ethan, 2026-12-05, the two BAL Blinks: "Not Sent Back — this card
  // was already answered"): the branch below wants status done or dismissed, and this line refused
  // exactly those. Send-back has its own status check, so it skips this one.
  if (b.action !== "send-back" && !["open", "waiting"].includes(r.status)) return json({ error: r.status === "fixed" ? "this card is being rechecked" : "this card was already answered" }, 409);
  if (b.action === "not-wrong") {
    const note = String(b.note || "").trim();
    if (!note) return json({ error: "a note is required — it goes to Listing Health Notes" }, 400);
    const bad = reasonProblem(note);
    if (bad) return json({ error: bad }, 400);
    await patch({ status: "dismissed", note, ...stamp });
    if (!r.test) await setFlagDismissed(store, pid, true);
    return json({ ok: true, did: [`Marked System Is Wrong: "${note}" → Listing Health Notes`], dry: !!r.test });
  }
  if (b.action === "relisted") {
    if (r.kind !== "relist") return json({ error: "not a re-list card" }, 400);
    await patch({ status: "waiting", ...stamp });
    return json({ ok: true });
  }
  if (b.action === "save") {
    const rowsIn = (b.rows && typeof b.rows === "object") ? b.rows : {};
    for (const [k, v] of Object.entries(rowsIn) as [string, any][]) {
      if (v?.action !== "not_wrong") continue;
      const bad = reasonProblem(v.note);
      if (bad) return json({ error: bad }, 400);
    }
    const { shop, token } = await shopFor(store);
    const l = await readListing(shop, token, pid);
    if (!l) return json({ error: "the listing is gone from Shopify" }, 404);
    const plan = planSave(l, r.findings || {}, rowsIn, false);
    if (typeof plan === "string") return json({ error: plan }, 400);
    // ⚠️ A TEST ROW IS A DRY RUN: the exact writes, nothing written, no flag.
    if (!r.test) await writePlan(shop, token, pid, plan);
    const applied = Object.values(rowsIn).filter((v: any) => v?.action === "apply").length;
    // ⚠️ A MANUAL FIX IS RE-GRADED (Ethan, 2026-11-30: "All manual fixes need to
    // be sent in for re-grade like the photo fixes"): the card waits in Being
    // Rechecked until ?recheck=1 sees the condition on the listing.
    const manual = (r.findings?.cond || []).length > 0;
    await patch({ status: manual ? "fixed" : "done", decisions: { rows: rowsIn, did: plan.did, skipped: plan.skipped }, ...stamp });
    // Changed anything that counts → the flag stands (written at check time;
    // re-asserted for cards checked before 2026-12-02). Every counting row
    // answered Not Wrong → un-counted until the DM reads the notes.
    const countedFix = manual || Object.entries(rowsIn).some(([k, v]: any) => v?.action === "apply" && keyFlags(r.findings || {}, k));
    if (!r.test) {
      if (countedFix) await addFlag(store, pid, "details", r.lister_tag, l.createdAt);
      else await setFlagDismissed(store, pid, true);
    }
    return json({ ok: true, dry: !!r.test, recheck: manual, did: plan.did, skipped: plan.skipped,
                  notWrong: Object.entries(rowsIn).filter(([, v]: any) => v?.action === "not_wrong").map(([k, v]: any) => ({ row: k, note: v.note })) });
  }
  // SEND BACK, FROM A DETAILS NOTE (Ethan, 2026-12-02) — the store's Not Wrong
  // is overruled: the card reopens on the store's list carrying only the rows
  // sent back and the DM's note, and the flag counts again. The note leaves
  // Listing Health Notes (the card is open, not answered).
  if (b.action === "send-back") {
    if (!scope.corp || scope.test) return json({ error: "only the DM can send a note back" }, 403);
    const note = String(b.note || "").trim().slice(0, 500);
    if (!note) return json({ error: "say what still needs fixing — the store reads it on the card" }, 400);
    if (!["done", "dismissed"].includes(r.status)) return json({ error: "this card is not answered — nothing to send back" }, 409);
    const f = r.findings || {};
    let findings = f;
    const keys: string[] = (Array.isArray(b.keys) ? b.keys : []).map((k: any) => String(k).split("|").pop() || "");
    if (r.status === "done") {
      // Just the rows the store said were right; the rows it changed are done.
      const pick = (t: string, arr: any[]) => (arr || []).filter((_: any, i: number) => keys.includes(t + i));
      findings = { ...f, wrong: pick("w", f.wrong), blanks: pick("b", f.blanks), items: pick("i", f.items),
                   cond: [], self: [], auto: [] };
      if (!rowCount(findings)) return json({ error: "none of those rows were answered System Is Wrong" }, 400);
    }
    await patch({ status: "open", findings, note: null,
      decisions: { prev: r.decisions || null, prevNote: r.note || null, returned: note, returnedBy: scope.name, returnedAt: new Date().toISOString() },
      decided_by: null, decided_at: null, triaged_at: new Date().toISOString(), triaged_by: scope.name });
    if (!r.test) {
      const { shop, token } = await shopFor(store);
      const l = await readListing(shop, token, pid).catch(() => null);
      await addFlag(store, pid, r.kind === "relist" ? "relist" : "details", r.lister_tag, l?.createdAt || r.checked_at);
    }
    return json({ ok: true });
  }
  return json({ error: "unknown action" }, 400);
}

Deno.serve(async (req: Request) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: corsHeaders });
  try {
    const url = new URL(req.url);
    if (url.searchParams.get("run") === "1") {
      if (!secretOk(url)) return json({ error: "forbidden" }, 403);
      if (Deno.env.get("DETAILS_ON") !== "1") return json({ off: true, note: "The Details Check is off (DETAILS_ON is not 1) — nothing checked." });
      const store = (url.searchParams.get("store") || "").toUpperCase();
      if (!STORES.includes(store)) return json({ error: "pass ?store=" }, 400);
      return json(await check(store, await candidates(store), { autofill: Deno.env.get("DETAILS_AUTOFILL_ON") === "1" }));
    }
    if (url.searchParams.get("check") === "1") {
      if (!secretOk(url)) return json({ error: "forbidden" }, 403);
      const store = (url.searchParams.get("store") || "").toUpperCase();
      if (!STORES.includes(store)) return json({ error: "pass ?store=" }, 400);
      const ids = (url.searchParams.get("ids") || "").split(",").map(s => s.trim()).filter(Boolean).slice(0, 12)
        .map(s => s.startsWith("gid://") ? s : `gid://shopify/Product/${s}`);
      // &backfill=1 (0226): an OLD listing for the DM's December backfill — the
      // card shows only in his Full Listing Review and is never a flag. The
      // automatic N/As follow DETAILS_AUTOFILL_ON exactly as the nightly run.
      const backfill = url.searchParams.get("backfill") === "1";
      return json(await check(store, ids, { test: url.searchParams.get("test") === "1", dry: url.searchParams.get("dry") === "1",
        backfill, autofill: backfill && Deno.env.get("DETAILS_AUTOFILL_ON") === "1" }));
    }
    if (url.searchParams.get("recheck") === "1") {
      if (!secretOk(url)) return json({ error: "forbidden" }, 403);
      return json(await recheck());
    }
    if (url.searchParams.get("settle") === "1") {
      if (!secretOk(url)) return json({ error: "forbidden" }, 403);
      return json(await settle());
    }
    if (url.searchParams.get("peek") === "1") {
      if (!secretOk(url)) return json({ error: "forbidden" }, 403);
      const store = (url.searchParams.get("store") || "").toUpperCase(), id = url.searchParams.get("id") || "";
      const r = (await rows(`listing_details?store_code=eq.${store}&product_id=eq.${enc(id)}&select=*&limit=1`))?.[0];
      if (!r) return json({ error: "no row" }, 404);
      const { shop, token } = await shopFor(store);
      const l = await readListing(shop, token, id);
      if (!l) return json({ error: "gone" }, 404);
      const all: Record<string, any> = {};
      const f = r.findings || {};
      (f.wrong || []).forEach((_: any, i: number) => all["w" + i] = { action: "apply" });
      (f.blanks || []).forEach((b: any, i: number) => all["b" + i] = { action: "apply", value: b.value || "TEST" });
      (f.cond || []).forEach((_: any, i: number) => all["c" + i] = { action: "apply", value: "TEST TEXT" });
      (f.items || []).forEach((_: any, i: number) => all["i" + i] = { action: "apply" });
      (f.self || []).forEach((s: any, i: number) => all["s" + i] = { action: "apply", value: s.picks[0][1] });
      const plan = planSave(l, f, all, false);
      return json(typeof plan === "string" ? { error: plan } : { did: plan.did, skipped: plan.skipped, title: plan.title || null,
        mf: plan.mf.map(m => ({ key: m.key, value: m.value.slice(0, 300) })), htmlChanged: !!plan.html });
    }
    const scope = await scopeFor(req.headers.get("x-user-pin") || "");
    if (!scope) return json({ error: "not allowed" }, 401);
    if (req.method === "POST") return await handlePost(req, scope);
    const view = url.searchParams.get("view") || "";
    if (view === "feedback") {
      if (!scope.corp) return json({ error: "the DM's notes" }, 403);
      return json(await feedback(Math.min(Math.max(Number(url.searchParams.get("days") || 30), 1), 120)));
    }
    if (view === "counts") {
      const fb = scope.corp ? await feedback(30) : { total: 0 };
      return json({ noted: fb.total });
    }
    return json({ error: "unknown view" }, 400);
  } catch (e) {
    return json({ error: String((e as Error).message || e).slice(0, 500) }, 500);
  }
});

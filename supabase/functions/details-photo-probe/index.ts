// details-photo-probe — TEST ONLY. Reads; never writes.
//
// Ethan, 2026-11-30: before the photo side of the title tool is widened and
// built into Full Listing Review, prove it reads the pictures well enough to say
// whether BOTH our title AND the rest of the listing (the spec table and the
// lists PayMore's lister builds from) match the item in the photos. Condition is
// deliberately out of scope ("It's okay to not do the condition of the item").
//
// v2 (same day, after the design review) asks three more things in the SAME
// call, so they cost tokens, not a second look:
//   - BLANK spec rows: read a value off the photos where one is shown
//   - WHAT'S INCLUDED: listed but not in the photos, or in the photos but not
//     listed
//   - whether the item plainly HAS NONE of a blank identifier (a GPS-only watch
//     has no IMEI)
// and then applies Ethan's blank-row rules IN CODE (see planBlank), so what the
// stores would see can be read straight off the response.
//
// This is the Label Check (listing-titles, THE LABEL CHECK) with the question
// widened. Same model, effort, photo size and photo count as the Label Check,
// so the measured cost is what a live version would cost.
//
//   GET ?secret=<sync secret>&store=WSP&sku=MO02-5585A-R2R2
//
// Nothing is stored and nothing is written to Shopify — the live title tool is
// untouched.

import Anthropic from "npm:@anthropic-ai/sdk";
import { z } from "npm:zod";
import { zodOutputFormat } from "npm:@anthropic-ai/sdk/helpers/zod";

const SUPABASE_URL = Deno.env.get("SUPABASE_URL") || "";
const SERVICE_KEY = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") || "";
const SHOPIFY_API_VERSION = Deno.env.get("SHOPIFY_API_VERSION") || "2026-07";
const SECRET = "sp33ks-sync-k3y-2026-x9mq";
const SHOP_BY_STORE: Record<string, string> = {
  OVL: "paymore-overland-park.myshopify.com",
  LEE: "paymore-lees-summit.myshopify.com",
  WSP: "paymore-westport.myshopify.com",
  MPL: "paymore-maplewood.myshopify.com",
  BAL: "paymore-ballwin.myshopify.com",
};

// The Label Check's settings, copied so the test measures the real thing.
const PHOTO_MODEL = "claude-sonnet-5";
const PHOTO_EFFORT = "medium";
const PHOTO_PRICE: [number, number] = [2, 10];   // $ per million in / out
const PHOTO_PX = 800;
const PHOTO_PER_LISTING = 10;

const json = (b: unknown, status = 200) =>
  new Response(JSON.stringify(b, null, 1), { status, headers: { "Content-Type": "application/json" } });

async function rows(path: string) {
  const r = await fetch(`${SUPABASE_URL}/rest/v1/${path}`,
    { headers: { apikey: SERVICE_KEY, Authorization: `Bearer ${SERVICE_KEY}` } });
  if (!r.ok) throw new Error(`rest ${r.status}: ${(await r.text()).slice(0, 200)}`);
  return r.json();
}

async function shopFor(store: string) {
  const all = await rows(`shopify_stores?select=shop,store_code,access_token`);
  const t = all.find((r: any) => r.store_code === store) || all.find((r: any) => r.shop === SHOP_BY_STORE[store]);
  if (!t) throw new Error(`no shopify_stores row for ${store}`);
  return { shop: t.shop as string, token: t.access_token as string };
}

async function gql(shop: string, token: string, query: string, variables?: unknown) {
  const res = await fetch(`https://${shop}/admin/api/${SHOPIFY_API_VERSION}/graphql.json`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-Shopify-Access-Token": token },
    body: JSON.stringify(variables ? { query, variables } : { query }),
  });
  const body = await res.json();
  if (body.errors) throw new Error(`shopify: ${JSON.stringify(body.errors).slice(0, 400)}`);
  return body.data;
}

const strip = (s: string) => String(s || "")
  .replace(/<div style="color:red; font-weight: bold;">[\s\S]*?<\/div>/gi, "")   // PayMore's empty note div
  .replace(/<[^>]*>/g, " ").replace(/&nbsp;/g, " ").replace(/&quot;/g, '"')
  .replace(/&#0*39;|&apos;/g, "'").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&")
  .replace(/\s+/g, " ").trim();
const fid = (s: string) => String(s || "").toLowerCase().replace(/[^a-z0-9]/g, "");
const squash = (s: string) => String(s || "").toLowerCase().replace(/[\s\-_.,/()"]/g, "");

// Facts the photos are never asked to CORRECT: identifiers of THIS unit, prose,
// condition (out of scope by Ethan's say), and bookkeeping. A BLANK row of any
// of these is still asked about (planBlank decides what happens to it).
const SKIP = /serial|upc|ean|fcc|password|imei|cycle count|battery|condition|cosmetic|functional|warranty|applecare|collection|this will|quantity|qty|operating system|software version|rating|genre|publisher/i;
// Blank rows never worth a question: prose and bookkeeping.
const BLANK_SKIP = /condition|cosmetic|functional|collection|this will|quantity|qty|replaced parts|absolute|computrace/i;

function specTable(html: string): { key: string; value: string }[] {
  const out: { key: string; value: string }[] = [];
  for (const tr of (html.match(/<tr[\s\S]*?<\/tr>/gi) || [])) {
    const td = [...tr.matchAll(/<td\b[^>]*>([\s\S]*?)<\/td>/gi)].map(m => m[1]);
    if (td.length !== 2) continue;
    const key = strip(td[0]).replace(/[?:]+$/, "").trim();
    if (key) out.push({ key, value: strip(td[1]) });
  }
  return out;
}

function lists(mfs: { key: string; value: string }[]) {
  const out: { where: string; key: string; value: string }[] = [];
  for (const m of mfs) {
    if (!/^(filter|title|other)_attributes$/.test(m.key)) continue;
    try {
      for (const e of JSON.parse(m.value)) {
        if (e && typeof e.key === "string") out.push({ where: m.key, key: e.key, value: String(e.value ?? "") });
      }
    } catch { /* a list that is not JSON is skipped, never guessed at */ }
  }
  return out;
}

function factLines(table: { key: string; value: string }[], ls: { where: string; key: string; value: string }[]) {
  const by = new Map<string, { name: string; at: { where: string; value: string }[] }>();
  const add = (key: string, where: string, value: string) => {
    if (SKIP.test(key) || !value.trim()) return;
    const k = fid(key);
    const f = by.get(k) || { name: key, at: [] };
    f.at.push({ where, value: value.trim() });
    by.set(k, f);
  };
  for (const r of table) add(r.key, "spec table", r.value);
  for (const l of ls) add(l.key, l.where, l.value);
  return [...by.values()];
}

// The "Items included in this sale" lines, minus the first one when it is just
// the title repeated (PayMore prints the item itself as the first line).
function includedLines(html: string, title: string): string[] {
  const box = /Items included in this sale:[\s\S]*?<div\b[^>]*>([\s\S]*?)<\/div>\s*<p>/i.exec(html);
  if (!box) return [];
  const out = [...box[1].matchAll(/<div>([\s\S]*?)<\/div>/gi)].map(m => strip(m[1])).filter(Boolean)
    .filter(t => !/sorry, no box/i.test(t));
  if (out.length && squash(out[0]) === squash(title)) out.shift();
  return out;
}
const splitList = (v: string) => String(v || "").split(/\s*(?:,|\n|;|\|)\s*/).map(s => s.trim()).filter(Boolean);

const Answer = z.object({
  wrong: z.array(z.object({
    field: z.string(),
    where: z.array(z.string()),
    listing_says: z.string(),
    photo_shows: z.string(),
    photo: z.number().int(),
    seen: z.string(),
  })),
  confirmed: z.array(z.object({ field: z.string(), photo: z.number().int(), seen: z.string() })),
  blanks: z.array(z.object({
    field: z.string(),
    value: z.string(),            // what the photo shows, "" when it shows nothing
    has_none: z.boolean(),        // the item plainly has none of this (a GPS-only watch has no IMEI)
    photo: z.number().int(),      // 0 when value is "" and has_none is false
    seen: z.string(),
  })),
  included: z.array(z.object({
    item: z.string(),
    change: z.enum(["remove", "add"]),
    photo: z.number().int(),
    seen: z.string(),
  })),
});

const SYSTEM = `You check a used-electronics listing against the listing's own
photos of the unit being sold. You answer four things.

1) WRONG — the listing states facts about the item in its TITLE and in its
FIELDS; each field line says every place that field is written (the spec table
a buyer reads, and the attribute lists the listing software keeps) and what
each place says. Report under "wrong" ONLY when the title or a field states a
value, and a photo clearly shows a DIFFERENT value for that same thing on this
unit. List in "where" the places that hold the wrong value ("title", "spec
table", "filter_attributes", "title_attributes", "other_attributes").

2) CONFIRMED — each field the photos clearly PROVE right (one line each, with
the photo and what you read).

3) BLANKS — for EVERY row listed under BLANK ROWS, one entry: "value" is what a
photo clearly shows for it (written the way a listing would write it), or ""
if no photo shows it. Set "has_none" true only when the item plainly has none
of it (a GPS-only watch has no IMEI; a laptop with one drive has no second
storage; a game has no serial number) — never as a guess. A serial number,
IMEI, UPC or FCC ID is read character by character from a label or screen;
never write one you cannot read completely.

4) INCLUDED — compare the listing's ITEMS INCLUDED and NOT INCLUDED with the
photos:
  - "remove": an item listed as included that the photos clearly show is NOT
    there. Only when the photos clearly show everything in the sale together
    (an open case with its contents, the items laid out side by side). If the
    photos do not show the full contents, say nothing.
  - "add": an item that is clearly part of what is being sold (laid out with the
    item, in its open case or box) but is not listed as included.
  Never count the item itself. Never count something used only for testing or
  display (a monitor, console, power strip or cable the item is shown working
  on), a store's shelf, table or stand, or a price tag.

Look for what the photos PROVE about this unit: printed or engraved text on THE
ITEM ITSELF or its own box (a model or part number on a sticker, a caseback, a
base label, a RAM stick, a drive label, a box label), or a settings / About /
BIOS / system-information screen. Plain visual facts count only when they are
unmistakable.

Never report:
  - the item's condition, wear, damage or whether it works — out of scope
  - anything you cannot read clearly — a blurry or partly hidden digit is not a
    mismatch
  - in WRONG: serial numbers, dates, batch or lot codes, FCC / regulatory ids,
    barcode digits, or a retailer's own sticker
  - the same value written differently (spaces, dashes, case, "GB" vs " GB")
  - a label on an accessory, a charger, or a different item in the photo
  - anything, if the photos show several different units or a stock /
    manufacturer image rather than this unit
  - a graphics card's or other part's BRAND from a Windows / system screen:
    those name the chip maker (AMD, NVIDIA, Intel), not the company that made
    the card (XFX, EVGA, ASUS, MSI)
  - a stick count from a RAM label: a kit's label ("32GB (2x16GB)") is printed
    on every stick of the kit, so one stick for sale still carries it. Count
    the sticks in the photos instead.
  - the size Windows shows for a drive (Task Manager, File Explorer, Disk
    Management) as if it were the drive's size: Windows counts in binary units,
    so 477 GB is a 512GB drive and 931 GB a 1TB drive. Report the advertised
    size.
  - a lone 6 or 9 you cannot read with the text beside it upright
  - a COLOR between two shades of one family, or a named factory color
    (Midnight, Sky Blue, Space Gray), from how the item looks — studio lighting
    changes shades. Correct a color only when it is plainly a different color
    (white vs gray, silver vs a rainbow band), or a label / box names it.
  - in INCLUDED: a lens mounted, a battery fitted, or a cable plugged in to show
    the item working. The listing's NOT INCLUDED list is the store's decision;
    contradict it only with an item laid out separately as part of the sale, or
    sealed packaging the item is sold in.

For each wrong value:
  field        — "Title" for the title, otherwise the field's name as given
  listing_says — the wrong value, copied exactly as the listing writes it
  photo_shows  — what it should be, written the way the listing writes things:
                 the value only, never a note or a parenthesis
  photo        — the photo number it is shown in
  seen         — what you read and where, in a few words a store manager can
                 check: "the base label reads 14M-BA013DX"

Most listings have nothing wrong and nothing to add or remove. Empty lists are
the normal answer and are never penalised.`;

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

// ⚠️ ETHAN'S BLANK-ROW RULES (2026-11-30), applied in code, never by the model:
//   Warranty                       -> N/A automatically
//   Storage 2 / second display     -> N/A automatically, unless a photo shows one
//   UPC, FCC ID                    -> the photo's value, else N/A automatically
//   Serial, IMEI, Password         -> MUST be filled: the photo's value, else a
//                                     manual card (the store goes and finds it);
//                                     N/A only when the item plainly has none
//   every other (real) spec        -> the photo's value, else this listing's own
//                                     hidden field, else a manual card
// "auto" rows are written with no card; "card" rows go to the manager/ASM.
function planBlank(field: string, ans: { value: string; has_none: boolean; photo: number; seen: string } | undefined,
                   hidden: string, okPhoto: (n: number) => boolean) {
  const v = ans && ans.value.trim() && okPhoto(ans.photo) ? ans.value.trim() : "";
  const from = v ? { value: v, source: `photo ${ans!.photo}: ${ans!.seen}` } : null;
  if (/warranty/i.test(field)) return { action: "auto", value: "N/A", why: "warranty blank → N/A" };
  if (/storage( type)? ?2|secondary/i.test(field))
    return from ? { action: "card", ...from } : { action: "auto", value: "N/A", why: "no second one shown → N/A" };
  if (/^upc$|fcc/i.test(field))
    return from ? { action: "card", ...from } : { action: "auto", value: "N/A", why: "not shown → N/A" };
  if (/serial|imei|password/i.test(field)) {
    if (from) return { action: "card", ...from };
    if (ans && ans.has_none) return { action: "card", value: "N/A", source: `the item has none: ${ans.seen}` };
    return { action: "manual", why: "the photos don't show it — the store finds it on the item" };
  }
  if (from) return { action: "card", ...from };
  if (hidden) return { action: "card", value: hidden, source: "this listing's own hidden fields" };
  if (ans && ans.has_none) return { action: "card", value: "N/A", source: `the item has none: ${ans.seen}` };
  return { action: "manual", why: "nothing to suggest — the store types it from the item" };
}

Deno.serve(async (req) => {
  const url = new URL(req.url);
  if (url.searchParams.get("secret") !== SECRET) return json({ error: "forbidden" }, 403);
  const store = (url.searchParams.get("store") || "").toUpperCase();
  const sku = (url.searchParams.get("sku") || "").trim();
  if (!SHOP_BY_STORE[store] || !sku) return json({ error: "store and sku are required" }, 400);
  const apiKey = Deno.env.get("ANTHROPIC_API_KEY");
  if (!apiKey) return json({ error: "no ANTHROPIC_API_KEY" }, 500);

  try {
    const { shop, token } = await shopFor(store);
    const d = await gql(shop, token, `query($q: String!) { productVariants(first: 1, query: $q) { nodes { product {
        id title descriptionHtml onlineStoreUrl
        metafields(first: 40) { nodes { key value } }
        media(first: ${PHOTO_PER_LISTING}) { nodes { ... on MediaImage { image {
          url(transform: { maxWidth: ${PHOTO_PX}, maxHeight: ${PHOTO_PX} }) } } } } } } } }`,
      { q: `sku:${JSON.stringify(sku)}` });
    const p = d?.productVariants?.nodes?.[0]?.product;
    if (!p) return json({ error: `no product for ${store} ${sku}` }, 404);

    const html = p.descriptionHtml || "";
    const mfs = (p.metafields?.nodes || []) as { key: string; value: string }[];
    const mf: Record<string, string> = {}; for (const m of mfs) mf[m.key] = m.value;
    const table = specTable(html), ls = lists(mfs);
    const facts = factLines(table, ls);
    const blankRows = table.filter(r => !r.value && !BLANK_SKIP.test(r.key)).map(r => r.key);
    const incl = mf.whats_include ? splitList(mf.whats_include) : includedLines(html, p.title);
    const notIncl = splitList(mf.not_included || "");
    const urls: string[] = (p.media?.nodes || []).map((n: any) => n?.image?.url).filter(Boolean);

    const listing = `TITLE: ${p.title}\n\nFIELDS:\n` + facts.map(f =>
      `- ${f.name}: ` + f.at.map(a => `${a.where} "${a.value}"`).join("; ")).join("\n")
      + `\n\nBLANK ROWS (empty in the spec table):\n` + (blankRows.length ? blankRows.map(b => `- ${b}`).join("\n") : "(none)")
      + `\n\nITEMS INCLUDED: ${incl.length ? incl.join(", ") : "(nothing besides the item itself)"}`
      + `\nNOT INCLUDED: ${notIncl.length ? notIncl.join(", ") : "(not stated)"}`;

    const blocks: any[] = [{ type: "text", text: listing + "\n\nThe listing's photos, in order:" }];
    const photos = await Promise.all(urls.map(u => photoBlock(u).catch(() => null)));
    let n = 0;
    photos.forEach((b, i) => { if (!b) return; n++; blocks.push({ type: "text", text: `Photo ${i + 1}` }); blocks.push(b); });
    if (!n) return json({ store, sku, title: p.title, error: "no photos could be read" });

    const client = new Anthropic({ apiKey });
    const res: any = await client.messages.parse({
      model: PHOTO_MODEL, max_tokens: 8000, system: SYSTEM,
      messages: [{ role: "user", content: blocks }],
      output_config: { effort: PHOTO_EFFORT, format: zodOutputFormat(Answer) },
    } as any);
    const input = Number(res?.usage?.input_tokens || 0), output = Number(res?.usage?.output_tokens || 0);
    const cost = +(input / 1e6 * PHOTO_PRICE[0] + output / 1e6 * PHOTO_PRICE[1]).toFixed(4);
    if (res?.stop_reason === "refusal") return json({ store, sku, title: p.title, error: "refused", cost });
    const a = res?.parsed_output as z.infer<typeof Answer> | null;
    if (!a) return json({ store, sku, title: p.title, error: "no answer matched the schema", cost });

    const fetched = photos.map(b => !!b);
    const okPhoto = (k: number) => Number.isInteger(k) && k >= 1 && k <= urls.length && fetched[k - 1];

    // WRONG — "where" is worked out HERE, not trusted to the model (the v1 test
    // missed the title on the iBuyPower and a wrong spec-table cell): every
    // place that states the field and does not say what the photo shows, plus
    // the title when it holds one of those wrong values.
    const kept: any[] = [], dropped: any[] = [];
    for (const w of a.wrong) {
      const isTitle = fid(w.field) === "title";
      const f = facts.find(x => fid(x.name) === fid(w.field));
      const why = !okPhoto(w.photo) ? "photo number not a loaded photo"
        : !w.seen.trim() ? "no quoted sighting"
        : squash(w.listing_says) === squash(w.photo_shows) ? "same value written differently"
        : !isTitle && !f ? "the listing has no such field"
        : "";
      if (why) { dropped.push({ ...w, dropped_because: why }); continue; }
      const same = (v: string) => { const a2 = squash(v), b2 = squash(w.photo_shows); return a2 === b2 || (a2.length >= 4 && b2.includes(a2)) || (b2.length >= 4 && a2.includes(b2)); };
      if (kept.some(k => fid(k.field) === fid(w.field))) continue;          // the model said it twice
      if (/\(|\b(lighter|darker|ish)\b/i.test(w.photo_shows)) { dropped.push({ ...w, dropped_because: "the photo value is a description, not a value" }); continue; }
      const wrongAt = isTitle ? [] : f!.at.filter(x => !same(x.value));
      const where = wrongAt.map(x => x.where);
      const was = [...new Set(wrongAt.map(x => x.value))];
      if (isTitle || was.some(v => squash(p.title).includes(squash(v)))) where.unshift("title");
      if (!where.length) { dropped.push({ ...w, dropped_because: "every place already says what the photo shows" }); continue; }
      kept.push({ field: w.field, was: isTitle ? [w.listing_says] : was, now: w.photo_shows, where: [...new Set(where)],
                  photo: w.photo, seen: w.seen, photo_url: urls[w.photo - 1] });
    }

    // BLANKS — Ethan's rules (planBlank).
    const hiddenOf = (field: string) => (ls.find(l => fid(l.key) === fid(field) && l.value.trim()) || { value: "" }).value.trim();
    const blanks = blankRows.map(field => {
      const ans = a.blanks.find(b => fid(b.field) === fid(field));
      return { field, model: ans || null, plan: planBlank(field, ans, hiddenOf(field), okPhoto) };
    });

    // INCLUDED — a removal must name something actually listed; an addition
    // must not already be listed.
    const inList = (x: string) => incl.some(i => squash(i).includes(squash(x)) || squash(x).includes(squash(i)));
    const included = a.included.map(it => {
      const why = !okPhoto(it.photo) ? "photo number not a loaded photo"
        : it.change === "remove" && !inList(it.item) ? "not on the Items Included list"
        : it.change === "add" && inList(it.item) ? "already on the Items Included list" : "";
      return why ? { ...it, dropped_because: why } : { ...it, photo_url: urls[it.photo - 1] };
    });

    return json({
      store, sku, title: p.title, online: !!p.onlineStoreUrl, photos: n,
      sent: listing,
      wrong: kept, confirmed: a.confirmed.filter(c => okPhoto(c.photo)), dropped,
      blanks, included,
      usage: { input, output, cost },
    });
  } catch (e) {
    return json({ store, sku, error: String((e as Error)?.message || e).slice(0, 500) }, 500);
  }
});

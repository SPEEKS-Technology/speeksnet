// Listing Facts, slice 3 (docs/plans/listing-facts.md): "This Listing Disagrees
// With Itself" — conflictsFor in listing-review, lifted whole from the source.
//
//  1. factsTextHash / BROKEN_WORD are the SAME functions as listing-titles' copies.
//  2. A stated bad battery / no power against a title with no broken word.
//  3. A stated good battery against a BATT title; a stated lock the title omits.
//  4. What it must NOT do: repeat a finding the Title box already carries, fire on
//     a -CheckOut SKU, trust a photo read for a title that has since changed, or
//     repeat what an open Details box already lists.
//  5. The renderer in speeks.js and the card field are wired.
//
// Run: node scripts/listing-conflicts-check.js
const fs = require('fs');
const path = require('path');
const root = path.join(__dirname, '..');
const fn = f => fs.readFileSync(path.join(root, 'supabase', 'functions', f, 'index.ts'), 'utf8').replace(/\r\n/g, '\n');
const review = fn('listing-review'), titles = fn('listing-titles');
const front = fs.readFileSync(path.join(root, 'speeks.js'), 'utf8').replace(/\r\n/g, '\n');

let fails = 0;
const ok = (c, l, g) => { console.log('  ' + (c ? 'PASS ' : 'FAIL ') + l + (g === undefined ? '' : '   ' + g)); if (!c) fails++; };

const i = review.indexOf('function factsTextHash'), j = review.indexOf('async function loadFacts');
if (i < 0 || j < 0) throw new Error('could not slice the conflicts block');
const block = review.slice(i, j)
    .replace('function factsTextHash(s: string): string', 'function factsTextHash(s)')
    .replace(/^type FactRow.*$/m, '').replace(/^type Conflict.*$/m, '')
    .replace('function conflictsFor(title: string, sku: string, facts: FactRow[] | undefined, lt: any, dt: any): Conflict[]', 'function conflictsFor(title, sku, facts, lt, dt)')
    .replace('const out: Conflict[] = [];', 'const out = [];')
    .replace('new Set<string>(', 'new Set(')
    .replace('(f: any) =>', '(f) =>')
    .replace('const when = (f: FactRow) =>', 'const when = (f) =>')
    .replace('const has = (re: RegExp) =>', 'const has = (re) =>')
    .replace('const sq = (x: string) =>', 'const sq = (x) =>')
    .replace(/\(lt\?\.findings \|\| \[\]\)\.map\(\(f: any\)/, '(lt?.findings || []).map((f)');
const X = new Function(block + '\nreturn { conflictsFor, factsTextHash, BROKEN_WORD };')();

console.log('\n== 1. Shared helpers match listing-titles ==');
const th = titles.slice(titles.indexOf('function factsTextHash'));
const hashT = new Function(th.slice(0, th.indexOf('\n}\n') + 3).replace('function factsTextHash(s: string): string', 'function factsTextHash(s)') + '\nreturn factsTextHash;')();
for (const s of ['', 'Apple iPhone 11 64GB', 'AT&T Galaxy S21 (Bad Batt)'])
    ok(hashT(s) === X.factsTextHash(s), 'same hash for ' + JSON.stringify(s));
const bw = titles.match(/const BROKEN_WORD = (.*);/)[1], bw2 = review.match(/const BROKEN_WORD = (.*);/)[1];
ok(bw === bw2, 'BROKEN_WORD source is identical in both', bw === bw2 ? '' : bw + ' vs ' + bw2);

const F = (fact, value, evidence, extra) => Object.assign({ product_id: 'p', fact, value, evidence, source: 'functionality-text', content_hash: 'x', seen_at: '2026-12-05T10:00:00Z' }, extra || {});
const run = (title, facts, lt, dt, sku) => X.conflictsFor(title, sku === undefined ? 'MO01-1' : sku, facts, lt || null, dt || null);

console.log('\n== 2. Bad battery / no power vs a title with no broken word ==');
let r = run('Apple iPhone XS Max 64GB A1921', [F('battery', 'bad', 'bad battery')]);
ok(r.length === 1 && r[0].with === 'Title' && r[0].owner === 'Title' && /bad battery/.test(r[0].says), 'bad battery, no Broken in the title -> one row', JSON.stringify(r[0] && r[0].says));
ok(r[0] && r[0].when === '2026-12-05', 'the row says when the fact was read');
r = run('Apple iPhone XS Max 64GB A1921', [F('power', 'bad', 'no power')]);
ok(r.length === 1, 'no power, nothing in the title -> one row');
ok(run('Broken Apple iPhone XS Max', [F('battery', 'bad', 'bad battery')]).length === 0, 'title already says Broken -> nothing');
ok(run('Apple iPhone XS Max For Parts', [F('battery', 'bad', 'bad battery')]).length === 0, 'For Parts -> nothing');
ok(run('Apple iPhone XS Max No Power', [F('power', 'bad', 'no power')]).length === 0, 'title says No Power -> nothing');

console.log('\n== 3. Good battery vs BATT; a lock the title omits ==');
r = run('Apple iPhone 11 BATT 64GB', [F('battery', 'ok', 'battery 100%')]);
ok(r.length === 1 && /battery is bad/.test(r[0].against), 'battery ok vs BATT -> one row');
ok(run('Apple iPhone 11 64GB', [F('battery', 'ok', 'battery 100%')]).length === 0, 'battery ok, title silent -> nothing');
r = run('Apple iPhone 11 64GB', [F('locked', 'bad', 'iCloud locked')]);
ok(r.length === 1 && /lock/.test(r[0].against), 'stated lock, title silent -> one row');
ok(run('Apple iPhone 11 iCloud Locked', [F('locked', 'bad', 'iCloud locked')]).length === 0, 'title says iCloud -> nothing');

console.log('\n== 4. What it must not do ==');
ok(run('Apple iPhone XS Max', [F('battery', 'bad', 'bad battery')], { findings: [{ code: 'condition-missing' }] }).length === 0, 'the Title box already carries condition-missing -> not repeated');
ok(run('Apple iPhone 11 BATT', [F('battery', 'ok', 'battery 100%')], { findings: [{ code: 'condition-conflict' }] }).length === 0, 'the Title box already carries condition-conflict -> not repeated');
ok(run('Apple iPhone XS Max', [F('battery', 'bad', 'bad battery')], null, null, 'MO01-1-CheckOut').length === 0, 'a -CheckOut SKU is exempt');
ok(run('', [F('battery', 'bad', 'bad battery')]).length === 0, 'no title -> nothing');
ok(run('Apple iPhone XS Max', undefined).length === 0 && run('Apple iPhone XS Max', []).length === 0, 'no facts -> nothing');

const title = 'Sony PlayStation 4 500GB CUH-1115A';
const read = (value, hash, n) => ({ product_id: 'p', fact: 'read:Title', value, evidence: 'label reads ' + value, source: 'photo:' + (n || 2), content_hash: hash, seen_at: '2026-12-05T10:00:00Z' });
r = run(title, [read('PlayStation 4 Pro', X.factsTextHash(title))]);
ok(r.length === 1 && r[0].with === 'Photos' && r[0].owner === 'Details' && /Photo 2 shows PlayStation 4 Pro/.test(r[0].says), 'a photo read of the current title that the title lacks -> one row', JSON.stringify(r[0] && r[0].says));
ok(run(title, [read('PlayStation 4 Pro', 'stale-hash')]).length === 0, 'a read of an OLD title is ignored');
ok(run(title, [read('CUH-1115A', X.factsTextHash(title))]).length === 0, 'the photo agrees with the title -> nothing');
ok(run(title, [read('PlayStation 4 Pro', X.factsTextHash(title))], null, { clean: false, recheck: false }).length === 0, 'an open Details box already lists it -> not repeated');
ok(run(title, [read('PlayStation 4 Pro', X.factsTextHash(title))], null, { clean: true }).length === 1, 'a clean Details row does not hide it');
ok(run(title, [read('PlayStation 4 Pro', X.factsTextHash(title))], null, { recheck: true }).length === 1, 'a Details row waiting for its recheck does not hide it');

console.log('\n== 5. Wired ==');
ok(/conflicts: conflictsFor\(/.test(review), 'queueView puts conflicts on each card');
ok(/loadFacts\(store, ids\)/.test(review), 'queueView loads the facts for the queue\'s ids in one pass per 150');
ok(!/lines\.push\([^)]*conflict/.test(review) && !/kind: "conflict"/.test(review), 'conflicts are not lines, so they cannot make a card of their own');
ok(/_fqConflictsHtml\(c\)/.test(front) && /function _fqConflictsHtml/.test(front), 'speeks.js renders the block');
ok(/This Listing Disagrees With Itself/.test(front), 'heading is Title Case');
// The renderer, lifted and run with the page's own helpers stubbed.
{
    const a = front.indexOf('function _fqConflictsHtml'), b = front.indexOf('\n}\n', a) + 3;
    const esc = x => String(x).replace(/&/g, '&amp;').replace(/</g, '&lt;');
    const R = new Function('_ecEsc', '_lrNote', '_lrNoteList', '_fqDay', front.slice(a, b) + '\nreturn _fqConflictsHtml;')(esc,
        (k, v) => '<b class="lr-nk">' + k + '</b><span class="lr-nv">' + v + '</span>',
        (items, extra) => '<ul class="lr-nlist ' + extra + '">' + items.map(x => '<li>' + x + '</li>').join('') + '</ul>',
        d => d);
    ok(R({ conflicts: [] }) === '' && R({}) === '' && R(null) === '', 'no conflicts -> no block at all');
    const h = R({ conflicts: [{ says: 'Functionality: bad <battery>', against: 'The title has no word for broken', owner: 'Title', when: '2026-12-05' }] });
    ok(/Disagrees With Itself/.test(h) && /Fix It In Title/.test(h) && /Read 2026-12-05/.test(h) && !/<battery>/.test(h) && !/<button/.test(h), 'one row renders, text is escaped, there is no button');
}
const pages = ['index', 'operations', 'b2b', 'workspace', 'stats', 'docs'].map(n => fs.readFileSync(path.join(root, n + '.html'), 'utf8').match(/speeks\.js\?v=([0-9a-z]+)/)[1]);
ok(new Set(pages).size === 1, 'one cache-buster in all six pages', pages[0]);

console.log('\n== 6. A bad IMEI makes a cellular watch Wi-Fi Only (listing-details) ==');
{
    const det = fn('listing-details');
    const m1 = det.match(/const BAD_IMEI = (\/.*\/i);/), m2 = det.match(/const wifiToCellular = (.*);\n/);
    if (!m1 || !m2) throw new Error('could not find the IMEI guard');
    const G = new Function('const BAD_IMEI = ' + m1[1] + ';\nconst wifiToCellular = ' + m2[1].replace(/\(says: string, shows: string\)/, '(says, shows)') + ';\nreturn { BAD_IMEI, wifiToCellular };')();
    const bad = t => G.BAD_IMEI.test(t);
    ok(bad('The device IMEI is not good.') && bad('Bad IMEI') && bad('blacklisted IMEI') && bad('IMEI: blocked') && bad('This is not a clean IMEI'), 'says a bad IMEI in the ways stores write it');
    ok(!bad('Clean IMEI, unlocked') && !bad('IMEI is good') && !bad('IMEI verified clean') && !bad('Battery is bad. IMEI checked.'), 'does not fire on a good IMEI, or a bad battery next to an IMEI');
    ok(G.wifiToCellular('WiFi Only', 'LTE') && G.wifiToCellular('Wi-Fi Only', 'Cellular') && G.wifiToCellular('WiFi', '5G'), 'Wi-Fi Only -> LTE / Cellular / 5G is the shape it drops');
    ok(!G.wifiToCellular('LTE', 'WiFi Only') && !G.wifiToCellular('WiFi Only', '40mm') && !G.wifiToCellular('64GB', 'LTE'), 'the other way round, or another field, is never dropped');
    ok(/badImei && wifiToCellular\(String\(w\.listing_says\), String\(w\.photo_shows\)\)/.test(det), 'the guard sits in the wrong-row chain');
}

console.log('\n== 7. Send Back works on an answered Details card ==');
{
    const det = fn('listing-details');
    const g = det.indexOf('b.action !== "send-back" && !["open", "waiting"]'), sb = det.indexOf('if (b.action === "send-back")');
    ok(g > 0 && sb > g, 'the "already answered" guard skips send-back (it refused every send-back before)');
    ok(/if \(!\["done", "dismissed"\]\.includes\(r\.status\)\) return json\(\{ error: "this card is not answered/.test(det), 'send-back still refuses a card that is not answered');
}

console.log('\n== 8. Watch SE 2nd Gen with an A2351/A2352 number is corrected by code ==');
{
    const blk = titles.slice(titles.indexOf('A MODEL NUMBER THE TITLE CONTRADICTS'), titles.indexOf('PHOTO READS FROM THE DETAILS CHECK ======'));
    ok(blk.length > 500, 'the block is in listing-titles');
    const se = new RegExp(blk.match(/const m = \/(.*)\/i\.exec/)[1], 'i'), id = new RegExp(blk.match(/\|\| !\/(.*)\/i\.test\(c\.title/)[1], 'i');
    const hit = t => se.test(t) && id.test(t);
    ok(hit('GPS Only Apple Watch SE 2nd Gen 44MM Gold Aluminum Pink Sport Band A2352'), 'the MPL watch (SE 2nd Gen, A2352) is caught');
    ok(hit('Apple Watch SE 2nd Generation 40mm A2351'), '... and the spelled-out form with A2351');
    ok(!hit('Apple Watch SE 2nd Gen 44mm A2723'), 'a real 2nd gen number (A2723) is left alone');
    ok(!hit('Apple Watch SE 1st Gen 44mm A2352'), 'already 1st gen -> nothing');
    ok(!hit('Apple Watch Series 9 45mm A2980'), 'another watch is untouched');
    ok(/never asks, never costs|never asks/.test(blk) && /nameBy\[c\.product_id\] = \{ verdict: "wrong"/.test(blk) && /if \(prev && prev\.verdict !== "ok"\) continue;/.test(blk), 'it only replaces an "ok" or missing verdict, never another real finding');
}

console.log('\n== 9. Send To The Store (DM backfill) and the whole-card note ==');
{
    const det = fn('listing-details');
    ok(/action === "send-back" \? "&or=\(status\.eq\.denied,and\(status\.eq\.open,backfill\.is\.true\)\)"/.test(titles), 'listing-titles send-back also finds an OPEN backfill row');
    ok(/&or=\(status\.eq\.denied,and\(status\.eq\.open,backfill\.is\.true\)\)&select=current_title/.test(titles), '... and its PATCH matches the same rows, so it clears backfill');
    ok(/status: "open", backfill: false, returned_note: note/.test(titles), '... which sets backfill false and the note');
    ok(/returned_note,returned_by,returned_at&limit=1000/.test(review) && /returned: lt\.returned_note \|\| null/.test(review), 'the queue carries the DM note on the title line');
    ok(/fqSendToStore\('\$\{st\}','\$\{id\}'\)">Send To The Store/.test(front) && /_fqBackfill && !ro \?/.test(front), 'the button shows only in the backfill view');
    ok(/function fqSendToStore/.test(front) && /action: 'send-back', store, productId: pid, note: said\.note/.test(front), 'it posts the existing send-back with a required note');
    ok(/lr-back"><b>⟲ Sent Back\$\{l\.returnedBy/.test(front), 'the store sees "Sent Back By …" and the note on the title box');
    ok(/\.\.\.\(f\.blanks \|\| \[\]\)\.map/.test(det) && /\.\.\.\(f\.cond \|\| \[\]\)\.map/.test(det) && /\.\.\.\(f\.relist \? \[/.test(det), 'a dismissed note lists the relist AND every other row that was dropped');
}

console.log('\n== 10. Broken in a title needs a Broken Condition (eBay 25019) ==');
{
    ok(/const condBroken = \/broken\|for\\s\+parts\/i\.test\(condText\)/.test(titles), 'analyse reads the listing\'s Condition row for Broken');
    ok(/const restrictedTitle = condBroken \? withBrokenForBattery\(restricted\.title, restricted\.hits\) : restricted\.title;/.test(titles), 'the BATT -> Broken suggestion needs it too');
    ok(/const oneClick = fits && condBroken;/.test(titles) && /fixable: oneClick/.test(titles), 'the facts rule is one click only when the Condition already says Broken');
    ok(/eBay refuses a title that says Broken over a Condition that does not \(error 25019\)/.test(titles), 'and otherwise the finding says why and what to set in the POS');
}

console.log('\n== 11. Title, Condition row and ebay_condition metafield must agree ==');
{
    const a = titles.indexOf('  if (!isCheckoutSku(row.sku) && extra?.ebayCondition) {'), b = titles.indexOf("\n  // ⚠️ THE LISTING'S OWN FUNCTIONALITY TEXT AGAINST THE TITLE");
    if (a < 0 || b < 0) throw new Error('could not slice the metafield rule');
    const src = titles.slice(a, b).replace('const midLabel: Record<string, string> =', 'const midLabel =');
    const rule = new Function('isCheckoutSku', 'BROKEN_WORD', 'row', 'extra', 'original', 'condBroken', 'condText',
        'var findings = [];\n' + src + '\nreturn findings;');
    const checkout = s => /[-_ ]check-?out$/i.test(String(s || '').trim());
    const BW = /(?<![A-Za-z0-9])(?:broken|for\s+parts|parts|damaged)(?![A-Za-z0-9])/i;
    const run = (title, cond, meta, sku) => rule(checkout, BW, { sku: sku || 'MO01-1' }, { ebayCondition: meta }, title, /broken|for\s+parts/i.test(cond), cond);
    let f = run('Broken Apple iPhone 12 128GB', 'Broken', '5000');
    ok(f.length === 1 && f[0].code === 'condition-metafield' && !f[0].fixable && /Good/.test(f[0].says) && /25019/.test(f[0].says) && /title and the Condition row/.test(f[0].says), 'Broken title + Broken Condition over an ebay_condition of 5000: reported, says which two agree', f[0] && f[0].says.slice(0, 90));
    f = run('Broken Apple iPhone 12 128GB', 'Good', '5000');
    ok(f.length === 1 && /\(the title\)/.test(f[0].says), 'Broken title only: names the title');
    f = run('Apple iPhone 12 128GB', 'Broken', '3000');
    ok(f.length === 1 && /\(the Condition row\)/.test(f[0].says), 'Broken Condition only: names the Condition row');
    ok(run('Broken Apple iPhone 12 128GB', 'Broken', '7000').length === 0, 'all three agree: silent');
    ok(run('Apple iPhone 12 128GB', 'Good', '5000').length === 0, 'a working listing with a working setting: silent');
    ok(run('Broken Apple iPhone 12 128GB', 'Broken', null).length === 0 && run('Broken Apple iPhone 12 128GB', 'Broken', '').length === 0, 'no metafield: silent (ebay-sync reads the HTML then)');
    f = run('Apple iPhone 12 128GB', 'Good', '7000');
    ok(f.length === 1 && /7000/.test(f[0].says) && /neither the title nor the Condition row/.test(f[0].says), 'ebay_condition 7000 but nothing else says broken: reported the other way');
    ok(run('Broken Apple iPhone 12 128GB', 'Broken', '5000', 'MO01-1-CheckOut').length === 0, 'a -CheckOut SKU is exempt');
    ok(run('Apple Watch No Power', 'Good', '5000').length === 1, 'No Power in the title counts as broken');
    ok(/"condition-metafield"\]\)/.test(titles.slice(titles.indexOf('const FACTS_BACKFILL_CODES'), titles.indexOf('const FACTS_BACKFILL_CODES') + 160)) || /FACTS_BACKFILL_CODES = new Set\(\[[^\]]*"condition-metafield"/.test(titles), 'the finding goes to the DM backfill like the other Listing Facts codes');
    ok(/ebayCondition: mf\["ebay_condition"\]/.test(titles), 'the sweep reads the ebay_condition metafield');
}

console.log('\n' + (fails ? fails + ' FAILED' : 'ALL PASSED'));
process.exit(fails ? 1 : 0);

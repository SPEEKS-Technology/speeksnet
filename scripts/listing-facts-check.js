// Listing Facts, slice 1 (docs/plans/listing-facts.md, Ethan 2026-12-05).
//
//  1. The extractor block is IDENTICAL in listing-details and listing-titles.
//  2. functionalityFacts: what counts as a stated fact, and — as important —
//     what must NOT ("battery health 82%" is not a bad battery).
//  3. The title rule built on it (condition-missing / condition-conflict),
//     lifted whole from analyse.
//  4. The backfill cutoff for the new codes.
//
// Run: node scripts/listing-facts-check.js
const fs = require('fs');
const path = require('path');
const read = f => fs.readFileSync(path.join(__dirname, '..', 'supabase', 'functions', f, 'index.ts'), 'utf8').replace(/\r\n/g, '\n');
const titles = read('listing-titles'), details = read('listing-details');

let fails = 0;
const ok = (c, l, g) => { console.log('  ' + (c ? 'PASS ' : 'FAIL ') + l + (g === undefined ? '' : '   ' + g)); if (!c) fails++; };
const between = (src, from, to) => {
    const i = src.indexOf(from), j = src.indexOf(to, i);
    if (i < 0 || j < 0) throw new Error('could not slice ' + from.slice(0, 40));
    return src.slice(i, j);
};

console.log('\n== 1. One extractor, two copies ==');
const A = '// ======================= LISTING FACTS (Functionality text)';
const blockOf = src => {
    const i = src.indexOf(A);
    const j = src.indexOf('function factsTextHash', i);
    const k = src.indexOf('\n}\n', j) + 3;
    return src.slice(i, k);
};
const bT = blockOf(titles), bD = blockOf(details);
ok(bT.length > 1500 && bT === bD, 'listing-titles and listing-details carry byte-identical extractors', bT.length + ' vs ' + bD.length);

const strip = s => s
    .replace(/^type FuncFact.*$/m, '')
    .replace('const FACT_RULES: { fact: FuncFact["fact"]; value: FuncFact["value"]; re: RegExp }[] =', 'const FACT_RULES =')
    .replace('function functionalityFacts(text: string | null | undefined): FuncFact[]', 'function functionalityFacts(text)')
    .replace('const out: FuncFact[] = [];', 'const out = [];')
    .replace('let m: RegExpExecArray | null;', 'let m;')
    .replace('function factsTextHash(s: string): string', 'function factsTextHash(s)');
const X = new Function(strip(bT) + '\nreturn { functionalityFacts, factsTextHash };')();
const facts = t => X.functionalityFacts(t).map(f => f.fact + ':' + f.value).join(',');
const has = (t, want, label) => ok(facts(t) === want, label || (String(t).slice(0, 60) + ' -> ' + (want || 'nothing')), facts(t));

console.log('\n== 2. What counts as a stated fact ==');
has('The phone works but has a bad battery.', 'battery:bad');
has('Battery is dead and needs replacing.', 'battery:bad');
has('Battery needs replacement. Everything else works.', 'battery:bad');
has('Needs a new battery.', 'battery:bad');
has("Won't hold a charge.", 'battery:bad');
has('Bad batt, otherwise fully functional.', 'battery:bad');
has('Does not power on.', 'power:bad');
has('No power. Sold as is.', 'power:bad');
has('Will not turn on.', 'power:bad');
has('iCloud locked.', 'locked:bad');
has('Activation lock is on.', 'locked:bad');
has('Everything works. Battery is good.', 'battery:ok');
has('Great battery and the screen is clean.', 'battery:ok');
has('Dead battery. Good battery health shown but it will not hold a charge.', 'battery:bad', 'a stated bad beats an ok');

console.log('\n== 2b. What must NOT fire ==');
has('Battery health 82%. Fully functional.', '', 'battery health % alone is not a fact');
has('Battery health: 100%', '', 'battery 100% alone is not a fact');
has('Service battery recommended at 79%.', '', '"service battery" is not in the list (design: until a denial argues for it)');
has('No bad battery, everything tested and working.', '', 'a negated bad battery is not bad');
has('There is no iCloud lock.', '', 'a negated lock is not locked');
has('Not iCloud locked.', '', '"not iCloud locked" is not locked');
has('iCloud lock removed, fully unlocked.', '', 'a removed lock is not locked');
has('Unlocked and works on any carrier.', '', 'unlocked is not locked');
has('No power button issues.', '', '"no power button issues" is not no power');
has('Powers on and works great.', '', 'powers on is not no power');
has('', '', 'empty text');
has(null, '', 'no section at all');

console.log('\n== 2c. Evidence is the listing\'s own words ==');
{
    const r = X.functionalityFacts('Screen is flawless. The battery is bad and drains fast. Camera works.');
    ok(r.length === 1 && /battery is bad/.test(r[0].evidence) && r[0].evidence.length <= 80, 'quotes the words around it', r[0] && r[0].evidence);
    const h1 = X.factsTextHash('battery is bad'), h2 = X.factsTextHash('battery is good');
    ok(h1 !== h2 && h1 === X.factsTextHash('battery is bad'), 'a changed text has a different hash');
}

console.log('\n== 3. The title rule ==');
const isCheckoutSku = new Function(between(titles, 'function isCheckoutSku', '\n// ⚠️ BAD BATTERY MEANS BROKEN')
    .replace('(sku: string | null | undefined): boolean', '(sku)') + '\nreturn isCheckoutSku;')();
const BROKEN_WORD = /(?<![A-Za-z0-9])(?:broken|for\s+parts|parts|damaged)(?![A-Za-z0-9])/i;
const ruleSrc = between(titles, '  if (!isCheckoutSku(row.sku)) {\n    const fx', '\n  // ⚠️ A MODEL NUMBER WITH "XXX"');
const rule = new Function('isCheckoutSku', 'BROKEN_WORD', 'functionalityFacts', 'EBAY_TITLE_MAX', 'row', 'extra', 'title', 'original', 'condBroken', 'condText',
    'var findings = [], fixable = false;\n' + ruleSrc + '\nreturn { findings: findings, title: title, fixable: fixable };')
    .bind(null, isCheckoutSku, BROKEN_WORD, X.functionalityFacts, 80);
// The listing's Condition row: Broken unless a case says otherwise (a title that says Broken over a
// working Condition is an eBay 25019 — see condBroken in analyse).
const run = (title, func, sku, cond) => { const c = cond === undefined ? 'Broken' : cond; return rule({ sku: sku || 'KS01-5457B-E3' }, { functionality: func }, title, title, /broken|for\s+parts/i.test(c), c); };

{
    const r = run('Apple iPhone XS Max 256GB 18.1.1 A1921 BATT', 'Battery is bad. Face ID works.');
    ok(r.findings.length === 1 && r.findings[0].code === 'condition-missing' && r.fixable
        && r.title === 'Broken Apple iPhone XS Max 256GB 18.1.1 A1921 BATT',
        'XS Max: a stated bad battery puts Broken at the front, one click', r.title);
    ok(/battery is bad/i.test(r.findings[0].says), 'and the finding quotes the listing');
    const r2 = run('Apple iPhone 12 128GB Blue', 'No power. Sold as is.');
    ok(r2.title === 'Broken Apple iPhone 12 128GB Blue', 'no power -> Broken', r2.title);
    const r3 = run('Broken Apple iPhone 12 128GB Blue', 'Battery is bad.');
    ok(r3.findings.length === 0 && r3.title === 'Broken Apple iPhone 12 128GB Blue', 'never says Broken twice');
    const r4 = run('Apple iPhone 12 128GB For Parts', 'Battery is bad.');
    ok(r4.findings.length === 0, 'a title already saying For Parts is left alone');
    const r5 = run('Apple iPhone 12 No Power 128GB', 'No power.');
    ok(r5.findings.length === 0, 'a title already saying No Power is left alone');
    const r6 = run('Apple iPhone 12 128GB Blue', 'Battery health 82%. Fully functional.');
    ok(r6.findings.length === 0 && r6.title === 'Apple iPhone 12 128GB Blue', 'battery health % writes nothing');
    const r7 = run('Apple iPhone 12 128GB Blue', null);
    ok(r7.findings.length === 0, 'no Functionality section: silent, never "ok"');
    const r8 = run('Apple iPhone 12 128GB Blue', 'Battery is bad.', 'MO02-2621A-CheckOut');
    ok(r8.findings.length === 0, 'a -CheckOut listing is exempt');
    const long = 'Apple iPhone 12 Pro Max 256GB Pacific Blue Unlocked Excellent Condition Bundle 6.7"';
    const r9 = run(long, 'Battery is bad.');
    ok(r9.findings.length === 1 && r9.fixable === false && r9.title === long && long.length + 7 > 80,
        'no room for Broken: reported, not rewritten', r9.title);
    // ⚠️ THE CONDITION HAS TO SAY BROKEN TOO (Ethan, 2026-12-05): Broken in the title over a Condition that
    // says Good or Fair is refused by eBay (25019), so the one-click is only offered when the Condition row
    // already says Broken; otherwise the store fixes the Condition in the POS first.
    const k1 = run('Apple iPhone 12 128GB Blue', 'Battery is bad.', undefined, 'Good');
    ok(k1.findings.length === 1 && k1.fixable === false && k1.title === 'Apple iPhone 12 128GB Blue' && /Condition says "Good"/.test(k1.findings[0].says) && /25019/.test(k1.findings[0].says) && /POS/.test(k1.findings[0].says),
        'Condition Good: no title rewrite, and the finding says to fix the Condition in the POS first', JSON.stringify([k1.fixable, k1.title]));
    const k2 = run('Apple iPhone 12 128GB Blue', 'Battery is bad.', undefined, '');
    ok(k2.fixable === false && /nothing/.test(k2.findings[0].says), 'no Condition row at all: same, reads "nothing"');
    const k3 = run('Apple iPhone 12 128GB Blue', 'Battery is bad.', undefined, 'For Parts');
    ok(k3.fixable === true && k3.title === 'Broken Apple iPhone 12 128GB Blue', 'Condition For Parts counts: one click');
    // The two reports: never a rewrite.
    const c1 = run('Apple iPhone XS Max 256GB BATT', 'Everything works. Battery is good.');
    ok(c1.findings.length === 1 && c1.findings[0].code === 'condition-conflict' && !c1.findings[0].fixable
        && c1.title === 'Apple iPhone XS Max 256GB BATT',
        'title says BATT, text says good battery: a disagreement, reported only', JSON.stringify(c1.findings.map(f => f.code)));
    const c2 = run('Apple iPhone 12 128GB Blue', 'iCloud locked.');
    ok(c2.findings.length === 1 && !c2.findings[0].fixable && c2.title === 'Apple iPhone 12 128GB Blue',
        'a stated lock the title never mentions: reported, no button');
    const c3 = run('iCloud Locked Apple iPhone 12 128GB', 'iCloud locked.');
    ok(c3.findings.length === 0, 'a title that already says it is left alone');
}

console.log('\n== 4. Backfill for the new codes ==');
const goesSrc = 'const RESTRICTED_BACKFILL_CODES = new Set(["restricted-word", "incomplete-model"]);\n'
    + 'const RESTRICTED_BACKFILL_BEFORE = "2026-12-05T22:00:00Z";\n'
    + between(titles, 'const FACTS_BACKFILL_CODES', '\n\nfunction goesToBackfill').trimEnd() + '\n'
    + between(titles, 'function goesToBackfill', '\n\n// modelReal')
        .replace('(prior: any, codes: string[], listedAt: string | null | undefined): boolean', '(prior, codes, listedAt)')
        .replace('(f: any)', '(f)').replace('(f: any)', '(f)')
    + '\nreturn { goesToBackfill, FACTS_BACKFILL_BEFORE };';
const goes = new Function(goesSrc)();
const ship = goes.FACTS_BACKFILL_BEFORE;
ok(/^\d{4}-\d\d-\d\dT/.test(ship), 'a ship cutoff is set', ship);
const before = '2026-12-01T00:00:00Z', after = '2099-01-01T00:00:00Z';
ok(goes.goesToBackfill(null, ['condition-missing'], before) === true, 'an old listing newly flagged goes to the backfill');
ok(goes.goesToBackfill(null, ['condition-conflict'], before) === true, 'so does a conflict');
ok(goes.goesToBackfill(null, ['condition-missing'], after) === false, 'a listing made after ships to the store');
ok(goes.goesToBackfill(null, ['condition-missing'], null) === false, 'no listed-at: stays with the store');
ok(goes.goesToBackfill({ status: 'open', backfill: false, findings: [{ code: 'repeated-phrase' }] }, ['condition-missing'], before) === false,
    'a row already open for the store on something else stays theirs');
ok(goes.goesToBackfill({ status: 'open', backfill: false, findings: [{ code: 'condition-missing' }] }, ['condition-missing'], before) === true,
    'an open row whose only finding is a facts one moves');
ok(goes.goesToBackfill({ backfill: true }, [], after) === true, 'backfill only ever turns on');
ok(goes.goesToBackfill(null, ['restricted-word'], before) === true, 'the restricted-word route is unchanged');

console.log('\n== 5. Slice 2: photo reads, written by Details ==');
const photoReadFacts = new Function(between(details, 'function photoReadFacts', '\nasync function savePhotoReads')
    .replace(/photoReadFacts\(wrong: [^\n]*\n\s*photosOk: boolean\[\], titleHash: string\)/, 'photoReadFacts(wrong, photosOk, titleHash)')
    .replace('const out: { fact: string; source: string; value: string; evidence: string; content_hash: string }[] = [];', 'const out = [];')
    + '\nreturn photoReadFacts;')();
{
    const th = X.factsTextHash('Lenovo Idea Tab 11" TB336FU');
    const rows = photoReadFacts([
        { field: 'MPN', listing_says: 'TB336FU', photo_shows: 'TB334FU', photo: 2, seen: 'the About screen reads Model TB334FU' },
        { field: 'Title', listing_says: 'TB336FU', photo_shows: 'TB334FU', photo: 9, seen: 'photo that never loaded' },
        { field: 'Model', listing_says: 'x', photo_shows: '', photo: 1, seen: 'nothing' },
    ], [true, true, true], th);
    ok(rows.length === 1 && rows[0].fact === 'read:MPN' && rows[0].source === 'photo:2' && rows[0].value === 'TB334FU' && rows[0].content_hash === th,
        'a read the guards accept is written: field, photo number, value, evidence, title hash', JSON.stringify(rows[0]));
    ok(!rows.some(r => r.source === 'photo:9'), 'a photo that never loaded writes nothing');
    ok(!rows.some(r => r.fact === 'read:Model'), 'a read with no value writes nothing');
    ok(photoReadFacts(undefined, [], th).length === 0, 'no wrong rows, no facts');
}

console.log('\n== 6. Slice 2: the title tool reads them ==');
const photoAnswerFromFacts = new Function('factsTextHash', between(titles, 'type PhotoRead', '\nasync function loadPhotoReads')
    .replace(/^type PhotoRead.*$/m, '')
    .replace('function photoAnswerFromFacts(wrong: string, right: string, reads: PhotoRead[] | undefined, title: string)', 'function photoAnswerFromFacts(wrong, right, reads, title)')
    .replace('let ours: PhotoRead | null = null, listing: PhotoRead | null = null;', 'let ours = null, listing = null;')
    .replace('const hit = (v: string, t: string)', 'const hit = (v, t)')
    .replace('const sq = (x: string)', 'const sq = (x)')
    .replace('const hit = (v: string, t: string)', 'const hit = (v, t)')
    .replace(/ as const/g, '')
    + '\nreturn photoAnswerFromFacts;')(X.factsTextHash);
{
    const T = 'WiFi Only Lenovo Idea Tab 11" 128GB Gray TB336FU';
    const read = (value, photo, title) => ({ fact: 'read:MPN', value, evidence: 'the About screen reads ' + value, source: 'photo:' + photo, content_hash: X.factsTextHash(title || T) });
    const ours = photoAnswerFromFacts('TB336FU', 'TB334FU', [read('TB334FU', 2)], T);
    ok(ours && ours.answer === 'ours' && ours.photo === 2 && /TB334FU/.test(ours.seen), 'the photo read equals our correction: settled by the photo', JSON.stringify(ours));
    const listing = photoAnswerFromFacts('TB336FU', 'TB334FU', [read('TB336FU', 2)], T);
    ok(listing && listing.answer === 'listing', 'the photo read equals the title: the title is right, our knowledge was not', JSON.stringify(listing));
    ok(photoAnswerFromFacts('TB336FU', 'TB334FU', [read('TB334FU', 2, 'an older title')], T) === null, 'a read made against an older title is ignored');
    ok(photoAnswerFromFacts('TB336FU', 'TB334FU', [read('Lenovo Tab', 2)], T) === null, 'a read that says neither stays out of it');
    ok(photoAnswerFromFacts('TB336FU', 'TB334FU', [read('TB334FU', 2), read('TB336FU', 3)], T) === null, 'two photos that disagree settle nothing');
    ok(photoAnswerFromFacts('TB336FU', 'TB334FU', undefined, T) === null && photoAnswerFromFacts('TB336FU', 'TB334FU', [], T) === null, 'no reads, no answer');
    ok(photoAnswerFromFacts('PS4', 'PS5', [read('PS5', 1)], T) === null, 'a part too short to compare is never matched (under 4 characters)');
    const ps = photoAnswerFromFacts('PlayStation 4 Pro', 'PlayStation 4', [{ fact: 'read:Model', value: 'PlayStation 4 Pro', evidence: 'the box reads PS4 Pro CUH-7215B', source: 'photo:2', content_hash: X.factsTextHash('Broken Sony PlayStation 4 Pro 500GB') }], 'Broken Sony PlayStation 4 Pro 500GB');
    const ps2 = photoAnswerFromFacts('PlayStation 4 Pro', 'PlayStation 4', [{ fact: 'read:Model', value: 'PlayStation 4', evidence: 'the box reads PS4 CUH-1115A', source: 'photo:2', content_hash: X.factsTextHash('Broken Sony PlayStation 4 Pro 500GB') }], 'Broken Sony PlayStation 4 Pro 500GB');
    ok(ps2 && ps2.answer === 'ours', 'and a photo that shows the plain one backs our correction', JSON.stringify(ps2));
    ok(ps && ps.answer === 'listing', 'a photo that shows a Pro does not back "it is not a Pro"', JSON.stringify(ps));
}

console.log('\n== 7. A sent-back row stays with the store; a Pro with an original\'s part number ==');
ok(goes.goesToBackfill({ status: 'open', backfill: false, returned_at: '2026-12-05T20:00:00Z', findings: [] }, ['restricted-word'], before) === false,
    'a row the DM sent back is never pulled into the backfill again');
ok(goes.goesToBackfill({ status: 'open', backfill: false, returned_at: '2026-12-05T20:00:00Z', findings: [] }, ['condition-missing'], before) === false,
    'not for a facts finding either');
ok(/backfill: false, returned_note/.test(titles), 'send-back clears the backfill flag so the store sees it');
{
    const re = new Function(between(titles, 'const PS4_PRO_NAME', '\nconst CONFLICTS') + '\nreturn { PS4_PRO_NAME, PS4_NOT_PRO_MPN };')();
    const hit = t => re.PS4_PRO_NAME.test(t) && re.PS4_NOT_PRO_MPN.test(t);
    ok(hit('Broken Sony PlayStation 4 Pro 500GB Console Gaming System Only CUH-1115A Read'), 'MPL PS4: Pro with CUH-1115A is a conflict');
    ok(hit('Sony PS4 Pro 1TB CUH-2215B'), 'a Slim number on a Pro is a conflict');
    ok(!hit('Sony PlayStation 4 Pro 1TB CUH-7215B'), 'a real Pro number is left alone');
    ok(!hit('Sony PlayStation 4 500GB CUH-1115A'), 'an original with its own number is left alone');
    ok(!hit('Sony PlayStation 4 Slim 1TB CUH-2215B'), 'a Slim with a Slim number is left alone');
}

console.log('\n' + (fails ? fails + ' FAILED' : 'all passed') + '\n');
process.exit(fails ? 1 : 0);

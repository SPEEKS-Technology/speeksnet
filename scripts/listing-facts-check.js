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
const rule = new Function('isCheckoutSku', 'BROKEN_WORD', 'functionalityFacts', 'EBAY_TITLE_MAX', 'row', 'extra', 'title', 'original',
    'var findings = [], fixable = false;\n' + ruleSrc + '\nreturn { findings: findings, title: title, fixable: fixable };')
    .bind(null, isCheckoutSku, BROKEN_WORD, X.functionalityFacts, 80);
const run = (title, func, sku) => rule({ sku: sku || 'KS01-5457B-E3' }, { functionality: func }, title, title);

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

console.log('\n' + (fails ? fails + ' FAILED' : 'all passed') + '\n');
process.exit(fails ? 1 : 0);

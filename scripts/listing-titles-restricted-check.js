// PayMore / eBay restricted words (Ethan, 2026-12-05). RESTRICTED_WORDS and
// stripRestricted are lifted whole from the source and run on titles, so the
// list and the tidy-up are what is tested, not a copy.
//
// Run: node scripts/listing-titles-restricted-check.js
const fs = require('fs');
const path = require('path');
const src = fs.readFileSync(path.join(__dirname, '..', 'supabase', 'functions',
    'listing-titles', 'index.ts'), 'utf8').replace(/\r\n/g, '\n');

let fails = 0;
const ok = (c, l, g) => { console.log('  ' + (c ? 'PASS ' : 'FAIL ') + l + (g === undefined ? '' : '   ' + g)); if (!c) fails++; };

const i = src.indexOf('const RESTRICTED_WORDS');
const j = src.indexOf('\nconst RESTRICTED_BACKFILL_CODES', i);
if (i < 0 || j < 0) { console.error('could not slice the list'); process.exit(1); }
const code = src.slice(i, j)
    .replace('const RESTRICTED_WORDS: { re: RegExp; label: string; to: string | null; why: string; condition?: boolean }[] =', 'const RESTRICTED_WORDS =')
    .replace('function stripRestricted(t: string): { title: string; hits: typeof RESTRICTED_WORDS }', 'function stripRestricted(t)')
    .replace('const hits: typeof RESTRICTED_WORDS = [];', 'const hits = [];');
const strip = new Function(code + '\nreturn { strip: stripRestricted, list: RESTRICTED_WORDS };')();

const fix = (t, want, labels) => {
    const r = strip.strip(t);
    ok(r.title === want && (!labels || r.hits.map(h => h.label).join('|') === labels),
        t + '  ->  ' + r.title, r.title === want ? '' : 'wanted: ' + want);
};
const same = (t, l) => { const r = strip.strip(t); ok(r.hits.length === 0 && r.title === t, l || 'untouched: ' + t); };

ok(strip.list.length === 9, 'nine words in the list (XXX is deliberately not one)');
fix('Apple iPhone 13 128GB AT&T Blue', 'Apple iPhone 13 128GB Blue', 'AT&T');
fix('Apple iPhone 13 128GB AT & T Blue', 'Apple iPhone 13 128GB Blue', 'AT&T');
fix('Samsung Galaxy S21 Bad IMEI 128GB', 'Samsung Galaxy S21 128GB', 'Bad IMEI');
fix('Apple iPad 9th Gen Bad Battery 64GB', 'Apple iPad 9th Gen 64GB', 'Bad Battery');
fix('Cracked Screen Samsung Galaxy S21 128GB', 'Damaged Screen Samsung Galaxy S21 128GB', 'Cracked');
fix('Damaged Cracked Screen Samsung Galaxy S21', 'Damaged Screen Samsung Galaxy S21', 'Cracked');
fix('Genuine Apple 20W USB-C Power Adapter', 'Apple 20W USB-C Power Adapter', 'Genuine');
fix('Nintendo Switch Console (Genuine)', 'Nintendo Switch Console', 'Genuine');
fix('Pokemon Sapphire GameStop Edition', 'Pokemon Sapphire Edition', 'GameStop');
fix('Factory Sealed Nintendo Switch Game', 'Factory Nintendo Switch Game', 'Sealed');
fix('Untested Dell XPS 13 9310', 'Dell XPS 13 9310', 'Untested');
fix('Tested Working Sony PlayStation 5', 'Working Sony PlayStation 5', 'Tested');
fix('Genuine Cracked Untested Apple iPhone 12', 'Damaged Apple iPhone 12', 'Cracked|Genuine|Untested');
fix('GAMESTOP Edition Xbox 360 - Genuine', 'Edition Xbox 360', 'GameStop|Genuine');

same('Apple iPhone 13 Pro Max 128GB Unlocked', 'a clean title is left alone');
same('Samsung ATT-100 Speaker', 'ATT inside a model number is not AT&T');
same('Crackedscreen Protector Pack', 'a longer word that contains Cracked is not Cracked');
same('Contested Ground Board Game', 'a word that merely ends in -tested is not Tested');

// --- 2026-12-05 denials ------------------------------------------------------
// An emptied [ ] goes with the word (OVL + LEE Assassin's Creed II).
fix("Assassin's Creed II [GameStop] (Microsoft Xbox 360, 2009)", "Assassin's Creed II (Microsoft Xbox 360, 2009)", 'GameStop');
same("Halo 3 [Platinum Hits] (Microsoft Xbox 360, 2007)", 'a bracket with real words in it is left alone');

// The checkout exemption and the Broken-for-battery prefix are lifted whole too.
const h0 = src.indexOf('function isCheckoutSku');
const h1 = src.indexOf('\n// ======================= LISTING FACTS', h0);
if (h0 < 0 || h1 < 0) { console.error('could not slice the helpers'); process.exit(1); }
const helpers = new Function(src.slice(h0, h1)
    .replace('function isCheckoutSku(sku: string | null | undefined): boolean', 'function isCheckoutSku(sku)')
    .replace('function withBrokenForBattery(title: string, hits: { label: string }[]): string', 'function withBrokenForBattery(title, hits)')
    + '\nreturn { isCheckoutSku, withBrokenForBattery };')();
ok(helpers.isCheckoutSku('MO02-2621A-CheckOut') && helpers.isCheckoutSku('MO02-2621A-checkout'), 'a -CheckOut SKU is exempt');
ok(!helpers.isCheckoutSku('KS01-6550B4-CB1R1') && !helpers.isCheckoutSku('MO02-2621A-E3') && !helpers.isCheckoutSku(null), 'an ordinary SKU is not');
const brk = (t) => { const r = strip.strip(t); return helpers.withBrokenForBattery(r.title, r.hits); };
ok(brk('AT&T Apple iPhone XS Max 256GB 18.1.1 A1921 BAD IMEI BATT') === 'Broken Apple iPhone XS Max 256GB 18.1.1 A1921 BATT',
    'XS Max: AT&T and Bad IMEI go, BATT stays, Broken goes on the front', brk('AT&T Apple iPhone XS Max 256GB 18.1.1 A1921 BAD IMEI BATT'));
ok(brk('Apple iPad 9th Gen Bad Battery 64GB') === 'Broken Apple iPad 9th Gen 64GB', 'Bad Battery removed -> Broken at the front', brk('Apple iPad 9th Gen Bad Battery 64GB'));
ok(brk('Broken AT&T Apple iPhone 12 BATT') === 'Broken Apple iPhone 12 BATT', 'never says Broken twice', brk('Broken AT&T Apple iPhone 12 BATT'));
ok(brk('AT&T Apple iPhone 13 128GB Blue') === 'Apple iPhone 13 128GB Blue', 'no battery word, no Broken added', brk('AT&T Apple iPhone 13 128GB Blue'));
ok(helpers.withBrokenForBattery('Apple iPhone 11 128GB Black', []) === 'Apple iPhone 11 128GB Black', 'a clean title is untouched');

console.log(fails ? '\n' + fails + ' FAILED' : '\nall passed');
process.exit(fails ? 1 : 0);

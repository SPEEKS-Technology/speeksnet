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

console.log(fails ? '\n' + fails + ' FAILED' : '\nall passed');
process.exit(fails ? 1 : 0);

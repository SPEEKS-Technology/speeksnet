// Out-of-stock restricted-word search (Ethan, 2026-12-05): the title test that
// decides which zero-stock Shopify products are kept. titleHasRestricted is lifted
// with RESTRICTED_WORDS, so the list it uses is the real one. The Shopify and
// database calls are not run here.
//
// Run: node scripts/listing-titles-oos-check.js
const fs = require('fs');
const path = require('path');
const src = fs.readFileSync(path.join(__dirname, '..', 'supabase', 'functions',
    'listing-titles', 'index.ts'), 'utf8').replace(/\r\n/g, '\n');

let fails = 0;
const ok = (c, l) => { console.log('  ' + (c ? 'PASS ' : 'FAIL ') + l); if (!c) fails++; };

const i = src.indexOf('const RESTRICTED_WORDS');
const j = src.indexOf('\nfunction stripRestricted');
const k = src.indexOf('function titleHasRestricted');
const m = src.indexOf('\nasync function oosGql');
if (i < 0 || j < 0 || k < 0 || m < 0) { console.error('could not slice'); process.exit(1); }
const code = (src.slice(i, j) + '\n' + src.slice(k, m))
    .replace('const RESTRICTED_WORDS: { re: RegExp; label: string; to: string | null; why: string; condition?: boolean }[] =', 'const RESTRICTED_WORDS =')
    .replace('function titleHasRestricted(title: string): boolean', 'function titleHasRestricted(title)');
const has = new Function(code + '\nreturn titleHasRestricted;')();

ok(has('Genuine Apple 20W USB-C Power Adapter'), 'Genuine is kept');
ok(has('Apple iPhone 13 128GB AT&T Blue'), 'AT&T is kept');
ok(has('HP LAPTOP 17-CP2XXX 17.3" Ryzen 5'), 'an XXX model is kept');
ok(has('Cracked Screen Samsung Galaxy S21'), 'Cracked is kept');
ok(!has('Apple iPhone 13 Pro Max 128GB Unlocked'), 'a clean title is dropped');
ok(!has('Gildan Heavy Cotton T-Shirt XXXL Black'), 'a clothing size is dropped');
ok(!has('Samsung ATT-100 Speaker'), 'ATT in a model number is dropped');
ok(has('Cracked Genuine Apple iPhone') && has('Cracked Genuine Apple iPhone'), 'repeat calls stay consistent (regex state)');

console.log(fails ? '\n' + fails + ' FAILED' : '\nall passed');
process.exit(fails ? 1 : 0);

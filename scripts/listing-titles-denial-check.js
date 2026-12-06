// A reviewer's dismissal of a NAME finding has to survive the model rewording its
// doubt. BAL's Anker Prime dock (MO04-2540A-R4R2): dismissed 2026-12-02 with
// "A83B5 is the MPN for this product", back two days later on the same unchanged
// title as name-disputed (a different code for the same question), a label
// misread "A2X06" went to the store, and the store retitled a correct listing.
//
// The rule lives in deniedStill, a closure inside sweep(); it is lifted whole
// from the source and run against a hand-built `prior`.
//
// Run: node scripts/listing-titles-denial-check.js
const fs = require('fs');
const path = require('path');
const SRC = path.join(__dirname, '..', 'supabase', 'functions', 'listing-titles', 'index.ts');
const src = fs.readFileSync(SRC, 'utf8').replace(/\r\n/g, '\n');

let fails = 0;
const ok = (c, l) => { console.log('  ' + (c ? 'PASS ' : 'FAIL ') + l); if (!c) fails++; };

const i = src.indexOf('  const deniedStill = (');
const j = src.indexOf('\n  };\n', i);
if (i < 0 || j < 0) { console.error('could not slice deniedStill'); process.exit(1); }
const body = src.slice(i, j + 5)
    .replace(/\(productId: string, title: string, ebayTitle: string \| null,\s*codes: string\[\]\): boolean =>/,
             '(productId, title, ebayTitle, codes) =>')
    .replace(/\(c: string\) =>/g, '(c) =>')
    .replace(/\(f: any\)/g, '(f)');
const NAME_CODES = new Set(['name-garbled', 'name-wrong', 'name-disputed']);
let denied;
try {
    denied = (prior) => new Function('prior', 'NAME_CODES', body + '\nreturn deniedStill;')(prior, NAME_CODES);
} catch (e) { console.error('could not lift deniedStill: ' + e.message + '\n' + body.slice(0, 600)); process.exit(1); }

const T = 'Anker Prime Docking Station 140W Max TB5 Docking Station A83B5 Multi-Colored';
const row = (codes, title = T, status = 'denied') =>
    new Map([['p1', { status, current_title: title, ebay_title: null, findings: codes.map(code => ({ code })) }]]);

ok(denied(row(['name-wrong']))('p1', T, null, ['name-disputed']) === true,
   'dismissed name-wrong, same title, now name-disputed: stays dismissed');
ok(denied(row(['name-garbled']))('p1', T, null, ['name-wrong']) === true,
   'dismissed name-garbled, now name-wrong: stays dismissed');
ok(denied(row(['name-disputed']))('p1', T, null, ['name-disputed']) === true,
   'same code as before: stays dismissed (unchanged behaviour)');
ok(denied(row(['name-wrong']))('p1', T + ' X', null, ['name-wrong']) === false,
   'the store changed the title: it is new work');
ok(denied(row(['name-wrong']))('p1', T, null, ['name-wrong', 'title-too-long']) === false,
   'a NON-name code that was not dismissed still reopens it');
ok(denied(row(['name-wrong']))('p1', T, null, ['title-too-long']) === false,
   'a different kind of finding is not covered by a name dismissal');
ok(denied(row(['name-wrong'], T, 'open'))('p1', T, null, ['name-wrong']) === false,
   'a row that was never denied is not held');
ok(denied(new Map())('p1', T, null, ['name-wrong']) === false, 'no prior row: not held');

console.log(fails ? '\n' + fails + ' FAILED' : '\nall passed');
process.exit(fails ? 1 : 0);

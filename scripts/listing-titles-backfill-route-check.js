// Where a restricted-word finding goes (Ethan, 2026-12-05): listings made before
// the rule shipped go to the DM's backfill, newer ones are normal store findings,
// and a row already in backfill never leaves it. goesToBackfill is lifted whole.
//
// Run: node scripts/listing-titles-backfill-route-check.js
const fs = require('fs');
const path = require('path');
const src = fs.readFileSync(path.join(__dirname, '..', 'supabase', 'functions',
    'listing-titles', 'index.ts'), 'utf8').replace(/\r\n/g, '\n');

let fails = 0;
const ok = (c, l) => { console.log('  ' + (c ? 'PASS ' : 'FAIL ') + l); if (!c) fails++; };

const i = src.indexOf('const RESTRICTED_BACKFILL_CODES');
const j = src.indexOf('\n// modelReal: true it exists', i);
if (i < 0 || j < 0) { console.error('could not slice'); process.exit(1); }
const code = src.slice(i, j)
    .replace('function goesToBackfill(prior: any, codes: string[], listedAt: string | null | undefined): boolean', 'function goesToBackfill(prior, codes, listedAt)')
    .replace('.some((f: any) =>', '.some((f) =>').replace('.some(c => RESTRICTED', '.some(c => RESTRICTED');
const go = new Function(code + '\nreturn goesToBackfill;')();

const OLD = '2026-11-02T15:00:00Z', NEW = '2026-12-05T23:30:00Z';
ok(go(undefined, ['restricted-word'], OLD) === true, 'an OLD listing with a restricted word goes to the backfill');
ok(go(undefined, ['incomplete-model'], OLD) === true, 'an OLD listing with an XXX model goes to the backfill');
ok(go(undefined, ['restricted-word'], NEW) === false, 'a listing made AFTER the rule shipped stays a normal store finding');
ok(go(undefined, ['restricted-word'], null) === false, 'no listing date: not guessed into the backfill');
ok(go(undefined, ['missing-screen-size'], OLD) === false, 'an old listing with only another finding is untouched');
ok(go({ backfill: true, status: 'open', findings: [] }, ['missing-screen-size'], NEW) === true, 'a row already in the backfill stays there');
ok(go({ backfill: false, status: 'open', findings: [{ code: 'missing-screen-size' }] }, ['restricted-word', 'missing-screen-size'], OLD) === false,
   "a store's open finding about something else is not moved out from under them");
ok(go({ backfill: false, status: 'open', findings: [{ code: 'restricted-word' }] }, ['restricted-word'], OLD) === true,
   'an open row whose only finding is the restricted word moves');
ok(go({ backfill: false, status: 'clean', findings: [] }, ['restricted-word'], OLD) === true, 'a clean row that now has the finding moves');
ok(go({ backfill: false, out_of_stock: true, status: 'open', findings: [{ code: 'incomplete-model' }] }, ['incomplete-model'], OLD) === false,
   'an out-of-stock row moved to its store is not pulled back into the backfill');
ok(go({ backfill: true, out_of_stock: true, status: 'open', findings: [] }, ['incomplete-model'], OLD) === true, 'an out-of-stock row in the backfill stays there');

console.log(fails ? '\n' + fails + ' FAILED' : '\nall passed');
process.exit(fails ? 1 : 0);

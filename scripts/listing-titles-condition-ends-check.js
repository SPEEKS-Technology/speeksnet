// "Broken … BROKEN": a condition word at both ends of the title says it twice.
// Ethan, 2026-12-05 (MPL iPhone 13 Pro Max, MO03-3680B-E4). The block is lifted
// whole from analyse() and run on the five real titles it was written for, plus
// the ones it must leave alone.
//
// Run: node scripts/listing-titles-condition-ends-check.js
const fs = require('fs');
const path = require('path');
const src = fs.readFileSync(path.join(__dirname, '..', 'supabase', 'functions',
    'listing-titles', 'index.ts'), 'utf8').replace(/\r\n/g, '\n');

let fails = 0;
const ok = (c, l, g) => { console.log('  ' + (c ? 'PASS ' : 'FAIL ') + l + (g === undefined ? '' : '   ' + g)); if (!c) fails++; };

const i = src.indexOf('  const COND_ENDS = ');
const j = src.indexOf('\n  // ⚠️ RESTRICTED WORDS', i);
if (i < 0 || j < 0) { console.error('could not slice the rule'); process.exit(1); }
const block = src.slice(i, j);
const run = (t) => new Function('original', 'title', 'findings', 'fixable',
    block + '\nreturn { findings: findings, title: title, fixable: fixable };')(t, t, [], false);

const hit = (t, want) => {
    const r = run(t);
    ok(r.findings.length === 1 && r.findings[0].code === 'repeated-condition' && r.title === want,
        'fixes: ' + t, r.title);
};
const leave = (t, l) => {
    const r = run(t);
    ok(r.findings.length === 0 && r.title === t, l || 'leaves: ' + t);
};

hit('Broken Unlocked Apple iPhone 13 Pro Max 128GB 27.2.1 MLEG3LL/A BROKEN',
    'Broken Unlocked Apple iPhone 13 Pro Max 128GB 27.2.1 MLEG3LL/A');
hit('Broken Unlocked Apple iPhone 12 Pro Max 128GB 27.2.1 MG9R3LL/A BROKEN',
    'Broken Unlocked Apple iPhone 12 Pro Max 128GB 27.2.1 MG9R3LL/A');
hit('Broken Unlocked Apple iPhone 12 256GB 27.0.1 MGF03LL/A BROKEN',
    'Broken Unlocked Apple iPhone 12 256GB 27.0.1 MGF03LL/A');
hit('Broken WiFi Only Apple iPad 10th Gen 64GB 26.7 MPQ13LL/A Broken',
    'Broken WiFi Only Apple iPad 10th Gen 64GB 26.7 MPQ13LL/A');
hit('Broken PANASONIC 3DO FZ-1 HOME CONSOLE FZ-1 Broken',
    'Broken PANASONIC 3DO FZ-1 HOME CONSOLE FZ-1');

leave('Broken Screen Samsung Galaxy S21 128GB No Power', 'a different closing claim is left alone');
leave('Parts Only Dell XPS 13 9310 For Parts', 'a word that is not the same word is left alone');
leave('Broken iPhone 13 BROKEN', 'too little between the two words is left alone');
leave('Apple iPhone 13 Pro Max 128GB Unlocked BROKEN', 'a condition only at the end is left alone');
leave('Broken Apple iPhone 13 Pro Max 128GB Unlocked', 'a condition only at the start is left alone');
leave('Nintendo Switch OLED Console Sealed Bundle Pokemon', 'a title without a repeated condition is left alone');

console.log(fails ? '\n' + fails + ' FAILED' : '\nall passed');
process.exit(fails ? 1 : 0);

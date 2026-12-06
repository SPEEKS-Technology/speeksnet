// "THE LISTING GETS THE LAST WORD ON ITS OWN IDENTITY."
//
// The name check judges "against outside product knowledge, not against your own
// listing" — by design, because that is the only way to catch a name that is
// wrong in every field at once. But it was never shown the listing's own fields,
// so it confidently proposed overwriting them. The first three denials anyone
// bothered to write a note about were all this same bug:
//
//   MPN = T43WD-40      → "not a real product name, it means T34w-40"
//   Platform = Xbox One → "there is no Xbox One release, use Xbox 360"
//   Type = microSD Card → "the part number says Portable SSD"
//
// ⚠️ AND APPROVING WOULD HAVE MADE IT WORSE. name-wrong is in CORRECTING_CODES,
// so the fix rewrites the spec fields that "still state something false" — it
// would have overwritten the very MPN and Platform that were right, inside the
// description a customer reads.
//
// ⚠️ DOWNGRADED, NOT SUPPRESSED, and section 3 is the reason. Going quiet
// whenever the listing agrees with itself would lose the Sony a7 IV mangled to
// "OX 7 IV" — the case where a lister typed one error into every field, which is
// the single most valuable thing this check has ever caught.
//
// What it asserts:
//    1. all three real denials now raise name-disputed, not name-wrong/garbled
//    2. and nothing is proposed: no suggested title, never fixable
//    3. a garbled name the listing does NOT vouch for still gets corrected
//    4. only IDENTITY fields can veto — Color or Screen Size cannot
//    5. the wording tells the reviewer what to do with both outcomes
//
// Run: node scripts/listing-titles-name-dispute-check.js
const fs = require('fs');
const path = require('path');
const SRC = path.join(__dirname, '..', 'supabase', 'functions', 'listing-titles', 'index.ts');

let fails = 0;
const ok = (c, l, g) => {
    console.log('  ' + (c ? 'PASS ' : 'FAIL ') + l + (g === undefined ? '' : '   ' + g));
    if (!c) fails++;
};

const src = fs.readFileSync(SRC, 'utf8').replace(/\r\n/g, '\n');
const between = (from, to) => {
    const i = src.indexOf(from), j = src.indexOf(to, i);
    if (i < 0 || j < 0) throw new Error('could not slice ' + from.slice(0, 40));
    return src.slice(i, j);
};

// ⚠️ THE DECISION, LIFTED WHOLE. analyse() is 400 lines and needs a Shopify row,
// so what is lifted is the block that decides WHICH finding to raise, wrapped in
// a function taking the same names it reads. Anything less and the harness would
// be testing a paraphrase of the rule rather than the rule.
const strip = s => s
    .replace(/:\s*Record<[^>]*>(\s*\|\s*undefined)?/g, '')
    // changedSpan / typoDistance / isMisspelling / listingSaysItself's cover
    .replace(/\)\s*:\s*(number|boolean|string|\[number,\s*number\])\s*\{/g, ') {')
    .replace(/(\w)\??\s*:\s*\[number,\s*number\]/g, '$1')
    .replace(/:\s*number\[\]\[\]/g, '')
    .replace(/(\w+)\s*:\s*number\b(?=\s*[,)])/g, '$1')
    .replace(/([(,]\s*)(\w+)\s*:\s*string\[\]/g, '$1$2')
    .replace(/\(\s*(\w+)\s*:\s*string\s*\)/g, '($1)')
    .replace(/\(\s*(\w+)\s*:\s*string\s*,/g, '($1,')
    .replace(/,\s*(\w+)\s*:\s*string\s*\)/g, ', $1)')
    // fieldBacksCorrection: string parameters in the MIDDLE of the list, an
    // optional one, and an object-or-null return type.
    .replace(/([(,]\s*)(\w+)\??\s*:\s*string\b/g, '$1$2')
    .replace(/\)\s*:\s*\{[^{}]*\}\s*\|\s*null\s*\{/g, ') {');

const helpers = strip([
    between('const decodeEnt = ', '\n\n'),
    between('const norm = ', '\n\n'),
    between('const tokens = ', '\n\n'),
    between('const IDENTITY_FIELDS = [', '\n\ntype NameVerdict'),
    between('function listingSaysItself', '\n\n// How many notes nobody has carried'),
    between('function fieldBacksCorrection', '\n\n// ⚠️ A PART-NUMBER FAMILY'),
    // KNOWN_FAMILIES (2026-12-05): the one declaration with a typed array.
    between('const KNOWN_FAMILIES', '\n\n// ⚠️ EVERY FAILED DESIGN')
        .replace(/const KNOWN_FAMILIES:[^=]*=/, 'const KNOWN_FAMILIES ='),
    // labelAlone (2026-11-23) asks whether the disputed text is a part code.
    between('function hasPartCode', '\n\n// The label answer'),
].join('\n\n'));

// ⚠️ SLICED SHORT ON PURPOSE, so the closing brace is added here. The slice ends
// before the "Quote not found" comment, which sits INSIDE the outer `if` — so
// the outer brace is still open at that point and the harness closes it.
const decision = strip(between(
    '  if (nameVerdict && nameVerdict.verdict !== "ok") {',
    '\n    // Quote not found in the title')) + '\n}';

let decide;
try {
    decide = new Function('nameVerdict', 'title', 'extra',
        'var EBAY_TITLE_MAX = 80;\n' + helpers
        + '\nvar findings = [], fixable = false;\n' + decision
        + '\nreturn { findings: findings, title: title, fixable: fixable };');
} catch (e) {
    console.error('could not lift the decision:\n' + e.message);
    console.error('\n--- decision block ---\n' + decision.slice(0, 900));
    process.exit(1);
}

const run = (title, verdict, specs) =>
    decide(verdict, title, { specs: specs || {} });

// --- the three real denials, with the fields ?peek= actually returned ---------
console.log('\n== 1. The three notes people wrote ==');
const CASES = [
    { what: 'Lenovo monitor',
      title: 'Lenovo 34" T43WD-40 WQHD VA Business Monitor',
      v: { verdict: 'garbled', wrong_text: 'T43WD-40', correct_text: 'T34w-40',
           why: 'Lenovo model numbers encode panel size; a 34" is a T34w' },
      specs: { Brand: 'Lenovo', MPN: 'T43WD-40', Type: 'Business Monitor',
               'Screen Size': '34"' },
      field: 'MPN' },
    { what: 'Black Ops II',
      title: 'Call of Duty: Black Ops II (Microsoft Xbox One, 2018)',
      v: { verdict: 'wrong', wrong_text: 'Microsoft Xbox One',
           correct_text: 'Microsoft Xbox 360',
           why: 'Black Ops II released on Xbox 360 in 2012' },
      specs: { Platform: 'Microsoft Xbox One', 'Release Year': '2018' },
      field: 'Platform' },
    { what: 'SanDisk',
      title: 'SanDisk Extreme 2TB 30MB/s V30 microSD Card 4K SDSSDE61-2T00-G25',
      v: { verdict: 'wrong', wrong_text: 'microSD Card', correct_text: 'Portable SSD',
           why: 'Part number SDSSDE61-2T00-G25 is a SanDisk Extreme Portable SSD' },
      specs: { Brand: 'SanDisk', Model: 'Extreme', MPN: 'SDSSDE61-2T00-G25',
               Type: 'microSD Card' },
      field: 'Type' },
    // ⚠️ MPL's Rokinon, denied 2026-09-04: "This is a 2.2 lens. Shown in the
    // pictures". The same bug on a field IDENTITY_FIELDS had not reached.
    //
    // Worth keeping because our knowledge was RIGHT about the lens everyone
    // knows — the 16mm ED AS UMC CS is f/2.0 — and still lost. Samyang/Rokinon
    // sell the CINE version of that optic marked T2.2, so 2.2 on the barrel is
    // a real marking on a real variant. A check that cannot be wrong about a
    // famous product is a check that has not met the second version of it.
    { what: 'Rokinon lens',
      title: 'Rokinon AS UMC CS 16mm f/2.2 EF For Canon EF Mount Manual Lens',
      v: { verdict: 'wrong', wrong_text: 'f/2.2', correct_text: 'f/2.0',
           why: 'The Rokinon 16mm ED AS UMC CS lens is f/2.0' },
      specs: { Brand: 'Rokinon', Model: 'AS UMC CS', Collection: 'Camera Lens',
               'Maximum Aperture': 'f/2.2' },
      field: 'Maximum Aperture' },
    // ⚠️ OVL Dell Precision 5520, denied 2026-09-28: "Suggesting a different
    // processor, this is incorrect." Photo 3 is Windows reporting the 6820HQ;
    // the bottom plate says Precision 5520. Our "the 5520 is Kaby Lake" was wrong.
    { what: 'Dell Precision 5520',
      title: 'Dell Precision 5520 15.6" i7-6820HQ 2.7GHz 32GB RAM 512GB SSD Quadro M1200',
      v: { verdict: 'wrong', wrong_text: 'i7-6820HQ 2.7GHz', correct_text: 'i7-7820HQ 2.9GHz',
           why: 'The Precision 5520 shipped with 7th-gen Kaby Lake CPUs, not the 6820HQ' },
      specs: { Brand: 'Dell', Model: 'Precision', MPN: '5520', 'Release Year': '2018',
               'Screen Size': '15.6"', Processor: 'i7-6820HQ', Color: 'Silver' },
      field: 'Processor' },
    // ⚠️ LEE Kingston HyperX Fury, denied 2026-09-24: "ITS 2X4 STICKS TO = 8GB".
    // HX424C15FB/4 is one 4GB stick, and the photos show two of them.
    { what: 'Kingston 2x4GB',
      title: 'Kingston HyperX Fury 8GB (2x4GB) RAM DDR4 2400MHz HX424C15FB/4',
      v: { verdict: 'wrong', wrong_text: '8GB (2x4GB)', correct_text: '4GB',
           why: 'Part number HX424C15FB/4 is a single 4GB module, not an 8GB kit' },
      specs: { Brand: 'Kingston', Model: 'HyperX Fury', MPN: 'HX424C15FB/4',
               'Memory Size': '8GB (2x4GB) RAM' },
      field: 'Memory Size' },
    // 2026-11-05: three name-wrong one-clicks that overruled the listing's own
    // field. A capacity field and a one-character part-code tie both dispute now.
    { what: 'PS5 Slim 825GB',
      title: 'Sony PlayStation 5 Slim Digital PS5 825GB White Console Gaming System CFI-2115',
      v: { verdict: 'wrong', wrong_text: '825GB', correct_text: '1TB',
           why: 'PS5 Slim Digital models have a 1TB SSD' },
      specs: { Brand: 'Sony', Model: 'PlayStation 5 Slim Digital PS5', MPN: 'CFI-2115',
               'Storage Capacity': '825GB', Color: 'White' },
      field: 'Storage Capacity' },
    { what: 'Samsung T7 2TB',
      title: 'Samsung 2.5" T7 2TB USB-C to USB-C SSD MU-PE1T0S/AM',
      v: { verdict: 'wrong', wrong_text: '2TB', correct_text: '1TB',
           why: 'Part number MU-PE1T0S/AM designates a 1TB drive' },
      specs: { Brand: 'Samsung', Model: 'T7', MPN: 'MU-PE1T0S/AM', Capacity: '2TB' },
      field: 'Capacity' },
    { what: 'ADATA 38 vs 28',
      title: 'ADATA AD4U266638G19-B 8GB (1x8GB) RAM DDR4 2666MHz AD4U266628G19-B',
      v: { verdict: 'wrong', wrong_text: 'AD4U266638G19-B', correct_text: 'AD4U266628G19-B',
           why: 'Title part number contradicts the MPN field', evidence_field: 'MPN' },
      specs: { Brand: 'ADATA', Model: 'AD4U266638G19-B', MPN: 'AD4U266628G19-B' },
      field: 'Model' },
];
for (const c of CASES) {
    const r = run(c.title, c.v, c.specs);
    const f = r.findings[0] || {};
    ok(r.findings.length === 1, `${c.what}: one finding`, String(r.findings.length));
    ok(f.code === 'name-disputed', `${c.what}: it is name-disputed`, f.code);
    // ⚠️ THE TITLE MUST NOT MOVE. This is the whole point — the old branch
    // rewrote `title` in place and set fixable, which is what put a one-click
    // Approve on a correction that was wrong.
    ok(r.title === c.title, `${c.what}: the title is untouched`);
    ok(r.fixable === false, `${c.what}: and nothing is offered to approve`);
    ok(f.fixable === false, `${c.what}: the finding is not fixable either`);
    ok(f.severity === 1, `${c.what}: lowest severity, it is not a claim of wrong`,
       String(f.severity));
    ok(new RegExp(c.field).test(f.says || ''), `${c.what}: it names the field that disagrees`,
       c.field);
}

console.log('\n== 2. It says what we recommend, and what to look at ==');
{
    // ⚠️ REWORDED 2026-10-05. "Nothing here settles it" handed the question back,
    // and MPL dismissed five of these in under a minute. A dispute now leads with
    // the change we recommend, the whole title, and the one thing to check.
    const v = Object.assign({ check: 'the model number on the label on the back' }, CASES[0].v);
    const f = run(CASES[0].title, v, CASES[0].specs).findings[0];
    ok(/^We recommend "T34w-40" in place of "T43WD-40"/.test(f.says),
       'it leads with the recommendation', f.says);
    ok(/Recommended title: "Lenovo 34" T34w-40 WQHD VA Business Monitor"/.test(f.says),
       'and gives the whole recommended title', f.says);
    ok(/not one click because the listing's own MPN says "T43WD-40"/.test(f.says),
       'and says why it is not one click');
    ok(/Lenovo model numbers encode panel size/.test(f.says),
       'the original reasoning is kept, not thrown away');
    ok(/check the model number on the label on the back/.test(f.warn),
       'the warn names the one thing to check', f.warn);
    ok(/dismiss this/i.test(f.warn), 'if the listing is right: dismiss');
    ok(/change the title and the MPN field in Shopify/.test(f.warn),
       'if the field is wrong: change both');
    // ⚠️ THE TRAP WORTH NAMING. Correcting only the title leaves the spec field
    // still saying the old thing, in the description a customer reads.
    ok(/correcting the\s+title alone/i.test(f.warn),
       'and it warns that a title-only fix leaves the field behind');
    // No check from the model: it still says something a person can do.
    const g = run(CASES[0].title, CASES[0].v, CASES[0].specs).findings[0];
    ok(/check the item itself/.test(g.warn), 'with no check given, it says to check the item');
}

console.log('\n== 3. A name the listing does NOT vouch for is still corrected ==');
{
    // The Sony a7 IV mangled to "OX 7 IV" — the single most valuable catch this
    // check has made. Nothing in the listing states it, so nothing vetoes it.
    const r = run('Sony OX 7 IV 33MP Mirrorless Digital Camera',
        { verdict: 'garbled', wrong_text: 'OX 7 IV', correct_text: 'a7 IV',
          why: 'The alpha character was mangled' },
        { Brand: 'Sony', Type: 'Mirrorless Camera' });
    const f = r.findings[0] || {};
    ok(f.code === 'name-garbled', 'it is still name-garbled', f.code);
    ok(/a7 IV/.test(r.title), 'and the correction is still applied', r.title);
    ok(r.fixable === true, 'and still offered as a one-click fix');
}

console.log('\n== 4. Only IDENTITY fields can veto a correction ==');
{
    // ⚠️ NOT ALL SPECS. An incidental field holding the same words must not
    // protect them — otherwise a Color of "Red" vetoes every fix mentioning red.
    const r = run('Sony OX 7 IV 33MP Mirrorless Digital Camera',
        { verdict: 'garbled', wrong_text: 'OX 7 IV', correct_text: 'a7 IV' },
        { Color: 'OX 7 IV', 'Screen Size': 'OX 7 IV' });
    ok((r.findings[0] || {}).code === 'name-garbled',
       'Color and Screen Size do not veto', (r.findings[0] || {}).code);
    // Move the same words into an identity field and it flips.
    const r2 = run('Sony OX 7 IV 33MP Mirrorless Digital Camera',
        { verdict: 'garbled', wrong_text: 'OX 7 IV', correct_text: 'a7 IV' },
        { Model: 'OX 7 IV' });
    ok((r2.findings[0] || {}).code === 'name-disputed',
       'but Model does', (r2.findings[0] || {}).code);
    // A listing with no spec table at all must behave exactly as before.
    const r3 = run('Sony OX 7 IV 33MP Mirrorless Digital Camera',
        { verdict: 'garbled', wrong_text: 'OX 7 IV', correct_text: 'a7 IV' }, {});
    ok((r3.findings[0] || {}).code === 'name-garbled',
       'and no spec table changes nothing', (r3.findings[0] || {}).code);
    // ⚠️ FOCAL LENGTH IS IN THE LIST WITHOUT A DENIAL BEHIND IT, so it gets its
    // own assertion rather than riding on the Rokinon case above. A lens is
    // named by its length as much as by its aperture, and "16mm should be 14mm"
    // is the identical failure waiting to happen.
    const r4 = run('Rokinon AS UMC CS 16mm f/2.2 EF For Canon EF Mount Manual Lens',
        { verdict: 'wrong', wrong_text: '16mm', correct_text: '14mm',
          why: 'The AS UMC CS in this mount is the 14mm' },
        { Brand: 'Rokinon', 'Focal Length': '16mm' });
    ok((r4.findings[0] || {}).code === 'name-disputed',
       'and Focal Length vetoes too', (r4.findings[0] || {}).code);
}

console.log('\n== 4b. "2280mm" is fixed, field and all (reversed 2026-09-30) ==');
{
    // Held back as house style after the SN570 denial (09-15), then denied again
    // on the SN580 (09-25). Ethan, 09-30: the tool is there to say what to change
    // it TO. 2280 is a size CODE (22 x 80); "2280mm" is 2.28 metres, and nobody
    // searching "2280" matches it. Both drives, both verdicts the model gives.
    for (const [model, gen] of [['Blue SN570', '3.0'], ['Blue SN580', '4.0']]) {
        const title = `Western Digital WD 2280mm ${model} 1TB M.2 NVMe Gen ${gen} x 4 SSD`;
        for (const verdict of ['garbled', 'wrong']) {
            const r = run(title,
                { verdict, wrong_text: '2280mm', correct_text: '2280',
                  why: 'M.2 form factor is 2280, not "2280mm"' },
                { Brand: 'Western Digital WD', Model: model,
                  'Sub-Collection': 'Hard Drive (HDD, SSD)', 'Form Factor': '2280mm' });
            const f = r.findings[0] || {};
            ok(f.code === 'name-garbled', `${model} (${verdict}): an ordinary fix`, f.code);
            ok(r.fixable === true && r.title === title.replace('2280mm', '2280'),
               `${model} (${verdict}): 2280mm -> 2280 is offered`, r.title);
            ok(/Form Factor has the same mistake/.test(f.says || ''),
               `${model} (${verdict}): and it says the field gets corrected too`, f.says);
        }
    }
    // ⚠️ ONLY the unit comes off. Form Factor still vetoes any other change.
    const r = run('Western Digital WD 2280mm Blue SN580 1TB M.2 NVMe SSD',
        { verdict: 'wrong', wrong_text: '2280mm', correct_text: '2230' },
        { 'Form Factor': '2280mm' });
    ok((r.findings[0] || {}).code === 'name-disputed',
       'a different size is still disputed', (r.findings[0] || {}).code);
}

console.log('\n== 5. The existing guards still hold ==');
{
    // A placeholder correction must still be dropped entirely — the guard that
    // stopped "[actual game title]" reaching a live storefront.
    const r = run('v (Neo Geo MVS, 1994)',
        { verdict: 'wrong', wrong_text: 'v', correct_text: '[actual game title]' },
        { Platform: 'Neo Geo MVS' });
    ok(r.findings.length === 0, 'a placeholder correction raises nothing',
       String(r.findings.length));
    // A quote the model could not point at is still dropped.
    const r2 = run('Lenovo 34" T43WD-40 Monitor',
        { verdict: 'wrong', wrong_text: 'NOT IN THE TITLE', correct_text: 'x' },
        { MPN: 'NOT IN THE TITLE' });
    ok(r2.findings.length === 0, 'an unquotable claim raises nothing',
       String(r2.findings.length));
    // verdict ok raises nothing, spec table or not.
    ok(run('Anything', { verdict: 'ok' }, { MPN: 'x' }).findings.length === 0,
       'an ok verdict raises nothing');
}

console.log('\n== 6. A field vouches only if it states the part being changed (LEE Anne Pro, 2026-09-19) ==');
{
    // "Anne Pro 01" -> "Anne Pro 2". Brand = "Anne Pro" held the longest window,
    // so the row went name-disputed and named Brand as the field to doubt. The
    // only thing in question was "01", and Model = II agrees with the fix.
    const title = 'Anne Pro 01 Wireless Keyboard Black';
    const v = { verdict: 'wrong', wrong_text: 'Anne Pro 01', correct_text: 'Anne Pro 2',
                why: 'Model is the Anne Pro 2, not "01"' };
    const specs = { Brand: 'Anne Pro', Model: 'II', MPN: 'N/A', Type: 'Wireless Keyboard',
                    'Sub-Collection': 'Keyboard/Mouse', Collection: 'PC/USB Peripherals',
                    Color: 'Black' };
    const r = run(title, v, specs);
    const f = r.findings[0] || {};
    ok(f.code === 'name-wrong', 'it is name-wrong, not name-disputed', f.code);
    ok(r.title === 'Anne Pro 2 Wireless Keyboard Black', 'and the correction is applied', r.title);
    ok(r.fixable === true, 'and offered to approve');
    // The rule still bites when a field really does state the changed part.
    const r2 = run(title, v, Object.assign({}, specs, { Model: 'Anne Pro 01' }));
    ok((r2.findings[0] || {}).code === 'name-disputed',
       'but a Model of "Anne Pro 01" still vetoes it', (r2.findings[0] || {}).code);
}

console.log('\n== 7. A respelling is a fix, even when a field has the same typo (OVL, 2026-09-22) ==');
{
    const TYPOS = [
        { what: 'Sansui receiver', field: 'Type',
          title: 'Sansui Stereo System 3300 Stereo Reviever 3300',
          fixed: 'Sansui Stereo System 3300 Stereo Receiver 3300',
          v: { wrong_text: 'Reviever', correct_text: 'Receiver', why: '"Receiver" is misspelled' },
          specs: { Brand: 'Sansui', Model: 'Stereo System 3300', MPN: '3300',
                   Type: 'Stereo Reviever', Collection: 'General/Other' } },
        { what: 'Analogue Super NT', field: 'Model',
          title: 'Analogue Super NT Super Famicon Console System',
          fixed: 'Analogue Super NT Super Famicom Console System',
          v: { wrong_text: 'Super Famicon', correct_text: 'Super Famicom',
               why: "Nintendo's console is the Super Famicom, misspelled here" },
          specs: { Brand: 'Analogue', Model: 'Super NT Super Famicon', MPN: 'N/A',
                   Type: 'Console System', Collection: 'Other Gaming' } },
    ];
    for (const c of TYPOS) {
        // Whichever verdict the model hands back, a respelling is a typo.
        for (const verdict of ['garbled', 'wrong']) {
            const r = run(c.title, Object.assign({ verdict }, c.v), c.specs);
            const f = r.findings[0] || {};
            ok(f.code === 'name-garbled', `${c.what} (${verdict}): name-garbled`, f.code);
            ok(r.title === c.fixed && r.fixable === true,
               `${c.what} (${verdict}): the fix is offered`, r.title);
        }
        const f = run(c.title, Object.assign({ verdict: 'garbled' }, c.v), c.specs).findings[0] || {};
        ok(new RegExp(`own ${c.field} has the same misspelling`).test(f.says || ''),
           `${c.what}: it says the ${c.field} field has the same typo`, f.says);
    }
    // ⚠️ THE LINE HOLDS. A digit is a fact, and a different word is a different
    // product — these stay disputed however close the letters are.
    const near = run('Acme Widget Portable SSD',
        { verdict: 'garbled', wrong_text: 'Widget', correct_text: 'Gadget' },
        { Model: 'Widget' });
    ok((near.findings[0] || {}).code === 'name-disputed',
       'a word 3 edits away is not a respelling', (near.findings[0] || {}).code);
    const short = run('Sony Arc Soundbar', { verdict: 'garbled', wrong_text: 'Arc', correct_text: 'Arch' },
        { Model: 'Arc' });
    ok((short.findings[0] || {}).code === 'name-disputed',
       'nor is a word under 4 letters', (short.findings[0] || {}).code);
}

console.log('\n== 8. MPL, 2026-10-05: "it\'s fine" on four titles that were wrong ==');
{
    // --- 8a. A SECOND FIELD SETTLES IT -------------------------------------
    // Kospet: Model = "Tank MK3 Ultra" and the title copied it; the MPN on the
    // same listing spells out M3. That was never a dispute.
    const KOSPET = 'Kospet Tank MK3 Ultra 56mm Military-grade Outdoor Smart Watch TANKM3ULT-SE-BK';
    const kSpecs = { Brand: 'Kospet', Model: 'Tank MK3 Ultra', MPN: 'TANKM3ULT-SE-BK',
                     Type: 'Military-grade Outdoor Smart Watch',
                     'Sub-Collection': 'Other Android Smart Watch', Collection: 'Android Smart Watch' };
    const kV = { verdict: 'garbled', wrong_text: 'Tank MK3 Ultra', correct_text: 'Tank M3 Ultra',
                 why: 'Model is Kospet Tank M3 Ultra, matching part code TANKM3ULT',
                 evidence_field: 'MPN', evidence_text: 'TANKM3ULT' };
    const k = run(KOSPET, kV, kSpecs);
    const kf = k.findings[0] || {};
    ok(kf.code === 'name-wrong', 'Kospet: an ordinary fix, not a dispute', kf.code);
    ok(k.fixable === true && k.title === KOSPET.replace('MK3', 'M3'), 'Kospet: offered as one click', k.title);
    ok(/own MPN says "TANKM3ULT-SE-BK", which agrees; only its Model \("Tank MK3 Ultra"\) says otherwise, and approving corrects that field too/.test(kf.says || ''),
       'Kospet: it quotes the MPN and says the Model field gets fixed', kf.says);
    ok(/Settled by this listing's own MPN/.test(kf.warn || ''), 'Kospet: and says what settled it', kf.warn);
    // The model need not name the field — a literal match is the same evidence.
    const k2 = run(KOSPET, Object.assign({}, kV, { evidence_field: undefined }), kSpecs);
    ok((k2.findings[0] || {}).code === 'name-wrong', 'Kospet: settled even if the model never pointed at the MPN');

    // ⚠️ THE TEST IS LITERAL. The SanDisk denial was "the part number says
    // Portable SSD" — knowledge of a part number, and wrong. Pointing at a field
    // that does not contain the words settles nothing.
    const sd = CASES[2];
    const s = run(sd.title, Object.assign({ evidence_field: 'MPN', evidence_text: 'SDSSDE61' }, sd.v), sd.specs);
    ok((s.findings[0] || {}).code === 'name-disputed', 'SanDisk: a claimed MPN that does not say it settles nothing',
       (s.findings[0] || {}).code);
    // A field holding BOTH spellings settles nothing either.
    const both = run(KOSPET, kV, Object.assign({}, kSpecs, { MPN: 'TANKM3ULT / TANKMK3' }));
    ok((both.findings[0] || {}).code === 'name-disputed', 'a field that says both settles nothing');
    // And two characters cannot settle anything by coincidence: "M3" alone is
    // not enough, which is why the word before it rides along.
    const short = run('Acme X20 Speaker', { verdict: 'wrong', wrong_text: 'X20', correct_text: 'X30' },
                      { Model: 'X20', MPN: 'X30-BLK' });
    ok((short.findings[0] || {}).code === 'name-disputed', 'a two-character change is never settled by a field');

    // --- 8b. NOTHING IN THE LISTING SETTLES IT: SAY WHAT TO LOOK AT ----------
    const CANON = 'Canon AF-MF EF 75-300mm 75-300mm f/1.4-5.6 Auto & Manual Lens';
    const cSpecs = { Brand: 'Canon', Model: 'EF 75-300mm', 'Maximum Aperture': 'f/1.4-5.6',
                     'Sub-Collection': 'Canon Camera Lens', Collection: 'Camera Lens' };
    const cV = { verdict: 'wrong', wrong_text: 'f/1.4-5.6', correct_text: 'f/4-5.6',
                 why: 'The Canon EF 75-300mm is an f/4-5.6 lens, not f/1.4-5.6',
                 check: 'the aperture printed on the lens barrel (1:4-5.6)' };
    const c = run(CANON, cV, cSpecs);
    const cf = c.findings[0] || {};
    ok(cf.code === 'name-disputed' && c.title === CANON, 'Canon, no photos: still a dispute, title untouched', cf.code);
    ok(/Recommended title: "Canon AF-MF EF 75-300mm 75-300mm f\/4-5\.6 Auto & Manual Lens"/.test(cf.says || ''),
       'Canon: but it gives the recommended title', cf.says);
    ok(/check the aperture printed on the lens barrel/.test(cf.warn || ''), 'Canon: and what to look at', cf.warn);

    // --- 8c. THE PHOTOS SETTLE IT --------------------------------------------
    const cP = run(CANON, Object.assign({}, cV,
        { photo: { answer: 'ours', photo: 3, seen: 'the barrel reads 1:4-5.6' } }), cSpecs);
    const cpf = cP.findings[0] || {};
    ok(cpf.code === 'name-wrong' && cP.fixable === true, 'Canon, photo shows f/4-5.6: a one-click fix', cpf.code);
    ok(cP.title === CANON.replace('f/1.4-5.6', 'f/4-5.6'), 'Canon: the aperture is corrected', cP.title);
    // ⚠️ "LOOK AT", NOT "SHOWS IT" (2026-10-22): the reviewer is sent to the
    // photo, and the photo itself rides on the finding so the panel can show it.
    ok(/Look at photo 3: the barrel reads 1:4-5\.6/.test(cpf.says || ''), 'Canon: sends the reviewer to the photo', cpf.says);
    ok(cpf.photo && cpf.photo.n === 3, 'Canon: and carries the photo number for the panel', JSON.stringify(cpf.photo));
    const cU = run(CANON, Object.assign({}, cV, { photo: { answer: 'ours', photo: 3,
        seen: 'the barrel reads 1:4-5.6', url: 'https://cdn.shopify.com/x/3.jpg' } }), cSpecs);
    ok((cU.findings[0] || {}).photo && cU.findings[0].photo.url === 'https://cdn.shopify.com/x/3.jpg',
       'Canon: with its URL when the sweep attached one');
    ok(!cf.photo, 'Canon, no photos: no photo on the finding');
    // LEE 2026-10-08: "Photos of the lens confirm that the zoom is 1.5-4.9". The
    // wrong value was a real marking, and saying which one is what persuades.
    const cM = run(CANON, Object.assign({}, cV, { mixup: '1.5m/4.9ft is the closest focusing distance printed on the barrel, not the aperture.',
        photo: { answer: 'ours', photo: 3, seen: 'the barrel reads 1:4-5.6' } }), cSpecs);
    ok(/1\.5m\/4\.9ft is the closest focusing distance printed on the barrel, not the aperture\. Look at photo 3/.test((cM.findings[0] || {}).says || ''),
       'Canon: says what the wrong value really is, before the photo', (cM.findings[0] || {}).says);
    const dM = run(CANON, Object.assign({}, cV, { mixup: 'f/1.4 is a prime-lens aperture' }), cSpecs);
    ok(/f\/1\.4 is a prime-lens aperture\./.test((dM.findings[0] || {}).says || '') && dM.findings[0].code === 'name-disputed',
       'and a dispute says it too', (dM.findings[0] || {}).says);
    ok(/Maximum Aperture field \("f\/1\.4-5\.6"\) says otherwise, and approving corrects that field too/.test(cpf.says || ''),
       'Canon: and the Maximum Aperture field is corrected too');
    ok(/Settled by photo 3/.test(cpf.warn || ''), 'Canon: it says a photo settled it', cpf.warn);

    // The photos prove the LISTING right: no finding at all. (The Rokinon's
    // T2.2 is the case this is for.)
    const rk = CASES[3];
    const rP = run(rk.title, Object.assign({ photo: { answer: 'listing', photo: 2, seen: 'the barrel reads T2.2' } }, rk.v), rk.specs);
    ok(rP.findings.length === 0 && rP.title === rk.title, 'Rokinon, photo shows T2.2: nothing to report');

    // Neither is right: MPL's Watch6 titled "Classic Aluminum". If the photos
    // show a plain Watch6, it is "Classic" that goes.
    const W6 = 'GPS Only Samsung Galaxy Watch6 Classic Aluminum Smartwatch SM-R935U';
    const wSpecs = { Brand: 'Samsung', Model: 'Galaxy Watch6 Classic', MPN: 'SM-R935U',
                     'Sub-Collection': 'Samsung Smart Watch', Collection: 'Android Smart Watch', Color: 'Black' };
    // The stored message names Model as the field that agrees, and Model holds only
    // "Classic" of the quoted span — so the correction must have dropped it. Not
    // stored; reconstructed from that.
    const wV = { verdict: 'wrong', wrong_text: 'Classic Aluminum', correct_text: 'Stainless Steel',
                 why: 'Galaxy Watch6 Classic has a stainless steel case, not aluminum' };
    const wNo = run(W6, wV, wSpecs);
    ok((wNo.findings[0] || {}).code === 'name-disputed', 'Watch6 Classic, no photos: a dispute',
       (wNo.findings[0] || {}).code);
    const wO = run(W6, Object.assign({}, wV, { photo: { answer: 'other', photo: 1,
        seen: 'a plain Watch6 with no rotating bezel', should_say: 'Aluminum' } }), wSpecs);
    const wof = wO.findings[0] || {};
    ok(wof.code === 'name-wrong' && wO.fixable === true, 'Watch6, photo shows neither: fixed to what it shows', wof.code);
    ok(wO.title === 'GPS Only Samsung Galaxy Watch6 Aluminum Smartwatch SM-R935U', 'Watch6: "Classic" comes out', wO.title);
    ok(/Photo 1 shows a plain Watch6 with no rotating bezel — "Classic Aluminum" should be "Aluminum"/.test(wof.says || ''),
       'Watch6: the reason is the photo, not our original claim', wof.says);

    // ⚠️ A SIGHTING WITH NOTHING SEEN IS NOT A SIGHTING.
    const blind = run(CANON, Object.assign({}, cV, { photo: { answer: 'ours', photo: 3, seen: '' } }), cSpecs);
    ok((blind.findings[0] || {}).code === 'name-disputed', 'a photo answer with no "seen" settles nothing');
    // A photo that looked and could not tell says so.
    const ct = run(CANON, Object.assign({}, cV, { photo: { answer: 'cannot_tell' } }), cSpecs);
    ok(/its photos do not show it either way/.test((ct.findings[0] || {}).says || ''),
       'cannot_tell: the finding says the photos were looked at');
    // A placeholder from the photos is refused exactly like one from the model.
    const ph = run(W6, Object.assign({}, wV, { photo: { answer: 'other', photo: 1,
        seen: 'something', should_say: '[actual model]' } }), wSpecs);
    ok((ph.findings[0] || {}).code === 'name-disputed', 'a placeholder should_say is refused');
}

console.log('\n== 9. Apple part numbers are not all M (MPL NNPX3LL/A, 2026-10-05) ==');
ok(/N is a warranty replacement unit/.test(src) && /NNPX3LL\/A/.test(src),
   'the name check is told N-prefixed Apple parts are real');

console.log('\n== 10. LEE denials, 2026-11-17/19: #ABA, and WiFi Only on purpose ==');
{
    // ProDesk: the label read 8TM81UC#ABA. The suffix goes, the 5→T stays, and
    // the sentence names the one character so it can be checked on photo 6.
    const HP = 'HP ProDesk 600 G5 Mini 85M81UC Core i5-9500T 2.20GHz 8GB RAM 256GB SSD READ';
    const hpSpecs = { Brand: 'HP', Model: 'ProDesk 600 G5 Mini', MPN: '85M81UC',
                      Processor: 'Core i5-9500T' };
    for (const source of [undefined, 'label']) {
        const hp = run(HP, { verdict: 'wrong', wrong_text: '85M81UC', correct_text: '8TM81UC#ABA',
            source, photo: { answer: 'ours', photo: 6, seen: 'the base label reads Product No. 8TM81UC#ABA' } },
            hpSpecs);
        const f = hp.findings[0] || {};
        const tag = 'HP (' + (source || 'name check') + ')';
        const want = HP.replace('85M81UC', '8TM81UC');
        if (source === 'label') {
            // ⚠️ THE PRICE OF labelAlone (2026-11-23), kept visible on purpose.
            // This read was RIGHT — LEE applied 8TM81UC on 11-17 — and it is the
            // one true catch of its shape against four misreads (Denon, Crucial,
            // Dell, Anker). The MPN agrees with the title and nothing backs the
            // label, so it is now a recommendation, not a button: the same title,
            // the same photo, one manual step.
            ok(f.code === 'name-disputed' && !hp.fixable && hp.title === HP,
               tag + ': a label read alone is a recommendation, not one click', f.code);
            ok((f.says || '').includes('Recommended title: "' + want + '"'),
               tag + ': still names the title, #ABA dropped', f.says);
        } else {
            ok(hp.title === want, tag + ': suggested title drops #ABA', hp.title);
            ok(!/#ABA/.test(hp.title), tag + ': no region suffix in the suggestion');
        }
        ok(/the "5" should be "T"/.test(f.says || ''), tag + ': names the one character', f.says);
        ok(f.photo && f.photo.n === 6, tag + ': still sends the reviewer to photo 6');
    }
    // A title that already carried the suffix keeps it.
    const kept = run('HP EliteDesk 800 G4 4KX45UT#ABA', { verdict: 'wrong', wrong_text: '4KX45UT#ABA',
        correct_text: '4KX46UT#ABA', photo: { answer: 'ours', photo: 2, seen: 'label reads 4KX46UT#ABA' } },
        { MPN: '4KX45UT#ABA' });
    ok(/4KX46UT#ABA/.test(kept.title), 'a suffix the title already wrote is kept', kept.title);

    // iPad: cellular hardware deliberately sold WiFi only (bad IMEI). Nothing to report.
    const IPAD = 'WiFi Only Apple iPad Pro 11" M5 256GB Space Gray ME2N4LL/A';
    const ipSpecs = { Brand: 'Apple', Model: 'iPad Pro 11" M5', MPN: 'ME2N4LL/A',
                      'Connectivity/Carrier': 'WiFi Only' };
    for (const source of [undefined, 'label']) {
        const ip = run(IPAD, { verdict: 'wrong', wrong_text: 'WiFi Only', correct_text: 'Wi-Fi + Cellular',
            source, photo: { answer: 'ours', photo: 2, seen: 'About screen shows an IMEI' } }, ipSpecs);
        ok(ip.findings.length === 0 && ip.title === IPAD,
           'iPad (' + (source || 'name check') + '): WiFi Only is left alone', JSON.stringify(ip.findings));
    }
}

console.log('\n== 11. Denials of 2026-11-25/12-01: a label prefix, a short model, a colour ==');
{
    // Peavey DM 112 (LEE MO01-6404A-E10): the label reads Item#03614480 and the
    // title says 03614480. The label check offered the prefix plus its doubt.
    const PEAVEY = 'Peavey DM 112 PA Speaker Black 03614480';
    const pv = run(PEAVEY, { verdict: 'wrong', wrong_text: '03614480',
        correct_text: 'Item#03614480... label shows 03614480 with possible digit difference', source: 'label',
        photo: { answer: 'ours', photo: 4, seen: 'the label reads Item#03614480' } },
        { Brand: 'Peavey', Model: 'DM 112', MPN: '03614480' });
    ok(pv.findings.length === 0 && pv.title === PEAVEY, 'Peavey: a prefix plus a doubt is not a correction', JSON.stringify(pv.findings));
    // The same number with only the label prefix is the title again.
    const pv2 = run(PEAVEY, { verdict: 'wrong', wrong_text: '03614480', correct_text: 'Item#03614480' },
        { Brand: 'Peavey', MPN: '03614480' });
    ok(pv2.findings.length === 0, 'Peavey: "Item#03614480" is the title again', JSON.stringify(pv2.findings));

    // Samsung T9 microSD (LEE MO01-6316C-QTY2-E8): Model = T9 states it outright,
    // so outside knowledge cannot call it wrong — at most a dispute.
    const T9 = 'New Samsung T9 128GB 200MB/s V30 microSDXC 4K MB-MH128T';
    const t9 = run(T9, { verdict: 'wrong', wrong_text: 'T9', correct_text: 'PRO Plus',
        why: 'The T9 is a portable USB SSD, not a microSDXC card' },
        { Brand: 'Samsung', Model: 'T9', MPN: 'MB-MH128T', Type: 'microSDXC' });
    ok(!t9.findings.some(f => f.code === 'name-wrong'), 'T9: not "wrong" when Model = T9', JSON.stringify(t9.findings.map(f => f.code)));
    ok(t9.title === T9 && !t9.fixable, 'T9: no one-click swap', t9.title);
    // …and when the photos show the listing is right, nothing at all.
    const t9p = run(T9, { verdict: 'wrong', wrong_text: 'T9', correct_text: 'PRO Plus',
        photo: { answer: 'listing', photo: 1, seen: 'the card reads microSDXC UHS-I Card T9' } },
        { Brand: 'Samsung', Model: 'T9', MPN: 'MB-MH128T' });
    ok(t9p.findings.length === 0, 'T9: photo 1 shows T9, so nothing to report', JSON.stringify(t9p.findings));
    // A two-letter word inside a longer field still does not vouch for anything.
    const ii = run('Sony Alpha a7 II Camera', { verdict: 'wrong', wrong_text: 'II', correct_text: 'III', why: 'x' },
        { Brand: 'Sony', Model: 'Alpha a7 IV' });
    ok(!ii.findings.some(f => f.code === 'name-disputed'), 'a short word only counts as the WHOLE field', JSON.stringify(ii.findings.map(f => f.code)));

    // Lenovo dock (MPL MO03-3488A-R2R3): "Black" is right; the fix only described it.
    const DOCK = 'Lenovo ThinkPad 100W Thunderbolt 4 Laptop Docking Station Black';
    const dk = run(DOCK, { verdict: 'wrong', wrong_text: 'Black', correct_text: 'Black top with red bottom panel',
        photo: { answer: 'other', photo: 10, seen: "the dock's underside plate is red", should_say: 'Black top with red bottom panel' } },
        { Brand: 'Lenovo', Color: 'Black' });
    ok(dk.findings.length === 0 && dk.title === DOCK, 'dock: a colour described at more length is not a correction', JSON.stringify(dk.findings));
    // A real colour error still reports.
    const blue = run('Apple iPhone 13 128GB Blue', { verdict: 'wrong', wrong_text: 'Blue', correct_text: 'Midnight', why: 'photo shows black' }, {});
    ok(blue.findings.length === 1, 'a real colour error still reports', JSON.stringify(blue.findings.map(f => f.code)));
}

console.log('\n== 12. Denials 2026-12-05: a part-number family that names its own type is one click ==');
{
    // Ethan: "I agree with the change, but why wasn't there a click fix". The only
    // thing against each listing was the model's knowledge, so each was withheld.
    // KNOWN_FAMILIES is a literal table: MX = Meraki appliance, TN = Brother toner,
    // A2352 = Watch SE 1st gen. Anything outside it stays a recommendation.
    const cases = [
        { what: 'Meraki MX80', title: 'Cisco Meraki MX80 Network Switch',
          v: { verdict: 'wrong', wrong_text: 'Network Switch', correct_text: 'Security Appliance / Router', why: 'MX is the security appliance line' },
          specs: { Brand: 'Cisco', Model: 'Meraki MX80', MPN: 'N/A', Type: 'Network Switch' },
          want: 'Cisco Meraki MX80 Security Appliance / Router' },
        { what: 'Brother TN433M', title: 'New Brother TN433M Magenta Ink Cartridge',
          v: { verdict: 'wrong', wrong_text: 'Ink Cartridge', correct_text: 'Toner Cartridge', why: 'TN433M is a laser toner cartridge' },
          specs: { Brand: 'Brother', Model: 'TN433M', MPN: 'N/A', Type: 'Ink Cartridge' },
          want: 'New Brother TN433M Magenta Toner Cartridge' },
        { what: 'Watch SE A2352', title: 'GPS Only Apple Watch SE 2nd Gen 44MM Gold Aluminum Pink Sport Band A2352',
          v: { verdict: 'wrong', wrong_text: 'Watch SE 2nd Gen', correct_text: 'Watch SE 1st Gen', why: 'A2352 is the 44mm SE 1st gen' },
          specs: { Brand: 'Apple', Model: 'Watch SE 2nd Gen', MPN: 'A2352' },
          want: 'GPS Only Apple Watch SE 1st Gen 44MM Gold Aluminum Pink Sport Band A2352' },
    ];
    for (const c of cases) {
        const r = run(c.title, c.v, c.specs);
        ok(r.fixable === true && r.title === c.want, c.what + ': one click, title rewritten', r.title);
        ok(/part-number family/.test((r.findings[0] || {}).warn || ''), c.what + ': says what settled it');
    }
    // THE FAMILY IN THE TITLE ALONE (after the first sweep, 2026-12-05): the real
    // WSP cartridges, the LEE Meraki and the MPL Watch had no part number in any
    // spec field, so the field loop found nothing and all five stayed disputed.
    for (const c of cases) {
        const bare = { Brand: c.specs.Brand, Model: 'N/A', MPN: 'N/A', Type: c.specs.Type, 'Model Number': 'N/A' };
        if (c.what === 'Watch SE A2352') bare.Model = 'Watch SE 2nd Gen';
        const r = run(c.title, c.v, bare);
        ok(r.fixable === true && r.title === c.want, c.what + ' with the code only in the title: one click', JSON.stringify([r.fixable, r.title, (r.findings[0] || {}).code]));
        ok(/Title \(/.test(JSON.stringify(r.findings[0] || {})) || /listing's own Title/.test((r.findings[0] || {}).says || (r.findings[0] || {}).warn || ''), c.what + ': says the code was read from the title');
    }
    ok((run('Broken Sony PlayStation 4 Pro 500GB Console CUH-1115A',
        { verdict: 'wrong', wrong_text: 'PlayStation 4 Pro', correct_text: 'PlayStation 4', why: 'x' },
        { Brand: 'Sony', Model: 'PlayStation 4 Pro PS4', MPN: 'N/A' }).findings[0] || {}).code === 'name-disputed', 'a code in the title that is not in the table stays disputed');
    // The cartridge's Collection says Ink: approving does not move it, so it says so.
    const tn = run(cases[1].title, cases[1].v, Object.assign({ Collection: 'Ink', Color: 'Magenta' }, cases[1].specs));
    ok(/Collection still says "Ink"; it belongs in Toner/.test((tn.findings[0] || {}).warn || '') && /Re-List/.test((tn.findings[0] || {}).warn || ''),
        'TN433M: the finding says the Collection still reads Ink and who moves it', (tn.findings[0] || {}).warn);
    const tn2 = run(cases[1].title, cases[1].v, Object.assign({ Collection: 'Toner' }, cases[1].specs));
    ok(!/Collection still says/.test((tn2.findings[0] || {}).warn || ''), 'and says nothing when the Collection already agrees');
    // Not in the table -> still a recommendation with no button. This is the PS4:
    // CUH-1115A is not a family we vouch for, so the dispute stands.
    const ps = run('Broken Sony PlayStation 4 Pro 500GB Console CUH-1115A',
        { verdict: 'wrong', wrong_text: 'PlayStation 4 Pro', correct_text: 'PlayStation 4', why: 'CUH-1115A is the original' },
        { Brand: 'Sony', Model: 'PlayStation 4 Pro PS4', MPN: 'CUH-1115A' });
    ok((ps.findings[0] || {}).code === 'name-disputed' && ps.fixable === false, 'PS4: an unknown family stays disputed', (ps.findings[0] || {}).code);
    // The SanDisk case again, now that a table exists: its part number is not in it.
    const sd = run(CASES[2].title, CASES[2].v, CASES[2].specs);
    ok((sd.findings[0] || {}).code === 'name-disputed', 'SanDisk microSD is still disputed', (sd.findings[0] || {}).code);
}

console.log('\n== 13. A system screen shows usable memory, not what was fitted (Steam Deck) ==');
{
    const DECK = 'Valve Steam Deck 7" AMD 7nm Ryzen APU 16GB RAM 512GB Black 1010';
    // The label check reads the system screen, so the verdict is source: 'label'.
    const r = run(DECK, { source: 'label', verdict: 'wrong', wrong_text: '16GB', correct_text: '14GB', why: 'x',
        photo: { answer: 'ours', photo: 5, seen: 'System info shows RAM Size: 14 GB' } },
        { Brand: 'Valve', Model: 'Steam Deck', MPN: '1010', RAM: '16GB RAM' });
    ok(r.findings.length === 0 && r.title === DECK, '16GB -> 14GB read off a system screen is dropped', JSON.stringify(r.findings.map(f => f.code)));
    // A genuinely different size is not caught by the guard (8 vs 16 is not usable-memory).
    const r2 = run('Dell XPS 13 16GB RAM 512GB', { source: 'label', verdict: 'wrong', wrong_text: '16GB', correct_text: '8GB', why: 'x',
        photo: { answer: 'ours', photo: 2, seen: 'RAM: 8 GB' } }, {});
    ok(r2.findings.length === 1, 'a real size change still reports', JSON.stringify(r2.findings.map(f => f.code)));
}

console.log('\n' + (fails ? fails + ' FAILED' : 'all passed') + '\n');
process.exit(fails ? 1 : 0);

// Functionality text that contradicts itself (2026-12-05): offline check of the shared rule.
const fs = require('fs');
const src = fs.readFileSync('supabase/functions/listing-titles/index.ts', 'utf8').replace(/\r\n/g, '\n');
const det = fs.readFileSync('supabase/functions/listing-details/index.ts', 'utf8').replace(/\r\n/g, '\n');
const A = '// ======================= LISTING FACTS (Functionality text)';
const cut = s => { const i = s.indexOf(A), j = s.indexOf('function factsTextHash', i), k = s.indexOf('\n}\n', j) + 3;
  const m = s.indexOf('// ⚠️ A FUNCTIONALITY TEXT THAT CONTRADICTS', k), e = s.indexOf('\n}\n', s.indexOf('function functionalityContradicts', m)) + 3; return [s.slice(i, k), s.slice(m, e)]; };
const [bT, cT] = cut(src), [bD, cD] = cut(det);
let fail = 0; const ok = (c, n) => { console.log((c ? 'PASS ' : 'FAIL ') + n); if (!c) fail++; };
ok(bT === bD && cT === cD, 'both functions carry identical extractor and contradiction rule');
const strip = s => s.replace(/^type FuncFact.*$/m, '').replace(/const FACT_RULES: [^=]*=/, 'const FACT_RULES =')
  .replace('function functionalityFacts(text: string | null | undefined): FuncFact[]', 'function functionalityFacts(text)')
  .replace('const out: FuncFact[] = [];', 'const out = [];').replace('let m: RegExpExecArray | null;', 'let m;')
  .replace('function factsTextHash(s: string): string', 'function factsTextHash(s)')
  .replace('const seen: Record<string, { bad?: string; ok?: string }> = {};','const seen = {};').replace('const seen: Record<string, { bad?: string; ok?: string }> = {};', 'const seen = {};').replace('function functionalityContradicts(text: string | null | undefined): string | null', 'function functionalityContradicts(text)');
const X = new Function(strip(bT) + '\n' + strip(cT) + '\nreturn { functionalityContradicts };')();
const c = t => X.functionalityContradicts(t);
ok(c("The speaker does not power on, so I’m unable to fully test. The audio is fully functional."), 'Peavey: no power + audio fully functional -> contradiction');
ok(!c("Battery removed. This is because the battery is bad. The display is fully functional."), 'HP: bad battery + display functional is NOT a contradiction');
ok(!c("The speaker does not power on, so I’m unable to fully test."), 'no power alone is fine');
ok(!c("Works great. No power issues."), 'works only: nothing');
ok(!c(""), 'empty');
ok(c('The camera works great. The camera does not work when you flip it.'), 'same part both ways');
ok(c('Battery is bad. Battery health is good.'), 'battery bad then good');
ok(!c('The battery is bad. The camera works fine. Screen is not bad.'), 'different parts are fine');
ok(!c('Screen works perfectly. Speaker works. Charging port works.'), 'all good');
ok(c('Speaker does not work. The speaker is fully functional.'), 'speaker both');
ok(c('The camera works great. The camera does not work when you flip it.'), 'same part both ways');
ok(c('Battery is bad. Battery health is good.'), 'battery bad then good');
ok(!c('The battery is bad. The camera works fine. Screen is not bad.'), 'different parts are fine');
ok(!c('Screen works perfectly. Speaker works. Charging port works.'), 'all good');
ok(c('Speaker does not work. The speaker is fully functional.'), 'speaker both');
process.exit(fail ? 1 : 0);

// "A DISPUTE'S RECOMMENDATION IS THE TITLE AFTER EVERY OTHER FIX."
//
// WSP MO02-1451A-R6R4 (Bose Companion 3 listed as "Boss Audio", denied 2026-12-06):
//   the card offered two titles — the one-click (duplicate removed, still Boss)
//   and a recommendation built from the raw title (Bose, duplicate kept).
//   (Why no photo settled it: Details only visits listings made after go-live;
//   the backfill is what reads old ones. No code change for that.)
//
// What it asserts:
//    1. the real finding text is rebuilt from the post-fix title (no duplicate)
//    2. a recommendation that did not fit before still is not added if it will not fit
//    3. a finding whose quoted text left the title is untouched
//    4. other findings are untouched
//
// Run: node --experimental-strip-types scripts/listing-titles-dispute-compose-check.mjs
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const src = fs.readFileSync(path.join(here, '..', 'supabase', 'functions', 'listing-titles', 'index.ts'), 'utf8').replace(/\r\n/g, '\n');
const i = src.indexOf('function composeDisputeRecommendations');
const j = src.indexOf('const LABEL_CONCURRENCY');
if (i < 0 || j < 0) throw new Error('could not slice the dispute helpers');

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dispute-compose-'));
const file = path.join(dir, 'lifted.mts');
fs.writeFileSync(file, 'const EBAY_TITLE_MAX = 80;\nconst Deno = { env: { get: (_: string) => undefined as string | undefined } };\n'
  + src.slice(i, j) + '\nexport { composeDisputeRecommendations };\n');
const { composeDisputeRecommendations } = await import(pathToFileURL(file).href);

let fails = 0;
const ok = (c, l, g) => { console.log('  ' + (c ? 'PASS ' : 'FAIL ') + l + (g === undefined ? '' : '   ' + g)); if (!c) fails++; };

// 1. the real finding
const f = {
  code: 'name-disputed', severity: 1, fixable: false,
  says: 'We recommend "Bose" in place of "Boss Audio" — The Companion 3 multimedia speaker system is a Bose product, not Boss Audio. '
    + 'Boss Audio is a real brand, but it makes car audio, not the Companion 3. '
    + 'Recommended title: "Bose Companion 3 Multimedia Speaker Multimedia Speaker System Silver". '
    + 'It is not one click because the listing\'s own Brand says "Boss Audio", and nothing else in the listing settles it.',
};
composeDisputeRecommendations([f], 'Boss Audio Companion 3 Multimedia Speaker System Silver');
ok(f.says.includes('Recommended title: "Bose Companion 3 Multimedia Speaker System Silver".'), 'recommendation built from the deduplicated title', f.says.match(/Recommended title: "[^"]*"/)?.[0]);
ok(!/Multimedia Speaker Multimedia Speaker/.test(f.says), 'no duplicate left anywhere in the text');
ok(f.says.includes('It is not one click because'), 'the rest of the sentence is kept');
ok(f.says.indexOf('Recommended title') < f.says.indexOf('It is not one click'), 'recommendation still sits before the "not one click" sentence');

// 2. too long: dropped, not truncated
const long = { code: 'name-disputed', says: 'We recommend "Bose Acoustics Research Group" in place of "Boss". Recommended title: "x". It is not one click.' };
composeDisputeRecommendations([long], 'Boss ' + 'W'.repeat(70));
ok(!/Recommended title/.test(long.says), 'a recommendation over 80 characters is withdrawn, not cut');

// 3. quoted text no longer in the title
const gone = { code: 'name-disputed', says: 'We recommend "Bose" in place of "Boss Audio". Recommended title: "Bose X". Rest.' };
const before = gone.says;
composeDisputeRecommendations([gone], 'Bose Companion 3');
ok(gone.says === before, 'untouched when the disputed words are not in the final title');

// 4. other findings
const other = { code: 'repeated-phrase', says: 'We recommend "a" in place of "b". Recommended title: "q".' };
const ob = other.says;
composeDisputeRecommendations([other], 'b');
ok(other.says === ob, 'only name-disputed findings are rewritten');
const dollar = { code: 'name-disputed', says: 'We recommend "$&Bose" in place of "Boss". Recommended title: "x". Rest.' };
composeDisputeRecommendations([dollar], 'Boss Speaker');
ok(dollar.says.includes('"$&Bose Speaker"'), 'replacement text is literal ($& is not expanded)');

fs.rmSync(dir, { recursive: true, force: true });
console.log(fails ? `\n${fails} FAILED` : '\nall passed');
process.exit(fails ? 1 : 0);

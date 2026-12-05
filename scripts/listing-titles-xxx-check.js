// A model number with XXX in it is not finished (PayMore Restricted Words: XXX is
// a partial-word restriction on HP Laptops — "The MPN is incomplete"). BAL,
// 2026-12-05: HP LAPTOP 17-CP2XXX and HP Pavilion TP01-3XXX. The block is lifted
// whole from analyse() and run on the two real titles and the cases it must leave
// alone.
//
// Run: node scripts/listing-titles-xxx-check.js
const fs = require('fs');
const path = require('path');
const src = fs.readFileSync(path.join(__dirname, '..', 'supabase', 'functions',
    'listing-titles', 'index.ts'), 'utf8').replace(/\r\n/g, '\n');

let fails = 0;
const ok = (c, l, g) => { console.log('  ' + (c ? 'PASS ' : 'FAIL ') + l + (g === undefined ? '' : '   ' + g)); if (!c) fails++; };

const i = src.indexOf('  const xxxTok = ');
const j = src.indexOf('\n  // UNDECLARED BUNDLE', i);
if (i < 0 || j < 0) { console.error('could not slice the rule'); process.exit(1); }
const block = src.slice(i, j);
const run = (t) => new Function('original', 'findings', block + '\nreturn findings;')(t, []);

const hit = (t, tok) => {
    const f = run(t);
    ok(f.length === 1 && f[0].code === 'incomplete-model' && f[0].severity === 3 && f[0].fixable === false
        && f[0].says.includes('"' + tok + '"'), 'flags ' + tok + ' in: ' + t);
};
const leave = (t, l) => ok(run(t).length === 0, l || 'leaves: ' + t);

hit('HP LAPTOP 17-CP2XXX 17.3" Ryzen 5 2.8GHz 16GB RAM 1TB SSD Chai Latte', '17-CP2XXX');
hit('HP Pavilion TP01-3XXX Core i5-12400 2.50GHz 16GB RAM 512GB SSD', 'TP01-3XXX');
hit('HP 15-dw3xxx 15.6" Core i5-1135G7 8GB RAM 256GB SSD', '15-dw3xxx');
leave('HP Pavilion TP01-3051 Core i5-12400 2.50GHz 16GB RAM 512GB SSD', 'a finished model number is left alone');
leave('Gildan Heavy Cotton T-Shirt XXXL Black', 'a clothing size (XXXL) is left alone');
leave('Vin Diesel xXx (DVD, 2002)', 'a bare xXx is left alone');
leave('Apple iPhone 13 128GB Unlocked', 'a clean title is left alone');

console.log(fails ? '\n' + fails + ' FAILED' : '\nall passed');
process.exit(fails ? 1 : 0);

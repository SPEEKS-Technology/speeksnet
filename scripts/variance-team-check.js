// _vrParseTeam / _vrTeamFor — the team variance the Variance Replies upload
// now posts in place of Tools → Submit Variance Report (retired 2026-12-01).
//
// THE PROMISE. Nothing about the numbers changes: what the upload posts must be
// what the DM used to type by hand. The fixtures below are the real Nov 2026
// OVL and BAL Summary sheets, and the expected values are what was entered in
// the old tool for those reports (variance_entries, 2026-11-01 → 11-30).
//
//   node scripts/variance-team-check.js            fixtures only
//   node scripts/variance-team-check.js <dir>      also every <STORE>.xlsx in <dir>,
//                                                  printed for eyeballing
//
// The functions are lifted out of speeks.js, not copied, so this fails if they move.
const fs = require('fs');
const path = require('path');

const SRC = path.join(__dirname, '..', 'speeks.js');
const src = fs.readFileSync(SRC, 'utf8').replace(/\r\n/g, '\n');
const grab = (name) => {
    const i = src.indexOf('function ' + name + '(');
    if (i < 0) throw new Error('missing ' + name);
    return src.slice(i, src.indexOf('\n}\n', i) + 2);
};

// The browser globals these functions reach for.
const store = {};
global.localStorage = { getItem: k => store[k] ?? null };
var _vrTeamRows = null;
function userInStore(u, s) { return String(u.role || '').toLowerCase() !== 'store' && String(u.store || '').toUpperCase() === s; }
eval(grab('_vrParseVariance'));
eval(grab('_vrParseTeam'));
eval(grab('_vrTeamFor'));

// Roster as of 2026-12-01 (public.users), team accounts included on purpose:
// they must be ignored because they never appear in a Summary.
const ROSTER = {
    OVL: ['Dan Ohanesian', 'Kaden Lamothe', 'Nathan Zuklin', 'Nick Hettinger', 'Rorie Moore', 'Zach Marchesano'],
    BAL: ['Dajah Robson', 'Garrett Burnell', 'Justin Hudson'],
    LEE: ['Caleb Starr', 'Colin Hamilton', 'Drew Nyman', 'Ethan Frye', 'Jurell Guild', 'Richard Prostak'],
    WSP: ['Eli Kushnir', 'Jon Rodriguez', 'Josiah Dixon', 'Willie Tolon'],
    MPL: ['Bret Daubert', 'Calvin Meadows', 'JD McDonald', 'Joseph Ortega', 'Noah Webb'],
};
const users = [{ name: 'Overland Park Team', store: 'OVL', role: 'Store' }];
Object.entries(ROSTER).forEach(([s, names]) => names.forEach(name => users.push({ name, store: s, role: 'Employee' })));
store.speeksAuthCache = JSON.stringify({ users });

const HDR = [null, 'Employee', 'Total Estimated', 'Total Sold', 'Weighted Variance %', '% Over', '% Exact', '% Under', null, 'Over', 'Variance > +1%'];
const SEL = [[null, 'Selected Buyers'], [null, 'Employee', 'Total Estimated', 'Total Sold', 'Weighted Variance %']];
const FIX = {
    OVL: [HDR,
        [null, 'Simeon Prusia', 584.99, 724.95, 0.239], [null, 'Jon Rodriguez', 1110, 1243.9, 0.1206],
        [null, 'Dan Ohanesian', 13615, 14946.449999999993, 0.0978], [null, 'Jurell Guild', 260, 284.98, 0.096],
        [null, 'Zach Marchesano', 3305, 3572.819999999999, 0.081], [null, 'Rorie Moore', 46793, 46968.079999999914, 0.0037],
        [null, 'Nick Hettinger', 5640, 5645.659999999996, 0.001], [null, 'Nathan Zuklin', 64194, 61935.53999999993, -0.0352],
        [null, 'Ethan Frye', 720, 674.94, -0.0626], [null, 'Essence Dunmore', 2340.98, 1979.53, -0.1544],
        [null, 'Christian Dean', 7391.99, 6086.579999999995, -0.1766], [null, 'Unassigned', 70, 52, -0.257],
        [null, 'STORE TOTAL', 146024.96, 144115.43, -0.0131], ...SEL,
        [null, 'Dan Ohanesian', 13615, 14946.45, 0.0978], [null, 'SELECTED TOTAL', 133547, 133068.55, -0.0036]],
    BAL: [HDR,
        [null, 'Noah Webb', 400, 677.99, 0.695], [null, 'Ethan Kushnir', 730, 809.97, 0.1095],
        [null, 'Justin Hudson', 230, 239.99, 0.0434], [null, 'Joseph Ortega', 1743, 1791.86, 0.028],
        [null, 'Garrett Burnell', 33515, 33162.73, -0.0105], [null, 'Dajah Robson', 5995, 5880.59, -0.0191],
        [null, 'Calvin Meadows', 4000, 3899.98, -0.025], [null, 'Bret Daubert', 20539, 19266.42, -0.062],
        [null, 'Zach Marbs', 25737, 22389.08, -0.13], [null, 'STORE TOTAL', 93664, 88802.5, -0.0519]],
};
// What was typed into Submit Variance Report for these reports.
const TYPED = {
    OVL: { total: -0.36, emps: { 'Dan Ohanesian': 9.78, 'Nathan Zuklin': -3.52, 'Nick Hettinger': 0.1, 'Rorie Moore': 0.37, 'Zach Marchesano': 8.1 } },
    BAL: { total: -1.15, emps: { 'Dajah Robson': -1.91, 'Garrett Burnell': -1.05, 'Justin Hudson': 4.34 } },
};

let fails = 0;
const t = (name, fn) => {
    let r; try { r = fn(); } catch (e) { r = 'threw ' + e.message; }
    if (r === true) console.log('PASS ' + name); else { fails++; console.log('FAIL ' + name + ' — ' + r); }
};

for (const s of Object.keys(TYPED)) {
    t(s + ': posts exactly what was typed by hand', () => {
        _vrTeamRows = _vrParseTeam(FIX[s]);
        const got = _vrTeamFor(s);
        if (got.storePct !== TYPED[s].total) return `total ${got.storePct} ≠ ${TYPED[s].total}`;
        const g = Object.fromEntries(got.employees.map(e => [e.name, e.pct]));
        if (JSON.stringify(Object.keys(g).sort()) !== JSON.stringify(Object.keys(TYPED[s].emps).sort())) return 'people ' + Object.keys(g).join(', ');
        for (const [n, v] of Object.entries(TYPED[s].emps)) if (g[n] !== v) return `${n} ${g[n]} ≠ ${v}`;
        return true;
    });
}
t('stops at STORE TOTAL — the Selected Buyers block below is not read twice', () => {
    const rows = _vrParseTeam(FIX.OVL);
    return rows.filter(r => r.name === 'Dan Ohanesian').length === 1 && !rows.some(r => /total/i.test(r.name)) || rows.map(r => r.name).join(',');
});
t('a store with nobody on the roster in the file posts nothing', () => {
    _vrTeamRows = _vrParseTeam(FIX.BAL);
    const got = _vrTeamFor('WSP');
    return got.storePct === null && got.employees.length === 0 || JSON.stringify(got);
});
t('a sheet with no Employee header is not a Summary', () =>
    _vrParseTeam([['Shopify Order ID', 'SKU', 'Variance %'], ['#1', 'A', '-0.5']]).length === 0);
t('a Summary of formatted text still parses', () => {
    const rows = _vrParseTeam([HDR, [null, 'Justin Hudson', '$230.00', '$239.99', '4.34%']]);
    return rows.length === 1 && Math.round(rows[0].pct * 100) / 100 === 4.34 || JSON.stringify(rows);
});

const dir = process.argv[2];
if (dir) {
    const XLSX = require(path.join(__dirname, '..', 'xlsx.full.min.js'));
    for (const s of Object.keys(ROSTER)) {
        const f = path.join(dir, s + '.xlsx');
        if (!fs.existsSync(f)) continue;
        const wb = XLSX.read(fs.readFileSync(f), { type: 'buffer' });
        _vrTeamRows = null;
        for (const n of wb.SheetNames) {
            const team = _vrParseTeam(XLSX.utils.sheet_to_json(wb.Sheets[n], { header: 1, raw: true, defval: '' }));
            if (team.length) { _vrTeamRows = team; break; }
        }
        const got = _vrTeamFor(s);
        console.log(`${s} total ${got && got.storePct} · ` + (got ? got.employees.map(e => `${e.name} ${e.pct}`).join(' · ') : 'none'));
    }
}

console.log(fails ? `\n${fails} failing` : '\nall passing');
process.exit(fails ? 1 : 0);

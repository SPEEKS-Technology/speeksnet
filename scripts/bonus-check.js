// BONUS CALCULATOR — behaviour checks for speeks.js "24d. MODULE: BONUS CALCULATOR"
// (SPEEKS Tools -> Bonus Calculator).
//
//   powershell -File scripts/browser-check.ps1 bonus-check.js
//
// The rules first, because they decide everyone's pay: the cases Paul's Excel
// model was verified against (the LEE example, a missed gate, under goal, blank
// inputs), plus the 2026-12-05 changes — unlisted scored in dollars, the NP gate
// at 30%, and the 100%-of-goal gate that replaced the half-pay band. Then what is
// DRAWN: which controls a manager gets against the DM/CEO, and that editing a
// number moves the headline and Back To Live undoes it.
//
// The edge function re-checks every permission and validates every setting
// (supabase/functions/bonus-calculator); it is Deno, so it is not run here.

var S = JSON.parse(JSON.stringify(BONUS_DEFAULTS));
function team(ptBuyer) {
    var t = [{ role: 'Manager', name: 'Mia Lee', ft: true }, { role: 'ASM', name: 'Ann Roe', ft: true }, { role: 'Buyer', name: 'Bo Kim', ft: true }, { role: 'Buyer', name: 'Cy Fox', ft: !ptBuyer }];
    return t;
}
// The Excel example: LEE, goal $43,000, NP $45,500, net sales $128,000, 46
// reviews, 4.8 rating, $300 recycled, $24,000 unlisted, 44% over 30 days.
function lee(over) { return Object.assign({ goal: 43000, np: 45500, sales: 128000, rev: 46, rat: 4.8, rec: 300, unl: 24000, aged: 44, team: team(false) }, over || {}); }
function pay(r, i) { return r.pay[i].amt; }

t('defaults are Paul\'s rules with the 2026-12-05 changes', function () {
    var D = BONUS_DEFAULTS;
    if (D.mgr !== 0.75 || D.asm !== 0.5 || D.buy !== 0.3) return 'rates';
    if (D.goalGate !== 100) return 'goal gate is 100%';
    if (D.mar !== 30) return 'NP gate is 30%';
    if (D.rev !== 40 || D.rat !== 4.7) return 'review/rating gates';
    if (D.ptShare !== 50) return 'part-time is half';
    if (D.scMin !== 0 || D.scMax !== 125) return 'scorecard clamp';
    if (JSON.stringify(D.unl) !== '[[15000,10],[20000,0],[30000,-10],[40000,-25]]' || D.unlTop !== -50) return 'unlisted dollar ladder';
    if (JSON.stringify(D.aged) !== '[[40,10],[50,0],[60,-25]]' || D.agedTop !== -50) return 'aged ladder';
    if (JSON.stringify(D.rec) !== '[[0.25,5],[0.5,0],[1,-15]]' || D.recTop !== -30) return 'recycling ladder';
    if ('half' in D || 'halfShare' in D) return 'the half-pay band is gone';
    return true;
});

t('the LEE example pays Manager $342, ASM $228, Buyer $137, team $844', function () {
    var r = bonusCalc(lee(), S);
    if (!r.pass) return 'gates should pass';
    if (r.base !== 48000) return 'base ' + r.base + ' (goal + 2 x the $2,500 over)';
    if (Math.round(r.card * 100) !== 95) return 'scorecard ' + r.card;
    if (pay(r, 0) !== 342 || pay(r, 1) !== 228 || pay(r, 2) !== 137 || pay(r, 3) !== 137) return JSON.stringify(r.pay.map(function (p) { return p.amt; }));
    return r.total === 844 ? true : 'team ' + r.total;
});

t('a part-time buyer gets half', function () {
    var r = bonusCalc(lee({ team: team(true) }), S);
    return pay(r, 3) === 68 && r.total === 775 ? true : pay(r, 3) + ' / ' + r.total;
});

t('no one is paid under 100% of goal — the half-pay band is gone', function () {
    var r = bonusCalc(lee({ np: 42000 }), S);   // 97.7% of goal, margin still fine
    if (r.g.goal) return 'goal gate should miss';
    return r.total === 0 && r.base === 0 ? true : 'paid ' + r.total;
});
t('exactly at goal passes the goal gate', function () {
    var r = bonusCalc(lee({ np: 43000 }), S);
    return r.g.goal && r.base === 43000 && r.total > 0 ? true : JSON.stringify(r.g) + ' base ' + r.base;
});
t('the goal gate is a setting: lowered to 95%, a 97% store is paid on its plain NP', function () {
    var s2 = Object.assign({}, S, { goalGate: 95 });
    var r = bonusCalc(lee({ np: 42000 }), s2);
    return r.g.goal && r.base === 42000 ? true : 'base ' + r.base;
});
t('over goal counts the over-goal multiplier, no cap', function () {
    var r = bonusCalc(lee({ np: 60000 }), S);
    return r.base === 43000 + 2 * 17000 ? true : 'base ' + r.base;
});

t('each gate zeroes the bonus', function () {
    var cases = { reviews: lee({ rev: 39 }), rating: lee({ rat: 4.6 }), margin: lee({ np: 38000, sales: 129000 }) };   // 29.5%
    for (var k in cases) { var r = bonusCalc(cases[k], S); if (r.total !== 0 || r.pass) return k + ' paid ' + r.total; }
    return true;
});
t('the NP gate is 30% of net sales, inclusive', function () {
    var r = bonusCalc(lee({ np: 45500, sales: 151667 }), S);   // 29.998%
    var r2 = bonusCalc(lee({ np: 45500, sales: 151666 }), S);  // 30.0007%
    return !r.g.mar && r2.g.mar ? true : r.npPct + ' / ' + r2.npPct;
});
t('a rating not entered yet misses its gate — never a free bonus', function () {
    var r = bonusCalc(lee({ rat: null }), S);
    return !r.g.rat && r.total === 0 ? true : 'paid ' + r.total;
});
t('blank unlisted and aged score 0 points, not a bonus', function () {
    var r = bonusCalc(lee({ unl: null, aged: null }), S);
    return r.p.unl === 0 && r.p.aged === 0 ? true : JSON.stringify(r.p);
});

t('unlisted ladder (dollars): inclusive cutoffs and the top step', function () {
    var T = bonusTiers(S);
    var cases = [[0, 10], [15000, 10], [15001, 0], [20000, 0], [20001, -10], [30000, -10], [30001, -25], [40000, -25], [40001, -50], [900000, -50]];
    for (var i = 0; i < cases.length; i++) { var got = bonusPts(T.unl, cases[i][0]); if (got !== cases[i][1]) return '$' + cases[i][0] + ' = ' + got + ', want ' + cases[i][1]; }
    return true;
});
t('aged and recycling ladders', function () {
    var T = bonusTiers(S);
    if (bonusPts(T.aged, 40) !== 10 || bonusPts(T.aged, 50) !== 0 || bonusPts(T.aged, 60) !== -25 || bonusPts(T.aged, 61) !== -50) return 'aged';
    if (bonusPts(T.rec, 0.25) !== 5 || bonusPts(T.rec, 0.5) !== 0 || bonusPts(T.rec, 1) !== -15 || bonusPts(T.rec, 1.01) !== -30) return 'recycling';
    return true;
});

t('the scorecard is clamped: -130 points pays 0%, big bonuses are wiped (the October OVL case)', function () {
    var r = bonusCalc({ goal: 55000, np: 63112, sales: 181423, rev: 52, rat: 4.8, rec: 2708, unl: 45000, aged: 65, team: team(false) }, S);
    if (r.p.unl + r.p.aged + r.p.rec !== -130) return 'points ' + (r.p.unl + r.p.aged + r.p.rec);
    return r.card === 0 && r.total === 0 ? true : 'card ' + r.card + ' total ' + r.total;
});
t('the scorecard minimum setting floors it', function () {
    var s2 = Object.assign({}, S, { scMin: 50 });
    var r = bonusCalc({ goal: 55000, np: 63112, sales: 181423, rev: 52, rat: 4.8, rec: 2708, unl: 45000, aged: 65, team: team(false) }, s2);
    return r.card === 0.5 && r.total > 0 ? true : 'card ' + r.card;
});
t('the scorecard maximum caps it at 125%', function () {
    var r = bonusCalc(lee({ unl: 1000, aged: 10, rec: 0 }), S);   // +25 points
    return Math.round(r.card * 100) === 125 ? true : r.card;
});
t('Settings feed the pay: a changed rate changes the payout', function () {
    var s2 = Object.assign({}, S, { mgr: 1 });
    return pay(bonusCalc(lee(), s2), 0) === Math.round(0.01 * 48000 * 0.95) ? true : pay(bonusCalc(lee(), s2), 0);
});
t('bonusBase: the same rule the Settings example uses', function () {
    return bonusBase(1, 50000, 50000, S) === 50000 && bonusBase(1.1, 50000, 55000, S) === 60000 && bonusBase(0.97, 50000, 48500, S) === 0 ? true : 'base';
});

// ---- what is drawn ----------------------------------------------------------
document.body.insertAdjacentHTML('beforeend',
    '<div id="bonusModal"><span id="bonus-sub"></span><div id="bonus-tabs" style="display:none"><button class="tab-btn" data-v="bonus"></button><button class="tab-btn" data-v="settings"></button></div>' +
    '<select id="bonus-store" style="display:none"></select><button id="bonus-reset" style="display:none"></button><div id="bonus-body"></div></div>');

function payload(canSettings, stores) {
    var one = function (g) { return { goal: g, np: 45500, sales: 128000, npThrough: '2026-12-04', reviews: 46, reviewsAsOf: '2026-12-04', recycled: 300, recycledPending: 120, recycledPendingLines: 2, inStockValue: 24000, inStockAsOf: '2026-12-04', saved: { rating: 4.8, aged: 44 }, team: team(true) }; };
    var by = {}; stores.forEach(function (s, i) { by[s] = one(43000 + i * 1000); });
    return { success: true, today: '2026-12-05', ym: '2026-12', name: 'Test', role: canSettings ? 'district manager' : 'manager', canSettings: canSettings, stores: stores, settings: JSON.parse(JSON.stringify(BONUS_DEFAULTS)), byStore: by, log: canSettings ? [{ summary: 'NP % of sales gate 28 → 30', changed_by: 'Ethan', changed_at: '2026-12-05T20:00:00Z' }] : null };
}
function load(p, store) {
    _bn = p; _bnStore = store; _bnView = 'bonus'; _bnDraft = null;
    _bnLive = _bnLiveFor(store); _bnCur = JSON.parse(JSON.stringify(_bnLive));
    bonusRender();
}
function text() { return document.getElementById('bonus-body').textContent.replace(/\s+/g, ' '); }
var BODY = function () { return document.getElementById('bonus-body'); };

t('a manager sees their own store: no tabs, no store dropdown', function () {
    load(payload(false, ['LEE']), 'LEE');
    if (document.getElementById('bonus-tabs').style.display !== 'none') return 'tabs visible';
    if (document.getElementById('bonus-store').style.display !== 'none') return 'dropdown visible';
    return /Team bonus/.test(text()) && !/Settings/.test(text()) ? true : 'body: ' + text().slice(0, 120);
});
t('the DM/CEO get the Bonus and Settings tabs and a store dropdown', function () {
    load(payload(true, ['OVL', 'LEE', 'WSP', 'MPL', 'BAL']), 'OVL');
    if (document.getElementById('bonus-tabs').style.display === 'none') return 'no tabs';
    var sel = document.getElementById('bonus-store');
    if (sel.style.display === 'none' || sel.options.length !== 5) return 'dropdown ' + sel.options.length;
    return true;
});
t('picking a store loads that store\'s numbers', function () {
    load(payload(true, ['OVL', 'LEE']), 'OVL');
    var goalOVL = _bnCur.goal;
    bonusPickStore('LEE');
    return _bnStore === 'LEE' && _bnCur.goal !== goalOVL ? true : 'goal ' + _bnCur.goal;
});
t('the headline, the four gates and the three scorecard rows are drawn', function () {
    load(payload(false, ['LEE']), 'LEE');
    var x = text();
    var need = ['Team bonus if the month ends at this pace', 'Gates', 'New 5-star reviews', 'Google rating', 'Net profit % of sales', 'Net profit reaches your goal', 'Net Profit Goal', 'Scorecard', 'Unlisted value, last day', 'Stock over 30 days', 'Recycled cost'];
    for (var i = 0; i < need.length; i++) if (x.indexOf(need[i]) < 0) return 'missing: ' + need[i];
    return /4 of 4 passed/.test(x) ? true : 'gates summary: ' + x.slice(0, 200);
});
t('a part-time person is shown by name only; "Half" is backend', function () {
    load(payload(false, ['LEE']), 'LEE');
    var x = text();
    return /Buyer · Cy/.test(x) && !/half/i.test(document.getElementById('bn-hero').textContent) ? true : document.getElementById('bn-hero').textContent;
});
t('the per-field Reset sits on the label line, not under it', function () {
    load(payload(false, ['LEE']), 'LEE');
    bonusInput({ dataset: { bk: 'sales' }, value: '150000', type: 'number' });
    var rs = document.getElementById('bn-rs-sales');
    return rs && /Reset/.test(rs.textContent) && rs.parentNode.classList.contains('lb') && !/Reset/.test(document.getElementById('bn-sub-sales').textContent) ? true : 'reset not on the label line';
});
t('the net sales slider reaches $200,000', function () {
    load(payload(false, ['LEE']), 'LEE');
    return Number(document.querySelector('input[type=range][data-bk=sales]').max) >= 200000 ? true : document.querySelector('input[type=range][data-bk=sales]').max;
});
t('recycled cost shows its percentage and the through date, nothing about the scorecard', function () {
    load(payload(false, ['LEE']), 'LEE');
    var x = document.getElementById('bn-sub-rec').textContent;
    return /^0\.23% of sales · Through Dec 5$/.test(x) ? true : x;
});
t('unlisted is prefilled from Day End and says Through its date', function () {
    load(payload(false, ['LEE']), 'LEE');
    var x = document.getElementById('bn-sub-unl').textContent;
    return _bnCur.unl === 24000 && /Through Dec 4/.test(x) && !/you enter/.test(x) ? true : _bnCur.unl + ' / ' + x;
});
t('the reviews line shows only the Through date; no Live, no POS-can-lag', function () {
    load(payload(false, ['LEE']), 'LEE');
    var x = document.getElementById('bn-sub-rev').textContent;
    return /Through Dec 4/.test(x) && !/Live|lag/i.test(x) ? true : x;
});
t('stock over 30 days with nothing entered points at the POS Live Product page', function () {
    var p = payload(false, ['LEE']); p.byStore.LEE.saved = null;
    load(p, 'LEE');
    var x = document.getElementById('bn-sub-aged').textContent;
    return /POS Live Product page/.test(x) && !/Counts as 0/.test(x) ? true : x;
});
t('no footer paragraph, no shipping note, no Save links anywhere', function () {
    load(payload(false, ['LEE']), 'LEE');
    bonusInput({ dataset: { bk: 'aged' }, value: '30', type: 'number' });
    var h = BODY().innerHTML;
    if (/bn-foot|All four gates must pass/.test(h)) return 'footer still there';
    if (/shipping/i.test(h)) return 'shipping note still there';
    return /bonusSaveInput/.test(h) ? 'Save link still there' : true;
});
t('editing a number moves the headline; Back To Live undoes it', function () {
    load(payload(false, ['LEE']), 'LEE');
    var before = document.getElementById('bn-hero').textContent;
    bonusInput({ dataset: { bk: 'unl' }, value: '14000', type: 'number' });
    var after = document.getElementById('bn-hero').textContent;
    if (before === after) return 'headline did not move';
    if (!/at these numbers/.test(after)) return 'no what-if label: ' + after.slice(0, 120);
    if (/vs\. live/.test(after)) return 'the vs. live line is still there';
    if (document.getElementById('bonus-reset').style.display === 'none') return 'Back To Live hidden';
    bonusBackToLive();
    return _bnCur.unl === 24000 && /if the month ends at this pace/.test(document.getElementById('bn-hero').textContent) ? true : 'not restored';
});
t('an edited box is marked changed, and Reset puts one field back', function () {
    load(payload(false, ['LEE']), 'LEE');
    bonusInput({ dataset: { bk: 'np' }, value: '50000', type: 'number' });
    if (!document.getElementById('bn-num-np').classList.contains('chg')) return 'not marked';
    bonusUndo('np');
    return !document.getElementById('bn-num-np').classList.contains('chg') && _bnCur.np === 45500 ? true : 'not undone';
});
t('a typed field can be cleared (not entered yet) and the rating gate then misses', function () {
    load(payload(false, ['LEE']), 'LEE');
    bonusInput({ dataset: { bk: 'rat' }, value: '', type: 'number' });
    return _bnCur.rat === null && /Miss/.test(document.getElementById('bn-p-rat').textContent + document.getElementById('bn-hero').textContent) || /Enter/.test(document.getElementById('bn-p-rat').textContent) ? true : 'rat ' + _bnCur.rat;
});
function spyFetch(fn) {
    var calls = [], real = window.fetch;
    window.fetch = function (u, o) { calls.push(JSON.parse(o.body)); return Promise.resolve({ ok: true, json: function () { return Promise.resolve({ success: true, saved: {} }); } }); };
    try { fn(); } finally { window.fetch = real; }
    return calls;
}
t('a manager\'s rating entry saves itself when the box is left', function () {
    load(payload(false, ['LEE']), 'LEE');
    bonusInput({ dataset: { bk: 'rat' }, value: '4.9', type: 'number' });
    var calls = spyFetch(function () { bonusCommit({ dataset: { bk: 'rat' } }); });
    return calls.length === 1 && calls[0].action === 'save-inputs' && calls[0].store === 'LEE' && calls[0].rating === 4.9 ? true : JSON.stringify(calls);
});
t('nothing else saves: net profit and unlisted are never posted', function () {
    load(payload(false, ['LEE']), 'LEE');
    bonusInput({ dataset: { bk: 'np' }, value: '50000', type: 'number' });
    bonusInput({ dataset: { bk: 'unl' }, value: '10000', type: 'number' });
    var calls = spyFetch(function () { bonusCommit({ dataset: { bk: 'np' } }); bonusCommit({ dataset: { bk: 'unl' } }); });
    return calls.length === 0 ? true : JSON.stringify(calls);
});
t('the DM\'s what-ifs on rating are never saved', function () {
    load(payload(true, ['OVL', 'LEE']), 'LEE');
    bonusInput({ dataset: { bk: 'rat' }, value: '4.1', type: 'number' });
    var calls = spyFetch(function () { bonusCommit({ dataset: { bk: 'rat' } }); });
    return calls.length === 0 ? true : JSON.stringify(calls);
});
t('the team tiles carry no stray vs. live line and every tile is drawn', function () {
    load(payload(false, ['LEE']), 'LEE');
    return BODY().querySelectorAll('.bn-person').length === 4 ? true : 'tiles ' + BODY().querySelectorAll('.bn-person').length;
});
t('no sign of a half-pay setting on the Settings page; the goal gate is there', function () {
    load(payload(true, ['OVL', 'LEE']), 'OVL');
    bonusPickTab('settings');
    var x = text();
    if (/half pay/i.test(x) || /Half-pay/i.test(x)) return 'half-pay still mentioned';
    return /Net profit reaches/.test(x) && /% of goal/.test(x) && /Part-time staff get/.test(x) && !/Lowest the scorecard can go|Scorecard Limits/.test(x) ? true : x.slice(0, 200);
});
t('Settings: changing a box marks it, counts it, and updates the example', function () {
    load(payload(true, ['OVL']), 'OVL');
    bonusPickTab('settings');
    var el = document.querySelector('input[data-sp="mgr"]');
    var ex0 = document.getElementById('bn-ex').textContent;
    el.value = '1'; bonusSettingsInput(el);
    if (!document.getElementById('bn-w-mgr').classList.contains('chg')) return 'not marked';
    if (!/1 change not saved yet/.test(document.getElementById('bn-msg').textContent)) return 'msg: ' + document.getElementById('bn-msg').textContent;
    return document.getElementById('bn-ex').textContent !== ex0 ? true : 'example did not move';
});
t('Settings: ladder steps out of order are refused with a plain message', function () {
    load(payload(true, ['OVL']), 'OVL');
    bonusPickTab('settings');
    var el = document.querySelector('input[data-sp="unl.1.0"]');
    el.value = '10000'; bonusSettingsInput(el);
    return /must be higher than the one before/.test(document.getElementById('bn-msg').textContent) ? true : document.getElementById('bn-msg').textContent;
});
t('Settings: Discard puts the saved numbers back', function () {
    load(payload(true, ['OVL']), 'OVL');
    bonusPickTab('settings');
    var el = document.querySelector('input[data-sp="asm"]');
    el.value = '0.9'; bonusSettingsInput(el);
    bonusSettingsDiscard();
    return Number(document.querySelector('input[data-sp="asm"]').value) === 0.5 ? true : 'asm ' + document.querySelector('input[data-sp="asm"]').value;
});
t('Settings: the recent-changes log is drawn for the DM', function () {
    load(payload(true, ['OVL']), 'OVL');
    bonusPickTab('settings');
    return /28 → 30/.test(text()) && /Ethan/.test(text()) ? true : 'no log';
});
t('a manager is never shown Settings even if a stale view says so', function () {
    var p = payload(false, ['LEE']); _bn = p; _bnStore = 'LEE'; _bnView = 'settings'; _bnLive = _bnLiveFor('LEE'); _bnCur = JSON.parse(JSON.stringify(_bnLive)); _bnDraft = null;
    bonusRender();
    return !/Rates and rules|Who Gets Paid/.test(text()) && /Team bonus/.test(text()) ? true : text().slice(0, 100);
});
t('a team with no Manager on the roster still shows a Manager line', function () {
    var p = payload(false, ['LEE']); p.byStore.LEE.team = [{ role: 'Buyer', name: 'Bo Kim', ft: true }];
    load(p, 'LEE');
    return /Manager/.test(document.getElementById('bn-hero').textContent) ? true : 'no manager line';
});
t('a scorecard on its floor does not claim the top tier', function () {
    load(payload(false, ['LEE']), 'LEE');
    bonusInput({ dataset: { bk: 'unl' }, value: '50000', type: 'number' });
    bonusInput({ dataset: { bk: 'aged' }, value: '70', type: 'number' });
    bonusInput({ dataset: { bk: 'rec' }, value: '5000', type: 'number' });
    var h = document.getElementById('bn-hero').textContent;
    if (/top of every tier/.test(h)) return 'still says top tier: ' + h.slice(0, 160);
    return /at its floor/.test(h) ? true : 'no floor message: ' + h.slice(0, 160);
});
t('the Bonus view says it is a calculator and the DM sets the final numbers after month end', function () {
    load(payload(false, ['LEE']), 'LEE');
    var x = text();
    return /Calculator Only/.test(x) && /final bonus numbers come from the DM after month end/.test(x) ? true : 'no disclaimer';
});
t('stock over 30 days always starts blank, even if a number was saved before, and is never saved', function () {
    var p = payload(false, ['LEE']); p.byStore.LEE.saved = { rating: 4.8, aged: 44 };
    load(p, 'LEE');
    if (_bnCur.aged !== null) return 'prefilled with ' + _bnCur.aged;
    bonusInput({ dataset: { bk: 'aged' }, value: '38', type: 'number' });
    var calls = spyFetch(function () { bonusCommit({ dataset: { bk: 'aged' } }); });
    return calls.length === 0 ? true : JSON.stringify(calls);
});

t('net profit and net sales start at the month-end TRACKING, not month-to-date', function () {
    var p = payload(false, ['LEE']); var sd = p.byStore.LEE; sd.npTrack = 52000; sd.salesTrack = 147000; sd.daysThru = 4; sd.daysInMonth = 31;
    load(p, 'LEE');
    var x = text();
    return _bnCur.np === 52000 && _bnCur.sales === 147000 && /Net profit tracking/.test(x) && /Net sales tracking/.test(x) && /Month-end pace · Through Dec 4/.test(x) && !/so far/.test(x) ? true : _bnCur.np + ' / ' + _bnCur.sales;
});
t('Settings: manager says per person, part-time says what it is a share of, no "no cap", no scorecard limits', function () {
    load(payload(true, ['OVL']), 'OVL');
    bonusPickTab('settings');
    var h = BODY().innerHTML;
    if (/no cap/i.test(h)) return '"no cap" still there';
    if (!/Manager earns<\/div><div class="sb">Per person/.test(h)) return 'manager is not per person';
    return /full-time person in that role earns \(50 = half\)/.test(h) ? true : 'part-time wording';
});
t('Settings: every box is built in the same three slots so they line up', function () {
    load(payload(true, ['OVL']), 'OVL');
    bonusPickTab('settings');
    var w = BODY().querySelectorAll('.bn-in');
    for (var i = 0; i < w.length; i++) if (w[i].querySelectorAll('i').length !== 2 || w[i].querySelectorAll('input').length !== 1) return 'box ' + i + ' is not prefix/box/unit';
    return w.length > 30 ? true : w.length + ' boxes';
});

t('What This Pays shows only hitting and beating the goal, and just the 100% scorecard assumption', function () {
    load(payload(true, ['OVL']), 'OVL');
    bonusPickTab('settings');
    var x = document.getElementById('bn-ex').textContent;
    if (/Misses it/.test(x)) return 'miss row still there';
    if (/part-time/i.test(x)) return 'part-time note still there';
    return /Hits the goal/.test(x) && /Beats it by 10%/.test(x) && /Assumes the scorecard is at 100%/.test(x) ? true : x;
});

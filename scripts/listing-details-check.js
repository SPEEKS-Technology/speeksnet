// THE DETAILS CHECK — the store's Details and Re-List boxes (listing-details,
// migration 0218, 2026-11-30).
//
//   powershell -File scripts/browser-check.ps1 listing-details-check.js
//
// What these pin down (Ethan's decisions, 2026-11-30):
//   - a listing with Photos + Title + Details shows three boxes, each with its
//     OWN Not Wrong — answering one never touches the others
//   - inside the Details box every row has its own Change It tick: ticked rows
//     are saved, an unticked row is a Not Wrong for that row only, note required
//     ("some can be fixed if only a portion is wrong")
//   - must-fill rows (Serial / IMEI / Password, a missing condition, a pick)
//     block the save until they are filled; nothing is sent
//   - the title preview follows the ticks
//   - a Re-List box has I Re-Listed It and its own Not Wrong, and counts under
//     the Details filter
//   - the box says it is for the manager and ASM, and a test example says so
//   - a missing condition is fixed in the POS: no text box, never required, and
//     a card with only that says I Fixed It — Recheck It (0219)
//   - a card being rechecked shows its status, not the editable box, and does
//     not hold I Fixed It back
//   - Today's Full Listing Review (daily ten paused) is the December backfill:
//     per-store old-listing counts that open the store's list, no Start button

// Stub the network ONCE (see CLAUDE.md: a per-test stub is gone before the send).
var LD_SENT = [];
_ldPost = function (p) { LD_SENT.push(p); return Promise.resolve({ ok: true, status: 200, body: { ok: true, did: ['x'], dry: false } }); };
_ldFetch = function () { return Promise.resolve({ total: 0, groups: [], noted: 0 }); };
_fqReload = function () { return Promise.resolve(); };
// The Not Wrong question answers from a queue the tests fill.
var ASKS = [], ANSWERS = [];
_ltAsk = function (o) { ASKS.push(o); return Promise.resolve(ANSWERS.length ? ANSWERS.shift() : null); };

var DT = { kind: 'details', test: false, findings: {
    wrong: [{ field: 'Processor', was: ['Ryzen 3 3100'], now: 'Ryzen 7 9700X', where: ['title', 'filter_attributes'], photo: 2, seen: 'About screen' },
            { field: 'Memory (RAM)', was: ['8GB RAM'], now: '32GB RAM', where: ['title', 'filter_attributes'], photo: 2, seen: 'About screen' }],
    blanks: [{ field: 'Serial#', mode: 'manual', note: 'Find it.' }, { field: 'Publisher', mode: 'photo', value: 'Activision', photo: 1, seen: 'cover' }],
    cond: [], items: [{ item: 'Case', move: 'add', photo: 1, seen: 'sealed in its case' }], self: [], auto: [['FCC ID', 'N/A']] } };
var PH = { kind: 'photos', verdict: 'fix', sheet: 'Gaming PCs', findings: [{ code: 'missing_shot', shot: 'Back', text: 'Missing: Back.' }], reorder: null, deletion: null };
var TI = { kind: 'title', severity: 3, current: 'PC Ryzen 3 3100 8GB RAM', suggested: 'PC Ryzen 3 3100 8GB RAM Black', findings: [{ code: 'x', says: 'y' }] };
var RL = { kind: 'relist', test: true, waiting: false, relist: { from: ['General/Other', ''], to: ['Docks/Docking Stations'], why: 'It is a dock.' } };

function card(id, lines) {
    return { productId: 'gid://shopify/Product/' + id, sku: 'MO01-' + id, title: 'PC Ryzen 3 3100 8GB RAM', price: 500,
             handle: 'h', createdAt: '2026-11-30T15:00:00Z', lister: 'Someone', photos: [{ thumb: 'a.jpg', url: 'a.jpg' }, { thumb: 'b.jpg', url: 'b.jpg' }],
             lines: lines, card: null };
}
function setup(open) {
    _ecStore = 'LEE'; _fqErr = null; _fqSel = null; _fqFilter = 'all'; _fqWaitView = false; _fqMine = false;
    _dtOff.clear(); _dtVal.clear(); _dtErr.clear(); LD_SENT = []; ASKS = []; ANSWERS = [];
    _fqData = { store: 'LEE', shop: 'paymore-lees-summit.myshopify.com', regradeOn: false, fixedToday: 0, noPhotos: [], open: open, waiting: [], scope: { stores: ['LEE'], corp: false } };
}
var count = function (h, needle) { return h.split(needle).length - 1; };
// The runner starts every promise-returning check at once; these share the
// queue's globals, so each waits for the one before it.
var Q = Promise.resolve();
function ta(name, fn) { t(name, function () { var p = Q.then(fn); Q = p.catch(function () {}); return p; }); }

t('three boxes, each with its own System Is Wrong', function () {
    setup([card(1, [PH, TI, DT])]);
    var h = _fqDetailHtml(_fqData.open[0], 'LEE');
    if (count(h, 'class="lr-fix"') !== 3) return 'expected 3 fix boxes, got ' + count(h, 'class="lr-fix"');
    if (h.indexOf("fqDismissPhotos(") < 0 || h.indexOf("fqDismissTitle(") < 0 || h.indexOf("fqDtNotWrong(") < 0) return 'each box needs its own System Is Wrong';
    return true;
});
t('every changeable row has its own tick; must-fill has none', function () {
    setup([card(1, [DT])]);
    var h = _fqDtHtml(_fqData.open[0], DT, 'LEE', false);
    // 2 wrong + Publisher + Case = 4 ticks; Serial# (must fill) none
    if (count(h, 'Change It</label>') !== 4) return 'expected 4 ticks, got ' + count(h, 'Change It</label>');
    if (h.indexOf('Must Be Filled') < 0) return 'serial should say Must Be Filled';
    if (h.indexOf('For the manager and ASM') < 0) return 'should say who it is for';
    if (h.indexOf('Already filled in for you') < 0) return 'auto N/A line missing';
    return true;
});
t('the title preview follows the ticks', function () {
    setup([card(1, [DT])]);
    var c = _fqData.open[0];
    if (_dtTitleNow(c, DT.findings) !== 'PC Ryzen 7 9700X 32GB RAM') return 'both ticked: ' + _dtTitleNow(c, DT.findings);
    fqDtTick(c.productId, 'w1', true);
    if (_dtTitleNow(c, DT.findings) !== 'PC Ryzen 7 9700X 8GB RAM') return 'RAM unticked should keep 8GB: ' + _dtTitleNow(c, DT.findings);
    return true;
});
ta('an empty must-fill row blocks the save and sends nothing', async function () {
    setup([card(1, [DT])]);
    await fqDtSave('LEE', _fqData.open[0].productId);
    if (LD_SENT.length) return 'sent with Serial# empty';
    var e = _dtErr.get(_fqData.open[0].productId);
    if (!e || e.keys.indexOf('b0') < 0) return 'Serial# should be marked';
    return true;
});
ta('partly wrong: unticked rows ask once each, the rest are saved', async function () {
    setup([card(1, [DT])]);
    var pid = _fqData.open[0].productId;
    fqDtVal(pid, 'b0', 'SN-123');
    fqDtTick(pid, 'w1', true); fqDtTick(pid, 'i0', true);
    ANSWERS = [{ note: 'Only 8GB is installed' }, { note: 'Case is not included' }];
    await fqDtSave('LEE', pid);
    if (ASKS.length !== 2) return 'expected 2 System Is Wrong questions, got ' + ASKS.length;
    if (!LD_SENT.length) return 'nothing sent';
    var r = LD_SENT[0].rows;
    if (r.w0.action !== 'apply' || r.w1.action !== 'not_wrong' || r.w1.note !== 'Only 8GB is installed') return 'wrong rows: ' + JSON.stringify(r);
    if (r.b0.value !== 'SN-123' || r.b1.action !== 'apply' || r.i0.action !== 'not_wrong') return 'blank/item rows: ' + JSON.stringify(r);
    return true;
});
ta('cancelling a System Is Wrong saves nothing', async function () {
    setup([card(1, [DT])]);
    var pid = _fqData.open[0].productId;
    fqDtVal(pid, 'b0', 'SN-1'); fqDtTick(pid, 'w0', true);
    ANSWERS = [null];
    await fqDtSave('LEE', pid);
    return LD_SENT.length ? 'sent after a cancel' : true;
});
ta('the whole-box System Is Wrong sends only the Details card', async function () {
    setup([card(1, [PH, TI, DT])]);
    ANSWERS = [{ note: 'photos are a different unit' }];
    await fqDtNotWrong('LEE', _fqData.open[0].productId);
    if (LD_SENT.length !== 1 || LD_SENT[0].action !== 'not-wrong') return 'expected one not-wrong: ' + JSON.stringify(LD_SENT);
    if (ASKS[0].body.indexOf('Photos, Title and Category boxes are not touched') < 0) return 'should say the other boxes stay';
    return true;
});
t('a re-list box: its own buttons, under the Details filter, marked test', function () {
    setup([card(2, [RL])]);
    var c = _fqData.open[0], h = _fqRlHtml(c, RL, 'LEE', false);
    if (h.indexOf('I Re-Listed It') < 0 || h.indexOf('fqDtNotWrong(') < 0) return 'buttons missing';
    if (h.indexOf('Test Run') < 0) return 'test example not marked';
    if (!_fqPass(c, 'details')) return 'should count under Details';
    if (_fqPass(c, 'photos')) return 'should not count under Photos';
    return true;
});
t('the list has a Details filter, All on its own row', function () {
    setup([card(1, [DT]), card(2, [RL]), card(3, [PH])]);
    var h = _fqHtml(false);
    if (h.indexOf("fqFilter('details')") < 0) return 'no Details filter';
    if (h.indexOf('lr-filters lr-filters-1') < 0) return 'All should sit on its own row';
    if (h.indexOf('Details 2') < 0) return 'Details count should be 2';
    return true;
});
t('I Fixed It waits while the Details box is open', function () {
    setup([card(1, [Object.assign({}, PH, { verdict: 'retake' }), DT])]);
    var h = _fqDetailHtml(_fqData.open[0], 'LEE');
    return /fqMarkFixed[^>]*disabled|disabled[^>]*fqMarkFixed/.test(h) || h.indexOf('Answer the title, details and category boxes first') >= 0 ? true : 'I Fixed It should wait';
});

var CO = { kind: 'details', test: false, findings: { wrong: [], blanks: [], cond: ['Functionality Condition'], items: [], self: [], auto: [] } };
t('a missing condition points to the POS — no text box', function () {
    setup([card(4, [CO])]);
    var h = _fqDtHtml(_fqData.open[0], CO, 'LEE', false);
    if (h.indexOf('<textarea') >= 0) return 'should not have a text box';
    if (h.indexOf('PayMore’s POS') < 0) return 'should say to fix it in the POS';
    if (h.indexOf('I Fixed It — Recheck It') < 0) return 'a POS-only card should say I Fixed It — Recheck It';
    return true;
});
ta('a POS-only card saves with no rows and nothing asked', async function () {
    setup([card(4, [CO])]);
    await fqDtSave('LEE', _fqData.open[0].productId);
    if (ASKS.length) return 'asked something';
    if (LD_SENT.length !== 1 || LD_SENT[0].action !== 'save' || Object.keys(LD_SENT[0].rows).length) return 'expected one save with no rows: ' + JSON.stringify(LD_SENT);
    return true;
});
t('being rechecked: a status box, and I Fixed It is not held back', function () {
    var RC = Object.assign({}, CO, { recheck: true, fixedBy: 'Sam', fixedAt: '2026-11-30T18:00:00Z' });
    setup([card(5, [Object.assign({}, PH, { verdict: 'retake' }), RC])]);
    var h = _fqDetailHtml(_fqData.open[0], 'LEE');
    if (h.indexOf('Being Rechecked') < 0) return 'no recheck box';
    if (h.indexOf('fqDtSave(') >= 0) return 'the recheck box should not be editable';
    if (/lr-btn lr-btn-main" disabled/.test(h)) return 'I Fixed It should not wait on a recheck';
    return true;
});
t('a card sent back by the recheck says what is still missing', function () {
    var BK = Object.assign({}, CO, { returned: 'Rechecked — still missing on the listing: Functionality Condition. Fix it in PayMore’s POS.' });
    setup([card(6, [BK])]);
    return _fqDtHtml(_fqData.open[0], BK, 'LEE', false).indexOf('still missing on the listing') >= 0 || 'no returned note';
});
t('Today: Full Listing Review is the backfill, no Start', function () {
    var h = _tdFullJob({ fullLeft: 5, fullMissed: 2, backfillLeft: 7, stores: [{ store: 'LEE', fullLeft: 5, backfillLeft: 7 }, { store: 'OVL', backfillLeft: 0 }] });
    if (h.indexOf('frOpen(') >= 0) return 'still offers the daily-ten Start';
    if (h.indexOf("lrOpenBackfill('LEE')") < 0) return 'LEE should open its backfill list';
    if (h.indexOf('7 Old Listings To Fix') < 0) return 'should say how many old listings wait';
    if (h.indexOf('lr-store-n lr-store-n-off" onclick="lrOpenBackfill(\'OVL\')') < 0) return 'a store with none should be greyed';
    var none = _tdFullJob({ backfillLeft: 0, stores: [{ store: 'LEE', backfillLeft: 0 }] });
    return none.indexOf('All Caught Up') >= 0 || 'nothing left should read All Caught Up';
});

t('a finished tab greys out and the list moves to the next one', function () {
    setup([card(1, [PH]), card(2, [DT])]);
    _fqFilter = 'title';            // Title has nothing left
    var h = _fqHtml(false);
    if (_fqFilter !== 'details') return 'should move to the next tab with work (Details), went to ' + _fqFilter;
    if (h.indexOf('lr-filter lr-filter-done" disabled onclick="fqFilter(\'title\')') < 0) return 'empty Title tab should be greyed';
    if (h.indexOf('lr-filter lr-filter-on"  onclick="fqFilter(\'details\')') < 0) return 'Details should be the lit tab';
    return true;
});
t('when everything is done: All Clear and every tab grey', function () {
    setup([]);
    _fqFilter = 'photos';
    var h = _fqHtml(false);
    if (h.indexOf('All Clear') < 0) return 'no All Clear message';
    if (count(h, 'lr-filter-done') !== 5) return 'expected all 5 tabs grey, got ' + count(h, 'lr-filter-done');
    // (the Whole Team / Just Mine switch keeps its own lit pill)
    return !/lr-filter lr-filter-on[^"]*" [^>]*fqFilter\(/.test(h) || 'no kind tab should be lit';
});

t('a System Is Wrong reason must be a sentence (Ethan 2026-12-02)', function () {
    if (_reasonOk('ACCURATE')) return 'one word accepted';
    if (_reasonOk('not new')) return 'two words accepted';
    if (!_reasonOk('not new condition')) return 'a short real reason refused';
    return _reasonOk('PICTURES 5 AND 6 ARE NOT IN THE WRONG ORDER.') || 'a real sentence refused';
});
t('a Details card sent back by the DM says who sent it', function () {
    var h = _dtBackHtml({ returned: 'Photo 4 shows ILCE-7M2.', returnedBy: 'Ethan Kushnir' });
    if (h.indexOf('Sent Back By Ethan Kushnir') < 0) return 'no Sent Back By line';
    if (_dtBackHtml({ returned: 'still missing' }).indexOf('Rechecked') < 0) return 'recheck wording lost';
    return _dtBackHtml({}) === '' || 'banner on a card nobody sent back';
});
t('Details notes carry a Send Back button', function () {
    var keep = _lhToolDt;
    _lhToolDt = { total: 1, keys: ['WSP|gid://shopify/Product/1|w0'], groups: [{ code: 'wrong', label: 'Said A Detail Was Wrong', n: 1,
        rows: [{ key: 'WSP|gid://shopify/Product/1|w0', store: 'WSP', sku: 'X1', productId: 'gid://shopify/Product/1', note: 'the label says A6000 on it', said: ['Model'] }] }] };
    var h = _lhToolDtHtml(); _lhToolDt = keep;
    return h.indexOf('lhToolDtSendBack(this)') >= 0 || 'no Send Back on a Details note';
});

ta('the backfill list asks for backfill rows only; a store tile does not', async function () {
    var asked = [], was = _lrFetch, wasLoad = window.ecLoad, wasVis = window._jumpFeatureVisible;
    _lrFetch = function (q) { asked.push(q); return Promise.resolve({ open: [], waiting: [] }); };
    window.ecLoad = undefined;
    window._jumpFeatureVisible = function () { return true; };   // _fqLoad needs the Fix Queue key
    try {
        _fqBackfill = true; await _fqLoad();
        if ((asked[0] || '').indexOf('&backfill=1') < 0) return 'backfill list did not ask for backfill=1: ' + asked[0];
        _fqBackfill = false; await _fqLoad();
        return (asked[1] || '').indexOf('backfill') < 0 || 'a store list asked for backfill rows: ' + asked[1];
    } finally { _lrFetch = was; window.ecLoad = wasLoad; window._jumpFeatureVisible = wasVis; _fqBackfill = false; }
});

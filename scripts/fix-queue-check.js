// LISTING FIXES — the list-and-detail queue and the DM's Today page
// (listing-review, 2026-11-18).
//
//   powershell -File scripts/browser-check.ps1 fix-queue-check.js
//
// Ethan picked two drawings from the Listing Review Redesign canvas: "Manager ·
// List And Detail" and "DM · Today". What these pin down:
//   - NO TABS for whoever holds the queue: managers and ASMs get the list, the
//     DM gets Today; the old tool tabs are only behind Today's "Tool Views"
//   - a listing's fixes from every tool sit in one detail, each with its own
//     button to the tool that owns it, and a "Not Wrong…" that asks why
//   - I Fixed It is only offered for what a person has to fix, and is held back
//     while a title or category fix is still open
//   - Spot Check and Confirm Fixes are one listing at a time, never one list

function fqAs(role) { sessionStorage.setItem('speeksUserRole', role); }

var FQ_PHOTO = { kind: 'photos', verdict: 'fix', sheet: 'Windows Laptops',
    findings: [{ code: 'missing_shot', shot: 'Closeup of Serial/Model Info', text: 'Missing: Closeup of Serial/Model Info.' }],
    reorder: { suggested: [2, 1], current: [1, 2] }, deletion: null };
var FQ_TITLE = { kind: 'title', severity: 3, current: 'Dell Latitude 5420 i5-1135G7', suggested: 'Dell Latitude 5420 i5-1145G7',
    findings: [{ code: 'name-wrong', says: 'The label in photo 9 says 1145G7.' }] };
var FQ_CAT = { kind: 'category', mode: 'other', to: 'laptops', toTitle: 'Laptops', from: ['Other'], title: 'Dell Latitude' };

function fqCard(id, price, lines, card) {
    return { productId: 'gid://shopify/Product/' + id, sku: 'MO02-' + id, title: 'Listing ' + id, price: price,
             handle: 'h' + id, createdAt: '2026-11-17T15:00:00Z', lister: 'Jon Rodriguez',
             photos: [{ thumb: 'a.jpg', url: 'a.jpg' }, { thumb: 'b.jpg', url: 'b.jpg' }],
             lines: lines, card: card || null };
}
function fqSetup(open, waiting, noPhotos) {
    _ecStore = 'WSP'; _fqErr = null; _fqSel = null; _fqFilter = 'all'; _fqWaitView = false; _lrMode = 'today'; _fqMine = false;
    _fqData = { store: 'WSP', shop: 'paymore-westport.myshopify.com', regradeOn: false, fixedToday: 4,
                noPhotos: noPhotos || [], open: open || [], waiting: waiting || [],
                scope: { stores: ['WSP'], corp: false } };
}
function tdSetup() {
    _spErr = null; _tdNotes = 4;
    _tdData = { day: '2026-11-18', fullLeft: 3, fullMissed: 1, fullPassed: 2, confirm: 1, spotNotes: 2,
        spotTotal: 10, spotLeft: 7, spotKinds: { photos: 3, title: 3, details: 2, category: 2 },
        stores: [{ store: 'WSP', toFix: 13, fixedToday: 4, sentBack: 1, fullLeft: 3, fullMissed: 1, fullPassed: 2 }],
        listers: [{ week: '2026-11-16', store: 'WSP', lister: 'Josiah Dixon', listed: 17, checkerFlags: 14, ethanSendBacks: 0, rate: 82 }],
        checkers: { photos: { checked: 22, misses: 1 } } };
    _cfData = { items: [{ store: 'WSP', productId: 'gid://shopify/Product/3', sku: 'MO02-3', title: 'Confirm Me', photos: [] }], shops: {} };
    _cfSkipped.clear();
}
// A Full Listing Review screen with one listing open (2026-11-30).
function frSetup(listing) {
    _frStore = 'WSP'; _frQ = ''; _frListErr = null; _frListingErr = null; _frBusy = false;
    _frList = { items: [
        { productId: 'gid://shopify/Product/5', title: 'Passed One', price: 300, lister: 'Jon', createdAt: '2026-11-18T12:00:00Z', day: '2026-11-18', pq: 'pass', reviewed: null, onList: false },
        { productId: 'gid://shopify/Product/6', title: 'Flagged One', price: 200, day: '2026-11-18', pq: 'flag', reviewed: null, onList: false },
        { productId: 'gid://shopify/Product/7', title: 'Unchecked One', price: 100, day: '2026-11-18', pq: null, reviewed: null, onList: false }] };
    _frSel = 'gid://shopify/Product/5'; _frReset();
    _frListing = Object.assign({ store: 'WSP', productId: 'gid://shopify/Product/5', title: 'Passed One', sku: 'MO02-5', price: 300,
        shop: 'paymore-westport.myshopify.com', handle: 'h', photos: [{ thumb: 'a.jpg', url: 'a.jpg' }, { thumb: 'b.jpg', url: 'b.jpg' }],
        descriptionHtml: '<p>Spec</p>', pq: 'pass', sheet: 'Small Items',
        guide: [{ label: 'Front', img: 'g1.jpg', cond: null }, { label: 'Serial', img: 'g2.jpg', cond: 'has a serial' }] }, listing || {});
    _lrMode = 'full';
}
function frDone_() { _lrMode = 'today'; _frReset(); _frSel = null; _frListing = null; _frList = null; _frBusy = false; }

t('both feature keys are in the catalog with the agreed defaults', function () {
    var fix = FEATURE_CATALOG.find(function (f) { return f.key === 'ec-view-fix-queue'; });
    var spot = FEATURE_CATALOG.find(function (f) { return f.key === 'ec-view-spot-check'; });
    if (!fix || !spot) return 'missing a key';
    // 2026-11-24: ASMs keep the store list (title, category, photos); the server
    // hides full listing reviews not sent to them (fullHidden).
    var want = ['district-manager', 'ceo', 'manager', 'owner-manager', 'assistant-manager'];
    if (want.some(function (r) { return fix.def.indexOf(r) < 0; })) return 'fix-queue def is ' + fix.def.join(',');
    var mine = FEATURE_CATALOG.find(function (f) { return f.key === 'ec-view-my-fixes'; });
    if (!mine || mine.def.indexOf('assistant-manager') < 0 || mine.def.indexOf('employee') < 0) return 'my-fixes def is ' + (mine && mine.def.join(','));
    return spot.def.join(',') === 'district-manager,ceo' || 'spot-check def is ' + spot.def.join(',');
});

t('an ASM gets the list, with no tabs', function () {
    fqAs('Assistant Manager'); fqSetup([fqCard(1, 100, [FQ_PHOTO])]);
    var h = _lhHtml();
    if (h.indexOf('lr-split') < 0) return 'not the list';
    return h.indexOf('lh-tabs') < 0 || 'a tab strip is drawn';
});

t('My Listing Corrections reads "N Listing Corrections Requested", no Ethan', function () {
    _mfData = { store: 'OVL', shop: '', items: [] }; _mfErr = null;
    var h = _mfHtml();
    return (h.indexOf('0 Listing Corrections Requested') >= 0 && h.indexOf('Ethan') < 0) || 'header wrong';
});

t('notes are two columns: label cell, note cell, no quotes', function () {
    var said = _fqTicksSaid({ parts: [{ part: 'Price', note: 'Too low.' }], photos: [{ n: 3, tags: ['Dirty Table'], note: 'Wipe it.' }] });
    var h = _lrNoteList(said);
    if (h.indexOf('<b class="lr-nk">Price</b><span class="lr-nv">Too low.</span>') < 0) return 'part not two cells: ' + h;
    if (h.indexOf('<b class="lr-nk">Photo 3</b>') < 0) return 'photo label not its own cell';
    return !/[“”]/.test(h) || 'quotes still there';
});

t('a manager gets the list, with no tabs', function () {
    fqAs('Manager'); fqSetup([fqCard(1, 100, [FQ_PHOTO])]);
    var h = _lhHtml();
    return (h.indexOf('lr-split') >= 0 && h.indexOf('lh-tabs') < 0) || 'manager page wrong';
});

t('the DM gets Today, with no tabs and no Tool Views', function () {
    fqAs('District Manager'); fqSetup([fqCard(1, 100, [FQ_PHOTO])]); tdSetup();
    var h = _lhHtml();
    if (h.indexOf('lr-today') < 0) return 'not Today';
    if (h.indexOf('lh-tabs') >= 0) return 'a tab strip on Today';
    return h.indexOf('Tool Views') < 0 || 'Tool Views is still linked';
});

t('the DM page hides the view toggle and the store picker', function () {
    fqAs('District Manager');
    return _lrDmPage() === true || '_lrDmPage is false for the DM';
});

t('a store tile opens exactly what that store’s manager sees', function () {
    fqAs('District Manager'); fqSetup([fqCard(1, 100, [FQ_PHOTO])]); tdSetup();
    _lrMode = 'store';
    var dm = _dmHtml();
    fqAs('Manager');
    var mgr = _fqHtml(false);
    _lrMode = 'today';
    if (dm.indexOf('lr-back-btn') < 0) return 'no back button';
    if (dm.indexOf('What The Store Sees') >= 0) return 'the store view still has a heading';
    var strip = function (x) { return x.replace(/^<div class="lr-screen-h">[\s\S]*?<\/div>/, ''); };
    // The manager's own Whole Team / Just Mine switch is the one difference.
    mgr = mgr.replace(/<div class="lr-filters lr-filters-2">[\s\S]*?<\/button><\/div>/, '');
    return strip(dm) === mgr || 'the DM’s store view differs from the manager’s';
});

t('the filters count each kind, and the list shows every listing', function () {
    fqAs('Manager');
    fqSetup([fqCard(1, 300, [FQ_PHOTO, FQ_TITLE]), fqCard(2, 200, [FQ_CAT]), fqCard(3, 100, [FQ_TITLE])]);
    var h = _fqHtml(false);
    if ((h.match(/<button type="button" class="lr-row/g) || []).length !== 3) return 'not three rows';
    if (h.indexOf('All 3') < 0 || h.indexOf('Photos 1') < 0 || h.indexOf('Title 2') < 0 || h.indexOf('Category 1') < 0) return 'filter counts wrong';
    fqFilter('title');
    var t2 = _fqHtml(false);
    _fqFilter = 'all';
    return (t2.match(/<button type="button" class="lr-row/g) || []).length === 2 || 'the Title filter does not narrow the list';
});

t('the first listing opens on the right with one fix box per tool', function () {
    fqAs('Manager'); fqSetup([fqCard(1, 300, [FQ_PHOTO, FQ_TITLE, FQ_CAT])]);
    var h = _fqHtml(false);
    if (h.indexOf('Fix The Order For Me') < 0) return 'no photo order button';
    if (h.indexOf('Use This Title') < 0) return 'no title button';
    if (h.indexOf('Move It') < 0) return 'no category button';
    if ((h.match(/System Is Wrong…/g) || []).length !== 3) return 'not one System Is Wrong per fix';
    return h.indexOf('Take 1 Missing Photo') >= 0 || 'the photo fix does not say what to take';
});

t('I Fixed It is held back while a title or category fix is open', function () {
    fqAs('Manager'); fqSetup([fqCard(1, 300, [FQ_PHOTO, FQ_TITLE])]);
    var h = _fqHtml(false);
    if (!/lr-btn lr-btn-main" disabled/.test(h)) return 'I Fixed It is pressable';
    // The Details box (0218) holds it back too, so the hint names all three.
    return h.indexOf('Answer the title, details and category boxes first') >= 0 || 'no reason given';
});

// Changed 2026-12-02 (Ethan): a one-click fix has no I Fixed It — the system
// does the fix. If the photos changed, the refusal itself offers I Fixed It.
t('a pure reorder offers Fix The Order and no I Fixed It', function () {
    fqAs('Manager');
    fqSetup([fqCard(1, 300, [{ kind: 'photos', verdict: 'reorder', findings: [], reorder: { suggested: [2, 1] } }])]);
    var h = _fqHtml(false);
    if (h.indexOf('fqApproveOrder(') < 0) return 'no Fix The Order';
    return h.indexOf('fqMarkFixed(') < 0 || 'I Fixed It still shown on a one-click reorder';
});
t('a reorder with a hand fix still gets I Fixed It', function () {
    var l = { kind: 'photos', verdict: 'reorder', findings: [{ code: 'lead', text: 'Lead photo is dark' }], reorder: { suggested: [2, 1] } };
    return !_fqOneClickPhotos(l) || 'a lead-photo finding is not one-click';
});
t('a ready title or both spec answers drop Recheck It', function () {
    var ready = _fqFixHtml({ productId: 'p5', photos: [] }, { kind: 'title', severity: 2, current: 'A', suggested: 'B', findings: [] }, 'MPL');
    if (ready.indexOf('fqRecheckTitle(') >= 0) return 'Recheck It beside a ready title';
    var hand = _fqFixHtml({ productId: 'p6', photos: [] }, { kind: 'title', severity: 2, current: 'A', suggested: null, findings: [] }, 'MPL');
    return hand.indexOf('fqRecheckTitle(') >= 0 || 'hand-fix title lost Recheck It';
});

t('a listing Ethan sent back is marked in the list and says why on top', function () {
    fqAs('Manager');
    fqSetup([fqCard(1, 300, [{ kind: 'ethan', ticks: { missing: ['Ports Left'], order: true, title: false, category: false, fields: [] } }],
        { status: 'open', round: 0, returnedKind: 'spot', returnedNote: 'Photo 3 is the back, no port shot', returnedBy: 'Ethan Kushnir' })]);
    var h = _fqHtml(false);
    if (h.indexOf('lr-row-back') < 0) return 'row not marked';
    if (h.indexOf('Photo Spot Check') < 0 || h.indexOf('Photo 3 is the back, no port shot') < 0) return 'no banner or note';
    if (h.indexOf('Ports Left') < 0) return 'ticks not drawn';
    return h.indexOf('fqMarkFixed(') >= 0 || 'no I Fixed It on Ethan’s fixes';
});

t('no-photo listings ride in the same list', function () {
    fqAs('Manager');
    fqSetup([fqCard(1, 300, [FQ_TITLE])], [], [{ productId: 'gid://shopify/Product/9', sku: 'MO02-9', title: 'Bare Listing', price: 50 }]);
    var h = _fqHtml(false);
    return (h.indexOf('Bare Listing') >= 0 && h.indexOf('No Photos') >= 0) || 'no-photo listing missing';
});

t('marked-fixed listings wait behind the footer link, with Undo, and say the recheck is off', function () {
    fqAs('Manager');
    fqSetup([], [fqCard(1, 300, [FQ_PHOTO], { status: 'fixed', fixedBy: 'Test ASM', fixedAt: '2026-11-18T20:00:00Z' })]);
    var h = _fqHtml(false);
    if (h.indexOf('>Being Rechecked<') < 0) return 'no Being Rechecked button';
    fqWaiting();
    var w = _fqHtml(false);
    _fqWaitView = false;
    if (w.indexOf('fqUndoFixed(') < 0) return 'no Undo';
    return w.indexOf('not switched on yet') >= 0 || 'does not say the recheck is off';
});

t('an empty list is an all clear, a failed read is not', function () {
    fqAs('Manager'); fqSetup([]);
    var empty = _fqHtml(false);
    if (empty.indexOf('Nothing To Fix At WSP') < 0) return 'no all clear';
    if (empty.indexOf('Pick A Listing') >= 0 || empty.indexOf('All Clear — Nothing To Fix Here.') < 0) return 'the panel still asks for a pick';
    _fqErr = 'boom';
    return _fqHtml(false).indexOf('This is not an all clear') >= 0 || 'a failed read reads as clear';
});

t('Today has the two jobs, a tile per store, the listers and the notes', function () {
    // Full Listing Review is paused (2026-11-30); this pins how it works when on.
    _FR_PAUSED = false; try {
    fqAs('District Manager'); fqSetup([]); tdSetup();
    var h = _tdHtml();
    if (h.indexOf('3 Reviews Ready For You') < 0) return 'full review job does not say how many are ready';
    if (h.indexOf("frOpen('WSP')") < 0 || !/lr-store-n"[^>]*>WSP <b>3<\/b>/.test(h)) return 'no per-store ready count';
    if (h.indexOf('Missed From Earlier') >= 0 || h.indexOf('Passed The Photo Check') >= 0) return 'the line under the store counts is back';
    if (h.indexOf('frClearMissed(true)') < 0 || h.indexOf('Clear 1 Missed') < 0) return 'no Clear Missed on Today';
    // The Spot Check is back, mixed (2026-12-01): ten a day in all, from every check.
    if (h.indexOf('Spot Check</span>') < 0 || h.indexOf("lrSetMode('spot')") < 0) return 'no Spot Check card';
    if (h.indexOf('7 Listings To Spot Check') < 0 || h.indexOf('3 Photos · 3 Title · 2 Details · 2 Category') < 0) return 'Spot Check card does not say how many are left, by check';
    if (/lr-line"><span>Reviews Ready<\/span><b>3<\/b>/.test(h) === false) return 'store tile does not say Reviews Ready';
    if (h.indexOf('1 Fix To Confirm') < 0) return 'confirm job wrong';
    if (h.indexOf("lrOpenStore('WSP')") < 0) return 'no store tile';
    if (h.indexOf('Josiah Dixon') < 0) return 'no listers';
    if (h.indexOf('2 Spot Check Notes') < 0 || h.indexOf('openSpotNotes()') < 0) return 'no Spot Check Notes row';
    if (h.indexOf('4 Listing Health Notes') < 0 || h.indexOf('openListingHealthTool()') < 0) return 'no Listing Health Notes row';
    return h.indexOf('Passes You Disagreed With') < 0 || 'the checks count is back';
    } finally { _FR_PAUSED = true; }
});

t('the Spot Check is back, mixed: one card per pass, which check passed it, answered ones gone', function () {
    fqAs('District Manager'); tdSetup(); _lrMode = 'spot'; _spListErr = null;
    _spData = { day: '2026-12-02', shops: {}, items: [
        { id: 2, rank: 2, store: 'LEE', kind: 'category', result: 'agree', title: 'Done One', said: 'Filed under Car Electronics', photos: [] },
        { id: 3, rank: 3, store: 'OVL', kind: 'photos', result: 'pending', title: 'Other Open', said: 'Passed', photos: [] },
        { id: 1, rank: 1, store: 'WSP', kind: 'title', result: 'pending', title: 'Open One', said: 'The title check found nothing to change', photos: [] }] };
    try {
        var h = _dmHtml();
        if (h.indexOf('The Title Check') < 0 || h.indexOf('The Photo Check') < 0) return 'does not say which check passed it';
        if (h.indexOf('spAgree(1)') < 0 || h.indexOf('spMiss(1)') < 0) return 'no Agree / Should Have Flagged on the open one';
        // Ethan 2026-12-02: answered listings leave the screen.
        if (h.indexOf('Done One') >= 0) return 'an answered listing is still on screen';
        if (h.indexOf('2 of 3 left') < 0) return 'no count left';
        // The old per-photo grading is not back.
        var gone = ['spOpen', 'spTick', 'spGrade', 'spPickPhoto'].filter(function (n) { return typeof window[n] !== 'undefined'; });
        return !gone.length || 'still defined: ' + gone.join(', ');
    } finally { _lrMode = 'today'; _spData = null; }
});

t('the last Spot Check answer clears the screen and goes back to Today', function () {
    fqAs('District Manager'); tdSetup(); _lrMode = 'spot'; _spListErr = null;
    _spData = { day: '2026-12-02', shops: {}, items: [
        { id: 2, rank: 2, store: 'LEE', kind: 'category', result: 'agree', title: 'Done One', photos: [] },
        { id: 1, rank: 1, store: 'WSP', kind: 'title', result: 'graded', title: 'Done Two', photos: [] }] };
    var went = null, was = window.lrSetMode, keepTimeout = window.setTimeout;
    window.setTimeout = function (fn) { fn(); return 0; };
    lrSetMode = function (m) { went = m; };
    try {
        _spSaving = 1;   // a save still in flight: wait, do not go home yet
        var h = _dmHtml();
        if (h.indexOf('Done One') >= 0 || h.indexOf('Done Two') >= 0) return 'answered listings still drawn';
        if (went) return 'went home before the last answer saved';
        _spSaving = 0; _dmHtml();
        if (went !== 'today') return 'did not go back to Today after the last answer';
        var card = _tdSpotJob({ spotLeft: 0, spotTotal: 10, spotKinds: {} });
        return (card.indexOf('lr-job-off') >= 0 && card.indexOf('disabled') >= 0) || 'Spot Check card is not greyed out at 0';
    } finally { lrSetMode = was; window.setTimeout = keepTimeout; _spSaving = 0; _lrMode = 'today'; _spData = null; }
});

t('Confirm Fixes is its own screen', function () {
    fqAs('District Manager'); tdSetup(); _lrMode = 'confirm';
    var h = _dmHtml();
    _lrMode = 'today';
    if (h.indexOf('Confirm Me') < 0) return 'confirm screen wrong';
    return (h.indexOf('cfConfirm(') >= 0 && h.indexOf('cfSendBack(') >= 0) || 'no Confirm / Send Back';
});

t('All Listers opens on this week through yesterday, one card per store', function () {
    fqAs('District Manager');
    _flData = { through: '2026-11-17', rows: [
        { week: '2026-11-16', store: 'WSP', lister: 'Josiah Dixon', listed: 17, flagged: 14, checkerFlags: 14, ethanSendBacks: 1, dismissed: 0, rate: 82 },
        { week: '2026-11-16', store: 'WSP', lister: 'Unknown', listed: 3, flagged: 0, checkerFlags: 0, ethanSendBacks: 0, dismissed: 0, rate: 0 },
        { week: '2026-11-09', store: 'WSP', lister: 'Josiah Dixon', listed: 10, flagged: 2, checkerFlags: 2, ethanSendBacks: 0, dismissed: 0, rate: 20 }],
        checkers: { photos: { checked: 5, misses: 1 } } };
    _flWeek = null;
    var h = _flHtml();
    if (h.indexOf('This Week') < 0 || h.indexOf('Through Yesterday') < 0 || h.indexOf('Nov 17') < 0) return 'no through date';
    if (h.indexOf('82%') < 0) return 'this week not shown';
    if (h.indexOf('20%') >= 0) return 'two weeks on one page';
    if (/Send-Backs/.test(h)) return 'the send-backs column is back';
    // Ethan 2026-12-02: no lister tag shows as its own row, last, and counts in the store total.
    if (h.indexOf('Unknown — No Lister Tag') < 0) return 'Unknown listers are hidden';
    if (h.indexOf('Unknown — No Lister Tag') < h.indexOf('Josiah Dixon')) return 'Unknown should sit last';
    if (h.indexOf('20 Checked') < 0) return 'Unknown not counted in the store total';
    if (/spot check|Listed =/.test(h)) return 'the explanation block is back';
    return (h.match(/class="fl-card"/g) || []).length === 1 || 'not one card per store';
});

t('All Listers splits the flag rate by tool, and an old payload still renders', function () {
    fqAs('District Manager');
    var keep = _flData;
    _flData = { through: '2026-11-17', rows: [
        { week: '2026-11-16', store: 'OVL', lister: 'Rorie Moore', listed: 10, flagged: 4, checkerFlags: 4, ethanSendBacks: 0, dismissed: 0, rate: 40,
          tools: { photos: 3, title: 2, details: 0, ethan: 0 }, checked: { photos: 6, title: 10, details: 0 } }] };
    _flWeek = null;
    var h = _flHtml();
    _flData = keep;
    if (!/<th class="fl-th-tool">Photos<\/th><th class="fl-th-tool">Title<\/th><th class="fl-th-tool">Details<\/th>/.test(h)) return 'no tool columns';
    // Every tool over Checked (10), percent only (2026-12-02): photos 3 → 30%, title 2 → 20%; details checked nothing → dash.
    if (h.indexOf('>30%</span></td>') < 0) return 'photos rate should be 30% of Checked';
    if (h.indexOf('>20%</span></td>') < 0) return 'title rate should be 20% of Checked';
    if (/class="fl-n">\d+\/\d+</.test(h)) return 'per-tool fractions are back';
    if (h.indexOf('has not looked at any of these listings yet">—') < 0) return 'details should be a dash';
    if (h.indexOf('1 Checked') < 0 && h.indexOf('10 Checked') < 0) return 'Checked tag missing';
    if (h.indexOf('40%') < 0) return 'overall rate missing';
    if (h.indexOf('fl-scroll') < 0) return 'table not in its own scroller';
    if (/<th>Flagged<\/th>|<th>Dismissed<\/th>/.test(h)) return 'Flagged / Dismissed columns are back';
    if (h.indexOf('fl-n-in"><span class="fl-k">4</span> of <span class="fl-k fl-k-of">10</span> flagged<') < 0) return 'total count missing from the Flag Rate cell';
    // Before the function is redeployed, rows have no tools: a dash, not 0.
    _flData = { through: '2026-11-17', rows: [{ week: '2026-11-16', store: 'OVL', lister: 'A', listed: 2, flagged: 1, checkerFlags: 1, ethanSendBacks: 0, dismissed: 0, rate: 50 }] };
    var old = _flHtml();
    _flData = keep;
    return (old.match(/<td class="fl-dim">—<\/td>/g) || []).length === 3 || 'old rows should show dashes';
});

t('All Listers steps back through the last weeks and no further', function () {
    fqAs('District Manager');
    flSetWeek('2026-11-09');
    var h = _flHtml();
    if (h.indexOf('20%') < 0 || h.indexOf('82%') >= 0) return 'the older week is not shown';
    flSetWeek('2026-10-26');
    var oldest = _flHtml();
    _flWeek = null;
    return /aria-label="Older week" disabled/.test(oldest) || 'can step past the last weeks';
});

t('Spot Check Notes is its own popup: grouped, with the ask and Clear', function () {
    fqAs('District Manager');
    _snEl();
    _snData = { total: 1, ask: 'ASK', done: [], items: [{ id: 5, store: 'WSP', productId: 'gid://shopify/Product/2', sku: 'MO02-2',
        title: 'KanDao Meeting Pro', price: 299.99, lister: 'Jon Rodriguez', note: 'No serial shot',
        ticks: { missing: ['Serial'], order: false, title: false, category: false, fields: [] }, missed: ['photos'], checkerSaid: [] }] };
    renderSpotNotes();
    var h = document.getElementById('spotNotesBody').innerHTML;
    if (h.indexOf('Photo Check Missed It') < 0) return 'not grouped by check';
    if (h.indexOf('No serial shot') < 0 || h.indexOf('Serial') < 0) return 'note or ticks missing';
    if (h.indexOf('spotNotesCopy(') < 0) return 'no copy';
    if (h.indexOf('Clear 1 Note') < 0) return 'no Clear';
    _snData = { total: 0, items: [], done: [] };
    renderSpotNotes();
    return document.getElementById('spotNotesBody').innerHTML.indexOf('No Spot Check Notes Waiting') >= 0 || 'no empty state';
});

t('the photo viewer steps through the strip it was opened from, greyed at the ends', function () {
    openAuditPhotoLightbox('b.jpg', ['a.jpg', 'b.jpg', 'c.jpg']);
    var lb = document.getElementById('auditPhotoLightbox');
    var img = function () { return lb.querySelector('img').getAttribute('src'); };
    if (img() !== 'b.jpg') return 'did not open on the clicked photo';
    if (lb.querySelector('.au-lb-count').textContent !== '2 / 3') return 'count wrong';
    auditPhotoStep(1); if (img() !== 'c.jpg') return 'next failed';
    if (!lb.querySelector('.au-lb-next').disabled) return 'next not greyed at the last photo';
    auditPhotoStep(1); if (img() !== 'c.jpg') return 'stepped past the last photo';
    auditPhotoStep(-2); if (!lb.querySelector('.au-lb-prev').disabled) return 'previous not greyed at the first photo';
    openAuditPhotoLightbox('x.jpg');
    var arrows = lb.querySelector('.au-lb-next').style.display;
    lb.style.display = 'none';
    return arrows === 'none' || 'a single photo still shows arrows';
});

t('full review shows the guide under the photos, with its sheet, pills and Back', function () {
    fqAs('District Manager'); tdSetup(); frSetup();
    var h = _dmHtml();
    frDone_();
    if (h.indexOf('The Guide — Tap A Shot That’s Missing') < 0 || h.indexOf('g2.jpg') < 0) return 'no guide pictures';
    if (h.indexOf("frMissing(true,&quot;Serial&quot;)") < 0) return 'guide shot not tappable';
    var row = (h.split('lr-guide-row')[1] || '');
    if ((row.match(/class="lr-ph-zoom"/g) || []).length !== 2 || row.indexOf('openAuditPhotoLightbox(&quot;g2.jpg&quot;') < 0) return 'guide pictures cannot be zoomed on their own';
    if ((row.match(/class="lr-ph lr-ph-tap/g) || []).length !== 2) return 'guide pictures are not the photo-row buttons';
    if (row.indexOf('pq-gimg') >= 0) return 'the zoom-cursor guide images are back';
    if (h.indexOf('If Needed') < 0) return 'conditional shot not marked';
    if (h.indexOf('Small Items guide') < 0) return 'sheet name not in the header';
    if (h.indexOf('ec-pill-shopify') < 0 || h.indexOf('ec-pill-store') < 0) return 'links are not pills';
    return /lr-back-btn[^>]*>[\s\S]*?Back<\/button>/.test(h) || 'the back button does not say Back';
});

t('full review with no guide says so', function () {
    fqAs('District Manager'); tdSetup(); frSetup({ guide: [] });
    var h = _dmHtml();
    frDone_();
    return h.indexOf('No picture guide matched this listing.') >= 0 || 'no empty-guide line';
});

t('each listing says what the photo check said', function () {
    fqAs('District Manager'); tdSetup(); frSetup();
    var h = _dmHtml();
    frDone_();
    if (h.indexOf('Photo Check Passed') < 0) return 'no Passed chip';
    if (h.indexOf('Photo Check Flagged') < 0) return 'no Flagged chip';
    return h.indexOf('Not Checked Yet') >= 0 || 'no Not Checked Yet chip';
});

t('store pills carry the ready count, and Start opens the first store with reviews', function () {
    fqAs('District Manager'); tdSetup(); frSetup();
    var h = _dmHtml();
    if (!/frSetStore\('WSP'\)">WSP <span class="lr-filter-n">3<\/span>/.test(h)) { frDone_(); return 'WSP pill has no count'; }
    _frStore = 'OVL'; _frList = {};   // stop frOpen from loading
    var was = window._frLoadList; window._frLoadList = function () {};
    try { frOpen(); } finally { window._frLoadList = was; }
    var st = _frStore;
    frDone_();
    return st === 'WSP' || 'Start opened ' + st;
});

t('a missing guide shot and Wrong Order are marked, listed, and sent', function () {
    fqAs('District Manager'); tdSetup(); frSetup();
    frMissing(true, 'Serial'); frOrder();
    var h = _dmHtml();
    var grow = h.split('lr-guide-row')[1] || '';
    if (grow.indexOf('lr-gtag lr-gtag-miss') < 0 || grow.indexOf('lr-ph-marked') < 0 || grow.indexOf('frMissing(false,&quot;Serial&quot;)') < 0) return 'Serial not shown as missing on the guide';
    if (h.indexOf('<b>Missing</b><span>Serial ✕</span>') < 0) return 'missing shot not in Flagged So Far';
    if (h.indexOf('<b>Wrong Order</b>') < 0 || h.indexOf('lr-tick lr-tick-on') < 0) return 'Wrong Order not ticked / listed';
    var sent = null, was = window._lrPost;
    window._lrPost = function (b) { sent = b; return new Promise(function () {}); };
    try { frSubmit('back'); } finally { window._lrPost = was; }
    frDone_();
    if (!sent) return 'nothing posted — a send-back of only a missing shot and the order was refused';
    if (sent.action !== 'full-review' || sent.result !== 'back') return 'wrong action/result';
    return (sent.missing.join() === 'Serial' && sent.order === true) || 'missing/order not sent: ' + JSON.stringify(sent);
});

t('Clear Missed clears this store’s older picks, after asking', function () {
    fqAs('District Manager'); tdSetup(); frSetup();
    _frList.items.push({ productId: 'gid://shopify/Product/8', title: 'Old One', price: 50, day: '2026-11-16', missed: true, pq: null, reviewed: null, onList: false });
    var h = _dmHtml();
    if (h.indexOf('frClearMissed(false)') < 0 || h.indexOf('Clear 1 Missed') < 0) { frDone_(); return 'no Clear Missed on the list'; }
    _frList.items[3].reviewed = { result: 'cleared' };
    var h2 = _dmHtml();
    frDone_();
    if (h2.indexOf('Clear 1 Missed') >= 0) return 'a cleared listing still counts as missed';
    return h2.indexOf('>Cleared</span>') >= 0 || 'a cleared listing is not marked Cleared';
});

t('a photo taps open to flag and closed again, outlined red, and zooms on its own button', function () {
    fqAs('District Manager'); tdSetup(); frSetup();
    var h0 = _dmHtml();
    if (((h0.split('lr-guide-row')[0]).match(/class="lr-ph-zoom"/g) || []).length !== 2) { frDone_(); return 'not one zoom button per photo'; }
    if (h0.indexOf('openAuditPhotoLightbox(&quot;b.jpg&quot;, [&quot;a.jpg&quot;,&quot;b.jpg&quot;])') < 0) { frDone_(); return 'zoom does not open the photo in the strip gallery'; }
    frTapPhoto(2);
    var h1 = _dmHtml();
    var open = _frForm.selPhoto;
    frTapPhoto(2);
    var closed = _frForm.selPhoto;
    frDone_();
    if (open !== 2 || !/lr-ph lr-ph-tap lr-ph-flag"[\s\S]*?frTapPhoto\(2\)/.test(h1)) return 'tapping photo 2 did not open it outlined red';
    if (h1.indexOf('lr-ph-sel') >= 0) return 'the old black outline is still used';
    return closed === null || 'a second tap did not close the photo';
});

t('Looks Good sends no missing shots or order', function () {
    fqAs('District Manager'); tdSetup(); frSetup();
    frMissing(true, 'Serial'); frOrder();
    var sent = null, was = window._lrPost;
    window._lrPost = function (b) { sent = b; return new Promise(function () {}); };
    try { frSubmit('good'); } finally { window._lrPost = was; }
    frDone_();
    return (sent && sent.result === 'good' && !sent.missing.length && sent.order === false) || 'Looks Good carried ticks: ' + JSON.stringify(sent);
});

t('an eye-only send-back reads as Check By Eye', function () {
    var said = _fqTicksSaid({ missing: [], order: false, title: false, category: false, fields: [], eye: ['Angle', 'Dirty Table'] });
    return (said.length === 1 && said[0].indexOf('Check By Eye') >= 0 && said[0].indexOf('Dirty Table') >= 0) || 'not said as Check By Eye';
});

t('the store reads each photo on its own line, with the photo', function () {
    var said = _fqTicksSaid({ missing: [], order: false, eye: ['Angle', 'Dirty Table'],
        photos: [{ n: 3, tags: ['Angle', 'Dirty Table'], note: 'shoot it level', thumb: 'p3.jpg' }, { n: 4, tags: ['Dirty Table'], note: '', thumb: 'p4.jpg' }] });
    if (said.length !== 2) return 'expected two lines, got ' + said.length;
    if (said[0].indexOf('Photo 3') < 0 || said[0].indexOf('shoot it level') < 0 || said[0].indexOf('p3.jpg') < 0) return 'photo 3 line wrong';
    return (said[1].indexOf('Photo 4') >= 0 && said[1].indexOf('Angle') < 0) || 'photo 4 line wrong';
});

t('Today greys the Full Listing Review card when nothing is ready', function () {
    // Full Listing Review is paused (2026-11-30); this pins how it works when on.
    _FR_PAUSED = false; try {
    fqAs('District Manager'); fqSetup([]); tdSetup();
    _tdData.fullLeft = 0; _tdData.stores[0].fullLeft = 0;
    var h = _tdHtml();
    return (h.indexOf('lr-job lr-job-off') >= 0 && h.indexOf('All Caught Up') >= 0 && h.indexOf('Tomorrow’s Top 10 Arrive At 6am.') >= 0) || 'not greyed';
    } finally { _FR_PAUSED = true; }
});

t('the viewer arrows are drawn, not typed, so they sit centred', function () {
    openAuditPhotoLightbox('a.jpg', ['a.jpg', 'b.jpg']);
    var lb = document.getElementById('auditPhotoLightbox');
    var ok = !!lb.querySelector('.au-lb-prev svg') && !!lb.querySelector('.au-lb-next svg');
    lb.style.display = 'none';
    return ok || 'arrows are text glyphs';
});

t('a notes row with nothing waiting is greyed out and cannot be opened', function () {
    fqAs('District Manager'); fqSetup([]); tdSetup();
    _tdData.spotNotes = 0; _tdNotes = 1;
    var h = _tdHtml();
    if (!/lr-notes lr-notes-off"><div><b>0 Spot Check Notes/.test(h)) return 'empty spot notes row not greyed';
    if (h.indexOf('disabled onclick="openSpotNotes()"') < 0) return 'empty spot notes still opens';
    return h.indexOf('disabled onclick="openListingHealthTool()"') < 0 || 'a row with a note was disabled';
});

t('a listing in Other says so plainly and can be moved right there', function () {
    fqAs('Manager');
    fqSetup([fqCard(1, 300, [{ kind: 'category', mode: 'unmatched', title: 'Altek TechChek 820', from: ['Other'] }])]);
    _fqData.shelves = [{ handle: 'test-equipment', title: 'Test Equipment' }, { handle: 'laptops', title: 'Laptops' }];
    _fqShelf.clear();
    var h = _fqHtml(false);
    if (h.indexOf('No rule knows') >= 0) return 'the old wording is back';
    if (h.indexOf('No Category Picked') < 0 || h.indexOf('Test Equipment') < 0) return 'no category picker';
    if (!/lr-btn lr-btn-go" disabled onclick="fqApproveCategory/.test(h)) return 'Move It pressable before a category is picked';
    fqPickShelf('gid://shopify/Product/1', 'test-equipment');
    var h2 = _fqHtml(false);
    _fqShelf.clear();
    return /value="test-equipment" selected/.test(h2) && !/lr-btn lr-btn-go" disabled onclick="fqApproveCategory/.test(h2) || 'picking a category does not arm Move It';
});

t('the category picker always opens downward, and the list says it is sorted', function () {
    fqAs('Manager');
    fqSetup([fqCard(1, 300, [{ kind: 'category', mode: 'unmatched', title: 'X', from: ['Other'] }])]);
    _fqData.shelves = [{ handle: 'a', title: 'A' }];
    var h = _fqHtml(false);
    if (h.indexOf('class="lr-shelf" data-dd-down') < 0) return 'picker not marked to open downward';
    // The sort moved to a Newest / Oldest / Most Valuable / Least Valuable control on 2026-12-05;
    // Most Valuable (price, highest first) is still the default.
    return /Most Valuable/.test(h) || 'the sort control is not in the list';
});

t('missing tiles show the shot name with no +, and the whole guide sits underneath', function () {
    fqAs('Manager');
    var line = { kind: 'photos', verdict: 'fix', sheet: 'Smartwatch', findings: [
        { code: 'missing_shot', shot: 'Lock/Home Screen', text: 'Missing: Lock/Home Screen — the first photo the guide asks for.' },
        { code: 'missing_shot', shot: 'Settings Page', text: 'Missing: Settings Page.' }],
        guide: [{ label: 'Lock/Home Screen', img: 'g1.jpg', cond: null }, { label: 'Front', img: 'g2.jpg', cond: null }, { label: 'Settings Page', img: 'g3.jpg', cond: null }] };
    fqSetup([fqCard(1, 300, [line])]);
    var h = _fqHtml(false);
    if (h.indexOf('lr-ph-miss') < 0) return 'no missing tiles';
    if (/lr-ph-miss[^>]*><span class="lr-n">\+/.test(h)) return 'the + is still there';
    if (h.indexOf('the first photo the guide asks') >= 0) return 'a finding sentence leaked into a tile';
    if (h.indexOf('The Guide — Shoot It Like This') < 0 || h.indexOf('g2.jpg') < 0) return 'the whole guide is not underneath';
    return (h.match(/pq-gph-miss/g) || []).length === 2 || 'the guide does not mark the two missing shots';
});

t('a listing with no photos and a title problem is one row carrying both', function () {
    fqAs('Manager');
    fqSetup([fqCard(1, 524.99, [FQ_TITLE]), fqCard(2, 899.99, [FQ_TITLE])], [],
        [{ productId: 'gid://shopify/Product/1', sku: 'MO02-1', title: 'Listing 1', price: 524.99 }]);
    var h = _fqHtml(false);
    if ((h.match(/<button type="button" class="lr-row/g) || []).length !== 2) return 'the listing is on two rows';
    if (h.indexOf('All 2') < 0) return 'the count still counts it twice';
    var first = h.split('<button type="button" class="lr-row')[1];
    return (first.indexOf('No Photos') >= 0 && first.indexOf('>Title<') >= 0) || 'the merged row does not carry both tags';
});

t('while a store loads, the page shows Loading, never the old tabbed page', function () {
    fqAs('Manager'); fqSetup([]); _fqData = null; _fqErr = null;
    var h = _lhHtml();
    return (h.indexOf('lh-tabs') < 0 && h.indexOf('Loading') >= 0) || 'the old tabbed page flashed';
});

t('the sent-back box on the store card does not name Ethan', function () {
    fqAs('Manager');
    fqSetup([fqCard(1, 300, [{ kind: 'ethan', ticks: { missing: ['Front'], order: false, photos: [] } }],
        { status: 'open', round: 0, returnedKind: 'spot', returnedNote: 'n', returnedBy: 'Ethan Kushnir' })]);
    var h = _fqHtml(false);
    return (h.indexOf('What Ethan Found') < 0 && h.indexOf('What To Fix') >= 0) || 'the box still names Ethan';
});

t('a reorder shows the new order, and no Open In Shopify button sits beside the fixes', function () {
    fqAs('Manager');
    fqSetup([fqCard(1, 139.99, [{ kind: 'photos', verdict: 'reorder', findings: [], reorder: { suggested: [2, 1] } }])]);
    var h = _fqHtml(false);
    if (h.indexOf('New Order') < 0 || h.indexOf('pq-ph-moved') < 0) return 'the new order is not shown';
    return h.indexOf('Open In Shopify') < 0 || 'Open In Shopify is still there';
});

t('View Listing sits beside Shopify / Store on the store list and Confirm Fixes', function () {
    fqAs('Manager'); fqSetup([fqCard(1, 300, [FQ_TITLE])]);
    var list = _fqHtml(false);
    if (list.indexOf("openListingView('WSP','gid://shopify/Product/1')") < 0) return 'no View Listing on the store list';
    fqAs('District Manager'); tdSetup();
    _cfData.shops = { WSP: 'paymore-westport.myshopify.com' };
    _lrMode = 'confirm'; var cf = _dmHtml();
    _lrMode = 'today';
    return cf.indexOf('openListingView(') >= 0 || 'no View Listing on Confirm Fixes';
});

t('the listing description is shown through an allow-list, never raw', function () {
    var h = _lrCleanHtml('<p onclick="x()">Hi <b>there</b></p><scr' + 'ipt>alert(1)</scr' + 'ipt><img src=x onerror="y()"><a href="javascript:z()">link</a><table><tr><td colspan="2" style="color:red">c</td></tr></table>');
    if (/script|onerror|onclick|javascript|<img|style=/.test(h)) return 'unsafe markup survived: ' + h;
    return (h.indexOf('<p>Hi <b>there</b></p>') >= 0 && h.indexOf('<td colspan="2">c</td>') >= 0 && h.indexOf('link') >= 0) || 'allowed markup lost: ' + h;
});

t('Today shows Full Listing Review to the DM, and its screen flags parts', function () {
    // Full Listing Review is paused (2026-11-30); this pins how it works when on.
    _FR_PAUSED = false; try {
    fqAs('District Manager'); fqSetup([]); tdSetup();
    var h = _tdHtml();
    if (h.indexOf('Reviews Ready For You') < 0 || h.indexOf('frOpen()') < 0) return 'no Full Listing Review job';
    _frStore = 'LEE'; _frList = { items: [{ productId: 'gid://shopify/Product/5', sku: 'MO01-5', title: 'Lenovo Flex 3', price: 139.99, createdAt: '2026-11-18T12:00:00Z', lister: 'Colin Hamilton', thumb: null, reviewed: null, onList: false }] };
    _frSel = 'gid://shopify/Product/5'; _frReset();
    _frListing = { store: 'LEE', productId: 'gid://shopify/Product/5', title: 'Lenovo Flex 3', sku: 'MO01-5', price: 139.99, shop: 'paymore-lees-summit.myshopify.com', handle: 'h',
        photos: [{ thumb: 'a.jpg', url: 'a.jpg' }], category: ['Laptops'], condition: 'Good', cosmetic: 'c', functional: 'f', included: '', notIncluded: 'Device Only', descriptionHtml: '<p>Spec</p>' };
    _lrMode = 'full';
    frFlagPart('Not Included'); frPartNote('Device Only is not missing');
    var s = _dmHtml();
    _lrMode = 'today'; _frReset(); _frSel = null; _frListing = null;
    if (s.indexOf('lr-part lr-part-flagged') < 0) return 'the flagged part is not marked';
    if (s.indexOf('Send Back To LEE') < 0 || s.indexOf('Looks Good') < 0) return 'no Looks Good / Send Back';
    return s.indexOf('Flagged So Far') >= 0 || 'no Flagged So Far list';
    } finally { _FR_PAUSED = true; }
});

t('a manager never sees Full Listing Review', function () {
    fqAs('Manager');
    return !_lrMayFull() || 'the manager holds Full Listing Review';
});

t('the store reads a full review as its own ribbon with one line per part', function () {
    fqAs('Manager');
    fqSetup([fqCard(1, 139.99, [{ kind: 'ethan', ticks: { missing: [], order: false, parts: [{ part: 'Not Included', note: 'Device Only is not missing' }], photos: [] } }],
        { status: 'open', round: 0, returnedKind: 'full', returnedNote: 'Tidy up the charger lines', returnedBy: 'Ethan Kushnir' })]);
    var h = _fqHtml(false);
    return (h.indexOf('Full Listing Review') >= 0 && h.indexOf('<b class="lr-nk">Not Included</b>') >= 0 && h.indexOf('Device Only is not missing') >= 0) || 'full-review lines not shown';
});

// View Listing, 2026-11-23: the description replaces the field grid; arrows step the main photo; "No Photos".
t('view listing shows the description, not the field grid', function () {
    var h = _lrListingHtml({ photos: [], title: 'X', descriptionHtml: '<p>Items included in this sale: cable</p>', condition: 'Good', cosmetic: 'scuffs' }, null);
    if (h.indexOf('Items included in this sale') < 0) return 'the description HTML is missing';
    if (h.indexOf('>Listing Description<') >= 0 || h.indexOf('>Title<') >= 0 || h.indexOf('>Price<') >= 0) return 'view should be photos + the HTML only';
    if (h.indexOf('>Condition<') >= 0 || h.indexOf('>Cosmetic Notes<') >= 0) return 'the old field grid is back';
    if (h.indexOf('What’s Included') >= 0) return 'Included added although the description says it';
    if (h.indexOf('No Photos') < 0) return 'no "No Photos" when there are none';
    return true;
});
t('view listing arrows step the main photo and stop at the ends', function () {
    var ph = [{ url: 'a', thumb: 'a' }, { url: 'b', thumb: 'b' }, { url: 'c', thumb: 'c' }];
    _lrViewData = { photos: ph, title: 'X' }; _lvIdx = 0;
    var h0 = _lrListingHtml(_lrViewData, null);
    if (!/lr-lv-prev"[^>]*disabled/.test(h0)) return 'prev not disabled on photo 1';
    _lvIdx = 2;
    var h2 = _lrListingHtml(_lrViewData, null);
    if (!/lr-lv-next"[^>]*disabled/.test(h2) || h2.indexOf('3 of 3') < 0) return 'next not disabled on the last photo';
    _lvIdx = 0; _lrViewData = null;
    return true;
});

// Full review, 2026-11-23: a title the Title Check already flagged cannot be flagged again.
t('full review will not flag a title the Title Check already flagged', function () {
    var rv = { form: { parts: new Map(), photos: new Map() } };
    var h = _lrListingHtml({ photos: [], title: 'X', price: 10, already: { title: 'The Title Check already flagged this title.', photos: null } }, rv);
    if (!/lr-flag" disabled[^>]*>Already Flagged/.test(h)) return 'no disabled Already Flagged button on Title';
    if (h.indexOf('lr-already') < 0) return 'the reason is not shown';
    var h2 = _lrListingHtml({ photos: [], title: 'X', price: 10, already: { title: null, photos: null } }, rv);
    if (/Already Flagged/.test(h2)) return 'Already Flagged shown on a title nothing flagged';
    return true;
});

// Full review, 2026-11-23: a second click on Flagged unflags it; no Unflag button.
t('full review: Flag toggles off on a second click', function () {
    var saved = window._fqRender; window._fqRender = function () {};
    try {
        _frListing = { already: { title: null, photos: null } };
        _frForm.parts = new Map(); _frForm.selPart = null;
        frFlagPart('Price');
        if (!_frForm.parts.has('Price')) return 'first click did not flag';
        frFlagPart('Price');
        if (_frForm.parts.has('Price')) return 'second click did not unflag';
        if (_frForm.selPart === 'Price') return 'still selected after unflag';
        var rv = { form: { parts: new Map([['Price', 'too high']]), selPart: null } };
        var h = _lrListingHtml({ photos: [], title: 'X', price: 10, already: {} }, rv);
        if (h.indexOf('Add A Note') >= 0) return 'Add A Note still on the part';
        return true;
    } finally { window._fqRender = saved; }
});

// 0203: a Notes Only card reads as notes, offers Got It, and never I Fixed It.
t('notes-only card: Got It, no I Fixed It, blue Notes chip', function () {
    var c = { productId: 'p1', title: 'X', price: 10, photos: [], lines: [{ kind: 'ethan', ticks: { parts: [{ part: 'Price', note: 'fyi' }], photos: [] } }],
              card: { status: 'open', returnedKind: 'notes', returnedNote: 'just so you know' } };
    var h = _fqDetailHtml(c, 'OVL', false);
    if (h.indexOf('fqNotesSeen') < 0) return 'no Got It';
    if (h.indexOf('fqMarkFixed') >= 0) return 'I Fixed It shown on notes';
    if (h.indexOf('Notes') < 0 || h.indexOf('From Ethan') >= 0) return 'no notes heading';
    if (_fqRowHtml(c).indexOf('lr-c-notes') < 0) return 'row chip is not Notes';
    return true;
});

// 2026-11-23: a send-back and Notes Only read as the same "From Ethan" card.
t('send-back and notes-only share one From Ethan card, overall note first', function () {
    function card(kind) { return { productId: 'p', title: 'X', price: 1, photos: [], lines: [{ kind: 'ethan', ticks: { parts: [{ part: 'Price', note: 'n' }], photos: [] } }],
        card: { status: 'open', returnedKind: kind, returnedNote: 'overall' } }; }
    var a = _fqDetailHtml(card('full'), 'OVL', false), b = _fqDetailHtml(card('notes'), 'OVL', false);
    if (a.indexOf('lr-from-fix') < 0 || b.indexOf('lr-from-notes') < 0) return 'no From Ethan card';
    if (a.indexOf('class="lr-back') >= 0 || b.indexOf('class="lr-back') >= 0) return 'old banner still shown';
    if (a.indexOf('Overall') < 0 || a.indexOf('Overall') > a.indexOf('Price')) return 'overall note not first';
    if (a.indexOf('Send For A Final Check') < 0) return 'eye-only card says Recheck Tonight';
    return true;
});

// 2026-11-24: the 5-minute picture check's pop-ups, and photo fixes in My Listing Corrections.
t('pop-up wording: pass, missing, reorder; nothing for no_sheet', function () {
    var a = _pqPopSay({ verdict: 'pass', title: 'Galaxy S26', photoCount: 12 });
    if (!a || a.head.indexOf('Great Job') < 0 || a.body.indexOf('All 12 shots') < 0 || a.body.indexOf('Galaxy S26') !== 0) return 'pass wrong: ' + JSON.stringify(a);
    var b = _pqPopSay({ verdict: 'fix', title: 'Galaxy S26', missing: ['Back', 'Ports'] });
    if (!b || b.head !== 'Fix Your Photos — 2 Missing' || b.body.indexOf('Add the Back and Ports shots.') < 0) return 'missing wrong: ' + JSON.stringify(b);
    var c = _pqPopSay({ verdict: 'reorder', title: 'Galaxy S26', reorder: true });
    if (!c || c.head !== 'Reorder Your Photos') return 'reorder wrong';
    return _pqPopSay({ verdict: 'no_sheet', title: 'X' }) === null || 'no_sheet should not pop';
});

t("a photo fix shows in My Listing Corrections with only the lister's own buttons", function () {
    _mfData = { store: 'OVL', shop: 'x', items: [], photoItems: [{ productId: 'gid://shopify/Product/9', title: 'Galaxy S26', sku: 'S1', price: 449,
        photos: [{ thumb: 't', url: 'u' }], lines: [{ kind: 'photos', verdict: 'reorder', findings: [], reorder: { suggested: [2, 1], current: [1, 2] }, guide: [] }] }] };
    _mfErr = null; _mfSel = null;
    var h = _mfHtml();
    if (h.indexOf('1 Listing Correction Requested') < 0) return 'count wrong';
    if (h.indexOf('lr-c-ph') < 0) return 'no Photos chip';
    // 2026-12-02 (Ethan): the lister gets Fix The Order For Me on their own listing — the lister's own action, never the store's.
    if (h.indexOf("mfApproveOrder('gid://shopify/Product/9')") < 0) return 'no Fix The Order For Me for the lister';
    if (h.indexOf('fqApproveOrder(') >= 0 || h.indexOf('fqDismissPhotos') >= 0) return 'store buttons shown to the lister';
    // 2026-12-02: a reorder-only card has no I Fixed It (the button fixes it);
    // the lister can still say sold, or Not Wrong with a note (mine-dismiss).
    if (h.indexOf("mfMarkFixed('gid://shopify/Product/9')") >= 0) return 'I Fixed It on a one-click reorder';
    if (h.indexOf("mfNotWrong('gid://shopify/Product/9')") < 0) return 'no System Is Wrong for the lister';
    return h.indexOf("mfMarkSold('gid://shopify/Product/9')") >= 0 || 'no It Sold for the lister';
});

t('My Listing Corrections: Being Rechecked lists what was marked fixed', function () {
    _mfData = { store: 'OVL', shop: 'x', items: [], photoItems: [],
        waiting: [{ productId: 'p7', title: 'Xbox Series X', photos: [], status: 'fixed', fixedBy: 'Rorie Moore' }] };
    _mfErr = null; _mfSel = null; _mfWaitView = false;
    var h = _mfHtml();
    if (h.indexOf('Being Rechecked 1') < 0) return 'no Being Rechecked button with its count';
    if (h.indexOf('Xbox Series X') >= 0) return 'a waiting listing is on the open list';
    _mfWaitView = true;
    h = _mfHtml(); _mfWaitView = false;
    if (h.indexOf('Xbox Series X') < 0) return 'waiting listing missing from Being Rechecked';
    return h.indexOf("mfUndoFixed('p7')") >= 0 || 'no Undo while it waits';
});

t('store list: It Sold on a photo flag, including a reorder-only one', function () {
    var saved = _fqData;
    _fqData = { store: 'OVL', shop: 'x', open: [], waiting: [] };
    try {
        var reorder = { productId: 'p8', title: 'Switch', photos: [], card: null,
            lines: [{ kind: 'photos', verdict: 'reorder', findings: [], reorder: { suggested: [2, 1] } }] };
        var h = _fqDetailHtml(reorder, 'OVL');
        if (h.indexOf("fqMarkSold('OVL','p8')") < 0) return 'no It Sold on a reorder-only flag';
        var fix = { productId: 'p9', title: 'PS5', photos: [], card: null, lines: [{ kind: 'photos', verdict: 'fix', findings: [] }] };
        h = _fqDetailHtml(fix, 'OVL');
        if (h.indexOf("fqMarkFixed('OVL','p9')") < 0) return 'no I Fixed It';
        if (h.indexOf("fqMarkSold('OVL','p9')") < 0) return 'no It Sold beside I Fixed It';
        var notes = { productId: 'p10', title: 'TV', photos: [], card: { status: 'open', returnedKind: 'notes' },
            lines: [{ kind: 'ethan', ticks: { note: 'x' } }] };
        h = _fqDetailHtml(notes, 'OVL');
        return h.indexOf('fqMarkSold') < 0 || 'It Sold shown on a notes-only card';
    } finally { _fqData = saved; }
});

t('the manager’s photo box says who else has it', function () {
    var h = _fqFixHtml({ productId: 'p1', photos: [] }, { kind: 'photos', verdict: 'fix', findings: [], sentTo: 'Rorie Moore' }, 'OVL');
    return h.indexOf('Also sent to <b>Rorie Moore</b>') >= 0 || 'no Also sent to';
});

t('pop-up names the listing: title, then SKU and price', function () {
    var a = _pqPopSay({ verdict: 'reorder', reorder: true, title: 'Galaxy S26', sku: 'OVL-1', price: 449.99 });
    return (a && a.body.indexOf('Galaxy S26\nSKU OVL-1 · $449.99\n') === 0) || 'body was: ' + (a && a.body);
});

// JUST MINE (Ethan, 2026-11-30): a manager or ASM can narrow the store's list
// to the listings they listed (or that were sent back to them).
t('Just Mine shows only my listings and my send-backs, and the counts follow', function () {
    var was = sessionStorage.getItem('speeksUserName');
    sessionStorage.setItem('speeksUserName', 'Jon Rodriguez');
    try {
        fqAs('Assistant Manager');
        var other = fqCard(2, 200, [FQ_CAT]); other.lister = 'Josiah Dixon';
        var sent = fqCard(4, 50, [FQ_TITLE], { status: 'open', returnedKind: 'notes', assignedTo: 'jon rodriguez' }); sent.lister = 'Josiah Dixon';
        fqSetup([fqCard(1, 300, [FQ_PHOTO, FQ_TITLE]), other, fqCard(3, 100, [FQ_TITLE]), sent]);
        var team = _fqHtml(false);
        if (team.indexOf('Just Mine') < 0 || team.indexOf('Whole Team') < 0) return 'no switch on the store list';
        if ((team.match(/<button type="button" class="lr-row/g) || []).length !== 4) return 'Whole Team is not all four';
        fqMine(true);
        var mine = _fqHtml(false);
        if ((mine.match(/<button type="button" class="lr-row/g) || []).length !== 3) return 'Just Mine is not three rows';
        if (mine.indexOf('Listing 2<') >= 0) return 'somebody else’s listing is on Just Mine';
        if (mine.indexOf('All 3') < 0 || mine.indexOf('Category 0') < 0) return 'counts do not follow Just Mine';
        // An empty tab is greyed and the list moves on (2026-11-30), so asking
        // for it lands on the next tab that has work.
        fqFilter('category');
        var moved = _fqHtml(false);
        if (_fqFilter === 'category') return 'an empty tab should hand over to the next';
        if (moved.indexOf('lr-filter-done" disabled onclick="fqFilter(\'category\')') < 0) return 'empty Category tab is not greyed';
        fqAs('District Manager'); _lrMode = 'store';
        if (_dmHtml().indexOf('Just Mine') >= 0) return 'the DM’s store view has the switch';
        return true;
    } finally {
        fqMine(false); _fqFilter = 'all'; _lrMode = 'today';
        if (was === null) sessionStorage.removeItem('speeksUserName'); else sessionStorage.setItem('speeksUserName', was);
    }
});

// Confirm Fixes shows the picture guide under the photos (Ethan, 2026-11-30).
t('confirm fixes shows the guide to compare against', function () {
    const was = _cfData;
    try {
        _cfData = { shops: {}, items: [{ store: 'LEE', productId: 'gid://shopify/Product/9', sku: 'MO01-9', title: 'Guide Me',
            photos: [], sheet: 'RAM', ticks: { missing: ['Label'] },
            guide: [{ label: 'Front', img: 'https://x/f.jpg', cond: null }, { label: 'Label', img: null, cond: 'has a label' }] }] };
        const h = _cfScreenHtml();
        if (!h.includes('What The Guide Shows')) return 'no guide heading';
        if (!h.includes('pq-guide') || !h.includes('https://x/f.jpg')) return 'guide strip not rendered';
        if (!h.includes('RAM guide')) return 'sheet name not in meta';
        if (h.includes('pq-tag-miss')) return 'fixed shot still tagged Missing';
        _cfData.items[0].guide = [];
        if (!_cfScreenHtml().includes('No picture guide matched')) return 'no fallback when guide is empty';
        return true;
    } finally { _cfData = was; }
});

// ⚠️ ONE-CLICK FIXES SAVE IN THE BACKGROUND (Ethan, 2026-12-01: "can it go away
// after clicking confirm/approve and load in the background"). The work below
// never resolves, so the listing stays mid-save for the whole assertion.
t('a one-click fix saves in the background: its box says Saving, the rest stay usable', function () {
    fqAs('Manager');
    var a = fqCard(1, 100, [FQ_TITLE, FQ_CAT]), b = fqCard(2, 90, [FQ_PHOTO]);
    fqSetup([a, b]); _fqSel = a.productId; _fqSaving.clear();
    _fqRun(a.productId, function () { return new Promise(function () {}); }, false, 'title');
    try {
        if (_fqSel !== a.productId) return 'moved on while the category box was still open';
        var h = _fqDetailHtml(_fqCard(a.productId), 'WSP');
        if (h.indexOf('Saving In The Background') < 0) return 'the title box does not say it is saving';
        if (h.indexOf('fqApproveTitle(') >= 0) return 'the title box still has its buttons';
        // FQ_CAT has a target, so Move It must be live while the title saves.
        if (h.indexOf('fqApproveCategory(') < 0) return 'the category box lost its button';
        if (/<button[^>]*disabled[^>]*fqApproveCategory/.test(h)) return 'the category box was disabled by the title save';
        return _fqRowHtml(a).indexOf('Saving…') >= 0 || 'the list row does not say Saving…';
    } finally { _fqSaving.clear(); }
});
t('a one-click fix on the last open box opens the next listing at once', function () {
    fqAs('Manager');
    var a = fqCard(1, 100, [FQ_TITLE]), b = fqCard(2, 90, [FQ_PHOTO]);
    fqSetup([a, b]); _fqSel = a.productId; _fqSaving.clear();
    _fqRun(a.productId, function () { return new Promise(function () {}); }, false, 'title');
    try { return _fqSel === b.productId || 'stayed on the listing while it saved'; }
    finally { _fqSaving.clear(); }
});
// Photo Not Wrong notes were saved but only READ for the parked Picture Quality
// key (2026-12-01). A Fix Queue holder must read them.
t('Listing Health Notes reads the photo and category notes for a Fix Queue holder', function () {
    var was = window._jumpFeatureVisible;
    window._jumpFeatureVisible = function (k) { return k === 'ec-view-fix-queue'; };
    try { return (_lhMayPq() && _lhMayCat()) || 'a Fix Queue holder does not get the photo / category notes'; }
    finally { window._jumpFeatureVisible = was; }
});
t('a title with no ready fix offers I Fixed It — Recheck It', function () {
    fqAs('Manager');
    var l = Object.assign({}, FQ_TITLE, { suggested: null });
    var c = fqCard(3, 80, [l]); fqSetup([c]);
    var h = _fqFixHtml(c, l, 'WSP');
    return (h.indexOf("fqRecheckTitle('WSP'") >= 0 && h.indexOf('fqApproveTitle(') < 0) || 'no Recheck It on a hand-fix title';
});

// Same card as Confirm Fixes: grayed and disabled with nothing left (2026-12-01).
t('the Spot Check card grays out like Confirm Fixes when nothing is left', function () {
    fqAs('District Manager'); tdSetup(); _tdData.spotLeft = 0; _tdData.spotTotal = 10;
    var h = _tdSpotJob(_tdData);
    if (h.indexOf('lr-job lr-job-off') < 0) return 'not grayed';
    if (!/<button[^>]*disabled[^>]*lrSetMode\('spot'\)/.test(h)) return 'Review is not disabled';
    return h.indexOf('0 Listings To Spot Check') >= 0 || 'does not say 0 to do';
});
// A title changed in Shopify shows under Being Rechecked (2026-12-01).
t('Being Rechecked lists a title changed in Shopify, with the old title and Recheck Now', function () {
    fqAs('Manager');
    var w = fqCard(9, 50, [{ kind: 'title', rechecking: true, severity: 3, was: 'Old Title', current: 'New Title', suggested: null, findings: [] }],
        { status: 'title-recheck', round: 1 });
    fqSetup([], [w]);
    var h = _fqWaitingHtml('WSP');
    if (h.indexOf('Title Changed In Shopify') < 0) return 'no title-recheck wording';
    if (h.indexOf('Was: Old Title') < 0) return 'no old title';
    return h.indexOf("fqRecheckWaiting('WSP'") >= 0 || 'no Recheck Now';
});
// LISTING HEALTH NOTES, ONE TAB PER TOOL (2026-12-01): four tabs, an empty one
// grayed and unclickable, and the open tab's own Copy The Ask.
t('Listing Health Notes has four tabs, grays the empty ones, and copies one tool at a time', function () {
    var was = window._jumpFeatureVisible;
    window._jumpFeatureVisible = function () { return true; };
    fqAs('District Manager');
    try {
        _lhToolEl();
        _lhToolFb = { total: 0, groups: [], done: [] };
        _lhToolPq = { total: 2, groups: [{ code: 'missing_shot', label: 'Said a guide shot was missing', n: 2, rows: [
            { store: 'LEE', sku: 'MO01-1', title: 'Game', note: 'No case', by: 'A', findings: ['Missing: Opened Case With Disk.'],
              photos: [{ thumb: 'a.jpg', url: 'a.jpg' }], missing: ['Opened Case With Disk'], sheet: 'Games',
              guide: [{ label: 'Opened Case With Disk', img: 'g.jpg', cond: null }] }] }], ask: 'x', keys: [] };
        _lhToolDt = { total: 0, groups: [] };
        _lhToolCat = { total: 1, groups: [{ label: 'Said to file it out of Other', n: 1, rows: [{ store: 'OVL', title: 'Dock', note: 'kit', photos: [] }] }], ask: 'y', keys: [] };
        _lhnTab = null; _lhnPicked = false;
        renderListingHealthTool();
        var b = document.getElementById('listingHealthToolBody');
        var tabs = [].slice.call(b.querySelectorAll('.lh-tab'));
        if (tabs.length !== 4) return 'expected 4 tabs, got ' + tabs.length;
        var names = tabs.map(function (x) { return x.textContent.replace(/\d+/g, '').trim(); }).join(',');
        if (names !== 'Titles,Photos,Details,Categories') return 'tabs are ' + names;
        if (!tabs[0].disabled || !tabs[2].disabled) return 'empty tabs are not grayed out';
        if (!tabs[1].classList.contains('lh-tab-on')) return 'did not open on the first tab with notes';
        if (b.querySelectorAll('.lt-ask-btn').length !== 1) return 'more than one Copy on a tab';
        if (!b.querySelector('.lh-ev .lr-strip') || !b.querySelector('.lh-ev .lr-guide-strip')) return 'photo note has no photos or guide';
        lhToolTab('categories');
        return (b.querySelector('.lt-ask-btn') || {}).getAttribute('onclick') === 'lhToolCatCopy(this)' || 'Categories tab copies the wrong ask';
    } finally { window._jumpFeatureVisible = was; _lhToolFb = _lhToolPq = _lhToolDt = _lhToolCat = null; }
});
// ⚠️ THE TABS MUST NOT BE SQUEEZED AWAY (2026-12-01). The notes body is a
// fixed-height flex column; the tab strip once shrank to its 1px border there.
t('Listing Health Notes tabs keep their height inside the fixed-height notes box, and no Cleared drawer shows', function () {
    var was = window._jumpFeatureVisible;
    window._jumpFeatureVisible = function () { return true; };
    fqAs('District Manager');
    var b;
    try {
        _lhToolEl();
        b = document.getElementById('listingHealthToolBody');
        var row = { store: 'LEE', sku: 'MO01-1', title: 'Game', note: 'No case', by: 'A', findings: [], photos: [], missing: [], guide: [] };
        var many = []; for (var i = 0; i < 40; i++) many.push(row);
        _lhToolFb = { total: 0, groups: [], done: [{ sku: 'X', note: 'old', takenAt: '2026-11-20' }] };
        _lhToolPq = { total: 40, groups: [{ code: 'x', label: 'Lots', n: 40, rows: many }], ask: 'x', keys: [], done: [{ sku: 'Y', note: 'old' }] };
        _lhToolDt = { total: 0, groups: [] }; _lhToolCat = { total: 0, groups: [] };
        _lhnTab = null; _lhnPicked = false;
        b.style.cssText = 'display:flex;flex-direction:column;height:300px;overflow-y:auto;visibility:visible;position:fixed;left:0;top:0;width:1100px';
        renderListingHealthTool();
        var bar = b.querySelector('.lh-tabs').getBoundingClientRect().height;
        if (bar < 30) return 'tab strip squeezed to ' + bar + 'px';
        var d = b.querySelector('.lh-tool-done');
        return !d || getComputedStyle(d).display === 'none' || 'a Cleared drawer still shows';
    } finally { window._jumpFeatureVisible = was; if (b) b.style.cssText = ''; _lhToolFb = _lhToolPq = _lhToolDt = _lhToolCat = null; }
});
// NO JUMP BETWEEN TABS (2026-12-01): a long tab and a short one draw at the same
// width and the same box height.
t('Listing Health Notes: switching between a long and a short tab does not move the layout', function () {
    var was = window._jumpFeatureVisible;
    window._jumpFeatureVisible = function () { return true; };
    fqAs('District Manager');
    var b;
    try {
        _lhToolEl();
        b = document.getElementById('listingHealthToolBody');
        var row = { store: 'LEE', sku: 'MO01-1', title: 'Game', note: 'No case', by: 'A', findings: [], photos: [], missing: [], guide: [] };
        var many = []; for (var i = 0; i < 40; i++) many.push(row);
        _lhToolFb = { total: 0, groups: [], done: [] };
        _lhToolPq = { total: 40, groups: [{ code: 'x', label: 'Lots', n: 40, rows: many }], ask: 'x', keys: [] };
        _lhToolDt = { total: 0, groups: [] };
        _lhToolCat = { total: 1, groups: [{ label: 'One', n: 1, rows: [row] }], ask: 'y', keys: [] };
        b.style.cssText = 'display:flex;flex-direction:column;max-height:500px;overflow-y:auto;visibility:visible;position:fixed;left:0;top:0;width:1100px';
        _lhnTab = 'photos'; _lhnPicked = true; renderListingHealthTool();
        var w1 = b.querySelector('.lh-tabs').getBoundingClientRect().width, h1 = b.getBoundingClientRect().height;
        lhToolTab('categories');
        var w2 = b.querySelector('.lh-tabs').getBoundingClientRect().width, h2 = b.getBoundingClientRect().height;
        if (Math.abs(w1 - w2) > 0.5) return 'tab strip width moved ' + w1 + ' → ' + w2;
        return Math.abs(h1 - h2) < 0.5 || 'box height moved ' + h1 + ' → ' + h2;
    } finally { window._jumpFeatureVisible = was; if (b) b.style.cssText = ''; _lhToolFb = _lhToolPq = _lhToolDt = _lhToolCat = null; }
});
// A hand-written title that passed its recheck, in Confirm Fixes (2026-12-01):
// what we wanted, what it became, and that it passed.
t('Confirm Fixes shows a hand-fixed title: what we wanted, what it became, and the recheck', function () {
    fqAs('District Manager'); tdSetup(); _cfSkipped.clear();
    _cfData = { shops: {}, items: [{ store: 'MPL', productId: 'gid://shopify/Product/7', sku: 'MO04-7', title: 'Surface Go 256GB', price: 199,
        fixedBy: 'Nick H', photos: [], regradedAt: '2026-12-01T20:00:00Z',
        regrade: { kind: 'title', was: 'Microsoft Surface Go 256GB SSD', now: 'Microsoft Surface Go 1 12.4" 256GB SSD', severity: 2,
                   suggested: null, findings: [{ code: 'missing-size', says: 'The title does not say the screen size.' }], passedAt: '2026-12-01T20:00:00Z', how: 'recheck' } }] };
    var h = _cfScreenHtml();
    if (h.indexOf('Passed The Title Recheck') < 0) return 'not drawn as a title card';
    if (h.indexOf('What We Wanted Changed') < 0 || h.indexOf('The title does not say the screen size.') < 0) return 'no reasons for the flag';
    if (h.indexOf('Microsoft Surface Go 256GB SSD') < 0) return 'no old title';
    if (h.indexOf('What It Was Changed To') < 0 || h.indexOf('12.4') < 0) return 'no new title';
    if (h.indexOf('when the store pressed Recheck It') < 0) return 'no recheck line';
    if (h.indexOf('Passed The Photo Recheck') >= 0 || h.indexOf('What The Guide Shows') >= 0) return 'photo wording on a title card';
    return h.indexOf("cfConfirm('MPL'") >= 0 || 'no Confirm button';
});
// NEEDS NEW PHOTOS (2026-12-01): a Retake The Photos card from a title note —
// on the store's list under Photos, headed with Ethan's note, not a flag.
t('a Needs New Photos card reads Retake The Photos, sits under Photos, and goes to Confirm by eye', function () {
    fqAs('Manager');
    var card = { status: 'open', round: 0, returnedKind: 'retake', returnedNote: 'Shot in LS64 boxes — retake out of the box.',
                 returnedBy: 'Ethan Kushnir', returnedAt: '2026-12-01T20:00:00Z' };
    var c = fqCard(11, 120, [{ kind: 'ethan', ticks: { retake: true, missing: [], order: false, eye: [], photos: [] } }], card);
    fqSetup([c]); _fqSel = c.productId;
    var h = _fqDetailHtml(c, 'WSP');
    if (h.indexOf('Retake The Photos') < 0) return 'no Retake The Photos heading';
    if (h.indexOf('Shot in LS64 boxes') < 0) return 'the note is not on the card';
    if (h.indexOf('not a flag against whoever listed it') < 0) return 'does not say it is not a flag';
    if (h.indexOf('I Fixed It — Send For A Final Check') < 0) return 'not sent for a final check by eye';
    return _fqPass(c, 'photos') || 'not under the Photos filter';
});
t('Listing Health Notes: a title note offers Needs New Photos to the DM', function () {
    var was = window._jumpFeatureVisible;
    window._jumpFeatureVisible = function () { return true; };
    fqAs('District Manager');
    try {
        _lhToolFb = { total: 1, groups: [{ code: 'name-wrong', n: 1, rows: [{ store: 'MPL', productId: 'gid://shopify/Product/1', sku: 'MO03-2038A',
            note: 'put inside a ls64 box', by: 'Joseph', current: 'Origin Audio LS44', suggested: 'Origin Audio LS64', findings: [] }] }], ask: 'x', keys: [] };
        var h = _lhToolTitleHtml();
        return h.indexOf('lhToolRetake(this)') >= 0 || 'no Needs New Photos button';
    } finally { window._jumpFeatureVisible = was; _lhToolFb = null; }
});
// Was "I Fixed It too" (2026-12-01); since 2026-12-02 the way out after a
// "photos changed" refusal is in the refusal itself, so the card has none.
t('a photo-order card offers Fix The Order For Me without I Fixed It', function () {
    fqAs('Manager');
    var l = { kind: 'photos', verdict: 'reorder', findings: [], reorder: { suggested: [2, 1], current: [1, 2] }, deletion: null };
    var c = fqCard(21, 90, [l]); fqSetup([c]); _fqSel = c.productId;
    var h = _fqDetailHtml(c, 'WSP');
    if (h.indexOf("fqApproveOrder('WSP'") < 0) return 'lost Fix The Order For Me';
    return h.indexOf("fqMarkFixed('WSP'") < 0 || 'I Fixed It on a one-click order card';
});
// NOTHING SHOWS ABOVE THE TABS WHEN SCROLLED (2026-12-01): the strip sticks to
// the very top of the box, covering its 20px padding, not 20px below it.
t('Listing Health Notes: scrolled, the tab strip sits flush with the top of the box', function () {
    var was = window._jumpFeatureVisible;
    window._jumpFeatureVisible = function () { return true; };
    fqAs('District Manager');
    var b;
    try {
        _lhToolEl();
        b = document.getElementById('listingHealthToolBody');
        var row = { store: 'LEE', sku: 'MO01-1', title: 'Game', note: 'n', by: 'A', findings: [], photos: [], missing: [], guide: [] };
        var many = []; for (var i = 0; i < 40; i++) many.push(row);
        _lhToolFb = { total: 0, groups: [] };
        _lhToolPq = { total: 40, groups: [{ code: 'x', label: 'Lots', n: 40, rows: many }], ask: 'x', keys: [] };
        _lhToolDt = { total: 0, groups: [] }; _lhToolCat = { total: 0, groups: [] };
        _lhnTab = 'photos'; _lhnPicked = true;
        b.className = 'manage-content';
        b.style.cssText = 'display:flex;flex-direction:column;height:400px;overflow-y:auto;visibility:visible;position:fixed;left:0;top:0;width:1100px';
        renderListingHealthTool();
        b.scrollTop = 600;
        var gap = b.querySelector('.lh-tabs').getBoundingClientRect().top - b.getBoundingClientRect().top;
        return Math.abs(gap) < 1.5 || 'tab strip sits ' + gap + 'px below the top of the box';
    } finally { window._jumpFeatureVisible = was; if (b) { b.style.cssText = ''; } _lhToolFb = _lhToolPq = _lhToolDt = _lhToolCat = null; }
});
// SEND BACK FROM A PHOTO NOTE (2026-12-01, bucket C): the store's Not Wrong overruled.
t('a photo Send Back card reads Photo Note Not Accepted, sits under Photos, and goes to Confirm by eye', function () {
    fqAs('Manager');
    var card = { status: 'open', round: 0, returnedKind: 'photo-back', returnedNote: 'Photo 5 is the bottom of the box — take the back of the watch.',
                 returnedBy: 'Ethan Kushnir', returnedAt: '2026-12-01T22:00:00Z' };
    var c = fqCard(31, 499, [{ kind: 'ethan', ticks: { photoBack: true, missing: [], order: false, eye: [], photos: [] } }], card);
    fqSetup([c]); _fqSel = c.productId;
    var h = _fqDetailHtml(c, 'WSP');
    if (h.indexOf('Photo Note Not Accepted') < 0) return 'no heading';
    if (h.indexOf('back of the watch') < 0) return 'the note is not on the card';
    if (h.indexOf('I Fixed It — Send For A Final Check') < 0) return 'not sent for a final check by eye';
    return _fqPass(c, 'photos') || 'not under the Photos filter';
});
t('Listing Health Notes: a photo note offers Send Back To The Store to the DM', function () {
    var was = window._jumpFeatureVisible;
    window._jumpFeatureVisible = function () { return true; };
    fqAs('District Manager');
    try {
        _lhToolPq = { total: 1, groups: [{ code: 'missing_shot', label: 'x', n: 1, rows: [{ store: 'MPL', productId: 'gid://shopify/Product/9', sku: 'MO03-3698B',
            title: 'Garmin', note: 'i did take a picture', by: 'Noah', findings: ['Missing: Bottom of Device.'], photos: [], missing: [], guide: [] }] }], ask: 'x', keys: [] };
        return _lhToolPqHtml().indexOf('lhToolPqSendBack(this)') >= 0 || 'no Send Back on a photo note';
    } finally { window._jumpFeatureVisible = was; _lhToolPq = null; }
});

// 2026-12-02 one-click additions (Ethan).
t('a lister sees Fix The Order For Me on their own photo card, nothing else', function () {
    var l = { kind: 'photos', verdict: 'reorder', findings: [], reorder: { suggested: [2, 1] } };
    var h = _fqFixHtml({ productId: 'p9', photos: [{ thumb: 'a', url: 'a' }, { thumb: 'b', url: 'b' }] }, l, 'OVL', 'mine');
    if (h.indexOf("mfApproveOrder('p9')") < 0) return 'no lister reorder button';
    if (h.indexOf('fqApproveOrder(') >= 0 || h.indexOf('fqDismissPhotos(') >= 0) return 'manager buttons leaked to the lister';
    var ro = _fqFixHtml({ productId: 'p9', photos: [] }, l, 'OVL', true);
    return ro.indexOf('lr-acts') < 0 || 'read-only box grew buttons';
});
t('title vs spec table offers both answers', function () {
    var l = { kind: 'title', severity: 3, current: 'PC 8GB RAM 256GB SSD', suggested: null,
        findings: [{ code: 'spec-conflict', says: 'x', pick: { field: 'Storage 1', specSays: '512 GB', specIfTitle: '256 GB', titleSays: '256GB', titleIfSpec: 'PC 8GB RAM 512GB SSD' } }] };
    var h = _fqFixHtml({ productId: 'p8', photos: [] }, l, 'MPL');
    if (h.indexOf("fqSpecSide('MPL','p8','title')") < 0 || h.indexOf("fqSpecSide('MPL','p8','spec')") < 0) return 'missing a side button';
    return h.indexOf('No ready title') < 0 || 'still says fix it in Shopify';
});
t('title vs spec table shows both places and the jump to the listing', function () {
    var l = { kind: 'title', severity: 3, current: 'PC 8GB RAM 256GB SSD', suggested: null,
        findings: [{ code: 'spec-conflict', says: 'x', pick: { field: 'Storage 1', specSays: '512 GB', specIfTitle: '256 GB', titleSays: '256GB', titleIfSpec: 'PC 8GB RAM 512GB SSD' } }] };
    var h = _fqFixHtml({ productId: 'p8', photos: [] }, l, 'MPL');
    if (h.indexOf('<mark class="lr-sp-mark">256GB</mark>') < 0) return 'title number not marked';
    if (h.indexOf('<mark class="lr-sp-mark">512 GB</mark>') < 0) return 'spec value not marked';
    if (h.indexOf("openListingView('MPL','p8', &quot;Storage 1&quot;)") < 0) return 'no jump to the spec row';
    var box = document.createElement('div');
    box.innerHTML = '<table><tr><td>Storage 1:</td><td>512 GB</td></tr><tr><td>RAM Size</td><td>8 GB</td></tr></table>';
    _lvFocusRow(box, 'Storage 1');
    return box.querySelector('tr').classList.contains('lr-lv-hit') || 'row not lit';
});
t('No Category Picked starts on the best guess', function () {
    _fqShelf.delete('p7');
    _fqData = Object.assign({}, _fqData || {}, { shelves: [{ handle: 'drones', title: 'Drones' }, { handle: 'cameras', title: 'Cameras' }] });
    var h = _fqFixHtml({ productId: 'p7', photos: [] }, { kind: 'category', mode: 'unmatched', from: ['Other'], guess: 'drones', guessTitle: 'Drones' }, 'OVL');
    if (h.indexOf('value="drones" selected') < 0) return 'guess not preselected';
    if (h.indexOf('best guess') < 0) return 'no best-guess line';
    return h.indexOf('disabled onclick="fqApproveCategory') < 0 || 'Move It still disabled';
});

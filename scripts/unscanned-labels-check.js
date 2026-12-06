// NOT SCANNED — Claims & Disputes, 2026-12-05 (0229).
//
//   powershell -File scripts/browser-check.ps1 unscanned-labels-check.js
//
// claims-disputes lists a Shopify shipping label the carrier hasn't scanned 24
// hours after it was made (Sundays not counted) as type 'label', due today until
// a scan clears it or someone presses "Called the carrier" (a check-in that
// needs a note). These checks are about the card, the badge and the save.
//
// Network stubbed once at the top (see CLAUDE.md).
window.fetch = function () { return Promise.reject(new Error('network blocked in browser-check')); };
var posted = [];
_holdPost = function (body) { posted.push(body); return Promise.resolve({ success: true }); };
_holdAfterWrite = function () { return Promise.resolve(); };

function label(o) {
    return Object.assign({
        label_key: 'OVL:5551234', store_code: 'OVL', order_id: '6201234567', order_name: '#KS01-17040',
        fulfillment_id: 'gid://shopify/Fulfillment/5551234', item_title: 'Test console', amount: 89.97,
        carrier: 'USPS', tracking_number: '9400111899223344556677', tracking_url: 'https://tools.usps.com/go/TrackConfirmAction?tLabels=9400111899223344556677',
        label_at: new Date(Date.now() - 5 * 86400000).toISOString(), display_status: 'LABEL_PRINTED',
        is_open: true, state: 'due', state_note: 'not_scanned', urgency: 'today', due_day: '2026-12-05',
        review: null, dm: null, history: [],
    }, o || {});
}
function text(html) { var d = document.createElement('div'); d.innerHTML = html; return d.textContent.replace(/\s+/g, ' '); }
function setData(list) {
    _holdData.mgr = { stores: ['OVL'], today: '2026-12-05', timers: { label: 2 }, mismatches: [], cases: [], disputes: [], payments: [], labels: list };
    _holdView.mgr = { store: '', show: 'due', kind: '' };
    _holdIndex.mgr = [];
}

t('a due label says to call the carrier, with the tracking number and a copy button', function () {
    setData([label()]);
    var h = _holdCard('mgr', 'label', label(), false, null, {});
    var s = text(h);
    if (s.indexOf('Call USPS today') < 0) return 'no call chip/box: ' + s.slice(0, 200);
    if (s.indexOf('9400111899223344556677') < 0) return 'tracking number missing';
    if (s.indexOf('USPS label') < 0) return 'kind chip missing';
    if (s.indexOf('#KS01-17040') < 0) return 'order missing';
    if (h.indexOf('inset 3px 0 0 ' + _HOLD_C.red.solid) < 0) return 'not red';
    return /copy/i.test(h) || 'no copy control';
});

t('the key is label_key', function () {
    return _holdKeyFor('label', label()) === 'OVL:5551234' || 'wrong key';
});

t('the form offers Called the carrier, not Still open', function () {
    setData([label()]);
    _holdCard('mgr', 'label', label(), false, null, {});
    _holdOpenForm.mgr = { id: 'label|OVL:5551234', mode: 'status' };
    _holdIndex.mgr = [];
    var s = text(_holdCard('mgr', 'label', label(), false, null, {}));
    _holdOpenForm.mgr = null;
    if (s.indexOf('Called the carrier') < 0) return 'no Called the carrier button';
    if (s.indexOf('Still open') >= 0) return 'generic Still open shown';
    return s.indexOf('Mark resolved') >= 0 || 'no Mark resolved';
});

t('Called the carrier with no note is refused before posting', function () {
    setData([label()]);
    posted = [];
    _holdIndex.mgr = [{ type: 'label', it: label() }];
    _holdSave('mgr', 0, 'still_open');
    return posted.length === 0 || 'posted without a note';
});

t('a checked-in label reads Carrier called and is not red', function () {
    var it = label({ state: 'checked', urgency: null, due_on: '2026-12-07',
        review: { status: 'still_open', by_name: 'Nick', note: 'USPS ref 123, at the local office', updated_at: new Date().toISOString() } });
    setData([it]);
    var h = _holdCard('mgr', 'label', it, false, null, {});
    var s = text(h);
    if (s.indexOf('Carrier called') < 0) return 'no Carrier called chip: ' + s.slice(0, 200);
    if (s.indexOf('USPS ref 123') < 0) return 'note not shown';
    return h.indexOf('inset 3px 0 0 ' + _HOLD_C.red.solid) < 0 || 'still red';
});

t('a scanned label says so and has nothing to press', function () {
    var it = label({ state: 'settled', is_open: false, outcome: 'scanned', urgency: null, first_scan_at: '2026-12-05T18:00:00Z' });
    setData([it]);
    var s = text(_holdCard('mgr', 'label', it, false, null, {}));
    if (s.indexOf('scanned it') < 0) return 'no scanned line: ' + s.slice(0, 200);
    return s.indexOf('Update status') < 0 || 'action offered on a settled label';
});

t('the badge counts due labels on the Not Scanned tab', function () {
    setData([label(), label({ label_key: 'OVL:2', state: 'checked', urgency: null })]);
    var n = _holdDueCounts('mgr', 'today');
    return n.scans === 1 || 'scans = ' + n.scans;
});

t('the list empties to a plain sentence', function () {
    setData([]);
    var s = text(_holdList('mgr', 'label', [], null));
    return s.indexOf('scanned by the carrier') >= 0 || s;
});

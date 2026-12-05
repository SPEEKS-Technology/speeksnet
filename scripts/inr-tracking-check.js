// EBAY HAS THE WRONG TRACKING ON AN OPEN INR — Claims & Disputes, 2026-12-04 (0227).
//
//   powershell -File scripts/browser-check.ps1 inr-tracking-check.js
//
// claims-disputes compares eBay's tracking on an open item-not-received request
// with the Shopify order's live fulfillments (checkInrTracking) and, when they
// differ, marks the INR due today with state_note 'tracking_mismatch'. These
// checks are about what the card says for it.
//
// Network stubbed once at the top (see CLAUDE.md).
window.fetch = function () { return Promise.reject(new Error('network blocked in browser-check')); };

function inr(o) {
    return Object.assign({
        case_key: 'inquiry:5391782527', kind: 'inquiry', ebay_id: '5391782527', store_code: 'OVL',
        order_no: '20-15469-62310', item_title: 'Test phone', is_open: true, amount: 199.99,
        opened_at: '2026-12-04T15:00:00Z', respond_by: '2026-12-08T07:59:59Z',
        tracking_carrier: 'USPS', tracking_number: '9200190267338800111111', tracking_status: 'MANIFEST',
        tracking_check: 'mismatch', shopify_tracking: 'USPS 9200190267338800222222',
        tracking_check_detail: 'eBay shows USPS 9200190267338800111111 — a label that was voided in Shopify; Shopify (#KS01-1) shipped it on USPS 9200190267338800222222',
        state: 'due', state_note: 'tracking_mismatch', urgency: 'today', due_day: '2026-12-04',
        review: null, dm: null, history: [],
    }, o || {});
}
function text(html) { var d = document.createElement('div'); d.innerHTML = html; return d.textContent.replace(/\s+/g, ' '); }
function setData(list) {
    _holdData.mgr = { stores: ['OVL'], today: '2026-12-04', timers: { ebay_case: 3 }, mismatches: [], cases: list, disputes: [], payments: [] };
    _holdView.mgr = { store: '', show: 'due', kind: '' };
    _holdIndex.mgr = [];
}

t('a mismatch card says eBay has the wrong tracking, with both sides', function () {
    setData([inr()]);
    var s = text(_holdCard('mgr', 'ebay_case', inr(), false, {}, {}));
    if (s.indexOf('eBay has the wrong tracking') < 0) return 'no chip: ' + s.slice(0, 200);
    if (s.indexOf('eBay is showing the wrong tracking') < 0) return 'no explanation box';
    if (s.indexOf('voided in Shopify') < 0) return 'detail missing';
    return s.indexOf('9200190267338800222222') >= 0 || 'the live Shopify number is not on the card';
});

t('the live tracking number has a copy button', function () {
    setData([inr()]);
    var h = _holdCard('mgr', 'ebay_case', inr(), false, {}, {});
    var d = document.createElement('div'); d.innerHTML = h;
    var box = Array.prototype.find.call(d.querySelectorAll('div'), function (x) { return /eBay is showing the wrong tracking/.test(x.textContent) && !x.querySelector('div'); });
    if (!box) return 'box not found';
    return box.querySelectorAll('button, [onclick]').length > 0 || 'no copy control in the box';
});

t('a matching INR shows no mismatch box', function () {
    var it = inr({ tracking_check: 'match', state_note: null, tracking_check_detail: 'eBay and Shopify both show it' });
    setData([it]);
    var s = text(_holdCard('mgr', 'ebay_case', it, false, {}, {}));
    return s.indexOf('wrong tracking') < 0 || 'mismatch wording on a matching INR';
});

t('a mismatch card is red (due today)', function () {
    setData([inr()]);
    var h = _holdCard('mgr', 'ebay_case', inr(), false, {}, {});
    return h.indexOf('inset 3px 0 0 ' + _HOLD_C.red.solid) >= 0 || 'no red edge';
});

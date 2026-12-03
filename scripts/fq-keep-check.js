// SN-1011 (Nick, OVL 2026-12-02): a listing with two things to fix left the
// Fix Queue when one of them was fixed under a kind filter, and the other part
// could not be reached. The listing being worked on now keeps its place.
//
//   powershell -File scripts/browser-check.ps1 fq-keep-check.js

var KP_PHOTO = { kind: 'photos', verdict: 'reorder', sheet: 'Small Items', findings: [{ code: 'order', text: 'Wrong order.' }],
    reorder: { suggested: [2, 1], current: [1, 2] }, deletion: null };
var KP_CAT = { kind: 'category', mode: 'other', to: 'drones', toTitle: 'Drones', from: ['Other'], title: 'x' };
var KP_TITLE = { kind: 'title', severity: 3, current: 'Old', suggested: 'New', findings: [] };

function kpCard(id, price, lines) {
    return { productId: 'gid://shopify/Product/' + id, sku: 'S-' + id, title: 'Listing ' + id, price: price, handle: 'h' + id,
             createdAt: '2026-12-01T15:00:00Z', lister: 'Nick', photos: [{ thumb: 'a.jpg', url: 'a.jpg' }], lines: lines, card: null };
}
function kpSetup(open) {
    sessionStorage.setItem('speeksUserRole', 'Manager');
    _ecStore = 'OVL'; _fqErr = null; _fqSel = null; _fqFilter = 'all'; _fqWaitView = false; _fqFlagView = false; _fqMine = false;
    _fqData = { store: 'OVL', shop: 'x.myshopify.com', fixedToday: 0, noPhotos: [], open: open, waiting: [], scope: { stores: ['OVL'] } };
}
var A = 'gid://shopify/Product/1', B = 'gid://shopify/Product/2', C = 'gid://shopify/Product/3';

t('photos fixed under the Photos filter: the listing stays open with its category box', function () {
    kpSetup([kpCard(1, 300, [KP_PHOTO, KP_CAT]), kpCard(2, 200, [KP_PHOTO])]);
    _fqFilter = 'photos'; _fqSel = A;
    _fqData.open[0].lines = [KP_CAT];            // the reorder saved; the reload drops the photo line
    var h = _fqHtml(false);
    if (_fqSel !== A) return 'jumped to ' + _fqSel;
    if (_fqFilter !== 'photos') return 'filter moved to ' + _fqFilter;
    if (h.indexOf('Listing 1') < 0) return 'listing 1 gone from the list';
    if (h.indexOf('Listing 2') < 0) return 'the other photo listing went missing';
    return /Drones/.test(h) || 'category box not shown';
});

t('the last photo listing: the tab does not hand over while its category is open', function () {
    kpSetup([kpCard(1, 300, [KP_PHOTO, KP_CAT]), kpCard(3, 100, [KP_TITLE])]);
    _fqFilter = 'photos'; _fqSel = A;
    _fqData.open[0].lines = [KP_CAT];
    _fqHtml(false);
    if (_fqFilter !== 'photos') return 'handed over to ' + _fqFilter;
    return _fqSel === A || 'jumped to ' + _fqSel;
});

t('once nothing is left on it, the list moves on as before', function () {
    kpSetup([kpCard(1, 300, [KP_PHOTO, KP_CAT]), kpCard(3, 100, [KP_TITLE])]);
    _fqFilter = 'photos'; _fqSel = A;
    _fqData.open = [kpCard(3, 100, [KP_TITLE])];  // both parts done: off the list
    _fqHtml(false);
    if (_fqFilter !== 'title') return 'an empty Photos tab should hand over, is ' + _fqFilter;
    return _fqSel === C || 'selected ' + _fqSel;
});

t('picking another filter lets it go; Next After counts it in place', function () {
    kpSetup([kpCard(1, 300, [KP_PHOTO, KP_CAT]), kpCard(2, 200, [KP_PHOTO]), kpCard(3, 100, [KP_TITLE])]);
    _fqFilter = 'photos'; _fqSel = A;
    _fqData.open[0].lines = [KP_CAT];
    _fqHtml(false);
    if (_fqNextAfter(A) !== B) return 'next after the kept listing: ' + _fqNextAfter(A);
    fqFilter('title');
    if (_fqSel === A) return 'still open under Title';
    _fqHtml(false);
    return _fqSel === C || 'Title list opened ' + _fqSel;
});

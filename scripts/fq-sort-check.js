// SPEEKS Connect To Fix list: the Sort select (2026-12-05).
// powershell -File scripts/browser-check.ps1 fq-sort-check.js
(function () {
    const mk = (id, price, at, extra) => Object.assign({ productId: id, sku: id, title: 'T ' + id, price, createdAt: at,
        photos: [], lines: [{ kind: 'title' }], card: null, lister: null }, extra || {});
    _fqData = {
        store: 'OVL', waiting: [], fixedToday: 0,
        // server order: sent back first, then price high → low
        open: [
            mk('back', 50, '2026-11-01T00:00:00Z', { card: { status: 'open', returnedKind: 'spot' } }),
            mk('a', 900, '2026-11-10T00:00:00Z'),
            mk('b', 300, '2026-12-03T00:00:00Z'),
            mk('c', 100, null),
            mk('d', 20, '2026-10-01T00:00:00Z'),
        ],
        noPhotos: [{ productId: 'np', sku: 'np', title: 'No pics', price: 10, handle: '', createdAt: '2026-09-01T00:00:00Z' }],
    };
    _fqFilter = 'all'; _fqMineOn = false;
    const ids = () => _fqShown('all').map(c => c.productId).join(',');
    const keep = _fqSort;

    t('default keeps the server order (No Photos, Sent Back, price high first)', function () {
        _fqSort = 'price-desc';
        return ids() === 'np,back,a,b,c,d' || ids();
    });
    t('price low first keeps the pinned rows on top', function () {
        _fqSort = 'price-asc';
        return ids() === 'np,back,d,c,b,a' || ids();
    });
    t('most recent first; no date goes last', function () {
        _fqSort = 'new';
        return ids() === 'np,back,b,a,d,c' || ids();
    });
    t('oldest first; no date goes last', function () {
        _fqSort = 'old';
        return ids() === 'np,back,d,a,b,c' || ids();
    });
    t('fqSort ignores an unknown value', function () {
        _fqSort = 'old'; fqSort('nonsense');
        return _fqSort === 'old' || _fqSort;
    });
    t('the list header draws the select with the chosen sort selected', function () {
        _fqSort = 'new';
        const h = _fqHtml(false);
        if (!/class="lr-sort-sel"/.test(h)) return 'no select';
        if (!/<option value="new" selected>Newest/.test(h)) return 'chosen sort not selected';
        if (/Sorted By Price, Highest First/.test(h)) return 'old fixed label still drawn';
        return (h.match(/<option /g) || []).length === 4 || 'expected 4 options';
    });
    _fqSort = keep;
})();

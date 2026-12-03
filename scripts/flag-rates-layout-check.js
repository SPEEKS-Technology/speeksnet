// FLAG RATES — one column per tool (2026-12-02), layout checks. Measures the real styles.css.
//
//   powershell -File scripts/browser-check.ps1 flag-rates-layout-check.js -WindowSize 1440,900
//   powershell -File scripts/browser-check.ps1 flag-rates-layout-check.js
//
// Eight columns don't fit a phone. The table keeps a min-width and scrolls inside
// .fl-scroll; the card itself is overflow: hidden (for its radius), so if the
// scroll ever moves onto the card the right-hand columns are clipped with no
// scrollbar — the Overview-cards bug the B2B layout suite caught.

var ROWS = [
    { week: '2026-11-30', store: 'OVL', lister: 'Zach Marchesano', listed: 17, flagged: 11, checkerFlags: 11, ethanSendBacks: 0, dismissed: 1, rate: 65,
      tools: { photos: 10, title: 3, details: 1, ethan: 0 }, checked: { photos: 17, title: 15, details: 9 } },
    { week: '2026-11-30', store: 'OVL', lister: 'A Very Long Lister Name Indeed', listed: 3, flagged: 0, checkerFlags: 0, ethanSendBacks: 0, dismissed: 0, rate: 0,
      tools: { photos: 0, title: 0, details: 0, ethan: 0 } },
    { week: '2026-11-30', store: 'OVL', lister: 'Unknown', listed: 47, flagged: 2, checkerFlags: 2, ethanSendBacks: 0, dismissed: 0, rate: 4,
      tools: { photos: 2, title: 0, details: 0, ethan: 0 } }];

function mount(width) {
    var stage = document.getElementById('fl-stage');
    if (!stage) { stage = document.createElement('div'); stage.id = 'fl-stage'; document.body.appendChild(stage); }
    stage.style.cssText = 'width:' + width + 'px; position:relative;';
    _flData = { through: '2026-12-01', rows: ROWS };
    _flWeek = null;
    stage.innerHTML = _flHtml({ embedded: true });
    return stage;
}

[1440, 390].forEach(function (W) {
    t('flag rates table at ' + W + 'px: every column reachable, nothing clipped', function () {
        if (W < 700 && !matchMedia('(max-width: 900px)').matches) return true; // phone CSS only on the phone run
        var stage = mount(W);
        var card = stage.querySelector('.fl-card'), sc = stage.querySelector('.fl-scroll'), tbl = stage.querySelector('.fl-table');
        if (!card || !sc || !tbl) return 'no card / scroller / table';
        var cr = card.getBoundingClientRect(), sr = stage.getBoundingClientRect();
        if (cr.right > sr.right + 1) return 'card wider than the page: ' + Math.round(cr.width);
        if (getComputedStyle(sc).overflowX === 'visible') return 'scroller does not scroll';
        if (W >= 1000 && sc.scrollWidth > sc.clientWidth + 1) return 'scrolls sideways on a desktop';
        sc.scrollLeft = sc.scrollWidth;
        var last = tbl.querySelector('tbody tr td:last-child').getBoundingClientRect(), vr = sc.getBoundingClientRect();
        if (last.right > vr.right + 1) return 'Flag Rate column unreachable: ' + Math.round(last.right) + ' > ' + Math.round(vr.right);
        sc.scrollLeft = 0;
        var bad = [];
        tbl.querySelectorAll('thead th').forEach(function (th) {
            var r = th.getBoundingClientRect();
            if (th.scrollWidth > th.clientWidth + 1) bad.push(th.textContent + ' header clipped');
            if (r.width < 55) bad.push(th.textContent + '=' + Math.round(r.width) + 'px');
        });
        tbl.querySelectorAll('.fl-rate').forEach(function (s) { if (s.getBoundingClientRect().height > 30) bad.push('a rate wraps'); });
        // The total cell (rate, bar, "N of M flagged") stays inside its column.
        tbl.querySelectorAll('td.fl-total').forEach(function (td) { if (td.scrollWidth > td.clientWidth + 1) bad.push('Flag Rate cell overflows'); });
        return bad.length ? bad.join(', ') : true;
    });
});

// Ethan 2026-12-02: "line up the numbers on the flag rate better". Every bar
// starts at the same x, and every count's "of" sits at the same x, whatever
// the numbers (1 of 1 vs 18 of 21).
t('flag rate cells line up down the table', function () {
    var stage = mount(1440);
    var bars = [].map.call(stage.querySelectorAll('td.fl-total .fl-mini'), function (b) { return Math.round(b.getBoundingClientRect().left); });
    var ofs = [].map.call(stage.querySelectorAll('td.fl-total .fl-k-of'), function (k) { return Math.round(k.getBoundingClientRect().left); });
    if (bars.length < 3 || ofs.length < 3) return 'cells missing';
    var spread = function (xs) { return Math.max.apply(null, xs) - Math.min.apply(null, xs); };
    if (spread(bars) > 1) return 'bars start at different x: ' + bars.join(',');
    if (spread(ofs) > 1) return 'counts do not line up: ' + ofs.join(',');
    return true;
});

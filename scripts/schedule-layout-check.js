// STAFF SCHEDULE LAYOUT — does the Schedule tab fit at phone, tablet, desktop.
//
//   powershell -File scripts/browser-check.ps1 schedule-layout-check.js
//   powershell -File scripts/browser-check.ps1 schedule-layout-check.js -WindowSize 1440,900
//
// Real styles.css. "Broken" = something wider than the frame that is not inside
// a wrapper built to scroll. The grid sits in .sch-gridwrap, which scrolls
// sideways on a phone on purpose; the page growing is not allowed, and neither
// is the toolbar spilling out.

_schSaveNow = function () { return Promise.resolve(); };
_featureOv = { role: {}, user: {} };

function schStage(width, edit, status) {
    var host = document.getElementById('layout-host');
    if (!host) { host = document.createElement('div'); host.id = 'layout-host'; document.body.appendChild(host); }
    host.style.cssText = 'width:' + width + 'px;overflow:hidden;';
    host.innerHTML = '<div class="card cb-panel ws-panel sch-panel"><div class="cb-head"><div class="cb-head-main"><div class="cb-head-titles"><span class="cb-head-title">Schedule</span><span id="schSubtitle" class="cb-head-sub"></span></div></div></div><div class="cb-scroll ws-scroll" id="schBody"></div></div>';
    _schWeek = '2026-12-07'; _schStore = 'OVL'; _schExtra = [];
    _sch = { me: { id: 'u3' }, can: { editStore: edit, allStores: false }, stores: ['OVL'], store: 'OVL', week_start: _schWeek,
        week: { status: status, published_at: '2026-12-03T15:00:00+00:00', published_by: 'Pat', changed_since_publish: status === 'published' },
        people: [1, 2, 3, 4, 5, 6].map(function (i) { return { id: 'u' + i, name: 'Person With A Long Name ' + i, role: i === 1 ? 'Manager' : 'Employee', store: 'OVL' }; }),
        others: [{ id: 'u9', name: 'Floater', role: 'Employee', store: 'LEE' }], templates: [], prev_week_shifts: 3 };
    _schCells = {};
    _schDates().forEach(function (d, j) {
        [1, 2, 3, 4, 5, 6].forEach(function (i) {
            _schCells['u' + i + '|' + d] = (i + j) % 6 === 0
                ? { user_id: 'u' + i, day: d, kind: 'off', note: 'Requested off weeks ago' }
                : { user_id: 'u' + i, day: d, kind: 'shift', start_min: 555, end_min: 1155, break_min: 30, note: i === 2 ? 'Training with the new hire' : null };
        });
    });
    schRender();
    void host.offsetHeight;
    return host;
}
function schOverflow(host) {
    var bad = [], limit = host.getBoundingClientRect().right;
    host.querySelectorAll('*').forEach(function (el) {
        var r = el.getBoundingClientRect();
        if (!r.width || r.right <= limit + 1) return;
        for (var p = el.parentElement; p && p !== host; p = p.parentElement) {
            var s = getComputedStyle(p).overflowX;
            if (s === 'auto' || s === 'scroll') return;
            if (getComputedStyle(p).overflow === 'hidden' && p.classList.contains('sch-chip')) return;
        }
        bad.push((el.className || el.tagName) + ' → ' + Math.round(r.right - limit) + 'px');
    });
    return bad;
}

[390, 820, 1440].forEach(function (w) {
    t('editor fits at ' + w + 'px (grid scrolls inside its wrapper)', function () {
        var bad = schOverflow(schStage(w, true, 'published'));
        return bad.length ? bad.slice(0, 5).join('; ') : true;
    });
    t('staff view fits at ' + w + 'px', function () {
        var bad = schOverflow(schStage(w, false, 'published'));
        return bad.length ? bad.slice(0, 5).join('; ') : true;
    });
    t('every cell is a usable size at ' + w + 'px', function () {
        var host = schStage(w, true, 'draft');
        var small = Array.from(host.querySelectorAll('td.sch-cell')).filter(function (td) { var r = td.getBoundingClientRect(); return r.width < 70 || r.height < 44; });
        return small.length ? small.length + ' cells under 70×44, e.g. ' + Math.round(small[0].getBoundingClientRect().width) + 'px wide' : true;
    });
});

t('day columns stay the same width', function () {
    var host = schStage(1440, true, 'draft');
    var widths = Array.from(host.querySelectorAll('thead th')).slice(1, 7).map(function (th) { return Math.round(th.getBoundingClientRect().width); });
    var spread = Math.max.apply(null, widths) - Math.min.apply(null, widths);
    return spread <= 2 || 'day columns differ by ' + spread + 'px: ' + widths.join(',');
});

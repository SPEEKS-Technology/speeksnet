// BONUS CALCULATOR LAYOUT — does the tool fit at phone, tablet and desktop widths.
//
//   powershell -File scripts/browser-check.ps1 bonus-layout-check.js
//   powershell -File scripts/browser-check.ps1 bonus-layout-check.js -WindowSize 1440,900
//
// Loads the real styles.css (the runner links it) and MEASURES. Run twice: media
// queries read the WINDOW, not the stage, so each run only measures the stage
// widths on its own side of the breakpoints (640 / 860).
//
// "Broken" = something wider than the frame that is not inside a wrapper built
// to scroll, or a control rendered at zero size. The first would clip a number
// box on a phone with no scrollbar to say so; the second hides the control that
// IS the input once the sliders drop away.

_featureOv = { role: {}, user: {} };

function stage(width, html) {
    var host = document.getElementById('layout-host');
    if (!host) { host = document.createElement('div'); host.id = 'layout-host'; document.body.appendChild(host); }
    host.style.cssText = 'width:' + width + 'px;overflow:hidden;';
    host.innerHTML = '<div id="bonusModal"><div class="manage-content"><div id="bonus-body">' + html + '</div></div></div>';
    void host.offsetHeight;
    return host;
}
function overflowing(host) {
    var bad = [], limit = host.getBoundingClientRect().right;
    host.querySelectorAll('*').forEach(function (el) {
        var r = el.getBoundingClientRect();
        if (r.width === 0) return;
        if (r.right > limit + 1) {
            var p = el.parentElement, ok = false;
            while (p && p !== host) { var s = getComputedStyle(p); if (s.overflowX === 'auto' || s.overflowX === 'scroll') { ok = true; break; } p = p.parentElement; }
            if (!ok) bad.push((el.className || el.tagName) + ' right@' + Math.round(r.right) + ' > ' + Math.round(limit));
        }
    });
    return bad;
}

// A store with a long team list and long names — the realistic worst case.
var TEAM = [{ role: 'Manager', name: 'Bartholomew Longname-Hyphenated', ft: true }, { role: 'ASM', name: 'Alexandra Ng', ft: true }, { role: 'Buyer', name: 'Kim', ft: true }, { role: 'Buyer', name: 'Christopher', ft: false }, { role: 'Buyer', name: 'Dee', ft: true }];
function fixture(np, goal) {
    _bn = { success: true, stores: ['OVL', 'LEE', 'WSP', 'MPL', 'BAL'], canSettings: true, settings: JSON.parse(JSON.stringify(BONUS_DEFAULTS)), log: [{ summary: 'Manager rate 0.75 → 1, Unlisted ladder changed, NP % of sales gate 28 → 30', changed_by: 'Ethan', changed_at: '2026-12-05T20:00:00Z' }],
        byStore: { OVL: { goal: goal, np: np, sales: 181423, npThrough: '2026-12-04', reviews: 52, reviewsAsOf: '2026-12-04', recycled: 2708, recycledPending: 1200, recycledPendingLines: 6, inStockValue: 131984, saved: { rating: 4.8, aged: 65, unlisted: 45000 }, team: TEAM } } };
    _bnStore = 'OVL'; _bnLive = _bnLiveFor('OVL'); _bnCur = JSON.parse(JSON.stringify(_bnLive)); _bnDraft = JSON.parse(JSON.stringify(_bn.settings));
}
var WIDTHS = [390, 820, 1440];
var win = window.innerWidth;
// Media queries read the window: phone CSS applies when the window is under 640.
function phoneCss(w) { return win < 640; }

WIDTHS.forEach(function (w) {
    t('Bonus view fits at ' + w + 'px (window ' + win + ')', function () {
        fixture(63112, 55000);
        var host = stage(w, _bnBonusHTML());
        var bad = overflowing(host);
        return bad.length ? bad.slice(0, 4).join('; ') : true;
    });
    t('Bonus view, a failing store (gates missed, long note text) fits at ' + w + 'px', function () {
        fixture(30000, 55000);
        _bnCur.rat = 4.1; _bnCur.rev = 12;
        var host = stage(w, _bnBonusHTML());
        var bad = overflowing(host);
        return bad.length ? bad.slice(0, 4).join('; ') : true;
    });
    t('every number box is a real size at ' + w + 'px — the input must stay reachable', function () {
        fixture(63112, 55000);
        var host = stage(w, _bnBonusHTML());
        var boxes = host.querySelectorAll('input[type=number]');
        if (boxes.length !== 7) return boxes.length + ' number boxes, want 7';
        for (var i = 0; i < boxes.length; i++) { var r = boxes[i].getBoundingClientRect(); if (r.width < 60 || r.height < 28) return 'box ' + i + ' is ' + Math.round(r.width) + 'x' + Math.round(r.height); }
        return true;
    });
    t('sliders ' + (w <= 640 && phoneCss(w) ? 'drop away on a phone' : 'show') + ' at ' + w + 'px', function () {
        fixture(63112, 55000);
        var host = stage(w, _bnBonusHTML());
        var s = host.querySelector('.bn-sl'), shown = s && s.getBoundingClientRect().width > 0;
        if (win < 640) return shown ? 'sliders still showing under 640' : true;
        return shown ? true : 'sliders missing';
    });
    t('the headline cards wrap, not overflow, at ' + w + 'px', function () {
        fixture(63112, 55000);
        var host = stage(w, _bnBonusHTML());
        var hero = host.querySelector('.bn-hero');
        return hero.scrollWidth <= hero.clientWidth + 1 ? true : 'hero scrolls: ' + hero.scrollWidth + ' > ' + hero.clientWidth;
    });
    t('Settings view fits at ' + w + 'px (window ' + win + ')', function () {
        fixture(63112, 55000);
        var host = stage(w, _bnSettingsHTML());
        var bad = overflowing(host);
        return bad.length ? bad.slice(0, 4).join('; ') : true;
    });
    t('Settings number boxes are a real size at ' + w + 'px', function () {
        fixture(63112, 55000);
        var host = stage(w, _bnSettingsHTML());
        var boxes = host.querySelectorAll('input[data-sp]');
        if (boxes.length < 30) return boxes.length + ' settings boxes, want 30+';
        for (var i = 0; i < boxes.length; i++) { var r = boxes[i].getBoundingClientRect(); if (r.width < 50 || r.height < 28) return boxes[i].dataset.sp + ' is ' + Math.round(r.width) + 'x' + Math.round(r.height); }
        return true;
    });
});

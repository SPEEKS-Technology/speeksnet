// BONUS CALCULATOR — the real index.html markup.
//
//   powershell -File scripts/browser-check.ps1 bonus-page-check.js -Html index.html
//
// "No other role sees this" is enforced by attributes on real elements
// (applyRoleBasedUI writes display onto every .dynamic-module-flex), so this asks
// the real page: the Tools item carries ONLY manager, DM and CEO, the tool opens
// the modal that exists, and the modal has every id the module draws into.
// The same wiring is repeated on all six pages (each has its own Tools panel and
// modal markup); this checks the page the harness inlined, and the other five were
// confirmed by grep when the tool was added.

var item = document.querySelector('[data-feature="tool-bonus-calculator"]');

t('the Tools menu has a Bonus Calculator item that opens the tool', function () {
    if (!item) return 'no Tools item';
    return /toggleBonusCalculator\(\)/.test(item.getAttribute('onclick') || '') ? true : item.getAttribute('onclick');
});
t('only manager, district manager and CEO are on the item', function () {
    var roles = Array.prototype.filter.call(item.classList, function (c) { return c.indexOf('role-') === 0; }).sort();
    return roles.join(',') === 'role-ceo,role-district-manager,role-manager' ? true : roles.join(',');
});
t('its group is visible to the same three roles and no others', function () {
    var grp = item.closest('.tools-group');
    var roles = Array.prototype.filter.call(grp.classList, function (c) { return c.indexOf('role-') === 0; }).sort();
    return roles.join(',') === 'role-ceo,role-district-manager,role-manager' ? true : roles.join(',');
});
t('the modal and every id the module draws into exist', function () {
    var ids = ['bonusModal', 'bonus-body', 'bonus-tabs', 'bonus-store', 'bonus-reset', 'bonus-sub'];
    for (var i = 0; i < ids.length; i++) if (!document.getElementById(ids[i])) return 'missing #' + ids[i];
    return document.getElementById('bonusModal').classList.contains('modal-menu') ? true : 'not a modal-menu';
});
t('the tabs and dropdown start hidden (the module reveals them by role)', function () {
    return document.getElementById('bonus-tabs').style.display === 'none' && document.getElementById('bonus-store').style.display === 'none' ? true : 'visible at rest';
});
t('Feature Access can hide it, and its default is the same three roles', function () {
    var e = FEATURE_CATALOG.filter(function (f) { return f.key === 'tool-bonus-calculator'; })[0];
    if (!e) return 'no catalog entry';
    return e.def.slice().sort().join(',') === 'ceo,district-manager,manager' ? true : e.def.join(',');
});

t('the store dropdown is the site own kind (kpi-select, upgraded to the common face), not opted out', function () {
    var sel = document.getElementById('bonus-store');
    return sel.classList.contains('kpi-select') && sel.getAttribute('data-dd') !== 'off' ? true : sel.className;
});
t('the reset control is a red button that says Reset', function () {
    var b = document.getElementById('bonus-reset');
    return b.textContent.trim() === 'Reset' && b.classList.contains('bn-reset') ? true : b.textContent + ' / ' + b.className;
});

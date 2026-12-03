// Awards are paused (AWARDS_PAUSED, 2026-12-01): hidden, not deleted.
// Run: powershell -File scripts/browser-check.ps1 awards-paused-check.js -Html stats.html

t('AWARDS_PAUSED is on', function () {
    return AWARDS_PAUSED === true || 'AWARDS_PAUSED is ' + AWARDS_PAUSED;
});

t('Stats page has no Awards button', function () {
    return !document.getElementById('ssv-awards') || '#ssv-awards is still in the page';
});

t('Awards view stays in the page (hidden, not deleted)', function () {
    return !!document.getElementById('stats-view-awards') || '#stats-view-awards was removed';
});

t('Champions and Records buttons are still there', function () {
    return (!!document.getElementById('ssv-champions') && !!document.getElementById('ssv-records')) || 'a remaining tab is missing';
});

t('Asking for the Awards view opens Champions instead', function () {
    showStatsView('awards');
    const aw = document.getElementById('stats-view-awards');
    const ch = document.getElementById('stats-view-champions');
    const ok = !aw.classList.contains('active') && ch.classList.contains('active');
    showStatsView('records');
    const rec = document.getElementById('stats-view-records').classList.contains('active');
    showStatsView('champions');
    return (ok && rec) || 'awards=' + aw.classList.contains('active') + ' champions=' + ch.classList.contains('active') + ' records-still-works=' + rec;
});

t('Monthly Awards tool is not in the Feature Access catalog', function () {
    return !FEATURE_CATALOG.some(f => f.key === 'tool-monthly-awards') || 'tool-monthly-awards is still in FEATURE_CATALOG';
});

t('Monthly Awards tool resolves hidden for the DM', function () {
    return _featureEffectiveVisible('tool-monthly-awards', 'role-district-manager', 'x') === false || 'still visible to the DM';
});

t('Monthly Awards link is not in the Tools panel', function () {
    return !document.querySelector('[data-feature="tool-monthly-awards"]') || 'the link is still in the page';
});

t('Monthly Awards functions are kept', function () {
    return (typeof toggleManageAwards === 'function' && typeof renderAwards === 'function' && typeof saveAwards === 'function') || 'an awards function was removed';
});

t('QuickPortal Stats card: no Awards tab, Champions and Records kept', function () {
    const s = _QP_WSPEC.stats;
    return (s.has('awards') === false && s.has('champions') && s.has('records')) || 'has(): awards=' + s.has('awards');
});

t('QuickPortal Stats card: no Awards marker is laid down', function () {
    const html = _qpMakeWidget('stats').innerHTML;
    return (html.indexOf('stats/awards') === -1 && html.indexOf('stats/champions') !== -1) || 'markers: ' + html;
});

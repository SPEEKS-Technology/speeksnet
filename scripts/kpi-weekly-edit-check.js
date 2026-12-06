// Weekly KPI grid — missed weeks stay on screen, every week has its own Edit.
// Run: powershell -File scripts/browser-check.ps1 kpi-weekly-edit-check.js
(function () {
    var body = document.createElement('div'); body.id = 'kpiModalBody'; document.body.appendChild(body);
    var sub = document.createElement('div'); sub.id = 'kpiModalSubtitle'; document.body.appendChild(sub);
    var sel = document.createElement('select'); sel.id = 'kpiModalStoreSelect';
    sel.innerHTML = '<option value="BAL">BAL</option>'; document.body.appendChild(sel);

    function per(end, editable, saved) {
        return { period_end_date: end, is_editable: editable, note: '', saved_count: saved ? 1 : 0,
            entries: [ saved ? { id: 1, employee_name: 'Dajah Robson', buying_value: 4070, buying_cost: 3398 }
                             : { employee_name: 'Dajah Robson' } ] };
    }
    var periods = [ per('2026-11-29', true, true), per('2026-11-22', false, false),
                    per('2026-11-15', false, true), per('2026-11-08', false, false) ];

    function render(role) {
        sessionStorage.setItem('speeksUserRole', role);
        sessionStorage.setItem('speeksUserStore', role === 'manager' ? 'BAL' : 'ALL');
        _kpiCurrentTab = 'weekly';
        _kpiEditingPeriod = null;
        _kpiPeriodsData = periods;
        _kpiRenderWeekly(periods);
        return body;
    }

    t('all four weeks render, missed ones included', function () {
        var b = render('district manager');
        var n = b.querySelectorAll('.kpi-section-divider-row').length;
        return n === 4 || ('expected 4 week tables, got ' + n);
    });
    t('missed weeks carry a Not Entered tag (and only they do)', function () {
        var b = render('district manager');
        var n = b.querySelectorAll('.badge-missed').length;
        var html = b.innerHTML;
        return (n === 2 && html.indexOf('Week Nov 16 - Nov 22') >= 0) || ('expected 2 tags, got ' + n);
    });
    t('badges follow the real week, not the visible index', function () {
        var b = render('district manager');
        var rows = b.querySelectorAll('.kpi-section-divider-row');
        return rows[1].textContent.indexOf('Last Week') >= 0 || 'Nov 22 should be "Last Week": ' + rows[1].textContent;
    });
    t('DM gets an Edit button on every past week', function () {
        var b = render('district manager');
        var n = b.querySelectorAll('.kpi-section-divider-row .kpi-edit-section-btn').length;
        return n === 3 || ('expected 3 Edit buttons (current week uses the header one), got ' + n);
    });
    t('store manager gets Edit on every past week of their store', function () {
        var b = render('manager');
        var n = b.querySelectorAll('.kpi-section-divider-row .kpi-edit-section-btn').length;
        return n === 3 || ('expected 3 Edit buttons (current week uses the header one), got ' + n);
    });
    t('editing a missed week opens inputs in place, others lose Edit', function () {
        render('district manager');
        _kpiStartEdit('2026-11-22');
        var rows = body.querySelectorAll('.kpi-section-divider-row');
        if (rows[1].textContent.indexOf('Editing') < 0) return 'Nov 22 should be second and editing';
        if (!body.querySelector('#kpi-20261122-0-buying_value')) return 'no input for the missed week';
        var edits = body.querySelectorAll('.kpi-section-divider-row button[onclick^="_kpiStartEdit"]').length;
        if (edits) return 'other weeks still show Edit while one is open';
        var save = rows[1].querySelector('.kpi-save-section-btn');
        _kpiEditingPeriod = null;
        return !!save || 'no Save beside the open week';
    });
    sessionStorage.removeItem('speeksUserRole');
    sessionStorage.removeItem('speeksUserStore');
})();

// STAFF SCHEDULE — behaviour of the Operations → Schedule tab (0217).
//
//   powershell -File scripts/browser-check.ps1 schedule-check.js
//
// Asserts on the pure helpers (move/swap/copy, templates in and out, hours) and
// on the HTML schRender() draws from a fake week. No network: saves are stubbed
// ONCE here, at the top (CLAUDE.md, "Writing checks") — _schChanged queues a
// save on a timer that would otherwise outlive the test that caused it.

var _schSaved = 0;
_schSaveNow = function () { _schSaved++; return Promise.resolve(); };
_featureOv = { role: {}, user: {} };

function schFake(edit, status) {
    var host = document.getElementById('schBody');
    if (!host) {
        host = document.createElement('div'); host.id = 'schBody'; document.body.appendChild(host);
        var sub = document.createElement('span'); sub.id = 'schSubtitle'; document.body.appendChild(sub);
    }
    _schWeek = '2026-12-07';
    _schStore = 'OVL';
    _schExtra = [];
    _sch = {
        me: { id: 'u3', name: 'Casey' }, can: { editStore: edit, allStores: false }, stores: ['OVL'], store: 'OVL', week_start: '2026-12-07',
        week: status ? { status: status, published_at: '2026-12-03T15:00:00+00:00', published_by: 'Pat', changed_since_publish: false } : null,
        people: [
            { id: 'u1', name: 'Pat Manager', role: 'Manager', store: 'OVL' },
            { id: 'u2', name: 'Alex Asm', role: 'Assistant Manager', store: 'OVL' },
            { id: 'u3', name: 'Casey', role: 'Employee', store: 'OVL' },
        ],
        others: [{ id: 'u9', name: 'Floater Fran', role: 'Employee', store: 'LEE' }],
        templates: [], prev_week_shifts: 4,
    };
    _schCells = {};
    _schCells['u1|2026-12-07'] = { user_id: 'u1', day: '2026-12-07', kind: 'shift', start_min: 555, end_min: 1125, break_min: 30 };
    _schCells['u2|2026-12-07'] = { user_id: 'u2', day: '2026-12-07', kind: 'shift', start_min: 645, end_min: 1155, break_min: 30 };
    _schCells['u3|2026-12-08'] = { user_id: 'u3', day: '2026-12-08', kind: 'off', start_min: null, end_min: null, break_min: 0 };
    _schCells['u3|2026-12-12'] = { user_id: 'u3', day: '2026-12-12', kind: 'pto', start_min: null, end_min: null, break_min: 0 };
    return host;
}

t('week is Mon–Sat (closed Sunday)', function () {
    schFake(true);
    var d = _schDates();
    if (d.length !== 6) return 'expected 6 days, got ' + d.length;
    if (d[0] !== '2026-12-07' || d[5] !== '2026-12-12') return 'days: ' + d.join(',');
    return true;
});

t('_schMonday finds the Monday, including from a Sunday', function () {
    if (_schMonday('2026-12-09') !== '2026-12-07') return 'Wed → ' + _schMonday('2026-12-09');
    if (_schMonday('2026-12-13') !== '2026-12-07') return 'Sun → ' + _schMonday('2026-12-13');
    if (_schMonday('2026-12-07') !== '2026-12-07') return 'Mon → ' + _schMonday('2026-12-07');
    return true;
});

t('paid hours take the unpaid break out', function () {
    var c = { kind: 'shift', start_min: 570, end_min: 1080, break_min: 30 };   // 9:30–6:00
    if (_schPaid(c) !== 480) return 'paid = ' + _schPaid(c);
    if (_schPaid({ kind: 'off' }) !== 0) return 'off counted';
    if (_schH(480) !== '8h') return _schH(480);
    if (_schH(495) !== '8.25h') return _schH(495);
    return true;
});

t('times read like a wall schedule', function () {
    if (_schT(555) !== '9:15') return _schT(555);
    if (_schT(1155) !== '7:15') return _schT(1155);
    if (_schTAmPm(1155) !== '7:15 pm') return _schTAmPm(1155);
    if (_schFromInput('09:30') !== 570) return 'input parse';
    if (_schToInput(975) !== '16:15') return _schToInput(975);
    return true;
});

t('drag onto an empty cell MOVES the shift', function () {
    schFake(true);
    var ok = _schMoveShift({ uid: 'u1', day: '2026-12-07' }, { uid: 'u1', day: '2026-12-09' }, false);
    if (!ok) return 'reported no change';
    if (_schCells['u1|2026-12-07']) return 'source still there';
    var c = _schCells['u1|2026-12-09'];
    if (!c || c.start_min !== 555 || c.day !== '2026-12-09' || c.user_id !== 'u1') return 'target wrong: ' + JSON.stringify(c);
    return true;
});

t('drag onto someone else\'s shift SWAPS the two', function () {
    schFake(true);
    _schMoveShift({ uid: 'u1', day: '2026-12-07' }, { uid: 'u2', day: '2026-12-07' }, false);
    var a = _schCells['u1|2026-12-07'], b = _schCells['u2|2026-12-07'];
    if (!a || a.start_min !== 645 || a.user_id !== 'u1') return 'u1 should have u2\'s close: ' + JSON.stringify(a);
    if (!b || b.start_min !== 555 || b.user_id !== 'u2') return 'u2 should have u1\'s open: ' + JSON.stringify(b);
    return true;
});

t('Ctrl-drag COPIES and leaves the original', function () {
    schFake(true);
    _schMoveShift({ uid: 'u1', day: '2026-12-07' }, { uid: 'u3', day: '2026-12-09' }, true);
    if (!_schCells['u1|2026-12-07']) return 'original gone';
    var c = _schCells['u3|2026-12-09'];
    if (!c || c.user_id !== 'u3' || c.start_min !== 555) return 'copy wrong';
    return true;
});

t('dropping a shift on itself changes nothing', function () {
    schFake(true);
    if (_schMoveShift({ uid: 'u1', day: '2026-12-07' }, { uid: 'u1', day: '2026-12-07' }, false)) return 'said it changed';
    return true;
});

t('template round-trip: a week → slots → a week, for new people', function () {
    schFake(true);
    var rows = _schTemplateFromCells(_schCells, _schPeople(), _schWeek);
    var slots = new Set(rows.map(function (r) { return r.slot; }));
    if (slots.size !== 3) return 'expected 3 slots, got ' + slots.size;
    var mgr = rows.find(function (r) { return r.user_id === 'u1'; });
    if (!mgr || mgr.weekday !== 1 || mgr.label !== 'Manager') return 'manager row: ' + JSON.stringify(mgr);
    var sat = rows.find(function (r) { return r.kind === 'pto'; });
    if (!sat || sat.weekday !== 6) return 'Saturday PTO should be weekday 6';
    // Apply to the NEXT week with different people in the slots.
    var t2 = { shifts: rows };
    var cells = _schCellsFromTemplate(t2, { 0: 'x1', 1: 'x2', 2: 'x3' }, '2026-12-14');
    var c = cells['x1|2026-12-14'];
    if (!c || c.start_min !== 555 || c.end_min !== 1125) return 'mapped manager shift: ' + JSON.stringify(c);
    if (!cells['x3|2026-12-15'] || cells['x3|2026-12-15'].kind !== 'off') return 'day off not carried';
    if (Object.keys(cells).some(function (k) { return k.indexOf('u') === 0; })) return 'old people leaked in';
    return true;
});

t('template slots map to the saved person, then by role, then in order', function () {
    schFake(true);
    var tpl = { shifts: [
        { slot: 0, weekday: 1, kind: 'shift', start_min: 555, end_min: 1125, label: 'Manager', user_id: 'gone1' },
        { slot: 1, weekday: 1, kind: 'shift', start_min: 645, end_min: 1155, label: 'ASM' },
        { slot: 2, weekday: 2, kind: 'shift', start_min: 570, end_min: 1080, label: 'Team Member 3', user_id: 'u3' },
    ] };
    var map = _schTemplateDefaultMap(_schTemplateSlots(tpl));
    if (map[0] !== 'u1') return 'Manager slot → ' + map[0];
    if (map[1] !== 'u2') return 'ASM slot → ' + map[1];
    if (map[2] !== 'u3') return 'saved person slot → ' + map[2];
    return true;
});

t('editor grid: chips, hours, day totals, + cells, draggable', function () {
    var host = schFake(true, 'draft');
    schRender();
    var h = host.innerHTML;
    if (!/9:15–6:45/.test(h)) return 'manager shift chip missing';
    if (!/<b>Off<\/b>/.test(h) || !/<b>PTO<\/b>/.test(h)) return 'Off / PTO chips missing';
    if (!/Draft — Not Posted/.test(h)) return 'draft pill missing';
    if (host.querySelectorAll('.sch-chip[draggable="true"]').length !== 4) return 'every chip should be draggable';
    if (host.querySelectorAll('td.sch-cell[onclick]').length !== 18) return 'expected 18 clickable cells (3 people × 6 days)';
    var tot = host.querySelector('tfoot .sch-daytot');
    if (!tot || !/2<\/b>/.test(tot.innerHTML)) return 'Monday should show 2 on shift: ' + (tot && tot.innerHTML);
    if (!/Publish/.test(h) || !/Copy Last Week/.test(h) || !/Templates/.test(h)) return 'editor actions missing';
    if (!host.querySelector('#schAddOther')) return 'the cover-from-another-store picker is missing';
    return true;
});

t('staff on a draft week see "not posted", never the shifts', function () {
    var host = schFake(false, 'draft');
    schRender();
    if (host.querySelector('.sch-grid')) return 'grid drawn for a draft';
    if (!/hasn.t been posted yet/.test(host.textContent)) return 'no not-posted message: ' + host.textContent.slice(0, 120);
    return true;
});

t('staff on a posted week: read-only, own row highlighted, Print only', function () {
    var host = schFake(false, 'published');
    schRender();
    if (!host.querySelector('.sch-grid')) return 'no grid';
    if (host.querySelector('[draggable="true"]') || host.querySelector('td[onclick]')) return 'staff view is editable';
    var me = host.querySelector('tr.sch-me .sch-name');
    if (!me || me.textContent !== 'Casey') return 'own row not highlighted';
    if (/Publish|Copy Last Week|Templates/.test(host.querySelector('.sch-toolbar').textContent)) return 'editor buttons shown to staff';
    if (!/Print/.test(host.textContent)) return 'Print missing';
    return true;
});

t('a change re-renders as Saving… and queues one save', function () {
    schFake(true, 'draft');
    _schSaved = 0;
    _schCells['u3|2026-12-09'] = { user_id: 'u3', day: '2026-12-09', kind: 'shift', start_min: 570, end_min: 1080, break_min: 30 };
    _schChanged();
    if (!/Saving/.test(document.getElementById('schBody').textContent)) return 'no Saving… state';
    if (!_schSaveTimer) return 'no save queued';
    clearTimeout(_schSaveTimer); _schSaveTimer = null;
    _schSaveState = '';
    return true;
});

t('save payload: shift rows carry times, off/PTO rows carry none', function () {
    schFake(true);
    var list = _schShiftList();
    var off = list.find(function (r) { return r.kind === 'off'; });
    var sh = list.find(function (r) { return r.kind === 'shift'; });
    if (off.start_min !== null || off.break_min !== 0) return 'off row has times';
    if (sh.start_min == null || sh.end_min == null) return 'shift row lost its times';
    return true;
});

t('Schedule is in Feature Access and the feed', function () {
    var keys = FEATURE_CATALOG.map(function (f) { return f.key; });
    if (keys.indexOf('nav-schedule') < 0 || keys.indexOf('schedule-edit') < 0) return 'catalog keys missing';
    var ed = FEATURE_CATALOG.find(function (f) { return f.key === 'schedule-edit'; });
    if (ed.def.indexOf('employee') >= 0) return 'employees should not build schedules by default';
    var cfg = _samReminderCfg().find(function (c) { return c.key === 'schedulePosted'; });
    if (!cfg || !cfg.noDue || !cfg.readAction) return 'feed card should be news with Mark Read';
    if (!_RT_TOOL_CHECKS.schedule) return 'realtime hook missing';
    return true;
});

t('the posted-schedule bubble is invisible while live (retired-toast rule)', function () {
    var el = document.createElement('div'); el.id = 'schedulePostedAlertBubble'; el.style.display = 'flex';
    document.body.appendChild(el);
    var cs = getComputedStyle(el);
    var ok = cs.visibility === 'hidden';
    el.remove();
    return ok || 'visible — add the id to the RETIRED FLOATING ALERT TOASTS rule';
});

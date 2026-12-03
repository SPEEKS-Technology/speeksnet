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

t('standard 4- and 3-person templates match the workbook (hours per person)', function () {
    schFake(true);
    function hours(tpl) {
        return _schTemplateSlots(tpl).map(function (sl) {
            return sl.rows.reduce(function (a, r) { return a + (r.kind === 'shift' ? (r.end_min - r.start_min - r.break_min) / 60 : 0); }, 0);
        });
    }
    var four = _schFindTemplate('std4'), three = _schFindTemplate('std3');
    if (!four || !three) return 'built-ins missing from the list';
    if (JSON.stringify(hours(four)) !== JSON.stringify([45.25, 40, 40, 40])) return '4-person hours ' + JSON.stringify(hours(four));
    if (JSON.stringify(hours(three)) !== JSON.stringify([45, 41, 40])) return '3-person hours ' + JSON.stringify(hours(three));
    var m = _schCellsFromTemplate(four, { 0: 'a', 1: 'b', 2: 'c', 3: 'd' }, '2026-12-14');
    var mon = m['a|2026-12-14'];
    if (mon.start_min !== 510 || mon.end_min !== 1155) return 'Monday manager 8:30-7:15: ' + JSON.stringify(mon);
    if (m['a|2026-12-19'].kind !== 'off' || m['b|2026-12-15'].kind !== 'off') return 'days off not carried';
    if (Object.keys(m).some(function (k) { return k.indexOf('2026-12-20') > -1; })) return 'Sunday leaked in';
    return true;
});

t('Templates dialog lists the standard weeks, undeletable, and they apply by role', function () {
    schFake(true);
    _sch.templates = [];
    // The harness has no page markup: give the dialog its elements, and keep
    // toggleModal from reaching for a modal that isn't there.
    ['schDialogTitle', 'schDialogSub', 'schDialogBody', 'schDialogMsg', 'schDialogGo'].forEach(function (id) {
        if (!document.getElementById(id)) { var e = document.createElement('div'); e.id = id; document.body.appendChild(e); }
    });
    var _tm = window.toggleModal; window.toggleModal = function () {};
    try { schTemplates(); } finally { window.toggleModal = _tm; }
    var html = document.getElementById('schDialogBody').innerHTML;
    if (html.indexOf('4-Person Week') < 0 || html.indexOf('3-Person Week') < 0) return 'standard templates not listed';
    if (html.indexOf('sch-tpl-del') > -1) return 'a standard template offers Delete';
    schTemplatePick('std3');
    var sel = document.querySelectorAll('#schDialogBody .sch-map select');
    if (sel.length !== 3) return 'expected 3 rows to fill, got ' + sel.length;
    return true;
});

t('"Covering from another store" lists only the same district, and sits above the grid', function () {
    schFake(true);
    _schStore = 'MPL';
    _sch.others = [{ id: 'o1', name: 'Bal Person', store: 'BAL', role: 'Employee' }, { id: 'o2', name: 'Ovl Person', store: 'OVL', role: 'Employee' },
                   { id: 'o3', name: 'Lee Person', store: 'LEE', role: 'Employee' }];
    var h = _schCoverHtml();
    if (h.indexOf('Bal Person') < 0) return 'St. Louis store should offer BAL';
    if (h.indexOf('Ovl Person') > -1 || h.indexOf('Lee Person') > -1) return 'Kansas City people offered to St. Louis';
    _schStore = 'OVL';
    h = _schCoverHtml();
    if (h.indexOf('Lee Person') < 0 || h.indexOf('Bal Person') > -1) return 'Kansas City store: ' + h;
    if (typeof schPreset !== 'undefined') return 'quick preset buttons should be gone';
    return true;
});

t('Templates: standard ones locked, own store templates can be removed, standard names are taken', function () {
    schFake(true);
    ['schDialogTitle', 'schDialogSub', 'schDialogBody', 'schDialogMsg', 'schDialogGo'].forEach(function (id) {
        if (!document.getElementById(id)) { var e = document.createElement('div'); e.id = id; document.body.appendChild(e); }
    });
    _sch.templates = [{ id: 77, name: 'Holiday Week', store: _sch.store, shifts: [{ slot: 0, weekday: 1, kind: 'off' }] }];
    var _tm = window.toggleModal; window.toggleModal = function () {};
    try { schTemplates(); } finally { window.toggleModal = _tm; }
    var html = document.getElementById('schDialogBody').innerHTML;
    if ((html.match(/sch-tpl-lock/g) || []).length !== 2) return 'both standard weeks should show a lock';
    if ((html.match(/class="sch-tpl-del"/g) || []).length !== 1) return 'only the store own template should be deletable';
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

t('picking a standard template keeps the dialog open (the pick used to toggle it shut)', function () {
    schFake(true);
    ['schDialogTitle', 'schDialogSub', 'schDialogBody', 'schDialogMsg', 'schDialogGo'].forEach(function (id) {
        if (!document.getElementById(id)) { var e = document.createElement('div'); e.id = id; document.body.appendChild(e); }
    });
    var dlg = document.getElementById('schDialog');
    if (!dlg) { dlg = document.createElement('div'); dlg.id = 'schDialog'; document.body.appendChild(dlg); }
    var calls = 0, _tm = window.toggleModal;
    window.toggleModal = function () { calls++; };
    try {
        dlg.classList.add('show');            // the Templates list is open
        schTemplatePick('std4');
        if (calls !== 0) return 'toggleModal was called while the dialog was already open';
        if (document.querySelectorAll('#schDialogBody .sch-map select').length !== 4) return 'who-goes-where rows missing';
        dlg.classList.remove('show');
    } finally { window.toggleModal = _tm; }
    return true;
});

t('no notes anywhere: chips and editor carry none', function () {
    schFake(true);
    var h = _schChip({ kind: 'shift', start_min: 570, end_min: 1080, break_min: 30, note: 'old note' }, true, 'u1', '2026-12-01');
    if (h.indexOf('old note') > -1 || h.indexOf('sch-note') > -1) return 'chip still shows a note';
    return true;
});

t('extra full-timers copy a team-member line; part-timers are left blank', function () {
    schFake(true);
    function tm(id, pt) { return { id: id, name: id, role: 'Employee', store: _sch.store, part_time: !!pt }; }
    _sch.people = [{ id: 'm', name: 'M', role: 'Manager', store: _sch.store }, { id: 'a', name: 'A', role: 'Assistant Manager', store: _sch.store },
                   tm('t1'), tm('t2'), tm('t3'), tm('t4'), tm('pt', true)];
    _schExtra = [];
    var four = _schExpandTemplate(_schFindTemplate('std4'));
    var slots = _schTemplateSlots(four);
    if (slots.length !== 6) return 'expected 4 + 2 extra rows, got ' + slots.length;
    var map = _schTemplateDefaultMap(slots);
    var placed = Object.keys(map).map(function (k) { return map[k]; });
    if (placed.indexOf('pt') > -1) return 'a part-timer was placed by the template';
    if (placed.length !== 6) return 'six full-timers should fill six rows, got ' + placed.length;
    var cells = _schCellsFromTemplate(four, map, '2026-12-14');
    var a = cells['t3|2026-12-14'], b = cells['t1|2026-12-14'];   // t3 = first extra, copies Team Member 1
    if (!a || !b || a.start_min !== b.start_min || a.end_min !== b.end_min) return 'first extra should copy Team Member 1: ' + JSON.stringify(a);
    if (Object.keys(cells).some(function (k) { return k.indexOf('pt|') === 0; })) return 'part-timer row should be blank';
    // a store with 3 full-timers on the 3-person template needs no extras
    _sch.people = [{ id: 'm', name: 'M', role: 'Manager', store: _sch.store }, { id: 'a', name: 'A', role: 'Assistant Manager', store: _sch.store }, tm('t1')];
    if (_schTemplateSlots(_schExpandTemplate(_schFindTemplate('std3'))).length !== 3) return 'extras added to a full-sized store';
    return true;
});

t('a corporate login with no store of its own gets a store opened for it', function () {
    var calls = [], realFetch = window.fetch;
    var payloads = [
        { success: true, store: null, stores: ['OVL', 'LEE', 'WSP', 'MPL', 'BAL'], week_start: '2026-11-30', week: null, shifts: [], people: [], others: [], templates: [], can: { allStores: true }, me: {} },
        { success: true, store: 'OVL', stores: ['OVL', 'LEE', 'WSP', 'MPL', 'BAL'], week_start: '2026-11-30', week: null, shifts: [], people: [], others: [], templates: [], can: { allStores: true, edit: true }, me: {} },
    ];
    window.fetch = function (u) { calls.push(u); var j = payloads[Math.min(calls.length - 1, 1)]; return Promise.resolve({ ok: true, json: function () { return Promise.resolve(j); } }); };
    try { sessionStorage.setItem('speeksUserPin', '1234'); } catch (e) {}
    _schStore = null; _schLoading = false; _schSaveTimer = null;
    var host = document.getElementById('schBody') || (function () { var d = document.createElement('div'); d.id = 'schBody'; document.body.appendChild(d); return d; })();
    return schLoad(true).then(function () {
        window.fetch = realFetch;
        if (calls.length !== 2) return 'expected a second request for a store, got ' + calls.length;
        if (calls[1].indexOf('store=OVL') < 0) return 'second request should ask for OVL: ' + calls[1];
        if (_schStore !== 'OVL') return 'store not opened: ' + _schStore;
        return true;
    });
});

t('Copy Last Week posts straight away, with no dialog first', function () {
    // Static on purpose: stubbing _schPost / schLoad globally would race the async test above.
    var src = String(schCopyLastWeek);
    if (src.indexOf('_schOpenDialog') > -1) return 'it still opens a dialog';
    if (src.indexOf("action: 'copy_week'") < 0) return 'it no longer posts copy_week';
    return true;
});

t('toolbar is three controls: Start From, More, and Publish', function () {
    var host = schFake(true, 'draft');
    schRender();
    var bar = host.querySelector('.sch-actions');
    if (!bar) return 'no action bar';
    var top = Array.from(bar.children).map(function (el) { return el.className.indexOf('sch-menu') > -1 ? 'menu:' + el.id : el.textContent.trim(); });
    if (top.join('|') !== 'menu:schMenuStart|menu:schMenuMore|Publish') return 'toolbar is ' + top.join('|');
    var more = Array.from(bar.querySelectorAll('#schMenuMore .sch-menu-item')).map(function (b) { return b.textContent; });
    if (more.indexOf('Print') < 0 || more.indexOf('Clear Week') < 0) return 'More menu: ' + more.join(',');
    if (!bar.querySelector('#schMenuMore .is-danger')) return 'Clear Week should be styled as danger';
    schMenuToggle('schMenuStart');
    if (!bar.querySelector('#schMenuStart.open')) return 'menu did not open';
    schMenuToggle('schMenuMore');
    if (bar.querySelector('#schMenuStart.open') || !bar.querySelector('#schMenuMore.open')) return 'opening one should close the other';
    schMenuClose();
    return true;
});

t('shift editor: break is fixed at 30 and greyed out, and there is no PTO choice', function () {
    schFake(true, 'draft');
    ['schShiftTitle', 'schShiftSub', 'schShiftMsg', 'schShiftBody'].forEach(function (id) {
        if (!document.getElementById(id)) { var e = document.createElement('div'); e.id = id; document.body.appendChild(e); }
    });
    var _tm = window.toggleModal; window.toggleModal = function () {};
    try {
        var td = document.createElement('td'); td.setAttribute('data-uid', _schPeople()[0].id); td.setAttribute('data-day', _schDates()[0]);
        schOpenCell(td);
    } finally { window.toggleModal = _tm; }
    var body = document.getElementById('schShiftBody');
    var br = body.querySelector('#schBreak');
    if (!br || !br.disabled || br.value !== '30' || br.options.length !== 1) return 'break should be one greyed-out 30 min option';
    if (body.querySelector('[data-kind="pto"]')) return 'PTO is still offered';
    if (!body.querySelector('[data-kind="off"]')) return 'Day Off went missing';
    return true;
});

t('coverage rule: two in by 9:30, two there until 7:15 (4:15 on Saturday)', function () {
    schFake(true, 'draft');
    var mon = _schDates()[0], sat = _schDates()[5];
    function cell(uid, day, s, e) { _schCells[_schKey(uid, day)] = { user_id: uid, day: day, kind: 'shift', start_min: s, end_min: e, break_min: 30 }; }
    _schCells = {};
    cell('a', mon, 555, 1125); cell('b', mon, 570, 1080); cell('c', mon, 600, 1155);   // 9:15, 9:30, 10:00–7:15
    var m = _schCoverage(mon);
    if (m.open !== 2) return 'Monday openers: ' + m.open;
    if (m.close !== 1) return 'Monday closers: ' + m.close;
    cell('d', sat, 570, 975); cell('e', sat, 570, 975);
    var s = _schCoverage(sat);
    if (s.open !== 2 || s.close !== 2) return 'Saturday 9:30–4:15 pair: ' + JSON.stringify(s);
    cell('f', mon, 570, 1155);
    if (_schCoverage(mon).close !== 2) return 'a second 7:15 closer should satisfy Monday';
    // a thin day shows in the grid; an empty week stays quiet
    var host = schFake(true, 'draft'); _schCells = {}; cell('a', mon, 555, 1125); schRender();
    if (!host.querySelector('.sch-cv-bad')) return 'a short day should be flagged';
    _schCells = {}; schRender();
    if (host.querySelector('.sch-cv-bad')) return 'an empty week should not be red';
    return true;
});

t('Publish is blocked until two open and two close every day; a full week unlocks it', function () {
    var host = schFake(true, 'draft');
    var dates = _schDates();
    function cell(uid, day, s, e) { _schCells[_schKey(uid, day)] = { user_id: uid, day: day, kind: 'shift', start_min: s, end_min: e, break_min: 30 }; }
    _schCells = {}; cell('a', dates[0], 555, 1125);
    schRender();
    var btn = Array.from(host.querySelectorAll('.sch-actions .sch-btn-go')).find(function (b) { return /Publish/.test(b.textContent); });
    if (!btn || !btn.disabled) return 'Publish should be disabled on a thin week';
    if (!/in by 9:30|until/.test(btn.title || '') && _schCoverageGaps().length === 0) return 'no gap reasons';
    // everyone covered: two people 9:15–7:15 every day, Saturday 9:30–4:15
    _schCells = {};
    dates.forEach(function (d, i) {
        var sat = i === 5;
        cell('a', d, sat ? 570 : 555, sat ? 975 : 1155); cell('b', d, 570, sat ? 975 : 1155);
    });
    if (_schCoverageGaps().length) return 'a covered week still has gaps: ' + _schCoverageGaps().join(', ');
    schRender();
    btn = Array.from(host.querySelectorAll('.sch-actions .sch-btn-go')).find(function (b) { return /Publish/.test(b.textContent); });
    if (!btn || btn.disabled) return 'Publish should unlock on a covered week';
    return true;
});

t('hours check: Manager 45, ASM/full-time 40; short or well over is flagged, part-timers are not', function () {
    var mgr = { role: 'Manager' }, asm = { role: 'Assistant Manager' }, tm = { role: 'Employee' }, pt = { role: 'Employee', part_time: true };
    function f(p, h) { return _schHoursFlag(p, h * 60); }
    if (f(mgr, 45) || f(mgr, 45.25)) return 'a manager at 45 / 45.25 should pass';
    if (!f(mgr, 40)) return 'a manager at 40 is short';
    if (f(asm, 41)) return 'the 3-person ASM at 41 should pass';
    if (!f(asm, 38.5)) return 'an ASM at 38.5 is short';
    if (!f(tm, 43)) return 'a team member at 43 is well over';
    if (f(tm, 40)) return '40 should pass';
    if (f(pt, 12) || f(pt, 0)) return 'part-timers have no target';
    if (f(tm, 0)) return 'a blank row should not be flagged';
    return true;
});

t('a borrowed person added by mistake can be removed until they have a shift', function () {
    var host = schFake(true, 'draft');
    _schExtra = [Object.assign({}, _sch.others[0], { _store: 'OVL', _week: '2026-12-07' })];
    schRender();
    if (!host.querySelector('.sch-rm')) return 'no remove button on a borrowed person with no shifts';
    schRemoveOther('u9');
    if (_schExtra.length || host.querySelector('.sch-grid').textContent.indexOf('Floater Fran') !== -1) return 'still on the grid after remove';
    _schExtra = [Object.assign({}, _sch.others[0], { _store: 'OVL', _week: '2026-12-07' })];
    _schCells['u9|2026-12-07'] = { user_id: 'u9', day: '2026-12-07', kind: 'shift', start_min: 570, end_min: 1155, break_min: 30 };
    schRender();
    var had = !!host.querySelector('.sch-rm');
    _schExtra = [];
    return had ? 'remove offered after they have a shift' : true;
});

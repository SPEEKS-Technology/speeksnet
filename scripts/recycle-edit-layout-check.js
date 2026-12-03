// RECYCLE — editing a line (0225), layout checks. Measures the real styles.css.
//
//   powershell -File scripts/browser-check.ps1 recycle-edit-layout-check.js -Html index.html -WindowSize 1440,900
//   powershell -File scripts/browser-check.ps1 recycle-edit-layout-check.js -Html index.html
//
// Run it at both: the phone width stacks the table into cards (.tbl-stack), and
// the "✏️ Requested — Cancel?" button sits in a cell that forces its buttons to
// a 38px square there.

window.fetch = function () { return Promise.resolve({ ok: true, json: function () { return Promise.resolve({ success: true, data: [] }); } }); };

var SAVED = {};
['speeksUserRole', 'speeksUserName', 'speeksUserStore', 'speeksUserPin'].forEach(function (k) { SAVED[k] = sessionStorage.getItem(k); });

var NOW = new Date();
var LAST = new Date(NOW.getFullYear(), NOW.getMonth() - 1, 15, 12).toISOString();

function mount(width, rows, role, name) {
    sessionStorage.setItem('speeksUserRole', role);
    sessionStorage.setItem('speeksUserName', name);
    sessionStorage.setItem('speeksUserStore', role === 'manager' ? 'OVL' : 'CORP');
    var wrap = document.getElementById('recycle-table-wrap');
    if (!wrap) return null;
    // Measure inside a stage the width of the modal body at this size.
    var stage = document.getElementById('rc-stage');
    if (!stage) { stage = document.createElement('div'); stage.id = 'rc-stage'; document.body.appendChild(stage); }
    stage.style.cssText = 'width:' + width + 'px; position:relative;';
    stage.appendChild(wrap);
    _recycleMine = rows; _recycleEditOpen = new Set(); _recycleSeenBefore = {}; _recycleQuery = ''; _recycleReportPreviewing = false;
    var m = document.getElementById('recycle-month-filter');
    var key = _recycleMonthKey(rows[0].created_at);
    if (m) { m.innerHTML = _recycleMonthOptions(rows, key); m.value = key; }
    renderMyRecycleTable();
    return wrap;
}

function row(over) {
    return Object.assign({ id: 'r1', store: 'OVL', sku: 'SKU-1', reason: 'damaged', description: 'Cracked screen and a long description that wraps',
        quantity: 1, cost: 5, value: null, created_by: 'Alex', created_at: LAST, edit_history: [], edit_request: null }, over || {});
}

[860, 360].forEach(function (W) {
    t('edit form fits the table at ' + W + 'px, every field usable', function () {
        // A 360px stage under DESKTOP css is no real screen: the ten-column table
        // scrolls sideways by design there. Only the phone run measures it.
        if (W < 700 && !matchMedia('(max-width: 900px)').matches) return true;
        var wrap = mount(W, [row()], 'manager', 'Alex');
        if (!wrap) return 'no #recycle-table-wrap in index.html';
        toggleRecycleEdit('r1');
        var form = wrap.querySelector('.recycle-edit-row td');
        if (!form) return 'form row missing';
        var bad = [];
        ['sku', 'reason', 'quantity', 'cost', 'value', 'description'].forEach(function (k) {
            var el = document.getElementById('recycle-edit-' + k + '-r1');
            var r = el && el.getBoundingClientRect();
            if (!r || r.width < 60 || r.height < 20) bad.push(k + '=' + (r ? Math.round(r.width) + 'x' + Math.round(r.height) : 'missing'));
        });
        if (bad.length) return 'fields too small: ' + bad.join(', ');
        var fr = form.getBoundingClientRect(), sr = document.getElementById('rc-stage').getBoundingClientRect();
        var btn = form.querySelector('.recycle-edit-actions .btn-primary').getBoundingClientRect();
        if (btn.right > sr.right + 1) return 'Send button off the right edge: ' + Math.round(btn.right) + ' > ' + Math.round(sr.right);
        if (!form.querySelector('.recycle-edit-banner')) return 'closed-month banner missing';
        return true;
    });

    t('"Requested — Cancel?" is readable at ' + W + 'px', function () {
        var wrap = mount(W, [row({ edit_request: { quantity: 2 }, edit_requested_by: 'Alex', edit_requested_at: NOW.toISOString() })], 'manager', 'Alex');
        var b = wrap.querySelector('.recycle-edit-pending.is-btn');
        if (!b) return 'no cancel button';
        var r = b.getBoundingClientRect();
        if (r.width < 90) return 'button crushed to ' + Math.round(r.width) + 'px';
        if (r.height > 60) return 'button text wraps into a column (' + Math.round(r.height) + 'px tall)';
        return true;
    });

    t('DM approval panel fits at ' + W + 'px', function () {
        var wrap = mount(W, [row({ edit_request: { quantity: 2, cost: 7 }, edit_requested_by: 'Alex', edit_requested_at: NOW.toISOString() })], 'district manager', 'Ethan');
        var p = wrap.querySelector('.recycle-editreq-panel');
        if (!p) return 'no panel';
        var a = p.querySelector('.recycle-editreq-approve').getBoundingClientRect();
        var sr = document.getElementById('rc-stage').getBoundingClientRect();
        if (a.width < 40 || a.right > sr.right + 1) return 'Approve button off-stage or zero: ' + JSON.stringify({ w: a.width, right: a.right, stage: sr.right });
        return true;
    });
});

// IN THE REAL MODAL, with the site dropdown drawn over Reason. The tests above
// lift the table onto a bare stage, which is how two bugs got past them: the
// modal's .manage-menu .btn-primary rule blew Save up beside Cancel, and the
// dropdown face (sized by _ddFit to its longest option) spilled over Qty.
t('in the modal: Save and Cancel are a matched pair, Reason stays in its column', function () {
    if (!matchMedia('(min-width: 901px)').matches) return true; // desktop run only
    var modal = document.getElementById('recycleInvModal');
    var wrap = document.getElementById('recycle-table-wrap');
    if (!modal || !wrap) return 'needs -Html index.html';
    sessionStorage.setItem('speeksUserRole', 'manager'); sessionStorage.setItem('speeksUserName', 'Alex'); sessionStorage.setItem('speeksUserStore', 'OVL');
    var panel = document.getElementById('recycle-panel-view');
    if (panel && !panel.contains(wrap)) panel.appendChild(wrap);
    modal.style.display = 'flex'; if (panel) panel.style.display = 'block';
    _recycleMine = [row({ sku: 'MO04-2262F-E10', cost: 30, value: 12 })];
    var m = document.getElementById('recycle-month-filter'); var key = _recycleMonthKey(LAST);
    m.innerHTML = _recycleMonthOptions(_recycleMine, key); m.value = key;
    _recycleEditOpen = new Set(['r1']); _recycleSeenBefore = {}; _recycleQuery = ''; _recycleReportPreviewing = false;
    renderMyRecycleTable();
    var sel = document.getElementById('recycle-edit-reason-r1');
    if (typeof _ddEnhance === 'function') { _ddEnhance(sel); var h0 = sel.closest('.dd-host'); if (h0 && typeof _ddFit === 'function') _ddFit(h0); }
    var host = sel.closest('.dd-host');
    var out = [];
    var save = wrap.querySelector('.recycle-edit-actions .btn-primary').getBoundingClientRect();
    var can = wrap.querySelector('.recycle-edit-actions .kpi-cancel-btn').getBoundingClientRect();
    if (Math.abs(save.height - can.height) > 1) out.push('Save ' + Math.round(save.height) + 'px tall vs Cancel ' + Math.round(can.height) + 'px');
    if (getComputedStyle(wrap.querySelector('.recycle-edit-actions .btn-primary')).fontSize !== getComputedStyle(wrap.querySelector('.recycle-edit-actions .kpi-cancel-btn')).fontSize) out.push('Save and Cancel in different sizes of type');
    if (host) {
        var face = host.querySelector('.dd-btn').getBoundingClientRect();
        var qty = document.getElementById('recycle-edit-quantity-r1').getBoundingClientRect();
        var col = sel.closest('label').getBoundingClientRect();
        if (face.right > col.right + 1) out.push('Reason face ends at ' + Math.round(face.right) + ', its column at ' + Math.round(col.right));
        if (face.right > qty.left) out.push('Reason overlaps Qty by ' + Math.round(face.right - qty.left) + 'px');
        if (Math.abs(face.height - qty.height) > 1) out.push('Reason ' + Math.round(face.height) + 'px tall vs inputs ' + Math.round(qty.height) + 'px');
    } else out.push('Reason was not drawn as a site dropdown');
    modal.style.display = '';
    return out.length ? out.join('; ') : true;
});

Object.keys(SAVED).forEach(function (k) {
    if (SAVED[k] == null) sessionStorage.removeItem(k); else sessionStorage.setItem(k, SAVED[k]);
});

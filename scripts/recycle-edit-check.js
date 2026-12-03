// RECYCLE — editing a line (0225), behaviour checks.
//
//   powershell -File scripts/browser-check.ps1 recycle-edit-check.js
//
// Every line can be edited in any month. While the line's month is open the
// change goes straight in; once it has ended, anyone but the DM sends it as a
// request the DM approves or denies. These check what is DRAWN for each person
// in each state — the edge function re-decides the gate from x-user-pin, so a
// wrong label here is a lie rather than a hole, but it is still a bug.

var DAY = 86400000;
var NOW = new Date();
function iso(d) { return new Date(d).toISOString(); }
// Mid-month of this month and of last month, so neither sits on a boundary.
var THIS_MONTH = iso(new Date(NOW.getFullYear(), NOW.getMonth(), 15, 12));
var LAST_MONTH = iso(new Date(NOW.getFullYear(), NOW.getMonth() - 1, 15, 12));
var LAST_KEY = _recycleMonthKey(LAST_MONTH);

// The tool's DOM, as much of it as the renderer reads.
(function () {
    var host = document.createElement('div');
    host.innerHTML = '<select id="recycle-month-filter"></select><select id="recycle-reason-filter"></select>'
        + '<div id="recycle-view-filter-row"><select id="recycle-view-filter"></select></div>'
        + '<div id="recycle-table-wrap"></div>';
    document.body.appendChild(host);
})();

// Nothing reaches the network from here.
var _posted = [];
window.fetch = function (url, opts) {
    _posted.push({ url: url, opts: opts });
    return Promise.resolve({ ok: true, json: function () { return Promise.resolve({ success: true, data: {} }); } });
};

var SAVED = {};
['speeksUserRole', 'speeksUserName', 'speeksUserStore', 'speeksUserPin'].forEach(function (k) { SAVED[k] = sessionStorage.getItem(k); });
function as(role, name, store) {
    sessionStorage.setItem('speeksUserRole', role);
    sessionStorage.setItem('speeksUserName', name);
    sessionStorage.setItem('speeksUserStore', store);
    sessionStorage.setItem('speeksUserPin', '9999');
}

function line(over) {
    return Object.assign({
        id: 'r1', store: 'OVL', sku: 'SKU-1', reason: 'damaged', description: 'Cracked screen',
        quantity: 1, cost: 5, value: null, created_by: 'Alex', created_at: THIS_MONTH,
        edit_history: [], edit_request: null,
    }, over || {});
}

function render(rows, month) {
    _recycleMine = rows;
    _recycleEditOpen = new Set();
    _recycleSeenBefore = {};
    _recycleQuery = '';
    _recycleReportPreviewing = false;
    var m = document.getElementById('recycle-month-filter');
    m.innerHTML = _recycleMonthOptions(rows, month || _recycleMonthKey(NOW));
    m.value = month || _recycleMonthKey(NOW);
    renderMyRecycleTable();
    return document.getElementById('recycle-table-wrap');
}

t('open month: a manager gets an edit button that saves directly', function () {
    as('manager', 'Alex', 'OVL');
    var w = render([line()]);
    var b = w.querySelector('.recycle-edit-btn');
    if (!b) return 'no edit button';
    if (/DM approves/.test(b.title)) return 'open month wrongly says the DM approves: ' + b.title;
    toggleRecycleEdit('r1');
    var save = [].slice.call(w.querySelectorAll('.recycle-edit-actions .btn-primary'))[0];
    if (!save) return 'form did not open';
    if (save.textContent.trim() !== 'Save Changes') return 'button reads "' + save.textContent.trim() + '"';
    if (w.querySelector('.recycle-edit-banner')) return 'open month shows the approval banner';
    return true;
});

t('closed month: a manager sends the change for approval', function () {
    as('manager', 'Alex', 'OVL');
    var w = render([line({ created_at: LAST_MONTH })], LAST_KEY);
    var b = w.querySelector('.recycle-edit-btn');
    if (!b || !/DM approves/.test(b.title)) return 'closed-month button title: ' + (b && b.title);
    toggleRecycleEdit('r1');
    var save = w.querySelector('.recycle-edit-actions .btn-primary');
    if (!save || save.textContent.trim() !== 'Send For Approval') return 'button reads "' + (save && save.textContent.trim()) + '"';
    if (!w.querySelector('.recycle-edit-banner')) return 'no "month has closed" banner';
    return true;
});

t('closed month: the CEO is gated too', function () {
    as('ceo', 'Pat', 'CORP');
    var w = render([line({ created_at: LAST_MONTH })], LAST_KEY);
    toggleRecycleEdit('r1');
    var save = w.querySelector('.recycle-edit-actions .btn-primary');
    return (save && save.textContent.trim() === 'Send For Approval') || 'CEO button reads "' + (save && save.textContent.trim()) + '"';
});

t('closed month: the DM saves directly', function () {
    as('district manager', 'Ethan', 'CORP');
    var w = render([line({ created_at: LAST_MONTH })], LAST_KEY);
    toggleRecycleEdit('r1');
    var save = w.querySelector('.recycle-edit-actions .btn-primary');
    if (!save || save.textContent.trim() !== 'Save Changes') return 'DM button reads "' + (save && save.textContent.trim()) + '"';
    if (w.querySelector('.recycle-edit-banner')) return 'DM shown the approval banner';
    return true;
});

t('the form is filled with the line as it is', function () {
    as('manager', 'Alex', 'OVL');
    render([line({ quantity: 3, cost: 12.5, value: 40 })]);
    toggleRecycleEdit('r1');
    var v = function (k) { var el = document.getElementById('recycle-edit-' + k + '-r1'); return el ? el.value : '(missing)'; };
    var got = [v('sku'), v('reason'), v('quantity'), v('cost'), v('value'), v('description')].join('|');
    var want = 'SKU-1|damaged|3|12.5|40|Cracked screen';
    return got === want || 'form holds ' + got;
});

t('a pending request: asker can cancel, DM gets Approve/Deny in the panel', function () {
    var req = line({ created_at: LAST_MONTH, edit_request: { quantity: 2, cost: 6 }, edit_requested_by: 'Alex', edit_requested_at: iso(NOW) });
    as('manager', 'Alex', 'OVL');
    var w = render([req], LAST_KEY);
    var cancel = w.querySelector('.recycle-edit-pending.is-btn');
    if (!cancel || !/Cancel/.test(cancel.textContent)) return 'asker has no cancel button';
    if (w.querySelector('.recycle-editreq-panel')) return 'a manager sees the approval panel';
    var log = w.querySelector('.recycle-edit-log.is-pending');
    if (!log || !/Qty 1 → /.test(log.textContent) || !/\$6\.00/.test(log.textContent)) return 'pending note reads: ' + (log && log.textContent);

    as('district manager', 'Ethan', 'CORP');
    w = render([req], LAST_KEY);
    var panel = w.querySelector('.recycle-editreq-panel');
    if (!panel) return 'DM has no Edit Requests panel';
    if (!panel.querySelector('.recycle-editreq-approve') || !panel.querySelector('.recycle-editreq-deny')) return 'DM panel lacks Approve/Deny';
    if (w.querySelector('.recycle-edit-btn')) return 'edit button still offered while a request is pending';

    as('ceo', 'Pat', 'CORP');
    w = render([req], LAST_KEY);
    panel = w.querySelector('.recycle-editreq-panel');
    if (!panel) return 'CEO has no panel';
    if (panel.querySelector('.recycle-editreq-approve')) return 'CEO can approve — the decision is the DM’s';
    return true;
});

t('the panel shows a request from another month than the one on screen', function () {
    as('district manager', 'Ethan', 'CORP');
    var req = line({ created_at: LAST_MONTH, edit_request: { sku: 'SKU-2' }, edit_requested_by: 'Alex', edit_requested_at: iso(NOW) });
    var w = render([req]);  // filtered to THIS month
    return !!w.querySelector('.recycle-editreq-panel') || 'panel hidden behind the month filter';
});

t('edit history shows under the description', function () {
    as('manager', 'Alex', 'OVL');
    var w = render([line({ edit_history: [{ at: iso(NOW), by: 'Alex', approved_by: 'Ethan', changes: { quantity: [1, 4] } }] })]);
    var log = w.querySelector('.recycle-edit-log');
    if (!log) return 'no history line';
    var tx = log.textContent;
    return (/Qty 1 → 4/.test(tx) && /approved by Ethan/.test(tx)) || 'history reads: ' + tx;
});

t('a delete request locks editing', function () {
    as('manager', 'Alex', 'OVL');
    var w = render([line({ delete_requested_at: iso(NOW), delete_requested_by: 'Alex' })]);
    return !w.querySelector('.recycle-edit-btn') || 'edit offered on a line waiting to be deleted';
});

t('save sends the PIN and every field', function () {
    as('manager', 'Alex', 'OVL');
    render([line()]);
    toggleRecycleEdit('r1');
    document.getElementById('recycle-edit-quantity-r1').value = '2';
    _posted = [];
    saveRecycleEdit('r1', null);
    var p = _posted[0];
    if (!p) return 'nothing posted';
    var h = p.opts && p.opts.headers || {};
    if (h['x-user-pin'] !== '9999') return 'no x-user-pin header';
    var b = JSON.parse(p.opts.body);
    if (b.action !== 'edit_line' || b.id !== 'r1') return 'wrong action/id: ' + p.opts.body;
    if (b.changes.quantity !== 2 || b.changes.sku !== 'SKU-1' || b.changes.cost !== 5) return 'changes: ' + JSON.stringify(b.changes);
    return true;
});

t('save refuses a blank SKU before the network', function () {
    as('manager', 'Alex', 'OVL');
    render([line()]);
    toggleRecycleEdit('r1');
    document.getElementById('recycle-edit-sku-r1').value = '  ';
    _posted = [];
    saveRecycleEdit('r1', null);
    return _posted.length === 0 || 'posted a blank SKU';
});

t('Central-time month: the server and the button agree on "closed"', function () {
    // A line filed last month is closed, one filed now is not.
    if (!_recycleMonthClosed({ created_at: LAST_MONTH })) return 'last month reads open';
    if (_recycleMonthClosed({ created_at: iso(NOW) })) return 'this month reads closed';
    return true;
});

// Put the session back — see CLAUDE.md on -Html checks.
Object.keys(SAVED).forEach(function (k) {
    if (SAVED[k] == null) sessionStorage.removeItem(k); else sessionStorage.setItem(k, SAVED[k]);
});

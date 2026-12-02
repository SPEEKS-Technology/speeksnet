// DEVELOPMENT TRACKER — behaviour checks (docs/plans/dev-tracker-HANDOFF.md).
//
//   powershell -File scripts/browser-check.ps1 dev-tracker-check.js -Js dev.js -Css dev.css
//
// Phase 1 is the data model (migration 0188) and the dev-tickets edge function;
// the only browser-side piece so far is Feature Access. These pin down D2 —
// dev access is a per-person grant, not a role — because a role default here
// would quietly hand the tracker (and later, Publish) to every DM, CEO or
// manager the day a new one is hired. The dev-tickets function holds the same
// defaults (DEFAULTS there): if one of these fails after a deliberate change,
// change the function too.
//
// Phase 3 adds the page and the header button; its checks go in this file
// (behaviour), dev-tracker-layout-check.js and a -Html one, as Projects does.

_featureOv = { role: {}, user: {} };

var EVERY_ROLE = ['ceo', 'district-manager', 'mocd', 'owner-manager', 'manager', 'assistant-manager', 'employee', 'store'];
function sees(key, role, name) { return _featureEffectiveVisible(key, 'role-' + role, name || 'Someone'); }
function entry(key) { return FEATURE_CATALOG.filter(function (f) { return f.key === key; })[0]; }

t('catalog: dev-tracker is listed, next to the settings cog it will sit beside', function () {
    var e = entry('dev-tracker');
    if (!e) return 'no dev-tracker entry in FEATURE_CATALOG';
    return (e.tab === 'hotbar' && e.group === 'Top Bar') || 'filed under ' + e.tab + ' / ' + e.group;
});
t('catalog: dev-release-publish is listed', function () {
    return !!entry('dev-release-publish') || 'no dev-release-publish entry in FEATURE_CATALOG';
});
t('access: no role gets the tracker by default — not even the DM', function () {
    var who = EVERY_ROLE.filter(function (r) { return sees('dev-tracker', r); });
    return !who.length || 'on by default for: ' + who.join(', ');
});
t('access: no role can publish a release by default', function () {
    var who = EVERY_ROLE.filter(function (r) { return sees('dev-release-publish', r); });
    return !who.length || 'on by default for: ' + who.join(', ');
});
t('access: a per-person grant switches the tracker on for that person only', function () {
    // feature-access writes the subject lower-cased; 0188 seeds Nick and Ethan this way.
    _featureOv = { role: {}, user: { 'dev-tracker': { 'nick hettinger': true, 'ethan kushnir': true } } };
    try {
        if (!sees('dev-tracker', 'manager', 'Nick Hettinger')) return 'Nick (a manager) not granted';
        if (!sees('dev-tracker', 'district-manager', 'Ethan Kushnir')) return 'Ethan (the DM) not granted';
        if (sees('dev-tracker', 'district-manager', 'Ethan Frye')) return 'another Ethan was granted by first name';
        if (sees('dev-tracker', 'manager', 'Someone Else')) return 'leaked to another manager';
        return true;
    } finally { _featureOv = { role: {}, user: {} }; }
});
t('access: the tracker grant does not carry publish with it', function () {
    _featureOv = { role: {}, user: { 'dev-tracker': { 'nick hettinger': true } } };
    try {
        return !sees('dev-release-publish', 'manager', 'Nick Hettinger') || 'holding dev-tracker also granted publish';
    } finally { _featureOv = { role: {}, user: {} }; }
});
t('access: a per-person "off" beats a role grant', function () {
    _featureOv = { role: { 'dev-tracker': { 'district-manager': true } }, user: { 'dev-tracker': { 'ethan kushnir': false } } };
    try {
        if (!sees('dev-tracker', 'district-manager', 'Someone')) return 'role grant ignored';
        return !sees('dev-tracker', 'district-manager', 'Ethan Kushnir') || 'user override did not win over the role';
    } finally { _featureOv = { role: {}, user: {} }; }
});

t('header button: shown to a dev-tracker holder, hidden from everyone else', function () {
    document.body.insertAdjacentHTML('beforeend', '<div class="action-btn dev-nav-btn" id="devBtnProbe" data-feature-any="dev-tracker" style="display:none;"></div>');
    var btn = document.getElementById('devBtnProbe');
    _featureOv = { role: {}, user: { 'dev-tracker': { 'nick hettinger': true } } };
    try {
        _applyFeatureOverridesToPlainEls('role-manager', 'Nick Hettinger');
        if (btn.style.display === 'none') return 'hidden from Nick';
        _applyFeatureOverridesToPlainEls('role-district-manager', 'Someone Else');
        if (btn.style.display !== 'none') return 'shown to a DM without the grant';
        _featureOv = { role: {}, user: {} };
        _applyFeatureOverridesToPlainEls('role-ceo', 'Paul');
        return btn.style.display === 'none' || 'shown to the CEO by default';
    } finally { _featureOv = { role: {}, user: {} }; btn.remove(); }
});

// ============================================================================
// THE SUITE — the pipeline (dev.html = dev.js + dev.css, 2026-11-24). Run with
//   -Js dev.js -Css dev.css
// dev.js would boot on DOMContentLoaded — sign-in check, network, realtime — so
// DEV_NO_BOOT stops it; these drive window.Dev against a fixture instead.
//
// The network is swapped ONCE, here (CLAUDE.md's _b2bSend rule): writes are
// optimistic and their confirmation lands in a promise long after a per-test
// stub would have been put back. POSTs are recorded and answered; a GET never
// answers, so no stray reload can swap the fixture out from under a later test.
// ============================================================================
window.DEV_NO_BOOT = true;
var DV_SENT = [];
var DV_FAIL = false;
// merge_branch's answers (SN-1005): a preview without confirm, a merge with it.
// The Merge checks swap this per scenario; it's read at call time.
function dvPreview(extra) {
    var p = { success: true, preview: true, branch: 'feat/b2b-sort', ahead: 2, behind: 3,
        pr: { number: 612, url: 'https://github.com/x/pull/612', title: 'B2B sort by brand', mergeable: true },
        ships: ['SN-1003 Sort the B2B list by brand', 'SN-1004 <b>Expense</b> export'], next_update_id: 14,
        blockers: [], warnings: ['Deploy the notify function', '<img src=x onerror=alert(1)>'], confirm: 'merge feat/b2b-sort into pre-release' };
    for (var k in extra) p[k] = extra[k];
    return p;
}
var DV_MERGE = function (b) {
    return Promise.resolve(b.confirm ? { success: true, merged: b.branch, pr: 612, url: 'https://github.com/x/pull/612', moved: [1003, 1004] } : dvPreview());
};
Dev.stub(function (url, body) {
    if (body === undefined) return new Promise(function () {});
    DV_SENT.push({ url: url, body: body });
    if (body.action === 'merge_branch') return DV_MERGE(body);
    if (DV_FAIL) return Promise.reject(new Error('the server said no'));
    return Promise.resolve({ success: true, branch: body.action === 'start_branch' ? body.prefix + '/' + body.slug : undefined,
        key: body.action === 'mcp_key_create' ? 'sndev_FAKEFAKEFAKEFAKEFAKEFAKE1234' : undefined,
        keys: /^mcp_key/.test(body.action) ? [{ id: 7, label: 'Desk', hint: '1234', created_at: new Date().toISOString(), last_used_at: null, revoked_at: null }] : undefined });
});
function last() { return DV_SENT[DV_SENT.length - 1] || {}; }

var BR = 'Main-December-Update-2---Ethan';
function dvFixture(opts) {
    var day = 86400000, now = Date.now();
    var T = function (id, status, extra) {
        var b = { id: id, title: 'Ticket ' + id, description: 'What is wrong.', type: 'bug', area: 'b2b', status: status,
            assignee_id: null, assignee_name: null, reporter_id: 'e', reporter_name: 'Ethan Kushnir', reporter_store: 'CORP', stores: [],
            release_id: null, due: null, source: 'dev', github_number: null, closed_at: null, attachments: [], branch: null, branch_done: false,
            created_at: new Date(now - 5 * day).toISOString(), updated_at: new Date(now - id * 1000).toISOString() };
        for (var k in extra) b[k] = extra[k];
        return b;
    };
    return {
        me: { id: 'n', name: 'Nick Hettinger', role: 'Manager', test: !!(opts && opts.test) },
        can: { dev: true, publish: false },
        pipeline: {
            live: { id: 57, version: 'v3.12.3', title: 'v3.12.3', published_at: new Date(now - 3 * day).toISOString() },
            next: { id: 14, size: 'major', title: (opts && 'title' in opts) ? opts.title : 'Main December Update', version: 'v3.13.0',
                versions: { minor: 'v3.12.4', major: 'v3.13.0', overhaul: 'v4.0.0' }, needs_title: true },
        },
        devs: [{ id: 'e', name: 'Ethan Kushnir', store: 'CORP', role: 'District Manager' }, { id: 'n', name: 'Nick Hettinger', store: 'OVL', role: 'Manager' }],
        types: [{ key: 'bug', label: 'Bug', active: true }, { key: 'suggestion', label: 'Suggestion', active: true }, { key: 'improvement', label: 'Improvement', active: true }, { key: 'task', label: 'Task', active: true }],
        areas: [{ key: 'b2b', label: 'B2B', active: true }, { key: 'claims', label: 'Claims', active: true }],
        releases: [
            { id: 14, version: null, title: 'Main December Update', status: 'in_progress', size: 'major' },
            { id: 57, version: 'v3.12.3', title: 'v3.12.3', status: 'published', published_at: new Date(now - 3 * day).toISOString() },
            // The old split: the name and the number as two rows, published seconds apart.
            { id: 13, version: null, title: 'Main November Update', status: 'published', published_at: new Date(now - 20 * day).toISOString() },
            { id: 16, version: 'v3.11.0', title: 'v3.11.0', status: 'published', published_at: new Date(now - 20 * day - 23000).toISOString() },
        ],
        tickets: [
            T(1000, 'triage', { source: 'idea', title: 'From the shop floor', tool: 'Picture Guide', attachments: [{ name: 'photo.jpg', url: 'https://example.invalid/signed' }, { name: 'old.pdf', url: null }] }),
            T(1001, 'backlog', { title: 'Low one' }),
            T(1002, 'backlog', { assignee_id: 'n', assignee_name: 'Nick Hettinger', title: 'Urgent one' }),
            T(1003, 'in_progress', { area: 'claims', type: 'suggestion', title: 'Sort the B2B list by brand', branch: 'feat/b2b-sort', branch_done: true }),
            T(1004, 'in_progress', { type: 'improvement', title: '<b>Expense</b> export', branch: 'feat/b2b-sort' }),
            T(1005, 'in_review', { title: 'On a merged branch still', branch: 'feat/projects-completion-signoff' }),
            T(568, 'on_prerelease', { type: 'bug', title: 'Fix box order tool cart', release_id: 14, branch: 'fix/box-order-cart' }),
            T(572, 'on_prerelease', { type: 'improvement', title: 'Submit an Idea moved to SPEEKSNET', release_id: 14, branch: null }),
            T(573, 'done', { source: 'github_import', github_number: 573, release_id: 13, title: 'Customer Callback Fixes', closed_at: new Date(now - day).toISOString() }),
            T(66, 'wont_do', { source: 'github_import', github_number: 66, closed_at: new Date(now - 2 * day).toISOString(), title: 'Test 1' }),
        ],
        events: [
            { id: 1, ticket_id: 66, kind: 'created', actor_name: 'Nick Hettinger', created_at: new Date(now - 9 * day).toISOString() },
            { id: 2, ticket_id: 66, kind: 'status', actor_name: 'GitHub', from_value: 'backlog', to_value: 'wont_do', note: 'Closed on GitHub as not planned', created_at: new Date(now - 2 * day).toISOString() },
            { id: 3, ticket_id: 1003, kind: 'linked', actor_name: 'GitHub', to_value: 'pr', note: 'PR #612', created_at: new Date(now - 3 * day).toISOString() },
            { id: 4, ticket_id: 1003, kind: 'branch', actor_name: 'Nick Hettinger', to_value: 'feat/b2b-sort', note: 'Put on feat/b2b-sort', created_at: new Date(now - 4 * day).toISOString() },
        ],
        comments: [
            { id: 10, ticket_id: 1003, body: 'Mine to fix.', author_name: 'Nick Hettinger', author_id: 'n', source: 'speeksnet', created_at: new Date(now - day).toISOString() },
            { id: 11, ticket_id: 1003, body: 'From GitHub.', author_name: 'Ethan Kushnir', author_id: 'e', source: 'github', created_at: new Date(now - 4.5 * day).toISOString() },
        ],
        links: [
            { id: 1, ticket_id: 1003, kind: 'commit', ref: 'abcdef1234567890', url: 'https://github.com/x/commit/abcdef1', title: 'Sort SN-1003' },
            { id: 9, ticket_id: 572, kind: 'pr', ref: '592', url: 'https://github.com/x/pull/592', title: 'Idea button backend', state: 'merged', base: 'pre-release' },
            { id: 2, ticket_id: 1003, kind: 'branch', ref: 'feat/b2b-sort', url: 'https://github.com/x/tree/feat/b2b-sort', state: 'active' },
            { id: 3, ticket_id: 1003, kind: 'pr', ref: '612', url: 'https://github.com/x/pull/612', title: 'B2B sort by brand', state: 'open', base: 'pre-release', author: 'Eckushnir',
              checks: [
                  { kind: 'migration', level: 'error', text: '0192 is already used in the database by 0192_dev_github_sync' },
                  { kind: 'buster', level: 'warn', text: 'speeks.js changed but no cache-buster was bumped' },
                  { kind: 'migration', level: 'warn', text: '<img src=x onerror=alert(1)>' },
              ] },
        ],
        prerelease_prs: [
            { pr_number: 590, title: 'B2B: Recycle Out modal', head: 'feat/b2b-mass-recycle', url: 'https://github.com/x/pull/590', merged_at: new Date(now - 3600000).toISOString() },
            { pr_number: 591, title: 'Box order cart', head: 'fix/box-order-cart', url: 'https://github.com/x/pull/591', merged_at: new Date(now - day).toISOString() },
            { pr_number: 592, title: 'Idea button backend', head: 'feat/idea-backend', url: 'https://github.com/x/pull/592', merged_at: new Date(now - day).toISOString() },
        ],
        branches: [
            { name: 'feat/b2b-sort', kind: 'untracked', ahead: 2, behind: 0, merged: false, pr_number: 612, pr_state: 'open', last_commit_author: 'Eckushnir', last_commit_at: new Date(now - day).toISOString() },
            { name: 'main', kind: 'base', ahead: 6, behind: 9, merged: false, last_commit_at: new Date(now - 7 * day).toISOString() },
            { name: BR, kind: 'untracked', ahead: 17, behind: 40, merged: false, pr_number: 576, pr_state: 'open', last_commit_author: 'Eckushnir', last_commit_at: new Date(now - 2 * day).toISOString() },
            { name: 'feat/projects-completion-signoff', kind: 'untracked', ahead: 0, behind: 1, merged: true, pr_number: 581, pr_state: 'merged', last_commit_at: new Date(now - 3 * day).toISOString() },
            { name: 'App-Icon-Green---Ethan', kind: 'untracked', ahead: 0, behind: 1, merged: true, pr_number: 587, pr_state: 'merged', last_commit_at: new Date(now - 4 * day).toISOString() },
            { name: 'chore/connector-test', kind: 'untracked', ahead: 0, behind: 0, merged: true, pr_number: null, sha: 'c327c36', last_commit_at: new Date(now - 5 * day).toISOString() },
            { name: 'pre-release', kind: 'base', ahead: 0, behind: 0, merged: false, last_commit_at: new Date(now - day).toISOString() },
        ],
    };
}
function dvStage(opts) {
    ['dvApp', 'dvLayer', 'dvToasts'].forEach(function (id) {
        if (!document.getElementById(id)) { var d = document.createElement('div'); d.id = id; document.body.appendChild(d); }
    });
    document.getElementById('dvApp').className = 'dv-app';
    document.getElementById('dvApp').innerHTML = '';
    Dev.closePop(); Dev.closeModal();
    Dev.setData(dvFixture(opts));
    Dev.S.query = ''; Dev.S.openId = null; Dev.S.editingDesc = false; Dev.S.editingComment = null; Dev.S.titleDraft = null;
    Dev.S.typed = { comment: new Map(), desc: null, cedit: null }; Dev.S.sendingComment = null;
    Dev.S.fresh.clear(); Dev.S.landed.clear();
    Dev.renderShell(); Dev.renderAll();
    return document.getElementById('dvApp');
}
function cardIds(sel) { return Array.prototype.map.call(document.querySelectorAll(sel + ' .dv-card'), function (c) { return c.getAttribute('data-id'); }).join(','); }
function lane(name) { return document.querySelector('.dv-lane[data-lane="' + name + '"]'); }
function laneNames() { return Array.prototype.map.call(document.querySelectorAll('.dv-lane'), function (l) { return l.getAttribute('data-lane'); }); }
// The page attaches Dev.onKey to document at boot, which the harness skips —
// so a key goes straight to the handler, with the target it would have had.
function key(k, target) {
    var e = new KeyboardEvent('keydown', { key: k, bubbles: true, cancelable: true });
    Object.defineProperty(e, 'target', { value: target || document.body });
    Dev.onKey(e);
}
function optText(re) { return Array.prototype.filter.call(document.querySelectorAll('.dv-opt'), function (o) { return re.test(o.textContent); })[0]; }

t('suite: boots nothing in the harness (DEV_NO_BOOT) and exposes Dev', function () {
    return (typeof Dev === 'object' && typeof Dev.renderAll === 'function' && typeof Dev.moveTicket === 'function') || 'window.Dev missing';
});

// ---- the three places -------------------------------------------------------
t('backlog: open tickets on no branch; Submit a Ticket ones on top; then newest first (no priority)', function () {
    dvStage();
    var all = cardIds('#dvBacklog');
    if (all !== '1000,1002,1001') return 'backlog ' + all;
    var grp = document.querySelector('#dvBacklog .dv-grp-h').textContent;
    return /1 new/.test(grp) && /From Submit a Ticket/.test(grp) || 'first group: ' + grp;
});
t('branches: a column per unmerged branch AND per branch a ticket is on; never main / pre-release', function () {
    dvStage();
    var names = laneNames();
    if (names.indexOf('main') >= 0 || names.indexOf('pre-release') >= 0) return 'a base branch got a column';
    if (names.indexOf('feat/b2b-sort') < 0 || names.indexOf(BR) < 0) return 'unmerged branch missing: ' + names.join(', ');
    if (names.indexOf('feat/projects-completion-signoff') < 0) return 'a merged branch with a ticket still on it lost its column';
    return names.indexOf('App-Icon-Green---Ethan') < 0 || 'a merged, empty branch still has a column';
});
t('branches: merged and empty ones are offered for tidying, not shown', function () {
    dvStage();
    var tidy = Dev.tidyBranches().map(function (b) { return b.name; }).join(',');
    if (tidy !== 'App-Icon-Green---Ethan') return 'tidy list: ' + tidy;
    return /1 merged branch to tidy/.test(document.getElementById('dvLanesK').textContent) || 'no tidy button';
});
t('branches: each column shows its tickets, progress, PR and how far behind', function () {
    dvStage();
    var l = lane('feat/b2b-sort');
    if (cardIds('.dv-lane[data-lane="feat/b2b-sort"]') !== '1003,1004') return 'cards ' + cardIds('.dv-lane[data-lane="feat/b2b-sort"]');
    if (!/1\/2 done/.test(l.querySelector('.dv-lane-p').textContent)) return 'progress: ' + l.querySelector('.dv-lane-p').textContent;
    if (!/#612/.test(l.querySelector('.dv-lane-m').textContent)) return 'no PR pill';
    if (!l.querySelector('.dv-card[data-id="1003"]').classList.contains('done')) return 'a ticked ticket is not shown done';
    var far = lane(BR).querySelector('.dv-behind');
    return (far && far.classList.contains('far') && /40 behind/.test(far.textContent)) || 'far-behind branch not flagged';
});
t('branches: a GitHub login shows as the dev it belongs to', function () {
    dvStage();
    return Dev.personFor('Eckushnir') === 'Ethan Kushnir' && Dev.personFor('someone-else') === 'someone-else' || 'personFor wrong';
});
t('pre-release: the merged tickets, as patch notes grouped by type, each saying its branch', function () {
    dvStage();
    var heads = Array.prototype.map.call(document.querySelectorAll('.dv-nsec h4'), function (h) { return h.textContent.trim(); }).join(',');
    if (heads !== 'Improved,Fixed') return 'headings ' + heads;
    var n = document.querySelector('.dv-note[data-open="568"]');
    return (n && /SN-568 · fix\/box-order-cart/.test(n.textContent)) || 'no branch on SN-568: ' + (n && n.textContent);
});
t('pre-release: the next version from the live one, and what each size would make', function () {
    dvStage();
    if (document.querySelector('.dv-ver-now').textContent !== 'v3.13.0') return 'version ' + document.querySelector('.dv-ver-now').textContent;
    if (!/v3\.12\.3/.test(document.querySelector('.dv-ver-from').textContent)) return 'no "from v3.12.3"';
    var sizes = Array.prototype.map.call(document.querySelectorAll('.dv-sizes button'), function (b) { return b.textContent.replace(/\s+/g, ''); }).join(',');
    if (sizes !== 'Minorv3.12.4,Majorv3.13.0,Overhaulv4.0.0') return 'sizes ' + sizes;
    return document.querySelector('.dv-sizes button.on').getAttribute('data-size') === 'major' || 'major not selected';
});
t('pre-release: a major update with no title says so; Go live is drawn but not wired yet', function () {
    dvStage({ title: '' });
    var warn = Array.prototype.filter.call(document.querySelectorAll('.dv-ready .warn'), function (w) { return /needs a title/.test(w.textContent); })[0];
    if (!warn) return 'no title warning';
    if (!document.getElementById('dvNextTitle').classList.contains('need')) return 'title box not marked';
    return document.querySelector('.dv-golive').disabled || 'Go live is clickable before step 5 exists';
});
t('pre-release: picking Minor moves the version at once, drops the title box, and saves', function () {
    dvStage();
    Dev.setSize('minor');
    if (document.querySelector('.dv-ver-now').textContent !== 'v3.12.4') return 'version ' + document.querySelector('.dv-ver-now').textContent;
    if (document.getElementById('dvNextTitle')) return 'a minor update still asks for a title';
    var b = last().body || {};
    return (b.action === 'set_next' && b.size === 'minor') || 'sent ' + JSON.stringify(b);
});
t('pre-release: the title saves as it is typed (debounced), not on every key', function () {
    dvStage();
    var i = document.getElementById('dvNextTitle');
    var sent = DV_SENT.length;
    i.value = 'December Update';
    Dev.onInput({ target: i });
    if (DV_SENT.length !== sent) return 'sent on the keystroke';
    if (document.getElementById('dvHTitle').textContent !== 'December Update') return 'heading did not follow';
    Dev.saveNextTitle(true);   // the send itself is synchronous; only its answer waits
    var b = last().body || {};
    return (b.action === 'set_next' && b.title === 'December Update') || 'sent ' + JSON.stringify(b);
});

// ---- moving work ------------------------------------------------------------
t('move: onto a branch shows at once (In progress) and sends to_branch', function () {
    dvStage();
    Dev.moveTicket(Dev.idx.byId.get(1001), BR);
    var t1 = Dev.idx.byId.get(1001);
    if (t1.branch !== BR || t1.status !== 'in_progress') return 'ticket ' + t1.branch + ' / ' + t1.status;
    if (cardIds('.dv-lane[data-lane="' + BR + '"]') !== '1001') return 'not in the column';
    if (/1001/.test(cardIds('#dvBacklog'))) return 'still in the backlog';
    var b = last().body || {};
    return (b.action === 'to_branch' && b.ids[0] === 1001 && b.branch === BR) || 'sent ' + JSON.stringify(b);
});
t('move: back to the Backlog sends branch: null and clears the tick', function () {
    dvStage();
    Dev.moveTicket(Dev.idx.byId.get(1003), null);
    var t1 = Dev.idx.byId.get(1003);
    if (t1.branch !== null || t1.status !== 'backlog' || t1.branch_done) return 'ticket ' + JSON.stringify([t1.branch, t1.status, t1.branch_done]);
    var b = last().body || {};
    return (b.action === 'to_branch' && b.branch === null && 'branch' in b) || 'sent ' + JSON.stringify(b);
});
t('move: a refused move goes back, and says why', function () {
    dvStage();
    var t1 = Dev.idx.byId.get(1002);
    DV_FAIL = true;
    var p = Dev.optimistic(t1, { branch: BR, status: 'in_progress' }, { action: 'to_branch', ids: [1002], branch: BR });
    DV_FAIL = false;
    if (t1.branch !== BR) return 'not optimistic';
    // (Later checks restage the board before this settles, so it asserts on the
    // ticket and the toast, not on where a card is drawn.)
    return p.then(function () {
        if (t1.branch !== null || t1.status !== 'backlog') return 'not put back: ' + t1.branch;
        var said = Array.prototype.some.call(document.querySelectorAll('.dv-toast.bad'), function (x) { return /Not saved — the server said no/.test(x.textContent); });
        return said || 'no failure toast';
    });
});
t('move: merged or shipped tickets never move', function () {
    dvStage();
    var sent = DV_SENT.length;
    Dev.moveTicket(Dev.idx.byId.get(568), BR);
    Dev.moveTicket(Dev.idx.byId.get(573), BR);
    return (DV_SENT.length === sent && Dev.idx.byId.get(568).status === 'on_prerelease') || 'a merged ticket moved';
});
t('move: dropping a card on a column moves it there', function () {
    dvStage();
    if (!window.__dvListening) { Dev.listen(); window.__dvListening = true; }
    var card = document.querySelector('#dvBacklog .dv-card[data-id="1001"]');
    var zone = lane(BR).querySelector('.dv-drop');
    var dt = new DataTransfer();
    card.dispatchEvent(new DragEvent('dragstart', { bubbles: true, cancelable: true, dataTransfer: dt }));
    zone.dispatchEvent(new DragEvent('dragover', { bubbles: true, cancelable: true, dataTransfer: dt }));
    zone.dispatchEvent(new DragEvent('drop', { bubbles: true, cancelable: true, dataTransfer: dt }));
    var b = last().body || {};
    return (b.action === 'to_branch' && b.ids[0] === 1001 && b.branch === BR) || 'sent ' + JSON.stringify(b);
});
t('tick: the box ticks at once, the progress follows, and branch_done is sent', function () {
    dvStage();
    Dev.onClick({ target: lane('feat/b2b-sort').querySelector('[data-chk="1004"]'), stopPropagation: function () {} });
    if (!/2\/2 done/.test(lane('feat/b2b-sort').querySelector('.dv-lane-p').textContent)) return 'progress did not follow';
    var b = last().body || {};
    return (b.action === 'branch_done' && b.id === 1004 && b.done === true) || 'sent ' + JSON.stringify(b);
});
t('move menu: the other branches, a new branch, back to the Backlog, Delete (no Won\'t do)', function () {
    dvStage();
    Dev.moveMenu(Dev.idx.byId.get(1003), document.querySelector('.dv-card[data-id="1003"] .dv-more'));
    var txt = document.querySelector('.dv-pop').textContent;
    Dev.closePop();
    if (/feat\/b2b-sort/.test(txt)) return 'offers the branch it is already on';
    if (txt.indexOf(BR) < 0) return 'missing another branch';
    if (/Won't do/.test(txt)) return 'still offers Won\'t do (Delete replaced it)';
    return (/A new branch/.test(txt) && /Back to the Backlog/.test(txt) && /Delete/.test(txt)) || 'menu: ' + txt;
});
t('move menu: a Backlog ticket is not offered "Back to the Backlog"; Delete asks first, and sends nothing on Cancel', function () {
    dvStage();
    var anchor = document.querySelector('.dv-card[data-id="1001"] .dv-more');
    Dev.moveMenu(Dev.idx.byId.get(1001), anchor);
    if (/Back to the Backlog/.test(document.querySelector('.dv-pop').textContent)) { Dev.closePop(); return 'offered to a backlog ticket'; }
    var sent = DV_SENT.length;
    optText(/Delete/).click();
    var dlg = document.querySelector('.dv-confirm');
    if (!dlg) return 'no confirm';
    if (!/SN-1001/.test(dlg.textContent) || !/can't be undone/.test(dlg.textContent)) return 'confirm says: ' + dlg.textContent;
    dlg.querySelector('[data-no]').click();
    return DV_SENT.length === sent || 'sent before (or without) a yes';
});

// ---- test accounts ----------------------------------------------------------
t('read-only: a test account can look but not move, tick, size or start anything', function () {
    dvStage({ test: true });
    if (document.querySelector('.dv-card[draggable="true"]')) return 'cards draggable';
    if (document.querySelector('.dv-more:not(.show)')) return 'move buttons shown';
    if (!document.querySelector('.dv-chk').disabled) return 'tick box live';
    if (!document.querySelector('.dv-sizes button').disabled) return 'size buttons live';
    if (document.querySelector('.dv-addlane')) return 'Start a branch offered';
    Dev.newTicket();
    return !document.getElementById('dvNewTitle') || 'new-ticket form opened';
});

// ---- search -----------------------------------------------------------------
t('search: narrows every column, and finds tickets that already moved on', function () {
    dvStage();
    var s = document.getElementById('dvSearch');
    s.value = 'callback'; s.dispatchEvent(new Event('input'));
    var gone = document.querySelector('#dvBacklog .dv-found[data-open="573"]');
    var shown = document.querySelectorAll('.dv-card').length;
    s.value = ''; s.dispatchEvent(new Event('input'));
    if (shown) return shown + ' cards still showing';
    return !!gone || 'the live ticket was not found';
});
t('search: "SN-573" + Enter opens that ticket, wherever it is', function () {
    dvStage();
    var s = document.getElementById('dvSearch');
    s.value = 'SN-573'; s.dispatchEvent(new Event('input'));
    s.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
    var ok = Dev.S.openId === 573;
    s.value = ''; s.dispatchEvent(new Event('input')); Dev.closePanel();
    return ok || 'opened ' + Dev.S.openId;
});
t('search: words match title, description and branch', function () {
    dvStage();
    var t1 = Dev.idx.byId.get(1003);
    return (Dev.matchesQuery(t1, 'sort brand') && Dev.matchesQuery(t1, 'b2b-sort') && !Dev.matchesQuery(t1, 'nothing like it')) || 'match wrong';
});

// ---- the panel -----------------------------------------------------------------
t('panel: the stepper and "Where" say where it is', function () {
    dvStage();
    var cur = function (id) { Dev.open(id); var c = document.querySelector('.dv-stepper .cur'); return c ? c.textContent : '-'; };
    var got = [cur(1001), cur(1003), cur(568), cur(573)].join(',');
    if (got !== 'Backlog,On a branch,Pre-release,Live') return 'stages ' + got;
    Dev.open(568);
    if (!/ships in v3\.13\.0/.test(document.querySelector('.dv-where').textContent)) return 'pre-release does not say which version';
    Dev.open(573);
    var w = document.querySelector('.dv-where').textContent;
    Dev.closePanel();
    return /Live in v3\.11\.0/.test(w) || 'live ticket says ' + w;
});
t("panel: Won't Do shows its reason, and no stepper", function () {
    dvStage(); Dev.open(66);
    var c = document.querySelector('.dv-callout.no');
    var ok = c && /Closed on GitHub as not planned/.test(c.textContent) && !document.querySelector('.dv-stepper');
    Dev.closePanel();
    return ok || 'callout / stepper wrong';
});
t('panel: Code lists the PR first with every check; markup in a check is shown, not run', function () {
    dvStage(); Dev.open(1003);
    var kinds = Array.prototype.map.call(document.querySelectorAll('.dv-code-item .dv-code-line > svg:first-child'), function () { return 1; }).length;
    var first = document.querySelector('.dv-code-item');
    var ok = kinds === 3 && /#612/.test(first.textContent) && document.querySelectorAll('.dv-check').length === 3 && !document.querySelector('.dv-checks img');
    Dev.closePanel();
    return ok || 'code section wrong';
});
t('panel: history reads in words, branch moves included', function () {
    dvStage(); Dev.open(1003);
    var txt = document.querySelector('.dv-activity').textContent;
    Dev.closePanel();
    return (/GitHub linked a pull request/.test(txt) && /put it on feat\/b2b-sort/.test(txt)) || 'history: ' + txt.slice(0, 200);
});
t('panel: activity interleaves comments and history by time; only my own comment has Edit', function () {
    dvStage(); Dev.open(1003);
    var order = Array.prototype.map.call(document.querySelectorAll('.dv-activity > li'), function (li) { return li.classList.contains('dv-comment') ? 'c' : 'e'; }).join('');
    var edits = document.querySelectorAll('[data-act="comment-edit"]');
    Dev.closePanel();
    // branch event (4d), GitHub's comment (4.5d — older), PR link (3d), my comment (1d)
    if (order !== 'ceec') return 'order ' + order;
    return (edits.length === 1 && edits[0].getAttribute('data-cid') === '10') || 'edit buttons: ' + edits.length;
});
t('panel: the title edits in place for a dev, not for a test account', function () {
    dvStage(); Dev.open(1001);
    var dev = document.getElementById('dvTitle').getAttribute('contenteditable');
    dvStage({ test: true }); Dev.open(1001);
    var test = document.getElementById('dvTitle').getAttribute('contenteditable');
    Dev.closePanel();
    return (dev === 'plaintext-only' && test === null) || 'dev ' + dev + ' / test ' + test;
});
t('panel: attachments link out; an expired one says so', function () {
    dvStage(); Dev.open(1000);
    var a = document.querySelectorAll('.dv-file');
    var ok = a.length === 2 && a[0].tagName === 'A' && a[1].tagName === 'SPAN' && /expired/.test(a[1].title);
    Dev.closePanel();
    return ok || 'attachments wrong';
});

t('panel: the tool a submitter picked shows as a Tool row, and search finds it', function () {
    dvStage(); Dev.open(1000);
    var dts = Array.prototype.map.call(document.querySelectorAll('.dv-props dt'), function (d) { return d.textContent; });
    var i = dts.indexOf('Tool');
    var shown = i !== -1 && /Picture Guide/.test(document.querySelectorAll('.dv-props dd')[i].textContent);
    Dev.open(1001);
    var none = Array.prototype.every.call(document.querySelectorAll('.dv-props dt'), function (d) { return d.textContent !== 'Tool'; });
    Dev.closePanel();
    if (!shown) return 'no Tool row on the submitted ticket';
    if (!none) return 'a Tool row on a ticket with no tool';
    return Dev.matchesQuery(Dev.idx.byId.get(1000), 'picture guide') || 'search does not match the tool';
});

t('load: one asked for while another is running is queued, not dropped', function () {
    // The stub's GET never answers, so a load is "running" here by setting the flag.
    var was = Dev.S.loading, wasQ = Dev.S.reloadQueued;
    Dev.S.loading = true; Dev.S.reloadQueued = false;
    try {
        Dev.load(true);
        return Dev.S.reloadQueued === true || 'a load during a load was dropped';
    } finally { Dev.S.loading = was; Dev.S.reloadQueued = wasQ; }
});

// ---- Open in Claude (2026-11-30) ----------------------------------------------
t('open in Claude: a Backlog ticket\'s prompt has the ticket, who sent it, how to branch, and the rules', function () {
    dvStage();
    var p = Dev.claudePromptForTicket(Dev.idx.byId.get(1000));
    var want = [/SN-1000: From the shop floor/, /Sent from Submit a Ticket by Ethan Kushnir \(CORP\)/, /tool: Picture Guide/, /photo\.jpg: https:\/\/example\.invalid\/signed/, /start_branch kind=fix ticket_ids=\["SN-1000"\]/, /Closes SN-n/, /Don't merge/, /#SN-1000/];
    var miss = want.filter(function (r) { return !r.test(p); });
    if (/old\.pdf/.test(p)) return 'an expired attachment (no link) is in the prompt';
    return !miss.length || 'missing ' + miss.join(' ') + ' in: ' + p;
});
t('open in Claude: a ticket on a branch says how to check it out, and what else is on it', function () {
    dvStage();
    var p = Dev.claudePromptForTicket(Dev.idx.byId.get(1003));
    return (/git switch feat\/b2b-sort/.test(p) && /Also on that branch: SN-1004/.test(p) && !/start_branch/.test(p)) || p;
});
t('open in Claude: a branch\'s prompt lists every ticket on it, done ones marked', function () {
    dvStage();
    var p = Dev.claudePromptForBranch('feat/b2b-sort');
    return (/git switch feat\/b2b-sort/.test(p) && /\[done\] SN-1003/.test(p) && /SN-1004/.test(p) && /#612/.test(p)) || p;
});
t('open in Claude: in the ticket panel and the branch menu', function () {
    dvStage(); Dev.open(1001);
    var btn = !!document.querySelector('.dv-panel [data-act="claude-ticket"]');
    Dev.closePanel();
    Dev.branchMenu('feat/b2b-sort', document.querySelector('.dv-lane') || document.body);
    var inMenu = !!document.querySelector('.dv-pop [data-act="claude-branch"]');
    Dev.closePop();
    return (btn && inMenu) || 'panel button ' + btn + ', branch menu ' + inMenu;
});

t('open in Claude: the Claude Code link carries the prompt and the repo folder, encoded', function () {
    var u = Dev.claudeLink('Fix SN-1 & "more"\nline two', 'code', 'C:\\Users\\nick\\Github Repos\\speeksnet');
    if (u.indexOf('claude://code/new?q=') !== 0) return u;
    var q = decodeURIComponent(u.split('q=')[1].split('&')[0]);
    var f = decodeURIComponent(u.split('folder=')[1] || '');
    return (q === 'Fix SN-1 & "more"\nline two' && f === 'C:\\Users\\nick\\Github Repos\\speeksnet') || q + ' | ' + f;
});
t('open in Claude: the chat link has no folder; a long prompt is cut with a note to paste the full one', function () {
    var u = Dev.claudeLink('x', 'chat', 'C:\\repo');
    if (u !== 'claude://claude.ai/new?q=x') return u;
    var long = new Array(20001).join('a');
    var q = decodeURIComponent(Dev.claudeLink(long, 'chat', '').split('q=')[1]);
    return (q.length < 14000 && /full prompt is on your clipboard/.test(q)) || 'length ' + q.length;
});
t('open in Claude: the first time, it asks where to open (Claude Code by default) before going anywhere', function () {
    var had = Dev.claudePrefs();
    try { localStorage.removeItem('dv.claude.target'); } catch (_) {}
    dvStage();
    Dev.openInClaude(Dev.idx.byId.get(1001));
    var m = document.querySelector('.dv-claude-modal');
    var checked = m && m.querySelector('input[name="dvClaudeTarget"]:checked');
    Dev.closeModal();
    try { if (had.target) localStorage.setItem('dv.claude.target', had.target); } catch (_) {}
    return (m && checked && checked.value === 'code') || 'no settings dialog, or not defaulting to Claude Code';
});

// ---- the top bar -------------------------------------------------------------
t('history: the Live pill opens the Release history panel; it folds the old name+number split into one', function () {
    dvStage();
    if (!/v3\.12\.3/.test(document.getElementById('dvLivePill').textContent)) return 'pill ' + document.getElementById('dvLivePill').textContent;
    document.getElementById('dvLivePill').click();
    var p = document.querySelector('.dv-panel.dv-history');
    if (!p) return 'no history panel';
    var rels = Array.prototype.map.call(p.querySelectorAll('.dv-hrel'), function (r) { return r.querySelector('.dv-hrel-v').textContent + '|' + r.querySelector('.dv-hrel-n').textContent; });
    Dev.closePanel();
    if (document.querySelector('.dv-history')) return 'closing left it open';
    return rels.join(',') === 'v3.12.3|,v3.11.0|Main November Update' || 'releases ' + rels.join(',');
});
t('history: an update expands to its patch notes; a line opens the ticket, and closing it goes back to the history', function () {
    dvStage(); Dev.S.histOpen = null;
    Dev.openHistory();
    var hs = document.querySelectorAll('.dv-hrel-h');
    if (document.querySelector('.dv-history [data-open="573"]')) { Dev.closePanel(); return 'v3.11.0 open before it was asked'; }
    hs[1].click();
    var line = document.querySelector('.dv-history [data-open="573"]');
    if (!line) { Dev.closePanel(); return 'v3.11.0 did not expand to SN-573'; }
    if (!/Fixed/i.test(document.querySelector('.dv-history .dv-nsec').textContent)) { Dev.closePanel(); return 'notes not grouped'; }
    line.click();
    if (Dev.S.openId !== 573 || !document.querySelector('[data-act="hist-back"]')) { Dev.S.histBack = false; Dev.closePanel(); return 'ticket not opened with a way back'; }
    Dev.closePanel();
    var back = !!document.querySelector('.dv-history');
    Dev.closePanel();
    return back || 'closing the ticket did not return to the history';
});
t('history: copying an update gives its notes as text', function () {
    dvStage(); Dev.openHistory(); Dev.closePanel();
    var r = Dev.S.data.releases.filter(function (x) { return x.version === 'v3.11.0'; })[0];
    if (!r) return 'fixture has no v3.11.0';
    var txt = Dev.releaseText(r);
    return (/^What's new in v3\.11\.0 — Main November Update/.test(txt) && /- Customer Callback Fixes/.test(txt)) || 'text: ' + txt;
});
t('new ticket: the button sits on the Backlog, not the top bar; a test account gets none', function () {
    dvStage();
    var b = document.getElementById('dvNewBtn');
    if (!b || !b.closest('#dvBacklog')) return 'not on the Backlog';
    if (document.querySelector('.dv-top #dvNewBtn')) return 'still in the top bar';
    Dev.toggleBacklog(true);
    var rail = !!document.querySelector('#dvBacklog .dv-rail-new');
    Dev.toggleBacklog(false);
    try { localStorage.removeItem('dv.blc'); } catch (_) {}
    if (!rail) return 'no + on the collapsed rail';
    dvStage({ test: true });
    var none = !document.getElementById('dvNewBtn');
    dvStage();
    return none || 'shown to a test account';
});
t('backlog: a Submit a Ticket card says who sent it; a dev\'s own ticket does not', function () {
    dvStage();
    var idea = document.querySelector('.dv-card[data-id="1000"] .dv-card-from');
    var own = document.querySelector('.dv-card[data-id="1001"] .dv-card-from');
    var t = Dev.idx.byId.get(1000);
    if (!idea) return 'no "from" on the submitted ticket';
    if (own) return '"from" on a dev ticket';
    return (idea.textContent.indexOf(t.reporter_name) !== -1) || 'from: ' + idea.textContent;
});
t('delete: open and Won\'t do tickets can be deleted; pre-release and live ones can\'t; a test account can\'t', function () {
    dvStage();
    var can = function (id) { return Dev.canDelete(Dev.idx.byId.get(id)); };
    if (!can(1001) || !can(1003) || !can(66)) return 'an unshipped ticket cannot be deleted';
    if (can(568) || can(573)) return 'a shipped ticket can be deleted';
    Dev.open(573);
    var liveBtn = !!document.querySelector('.dv-panel [data-act="delete"]');
    Dev.open(1001);
    var openBtn = !!document.querySelector('.dv-panel [data-act="delete"]');
    Dev.closePanel();
    if (liveBtn || !openBtn) return 'panel delete button: live ' + liveBtn + ', open ' + openBtn;
    dvStage({ test: true });
    var t = !can(1001);
    dvStage();
    return t || 'a test account can delete';
});
var DELETE_DONE = (function () {
    dvStage();
    var sent = DV_SENT.length;
    var p = Dev.deleteTicket(Dev.idx.byId.get(1002));
    var yes = document.querySelector('.dv-confirm [data-yes]');
    if (yes) yes.click();
    return p.then(function () { return DV_SENT.slice(sent); });
})();
t('delete: a yes sends delete_ticket to github-webhook for that ticket', function () {
    return DELETE_DONE.then(function (sent) {
        var d = sent.filter(function (x) { return x.body && x.body.action === 'delete_ticket'; })[0];
        if (!d) return 'nothing sent: ' + JSON.stringify(sent.map(function (x) { return x.body; }));
        return (/github-webhook/.test(d.url) && d.body.id === 1002) || 'sent ' + d.url + ' ' + JSON.stringify(d.body);
    });
});

// ---- creating -----------------------------------------------------------------
t('new ticket: C opens it; Create sends the title and fields, Backlog by default', function () {
    dvStage();
    key('c');
    var title = document.getElementById('dvNewTitle');
    if (!title) return 'no form';
    title.value = 'A new thing';
    Dev.onClick({ target: document.querySelector('[data-act="new-create"]') });
    var b = last().body || {};
    Dev.closeModal();
    return (b.action === 'create' && b.title === 'A new thing' && b.branch === null && !!b.type && !('status' in b)) || 'sent ' + JSON.stringify(b);
});
t('new ticket: started from a branch menu, it is created on that branch', function () {
    dvStage();
    Dev.newTicket(BR);
    document.getElementById('dvNewTitle').value = 'On the branch';
    Dev.onClick({ target: document.querySelector('[data-act="new-create"]') });
    var b = last().body || {};
    Dev.closeModal();
    return (b.action === 'create' && b.branch === BR) || 'sent ' + JSON.stringify(b);
});
t('new branch: B opens it, previews the name, and sends start_branch with the open ticket', function () {
    dvStage(); Dev.open(1001); Dev.closePanel();
    Dev.newBranch([1001]);
    var slug = document.getElementById('dvBrSlug');
    if (!slug) return 'no form';
    slug.value = 'Low One Fix!'; slug.dispatchEvent(new Event('input'));
    if (document.getElementById('dvBrPreview').textContent !== 'fix/low-one-fix') return 'preview ' + document.getElementById('dvBrPreview').textContent;
    document.getElementById('dvBrGo').click();
    var b = last().body || {};
    Dev.closeModal();
    return (b.action === 'start_branch' && b.prefix === 'fix' && b.slug === 'low-one-fix' && b.ticket_ids[0] === 1001) || 'sent ' + JSON.stringify(b);
});
t('branch menu: GitHub, the PR, the checkout command; Delete only once merged and empty', function () {
    dvStage();
    Dev.branchMenu(BR, lane(BR).querySelector('[data-bmore]'));
    var open = document.querySelector('.dv-pop').textContent;
    Dev.closePop();
    if (!/Open on GitHub/.test(open) || !/Open PR #576/.test(open) || !/checkout command/.test(open)) return 'menu: ' + open;
    if (/Delete/.test(open)) return 'Delete offered on an unmerged branch';
    Dev.branchMenu('feat/projects-completion-signoff', lane('feat/projects-completion-signoff').querySelector('[data-bmore]'));
    var merged = document.querySelector('.dv-pop').textContent;
    Dev.closePop();
    return !/Delete/.test(merged) || 'Delete offered while a ticket is still on it';
});

// ---- the rest ------------------------------------------------------------------
t('escaping: what people typed is shown, not run', function () {
    dvStage();
    var c = document.querySelector('.dv-card[data-id="1004"] .dv-card-title');
    return (c.textContent === '<b>Expense</b> export' && !c.querySelector('b')) || 'title rendered as HTML';
});
t('hash: dev.html#SN-573 (the Submit a Ticket email link) opens that ticket', function () {
    dvStage();
    var was = location.hash;
    var set = function (h) { history.replaceState(null, '', location.pathname + location.search + h); };
    try {
        set('#SN-573'); Dev.openFromHash();
        if (Dev.S.openId !== 573) return 'opened ' + Dev.S.openId;
        Dev.closePanel(); set('#SN-99999'); Dev.openFromHash();
        return Dev.S.openId === null || 'opened a ticket that does not exist';
    } finally { set(was || ''); }
});
t('keys: ? opens the shortcuts; Esc closes the panel', function () {
    dvStage();
    key('?');
    var keys = !!document.querySelector('.dv-keys');
    Dev.closeModal();
    Dev.open(1001); key('Escape');
    return (keys && Dev.S.openId === null) || 'shortcuts ' + keys + ', open ' + Dev.S.openId;
});
t('history words: branch moves and ticks read as sentences', function () {
    var on = Dev.eventText({ kind: 'branch', to_value: 'feat/x' }), off = Dev.eventText({ kind: 'branch', from_value: 'feat/x', to_value: null }), d = Dev.eventText({ kind: 'branch_done', to_value: 'done' });
    return (/put it on/.test(on) && /took it off/.test(off) && /marked it done/.test(d)) || [on, off, d].join(' | ');
});

// ---- the Claude connector (dev-mcp, 0209) -------------------------------------
t('connector: your avatar opens a menu with "Claude connector"', function () {
    dvStage();
    Dev.onClick({ target: document.getElementById('dvMe') });
    var ok = !!optText(/Claude connector/);
    Dev.closePop();
    return ok || 'no Claude connector in the menu';
});
t('connector: lists your keys, and a new key is shown once with its setup line and claude.ai URL', function () {
    dvStage();
    Dev.connector();
    var m = document.querySelector('.dv-connector');
    if (!m) return 'no connector screen';
    if (last().body.action !== 'mcp_keys') return 'did not ask for the keys: ' + last().body.action;
    m.querySelector('#dvKeyLabel').value = 'Desk';
    m.querySelector('#dvKeyMake').click();
    var b = last().body;
    if (b.action !== 'mcp_key_create' || b.label !== 'Desk') return 'sent ' + JSON.stringify(b);
    return new Promise(function (res) { setTimeout(res, 0); }).then(function () {
        var txt = m.textContent;
        if (!/sndev_FAKEFAKEFAKEFAKEFAKEFAKE1234/.test(txt)) return 'key not shown';
        if (!/won't be shown again/.test(txt)) return 'no "shown once" warning';
        if (!/SetEnvironmentVariable\('SPEEKSNET_DEV_KEY', 'sndev_FAKE/.test(txt)) return 'no PowerShell line with the key in it';
        if (!/functions\/v1\/dev-mcp\/sndev_FAKE/.test(txt)) return 'no claude.ai URL';
        return /sndev_…1234/.test(m.querySelector('#dvConnKeys').textContent) || 'key list not redrawn';
    });
});
t('connector: a test account is told it can\'t have keys, and nothing is sent', function () {
    dvStage({ test: true });
    var sent = DV_SENT.length;
    Dev.connector();
    var m = document.querySelector('.dv-connector');
    var ok = m && /can't have keys/.test(m.textContent) && !m.querySelector('#dvKeyMake') && DV_SENT.length === sent;
    Dev.closeModal();
    return ok || 'test account got the key controls, or a request went out';
});

// ---- 2026-11-25: Nick's feedback -----------------------------------------------
t('priority: gone from cards, the panel and the new-ticket form', function () {
    dvStage();
    if (document.querySelector('.dv-card .dv-pri')) return 'a card still shows priority';
    Dev.open(1002);
    var panel = document.querySelector('.dv-panel').textContent;
    Dev.closePanel();
    if (/Priority/.test(panel)) return 'the panel still has Priority';
    Dev.newTicket();
    var chips = document.getElementById('dvNewProps').textContent;
    document.getElementById('dvNewTitle').value = 'No priority';
    Dev.onClick({ target: document.querySelector('[data-act="new-create"]') });
    var b = last().body || {};
    Dev.closeModal();
    if (/Normal|Urgent/.test(chips)) return 'the form still offers priority';
    return !('priority' in b) || 'create still sends priority';
});
t('branches: a branch started a moment ago (nothing committed) has a column, and isn\'t offered for tidying', function () {
    dvStage();
    if (laneNames().indexOf('chore/connector-test') < 0) return 'no column for the new branch';
    if (!/Nothing committed yet/.test(lane('chore/connector-test').textContent)) return 'does not say it is empty';
    return Dev.tidyBranches().every(function (b) { return b.name !== 'chore/connector-test'; }) || 'offered for tidying';
});
t('patch notes: a merge with no ticket is flagged; one covered by its branch or a linked PR is not', function () {
    dvStage();
    var flagged = Dev.untrackedMerges().map(function (p) { return p.pr_number; }).join(',');
    if (flagged !== '590') return 'flagged ' + flagged;
    var box = document.querySelector('.dv-needs');
    if (!box || !/B2B: Recycle Out modal/.test(box.textContent) || !/PR #590/.test(box.textContent)) return 'no "merged without a patch note" box';
    if (!document.querySelector('.dv-ready .warn')) return 'readiness does not mention it';
    return document.querySelector('#dvPre .dv-count').textContent === '3' || 'pre-release count ' + document.querySelector('#dvPre .dv-count').textContent;
});
t('patch notes: "Write the note" makes the ticket straight into the next update, on the merged branch', function () {
    dvStage();
    Dev.onClick({ target: document.querySelector('[data-note-pr="590"]') });
    var title = document.getElementById('dvNewTitle');
    if (!title || title.value !== 'B2B: Recycle Out modal') return 'not prefilled with the PR title';
    title.value = 'Recycle several lines at once';
    Dev.onClick({ target: document.querySelector('[data-act="new-create"]') });
    var b = last().body || {};
    Dev.closeModal();
    return (b.action === 'create' && b.prerelease === true && b.branch === 'feat/b2b-mass-recycle' && b.title === 'Recycle several lines at once') || 'sent ' + JSON.stringify(b);
});
t('patch notes: the card sums up by section, and a line rewords in place', function () {
    dvStage();
    var sums = Array.prototype.map.call(document.querySelectorAll('.dv-nsums span'), function (s) { return s.textContent; }).join(',');
    if (sums !== '1 improved,1 fixed') return 'sums ' + sums;
    Dev.onClick({ target: document.querySelector('[data-reword="568"]'), stopPropagation: function () {} });
    var input = document.getElementById('dvReword');
    if (!input) return 'no reword box';
    input.value = 'The box order cart adds up right';
    document.querySelector('[data-rw="save"]').click();
    var b = last().body || {};
    return (b.action === 'edit' && b.id === 568 && b.title === 'The box order cart adds up right') || 'sent ' + JSON.stringify(b);
});
t('patch notes: copy as text reads like the note', function () {
    dvStage();
    var txt = Dev.notesText();
    return /^What's new in v3\.13\.0 — Main December Update\n\nImproved\n- Submit an Idea moved to SPEEKSNET\n\nFixed\n- Fix box order tool cart$/.test(txt) || JSON.stringify(txt);
});
t('backlog: collapses to a rail that still takes a dropped card, and comes back', function () {
    dvStage();
    try { localStorage.removeItem('dv.blc'); } catch (_) {}
    Dev.toggleBacklog(true);
    var rail = document.querySelector('#dvBacklog .dv-rail');
    if (!rail || !rail.classList.contains('dv-drop') || rail.getAttribute('data-zone') !== 'backlog') { Dev.toggleBacklog(false); return 'no rail drop zone'; }
    if (!document.getElementById('dvPipe').classList.contains('dv-blc')) { Dev.toggleBacklog(false); return 'pipe not marked collapsed'; }
    Dev.onClick({ target: rail });
    var back = !!document.querySelector('#dvBacklog .dv-card') && !Dev.layout.collapsed;
    try { localStorage.removeItem('dv.blc'); } catch (_) {}
    return back || 'did not expand';
});

// ---- 2026-12-01: the launch review's polish ------------------------------------
// A refresh (realtime, coming back to the tab, any save) redraws the panel; what
// was being typed used to go with it. renderPanel is what load() → renderAll calls.
function typeInto(id, v) { var el = document.getElementById(id); el.value = v; Dev.onInput({ target: el }); return el; }
t('typing: a half-written comment survives a redraw, keeps the focus, and waits per ticket', function () {
    dvStage(); Dev.open(1003);
    var ta = typeInto('dvComposer', 'half a thought');
    ta.focus();
    Dev.renderPanel();
    var now = document.getElementById('dvComposer');
    if (now === ta) return 'the panel was not redrawn';
    if (now.value !== 'half a thought') return 'composer after a redraw: ' + JSON.stringify(now.value);
    if (document.activeElement !== now) return 'focus lost to ' + (document.activeElement && document.activeElement.id);
    Dev.open(1001);
    if (document.getElementById('dvComposer').value) return 'another ticket shows the draft';
    Dev.open(1003);
    var back = document.getElementById('dvComposer').value;
    Dev.closePanel();
    return back === 'half a thought' || 'draft gone after switching tickets: ' + JSON.stringify(back);
});
t('typing: a description being edited survives a redraw', function () {
    dvStage(); Dev.open(1003);
    Dev.onClick({ target: document.querySelector('[data-act="desc-edit"]') });
    typeInto('dvDescEdit', 'What is wrong, rewritten');
    Dev.renderPanel();
    var v = (document.getElementById('dvDescEdit') || {}).value;
    Dev.onClick({ target: document.querySelector('[data-act="desc-cancel"]') });
    if (v !== 'What is wrong, rewritten') return 'after a redraw: ' + JSON.stringify(v);
    Dev.onClick({ target: document.querySelector('[data-act="desc-edit"]') });
    var fresh = document.getElementById('dvDescEdit').value;
    Dev.closePanel();
    return fresh === 'What is wrong.' || 'Cancel kept the edit: ' + JSON.stringify(fresh);
});
t('typing: a comment being edited survives a redraw', function () {
    dvStage(); Dev.open(1003);
    Dev.onClick({ target: document.querySelector('[data-act="comment-edit"][data-cid="10"]') });
    typeInto('dvCommentEdit', 'Mine to fix, today.');
    Dev.renderPanel();
    var v = (document.getElementById('dvCommentEdit') || {}).value;
    Dev.closePanel();
    return v === 'Mine to fix, today.' || 'after a redraw: ' + JSON.stringify(v);
});
t('typing: the title mid-edit survives a redraw, and the swap does not save it', function () {
    dvStage(); Dev.open(1003);
    var h = document.getElementById('dvTitle');
    h.focus();
    h.textContent = 'Sort the B2B list by brand and model';
    var sent = DV_SENT.length;
    Dev.renderPanel();
    var now = document.getElementById('dvTitle');
    var ok = now !== h && now.textContent === 'Sort the B2B list by brand and model' && document.activeElement === now;
    var saved = DV_SENT.slice(sent).some(function (x) { return x.body && x.body.action === 'edit'; });
    now.textContent = Dev.idx.byId.get(1003).title;
    Dev.closePanel();
    if (saved) return 'the redraw saved the half-typed title';
    return ok || 'title after a redraw: ' + JSON.stringify(now.textContent) + ', focused ' + (document.activeElement === now);
});
t('typing: a sent comment clears its draft', function () {
    dvStage(); Dev.open(1004);
    typeInto('dvComposer', 'Shipping this today');
    var sent = DV_SENT.length;
    Dev.onClick({ target: document.querySelector('[data-act="comment"]') });
    return new Promise(function (res) { setTimeout(res, 30); }).then(function () {
        var c = DV_SENT.slice(sent).filter(function (x) { return x.body && x.body.action === 'comment'; })[0];
        var left = Dev.S.typed.comment.get(1004);
        Dev.closePanel();
        if (!c || c.body.body !== 'Shipping this today') return 'sent ' + JSON.stringify(c && c.body);
        return !left || 'draft still held: ' + left;
    });
});
var CONFIRM_ENTER = (function () {
    dvStage();
    var sent = DV_SENT.length;
    var p = Dev.deleteTicket(Dev.idx.byId.get(1001));
    var dlg = document.querySelector('.dv-confirm');
    var no = dlg && dlg.querySelector('[data-no]');
    var startsOnCancel = document.activeElement === no;
    // Enter with Cancel focused: the keydown must not say yes (its click is Cancel's own).
    // (Matched on 1001: DELETE_DONE's own delete of 1002 is sent after this runs.)
    var e = new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true });
    if (no) no.dispatchEvent(e);
    var stillOpen = !!document.querySelector('.dv-confirm');
    if (no) no.click();
    return p.then(function () {
        return { startsOnCancel: startsOnCancel, stillOpen: stillOpen,
            deleted: DV_SENT.slice(sent).some(function (x) { return x.body && x.body.action === 'delete_ticket' && x.body.id === 1001; }) };
    });
})();
t('delete: the dialog opens on Cancel, and Enter there keeps the ticket', function () {
    return CONFIRM_ENTER.then(function (r) {
        if (!r.startsOnCancel) return 'the dialog did not open on Cancel';
        if (r.deleted) return 'Enter on Cancel deleted the ticket';
        return r.stillOpen || 'Enter on Cancel closed the dialog as a yes';
    });
});
t('new ticket: closed without creating, the words are kept for next time, and it says so', function () {
    dvStage();
    Dev.newTicket();
    typeInto('dvNewTitle', 'Half a ticket');
    typeInto('dvNewDesc', 'Some of the why');
    Dev.closeModal();
    var said = Array.prototype.some.call(document.querySelectorAll('.dv-toast'), function (x) { return /Draft kept/.test(x.textContent); });
    Dev.newTicket();
    var t1 = document.getElementById('dvNewTitle').value, d1 = document.getElementById('dvNewDesc').value;
    Dev.onClick({ target: document.querySelector('[data-note-pr="590"]') });
    var prTitle = document.getElementById('dvNewTitle').value;
    Dev.closeModal();
    if (!said) return 'no "Draft kept" toast';
    if (t1 !== 'Half a ticket' || d1 !== 'Some of the why') return 'reopened with ' + JSON.stringify([t1, d1]);
    return prTitle === 'B2B: Recycle Out modal' || 'a PR patch note picked up the draft: ' + prTitle;
});
t('new ticket: creating clears the kept draft', function () {
    dvStage();
    Dev.newTicket();
    typeInto('dvNewTitle', 'Made for real');
    Dev.onClick({ target: document.querySelector('[data-act="new-create"]') });
    return new Promise(function (res) { setTimeout(res, 30); }).then(function () {
        Dev.closeModal();
        Dev.newTicket();
        var v = document.getElementById('dvNewTitle').value;
        Dev.closeModal();
        return v === '' || 'the next New Ticket opened with ' + JSON.stringify(v);
    });
});
t('toast: a × puts it away at once', function () {
    Dev.toast('Something to dismiss');
    var all = document.querySelectorAll('.dv-toast');
    var el = all[all.length - 1];
    var x = el && el.querySelector('.dv-toast-x');
    if (!x) return 'no × on the toast';
    x.click();
    return !el.isConnected || 'still there after ×';
});
t('priority: no priority code left in the suite', function () {
    return typeof Dev.priIcon === 'undefined' || 'priIcon is still exported';
});

// ---- 2026-12-01: the pre-ship audit ---------------------------------------------
t('M6 branches: a PR closed unmerged (ahead 0) keeps its column and is not offered for deleting', function () {
    dvStage();
    Dev.S.data.branches.push({ name: 'feat/closed-unmerged', kind: 'untracked', ahead: 0, behind: 0, merged: true, pr_number: 9, pr_state: 'closed', last_commit_at: new Date().toISOString() });
    var inLanes = Dev.lanes().some(function (b) { return b.name === 'feat/closed-unmerged'; });
    var tidy = Dev.tidyBranches().some(function (b) { return b.name === 'feat/closed-unmerged'; });
    Dev.renderBoard();
    var badge = lane('feat/closed-unmerged') && /Merged/.test(lane('feat/closed-unmerged').querySelector('.dv-lane-m').textContent);
    if (!inLanes) return 'hidden from the board';
    if (tidy) return 'offered for deleting';
    return !badge || 'badged Merged';
});
var STORES_RUN = (function () {
    dvStage();
    var sent = DV_SENT.length;
    var tick = function (id, store) {
        Dev.open(id);
        Dev.pickFor(Dev.idx.byId.get(id), 'stores', document.querySelector('.dv-prop[data-pick="stores"]'));
        var opt = Array.prototype.filter.call(document.querySelectorAll('.dv-pop .dv-opt'), function (o) { return o.textContent.trim() === store; })[0];
        if (opt) opt.click();
        Dev.closePop();
    };
    tick(1001, 'OVL');
    tick(1002, 'LEE');   // inside A's 600 ms: used to cancel A's save
    return new Promise(function (res) { setTimeout(res, 800); }).then(function () {
        Dev.closePanel();
        return DV_SENT.slice(sent).filter(function (x) { return x.body && x.body.action === 'edit' && 'stores' in x.body; }).map(function (x) { return x.body; });
    });
})();
t('M4 stores: ticking two tickets in quick succession saves both', function () {
    return STORES_RUN.then(function (edits) {
        var a = edits.filter(function (b) { return b.id === 1001; })[0], b = edits.filter(function (b) { return b.id === 1002; })[0];
        if (!a) return "ticket A's save was dropped: " + JSON.stringify(edits);
        if (!b) return "ticket B's save is missing: " + JSON.stringify(edits);
        return (a.stores.join() === 'OVL' && b.stores.join() === 'LEE') || JSON.stringify(edits);
    });
});
var STORES_FAIL = STORES_RUN.then(function () {
    dvStage();
    var t1 = Dev.idx.byId.get(1001);
    t1.stores = ['WSP'];
    Dev.open(1001);
    Dev.pickFor(t1, 'stores', document.querySelector('.dv-prop[data-pick="stores"]'));
    var opt = Array.prototype.filter.call(document.querySelectorAll('.dv-pop .dv-opt'), function (o) { return o.textContent.trim() === 'BAL'; })[0];
    if (opt) opt.click();
    Dev.closePop();
    DV_FAIL = true;
    return new Promise(function (res) { setTimeout(res, 800); }).then(function () {
        DV_FAIL = false;
        Dev.closePanel();
        return (t1.stores || []).join();
    });
});
t('M4 stores: a refused save puts back the stores from before, not the half-picked list', function () {
    return STORES_FAIL.then(function (now) { return now === 'WSP' || 'after the refusal: ' + now; });
});
t('P1 Open in Claude: the toast says "clipboard" once', function () {
    dvStage(); Dev.open(1003);
    var had = null;
    try { had = localStorage.getItem('dv.claude.target'); localStorage.setItem('dv.claude.target', 'copy'); } catch (_) {}
    var orig = navigator.clipboard;
    Object.defineProperty(navigator, 'clipboard', { value: { writeText: function () { return Promise.resolve(); } }, configurable: true });
    Dev.openInClaude(Dev.idx.byId.get(1003));
    return new Promise(function (res) { setTimeout(res, 30); }).then(function () {
        Object.defineProperty(navigator, 'clipboard', { value: orig, configurable: true });
        try { if (had == null) localStorage.removeItem('dv.claude.target'); else localStorage.setItem('dv.claude.target', had); } catch (_) {}
        Dev.closePanel();
        // Other tests' async saves toast too, so find this one by its words.
        var mine = Array.prototype.filter.call(document.querySelectorAll('.dv-toast'), function (x) { return /Prompt copied/.test(x.textContent); });
        var txt = mine.length ? mine[mine.length - 1].textContent : '';
        if (!txt) return 'no "Prompt copied" toast';
        return (txt.match(/clipboard/g) || []).length <= 1 || 'reads: ' + txt;
    });
});
t('P2 new ticket: a double Ctrl+Enter creates one ticket', function () {
    dvStage();
    Dev.newTicket();
    var title = typeInto('dvNewTitle', 'Only once please');
    var sent = DV_SENT.length;
    var ce = function () { title.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', ctrlKey: true, bubbles: true, cancelable: true })); };
    ce(); ce();
    var n = DV_SENT.slice(sent).filter(function (x) { return x.body && x.body.action === 'create' && x.body.title === 'Only once please'; }).length;
    Dev.closeModal();
    return n === 1 || n + ' creates sent';
});
t('P3 next update: typing its title updates the patch-notes card as well', function () {
    dvStage();
    var input = document.getElementById('dvNextTitle');
    input.focus();
    input.value = 'Pipeline Polish';
    Dev.onInput({ target: input });
    var card = document.querySelector('.dv-ncard-t');
    var still = document.activeElement && document.activeElement.id === 'dvNextTitle';
    Dev.S.titleDraft = null;
    if (!card || card.textContent !== 'Pipeline Polish') return 'card title: ' + (card && card.textContent);
    return still || 'the title box lost the focus';
});
t('P4 search: Esc clears the Release history filter too', function () {
    dvStage();
    Dev.openHistory();
    var s = document.getElementById('dvSearch');
    s.value = 'zzzz';
    s.dispatchEvent(new Event('input', { bubbles: true }));
    var filtered = /matching/.test(document.querySelector('.dv-history').textContent);
    s.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
    var after = /matching/.test(document.querySelector('.dv-history').textContent);
    Dev.closePanel();
    if (!filtered) return 'the search did not filter the history';
    return !after || 'still filtered after Esc';
});
t('P5 keyboard: Enter or Space on a patch-notes line opens its ticket', function () {
    dvStage();
    var note = document.querySelector('#dvPre .dv-note[data-open]');
    if (!note) return 'no note line';
    key('Enter', note);
    var a = Dev.S.openId === Number(note.dataset.open);
    Dev.closePanel();
    note = document.querySelector('#dvPre .dv-note[data-open]');
    key(' ', note);
    var b = Dev.S.openId === Number(note.dataset.open);
    Dev.closePanel();
    return (a && b) || 'Enter ' + a + ', Space ' + b;
});
t('P5 keyboard: Esc cancels a comment edit', function () {
    dvStage(); Dev.open(1003);
    Dev.onClick({ target: document.querySelector('[data-act="comment-edit"][data-cid="10"]') });
    var ta = document.getElementById('dvCommentEdit');
    key('Escape', ta);
    var gone = !document.getElementById('dvCommentEdit') && Dev.S.editingComment == null;
    Dev.closePanel();
    return gone || 'still editing';
});
t('P6 branch menu: a name with # ? % is encoded in its GitHub links', function () {
    dvStage();
    Dev.branchMenu('feat/a#b?c%d', document.getElementById('dvLanes'));
    var hrefs = Array.prototype.map.call(document.querySelectorAll('.dv-pop a.dv-opt'), function (a) { return a.getAttribute('href'); });
    Dev.closePop();
    var tree = hrefs.filter(function (h) { return /\/tree\//.test(h); })[0] || '';
    if (!/\/tree\/feat\/a%23b%3Fc%25d$/.test(tree)) return 'tree link: ' + tree;
    var cmp = hrefs.filter(function (h) { return /\/compare\//.test(h); })[0] || '';
    return /pre-release\.\.\.feat\/a%23b%3Fc%25d\?expand=1$/.test(cmp) || 'compare link: ' + cmp;
});

// ============================================================================
// MERGE INTO PRE-RELEASE (SN-1005, Nick 2026-12-01: "I should have a button to
// do that if i want"). The connector's two steps — preview, then the exact
// confirm phrase — behind a button, through the same github-webhook action.
// Merging SHIPS, so: offered only where there's something to merge and only to
// a real account; opens on Cancel; Enter presses only the focused button; a
// blocker turns the merge off; the confirm is sent once, with the phrase the
// preview returned and nothing else.
// ============================================================================
t('merge: a Merge button on a branch with work on it — not on a merged one, not for a test account', function () {
    dvStage();
    if (!lane('feat/b2b-sort') || !lane('feat/b2b-sort').querySelector('[data-bmerge="feat/b2b-sort"]')) return 'no Merge on feat/b2b-sort (2 ahead, PR open)';
    if (!lane(BR).querySelector('[data-bmerge]')) return 'no Merge on ' + BR + ' (17 ahead)';
    var merged = lane('feat/projects-completion-signoff');
    if (!merged) return 'the merged branch with a ticket on it has no column';
    if (merged.querySelector('[data-bmerge]')) return 'Merge offered on a branch whose PR already merged';
    dvStage({ test: true });
    var any = document.querySelectorAll('[data-bmerge]').length;
    dvStage();
    return !any || 'a test account was offered Merge ' + any + ' times';
});
t('merge: the branch menu offers it on the same terms, and never for main or pre-release', function () {
    dvStage();
    Dev.branchMenu('feat/b2b-sort', document.getElementById('dvLanes'));
    var on = !!optText(/Merge into pre-release/);
    Dev.closePop();
    Dev.branchMenu('feat/projects-completion-signoff', document.getElementById('dvLanes'));
    var off = !optText(/Merge into pre-release/);
    Dev.closePop();
    if (!on) return 'not in feat/b2b-sort\'s menu';
    if (!off) return 'offered for a merged branch';
    var base = ['main', 'pre-release'].filter(function (n) { return Dev.canMerge({ name: n, kind: 'base', ahead: 6, behind: 0 }); });
    return !base.length || 'canMerge says yes to ' + base.join(', ');
});
var MERGE_RUN = (function () {
    var tick = function (ms) { return new Promise(function (r) { setTimeout(r, ms || 0); }); };
    var sent = function (from) { return DV_SENT.slice(from).filter(function (x) { return x.body && x.body.action === 'merge_branch'; }).map(function (x) { return x.body; }); };
    var dlg = function () { return document.querySelector('.dv-merge'); };
    var R = {};
    // After every other check's own async tail: these restage the board.
    return tick(150).then(async function () {
        // A. The preview, then Cancel.
        dvStage();
        var from = DV_SENT.length;
        Dev.onClick({ target: lane('feat/b2b-sort').querySelector('[data-bmerge]'), stopPropagation: function () {} });
        var d = dlg();
        R.aOpen = !!d;
        if (!d) return R;
        var yes = d.querySelector('[data-yes]'), no = d.querySelector('[data-no]');
        R.aFocusCancel = document.activeElement === no;
        R.aOffWhileChecking = yes.disabled && /Checking the branch/.test(d.textContent);
        await tick();
        R.aPreview = sent(from);
        R.aText = d.textContent;
        R.aEscaped = !d.querySelector('.dv-merge-ships b') && !d.querySelector('img');
        R.aOn = !yes.disabled;
        R.aLabel = yes.textContent;
        R.aStillCancel = document.activeElement === no;
        no.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
        var h = d.querySelector('h2');
        var ev = new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true });
        h.dispatchEvent(ev);
        R.aEnterElsewhereStopped = ev.defaultPrevented;
        R.aOpenAfterEnter = !!dlg();
        no.click();
        R.aClosed = !dlg();
        await tick();
        R.aNoConfirm = !sent(from).some(function (b) { return b.confirm; });

        // B. A blocker: the merge is off, and pressing it sends nothing.
        dvStage();
        DV_MERGE = function (b) { return Promise.resolve(dvPreview({ blockers: ['0192 is already used in the database by 0192_dev_github_sync'] })); };
        from = DV_SENT.length;
        Dev.mergeBranch('feat/b2b-sort');
        await tick();
        d = dlg(); yes = d.querySelector('[data-yes]');
        R.bOff = yes.disabled;
        R.bSays = /can't be merged until the blockers are fixed/.test(d.textContent) && /0192 is already used/.test(d.textContent);
        yes.disabled = false; yes.click();   // forced on: a blocked preview still sends no confirm
        await tick();
        R.bConfirms = sent(from).filter(function (b) { return b.confirm; }).length;
        Dev.closeModal();

        // C. The merge: once, with the preview's own phrase; then the board.
        dvStage();
        DV_MERGE = function (b) { return Promise.resolve(b.confirm ? { success: true, merged: b.branch, pr: 612, url: 'https://github.com/x/pull/612' } : dvPreview()); };
        from = DV_SENT.length;
        Dev.mergeBranch('feat/b2b-sort');
        await tick();
        d = dlg(); yes = d.querySelector('[data-yes]'); no = d.querySelector('[data-no]');
        yes.click(); yes.click();
        R.cBusy = yes.textContent === 'Merging…' && no.disabled;
        await tick();
        R.cConfirms = sent(from).filter(function (b) { return b.confirm; }).map(function (b) { return b.confirm + ' @' + b.branch; });
        R.cClosed = !dlg();
        R.cLanded = Dev.S.landed.has(1003) && Dev.S.landed.has(1004);
        R.cToast = document.getElementById('dvToasts').textContent;

        // D. GitHub refuses the merge: said in the dialog, merge stays off.
        dvStage();
        DV_MERGE = function (b) { return b.confirm ? Promise.reject(new Error('GitHub refused: the branch moved since the preview — preview it again.')) : Promise.resolve(dvPreview()); };
        Dev.mergeBranch('feat/b2b-sort');
        await tick();
        d = dlg(); yes = d.querySelector('[data-yes]'); no = d.querySelector('[data-no]');
        yes.click();
        await tick();
        R.dOpen = !!dlg();
        R.dSays = /Not merged — GitHub refused/.test(d.textContent);
        R.dOff = yes.disabled && !no.disabled && document.activeElement === no;
        R.dLanded = Dev.S.landed.size;
        Dev.closeModal();

        // E. The preview itself is refused (nothing to merge, no permission …).
        dvStage();
        DV_MERGE = function () { return Promise.reject(new Error('feat/b2b-sort has nothing that isn\'t already on pre-release.')); };
        Dev.mergeBranch('feat/b2b-sort');
        await tick();
        d = dlg(); yes = d.querySelector('[data-yes]');
        R.eSays = /nothing that isn't already on pre-release/.test(d.textContent);
        R.eOff = yes.disabled;
        Dev.closeModal();
        DV_MERGE = function (b) { return Promise.resolve(b.confirm ? { success: true } : dvPreview()); };
        return R;
    });
})();
t('merge: opens on Cancel, checking — the merge is off until GitHub has answered', function () {
    return MERGE_RUN.then(function (R) {
        if (!R.aOpen) return 'no dialog';
        if (!R.aFocusCancel) return 'did not open on Cancel';
        return R.aOffWhileChecking || 'Merge was on (or no "Checking") before the preview came back';
    });
});
t('merge: the preview is one call with no confirm, and says what ships, where, and what to watch', function () {
    return MERGE_RUN.then(function (R) {
        if (!R.aPreview || R.aPreview.length !== 1) return 'preview calls: ' + JSON.stringify(R.aPreview);
        var p = R.aPreview[0];
        if (p.confirm || p.branch !== 'feat/b2b-sort') return 'preview sent ' + JSON.stringify(p);
        var need = ['Merging ships it', 'v3.13.0', 'SN-1003 Sort the B2B list by brand', 'SN-1004 <b>Expense</b> export', 'PR #612', 'Deploy the notify function', '3 behind'];
        var miss = need.filter(function (s) { return R.aText.indexOf(s) < 0; });
        if (miss.length) return 'missing: ' + miss.join(' | ');
        return R.aEscaped || 'a title or warning was drawn as HTML';
    });
});
t('merge: once checked, Merge names the version, and the focus stays on Cancel', function () {
    return MERGE_RUN.then(function (R) {
        if (!R.aOn) return 'Merge still off with a clean preview';
        if (!/Merge and ship in v3\.13\.0/.test(R.aLabel)) return 'button reads ' + JSON.stringify(R.aLabel);
        return R.aStillCancel || 'the preview moved the focus off Cancel';
    });
});
t('merge: Enter merges nothing — not on Cancel, not elsewhere in the dialog — and Cancel sends no confirm', function () {
    return MERGE_RUN.then(function (R) {
        if (!R.aOpenAfterEnter) return 'Enter closed the dialog';
        if (!R.aEnterElsewhereStopped) return 'Enter off a button was not stopped';
        if (!R.aClosed) return 'Cancel left it open';
        return R.aNoConfirm || 'a confirm was sent';
    });
});
t('merge: a blocker turns the merge off and says why', function () {
    return MERGE_RUN.then(function (R) {
        if (!R.bOff) return 'Merge on with a blocker';
        return R.bSays || 'the blocker or the "can\'t be merged" line is missing';
    });
});
t('merge: forced on anyway, a blocked preview still sends no confirm', function () {
    return MERGE_RUN.then(function (R) { return R.bConfirms === 0 || R.bConfirms + ' confirm(s) sent'; });
});
t('merge: the confirm goes once, with the preview\'s exact phrase, then closes and lands the tickets', function () {
    return MERGE_RUN.then(function (R) {
        if (!R.cBusy) return 'no "Merging…" with Cancel locked while it ran';
        if (JSON.stringify(R.cConfirms) !== JSON.stringify(['merge feat/b2b-sort into pre-release @feat/b2b-sort'])) return 'confirms: ' + JSON.stringify(R.cConfirms);
        if (!R.cClosed) return 'dialog still open';
        if (!R.cLanded) return 'SN-1003 / SN-1004 not marked as landed';
        return /Merged feat\/b2b-sort — SN-1003, SN-1004 ship in v3\.13\.0/.test(R.cToast) || 'toast: ' + R.cToast;
    });
});
t('merge: refused by GitHub, the dialog stays, says so, and keeps the merge off', function () {
    return MERGE_RUN.then(function (R) {
        if (!R.dOpen) return 'dialog closed';
        if (!R.dSays) return 'no "Not merged — …"';
        if (!R.dOff) return 'Merge back on, Cancel locked, or the focus left Cancel';
        return R.dLanded === 0 || 'tickets marked as landed';
    });
});
t('merge: a refused preview is said in the dialog, with the merge off', function () {
    return MERGE_RUN.then(function (R) { return (R.eSays && R.eOff) || 'says ' + R.eSays + ', off ' + R.eOff; });
});

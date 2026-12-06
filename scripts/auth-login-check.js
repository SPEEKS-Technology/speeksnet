// SIGN-IN — behaviour checks for speeks.js "SIGN-IN AND THE ROSTER"
// (2026-12-05 security review).
//
//   powershell -File scripts/browser-check.ps1 auth-login-check.js
//
// The PIN is now checked by the auth function and the roster arrives without
// pins; these guard the browser's half: what it sends, what it caches (never a
// pin), what the PIN pad says on a wrong PIN or a lockout, and the LEGACY
// FALLBACK for the window while the old function is still deployed.
// The function's own rules are in supabase/functions/auth/index.ts.

// One fake server for the whole file — async tests run side by side, so the
// answer is chosen by the PIN in the body, not by a per-test switch.
var SENT = [];
var UPLOADS = [];
var LEGACY_ROSTER = { users: [{ name: 'Legacy Person', pin: '9999', store: 'OVL', role: 'manager' }], test_users: [] };
window.fetch = function (url, init) {
    var method = String((init && init.method) || 'GET').toUpperCase();
    var reply = function (status, body) {
        return Promise.resolve(new Response(JSON.stringify(body), { status: status, headers: { 'Content-Type': 'application/json' } }));
    };
    if (String(url).indexOf('/file-upload') !== -1) {
        UPLOADS.push({ url: String(url), headers: init.headers, body: init.body });
        return reply(200, { url: 'x', path: 'y' });
    }
    if (String(url).indexOf('/auth') === -1) return Promise.reject(new Error('unexpected ' + url));
    if (method === 'GET') return reply(200, LEGACY_ROSTER);   // the old function's open read
    var b = {};
    try { b = JSON.parse(init.body); } catch (e) {}
    SENT.push({ ct: init.headers && init.headers['Content-Type'], body: b, url: String(url) });
    if (b.pin === '9999') return reply(400, { error: 'Expected array' });           // old function
    if (b.pin === '3333') return reply(429, { error: 'Too many wrong PINs from this location. Try again in 15 minutes.' });
    if (b.pin !== '1111') return reply(401, { error: 'Incorrect PIN.' });
    if (b.action === 'login') return reply(200, { user: { name: 'Ethan', store: 'CORP', role: 'District Manager', onboarded_at: null, is_test: false } });
    if (b.action === 'roster') return reply(200, { users: [{ name: 'Ethan', pin: '1111', store: 'CORP', role: 'District Manager' }], test_users: [{ name: 'T', pin: '0001', is_test: true }], can_manage: true });
    if (b.action === 'save') return reply(200, { success: true });
    return reply(400, { error: 'Unknown action' });
};

t('login sends the PIN in a text/plain POST body, never the URL', function () {
    return _authCall('login', { pin: '1111' }).then(function (r) {
        var s = SENT.filter(function (x) { return x.body.action === 'login' && x.body.pin === '1111'; })[0];
        if (!s) return 'no login POST was sent';
        if (s.ct !== 'text/plain;charset=utf-8') return 'content type ' + s.ct + ' would trigger a preflight';
        if (s.url.indexOf('1111') !== -1) return 'PIN is in the URL';
        if (!r.ok || !r.data.user || r.data.user.name !== 'Ethan') return 'login answer not read: ' + JSON.stringify(r);
        return true;
    });
});

t('a wrong PIN is a plain 401, not legacy', function () {
    return _authCall('login', { pin: '2222' }).then(function (r) {
        return (!r.legacy && r.status === 401) || JSON.stringify(r);
    });
});

t('the old function (400 Expected array) is reported as legacy', function () {
    return _authCall('login', { pin: '9999' }).then(function (r) {
        return r.legacy === true || JSON.stringify(r);
    });
});

t('_authStripPins removes every pin and drops test_users', function () {
    var out = _authStripPins({ users: [{ name: 'A', pin: '1' }, { name: 'B', pin: '2', store: 'OVL' }], test_users: [{ pin: '0' }] });
    if (JSON.stringify(out).indexOf('pin') !== -1) return 'a pin survived: ' + JSON.stringify(out);
    if (out.users.length !== 2 || out.users[1].store !== 'OVL') return 'other fields lost: ' + JSON.stringify(out);
    return true;
});

// One test, run in order, because both halves move the same sessionStorage PIN.
t('the roster cache never holds a pin — new function and legacy', function () {
    var before = sessionStorage.getItem('speeksUserPin');
    var restore = function (v) { if (before === null) sessionStorage.removeItem('speeksUserPin'); else sessionStorage.setItem('speeksUserPin', before); return v; };
    sessionStorage.setItem('speeksUserPin', '1111');
    return _authFetchRoster().then(function (full) {
        if (!full || !full.can_manage || full.users[0].pin !== '1111') return 'manager did not get the full roster back: ' + JSON.stringify(full);
        var c = localStorage.getItem('speeksAuthCache') || '';
        if (c.indexOf('"pin"') !== -1) return 'cache holds a pin (new function): ' + c;
        if (c.indexOf('Ethan') === -1) return 'cache not written: ' + c;
        sessionStorage.setItem('speeksUserPin', '9999');
        return _authFetchRoster().then(function (legacy) {
            if (!legacy || legacy.users[0].name !== 'Legacy Person') return 'legacy roster not read: ' + JSON.stringify(legacy);
            var c2 = localStorage.getItem('speeksAuthCache') || '';
            if (c2.indexOf('"pin"') !== -1) return 'cache holds a pin (legacy): ' + c2;
            return true;
        });
    }).then(restore, function (e) { restore(); return String(e); });
});

t('no PIN in the session → no roster request at all', function () {
    var before = sessionStorage.getItem('speeksUserPin');
    sessionStorage.removeItem('speeksUserPin');
    var p = _authFetchRoster();
    if (before !== null) sessionStorage.setItem('speeksUserPin', before);
    return p.then(function (r) {
        if (r !== null) return 'expected null, got ' + JSON.stringify(r);
        // Other tests send at the same time, so look for the bad request itself.
        var bad = SENT.some(function (x) { return x.body.action === 'roster' && !x.body.pin; });
        return !bad || 'a roster request went out without a PIN';
    });
});

// The PIN pad. Only the failure paths: a success runs the whole page init.
function pinPad(value) {
    ['pinInput', 'pinError', 'unlockBtn'].forEach(function (id) {
        var old = document.getElementById(id); if (old) old.remove();
    });
    var i = document.createElement('input'); i.id = 'pinInput'; i.value = value;
    var e = document.createElement('div'); e.id = 'pinError'; e.style.display = 'none';
    var b = document.createElement('button'); b.id = 'unlockBtn';
    document.body.append(i, e, b);
    return e;
}

// Run one after the other: both use the same three elements.
t('PIN pad: wrong PIN says Incorrect PIN; a lockout says to wait', function () {
    var unlockedBefore = sessionStorage.getItem('speeksUnlocked');
    var err = pinPad('2222');
    return checkPIN().then(function () {
        if (err.style.display !== 'block' || !/Incorrect PIN/.test(err.innerText)) return 'wrong PIN showed: "' + err.innerText + '" (' + err.style.display + ')';
        if (sessionStorage.getItem('speeksUnlocked') !== unlockedBefore) return 'a wrong PIN unlocked the session';
        var err2 = pinPad('3333');
        return checkPIN().then(function () {
            if (!/Too many wrong PINs/.test(err2.innerText)) return 'lockout showed: "' + err2.innerText + '"';
            return true;
        });
    });
});

// Uploads (file-upload function, migration 0231): the PIN goes with the file,
// the anon key doesn't, and no call site still writes to Storage directly.
t('_storageUpload sends the PIN, bucket and name to file-upload — not Storage', function () {
    var file = new File(['x'], 'a.jpg', { type: 'image/jpeg' });
    var before = sessionStorage.getItem('speeksUserPin');
    sessionStorage.setItem('speeksUserPin', '4321');
    var p = _storageUpload('audit-photos', '123_a.jpg', file);
    if (before === null) sessionStorage.removeItem('speeksUserPin'); else sessionStorage.setItem('speeksUserPin', before);
    return p.then(function (res) {
        var u = UPLOADS.filter(function (x) { return x.headers['x-path'] === '123_a.jpg'; })[0];
        if (!res.ok || !u) return 'upload did not reach file-upload';
        if (u.headers['x-user-pin'] !== '4321') return 'PIN header was ' + u.headers['x-user-pin'];
        if (u.headers['x-bucket'] !== 'audit-photos') return 'bucket header was ' + u.headers['x-bucket'];
        if (u.headers['Authorization'] || u.headers['apikey']) return 'anon key still sent';
        if (u.body !== file) return 'file body not sent as-is';
        return true;
    });
});

t('no code uploads to Storage directly any more', function () {
    var src = [checkPIN, _uploadAuditPhoto].map(String).join('\n');
    if (/storage\/v1\/object\/(?!public)/.test(src)) return 'a direct Storage write remains';
    return String(_uploadAuditPhoto).indexOf('_storageUpload') !== -1 || '_uploadAuditPhoto does not use _storageUpload';
});

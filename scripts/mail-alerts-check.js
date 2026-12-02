// MAIL ALERTS LIST — the sheet a work-email phone alert opens (index.html?mail=1).
//
//   powershell -File scripts/browser-check.ps1 mail-alerts-check.js -Html index.html
//
// Behaviour (grouping, escaping, the Outlook links) and layout: the real
// styles.css is loaded, the cards are put in the DOM at phone and desktop
// widths and measured for anything wider than the sheet. -Html index.html so
// the sheet's own markup (#mailAlertsModal, its classes) is the real one.

function stage(width, html) {
    var host = document.getElementById('layout-host');
    if (!host) { host = document.createElement('div'); host.id = 'layout-host'; document.body.appendChild(host); }
    host.style.cssText = 'width:' + width + 'px;overflow:hidden;';
    host.innerHTML = '<div class="modal-menu settings-menu mla-menu show" style="position:static;transform:none;width:100%;max-width:none;"><div class="manage-content">' + html + '</div></div>';
    void host.offsetHeight;
    return host;
}
function overflowing(host) {
    var bad = [], limit = host.getBoundingClientRect().right;
    host.querySelectorAll('*').forEach(function (el) {
        var r = el.getBoundingClientRect();
        if (r.width && r.right > limit + 1) bad.push((el.className || el.tagName) + ' right@' + Math.round(r.right) + ' > ' + Math.round(limit));
    });
    return bad;
}

var LONG = 'Supercalifragilisticexpialidocious-part-number-A1B2C3D4E5F6G7H8';
var ITEMS = [
    { who: 'Paul', short: 'UPS may skip Friday pickup', detail: 'Have managers ready to drop packages at UPS Friday', why: 'Deadline tomorrow', bucket: 'now', at: '2026-11-26T13:57:00Z', link: 'https://outlook.office365.com/owa/?ItemID=AAA%2B&viewmodel=ReadMessageItem', unread: true },
    { who: 'Paul', short: 'OK new recycling rates', detail: 'Decide before month end', why: 'Asks for a decision', bucket: 'needs', at: '2026-11-24T16:54:00Z', link: null, unread: true },
    { who: 'Scott', short: 'Day End addition is live', detail: LONG, why: 'Information only', bucket: 'later', at: '2026-11-23T18:21:00Z', link: 'https://x', unread: true },
    { who: 'Eddie', short: 'Recycling rates explained', detail: '', why: 'Information only', bucket: 'later', at: '2026-11-24T13:50:00Z', link: 'https://x', unread: false },
    { who: 'Nick', short: '<img src=x onerror=alert(1)>', detail: 'Thumbs-up', why: 'Reaction only', bucket: 'skip', at: '2026-11-24T14:41:00Z', link: 'https://x', unread: true },
];

t('sheet markup is on index.html', function () {
    var m = document.getElementById('mailAlertsModal');
    if (!m) return 'no #mailAlertsModal';
    if (!m.classList.contains('settings-menu')) return 'missing settings-menu (phone full-height sizing)';
    return !!document.getElementById('mailAlertsBody') || 'no #mailAlertsBody';
});

t('groups: Needs You (now first), To Read, Opened Or Filed, Skipped', function () {
    var host = stage(390, _mlaHtml({ items: ITEMS, read_state: true }));
    var titles = Array.prototype.map.call(host.querySelectorAll('.mla-title, .mla-group > summary'), function (e) { return e.textContent.replace(/\s+/g, ' ').trim(); });
    var want = ['Needs You 2', 'To Read 1', 'Opened Or Filed 1', 'Skipped — No Alert 1'];
    if (JSON.stringify(titles) !== JSON.stringify(want)) return 'got ' + JSON.stringify(titles);
    var first = host.querySelector('.mla-item');
    return first.classList.contains('is-now') || 'the "now" item is not marked';
});

t('closed groups are collapsed', function () {
    var host = stage(390, _mlaHtml({ items: ITEMS, read_state: true }));
    var d = host.querySelectorAll('details.mla-group');
    return (d.length === 2 && !d[0].open && !d[1].open) || 'expected 2 closed <details>, got ' + d.length;
});

t('email text is escaped', function () {
    var host = stage(390, _mlaHtml({ items: ITEMS, read_state: true }));
    return !host.querySelector('img') || 'an <img> from an email subject was rendered';
});

t('Outlook buttons: app link always, web link only when there is one', function () {
    var host = stage(390, _mlaHtml({ items: ITEMS.slice(0, 2), read_state: true }));
    var cards = host.querySelectorAll('.mla-item');
    var a0 = cards[0].querySelectorAll('.mla-btns a'), a1 = cards[1].querySelectorAll('.mla-btns a');
    if (a0.length !== 2 || a0[0].getAttribute('href') !== 'ms-outlook://') return 'first card buttons wrong';
    if (a0[1].getAttribute('target') !== '_blank' || a0[1].getAttribute('href').indexOf('outlook.office365.com') < 0) return 'web link wrong: ' + a0[1].outerHTML;
    if (a1.length !== 1 || !cards[1].querySelector('.mla-btns.is-one')) return 'no-link card should have one full-width button';
    return true;
});

t('no read state → everything listed as new, with a note', function () {
    var items = ITEMS.map(function (i) { var c = Object.assign({}, i); c.unread = null; return c; });
    var html = _mlaHtml({ items: items, read_state: false });
    return (/Couldn.t check which emails/.test(html) && html.indexOf('Opened Or Filed') < 0) || 'missing note or still split by read';
});

t('empty week says so', function () {
    return /No sorted email/.test(_mlaHtml({ items: [] })) || 'no empty message';
});

[390, 820, 1440].forEach(function (w) {
    t('nothing wider than the sheet at ' + w + 'px', function () {
        var host = stage(w, _mlaHtml({ items: ITEMS, read_state: true }));
        host.querySelectorAll('details').forEach(function (d) { d.open = true; });
        var bad = overflowing(host);
        return !bad.length || bad.slice(0, 4).join('; ');
    });
});

t('two buttons are the same width', function () {
    var host = stage(390, _mlaHtml({ items: ITEMS.slice(0, 1), read_state: true }));
    var a = host.querySelectorAll('.mla-btns a');
    var w0 = a[0].getBoundingClientRect().width, w1 = a[1].getBoundingClientRect().width;
    return Math.abs(w0 - w1) < 1 || ('widths ' + w0 + ' vs ' + w1);
});

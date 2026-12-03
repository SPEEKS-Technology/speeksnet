// The SPEEKS Connect feed cards fold into one (2026-12-02, _samSpeeksConnectCard).
// Builds the five state-carrier bubbles by hand, stamps them the way their
// check functions do, and reads what _samGatherReminders hands the feed.
function scBubble(id, textId, sig, count, summary) {
    var b = document.getElementById(id);
    if (!b) { b = document.createElement('div'); b.id = id; document.body.appendChild(b); }
    b.innerHTML = '<span id="' + textId + '"></span>';
    b.style.display = count ? 'flex' : 'none';
    var t = document.getElementById(textId);
    t.dataset.sig = sig; t.dataset.count = String(count); t.dataset.summary = summary;
}
function scSet(c) {
    scBubble('recatAlertBubble', 'recatAlertBubbleText', 'recat:' + c.recat, c.recat, 'WSP has ' + c.recat + ' listings in Other');
    scBubble('photoAlertBubble', 'photoAlertBubbleText', 'photos:' + c.photo, c.photo, 'WSP has ' + c.photo + ' listings with no pictures');
    scBubble('myFixAlertBubble', 'myFixAlertBubbleText', 'myfixes:' + c.mine, c.mine, 'You have ' + c.mine + ' listings to correct');
    scBubble('titleNoteAlertBubble', 'titleNoteAlertBubbleText', 'titlenotes:' + c.tn, c.tn, c.tn + ' notes');
    scBubble('spotNoteAlertBubble', 'spotNoteAlertBubbleText', 'spotnotes:' + c.sn, c.sn, c.sn + ' passes');
}
function scCards() { return _samGatherReminders().filter(function (r) { return _SAM_SC_KEYS.indexOf(r.key) >= 0 || r.key === 'speeksConnect'; }); }
try { localStorage.clear(); } catch (_) {}

t('five cards become one, listings and notes counted apart', function () {
    scSet({ recat: 4, photo: 2, mine: 3, tn: 1, sn: 2 });
    var c = scCards();
    if (c.length !== 1) return 'cards: ' + c.map(function (r) { return r.key; }).join(',');
    if (c[0].title !== 'SPEEKS Connect') return 'title: ' + c[0].title;
    if (c[0].snippet !== 'SPEEKS Connect has 9 listings to be corrected and 3 notes to read.') return 'snippet: ' + c[0].snippet;
    if (c[0].dueCls !== 'sam-due-red') return 'colour: ' + c[0].dueCls;
    // Headless Chrome's window reads as a phone, where Operations is a dead end
    // and the card stops being a button (_samDestDead) — same as every card.
    var want = _isMobileLayout() ? '' : "window.location.href='operations.html#ebay'";
    if (c[0].action !== want) return 'action: ' + c[0].action;
    return true;
});
t('one part alone keeps its own click', function () {
    scSet({ recat: 0, photo: 0, mine: 0, tn: 0, sn: 2 });
    var c = scCards();
    if (c.length !== 1) return 'cards: ' + c.length;
    if (c[0].snippet !== 'SPEEKS Connect has 2 notes to read.') return 'snippet: ' + c[0].snippet;
    if (c[0].action !== 'openSpotNotes()') return 'action: ' + c[0].action;
    return true;
});
t('nothing live, no card', function () {
    scSet({ recat: 0, photo: 0, mine: 0, tn: 0, sn: 0 });
    return scCards().length === 0 || 'cards: ' + scCards().length;
});
t('snoozed as one card; a moved count breaks the snooze', function () {
    scSet({ recat: 1, photo: 0, mine: 1, tn: 0, sn: 0 });
    _samHideRem('speeksConnect', 20);
    if (scCards().length) return 'still showing after snooze';
    scSet({ recat: 1, photo: 0, mine: 2, tn: 0, sn: 0 });
    var c = scCards();
    if (c.length !== 1) return 'did not come back on a new count';
    return c[0].snippet === 'SPEEKS Connect has 3 listings to be corrected.' || 'snippet: ' + c[0].snippet;
});
try { localStorage.clear(); } catch (_) {}

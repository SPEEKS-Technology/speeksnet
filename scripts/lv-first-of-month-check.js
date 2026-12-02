// Live Dashboard on the 1st of the month (Ethan 2026-12-01).
//
//   powershell -File scripts/browser-check.ps1 lv-first-of-month-check.js
//
// On the 1st, yesterday belongs to last month, so no day of THIS month has
// closed. "Net Profit This Month" (Through Yesterday) must read $0, not fall back
// to today's live estimate -- which is what it did, so the tile showed the day's
// estimated NP as if it were the month. And the Month tab stays withheld until
// the 2nd, when the 1st has closed.

function lvFixture(inMonth) {
    return {
        goalKind: 'np',
        prev: { date: inMonth ? '2026-12-01' : '2026-11-30', inMonth: inMonth, daysElapsed: inMonth ? 1 : 30, elapsedPct: inMonth ? 3.2 : 100 },
        month: { daysElapsed: 1, elapsedPct: 0 },
    };
}
function lvStore(prevMtd) {
    return {
        code: 'OVL', name: 'Overland Park', netToday: 3000, gpToday: 900, mtdNet: 3000, mtdGp: 900,
        np: { goal: 30000, today: 412, mtd: 412, track: null, pctOfGoal: 1.4, paceIndex: 40, estimated: 412, bankedDays: 0,
            prev: prevMtd === null ? null : { mtd: prevMtd, day: prevMtd, track: null, pctOfGoal: 2, paceIndex: 60 } },
    };
}
function lvWith(data, fn) {
    const keepData = _lvData, keepMode = _lvMode;
    _lvData = data; _lvMode = 'today';
    try { return fn(); } finally { _lvData = keepData; _lvMode = keepMode; }
}

t('1st: store NP through yesterday is 0, not today\'s estimate', function () {
    const d = lvFixture(false);
    const got = lvWith(d, () => _lvNpMtdThruStore(lvStore(null), d));
    return got === 0 || ('expected 0, got ' + got);
});
t('1st: district NP through yesterday is 0', function () {
    const d = lvFixture(false);
    const got = lvWith(d, () => _lvNpMtdThruRoll(null, [lvStore(null)], d));
    return got === 0 || ('expected 0, got ' + got);
});
t('1st: the tile field npMtdThru is 0', function () {
    const d = lvFixture(false);
    const v = lvWith(d, () => _lvView(lvStore(null)));
    return v.npMtdThru === 0 || ('expected 0, got ' + v.npMtdThru);
});
t('1st: Month tab withheld', function () {
    return _lvMtdReady(lvFixture(false)) === false || 'Month tab offered on the 1st';
});
t('2nd: store NP through yesterday is the 1st\'s close', function () {
    const d = lvFixture(true);
    const got = lvWith(d, () => _lvNpMtdThruStore(lvStore(380), d));
    return got === 380 || ('expected 380, got ' + got);
});
t('2nd: Month tab offered again', function () {
    return _lvMtdReady(lvFixture(true)) === true || 'Month tab still withheld on the 2nd';
});

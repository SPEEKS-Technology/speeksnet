// B2B LAYOUT checks — does the new UI actually render, and does it fit.
//
//   powershell -File scripts/browser-check.ps1 b2b-layout-check.js
//
// Separate from b2b-check.js on purpose. That file asserts about HTML strings,
// which cannot see a row overflowing its grid, a tile row spilling off a phone,
// or a control rendered at zero size. This one measures the real thing with the
// real stylesheet loaded.
//
// WHAT "BROKEN" MEANS HERE. A container that scrolls sideways when it was not
// built to is a bug — on a phone it means content the operator cannot reach.
// Wide things that scroll INSIDE their own wrapper are fine and expected (the
// pricing sheet does this deliberately); what must never happen is the page
// itself growing wider than the viewport.

_b2bSend = function () { return Promise.resolve({}); };

// A stage in the DOM at a known width, so measurements mean something.
function stage(width, html) {
    var host = document.getElementById('layout-host');
    if (!host) {
        host = document.createElement('div');
        host.id = 'layout-host';
        document.body.appendChild(host);
    }
    host.style.cssText = 'width:' + width + 'px;overflow:hidden;';
    host.innerHTML = '<div class="b2b-modal-body" style="width:100%">' + html + '</div>';
    // Force layout before measuring.
    void host.offsetHeight;
    return host;
}

function overflowing(host) {
    var bad = [];
    var limit = host.clientWidth;
    host.querySelectorAll('*').forEach(function (el) {
        // Only flag elements that are themselves wider than the frame AND are
        // not an explicitly scrollable wrapper.
        var style = getComputedStyle(el);
        if (style.overflowX === 'auto' || style.overflowX === 'scroll') return;
        if (el.getBoundingClientRect().width > limit + 1) {
            var parent = el.parentElement;
            var scrollable = false;
            while (parent && parent !== host) {
                var ps = getComputedStyle(parent);
                if (ps.overflowX === 'auto' || ps.overflowX === 'scroll') { scrollable = true; break; }
                parent = parent.parentElement;
            }
            if (!scrollable) {
                bad.push((el.className || el.tagName) + ' @' +
                    Math.round(el.getBoundingClientRect().width) + 'px');
            }
        }
    });
    return bad;
}

var FIX_ITEMS = [{
    id: 'i1', sku: 'B2B-0001-01', line_no: 1, brand: 'Dell', model: 'Latitude 5420',
    quantity: 5, value: 300, offer: 120, cost: 120, condition: 'Good',
    disposition: 'purchase', listed_qty: 1, recycled_qty: 1, wiped_qty: 0,
    cpu: 'i5-1135G7', ram: '16GB', storage: '512GB NVMe', serials: 'SN-AAA\nSN-BBB',
    client_notes: 'Client wants the drives back and asked us to keep the chargers together',
    staff_notes: 'Hinge is loose on one of them',
    listing_info: 'Screen: 14in | Battery: 89% | Pricing: https://www.ebay.com/sch/i.html?_nkw=latitude+5420&LH_Sold=1&_sacat=0&rt=nc',
    listings: [{ id: 'l1', shopify_barcode: '12345678', units: 1, listed_by: 'Ethan' }],
}];
var FIX_DEAL = {
    id: 'd1', ref: 'ASC-001', stage: 'review', pricing_store: 'CORP', listing_store: null,
    total_units: 5, total_offer: 600, total_cost: 600, accepted_at: null,
    pickup_date: '2026-08-07', quote_sent_at: null,
    client: { company: 'Ascentist Healthcare Partners', acronym: 'ASC' },
    quote_note: 'Collection can be arranged for the week of the 15th if that suits.',
    internal_note: 'They asked about the two dead laptops - we took them at no charge.',
};

_b2bItemMode = 'deal';
_b2bModalDeal = FIX_DEAL;
_b2bModalItems = FIX_ITEMS;

// --- everything renders at all --------------------------------------------
t('layout: every new block renders non-empty', function () {
    var blocks = {
        'notes panel': _b2bNotesPanel(FIX_DEAL),
        'deal summary': _b2bSummary(FIX_DEAL),
        'listing rows': _b2bListRows(),
        'item table': _b2bItemTableHtml(FIX_ITEMS),
        'deal stats': _b2bDealStatsHtml(FIX_ITEMS, FIX_DEAL),
        'print-all button': _b2bPrintAllBtn(FIX_DEAL),
    };
    var empty = Object.keys(blocks).filter(function (k) { return !blocks[k] || blocks[k].length < 40; });
    return empty.length === 0 || 'empty: ' + empty.join(', ');
});

// The recycle stepper moved off the row into the per-row actions menu on the
// trial branch, so what has to be measured moved with it: the trigger has to be
// a real tap target, the recycled chip has to be readable, and the floating menu
// has to have actual size once opened. A 28px icon button is exactly the kind of
// control that ends up 0x0 and invisible to any string assertion.
t('layout: the row actions trigger is a real tap target', function () {
    var host = stage(1200, '<div class="b2b-items b2b-ss b2b-lgrid">' + _b2bListRows() + '</div>');
    var btn = host.querySelector('.b2b-rowacts');
    if (!btn) return 'no actions trigger in the DOM';
    var r = btn.getBoundingClientRect();
    if (r.width < 24 || r.height < 24) {
        return 'trigger is ' + Math.round(r.width) + 'x' + Math.round(r.height);
    }
    // The fixture recycles one unit, so the chip that replaced "N rec" must be
    // there and legible -- it is the only remaining sign on the row.
    var chip = host.querySelector('.b2b-rec-chip');
    if (!chip) return 'no recycled chip (fixture has recycled_qty 1)';
    if (chip.getBoundingClientRect().height < 12) return 'recycled chip has no height';
    var cost = host.querySelector('.b2b-lc-reccost');
    if (!cost) return 'no recycled-cost note (fixture has recycled_qty 1)';
    return cost.getBoundingClientRect().height > 0 || 'recycled-cost note has no height';
});

t('layout: the opened row menu has size and stays on screen', function () {
    var host = stage(1200, '<div class="b2b-items b2b-ss b2b-lgrid">' + _b2bListRows() + '</div>');
    var btn = host.querySelector('.b2b-rowacts');
    if (!btn) return 'no actions trigger to open';
    var id = (_b2bModalItems[0] || {}).id;
    b2bRowActions({ preventDefault: function () {}, stopPropagation: function () {},
                    currentTarget: btn }, id);
    try {
        var menu = document.getElementById('b2bRowMenu');
        if (!menu || !menu.classList.contains('open')) return 'the menu did not open';
        var r = menu.getBoundingClientRect();
        if (r.width < 180 || r.height < 60) {
            return 'menu is ' + Math.round(r.width) + 'x' + Math.round(r.height);
        }
        // Clamped to the viewport. A menu opened from the last row of a long
        // sheet is exactly where this goes wrong.
        if (r.left < 0 || r.top < 0) return 'menu is off the top-left at ' + Math.round(r.left) + ',' + Math.round(r.top);
        if (r.right > window.innerWidth + 1) return 'menu runs off the right edge';
        // Every action row has to be tall enough to hit.
        var rows = menu.querySelectorAll('.b2b-rowmenu-item');
        if (!rows.length) return 'the menu rendered no actions';
        for (var i = 0; i < rows.length; i++) {
            if (rows[i].getBoundingClientRect().height < 26) {
                return 'action row ' + i + ' is only ' + Math.round(rows[i].getBoundingClientRect().height) + 'px tall';
            }
        }
        return true;
    } finally { b2bRowMenuClose(); }
});

t('layout: the drag grip exists and is not zero-sized', function () {
    _b2bGridMode = 'sheet';
    var host = stage(1400, '<div class="b2b-items b2b-ss">' + _b2bItemSheet() + '</div>');
    var grip = host.querySelector('.b2b-grip');
    if (!grip) return 'no grip rendered';
    var r = grip.getBoundingClientRect();
    return (r.width >= 8 && r.height >= 12) || 'grip is ' + Math.round(r.width) + 'x' + Math.round(r.height);
});

t('layout: the collection-date pencil is reachable, not zero-sized', function () {
    var role = sessionStorage.getItem('speeksUserRole');
    sessionStorage.setItem('speeksUserRole', 'mocd');
    try {
        var host = stage(1200, _b2bSummary(Object.assign({}, FIX_DEAL, { stage: 'pricing' })));
        var pen = host.querySelector('.b2b-sum-edit');
        if (!pen) return 'no pencil for corp on a dated deal';
        var r = pen.getBoundingClientRect();
        return (r.width >= 12 && r.height >= 12) || 'pencil is ' + Math.round(r.width) + 'x' + Math.round(r.height);
    } finally { sessionStorage.setItem('speeksUserRole', role); }
});

// --- nothing spills off the page ------------------------------------------
// 390px is the phone width scripts/mobile-check.js uses.
[390, 820, 1440].forEach(function (w) {
    t('layout: notes panel fits at ' + w + 'px', function () {
        var bad = overflowing(stage(w, _b2bNotesPanel(FIX_DEAL)));
        return bad.length === 0 || bad.slice(0, 3).join(' | ');
    });
    t('layout: deal summary fits at ' + w + 'px', function () {
        var bad = overflowing(stage(w, _b2bSummary(FIX_DEAL)));
        return bad.length === 0 || bad.slice(0, 3).join(' | ');
    });
    t('layout: deal stats fit at ' + w + 'px', function () {
        var bad = overflowing(stage(w, _b2bDealStatsHtml(FIX_ITEMS, FIX_DEAL)));
        return bad.length === 0 || bad.slice(0, 3).join(' | ');
    });
});


t('layout: the long research link cannot stretch the listing row', function () {
    // listing_info holds a 100+ character eBay URL. If it does not wrap it drags
    // the whole grid wide, which is exactly why .b2b-lc-note sets word-break.
    var host = stage(820, '<div class="b2b-items b2b-ss b2b-lgrid">' + _b2bListRows() + '</div>');
    var note = host.querySelector('.b2b-lc-note.lead');
    if (!note) return 'no listing_info note rendered';
    var w = note.getBoundingClientRect().width;
    return w <= host.clientWidth + 1 || 'note is ' + Math.round(w) + 'px in an ' + host.clientWidth + 'px frame';
});

t('layout: the research link is an anchor that opens safely', function () {
    var host = stage(820, '<div class="b2b-items b2b-ss b2b-lgrid">' + _b2bListRows() + '</div>');
    var a = host.querySelector('.b2b-lc-note.lead a');
    if (!a) return 'the URL did not become a link';
    if (a.getAttribute('target') !== '_blank') return 'does not open in a new tab';
    var rel = a.getAttribute('rel') || '';
    return (rel.indexOf('noopener') > -1) || 'missing rel=noopener';
});

t('layout: the saved/unsaved readout is legible, not blank', function () {
    var host = stage(600, '<span class="b2b-savestate pending" id="b2bSaveStateProbe">Note not saved yet</span>');
    var el = host.querySelector('.b2b-savestate');
    var s = getComputedStyle(el);
    if (el.getBoundingClientRect().width < 20) return 'readout has no width';
    // An unstyled class would inherit the page default; pending must be distinct.
    return s.color !== '' || 'no colour applied';
});

// --- the footers, which gained the most controls --------------------------
// The pricing footer now carries a saved/unsaved readout, Save, Move, Print All
// SKUs, Close and Submit; the review footer adds Decline, Send Back, an email
// field, Copy, Sent By Hand and Open In Email. That is a lot of buttons in a
// row, and a footer that overflows puts the primary action off-screen.
[390, 820, 1440].forEach(function (w) {
    t('layout: the pricing footer fits at ' + w + 'px', function () {
        var host = stage(w,
            '<div class="b2b-deal-foot">'
            + '<span class="b2b-msg" id="m"></span>'
            + '<span class="b2b-savestate pending">2 lines and a note not saved yet</span>'
            + '<button class="b2b-btn b2b-btn-secondary">Save</button>'
            + '<button class="b2b-btn b2b-btn-secondary">Move</button>'
            + _b2bPrintAllBtn(FIX_DEAL)
            + '<button class="kpi-cancel-btn">Close</button>'
            + '<button class="b2b-btn b2b-btn-primary">Submit For Quoting</button>'
            + '</div>');
        var bad = overflowing(host);
        return bad.length === 0 || bad.slice(0, 3).join(' | ');
    });
});

t('layout: the notes panel stacks rather than squeezing on a phone', function () {
    // b2b-grid2 side by side is right on a desktop and wrong at 390px, where two
    // columns would leave each textarea about 20 characters wide.
    var host = stage(390, _b2bNotesPanel(FIX_DEAL));
    var boxes = host.querySelectorAll('.b2b-ws-notes textarea');
    if (boxes.length !== 2) return 'expected two note fields, got ' + boxes.length;
    var a = boxes[0].getBoundingClientRect(), b = boxes[1].getBoundingClientRect();
    // Stacked means the second starts below the first, not beside it.
    if (b.top < a.bottom - 2) return 'still side by side at 390px';
    return a.width > 160 || 'a note field is only ' + Math.round(a.width) + 'px wide on a phone';
});

t('layout: both note fields are the same width on a desktop', function () {
    var host = stage(1200, _b2bNotesPanel(FIX_DEAL));
    var boxes = host.querySelectorAll('.b2b-ws-notes textarea');
    var a = boxes[0].getBoundingClientRect().width;
    var b = boxes[1].getBoundingClientRect().width;
    return Math.abs(a - b) <= 2 || 'lopsided: ' + Math.round(a) + ' vs ' + Math.round(b);
});

// --- external UI audit (b2b-ui-audit.md) ----------------------------------

t('audit §1: .ws-panel sizes from a measured offset, not a guess', function () {
    // The 460px floor + a 250px chrome guess put the card's bottom below the
    // fold on a short window, giving two stacked scrollbars.
    var probe = document.createElement('div');
    probe.className = 'card cb-panel ws-panel';
    probe.style.marginTop = '300px';
    document.body.appendChild(probe);
    try {
        var min = parseFloat(getComputedStyle(probe).minHeight);
        if (!(min < 460)) return 'min-height is still ' + min + 'px, above a short viewport';
        if (typeof _wsFitPanels !== 'function') return 'no measuring pass exists';
        _wsFitPanels();
        var v = probe.style.getPropertyValue('--ws-top');
        return (v && parseFloat(v) > 0) || '--ws-top was not measured (' + v + ')';
    } finally { probe.remove(); }
});

t('audit §2: tab labels do not wrap, and the strip can scroll', function () {
    var host = stage(700,
        // Since 2026-10-31 the views are the page's .ws-subtabs row (the same as
        // Operations and Workspace) rather than a pill strip in the card head.
        '<div class="b2b-wrap"><div class="ws-subtabs b2b-view-tabs" role="tablist">'
        + '<button class="ws-tab" role="tab">Pipeline</button>'
        + '<button class="ws-tab" role="tab">Completed</button>'
        + '<button class="ws-tab" role="tab">Evaluations</button>'
        + '<button class="ws-tab" role="tab">Clients</button>'
        + '</div></div>');
    var strip = host.querySelector('.b2b-view-tabs');
    var tabs = host.querySelectorAll('.ws-tab');
    if (getComputedStyle(tabs[0]).whiteSpace !== 'nowrap') return 'a tab label can wrap to two lines';
    // Every tab must be reachable: inside the strip, or the strip scrolls to it.
    var sr = strip.getBoundingClientRect(), last = tabs[tabs.length - 1].getBoundingClientRect();
    if (last.right > sr.right + 1 && getComputedStyle(strip).overflowX !== 'auto')
        return 'the last tab runs past the strip and the strip cannot scroll';
    // The strip itself must not exceed the frame -- that was the clipping.
    return strip.getBoundingClientRect().width <= host.clientWidth + 1
        || 'strip is ' + Math.round(strip.getBoundingClientRect().width) + 'px in ' + host.clientWidth + 'px';
});

t('audit §4: the scope chip does not look or behave like a button', function () {
    var host = stage(600, '<span class="b2b-scope-chip b2b-scope-corp">District-wide</span>');
    var chip = host.querySelector('.b2b-scope-chip');
    var s = getComputedStyle(chip);
    if (s.cursor !== 'default') return 'cursor is ' + s.cursor + ', still reads as clickable';
    // It was a solid near-black pill, the loudest thing in a row of real buttons.
    return s.backgroundColor !== 'rgb(26, 28, 30)' || 'still the solid black button-like fill';
});

t('audit §5: the client picker keeps its height with a long list', function () {
    var host = stage(520,
        '<div class="manage-content" style="display:flex;flex-direction:column;height:400px">'
        + '<div class="b2b-picklist">'
        + new Array(14).join('<button class="b2b-pick" style="height:60px">row</button>')
        + '</div></div>');
    var list = host.querySelector('.b2b-picklist');
    var h = list.getBoundingClientRect().height;
    // It was collapsing to 91px as a shrinkable overflow:auto flex child.
    return h >= 200 || 'collapsed to ' + Math.round(h) + 'px';
});

t('audit §8: tile rows fill, leaving no dead gap', function () {
    var six = new Array(7).join('<div class="b2b-tile"><span class="b2b-tile-k">K</span><span class="b2b-tile-v">1</span></div>');
    var host = stage(760, '<div class="b2b-tiles">' + six + '</div>');
    var tiles = host.querySelectorAll('.b2b-tile');
    var rect = host.getBoundingClientRect();
    // Group by top edge, then check the last row reaches the right edge.
    var rows = {};
    tiles.forEach(function (el) {
        var r = el.getBoundingClientRect();
        var key = Math.round(r.top);
        rows[key] = Math.max(rows[key] || 0, r.right);
    });
    var tops = Object.keys(rows);
    if (tops.length < 2) return true;                 // single row, nothing to prove
    var lastRight = rows[tops[tops.length - 1]];
    return lastRight >= rect.right - 14
        || 'last row stops ' + Math.round(rect.right - lastRight) + 'px short of the edge';
});

t('audit §11: the primary button and count pip clear WCAG AA', function () {
    function lum(c) {
        var m = c.match(/\d+/g).slice(0, 3).map(function (v) {
            v = v / 255;
            return v <= 0.03928 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4);
        });
        return 0.2126 * m[0] + 0.7152 * m[1] + 0.0722 * m[2];
    }
    var host = stage(600,
        '<button class="b2b-btn b2b-btn-primary">Submit</button>'
        + '<span class="b2b-pip">11</span>'
        + '<label class="form-label-caps">Company *</label>');
    var out = [];
    [['.b2b-btn-primary', 'primary button'], ['.b2b-pip', 'count pip']].forEach(function (p) {
        var el = host.querySelector(p[0]);
        var s = getComputedStyle(el);
        var ratio = (Math.max(lum(s.color), lum(s.backgroundColor)) + 0.05)
                  / (Math.min(lum(s.color), lum(s.backgroundColor)) + 0.05);
        if (ratio < 4.5) out.push(p[1] + ' ' + ratio.toFixed(2) + ':1');
    });
    // The form label is on the page background, not its own.
    var lab = host.querySelector('.form-label-caps');
    var lr = (1.05) / (lum(getComputedStyle(lab).color) + 0.05);
    if (lr < 4.5) out.push('form label ' + lr.toFixed(2) + ':1');
    return out.length === 0 || out.join(' | ');
});

document.getElementById('layout-host') && document.getElementById('layout-host').remove();

// --- October 2026: the sent quote at full width ----------------------------
// Nick: the Out For Quote screen crushed its lines into half the width. They
// now span the screen; on a phone they must scroll inside their own box, never
// widen the page.
// Since the 2026-10 workspace port: the status facts are the side panel's line
// and the lines are the shared table's offer mode.
function _sentQuoteHtml() {
    var d = Object.assign({}, FIX_DEAL, { stage: 'quote', quote_sent_at: '2026-10-10T15:00:00Z', quote_send_count: 1 });
    return _b2bQuoteFactsHtml(d)
        + '<div id="b2bReviewLines">' + _b2bReviewLines() + '</div>';
}
t('layout: sent-quote lines get the width on a desktop', function () {
    var host = stage(1300 - 320, _sentQuoteHtml());
    var name = host.querySelector('.b2b-lt-item b');
    if (!name) return 'no line rendered';
    // One line of text, not three: the old split wrapped names to ~3 lines.
    var h = name.getBoundingClientRect().height;
    return h < 34 || 'item name is ' + Math.round(h) + 'px tall — still wrapping';
});
t('layout: sent-quote lines never widen the page on a phone, and the offer stays usable', function () {
    var host = stage(390, _sentQuoteHtml());
    var bad = overflowing(host);
    if (bad.length) return 'page widened by: ' + bad.join(', ');
    var input = host.querySelector('.b2b-lt-in');
    if (!input) return 'no offer field';
    return input.getBoundingClientRect().width >= 60 || 'the offer field is ' + Math.round(input.getBoundingClientRect().width) + 'px';
});
t('layout: the quote status line wraps rather than spilling on a phone', function () {
    var host = stage(390, _sentQuoteHtml());
    var st = host.querySelector('.b2b-ws-qfacts');
    return st.getBoundingClientRect().width <= 391 || 'status line is ' + Math.round(st.getBoundingClientRect().width) + 'px';
});

document.getElementById('layout-host') && document.getElementById('layout-host').remove();

// ---------------------------------------------------------------------------
// THE DEAL WORKSPACE (2026-10 consistency overhaul)
// ---------------------------------------------------------------------------
// The side panel is a fixed 320px column, and everything in it -- facts with a
// long email or custody line, the numbers block, a folded section -- has to
// fit it without widening it. The line table may be wider than its column, but
// only inside its own scroller.
t('ws the side panel fits its 320px column', function () {
    var html = '<div class="b2b-ws-side" style="width:320px">'
        + _b2bNextHtml(FIX_DEAL, { line: 'Accepted Oct 16', primary: { label: 'Complete Deal', onclick: '' },
                                   secondary: [{ label: 'Send Back', onclick: '' }, { label: 'Copy Quote', onclick: '' }] })
        + _b2bFactsHtml(Object.assign({}, FIX_DEAL, { delivered_by: 'Marcus Whitaker-Johnson', received_by: 'Ethan Kushnir' }))
        + _b2bNumsHtml()
        + _b2bSection('Move history', '<div class="b2b-hint">Nothing moved.</div>', { open: true, n: 0 })
        + '</div>';
    var bad = overflowing(stage(320, html));
    return !bad.length || 'overflows: ' + bad.slice(0, 4).join(', ');
});
[1200, 820].forEach(function (w) {
    t('ws the read table never widens the page at ' + w + 'px', function () {
        var bad = overflowing(stage(w - 320, _b2bLineTable(FIX_ITEMS, 'read')));
        return !bad.length || 'overflows: ' + bad.slice(0, 4).join(', ');
    });
});
t('ws every read-table row lines up with the header', function () {
    var two = FIX_ITEMS.concat([Object.assign({}, FIX_ITEMS[0], { id: 'i2', line_no: 2, sku: 'B2B-0001-02', staff_notes: '' })]);
    var host = stage(900, _b2bLineTable(two, 'read'));
    // Visible rows only: the runner's default window is ~758px, under the
    // workspace's 760px phone breakpoint, where the header row is hidden and
    // reports "none" for its columns.
    var rows = Array.prototype.filter.call(host.querySelectorAll('.b2b-lt-r'), function (r) { return r.offsetParent; });
    if (rows.length < 2) return 'nothing to compare';
    var cols = rows.map(function (r) { return getComputedStyle(r).gridTemplateColumns; });
    return cols.every(function (c) { return c === cols[0]; }) || 'rows use different columns: ' + cols.join(' | ');
});

// ---------------------------------------------------------------------------
// THE PIPELINE BOARD FITS (2026-10) -- Nick: no horizontal scroll, and it has
// to look right with every stage busy too.
// ---------------------------------------------------------------------------
function _boardDeals(stages) {
    var out = [];
    stages.forEach(function (s, i) {
        for (var k = 0; k < 2; k++) out.push({ id: 'bd' + i + k, ref: 'BD-' + i + k, stage: s, pricing_store: 'OVL',
            listing_store: s === 'listing' ? 'OVL' : null, listing_stores: s === 'listing' ? ['OVL'] : [],
            client: { company: 'Northgate Family Practice ' + i }, total_offer: 1200, stage_changed_at: '2026-10-10T15:00:00Z',
            pricing_started_at: '2026-10-01' });
    });
    return out;
}
function _boardAt(width, deals) {
    var keepR = sessionStorage.getItem('speeksUserRole');
    sessionStorage.setItem('speeksUserRole', 'mocd');
    try { return stage(width, _b2bRenderPipeline(deals)); }
    finally { sessionStorage.setItem('speeksUserRole', keepR); }
}
[1300, 1000, 700].forEach(function (w) {
    t('board: every stage busy, no sideways scroll at ' + w + 'px', function () {
        var host = _boardAt(w, _boardDeals(B2B_BOARD));
        var wrap = host.querySelector('.b2b-boardwrap');
        if (!wrap) return 'no board';
        if (wrap.scrollWidth > wrap.clientWidth + 1) return 'board scrolls: ' + wrap.scrollWidth + ' > ' + wrap.clientWidth;
        var bad = overflowing(host);
        return !bad.length || 'overflows: ' + bad.slice(0, 3).join(', ');
    });
});
// Nick, after the folded strips: "I really dont like the vertical bars when
// there arent any deals in that stage". Idle stages live in the stage row only.
t('board: an idle stage is not a column, only a grey tile in the stage row', function () {
    var host = _boardAt(1300, _boardDeals(['pricing', 'listing']));
    var cols = host.querySelectorAll('.b2b-col');
    if (cols.length !== 2) return 'expected 2 columns, got ' + cols.length;
    var tiles = host.querySelectorAll('.b2b-flow-s');
    if (tiles.length !== B2B_BOARD.length) return 'the stage row shows ' + tiles.length + ' of ' + B2B_BOARD.length + ' stages';
    var idle = host.querySelectorAll('.b2b-flow-s.idle[disabled]').length;
    if (idle !== B2B_BOARD.length - 2) return idle + ' idle tiles, expected ' + (B2B_BOARD.length - 2);
    var w = cols[0].getBoundingClientRect().width;
    return w > 400 || 'two busy stages only got ' + Math.round(w) + 'px each';
});
t('board: with nothing in flight it says so, and the stage row still shows the flow', function () {
    var host = _boardAt(1300, []);
    if (host.querySelectorAll('.b2b-col').length) return 'empty columns drawn';
    if (!host.querySelector('.b2b-empty')) return 'no empty-state message';
    return host.querySelectorAll('.b2b-flow-s').length === B2B_BOARD.length || 'the stage row went with the deals';
});
t('board: every stage busy fits one row at 1300px', function () {
    var host = _boardAt(1300, _boardDeals(B2B_BOARD));
    var tops = Array.prototype.map.call(host.querySelectorAll('.b2b-col'), function (c) { return Math.round(c.getBoundingClientRect().top); });
    return tops.every(function (t) { return t === tops[0]; }) || 'columns wrapped at 1300px: ' + tops.join(',');
});
t('board: a narrow board wraps its columns rather than squeezing them under 170px', function () {
    var host = _boardAt(700, _boardDeals(B2B_BOARD));
    var thin = Array.prototype.filter.call(host.querySelectorAll('.b2b-col'), function (c) { return c.getBoundingClientRect().width < 169; });
    return !thin.length || thin.length + ' column(s) under 170px at 700px';
});
t('board: picking a stage in the row narrows the board to it', function () {
    var keep = _b2bStageFocus;
    try {
        _b2bStageFocus = 'listing';
        var host = _boardAt(1300, _boardDeals(['pricing', 'listing']));
        var cols = host.querySelectorAll('.b2b-col');
        if (cols.length !== 1) return 'expected 1 column, got ' + cols.length;
        return !!host.querySelector('.b2b-flow-s.on') || 'the picked tile is not marked';
    } finally { _b2bStageFocus = keep; }
});

// ---------------------------------------------------------------------------
// LISTING SELECTION + PINNED ACTION BAR (2026-11)
// ---------------------------------------------------------------------------
t('listing selection: left checkbox + quantity and right + List pill align without overlapping across rows', function () {
    var keepI = _b2bModalItems, keepD = _b2bModalDeal;
    try {
        _b2bModalItems = [
            { id: 'ls1', line_no: 14, sku: 'B2B-9999-14', make: 'Dell', model: 'Latitude 5420', item_type: 'laptop',
              cpu: 'i5', ram: '16GB', storage: '512GB', quantity: 20, listed_qty: 2, recycled_qty: 0, disposition: 'purchase', value: 210, cost: 120, listings: [] },
            { id: 'ls2', line_no: 15, sku: 'B2B-9999-15', make: 'Lenovo', model: 'ThinkPad T14', item_type: 'laptop',
              cpu: 'i7', ram: '16GB', storage: '512GB', quantity: 12, listed_qty: 0, recycled_qty: 2, disposition: 'purchase', value: 240, cost: 140, listings: [] },
            { id: 'ls3', line_no: 16, sku: 'B2B-9999-16', make: 'HP', model: 'EliteDesk Done', item_type: 'desktop',
              cpu: 'i5', ram: '8GB', storage: '256GB', quantity: 4, listed_qty: 4, recycled_qty: 0, disposition: 'purchase', value: 150, cost: 60, listings: [] },
        ];
        _b2bModalDeal = { id: 'ls-deal', ref: 'LS-1', stage: 'listing', listing_store: 'OVL' };
        _b2bListSel = { ls1: 18 };
        var host = stage(1220, '<div class="b2b-items b2b-ss b2b-lgrid">' + _b2bListRows() + '</div>');
        if (host.querySelector('#b2bLrow-ls3')) return 'satisfied row ls3 stayed in Needs Processed instead of moving to Processed';
        var chk = host.querySelector('#b2bLrow-ls1 .b2b-lchk');
        var qty = host.querySelector('#b2bLrow-ls1 .b2b-lsel-qty');
        var readQty = host.querySelector('#b2bLrow-ls2 .b2b-lqty-read');
        var sku1 = host.querySelector('#b2bLrow-ls1 .b2b-pc-sku');
        var listPill = host.querySelector('#b2bLrow-ls1 .b2b-list-pill');
        var zeroUndo = host.querySelector('#b2bLrow-ls2 .b2b-unlist-seg');
        var recCost = host.querySelector('#b2bLrow-ls2 .b2b-lc-reccost');
        var totCell = host.querySelector('#b2bLrow-ls2 .b2b-lc-tot');
        if (!chk || !qty || !readQty || !sku1 || !listPill) return 'missing selection controls or + List pill';
        if (readQty.textContent.trim() !== '10') return 'expected clean integer 10 on ls2, got ' + readQty.textContent.trim();
        var rc = chk.getBoundingClientRect(), rq = qty.getBoundingClientRect(), rs = sku1.getBoundingClientRect(), rl = listPill.getBoundingClientRect();
        if (rc.width < 15 || rc.width > 22 || rc.height < 15) return 'checkbox sized ' + Math.round(rc.width) + 'x' + Math.round(rc.height);
        if (rq.width < 32 || rq.height < 20) return 'qty pill sized ' + Math.round(rq.width) + 'x' + Math.round(rq.height);
        if (rq.right > rs.left + 1) return 'selected qty pill (' + Math.round(rq.right) + ') overlaps Line cell (' + Math.round(rs.left) + ')';
        if (readQty.getBoundingClientRect().right > host.querySelector('#b2bLrow-ls2 .b2b-pc-sku').getBoundingClientRect().left + 1) {
            return 'unselected qty readout overlaps Line cell';
        }
        // Recycled write-off stacks under cost instead of bleeding into Line total.
        if (recCost.getBoundingClientRect().right > totCell.getBoundingClientRect().left + 1) return 'recycled cost overlaps Line total';
        // At 0 listed, the undo segment hides so only a clean + List button shows.
        if (zeroUndo.getBoundingClientRect().width > 0) return '0-listed row still shows a dead − button';
        // At narrow width (820px), header and row wrapper keep identical 1180px box width so scrolling never misaligns columns.
        var narrow = stage(820, '<div class="b2b-items b2b-ss b2b-lgrid">' + _b2bListRows() + '</div>');
        var hRect = narrow.querySelector('.b2b-phead').getBoundingClientRect();
        var lRect = narrow.querySelector('.b2b-lline').getBoundingClientRect();
        if (Math.abs(hRect.width - lRect.width) > 1 || hRect.width < 1179) {
            return 'narrow grid header/row misaligned: head=' + Math.round(hRect.width) + ', line=' + Math.round(lRect.width);
        }
        return (rl.width >= 60 && rl.height >= 26) || 'List pill sized ' + Math.round(rl.width) + 'x' + Math.round(rl.height);
    } finally {
        _b2bModalItems = keepI; _b2bModalDeal = keepD; _b2bListSelReset();
    }
});

[390, 820, 1440].forEach(function (w) {
    t('listing sub-tabs + Processed ledger fit at ' + w + 'px without horizontal overflow', function () {
        var keepI = _b2bModalItems, keepD = _b2bModalDeal, keepT = _b2bModalTransfers;
        try {
            _b2bModalDeal = { id: 'pl-deal', ref: 'PL-1', stage: 'listing', listing_store: 'OVL' };
            _b2bModalItems = [
                { id: 'pl1', line_no: 1, sku: 'B2B-9999-01', make: 'Dell', model: 'OptiPlex 7090 Micro Workstation Desktop With Long Description', quantity: 10, listed_qty: 6, recycled_qty: 2, disposition: 'purchase', value: 260, cost: 125, listing_store: 'OVL', listings: [{ id: 'bc1', shopify_barcode: '12345678', units: 6, listed_by: 'Ethan' }] },
            ];
            _b2bModalTransfers = [
                { id: 'tx1', kind: 'item', item_id: 'pl2', from_store: 'OVL', to_store: 'MPL', moved_by: 'Nick', note: 'Moved excess monitors to Maple Grove for floor space', created_at: '2026-11-25T14:00:00Z', item: { sku: 'B2B-9999-02', line_no: 2, make: 'Dell', model: 'UltraSharp U2722D 27-inch Monitor', quantity: 5, condition: 'Good' } },
            ];
            var host = stage(w, _b2bListTabsHtml() + '<div class="b2b-proc-wrap">' + _b2bProcessedHtml() + '</div>');
            var bad = overflowing(host);
            return !bad.length || 'processed ledger overflows: ' + bad.slice(0, 4).join(', ');
        } finally {
            _b2bModalItems = keepI; _b2bModalDeal = keepD; _b2bModalTransfers = keepT;
        }
    });
});

[390, 820, 1440].forEach(function (w) {
    t('listing selection: pinned bar + Send Lines drawer + Write-Off confirm fit at ' + w + 'px without overflow', function () {
        var keepI = _b2bModalItems, keepD = _b2bModalDeal, keepR = sessionStorage.getItem('speeksUserRole');
        sessionStorage.setItem('speeksUserRole', 'mocd');
        try {
            _b2bModalItems = [
                { id: 'rm1', line_no: 1, sku: 'B2B-9999-01', make: 'Dell', model: 'OptiPlex 7090 Micro Workstation Desktop With Long Description', quantity: 12, listed_qty: 2, recycled_qty: 0, disposition: 'purchase', cost: 125, listing_store: 'OVL', listings: [] },
                { id: 'rm2', line_no: 2, sku: 'B2B-9999-02', make: 'HP', model: 'Scrap Pallet Monitors', quantity: 6, listed_qty: 0, recycled_qty: 1, disposition: 'recycle', listing_store: 'OVL', listings: [] },
            ];
            _b2bModalDeal = { id: 'rm-deal', ref: 'RM-1', stage: 'listing', listing_store: 'OVL' };
            _b2bListSel = { rm1: 10, rm2: 5 };
            _b2bListActMode = 'recycle_confirm';
            var host = stage(w, '<div id="b2bListSelWrap">' + _b2bListSelBar() + '</div>');
            var bad = overflowing(host);
            if (bad.length) return 'write-off bar overflows: ' + bad.slice(0, 4).join(', ');
            var btn = host.querySelector('.b2b-btn-confirm-danger');
            if (!btn) return 'armed confirm button missing';
            var r = btn.getBoundingClientRect();
            if (r.width <= 80 || r.height < 28) return 'confirm button sized ' + Math.round(r.width) + 'x' + Math.round(r.height);
            // Now measure the Send Lines drawer at the same viewport width.
            _b2bListActMode = 'send';
            _b2bListSendTo = 'MPL';
            host = stage(w, '<div id="b2bListSelWrap">' + _b2bListSelBar() + '</div>');
            bad = overflowing(host);
            return !bad.length || 'send drawer overflows: ' + bad.slice(0, 4).join(', ');
        } finally {
            _b2bModalItems = keepI; _b2bModalDeal = keepD; _b2bListSelReset();
            sessionStorage.setItem('speeksUserRole', keepR);
        }
    });
});
t('listing selection: armed write-off confirm button clears WCAG AA', function () {
    function lum(c) {
        var m = c.match(/\d+/g).slice(0, 3).map(function (v) {
            v = v / 255;
            return v <= 0.03928 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4);
        });
        return 0.2126 * m[0] + 0.7152 * m[1] + 0.0722 * m[2];
    }
    var host = stage(600, '<button class="b2b-btn b2b-btn-confirm-danger">Confirm Write-Off ($100.00)</button>');
    var s = getComputedStyle(host.querySelector('.b2b-btn-confirm-danger'));
    var ratio = (Math.max(lum(s.color), lum(s.backgroundColor)) + 0.05)
              / (Math.min(lum(s.color), lum(s.backgroundColor)) + 0.05);
    return ratio >= 4.5 || 'contrast ' + ratio.toFixed(2) + ':1';
});

document.getElementById('layout-host') && document.getElementById('layout-host').remove();

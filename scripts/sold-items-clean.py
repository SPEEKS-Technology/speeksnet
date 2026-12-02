"""
Clean a PayMore "Sold Items Report" export for variance work.

    python scripts/sold-items-clean.py <export.xlsx> [YYYY-MM]

Why this exists: PayMore's export includes every line with October *activity*,
so items sold in June that were refunded in October show up. All 36 such rows in
the MO04 October export carried a refund value (checked 2026-11-24). We keep a
row as a SALE only when its "Sold On" falls in the month; rows sold earlier are
parked on a "Refunds of earlier sales" sheet instead of being thrown away.

It also lists the order numbers missing from the sequence. Those are usually
cancelled/voided orders, but a paid one PayMore dropped would also show up here,
so check the list in Shopify.

Shopify check (on by default; --no-shopify skips it): each missing order number is
looked up read-only through the netprofit-probe edge function and labelled
cancelled / voided / PAID / not found. Needs the sync secret in env
SPEEKS_SYNC_SECRET (falls back to reading it from the probe's source in this
repo). Order search only reaches ~60 days back (the token lacks read_all_orders),
so run this within about two months of month end; older orders come back "not found".

Output: <export>_clean_<month>.xlsx next to the input (sheets: Sales,
Refunds of earlier sales, Missing order numbers). Reads only; never edits the input.
"""
import json
import os
import re
import sys
import urllib.parse
import urllib.request
from collections import defaultdict

import openpyxl

PROBE = 'https://ejzaqmyxxrkmxvzbjeuo.supabase.co/functions/v1/netprofit-probe'
# Order prefix -> store code. MO03 (MPL) is a guess; override with --store=XXX.
PREFIX_STORE = {'KS01': 'OVL', 'MO01': 'LEE', 'MO02': 'WSP', 'MO03': 'MPL', 'MO04': 'BAL'}
MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec']


def money(v):
    try:
        return float(str(v).replace('$', '').replace(',', ''))
    except ValueError:
        return 0.0


def secret():
    s = os.environ.get('SPEEKS_SYNC_SECRET')
    if s:
        return s
    src = os.path.join(os.path.dirname(os.path.abspath(__file__)), '..', 'supabase', 'functions',
                       'netprofit-probe', 'index.ts')
    m = re.search(r'OPS_SECRET = "([^"]+)"', open(src, encoding='utf-8').read())
    return m.group(1) if m else sys.exit('Set SPEEKS_SYNC_SECRET')


def shopify_lookup(store, pre, nums):
    """order number -> (status label, total). Read-only GraphQL via the probe, 20 per request."""
    sec, found = secret(), {}
    for i in range(0, len(nums), 20):
        chunk = nums[i:i + 20]
        q = '{' + ' '.join(
            'o%d: orders(first:1, query:"name:#%s-%d") {nodes {name cancelledAt displayFinancialStatus '
            'totalPriceSet {shopMoney {amount}}}}' % (n, pre, n) for n in chunk) + '}'
        url = PROBE + '?' + urllib.parse.urlencode({'secret': sec, 'store': store, 'gq': q})
        with urllib.request.urlopen(url, timeout=60) as resp:
            body = json.load(resp)
        data = body.get('data')
        if not data:
            sys.exit('Shopify lookup failed: %s' % (body.get('errors') or body))
        for n in chunk:
            nodes = data.get('o%d' % n, {}).get('nodes', [])
            if not nodes:
                found[n] = ('not found (deleted, or older than ~60 days)', '')
                continue
            o = nodes[0]
            fs = o['displayFinancialStatus']
            label = 'cancelled' if o['cancelledAt'] else fs
            if fs in ('PAID', 'PARTIALLY_REFUNDED', 'REFUNDED', 'PARTIALLY_PAID') and not o['cancelledAt']:
                label += ' -- SALE MISSING FROM REPORT?'
            found[n] = (label, o['totalPriceSet']['shopMoney']['amount'])
    return found


def main():
    if len(sys.argv) < 2:
        sys.exit(__doc__)
    path = sys.argv[1]
    wb = openpyxl.load_workbook(path, read_only=True)
    ws = wb.active
    it = ws.iter_rows(values_only=True)
    store_line = next(it)
    hdr = None
    for r in it:
        if r and r[0] == 'Sr. No.':
            hdr = list(r)
            break
    rows = [r for r in it if r and r[0]]
    col = {h: i for i, h in enumerate(hdr)}
    so_i, ord_i, price_i, ref_i = col['Sold On'], col['Shopify Order ID'], col['Sold Price'], col['Order refund']

    def sold_ym(r):
        m = re.match(r'\d\d (\w{3}) (\d{4})', str(r[so_i]))
        return (int(m.group(2)), MONTHS.index(m.group(1)) + 1) if m else None

    if len(sys.argv) > 2:
        y, mo = map(int, sys.argv[2].split('-'))
    else:  # default: the month most rows were sold in
        counts = defaultdict(int)
        for r in rows:
            counts[sold_ym(r)] += 1
        y, mo = max(counts, key=counts.get)
    ym = f'{y}-{mo:02d}'

    sales = [r for r in rows if sold_ym(r) == (y, mo)]
    other = [r for r in rows if sold_ym(r) != (y, mo)]

    # Missing order numbers inside the month's sequence
    pre = None
    nums = set()
    for r in sales:
        m = re.match(r'#(\w+)-(\d+)', str(r[ord_i]))
        if m:
            pre = m.group(1)
            nums.add(int(m.group(2)))
    missing = [n for n in range(min(nums), max(nums) + 1) if n not in nums] if nums else []

    out = openpyxl.Workbook()
    s1 = out.active
    s1.title = 'Sales'
    s1.append(hdr)
    for r in sales:
        s1.append(list(r))
    s2 = out.create_sheet('Refunds of earlier sales')
    s2.append(hdr)
    for r in other:
        s2.append(list(r))
    s3 = out.create_sheet('Missing order numbers')
    store = next((a.split('=')[1].upper() for a in sys.argv if a.startswith('--store=')),
                 PREFIX_STORE.get(pre))
    checked = {}
    if missing and '--no-shopify' not in sys.argv and store:
        checked = shopify_lookup(store, pre, missing)
    s3.append(['Order', 'Shopify status', 'Total'])
    for n in missing:
        s3.append([f'#{pre}-{n}', *(checked.get(n) or ('not checked', ''))])

    dest = re.sub(r'\.xlsx$', '', path) + f'_clean_{ym}.xlsx'
    out.save(dest)

    refunded = [r for r in sales if str(r[ref_i]).strip() not in ('—', '-', 'None', '')]
    print(f'{store_line[0]} | month {ym}')
    print(f'Sales rows sold in month: {len(sales)} ({len({r[ord_i] for r in sales})} orders), gross ${sum(money(r[price_i]) for r in sales):,.2f}')
    print(f'  of which refunded: {len(refunded)} rows')
    print(f'Earlier-month rows set aside (refund activity): {len(other)}, refund col ${sum(money(r[ref_i]) for r in other):,.2f}')
    print(f'Missing order numbers: {len(missing)}')
    if checked:
        tally = defaultdict(list)
        for n, (label, amt) in checked.items():
            tally[label].append(f'#{pre}-{n} (${amt})' if amt else f'#{pre}-{n}')
        for label, items in sorted(tally.items()):
            print(f'  {label}: {len(items)}')
            if 'MISSING' in label or label.startswith('not found'):
                print('    ' + ', '.join(items))
    print('Wrote', dest)


main()

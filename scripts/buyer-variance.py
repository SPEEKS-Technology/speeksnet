#!/usr/bin/env python3
"""Buyer variance report processor (store-agnostic).
Usage:
  python variance.py stage1 <raw_export.xlsx> <out.xlsx>   # -> Detail tab for manual review
  python variance.py stage2 <reviewed.xlsx> <out.xlsx>     # -> final Detail + Summary (accepts .csv too)
Rules: exclude video games (Collection 'Video Game' OR a product title containing 'video game' --
the Bargain Bin game lots sit in Collection N/A, found 2026-11-24, Ethan: exclude all video games)
and blank/zero buyer estimate.
Variance % = Sold Price / (Buyer Estimate Price * Qty) - 1.  Positive = sold above estimate (win).
"""
import sys, re
from datetime import datetime
from collections import defaultdict
import openpyxl
from openpyxl import Workbook
from openpyxl.styles import Font, PatternFill, Alignment, Border, Side
from openpyxl.formatting.rule import CellIsRule

NAVY="1F3864"; LIGHT="D9E1F2"; GREY="808080"; WHITE="FFFFFF"; ZEBRA="EEF3FA"
REDF="F8CBAD"; REDDK="C00000"; GRNF="C6EFCE"; GRNDK="006100"; AMBF="FFE699"; AMBDK="9C6500"
ARIAL="Arial"
def F(**k): k.setdefault('name',ARIAL); return Font(**k)
thin=Side(style='thin',color="BFBFBF"); BOX=Border(left=thin,right=thin,top=thin,bottom=thin)
CTR=Alignment(horizontal='center',vertical='center'); LFT=Alignment(horizontal='left',vertical='center')
def H(c,t): c.value=t;c.font=F(bold=True,color=WHITE,size=10);c.fill=PatternFill('solid',fgColor=NAVY);c.alignment=CTR;c.border=BOX

ALIASES={
 'order':['shopify order id'],'sku':['sku'],'product':['product'],
 'buyer':['buyer employee name','buyer'],'est':['buyer estimate price','buyer est (unit)','buyer est'],
 'qty':['qty','quantity'],'sold':['sold price'],'listed':['listed price'],
 'prev':['previous price'],'coll':['collection'],'cond':['condition'],
 'channel':['channel'],'ebay':['ebay order id'],'lister':['lister employee name','lister'],
}
def num(v):
    if v is None: return None
    if isinstance(v,(int,float)): return float(v)
    s=str(v).strip().replace('$','').replace(',','').replace('%','')
    if s in ('','-','—',' '): return None
    try: return float(s)
    except: return None
def pdt(v):
    if not v: return None
    m=re.search(r'(\d{1,2}) (\w{3}) (\d{4})',str(v))
    return datetime.strptime(' '.join(m.groups()),'%d %b %Y') if m else None

def find_header(ws):
    for r in range(1, min(ws.max_row,8)+1):
        vals=[str(ws.cell(r,c).value or '').strip().lower() for c in range(1,ws.max_column+1)]
        if 'shopify order id' in vals: return r
    raise SystemExit("Could not find a 'Shopify Order ID' header row.")

def load_csv(path):
    import csv
    from openpyxl import Workbook
    wb=Workbook(); ws=wb.active; ws.title="Sold Items Report"
    for enc in ('utf-8-sig','cp1252','latin-1'):
        try:
            with open(path,newline='',encoding=enc) as f:
                for row in csv.reader(f):
                    ws.append([(c.replace('\xa0',' ').strip() if isinstance(c,str) else c) for c in row])
            return wb
        except UnicodeDecodeError:
            ws.delete_rows(1,ws.max_row); continue
    raise SystemExit("Could not decode the CSV file.")

def load_rows(path):
    wb=load_csv(path) if str(path).lower().endswith('.csv') else openpyxl.load_workbook(path,data_only=True)
    # pick sheet containing the header
    ws=None; hr=None
    for sh in wb.worksheets:
        try:
            hr=find_header(sh); ws=sh; break
        except SystemExit: continue
    if ws is None: raise SystemExit("No sheet with a recognizable export header was found.")
    head={str(ws.cell(hr,c).value or '').strip().lower():c for c in range(1,ws.max_column+1)}
    col={}
    for key,names in ALIASES.items():
        for n in names:
            if n in head: col[key]=head[n]; break
    for need in ('order','est','qty','sold','coll'):
        if need not in col: raise SystemExit(f"Required column missing: {need}")
    # store/franchise label from top rows if present
    label=""
    for r in range(1,hr):
        for c in range(1,ws.max_column+1):
            t=str(ws.cell(r,c).value or '')
            if 'Franchise' in t or 'Store Code' in t: label=(label+"  "+t).strip()
    rows=[]; dates=[]
    for r in range(hr+1, ws.max_row+1):
        g=lambda k: ws.cell(r,col[k]).value if k in col else None
        coll=(str(g('coll') or '')).strip(); est=num(g('est'))
        if coll=='Video Game' or 'video game' in str(g('product') or '').lower() or not est: continue
        sold=num(g('sold'))
        if sold is None: continue
        qty=num(g('qty')) or 1
        d=pdt(g('sold_on')) if False else None
        rows.append(dict(order=g('order'),sku=g('sku'),product=g('product'),
            buyer=(str(g('buyer') or '')).strip() or 'Unassigned',coll=coll,
            cond=g('cond'),channel=g('channel'),ebay=g('ebay'),
            lister=(str(g('lister') or '')).strip(),est=est,qty=qty,
            listed=num(g('listed')),prev=num(g('prev')),sold=sold))
    for x in rows: x['var']=x['sold']/(x['est']*x['qty'])-1
    rows.sort(key=lambda x:x['var'])
    # period from any date-like column
    period=""
    return rows,label

DET_COLS=[("Shopify Order ID","order","l"),("SKU","sku","l"),("Product","product","l"),
 ("Buyer","buyer","l"),("Variance %","var","p"),("Qty","qty","c"),("Buyer Est (unit)","est","m"),
 ("Projected (qty-adj)","proj","m"),("Sold Price","sold","m"),("Listed Price","listed","m"),
 ("Previous Price","prev","m"),("Collection","coll","l"),("Condition","cond","l"),
 ("Channel","channel","l"),("eBay Order ID","ebay","l"),("Lister","lister","l")]

def build_detail(det,rows):
    for i,(t,_,_) in enumerate(DET_COLS,1): H(det.cell(1,i),t)
    # column letters
    L={k:openpyxl.utils.get_column_letter(i) for i,(_,k,_) in enumerate(DET_COLS,1)}
    for ri,x in enumerate(rows,2):
        for ci,(_,key,kind) in enumerate(DET_COLS,1):
            c=det.cell(ri,ci); c.border=BOX; c.font=F(size=10)
            if key=='proj': c.value=f"={L['est']}{ri}*{L['qty']}{ri}"
            elif key=='var': c.value=f"={L['sold']}{ri}/{L['proj']}{ri}-1"
            else: c.value=x.get(key)
            c.alignment=LFT if kind=='l' else CTR
            if kind=='m': c.number_format='$#,##0.00'
            if kind=='p': c.number_format='0.0%'
    last=len(rows)+1
    vcol=L['var']
    det.conditional_formatting.add(f'{vcol}2:{vcol}{last}',CellIsRule(operator='lessThanOrEqual',
        formula=['-0.10'],fill=PatternFill('solid',fgColor=REDF),font=Font(name=ARIAL,color=REDDK,bold=True)))
    det.conditional_formatting.add(f'{vcol}2:{vcol}{last}',CellIsRule(operator='greaterThanOrEqual',
        formula=['0.10'],fill=PatternFill('solid',fgColor=AMBF),font=Font(name=ARIAL,color=AMBDK,bold=True)))
    widths=[14,17,46,16,11,5,14,16,12,12,13,20,12,9,16,16]
    for i,w in enumerate(widths,1): det.column_dimensions[openpyxl.utils.get_column_letter(i)].width=w
    det.freeze_panes="A2"; det.auto_filter.ref=f"A1:{openpyxl.utils.get_column_letter(len(DET_COLS))}{last}"
    det.row_dimensions[1].height=30; det.sheet_view.showGridLines=False
    return last,L

def build_summary(s,rows,last,L,label):
    # Classic employee summary table: Employee | Total Estimated | Total Sold |
    # Weighted Variance % | % Over | % Exact | % Under  + STORE TOTAL + ±1% legend.
    DET="Detail!"; rng=lambda c:f"{DET}${c}$2:${c}${last}"
    BUY,PROJ,SOLD,VAR=rng(L['buyer']),rng(L['proj']),rng(L['sold']),rng(L['var'])
    for col,w in {'A':2.5,'B':20,'C':16,'D':16,'E':18,'F':11,'G':11,'H':11,'I':2.5,'J':9,'K':27}.items():
        s.column_dimensions[col].width=w
    if label:
        s.merge_cells("B1:H1"); tt=s["B1"]; tt.value="Buyer Variance Report — "+label.replace('Franchise:','').strip()
        tt.font=F(bold=True,size=13,color=NAVY); tt.alignment=LFT
    # header row 2
    heads=["Employee","Total Estimated","Total Sold","Weighted Variance %","% Over","% Exact","% Under"]
    for i,t2 in enumerate(heads): H(s.cell(2,2+i),t2)
    s.row_dimensions[2].height=30
    # buyers ranked best -> worst by weighted variance
    ag=defaultdict(lambda:[0.0,0.0])
    for x in rows: a=ag[x['buyer']]; a[0]+=x['est']*x['qty']; a[1]+=x['sold']
    buyers=sorted(ag,key=lambda b:-(ag[b][1]/ag[b][0]-1))
    r=3
    for b in buyers:
        bq=f'"{b}"'; cnt=f'COUNTIF({BUY},{bq})'
        vals=[b,f'=SUMIF({BUY},{bq},{PROJ})',f'=SUMIF({BUY},{bq},{SOLD})',
              f'=SUMIF({BUY},{bq},{SOLD})/SUMIF({BUY},{bq},{PROJ})-1',
              f'=COUNTIFS({BUY},{bq},{VAR},">0.01")/{cnt}',
              f'=COUNTIFS({BUY},{bq},{VAR},">=-0.01",{VAR},"<=0.01")/{cnt}',
              f'=COUNTIFS({BUY},{bq},{VAR},"<-0.01")/{cnt}']
        for i,v in enumerate(vals):
            c=s.cell(r,2+i); c.value=v; c.border=BOX; c.font=F(size=10.5); c.alignment=CTR if i>0 else LFT
        s.cell(r,3).number_format='$#,##0.00'; s.cell(r,4).number_format='$#,##0.00'
        s.cell(r,5).number_format='0.00%'
        for cc in (6,7,8): s.cell(r,cc).number_format='0.0%'
        r+=1
    # STORE TOTAL
    tot=f'COUNTA({BUY})'
    vals=["STORE TOTAL",f"=SUM({PROJ})",f"=SUM({SOLD})",f"=SUM({SOLD})/SUM({PROJ})-1",
          f'=COUNTIF({VAR},">0.01")/{tot}',f'=COUNTIFS({VAR},">=-0.01",{VAR},"<=0.01")/{tot}',
          f'=COUNTIF({VAR},"<-0.01")/{tot}']
    for i,v in enumerate(vals):
        c=s.cell(r,2+i); c.value=v; c.border=BOX; c.font=F(size=10.5,bold=True); c.alignment=CTR if i>0 else LFT
        c.fill=PatternFill('solid',fgColor=LIGHT)
    s.cell(r,3).number_format='$#,##0.00'; s.cell(r,4).number_format='$#,##0.00'
    s.cell(r,5).number_format='0.00%'
    for cc in (6,7,8): s.cell(r,cc).number_format='0.0%'
    # color weighted variance (E) red/green across data + total
    s.conditional_formatting.add(f'E3:E{r}',CellIsRule(operator='lessThan',formula=['0'],font=Font(name=ARIAL,color=REDDK,bold=True)))
    s.conditional_formatting.add(f'E3:E{r}',CellIsRule(operator='greaterThanOrEqual',formula=['0'],font=Font(name=ARIAL,color=GRNDK,bold=True)))
    # legend box (J2:K4)
    legend=[("Over","Variance > +1%"),("Exact","Variance Between -1% and +1%"),("Under","Variance < -1%")]
    for i,(a,bl) in enumerate(legend):
        jc=s.cell(2+i,10); jc.value=a; jc.font=F(bold=True,size=10); jc.alignment=CTR; jc.border=BOX
        kc=s.cell(2+i,11); kc.value=bl; kc.font=F(size=10); kc.alignment=LFT; kc.border=BOX
    s.sheet_view.showGridLines=False

def main():
    if len(sys.argv)!=4 or sys.argv[1] not in ('stage1','stage2'):
        raise SystemExit(__doc__)
    stage,inp,outp=sys.argv[1:4]
    rows,label=load_rows(inp)
    if not rows: raise SystemExit("No rows left after filtering — check the export.")
    wb=Workbook(); det=wb.active; det.title="Detail"
    last,L=build_detail(det,rows)
    if stage=='stage2':
        s=wb.create_sheet("Summary",0)
        build_summary(s,rows,last,L,label)
    wb.save(outp)
    print(f"{stage}: {len(rows)} rows -> {outp}")

if __name__=='__main__': main()

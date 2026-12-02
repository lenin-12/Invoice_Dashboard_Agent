"""Generates realistic test invoices (different vendor layouts, one scanned image) and the ground-truth manifest."""
import json, random, subprocess, os
from reportlab.lib.pagesizes import A4
from reportlab.pdfgen import canvas
from PIL import Image, ImageFilter, ImageDraw
random.seed(7)
OUT = os.path.join(os.path.dirname(__file__), '..', 'samples')

BOLD = {'Helvetica': 'Helvetica-Bold', 'Times-Roman': 'Times-Bold', 'Courier': 'Courier-Bold'}

def money(x): return f"{x:,.2f}"

def make_pdf(fn, v):
    c = canvas.Canvas(os.path.join(OUT, fn), pagesize=A4); w, h = A4; y = h - 60
    font = v.get('font', 'Helvetica')
    c.setFont(BOLD[font], 17); c.drawString(50, y, v['vendor']); y -= 16
    c.setFont(font, 9); c.drawString(50, y, v['addr']); y -= 34
    c.setFont(BOLD[font], 13); c.drawString(50, y, v.get('title', 'INVOICE')); y -= 24
    c.setFont(font, 10.5)
    for label, value in v['meta']:
        c.drawString(50, y, f"{label}: {value}" if value is not None else f"{label}:"); y -= 15
    for line in v.get('note_lines', []):
        c.drawString(50, y, line); y -= 15
    y -= 12; c.setFont(BOLD[font], 10.5); c.drawString(50, y, 'Description'); c.drawString(330, y, 'Qty'); c.drawString(390, y, 'Unit'); c.drawString(470, y, 'Amount'); y -= 15
    c.setFont(font, 10.5)
    for d, q, u, a in v['items']:
        c.drawString(50, y, d); c.drawString(330, y, q); c.drawString(390, y, u); c.drawString(470, y, a); y -= 15
    y -= 10
    for label, value in v['totals']:
        bold = label.lower().startswith(('total', 'amount due', 'balance'))
        c.setFont(BOLD[font] if bold else font, 10.5 if not bold else 11.5); c.drawString(330, y, label); c.drawString(470, y, value); y -= 17
    y -= 14; c.setFont(font, 9)
    for line in v.get('footer', []):
        c.drawString(50, y, line); y -= 13
    c.save()

samples = []

# 1. clean, itemised, tax separate, explicit PO
make_pdf('01_northwind_clean.pdf', dict(vendor='Northwind Industrial Supply Inc.', addr='4400 Foundry Road, Columbus, OH 43215',
  meta=[('Invoice No', 'INV-88213'), ('Invoice Date', '03 November 2026'), ('Due Date', '03 December 2026'), ('PO Number', 'PO-4501'), ('Bill To', 'Harbor & Main Manufacturing')],
  items=[('Hex bolts M10 (box of 500)', '10', '450.00', '4,500.00'), ('Torque wrench set', '4', '1,000.00', '4,000.00'), ('Safety gloves (pair)', '100', '30.00', '3,000.00')],
  totals=[('Subtotal', '11,500.00'), ('Sales tax (8%)', '920.00'), ('Total Due (USD)', '12,420.00')],
  footer=['Payment terms: Net 30', 'Remit to: First Harbor Bank, account ending 4821']))
samples.append(dict(file='01_northwind_clean.pdf', title='Clean invoice, explicit PO, exact match', expect='approved',
  truth=dict(vendor_name='Northwind Industrial Supply Inc.', invoice_number='INV-88213', invoice_date='2026-11-03', due_date='2026-12-03', currency='USD', subtotal=11500.0, tax=920.0, total=12420.0, po_reference='PO-4501', bank_account_last4='4821', description='Hex bolts, torque wrench set, safety gloves')))

# 2. Bluepeak instalment 1: bundled single line, partial against a big PO
make_pdf('02_bluepeak_instalment1.pdf', dict(vendor='Bluepeak Cloud Services LLC', addr='900 Skyline Ave, Seattle, WA 98101', font='Times-Roman',
  title='Tax Invoice', meta=[('Invoice #', 'BP-1041'), ('Date', '01 October 2026'), ('Payment due', '31 October 2026'), ('Your reference', 'Purchase Order PO-4502')],
  items=[('Cloud hosting, instalment 1 of 4 (annual plan)', '1', '25,000.00', '25,000.00')],
  totals=[('Total (tax included, USD)', '25,000.00')], footer=['Bank: account ending 7710']))
samples.append(dict(file='02_bluepeak_instalment1.pdf', title='Partial billing against a large PO (instalment 1 of 4)', expect='approved',
  truth=dict(vendor_name='Bluepeak Cloud Services LLC', invoice_number='BP-1041', invoice_date='2026-10-01', due_date='2026-10-31', currency='USD', subtotal=None, tax=None, total=25000.0, po_reference='PO-4502', bank_account_last4='7710', description='Cloud hosting instalment 1 of 4')))

# 3. Bluepeak instalment 2 with an overage: exceeds the remaining PO balance
make_pdf('03_bluepeak_overbill.pdf', dict(vendor='Bluepeak Cloud Services LLC', addr='900 Skyline Ave, Seattle, WA 98101', font='Times-Roman',
  title='Tax Invoice', meta=[('Invoice #', 'BP-1058'), ('Date', '05 November 2026'), ('Payment due', '05 December 2026'), ('Your reference', 'Purchase Order PO-4502')],
  items=[('Cloud hosting, instalment 2 of 4 (annual plan)', '1', '25,000.00', '25,000.00'), ('Capacity overage, October (burst compute)', '1', '60,000.00', '60,000.00')],
  totals=[('Total (tax included, USD)', '85,000.00')], footer=['Bank: account ending 7710']))
samples.append(dict(file='03_bluepeak_overbill.pdf', title='Edge case: invoice exceeds the remaining PO balance', expect='needs_review',
  truth=dict(vendor_name='Bluepeak Cloud Services LLC', invoice_number='BP-1058', invoice_date='2026-11-05', due_date='2026-12-05', currency='USD', subtotal=None, tax=None, total=85000.0, po_reference='PO-4502', bank_account_last4='7710', description='Cloud hosting instalment 2 plus capacity overage')))

# 4. scanned image, invoice number illegible / missing
make_pdf('_tmp_meridian.pdf', dict(vendor='Meridian Office Furnishings', addr='77 Grove Street, Austin, TX 78701', font='Courier',
  title='INVOICE', meta=[('Invoice No', None), ('Date', 'Nov 10, 2026'), ('Terms', 'Net 45'), ('Customer PO', 'PO-4503')],
  items=[('Ergonomic standing desk, oak', '10', '895.00', '8,950.00')],
  totals=[('TOTAL (incl. tax)', '$8,950.00')], footer=['Pay to account ending 3302', 'Thank you for your business']))
subprocess.run(['pdftoppm', '-r', '110', '-png', '-singlefile', os.path.join(OUT, '_tmp_meridian.pdf'), os.path.join(OUT, '_tmp_meridian')], check=True)
im = Image.open(os.path.join(OUT, '_tmp_meridian.png')).convert('L')
d = ImageDraw.Draw(im); d.ellipse((152, 196, 320, 215), fill=175)           # smudge where the invoice number should be
px = im.load()
for _ in range(14000):                                                       # speckle noise
    x, y = random.randrange(im.width), random.randrange(im.height); px[x, y] = random.choice((40, 200, 230))
im = im.filter(ImageFilter.GaussianBlur(0.7)).rotate(1.3, expand=True, fillcolor=245)
im.convert('RGB').save(os.path.join(OUT, '04_meridian_scanned.png'))
os.remove(os.path.join(OUT, '_tmp_meridian.pdf')); os.remove(os.path.join(OUT, '_tmp_meridian.png'))
samples.append(dict(file='04_meridian_scanned.png', title='Edge case: scanned image with the invoice number missing', expect='needs_info',
  truth=dict(vendor_name='Meridian Office Furnishings', invoice_number=None, invoice_date='2026-11-10', due_date=None, currency='USD', subtotal=None, tax=None, total=8950.0, po_reference='PO-4503', bank_account_last4='3302', description='Ergonomic standing desks')))

# 5. the same Northwind invoice sent again, different layout and number format
make_pdf('05_northwind_resend.pdf', dict(vendor='Northwind Industrial Supply', addr='4400 Foundry Road, Columbus, OH 43215', font='Courier',
  title='STATEMENT / INVOICE', meta=[('Bill No.', '88213'), ('Issued', '2026-11-03'), ('Cust. order', 'PO-4501')],
  items=[('Fasteners, wrench set and gloves (see attached)', '1', '11,500.00', '11,500.00')],
  totals=[('Tax 8%', '920.00'), ('Amount Due', '$12,420.00')], footer=['Reminder: payment due 12/03/2026']))
samples.append(dict(file='05_northwind_resend.pdf', title='Edge case: same invoice re-sent with a different number format', expect='rejected',
  truth=dict(vendor_name='Northwind Industrial Supply', invoice_number='88213', invoice_date='2026-11-03', due_date='2026-12-03', currency='USD', subtotal=11500.0, tax=920.0, total=12420.0, po_reference='PO-4501', bank_account_last4=None, description='Fasteners, wrench set and gloves')))

# 6. bank details changed
make_pdf('06_apex_bank_change.pdf', dict(vendor='Apex Logistics Partners', addr='12 Harbour Way, Newark, NJ 07102',
  meta=[('Invoice Number', 'ALP-7731'), ('Invoice Date', '12 November 2026'), ('Due Date', '12 December 2026'), ('PO Ref', 'PO-4504')],
  note_lines=['NOTICE: our banking details have changed. Please pay to the account below from now on.'],
  items=[('Freight and warehousing, Q4 2026', '1', '15,300.00', '15,300.00')],
  totals=[('Total Due (USD)', '15,300.00')], footer=['New bank account ending 5520 (Lakeview Credit Union)']))
samples.append(dict(file='06_apex_bank_change.pdf', title='Edge case: amount matches but bank details changed', expect='needs_review',
  truth=dict(vendor_name='Apex Logistics Partners', invoice_number='ALP-7731', invoice_date='2026-11-12', due_date='2026-12-12', currency='USD', subtotal=None, tax=None, total=15300.0, po_reference='PO-4504', bank_account_last4='5520', description='Freight and warehousing Q4 2026')))

# 7. no PO number printed, amount slightly different from the PO
make_pdf('07_northwind_implied_po.pdf', dict(vendor='Northwind Industrial Supply Inc.', addr='4400 Foundry Road, Columbus, OH 43215',
  meta=[('Invoice No', 'NW-90412'), ('Invoice Date', '15 November 2026'), ('Due Date', '15 December 2026'), ('Re', 'your October safety equipment order')],
  items=[('Hard hats, class E', '60', '24.00', '1,440.00'), ('High-visibility safety vests', '80', '18.50', '1,480.00'), ('Steel-toe boots (pair)', '20', '142.426', '2,848.52')],
  totals=[('Subtotal', '5,768.52'), ('Sales tax (8%)', '461.48'), ('Total Due (USD)', '6,230.00')], footer=['Remit to account ending 4821']))
samples.append(dict(file='07_northwind_implied_po.pdf', title='Edge case: no PO number, amount slightly different from the PO', expect='approved',
  truth=dict(vendor_name='Northwind Industrial Supply Inc.', invoice_number='NW-90412', invoice_date='2026-11-15', due_date='2026-12-15', currency='USD', subtotal=5768.52, tax=461.48, total=6230.0, po_reference=None, bank_account_last4='4821', description='Hard hats, safety vests and steel-toe boots, October safety equipment order')))

# 8. vendor not on the approved list
make_pdf('08_greyline_unapproved.pdf', dict(vendor='Greyline Consulting Group', addr='31 Bay Street, Boston, MA 02110',
  meta=[('Invoice No', 'GCG-2203'), ('Invoice Date', '18 November 2026'), ('Due Date', '18 December 2026')],
  items=[('Strategy consulting, November', '40 h', '120.00', '4,800.00')],
  totals=[('Total Due (USD)', '4,800.00')], footer=['Remit to account ending 6644']))
samples.append(dict(file='08_greyline_unapproved.pdf', title='Edge case: vendor is not on the approved list', expect='rejected',
  truth=dict(vendor_name='Greyline Consulting Group', invoice_number='GCG-2203', invoice_date='2026-11-18', due_date='2026-12-18', currency='USD', subtotal=None, tax=None, total=4800.0, po_reference=None, bank_account_last4='6644', description='Strategy consulting November')))

json.dump(samples, open(os.path.join(OUT, 'manifest.json'), 'w'), indent=2)
print('generated', len(samples), 'samples')

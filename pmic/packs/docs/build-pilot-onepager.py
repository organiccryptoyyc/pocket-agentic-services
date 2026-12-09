"""One-page pilot invitation for PMIC Supplier Intelligence, with a QR code to the pilot page.

    python pmic/packs/docs/build-pilot-onepager.py [out.pdf]

Needs reportlab (pip install reportlab). Writes supplier-pilot-onepager.pdf next to this file.
"""
import os
import sys

from reportlab.graphics import renderPDF
from reportlab.graphics.barcode.qr import QrCodeWidget
from reportlab.graphics.shapes import Drawing
from reportlab.lib.colors import HexColor, white
from reportlab.lib.pagesizes import letter
from reportlab.lib.styles import ParagraphStyle
from reportlab.platypus import Frame, Paragraph, Spacer

PILOT_URL = "https://github.com/organiccryptoyyc/pocket-agentic-services/blob/main/pmic/packs/docs/supplier-pilot.md"

INK = HexColor("#1b2430")
MUTED = HexColor("#5b6675")
ACCENT = HexColor("#1f5fa8")
BAND = HexColor("#eef3f9")
RULE = HexColor("#d5dde7")

out = sys.argv[1] if len(sys.argv) > 1 else os.path.join(os.path.dirname(os.path.abspath(__file__)), "supplier-pilot-onepager.pdf")
W, H = letter
M = 48

from reportlab.pdfgen import canvas

c = canvas.Canvas(out, pagesize=letter)
c.setTitle("Pilot: federal supplier risk scores and change alerts")
c.setAuthor("PMIC Supplier Intelligence")
c.setSubject("30-day pilot invitation")

# Header band
c.setFillColor(ACCENT)
c.rect(0, H - 128, W, 128, stroke=0, fill=1)
c.setFillColor(white)
c.setFont("Helvetica", 10)
c.drawString(M, H - 40, "PMIC SUPPLIER INTELLIGENCE  ·  30-DAY PILOT")
c.setFont("Helvetica-Bold", 24)
c.drawString(M, H - 72, "Know when a federal supplier gets riskier")
c.setFont("Helvetica", 12.5)
c.drawString(M, H - 96, "Risk scores and change alerts for U.S. federal contractors, built from public records,")
c.drawString(M, H - 112, "with every point traced to the record behind it.")

s_body = ParagraphStyle("body", fontName="Helvetica", fontSize=10.5, leading=14.5, textColor=INK)
s_h = ParagraphStyle("h", fontName="Helvetica-Bold", fontSize=12, leading=16, textColor=ACCENT, spaceBefore=10, spaceAfter=4)
s_b = ParagraphStyle("b", parent=s_body, leftIndent=12, bulletIndent=0, spaceAfter=4)
s_small = ParagraphStyle("s", parent=s_body, fontSize=9, leading=12, textColor=MUTED)

def bullets(items):
    return [Paragraph(t, s_b, bulletText="•") for t in items]

story = [
    Paragraph("What you get", s_h),
    *bullets([
        "<b>A score for any federal supplier</b> by UEI, CIK, ticker or name: 0-100 with a band and a pass / warn / fail decision.",
        "<b>Every point explained.</b> Each deduction cites its records: 12 U.S. sanctions and export lists, EPA and OSHA enforcement, SEC filings and federal obligations.",
        "<b>A monitor.</b> Up to 25 suppliers re-scored every 12 hours for 30 days. A falling score, a worse band or a new warning sends a signed webhook, or waits in a feed you poll.",
        "<b>Fresh when it matters.</b> Every answer shows how old each score is, and one call re-scores up to 3 suppliers on demand.",
    ]),
    Paragraph("Who it is for", s_h),
    Paragraph("Supply chain and subcontract teams at prime contractors, government-contracting compliance consultants, "
              "procurement analytics vendors, and lenders or insurers with federal-contractor exposure.", s_body),
    Paragraph("The pilot", s_h),
    *bullets([
        "<b>30 days</b> on your own supplier list; setup takes a 20-minute call.",
        "<b>Pay per call</b>, a fraction of a cent each through Pocket Network. A 30-day watch on 25 suppliers is one call. No account, no subscription.",
        "<b>In return:</b> a short call at the end. Which scores surprised you, did an alert lead to an action, what is missing, and what would you pay?",
    ]),
]

# Left column, beside the QR panel
col_w = W - 2 * M - 196
frame = Frame(M, 200, col_w, H - 128 - 18 - 200, leftPadding=0, rightPadding=0, topPadding=0, bottomPadding=0, showBoundary=0)
frame.addFromList(story, c)
if story:
    raise SystemExit("content does not fit the page; shorten it")

# QR panel
px, pw = W - M - 176, 176
py, ph = H - 128 - 18 - 262, 262
c.setFillColor(BAND)
c.roundRect(px, py, pw, ph, 8, stroke=0, fill=1)
c.setFillColor(INK)
c.setFont("Helvetica-Bold", 13)
c.drawCentredString(px + pw / 2, py + ph - 28, "Scan to join the pilot")
qr = QrCodeWidget(PILOT_URL, barLevel="M")
b = qr.getBounds()
size = 148
d = Drawing(size, size, transform=[size / (b[2] - b[0]), 0, 0, size / (b[3] - b[1]), 0, 0])
d.add(qr)
c.setFillColor(white)
c.rect(px + (pw - size) / 2 - 4, py + 70 - 4, size + 8, size + 8, stroke=0, fill=1)
renderPDF.draw(d, c, px + (pw - size) / 2, py + 70)
pf = Frame(px + 12, py + 8, pw - 24, 56, leftPadding=0, rightPadding=0, topPadding=0, bottomPadding=0)
s_c = ParagraphStyle("c", parent=s_small, alignment=1)
pf.addFromList([Paragraph("What the service covers, the first calls, and how to sign up. Or reply to the person who sent you this.", s_c)], c)
c.linkURL(PILOT_URL, (px, py, px + pw, py + ph), relative=0)

# Example answer strip
ey = 92
c.setFillColor(BAND)
c.roundRect(M, ey, W - 2 * M, 96, 8, stroke=0, fill=1)
c.setFillColor(ACCENT)
c.setFont("Helvetica-Bold", 10)
c.drawString(M + 14, ey + 76, "A real answer, 2026-12-09")
c.setFillColor(INK)
c.setFont("Courier", 9.5)
for i, line in enumerate([
    'POST /v1/supplier/score  {"supplier": "lmt"}',
    "-> Lockheed Martin: 70 / 100, moderate, decision warn.",
    "   2 EPA facilities flagged as significant violators, 12 serious",
    "   OSHA violations in the window; each flag cites its records.",
]):
    c.drawString(M + 14, ey + 58 - i * 14, line)

# Footer
c.setStrokeColor(RULE)
c.line(M, 48, W - M, 48)
c.setFillColor(MUTED)
c.setFont("Helvetica", 8)
c.drawString(M, 36, "Sources: USAspending.gov, GLEIF, trade.gov Consolidated Screening List, EPA ECHO, U.S. Department of Labor, SEC EDGAR.")
c.drawString(M, 25, "Not covered: SAM.gov exclusions, court dockets, credit ratings, private-company financials. Not a credit, legal or investment opinion.")

c.showPage()
c.save()
print(out)

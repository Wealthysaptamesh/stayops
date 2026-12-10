/**
 * An issued invoice as a PDF, written directly: one page size, the two standard Helvetica fonts, text only. No library
 * and nothing fetched. It renders the invoice's stored snapshot, so a download always matches what was issued.
 */

export interface InvoiceForPdf {
  number: string;
  kind: string;
  issuedAt: Date | string;
  businessDate: string;
  snapshot: Record<string, unknown>;
}

interface TaxPart {
  code: string;
  rateBp: number;
  amountMinor: number;
}

interface Line {
  description?: string;
  serviceDate?: string;
  sac?: string;
  netMinor?: number;
  taxMinor?: number;
  grossMinor?: number;
  tax?: TaxPart[];
}

const PAGE_W = 595;
const PAGE_H = 842;
const MARGIN = 40;
const LEAD = 14;

/** The standard fonts cover Latin-1 only, so the rupee sign is written out and anything else becomes "?". */
function pdfText(value: unknown): string {
  return String(value ?? '')
    .replace(/₹/g, 'Rs. ')
    .replace(/[^\x20-\xff]/g, '?')
    .replace(/[\\()]/g, (c) => `\\${c}`);
}

const rupees = (minor: unknown) => {
  const n = Number(minor ?? 0) / 100;
  return `Rs. ${n.toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
};

const percent = (bp: number) => `${(bp / 100).toFixed(bp % 100 ? 2 : 0)}%`;

const clip = (s: string, max: number) => (s.length > max ? `${s.slice(0, max - 3)}...` : s);

/** One drawn line of text: x position, font, size and the text. */
type Draw = { x: number; bold?: boolean; size?: number; text: string };

export function invoicePdf(invoice: InvoiceForPdf): Buffer {
  const s = invoice.snapshot;
  const seller = (s.seller ?? {}) as Record<string, string | null>;
  const buyer = (s.buyer ?? {}) as Record<string, string | null>;
  const lines = (s.lines ?? []) as Line[];
  const split = (s.taxSplit ?? {}) as Record<string, number>;

  // Rows of text, each a list of pieces at fixed x positions. Paginated below.
  const rows: Draw[][] = [];
  const row = (...pieces: Draw[]) => rows.push(pieces);
  const gap = () => rows.push([]);

  row({ x: MARGIN, bold: true, size: 16, text: invoice.kind === 'credit_note' ? 'CREDIT NOTE' : 'TAX INVOICE' });
  gap();
  row({ x: MARGIN, bold: true, text: `Number: ${invoice.number}` }, { x: 330, text: `Date: ${invoice.businessDate}` });
  row({ x: MARGIN, text: `Reservation: ${s.reservationCode ?? ''}` }, { x: 330, text: `SAC: ${s.sac ?? ''}` });
  gap();
  row({ x: MARGIN, bold: true, text: 'From' }, { x: 330, bold: true, text: 'Bill to' });
  row({ x: MARGIN, text: clip(seller.legalName ?? '', 48) }, { x: 330, text: clip(buyer.name ?? '', 40) });
  row({ x: MARGIN, text: clip(seller.address ?? '', 48) }, { x: 330, text: buyer.gstin ? `GSTIN: ${buyer.gstin}` : 'GSTIN: not given' });
  row({ x: MARGIN, text: seller.gstStatus === 'not_registered' ? 'Not registered for GST' : `GSTIN: ${seller.taxRegistration ?? 'not set'}` });
  gap();
  row({ x: MARGIN, bold: true, text: 'Date' }, { x: 110, bold: true, text: 'Description' }, { x: 300, bold: true, text: 'Taxable' }, { x: 390, bold: true, text: 'Tax' }, { x: 470, bold: true, text: 'Total' });
  for (const l of lines) {
    row({ x: MARGIN, text: l.serviceDate ?? '' }, { x: 110, text: clip(l.description ?? '', 32) }, { x: 300, text: rupees(l.netMinor) }, { x: 390, text: rupees(l.taxMinor) }, { x: 470, text: rupees(l.grossMinor) });
    const parts = (l.tax ?? []).filter((p) => p.amountMinor !== 0 || p.rateBp !== 0);
    if (parts.length) row({ x: 110, size: 8, text: parts.map((p) => `${p.code} ${percent(p.rateBp)} ${rupees(p.amountMinor)}`).join('  ·  ') });
  }
  gap();
  row({ x: 300, text: 'Taxable value' }, { x: 470, text: rupees(s.netMinor) });
  for (const [code, amount] of Object.entries(split)) row({ x: 300, text: code }, { x: 470, text: rupees(amount) });
  row({ x: 300, text: 'Total tax' }, { x: 470, text: rupees(s.taxMinor) });
  row({ x: 300, bold: true, text: 'Invoice total' }, { x: 470, bold: true, text: rupees(s.grossMinor) });
  gap();
  row({ x: 300, text: 'Paid' }, { x: 470, text: rupees(s.paymentsMinor) });
  if (Number(s.refundsMinor ?? 0)) row({ x: 300, text: 'Refunded' }, { x: 470, text: rupees(s.refundsMinor) });
  row({ x: 300, bold: true, text: 'Balance' }, { x: 470, bold: true, text: rupees(s.balanceMinor) });
  gap();
  row({ x: MARGIN, size: 8, text: 'Issued by StayOps. This invoice is final; any correction is issued as a separate credit note.' });

  // Lay rows onto pages.
  const perPage = Math.floor((PAGE_H - 2 * MARGIN) / LEAD);
  const pages: Draw[][][] = [];
  for (let i = 0; i < rows.length; i += perPage) pages.push(rows.slice(i, i + perPage));

  const objects: string[] = [];
  const add = (body: string) => objects.push(body);
  add('<< /Type /Catalog /Pages 2 0 R >>');
  add(''); // pages, filled in once page objects are numbered
  add('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>');
  add('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica-Bold /Encoding /WinAnsiEncoding >>');
  const kids: number[] = [];
  for (const page of pages) {
    const ops: string[] = [];
    page.forEach((pieces, i) => {
      const y = PAGE_H - MARGIN - (i + 1) * LEAD;
      for (const p of pieces) ops.push(`BT /${p.bold ? 'F2' : 'F1'} ${p.size ?? 10} Tf ${p.x} ${y} Td (${pdfText(p.text)}) Tj ET`);
    });
    const stream = ops.join('\n');
    add(`<< /Length ${Buffer.byteLength(stream, 'latin1')} >>\nstream\n${stream}\nendstream`);
    const contents = objects.length;
    add(`<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${PAGE_W} ${PAGE_H}] /Resources << /Font << /F1 3 0 R /F2 4 0 R >> >> /Contents ${contents} 0 R >>`);
    kids.push(objects.length);
  }
  objects[1] = `<< /Type /Pages /Kids [${kids.map((k) => `${k} 0 R`).join(' ')}] /Count ${kids.length} >>`;

  let out = '%PDF-1.4\n';
  const offsets: number[] = [];
  objects.forEach((body, i) => {
    offsets.push(Buffer.byteLength(out, 'latin1'));
    out += `${i + 1} 0 obj\n${body}\nendobj\n`;
  });
  const xref = Buffer.byteLength(out, 'latin1');
  out += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n${offsets.map((o) => `${String(o).padStart(10, '0')} 00000 n \n`).join('')}`;
  out += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return Buffer.from(out, 'latin1');
}

import { PDFDocument, StandardFonts, rgb } from 'pdf-lib';

const TITLE = 'TG Tenders LLP \u2014 Client Tender Suggestion Report';
const PAGE = { width: 842, height: 595 };
const MARGIN = 36;
const NAVY = rgb(0.039, 0.149, 0.278);
const GREY = rgb(0.35, 0.4, 0.45);
const COLUMNS = [
  { key: 'n', label: '#', width: 26 },
  { key: 'bid', label: 'Bid / Title', width: 250 },
  { key: 'suggested', label: 'Suggested', width: 92 },
  { key: 'status', label: 'Status', width: 62 },
  { key: 'decided', label: 'Decided / Lag', width: 110 },
  { key: 'reason', label: 'Rejection Reason', width: 226 },
];
const WIN_ANSI_EXTRA = new Set(['\u2014', '\u2013', '\u2018', '\u2019', '\u201C', '\u201D', '\u2022', '\u2026']);

/** Standard PDF fonts only encode WinAnsi, so anything else becomes "?". */
export function pdfSafe(value) {
  return String(value ?? '')
    .replace(/[\r\n\t]+/g, ' ')
    .split('')
    .map((ch) => (ch.charCodeAt(0) <= 255 || WIN_ANSI_EXTRA.has(ch) ? ch : '?'))
    .join('');
}

export function istDate(value, withTime = false) {
  if (!value) return '\u2014';
  const at = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(at.getTime())) return '\u2014';
  return at.toLocaleString('en-IN', {
    timeZone: 'Asia/Kolkata',
    day: '2-digit',
    month: 'short',
    year: 'numeric',
    ...(withTime ? { hour: '2-digit', minute: '2-digit', hour12: true } : {}),
  });
}

export function suggestionPdfFilename(clientName, now = new Date()) {
  const day = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Kolkata' }).format(now);
  const safe = String(clientName || 'Client').replace(/[^A-Za-z0-9]+/g, '_').replace(/^_+|_+$/g, '') || 'Client';
  return `${safe}_Suggestions_Report_${day}.pdf`;
}

function wrap(font, text, size, maxWidth) {
  const words = pdfSafe(text).split(' ').filter(Boolean);
  const lines = [];
  let line = '';
  const push = () => { if (line) lines.push(line); line = ''; };
  for (const word of words) {
    let piece = word;
    while (font.widthOfTextAtSize(piece, size) > maxWidth) {
      let cut = piece.length - 1;
      while (cut > 1 && font.widthOfTextAtSize(piece.slice(0, cut), size) > maxWidth) cut -= 1;
      push();
      lines.push(piece.slice(0, cut));
      piece = piece.slice(cut);
    }
    const next = line ? `${line} ${piece}` : piece;
    if (font.widthOfTextAtSize(next, size) <= maxWidth) line = next;
    else { push(); line = piece; }
  }
  push();
  return lines.length ? lines : [''];
}

function statusLabel(decision) {
  if (decision === 'ACCEPTED') return 'Accepted';
  if (decision === 'REJECTED') return 'Rejected';
  return 'Pending';
}

export async function buildSuggestionPdf({ client = {}, summary = {}, rows = [], generatedAt = new Date() } = {}) {
  const pdf = await PDFDocument.create();
  const font = await pdf.embedFont(StandardFonts.Helvetica);
  const bold = await pdf.embedFont(StandardFonts.HelveticaBold);
  let page = pdf.addPage([PAGE.width, PAGE.height]);
  let y = PAGE.height - MARGIN;

  const text = (value, x, size, useFont = font, color = rgb(0.1, 0.1, 0.1)) => {
    page.drawText(pdfSafe(value), { x, y, size, font: useFont, color });
  };

  text(TITLE, MARGIN, 16, bold, NAVY);
  y -= 22;
  text(`Client: ${client.name || client.email || 'Unknown'}`, MARGIN, 11, bold);
  y -= 15;
  const info = [client.email, client.client_id].filter(Boolean).join('  |  ');
  if (info) { text(info, MARGIN, 9, font, GREY); y -= 13; }
  text(`Generated: ${istDate(generatedAt, true)} IST`, MARGIN, 9, font, GREY);
  y -= 20;

  const avg = summary.avg_response_lag_hours == null ? '\u2014' : `${summary.avg_response_lag_hours}h`;
  text(
    `Total Suggested: ${summary.total_suggested ?? 0}    Accepted: ${summary.accepted ?? 0}    Rejected: ${summary.rejected ?? 0}    Pending: ${summary.pending ?? 0}    Avg Response Lag: ${avg}`,
    MARGIN, 10, bold, NAVY,
  );
  y -= 22;

  const header = () => {
    page.drawRectangle({ x: MARGIN - 4, y: y - 5, width: PAGE.width - 2 * MARGIN + 8, height: 18, color: NAVY });
    let x = MARGIN;
    for (const col of COLUMNS) {
      text(col.label, x, 9, bold, rgb(1, 1, 1));
      x += col.width;
    }
    y -= 20;
  };
  header();

  if (!rows.length) {
    text('No tenders have been suggested to this client yet.', MARGIN, 10, font, GREY);
  }

  rows.forEach((row, index) => {
    const decided = row.decision === 'PENDING'
      ? `Waiting ${row.lag_label || '\u2014'}`
      : `${istDate(row.decided_at)} (${row.lag_label || '\u2014'})`;
    const cells = {
      n: [String(index + 1)],
      bid: wrap(font, `${row.bid_number || 'No bid no'} - ${row.title || 'Untitled tender'}`, 8.5, COLUMNS[1].width - 8),
      suggested: wrap(font, istDate(row.suggested_at), 8.5, COLUMNS[2].width - 6),
      status: [statusLabel(row.decision)],
      decided: wrap(font, decided, 8.5, COLUMNS[4].width - 6),
      reason: wrap(font, row.rejection_reason || '\u2014', 8.5, COLUMNS[5].width - 4),
    };
    const lines = Math.max(...Object.values(cells).map((c) => c.length));
    const height = lines * 11 + 6;
    if (y - height < MARGIN) {
      page = pdf.addPage([PAGE.width, PAGE.height]);
      y = PAGE.height - MARGIN;
      header();
    }
    let x = MARGIN;
    for (const col of COLUMNS) {
      const color = col.key === 'status'
        ? (row.decision === 'ACCEPTED' ? rgb(0.02, 0.45, 0.25) : row.decision === 'REJECTED' ? rgb(0.75, 0.1, 0.1) : rgb(0.7, 0.45, 0.02))
        : rgb(0.1, 0.1, 0.1);
      cells[col.key].forEach((line, i) => {
        page.drawText(line, { x, y: y - i * 11, size: 8.5, font: col.key === 'status' ? bold : font, color });
      });
      x += col.width;
    }
    y -= height;
    page.drawLine({
      start: { x: MARGIN - 4, y: y + 3 },
      end: { x: PAGE.width - MARGIN + 4, y: y + 3 },
      thickness: 0.4,
      color: rgb(0.85, 0.87, 0.9),
    });
  });

  const pages = pdf.getPages();
  pages.forEach((p, i) => {
    p.drawText(`TG Tenders LLP  |  Page ${i + 1} of ${pages.length}`, {
      x: MARGIN, y: 18, size: 8, font, color: GREY,
    });
  });
  return pdf.save();
}

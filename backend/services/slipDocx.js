/**
 * Word (.docx) version of the salary slip. Same content and order as the PDF
 * (services/slipPdf.js buildSlipContent), laid out with Word tables so it can be edited.
 */
const fs = require('fs');
const {
  AlignmentType,
  BorderStyle,
  Document,
  ImageRun,
  LineRuleType,
  Packer,
  Paragraph,
  ShadingType,
  Table,
  TableCell,
  TableLayoutType,
  TableRow,
  TextRun,
  VerticalAlign,
  WidthType,
} = require('docx');
const {
  COMPANY_ADDRESS,
  COMPANY_CONTACT,
  COMPANY_NAME,
  buildSlipContent,
  formatCurrency,
  normalizeSignature,
  numberToWords,
  resolveLogoPath,
} = require('./slipPdf');

const FONT = 'Arial';
const PAGE_WIDTH = 11906; // A4, DXA
const MARGIN = 800; // 40pt, as in the PDF
const WIDTH = PAGE_WIDTH - 2 * MARGIN;

const COLORS = {
  emerald: '047857',
  emeraldDark: '064e3b',
  emeraldSoft: 'ecfdf5',
  emeraldText: '059669',
  line: 'cbd5e1',
  labelBg: 'f8fafc',
  label: '475569',
  text: '334155',
  strong: '0f172a',
  muted: '64748b',
};

const LINE = { style: BorderStyle.SINGLE, size: 4, color: COLORS.line };
const NONE = { style: BorderStyle.NONE, size: 0, color: 'FFFFFF' };
const GRID_BORDERS = { top: LINE, bottom: LINE, left: LINE, right: LINE, insideHorizontal: LINE, insideVertical: LINE };
const NO_BORDERS = { top: NONE, bottom: NONE, left: NONE, right: NONE, insideHorizontal: NONE, insideVertical: NONE };
const CELL_MARGINS = { top: 70, bottom: 70, left: 140, right: 140 };

/** Reads pixel width/height from a PNG or JPEG so images keep their shape. */
function imageInfo(buffer) {
  if (!buffer || buffer.length < 24) return null;
  if (buffer.readUInt32BE(0) === 0x89504e47) {
    return { type: 'png', width: buffer.readUInt32BE(16), height: buffer.readUInt32BE(20) };
  }
  if (buffer[0] === 0xff && buffer[1] === 0xd8) {
    let offset = 2;
    while (offset + 9 < buffer.length) {
      if (buffer[offset] !== 0xff) {
        offset += 1;
        continue;
      }
      const marker = buffer[offset + 1];
      const length = buffer.readUInt16BE(offset + 2);
      const isFrame = marker >= 0xc0 && marker <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(marker);
      if (isFrame) {
        return { type: 'jpg', height: buffer.readUInt16BE(offset + 5), width: buffer.readUInt16BE(offset + 7) };
      }
      offset += 2 + length;
    }
  }
  return null;
}

/** Image scaled to fit a box given in points (as in the PDF); null if unreadable. */
function fittedImage(buffer, maxWidthPt, maxHeightPt) {
  const info = imageInfo(buffer);
  if (!info || !info.width || !info.height) return null;
  const scale = Math.min(maxWidthPt / info.width, maxHeightPt / info.height);
  const toPx = (pt) => Math.max(1, Math.round((pt * 96) / 72));
  return new ImageRun({
    type: info.type,
    data: buffer,
    transformation: { width: toPx(info.width * scale), height: toPx(info.height * scale) },
  });
}

function run(text, { size = 9, bold = false, italics = false, color = COLORS.strong } = {}) {
  return new TextRun({ text: String(text ?? ''), font: FONT, size: Math.round(size * 2), bold, italics, color });
}

function para(children, { align = AlignmentType.LEFT, before = 0, after = 0, border } = {}) {
  return new Paragraph({
    alignment: align,
    spacing: { before, after },
    border,
    children: Array.isArray(children) ? children : [children],
  });
}

/** Empty paragraph of an exact height (twips) to space blocks apart. */
function spacer(height) {
  return new Paragraph({
    spacing: { before: 0, after: 0, line: height, lineRule: LineRuleType.EXACT },
    children: [run('', { size: 1 })],
  });
}

function cell(children, width, { fill, align, vAlign = VerticalAlign.CENTER, borders, margins = CELL_MARGINS } = {}) {
  return new TableCell({
    width: { size: width, type: WidthType.DXA },
    shading: fill ? { type: ShadingType.CLEAR, color: 'auto', fill } : undefined,
    verticalAlign: vAlign,
    margins,
    borders,
    children: (Array.isArray(children) ? children : [children]).map((child) =>
      child instanceof Paragraph ? child : para(child, { align }),
    ),
  });
}

function table(columnWidths, rows, { borders = GRID_BORDERS, alignment } = {}) {
  return new Table({
    width: { size: columnWidths.reduce((sum, w) => sum + w, 0), type: WidthType.DXA },
    columnWidths,
    layout: TableLayoutType.FIXED,
    borders,
    alignment,
    rows,
  });
}

function header() {
  const logoPath = resolveLogoPath();
  const logo = logoPath ? fittedImage(fs.readFileSync(logoPath), 140, 48) : null;
  const logoWidth = 3000;
  const textWidth = WIDTH - logoWidth;

  const companyLines = [
    para(run(COMPANY_NAME, { size: 16, bold: true, color: COLORS.emeraldDark }), { after: 60 }),
    para(run(COMPANY_ADDRESS, { size: 8, color: COLORS.muted }), { after: 20 }),
    para(run(COMPANY_CONTACT, { size: 8, color: COLORS.muted })),
  ];
  const noPad = { top: 0, bottom: 0, left: 0, right: 0 };

  return [
    table(
      [textWidth, logoWidth],
      [
        new TableRow({
          children: [
            cell(companyLines, textWidth, { margins: noPad }),
            cell(logo ? para(logo, { align: AlignmentType.RIGHT }) : para(run('')), logoWidth, { margins: noPad }),
          ],
        }),
      ],
      { borders: NO_BORDERS },
    ),
    para(run('', { size: 4 }), { after: 200, border: { bottom: { ...LINE, space: 6, size: 6 } } }),
    table(
      [3200],
      [
        new TableRow({
          children: [
            cell(run('SALARY SLIP', { size: 11.5, bold: true, color: COLORS.emeraldText }), 3200, {
              fill: COLORS.emeraldSoft,
              align: AlignmentType.CENTER,
              margins: { top: 90, bottom: 90, left: 140, right: 140 },
            }),
          ],
        }),
      ],
      { borders: NO_BORDERS, alignment: AlignmentType.CENTER },
    ),
  ];
}

/** Label/value grid; `columns` pairs per line, like drawKeyValueGrid in the PDF. */
function keyValueGrid(rows, { columns = 1, labelRatio = 0.36 } = {}) {
  const pairWidth = Math.floor(WIDTH / columns);
  const labelWidth = Math.round(pairWidth * labelRatio);
  const valueWidth = pairWidth - labelWidth;
  const widths = [];
  for (let c = 0; c < columns; c++) widths.push(labelWidth, valueWidth);
  widths[widths.length - 1] += WIDTH - pairWidth * columns;

  const lines = [];
  for (let i = 0; i < rows.length; i += columns) {
    const cells = [];
    for (let c = 0; c < columns; c++) {
      const [label = '', value = '', bold = false] = rows[i + c] || [];
      cells.push(
        cell(run(label, { bold: true, color: COLORS.label }), widths[c * 2], { fill: COLORS.labelBg }),
        cell(run(String(value ?? '-') || '-', { bold, color: COLORS.strong }), widths[c * 2 + 1]),
      );
    }
    lines.push(new TableRow({ children: cells }));
  }
  return table(widths, lines);
}

function payTable(content) {
  const amountWidth = 1920;
  const nameWidth = WIDTH / 2 - amountWidth;
  const widths = [nameWidth, amountWidth, nameWidth, amountWidth];
  const right = AlignmentType.RIGHT;

  const headerCell = (text, i, align) =>
    cell(run(text, { bold: true, color: 'FFFFFF' }), widths[i], { fill: COLORS.emerald, align });

  const rows = [
    new TableRow({
      tableHeader: true,
      children: [
        headerCell('EARNINGS', 0),
        headerCell('AMOUNT (Rs.)', 1, right),
        headerCell('DEDUCTIONS', 2),
        headerCell('AMOUNT (Rs.)', 3, right),
      ],
    }),
  ];

  const lineCount = Math.max(content.earnings.length, content.deductions.length);
  for (let i = 0; i < lineCount; i++) {
    const fill = i % 2 === 1 ? COLORS.labelBg : undefined;
    const pair = (item, offset) => {
      const [label, value] = item || [];
      return [
        cell(run(label ?? '', { color: COLORS.text }), widths[offset], { fill }),
        cell(run(item ? formatCurrency(value) : '', { bold: true }), widths[offset + 1], { fill, align: right }),
      ];
    };
    rows.push(new TableRow({ children: [...pair(content.earnings[i], 0), ...pair(content.deductions[i], 2)] }));
  }

  const total = (text, i, align) =>
    cell(run(text, { size: 9.5, bold: true, color: COLORS.emeraldDark }), widths[i], { fill: COLORS.emeraldSoft, align });
  rows.push(
    new TableRow({
      children: [
        total('Gross Earnings', 0),
        total(formatCurrency(content.gross), 1, right),
        total('Total Deductions', 2),
        total(formatCurrency(content.totalDeductions), 3, right),
      ],
    }),
  );

  return table(widths, rows);
}

function netBand(netAmount) {
  const amountWidth = 3800;
  const textWidth = WIDTH - amountWidth;
  const fill = COLORS.emeraldDark;
  const pad = { top: 160, bottom: 160, left: 280, right: 280 };
  // Borders in the band colour, so no seam shows between the two cells.
  const edge = { style: BorderStyle.SINGLE, size: 4, color: fill };
  const bandBorders = { top: edge, bottom: edge, left: edge, right: edge, insideHorizontal: edge, insideVertical: edge };
  return table(
    [textWidth, amountWidth],
    [
      new TableRow({
        children: [
          cell(
            [
              para(run('NET SALARY PAYABLE', { size: 10, bold: true, color: 'a7f3d0' }), { after: 80 }),
              para(run(numberToWords(netAmount), { size: 8.5, color: COLORS.emeraldSoft })),
            ],
            textWidth,
            { fill, margins: pad },
          ),
          cell(run(`Rs. ${formatCurrency(netAmount)}`, { size: 17, bold: true, color: 'FFFFFF' }), amountWidth, {
            fill,
            align: AlignmentType.RIGHT,
            margins: pad,
          }),
        ],
      }),
    ],
    { borders: bandBorders },
  );
}

function sectionTitle(text) {
  return para(run(text, { size: 10.5, bold: true, color: COLORS.emerald }), { before: 360, after: 100 });
}

function signatureBlock(signatureBuffer) {
  const image = signatureBuffer ? fittedImage(signatureBuffer, 130, 48) : null;
  if (!image) {
    return [
      para(
        run('This is a computer-generated salary slip and does not require a signature.', {
          italics: true,
          color: COLORS.muted,
        }),
        { align: AlignmentType.CENTER, before: 560 },
      ),
    ];
  }

  const blockWidth = 3300;
  return [
    spacer(500),
    table(
      [blockWidth],
      [
        new TableRow({
          children: [
            cell(
              [
                para(image, { align: AlignmentType.CENTER }),
                para(run('Authorized Signatory', { size: 9.5, bold: true }), {
                  align: AlignmentType.CENTER,
                  border: { top: { ...LINE, size: 6, space: 6 } },
                }),
              ],
              blockWidth,
              { margins: { top: 0, bottom: 0, left: 0, right: 0 } },
            ),
          ],
        }),
      ],
      { borders: NO_BORDERS, alignment: AlignmentType.RIGHT },
    ),
  ];
}

/**
 * Same arguments as generateSalarySlipPDF; resolves to a .docx Buffer.
 * @param {object} employeeRecord
 * @param {object} periodRecord
 * @param {object} [options]
 * @param {boolean} [options.includeSignature]
 * @param {Buffer|string} [options.signature]
 */
function generateSalarySlipDocx(employeeRecord, periodRecord, options = {}) {
  const content = buildSlipContent(employeeRecord, periodRecord);
  const signatureBuffer = options.includeSignature ? normalizeSignature(options.signature) : null;

  const children = [
    ...header(),
    spacer(260),
    keyValueGrid(content.details, { columns: 1, labelRatio: 0.3 }),
    spacer(360),
    payTable(content),
    spacer(280),
    netBand(content.netAmount),
  ];

  if (content.ctc) {
    children.push(sectionTitle('Employer Contributions (Part of CTC)'), keyValueGrid(content.ctc, { columns: 2, labelRatio: 0.55 }));
  }
  children.push(
    sectionTitle('Leave & Attendance Summary'),
    keyValueGrid(content.attendance, { columns: 2, labelRatio: 0.55 }),
    ...signatureBlock(signatureBuffer),
  );

  const doc = new Document({
    creator: COMPANY_NAME,
    title: 'Salary Slip',
    styles: {
      default: {
        document: {
          run: { font: FONT, size: 18 },
          paragraph: { spacing: { before: 0, after: 0 } },
        },
      },
    },
    sections: [
      {
        properties: {
          page: {
            size: { width: PAGE_WIDTH, height: 16838 },
            margin: { top: 640, bottom: 640, left: MARGIN, right: MARGIN },
          },
        },
        children,
      },
    ],
  });

  return Packer.toBuffer(doc);
}

module.exports = { generateSalarySlipDocx };

const PDFDocument = require('pdfkit');
const fs = require('fs');
const path = require('path');

const COMPANY_NAME = 'NANDINI HERBAL CARE PVT. LTD.';
const COMPANY_ADDRESS = 'S-201, SIGNATURE COMPLEX, ZYDUS HOSPITAL ROAD, THALTEJ, AHMEDABAD 380059';
const COMPANY_CONTACT = 'info@nandiniherbalcare.com   |   +91 99988 74048';

const SHORT_MONTHS = [
  'JAN', 'FEB', 'MAR', 'APR', 'MAY', 'JUN',
  'JUL', 'AUG', 'SEP', 'OCT', 'NOV', 'DEC',
];

// Only these months use the New Format (with CTC); every other month uses the Old Format.
const NEW_FORMAT_PERIODS = [
  { year: 2026, month: 5 },
  { year: 2026, month: 6 },
];

function usesNewFormat(period) {
  const year = Number(period?.year);
  const month = Number(period?.month);
  return NEW_FORMAT_PERIODS.some((p) => p.year === year && p.month === month);
}

function toNumber(value) {
  const parsed = Number(value || 0);
  return Number.isFinite(parsed) ? parsed : 0;
}

function formatCurrency(amount) {
  return Number(Math.round(toNumber(amount) * 100) / 100).toLocaleString('en-IN', {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  });
}

function formatUanDisplay(uan) {
  const text = String(uan || '').trim();
  if (!text) return '-';
  const upper = text.toUpperCase();
  if (['NA', 'N/A', 'NIL', 'NONE', '-', '0'].includes(upper)) return '-';
  return text;
}

function formatShortMonthYear(period) {
  const monthNum = Number(period?.month);
  const yearNum = Number(period?.year);
  if (monthNum >= 1 && monthNum <= 12 && yearNum) {
    const shortMonth = SHORT_MONTHS[monthNum - 1];
    const shortYear = String(yearNum).slice(-2);
    return `${shortMonth}-${shortYear}`;
  }
  const label = String(period?.label || '').trim();
  const match = label.match(/^([A-Za-z]+)\s*[-\/ ]\s*(\d{2,4})$/);
  if (match) {
    return `${match[1].slice(0, 3).toUpperCase()}-${match[2].slice(-2)}`;
  }
  return label.toUpperCase() || '-';
}

function numberToWords(num) {
  const value = Math.round(toNumber(num));
  if (value === 0) return 'Rupees Zero Only';
  if (value < 0) return `Minus ${numberToWords(Math.abs(value))}`;

  const ones = ['', 'One', 'Two', 'Three', 'Four', 'Five', 'Six', 'Seven', 'Eight', 'Nine', 'Ten', 'Eleven', 'Twelve', 'Thirteen', 'Fourteen', 'Fifteen', 'Sixteen', 'Seventeen', 'Eighteen', 'Nineteen'];
  const tens = ['', '', 'Twenty', 'Thirty', 'Forty', 'Fifty', 'Sixty', 'Seventy', 'Eighty', 'Ninety'];

  function convert(n) {
    if (n < 20) return ones[n];
    if (n < 100) return tens[Math.floor(n / 10)] + (n % 10 ? ` ${ones[n % 10]}` : '');
    if (n < 1000) return ones[Math.floor(n / 100)] + ' Hundred' + (n % 100 ? ` ${convert(n % 100)}` : '');
    if (n < 100000) return convert(Math.floor(n / 1000)) + ' Thousand' + (n % 1000 ? ` ${convert(n % 1000)}` : '');
    if (n < 10000000) return convert(Math.floor(n / 100000)) + ' Lakh' + (n % 100000 ? ` ${convert(n % 100000)}` : '');
    return convert(Math.floor(n / 10000000)) + ' Crore' + (n % 10000000 ? ` ${convert(n % 10000000)}` : '');
  }

  return `Rupees ${convert(value)} Only`;
}

function sanitizeFilename(name) {
  return String(name || 'salary-slip')
    .replace(/[^a-zA-Z0-9.\- ]/g, '')
    .trim()
    .replace(/\s+/g, '_');
}

function createSlipFilename(employee, period, extension = 'pdf') {
  const monthYear = `${String(period.label || `${period.month}-${period.year}`).replace(/\s+/g, '-')}`;
  return `${sanitizeFilename(employee.employeeName)}_Salary_Slip_${monthYear}.${extension}`;
}

function getPlainRecord(record) {
  return typeof record.toJSON === 'function' ? record.toJSON() : record;
}

function resolveLogoPath() {
  const publicDir = path.join(__dirname, '..', 'public');
  const candidates = ['logo.png', 'logo.jpg', 'logo.jpeg'];
  for (const name of candidates) {
    const candidate = path.join(publicDir, name);
    if (fs.existsSync(candidate)) return candidate;
  }
  return null;
}

/**
 * Accepts either a Buffer or a base64 data URL string and returns a Buffer that
 * PDFKit can embed, or null when the input is missing/unrecognized.
 */
function normalizeSignature(signature) {
  if (!signature) return null;
  if (Buffer.isBuffer(signature)) return signature;

  if (typeof signature === 'string') {
    const match = signature.match(/^data:image\/[a-zA-Z+]+;base64,(.+)$/);
    if (match) {
      try {
        return Buffer.from(match[1], 'base64');
      } catch {
        return null;
      }
    }
  }

  return null;
}

/**
 * Shared emerald header with company logo (backend/public/logo.jpg), company details,
 * subtle divider, and centered SALARY SLIP pill. Returns the Y coordinate for the next block.
 */
function drawEmeraldHeader(doc, leftMargin, pageWidth) {
  const rightEdge = leftMargin + pageWidth;

  // Top Accent Bar (Emerald)
  doc.rect(0, 0, doc.page.width, 8).fill('#047857');

  const logoPath = resolveLogoPath();
  let hasLogo = false;

  if (logoPath) {
    try {
      const logoW = 140;
      const logoH = 48;
      doc.image(logoPath, rightEdge - logoW, 24, {
        fit: [logoW, logoH],
        align: 'right',
        valign: 'center',
      });
      hasLogo = true;
    } catch {
      hasLogo = false;
    }
  }

  if (hasLogo) {
    const textW = pageWidth - 155;
    doc.fontSize(16).font('Helvetica-Bold').fillColor('#064e3b')
      .text(COMPANY_NAME, leftMargin, 28, { width: textW, lineBreak: false });
    doc.fontSize(8).font('Helvetica').fillColor('#64748b')
      .text(COMPANY_ADDRESS, leftMargin, 50, { width: textW });
    doc.fontSize(8).font('Helvetica').fillColor('#64748b')
      .text(COMPANY_CONTACT, leftMargin, 63, { width: textW });
  } else {
    doc.fontSize(22).font('Helvetica-Bold').fillColor('#064e3b')
      .text(COMPANY_NAME, leftMargin, 34, { align: 'center', width: pageWidth });
    doc.fontSize(8.5).font('Helvetica').fillColor('#64748b')
      .text(COMPANY_ADDRESS, leftMargin, 60, { align: 'center', width: pageWidth });
  }

  // Subtle divider line below header
  doc.lineWidth(0.8).moveTo(leftMargin, 84).lineTo(rightEdge, 84).stroke('#cbd5e1');

  // Salary Slip Title Pill
  doc.roundedRect(leftMargin + pageWidth / 2 - 80, 96, 160, 26, 13).fill('#ecfdf5');
  doc.fontSize(11.5).font('Helvetica-Bold').fillColor('#059669')
    .text('SALARY SLIP', leftMargin, 104, { align: 'center', width: pageWidth });

  return 136;
}

function roundMoney(value) {
  return Math.round(toNumber(value) * 100) / 100;
}

function formatDays(value) {
  return String(Math.round(toNumber(value) * 100) / 100);
}

function daysInMonth(period) {
  const year = Number(period?.year);
  const month = Number(period?.month);
  if (!year || !month) return 0;
  return new Date(year, month, 0).getDate();
}

/**
 * The master sheet changed its columns in MAY 2026: before that every month carries fixed
 * Basic / HRA / Conv. / Medical / Special Allo. plus Present / W-off / Other All. days; from
 * MAY 2026 on it carries payable Basic / H.R.A. / Over Time plus Days Attended / NCP Days.
 */
function usesMay2026SheetColumns(period) {
  const key = Number(period?.year) * 100 + Number(period?.month);
  return key >= 202605;
}

/**
 * Works out the rows of the Old Format slip from one employee record.
 * Pre-May-2026 sheets give the full-month (fixed) components, so each one is scaled by the
 * sheet's own earned TOTAL ÷ fixed TOTAL, the same ratio the sheet used for Gross.
 */
function computeOldFormatFigures(employee, period) {
  const monthDays = daysInMonth(period);
  // Gross 0 in the sheet means nothing was paid that month (exempted, held or 0 days attended):
  // the earnings rows must then be 0 too, never the full fixed salary.
  const unpaid = toNumber(employee.gross) <= 0;

  if (usesMay2026SheetColumns(period)) {
    // Payable Basic + H.R.A. = Actual Payable Salary. A few rows have payable Basic above the
    // actual payable amount (the sheet then shows a negative H.R.A.): cap Basic, H.R.A. = 0.
    const payable = unpaid ? 0 : toNumber(employee.earnedTotal);
    const basic = roundMoney(Math.min(toNumber(employee.earningBasic), payable));
    const hra = roundMoney(payable - basic);
    const overTime = unpaid ? 0 : toNumber(employee.otherAllowance);
    const totalDays = toNumber(employee.totalDays) || monthDays;
    const attended = toNumber(employee.presentDays);

    return {
      earnings: [
        ['Basic', basic],
        ['H.R.A', hra],
        ['Conveyance Allowance', 0],
        ['Medical Allowance', 0],
        ['Special Allowance', 0],
        ['Over Time', overTime],
      ],
      gross: unpaid ? 0 : toNumber(employee.gross),
      attendance: {
        monthDays: totalDays,
        present: attended,
        weekOff: 0,
        paidLeave: 0,
        paidDays: attended,
        lop: Math.max(0, totalDays - attended),
      },
    };
  }

  const fixedParts = [
    ['Basic', toNumber(employee.basic)],
    ['H.R.A', toNumber(employee.hra)],
    ['Conveyance Allowance', toNumber(employee.conveyance)],
    ['Medical Allowance', toNumber(employee.medical)],
    ['Special Allowance', toNumber(employee.specialAllowance)],
  ];
  // The components themselves are the base: in a few rows the sheet's fixed TOTAL column was
  // left at an old figure (e.g. 67,000 while Basic + HRA + Conv. + Medical = 73,000).
  const fixedSum = fixedParts.reduce((sum, [, value]) => sum + value, 0);
  const fixedTotal = fixedSum || toNumber(employee.totalEarningsFixed) || toNumber(employee.salaryAmount);
  const earnedTotal = toNumber(employee.earnedTotal);
  const paidDays = toNumber(employee.totalDays);

  const ratio = !unpaid && fixedTotal > 0 ? earnedTotal / fixedTotal : 0;

  const earned = fixedParts.map(([label, value]) => [label, roundMoney(value * ratio)]);

  // Keep the rows adding up to the sheet's earned TOTAL after rounding to paise.
  if (!unpaid && earnedTotal > 0 && fixedSum > 0) {
    const diff = roundMoney(earnedTotal - earned.reduce((sum, [, value]) => sum + value, 0));
    const target = earned.find(([, value]) => value > 0);
    if (target && diff !== 0 && Math.abs(diff) < 1) target[1] = roundMoney(target[1] + diff);
  }

  const otherAllowance = unpaid ? 0 : toNumber(employee.otherAllowance);
  earned.push(['Other Allowance', otherAllowance]);

  return {
    earnings: earned,
    gross: unpaid ? 0 : toNumber(employee.gross),
    attendance: {
      monthDays,
      present: toNumber(employee.presentDays),
      weekOff: toNumber(employee.weekOff),
      paidLeave: toNumber(employee.otherAllowanceDays),
      paidDays,
      lop: Math.max(0, monthDays - paidDays),
    },
  };
}

/**
 * New Format (May & June 2026 only): earnings are Basic and H.R.A. only.
 * - Employees marked "..>" in NEW POST (flag useGrossSalary, taken from the SEP 2026 sheet):
 *   Basic / H.R.A. / Gross come from the GROSS SALARY columns (full monthly salary).
 * - Everyone else: from ACTUAL PAYABLE SALARY (payable Basic, H.R.A. = the rest).
 * Net Pay and Total Deductions are always the sheet's own figures, never recalculated.
 * CTC = Gross + Employer PF + Employer ESI.
 */
function computeNewFormatFigures(employee, period) {
  const { attendance } = computeOldFormatFigures(employee, period);
  let basic;
  let hra;
  let gross;

  if (employee.useGrossSalary) {
    basic = toNumber(employee.basic);
    hra = toNumber(employee.hra);
    gross = toNumber(employee.totalEarningsFixed) || basic + hra;
  } else {
    gross = toNumber(employee.earnedTotal);
    basic = roundMoney(Math.min(toNumber(employee.earningBasic), gross));
    hra = roundMoney(gross - basic);
  }

  const employerPf = toNumber(employee.pfEmployer);
  const employerEsi = toNumber(employee.esiEmployer);
  // In May and June 2026 the employer's PF share was recovered from the employee: the PF
  // deduction holds both shares (e.g. 1,800 + 1,800 = 3,600). That share is already inside
  // the gross, so it is not added again: Monthly CTC is the gross salary.
  const employerPfFromSalary = employerPf > 0 && toNumber(employee.pfEmployee) >= employerPf * 1.5;

  return {
    earnings: [
      ['Basic', basic],
      ['H.R.A', hra],
    ],
    gross,
    attendance,
    ctc: {
      employerPf,
      employerPfFromSalary,
      employerEsi,
      monthly: gross + (employerPfFromSalary ? 0 : employerPf) + employerEsi,
    },
  };
}

const OLD_LINE = '#cbd5e1';
const OLD_LABEL_BG = '#f8fafc';

function drawSectionTitle(doc, x, y, text) {
  doc.font('Helvetica-Bold').fontSize(10.5).fillColor('#047857').text(text, x, y, { lineBreak: false });
  return y + 17;
}

/**
 * Label | Value grid in the style of the reference slip. `columns` is 1 or 2 pairs per row.
 */
function drawKeyValueGrid(doc, x, y, width, rows, { columns = 1, rowHeight = 19, labelRatio = 0.36 } = {}) {
  const pairWidth = width / columns;
  const labelWidth = pairWidth * labelRatio;
  const lineCount = Math.ceil(rows.length / columns);

  rows.forEach(([label, value, bold], index) => {
    const col = index % columns;
    const line = Math.floor(index / columns);
    const cx = x + col * pairWidth;
    const cy = y + line * rowHeight;

    doc.rect(cx, cy, labelWidth, rowHeight).fill(OLD_LABEL_BG);
    doc.font('Helvetica-Bold').fontSize(9).fillColor('#475569')
      .text(label, cx + 8, cy + 5.5, { width: labelWidth - 12, lineBreak: false, ellipsis: true });
    doc.font(bold ? 'Helvetica-Bold' : 'Helvetica').fontSize(9).fillColor('#0f172a')
      .text(String(value ?? '-') || '-', cx + labelWidth + 8, cy + 5.5, {
        width: pairWidth - labelWidth - 14,
        lineBreak: false,
        ellipsis: true,
      });
  });

  const bottom = y + lineCount * rowHeight;
  doc.lineWidth(0.7);
  doc.rect(x, y, width, bottom - y).stroke(OLD_LINE);
  for (let i = 1; i < lineCount; i++) {
    doc.moveTo(x, y + i * rowHeight).lineTo(x + width, y + i * rowHeight).stroke(OLD_LINE);
  }
  for (let c = 0; c < columns; c++) {
    const cx = x + c * pairWidth;
    if (c > 0) doc.moveTo(cx, y).lineTo(cx, bottom).stroke(OLD_LINE);
    doc.moveTo(cx + labelWidth, y).lineTo(cx + labelWidth, bottom).stroke(OLD_LINE);
  }

  return bottom;
}

/**
 * Earnings | Amount | Deductions | Amount, every row shown (0.00 when the sheet has nothing),
 * with Gross Earnings / Total Deductions as the last row of the same table.
 */
function drawOldFormatPayTable(doc, x, y, width, earnings, deductions, gross, totalDeductions) {
  const headerH = 22;
  const rowH = 19;
  const totalH = 22;
  const half = width / 2;
  const amountW = 96;
  const nameW = half - amountW;
  const lines = Math.max(earnings.length, deductions.length);
  const bodyTop = y + headerH;
  const totalTop = bodyTop + lines * rowH;
  const bottom = totalTop + totalH;

  doc.rect(x, y, width, headerH).fill('#047857');
  for (let i = 1; i < lines; i += 2) doc.rect(x, bodyTop + i * rowH, width, rowH).fill('#f8fafc');
  doc.rect(x, totalTop, width, totalH).fill('#ecfdf5');

  doc.font('Helvetica-Bold').fontSize(9).fillColor('#ffffff');
  doc.text('EARNINGS', x + 8, y + 7, { lineBreak: false });
  doc.text('AMOUNT (Rs.)', x + nameW, y + 7, { width: amountW - 8, align: 'right' });
  doc.text('DEDUCTIONS', x + half + 8, y + 7, { lineBreak: false });
  doc.text('AMOUNT (Rs.)', x + half + nameW, y + 7, { width: amountW - 8, align: 'right' });

  const drawCell = (items, offset) => {
    items.forEach(([label, value], i) => {
      const ry = bodyTop + i * rowH + 5.5;
      doc.font('Helvetica').fontSize(9).fillColor('#334155')
        .text(label, x + offset + 8, ry, { width: nameW - 12, lineBreak: false, ellipsis: true });
      doc.font('Helvetica-Bold').fontSize(9).fillColor('#0f172a')
        .text(formatCurrency(value), x + offset + nameW, ry, { width: amountW - 8, align: 'right' });
    });
  };
  drawCell(earnings, 0);
  drawCell(deductions, half);

  doc.font('Helvetica-Bold').fontSize(9.5).fillColor('#064e3b');
  doc.text('Gross Earnings', x + 8, totalTop + 7, { lineBreak: false });
  doc.text(formatCurrency(gross), x + nameW, totalTop + 7, { width: amountW - 8, align: 'right' });
  doc.text('Total Deductions', x + half + 8, totalTop + 7, { lineBreak: false });
  doc.text(formatCurrency(totalDeductions), x + half + nameW, totalTop + 7, { width: amountW - 8, align: 'right' });

  doc.lineWidth(0.7);
  doc.rect(x, y, width, bottom - y).stroke(OLD_LINE);
  for (let i = 0; i <= lines; i++) {
    doc.moveTo(x, bodyTop + i * rowH).lineTo(x + width, bodyTop + i * rowH).stroke(OLD_LINE);
  }
  [nameW, half, half + nameW].forEach((dx) => {
    doc.moveTo(x + dx, bodyTop).lineTo(x + dx, bottom).stroke(OLD_LINE);
  });

  return bottom;
}

function drawSignatureOrNote(doc, leftMargin, pageWidth, sigY, includeSignature, signatureBuffer) {
  const tableRight = leftMargin + pageWidth;
  const sigBlockW = 165;
  const sigBlockX = tableRight - sigBlockW;

  if (includeSignature) {
    const imgMaxW = 130;
    const imgMaxH = 48;
    try {
      doc.image(signatureBuffer, sigBlockX + (sigBlockW - imgMaxW) / 2, sigY - imgMaxH - 2, {
        fit: [imgMaxW, imgMaxH],
        align: 'center',
        valign: 'bottom',
      });
    } catch {
      // Signature line only
    }
    doc.lineWidth(0.8).moveTo(sigBlockX, sigY).lineTo(tableRight, sigY).stroke(OLD_LINE);
    doc.fontSize(9.5).font('Helvetica-Bold').fillColor('#0f172a').text('Authorized Signatory', sigBlockX, sigY + 7, {
      width: sigBlockW,
      align: 'center',
    });
  } else {
    doc.fontSize(9).font('Helvetica-Oblique').fillColor('#64748b').text(
      'This is a computer-generated salary slip and does not require a signature.',
      leftMargin,
      sigY,
      { align: 'center', width: pageWidth },
    );
  }
}

/**
 * Draws one slip, laid out after the owner's reference slip: employee details grid,
 * Earnings / Deductions table with Gross and Total underneath, Net Salary Payable,
 * Employer Contributions & CTC (New Format only), and Leave & Attendance Summary.
 * `content` comes from buildSlipContent.
 */
function renderSlip(content, options = {}) {
  const signatureBuffer = options.includeSignature ? normalizeSignature(options.signature) : null;
  const includeSignature = Boolean(signatureBuffer);

  return new Promise((resolve, reject) => {
    const doc = new PDFDocument({ size: 'A4', margin: 40 });
    const chunks = [];

    doc.on('data', (chunk) => chunks.push(chunk));
    doc.on('end', () => resolve(Buffer.concat(chunks)));
    doc.on('error', reject);

    const leftMargin = 40;
    const pageWidth = doc.page.width - 80;

    let y = drawEmeraldHeader(doc, leftMargin, pageWidth) - 4;

    // Employee details
    y = drawKeyValueGrid(doc, leftMargin, y, pageWidth, content.details, { columns: 1, labelRatio: 0.3 });

    // Earnings & deductions
    y = drawOldFormatPayTable(
      doc,
      leftMargin,
      y + 18,
      pageWidth,
      content.earnings,
      content.deductions,
      content.gross,
      content.totalDeductions,
    );

    // Net salary payable band
    const { netAmount } = content;
    const bandY = y + 14;
    const bandH = 46;
    doc.roundedRect(leftMargin, bandY, pageWidth, bandH, 5).fill('#064e3b');
    doc.font('Helvetica-Bold').fontSize(10).fillColor('#a7f3d0')
      .text('NET SALARY PAYABLE', leftMargin + 14, bandY + 9, { lineBreak: false });
    doc.font('Helvetica').fontSize(8.5).fillColor('#ecfdf5')
      .text(numberToWords(netAmount), leftMargin + 14, bandY + 26, { width: pageWidth - 200, lineBreak: false, ellipsis: true });
    doc.font('Helvetica-Bold').fontSize(17).fillColor('#ffffff')
      .text(`Rs. ${formatCurrency(netAmount)}`, leftMargin + pageWidth - 194, bandY + 14, { width: 180, align: 'right' });
    y = bandY + bandH + 20;

    // Employer contributions & CTC (New Format only)
    if (content.ctc) {
      y = drawSectionTitle(doc, leftMargin, y, 'Employer Contributions (Part of CTC)');
      y = drawKeyValueGrid(doc, leftMargin, y, pageWidth, content.ctc, { columns: 2, labelRatio: 0.45 }) + 20;
    }

    // Leave & attendance
    y = drawSectionTitle(doc, leftMargin, y, 'Leave & Attendance Summary');
    y = drawKeyValueGrid(doc, leftMargin, y, pageWidth, content.attendance, { columns: 2, labelRatio: 0.55 });

    drawSignatureOrNote(doc, leftMargin, pageWidth, y + (includeSignature ? 78 : 34), includeSignature, signatureBuffer);

    doc.end();
  });
}

/**
 * Works out everything a slip shows, in display order, so the PDF and the Word slip
 * (services/slipDocx.js) print the same figures. Rows are [label, value, bold?].
 * - May 2026 and June 2026: New Format (Basic + H.R.A., with CTC)
 * - every other month: Old Format (no CTC)
 */
function buildSlipContent(employeeRecord, periodRecord) {
  const employee = getPlainRecord(employeeRecord);
  const period = getPlainRecord(periodRecord);
  const figures = usesNewFormat(period)
    ? computeNewFormatFigures(employee, period)
    : computeOldFormatFigures(employee, period);

  const deductions = [
    ['Provident Fund (EPF)', toNumber(employee.pfEmployee)],
    ['E.S.I.', toNumber(employee.esiEmployee)],
    ['Professional Tax', toNumber(employee.professionalTax)],
    ['Income Tax (TDS)', toNumber(employee.tds)],
  ];
  const att = figures.attendance;

  return {
    details: [
      ['Company Name', COMPANY_NAME],
      ['Employee Name', String(employee.employeeName || '-').toUpperCase(), true],
      ['Designation', String(employee.post || '-').toUpperCase()],
      ['Pay Period', period.label || formatShortMonthYear(period), true],
      ['PAN', String(employee.pan || '-').toUpperCase()],
      ['UAN', formatUanDisplay(employee.uanNumber)],
    ],
    earnings: figures.earnings,
    deductions,
    gross: figures.gross,
    totalDeductions:
      toNumber(employee.totalDeductions) || deductions.reduce((sum, [, value]) => sum + value, 0),
    netAmount: toNumber(employee.netAmount),
    ctc: figures.ctc
      ? [
          ['Gross Earnings', formatCurrency(figures.gross)],
          ['Employer ESI (3.25%)', formatCurrency(figures.ctc.employerEsi)],
          [
            'Employer PF (12%)',
            formatCurrency(figures.ctc.employerPf) + (figures.ctc.employerPfFromSalary ? ' (in PF deduction)' : ''),
          ],
          ['Monthly CTC', formatCurrency(figures.ctc.monthly), true],
        ]
      : null,
    attendance: [
      ['Days in Month', formatDays(att.monthDays)],
      ['Paid Leave Taken', formatDays(att.paidLeave)],
      ['Present Days', formatDays(att.present)],
      ['Total Paid Days', formatDays(att.paidDays), true],
      ['Week Off', formatDays(att.weekOff)],
      ['LOP Days', formatDays(att.lop)],
    ],
  };
}

/**
 * @param {object} employeeRecord
 * @param {object} periodRecord
 * @param {object} [options]
 * @param {boolean} [options.includeSignature] - whether to print the authorized signature
 * @param {Buffer|string} [options.signature] - signature image (Buffer or base64 data URL)
 */
function generateSalarySlipPDF(employeeRecord, periodRecord, options = {}) {
  return renderSlip(buildSlipContent(employeeRecord, periodRecord), options);
}

module.exports = {
  COMPANY_NAME,
  COMPANY_ADDRESS,
  COMPANY_CONTACT,
  buildSlipContent,
  createSlipFilename,
  formatCurrency,
  normalizeSignature,
  numberToWords,
  resolveLogoPath,
  generateSalarySlipPDF,
  sanitizeFilename,
  usesNewFormat,
  NEW_FORMAT_PERIODS,
};

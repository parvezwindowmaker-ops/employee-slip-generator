const path = require('path');
const XLSX = require('xlsx');

const MONTHS = [
  'January',
  'February',
  'March',
  'April',
  'May',
  'June',
  'July',
  'August',
  'September',
  'October',
  'November',
  'December',
];

const MONTH_ALIASES = new Map([
  ['JAN', 1],
  ['JANUARY', 1],
  ['FEB', 2],
  ['FEBRUARY', 2],
  ['MAR', 3],
  ['MARCH', 3],
  ['APR', 4],
  ['APRIL', 4],
  ['MAY', 5],
  ['JUN', 6],
  ['JUNE', 6],
  ['JUL', 7],
  ['JULY', 7],
  ['AUG', 8],
  ['AUGUST', 8],
  ['SEP', 9],
  ['SEPT', 9],
  ['SEPTEMBER', 9],
  ['OCT', 10],
  ['OCTOBER', 10],
  ['NOV', 11],
  ['NOVEMBER', 11],
  ['DEC', 12],
  ['DECEMBER', 12],
]);

/* ─── Sheet names that should be skipped (non-payroll sheets) ─── */
const SKIP_SHEET_PATTERNS = [
  /\bleft\b/i,
  /\bterminated?\b/i,
  /\bresigned?\b/i,
  /\bsummary\b/i,
  /\bmaster\b/i,
  /\bindex\b/i,
  /\btrail\s*sheet\b/i,
  /\bsheet\s*\d+$/i, // generic "Sheet1", "Sheet2" etc.
];

function cleanText(value) {
  if (value === null || value === undefined) return '';
  return String(value).replace(/\s+/g, ' ').trim();
}

function normalizeEmployeeKey(name) {
  return cleanText(name).toUpperCase().replace(/[^A-Z0-9]/g, '');
}

const BACKFILL_META_FIELDS = [
  'post',
  'departmentGroup',
  'uanNumber',
  'aadhar',
  'pan',
  'bankAccount',
  'ifsc',
  'mobile',
];

function isMeaningfulMeta(value, fieldName = '') {
  const text = cleanText(value);
  if (!text) return false;
  const upper = text.toUpperCase();
  if (['-', '--', 'NA', 'N/A', 'NIL', 'NONE', 'NULL', '0', '..', '..>', '*'].includes(upper)) {
    return false;
  }
  if (fieldName === 'uanNumber') {
    return /\d{6,}/.test(text);
  }
  return true;
}

function cleanMetaValue(value, fieldName = '') {
  const text = cleanText(value);
  return isMeaningfulMeta(text, fieldName) ? text : '';
}

/**
 * Designation: POST is the main column. The hidden NEW POST column (JUNE-25, MAY 2026+)
 * is used only when POST is blank, and only when it holds a real post name — the sheets
 * also keep salary figures ("19800"), "LEFT" and filler ("..>") in that column.
 */
function resolvePost(row, postCol, newPostCol) {
  const post = postCol >= 0 ? cleanMetaValue(row[postCol], 'post') : '';
  if (post) return post;
  if (newPostCol < 0) return '';
  const newPost = cleanMetaValue(row[newPostCol], 'post');
  if (!newPost) return '';
  if (!/[A-Za-z]/.test(newPost) || /^LEFT$/i.test(newPost)) return '';
  return newPost;
}

function normHeader(value) {
  return cleanText(value).toUpperCase();
}

function toNumber(value) {
  if (value === null || value === undefined || value === '') return 0;
  if (typeof value === 'number') return Number.isFinite(value) ? value : 0;

  const normalized = String(value).replace(/,/g, '').trim();
  if (!normalized) return 0;

  const parsed = Number(normalized);
  return Number.isFinite(parsed) ? parsed : 0;
}

function toInteger(value) {
  const parsed = Math.trunc(toNumber(value));
  return Number.isFinite(parsed) && parsed > 0 ? parsed : null;
}

function normalizeYear(value) {
  const parsed = toInteger(value);
  if (!parsed) return null;
  if (parsed < 100) return 2000 + parsed;
  return parsed;
}

function normalizeMonth(value) {
  if (!value) return null;
  const numeric = toInteger(value);
  if (numeric >= 1 && numeric <= 12) return numeric;

  const key = cleanText(value).toUpperCase().replace(/[^A-Z]/g, '');
  return MONTH_ALIASES.get(key) || null;
}

function periodLabel(month, year) {
  return `${MONTHS[month - 1]} ${year}`;
}

function detectPeriodFromText(text) {
  const normalized = cleanText(text).toUpperCase().replace(/[._-]+/g, ' ');
  if (!normalized) return null;

  const monthPattern = Array.from(MONTH_ALIASES.keys())
    .sort((a, b) => b.length - a.length)
    .join('|');
  // Match both "OCT 2026" and compact "AUG2026" / "SEP2026"
  const monthThenYear = new RegExp(`(?:^|\\b)(${monthPattern})\\D{0,12}?(\\d{2,4})(?:\\b|$)`);
  const yearThenMonth = new RegExp(`(?:^|\\b)(\\d{2,4})\\D{0,12}?(${monthPattern})(?:\\b|$)`);

  const firstMatch = normalized.match(monthThenYear);
  if (firstMatch) {
    const month = normalizeMonth(firstMatch[1]);
    const year = normalizeYear(firstMatch[2]);
    if (month && year >= 2000 && year <= 2100) {
      return { month, year };
    }
  }

  const secondMatch = normalized.match(yearThenMonth);
  if (secondMatch) {
    const month = normalizeMonth(secondMatch[2]);
    const year = normalizeYear(secondMatch[1]);
    if (month && year >= 2000 && year <= 2100) {
      return { month, year };
    }
  }

  return null;
}

function detectPeriod(rows, sheetName, fileName, overrides = {}) {
  const overrideMonth = normalizeMonth(overrides.month);
  const overrideYear = normalizeYear(overrides.year);

  if (overrideMonth && overrideYear) {
    return {
      month: overrideMonth,
      year: overrideYear,
      label: periodLabel(overrideMonth, overrideYear),
    };
  }

  const candidates = [
    sheetName,
    path.basename(fileName || '', path.extname(fileName || '')),
  ];

  rows.slice(0, 8).forEach((row) => {
    row.forEach((cell) => candidates.push(cell));
  });

  for (const candidate of candidates) {
    const detected = detectPeriodFromText(candidate);
    if (detected?.month && detected?.year) {
      return {
        month: detected.month,
        year: detected.year,
        label: periodLabel(detected.month, detected.year),
      };
    }
  }

  return null;
}

function isPfEligible(pfStatus, uanNumber, pfEmployee) {
  if (toNumber(pfEmployee) > 0) return true;
  const uan = cleanText(uanNumber).toUpperCase();
  if (uan && !['NO', 'N', 'NA', 'N/A', '0', '-'].includes(uan) && /\d{6,}/.test(uan)) {
    return true;
  }
  const value = cleanText(pfStatus).toUpperCase();
  if (!value || ['NO', 'N', 'NA', 'N/A', 'NON PF'].includes(value) || value.includes('EXEMPT') || value.includes('EXEPT') || value.includes('EXEPMT')) {
    return false;
  }
  return value.includes('PF') || value.includes('YES') || value === 'Y' || value === 'NEW';
}

function isHeaderRow(row) {
  if (!Array.isArray(row)) return false;
  const headers = row.map(normHeader);
  const hasGroup = headers.includes('GROUP');
  const hasName = headers.includes('EMPLOYEE NAME') || headers.includes('NAME');
  const hasBasic = headers.some((h) => h === 'BASIC' || h === 'EARNING BASIC');
  return (hasGroup && hasName) || (hasName && hasBasic);
}

/**
 * Dynamically detects whether a header row is the Legacy Multi-Allowance Schema
 * (2024 – April 2026) or the New Actual/Payable Schema (May 2026+), and returns
 * column indices for all fields.
 */
function buildLayoutFromHeaderRow(headerRow, headerRowIndex = 0) {
  const headers = headerRow.map(normHeader);

  const findCol = (predicate, startFrom = 0) => {
    for (let i = Math.max(0, startFrom); i < headers.length; i++) {
      if (predicate(headers[i], i)) return i;
    }
    return -1;
  };

  const isNewSchema = headers.some(
    (h) =>
      h === 'DAYS ATTENDED' ||
      h === 'NCP DAYS' ||
      h === 'ACTUAL PAYABLE SALARY' ||
      h === 'PAYABLE SALARY' ||
      h === 'NET PAY'
  );

  const nameCol = findCol((h) => h === 'EMPLOYEE NAME' || h === 'NAME');
  const groupCol = findCol((h) => h === 'GROUP');

  if (isNewSchema) {
    const postCol = findCol((h) => h === 'POST', groupCol >= 0 ? groupCol : 0);
    const newPostCol = findCol((h) => h === 'NEW POST');
    const statusCol = findCol((h) => h === 'STATUS', groupCol >= 0 ? groupCol : 0);
    const runningCol = findCol((h) => h.startsWith('RUN'), groupCol >= 0 ? groupCol : 0);
    const srCol = findCol((h) => h === 'SR. NO' || h === 'SR.' || h === 'SR NO', groupCol >= 0 ? groupCol : 0);
    const pfNoCol = findCol((h) => h === 'PF NO' || h === 'PF', groupCol >= 0 ? groupCol : 0);
    const uanCol = findCol((h) => h.startsWith('UAN'), groupCol >= 0 ? groupCol : 0);

    const afterName = nameCol >= 0 ? nameCol + 1 : 19;
    const totalDaysCol = findCol((h) => h === 'TOTAL DAYS', afterName);
    const daysAttendedCol = findCol((h) => h === 'DAYS ATTENDED', afterName);
    const ncpDaysCol = findCol((h) => h === 'NCP DAYS', afterName);
    const salaryAmountCol = findCol((h) => h === 'SALARY AMOUNT', afterName);
    const basicCol = findCol((h) => h === 'BASIC', afterName);
    const hraCol = findCol((h) => h === 'H.R.A' || h === 'H.R.A.' || h === 'HRA', afterName);
    const grossSalaryCol = findCol((h) => h === 'GROSS SALARY', afterName);
    const actualPayableCol = findCol((h) => h === 'ACTUAL PAYABLE SALARY', afterName);
    const afterActualPayable = actualPayableCol >= 0 ? actualPayableCol + 1 : afterName + 8;
    const payableBasicCol = findCol((h) => h === 'BASIC', afterActualPayable);
    const payableHraCol = findCol((h) => h === 'H.R.A' || h === 'H.R.A.' || h === 'HRA', afterActualPayable);
    const overtimeCol = findCol((h) => h === 'OVER TIME' || h === 'OVERTIME', afterActualPayable);
    const payableSalaryCol = findCol((h) => h === 'PAYABLE SALARY', afterActualPayable);

    const afterPayable = payableSalaryCol >= 0 ? payableSalaryCol + 1 : afterName + 12;
    const pfEmpCol = findCol((h) => h.includes('EMPLOYEE PORTION') || h.includes('P.F. 12%'), afterPayable);
    const esiEmpCol = findCol((h) => h.includes('ESI EMPLOYEE') || h.includes('0.75%'), afterPayable);
    const ptCol = findCol((h) => h.includes('TAX') || h === 'PT', afterPayable);
    const advanceCol = findCol((h) => h === 'ADVANCE', afterPayable);
    const mealCol = findCol((h) => h === 'MEAL', afterPayable);
    const storeCol = findCol((h) => h === 'STOTE' || h === 'STORE', afterPayable);
    const otherDedCol = findCol((h) => h === 'OTHER', storeCol >= 0 ? storeCol + 1 : afterPayable);
    const pfEmprCol = findCol((h) => h.includes('EMPLOYER PORTION') || h.includes('P.F. 13%'), afterPayable);
    const esiEmprCol = findCol((h) => h.includes('ESI EMPLOYER') || h.includes('3.25%'), afterPayable);
    const tdsCol = findCol((h) => h === 'TDS', afterPayable);
    const totalDedCol = findCol((h) => h.startsWith('TOTAL DED'), afterPayable);
    const netPayCol = findCol((h) => h === 'NET PAY' || h === 'NET AMOUNT', afterPayable);

    return {
      schema: 'new',
      headerRowIndex,
      nameCol,
      groupCol: groupCol >= 0 ? groupCol : nameCol - 8,
      postCol: postCol >= 0 ? postCol : nameCol - 7,
      newPostCol,
      statusCol: statusCol >= 0 ? statusCol : nameCol - 6,
      runningCol: runningCol >= 0 ? runningCol : nameCol - 5,
      srCol,
      pfNoCol,
      uanCol: uanCol >= 0 ? uanCol : nameCol - 2,
      totalDaysCol: totalDaysCol >= 0 ? totalDaysCol : nameCol + 1,
      daysAttendedCol: daysAttendedCol >= 0 ? daysAttendedCol : nameCol + 2,
      ncpDaysCol: ncpDaysCol >= 0 ? ncpDaysCol : nameCol + 3,
      salaryAmountCol: salaryAmountCol >= 0 ? salaryAmountCol : nameCol + 4,
      basicCol: basicCol >= 0 ? basicCol : nameCol + 5,
      hraCol: hraCol >= 0 ? hraCol : nameCol + 6,
      grossSalaryCol: grossSalaryCol >= 0 ? grossSalaryCol : nameCol + 7,
      actualPayableCol: actualPayableCol >= 0 ? actualPayableCol : nameCol + 8,
      payableBasicCol: payableBasicCol >= 0 ? payableBasicCol : nameCol + 9,
      payableHraCol: payableHraCol >= 0 ? payableHraCol : nameCol + 10,
      overtimeCol: overtimeCol >= 0 ? overtimeCol : nameCol + 11,
      payableSalaryCol: payableSalaryCol >= 0 ? payableSalaryCol : nameCol + 12,
      pfEmpCol: pfEmpCol >= 0 ? pfEmpCol : nameCol + 13,
      esiEmpCol: esiEmpCol >= 0 ? esiEmpCol : nameCol + 14,
      ptCol: ptCol >= 0 ? ptCol : nameCol + 15,
      advanceCol: advanceCol >= 0 ? advanceCol : nameCol + 16,
      mealCol: mealCol >= 0 ? mealCol : nameCol + 17,
      storeCol: storeCol >= 0 ? storeCol : nameCol + 18,
      otherDedCol: otherDedCol >= 0 ? otherDedCol : nameCol + 19,
      pfEmprCol: pfEmprCol >= 0 ? pfEmprCol : nameCol + 20,
      esiEmprCol: esiEmprCol >= 0 ? esiEmprCol : nameCol + 21,
      tdsCol,
      totalDedCol: totalDedCol >= 0 ? totalDedCol : nameCol + 23,
      netPayCol: netPayCol >= 0 ? netPayCol : nameCol + 24,
    };
  }

  // Legacy Multi-Allowance Schema (APR-24 through APRIL-26)
  const gCol = groupCol >= 0 ? groupCol : nameCol - 7;
  const postCol = findCol((h) => h === 'POST', gCol);
  const newPostCol = findCol((h) => h === 'NEW POST');
  const statusCol = findCol((h) => h === 'STATUS', gCol);
  const pfCol = findCol((h) => h === 'PF', gCol);
  const uanCol = findCol((h) => h.startsWith('UAN'), gCol);
  const srCol = findCol((h) => h === 'SR.' || h === 'SR. NO' || h === 'SR', gCol);
  const runningLeftCol = findCol((h) => h.includes('RUN') || h.includes('LEFT'), gCol);

  const afterName = nameCol + 1;
  const salaryAmountCol = findCol((h) => h === 'SALARY AMOUNT', afterName);
  const basicCol = findCol((h) => h === 'BASIC', afterName);
  const hraCol = findCol((h) => h === 'H.R.A' || h === 'H.R.A.' || h === 'HRA', afterName);
  const convCol = findCol((h) => h.startsWith('CONV'), afterName);
  const medicalCol = findCol((h) => h.startsWith('MEDICAL'), afterName);
  const specialAlloCol = findCol((h) => h.startsWith('SPECIAL'), afterName);
  const totalFixedCol = findCol((h) => h === 'TOTAL', specialAlloCol >= 0 ? specialAlloCol + 1 : afterName);
  const pfSalaryCol = findCol((h) => h === 'PF SALARY', afterName);
  const presentCol = findCol((h) => h === 'PRESENT', afterName);
  const weekOffCol = findCol((h) => h === 'W-OFF' || h === 'W OFF', afterName);
  const otherAllDaysCol = findCol((h) => h.startsWith('OTHER.') || h === 'OTHER. ALL', afterName);
  const totalDaysCol = findCol((h) => h === 'TOTAL DAYS', afterName);
  const afterTotalDays = totalDaysCol >= 0 ? totalDaysCol + 1 : nameCol + 13;
  const earnedTotalCol = findCol((h) => h === 'TOTAL', afterTotalDays);
  const otherAllowanceCol = findCol((h) => h === 'OTHER ALL', afterTotalDays);
  const grossCol = findCol((h) => h === 'GROSS', afterTotalDays);
  const earningBasicCol = findCol((h) => h === 'EARNING BASIC', afterTotalDays);
  const pfEmpCol = findCol((h) => h.includes('P.F. 12%'), afterTotalDays);
  const pfEmprCol = findCol((h) => h.includes('P.F. 13%') || h.includes('P.F. 12%'), pfEmpCol >= 0 ? pfEmpCol + 1 : afterTotalDays);
  const esiEmpCol = findCol((h) => h.includes('0.75%'), afterTotalDays);
  const esiEmprCol = findCol((h) => h.includes('3.25%'), afterTotalDays);
  const ptCol = findCol((h) => h === 'PT', afterTotalDays);
  const tdsCol = findCol((h) => h === 'TDS', afterTotalDays);
  const advanceCol = findCol((h) => h === 'ADVANCE', afterTotalDays);
  const mealCol = findCol((h) => h === 'MEAL', afterTotalDays);
  const storeCol = findCol((h) => h === 'STOTE' || h === 'STORE', afterTotalDays);
  const otherDedCol = findCol((h) => h === 'OTHER', storeCol >= 0 ? storeCol + 1 : afterTotalDays);
  const totalDedCol = findCol((h) => h === 'TOTAL', otherDedCol >= 0 ? otherDedCol + 1 : afterTotalDays);
  const netAmountCol = findCol((h) => h === 'NET AMOUNT' || h === 'NET PAY', afterTotalDays);

  const afterNet = netAmountCol >= 0 ? netAmountCol + 1 : nameCol + 29;
  const aadharCol = findCol((h) => h.includes('ADHAR') || h.includes('AADHAR'), afterNet);
  const panCol = findCol((h) => h.includes('PAN'), afterNet);
  const bankCol = findCol((h) => h.includes('BANK ACCOUNT'), afterNet);
  const ifscCol = findCol((h) => h.includes('IFSC'), afterNet);
  const mobileCol = findCol((h) => h.includes('MOBILE'), afterNet);

  return {
    schema: 'legacy',
    headerRowIndex,
    nameCol,
    groupCol: gCol,
    postCol: postCol >= 0 ? postCol : nameCol - 6,
    newPostCol,
    statusCol: statusCol >= 0 ? statusCol : nameCol - 5,
    pfCol: pfCol >= 0 ? pfCol : nameCol - 4,
    uanCol: uanCol >= 0 ? uanCol : nameCol - 3,
    srCol: srCol >= 0 ? srCol : nameCol - 2,
    runningLeftCol: runningLeftCol >= 0 ? runningLeftCol : nameCol - 1,
    salaryAmountCol: salaryAmountCol >= 0 ? salaryAmountCol : nameCol + 1,
    basicCol: basicCol >= 0 ? basicCol : nameCol + 2,
    hraCol: hraCol >= 0 ? hraCol : nameCol + 3,
    convCol: convCol >= 0 ? convCol : nameCol + 4,
    medicalCol: medicalCol >= 0 ? medicalCol : nameCol + 5,
    specialAlloCol: specialAlloCol >= 0 ? specialAlloCol : nameCol + 6,
    totalFixedCol: totalFixedCol >= 0 ? totalFixedCol : nameCol + 7,
    pfSalaryCol: pfSalaryCol >= 0 ? pfSalaryCol : nameCol + 8,
    presentCol: presentCol >= 0 ? presentCol : nameCol + 9,
    weekOffCol: weekOffCol >= 0 ? weekOffCol : nameCol + 10,
    otherAllDaysCol: otherAllDaysCol >= 0 ? otherAllDaysCol : nameCol + 11,
    totalDaysCol: totalDaysCol >= 0 ? totalDaysCol : nameCol + 12,
    earnedTotalCol: earnedTotalCol >= 0 ? earnedTotalCol : nameCol + 13,
    otherAllowanceCol: otherAllowanceCol >= 0 ? otherAllowanceCol : nameCol + 14,
    grossCol: grossCol >= 0 ? grossCol : nameCol + 15,
    earningBasicCol: earningBasicCol >= 0 ? earningBasicCol : nameCol + 16,
    pfEmpCol: pfEmpCol >= 0 ? pfEmpCol : nameCol + 17,
    pfEmprCol: pfEmprCol >= 0 ? pfEmprCol : nameCol + 18,
    esiEmpCol: esiEmpCol >= 0 ? esiEmpCol : nameCol + 19,
    esiEmprCol: esiEmprCol >= 0 ? esiEmprCol : nameCol + 20,
    ptCol: ptCol >= 0 ? ptCol : nameCol + 21,
    tdsCol: tdsCol >= 0 ? tdsCol : nameCol + 22,
    advanceCol: advanceCol >= 0 ? advanceCol : nameCol + 23,
    mealCol: mealCol >= 0 ? mealCol : nameCol + 24,
    storeCol: storeCol >= 0 ? storeCol : nameCol + 25,
    otherDedCol: otherDedCol >= 0 ? otherDedCol : nameCol + 26,
    totalDedCol: totalDedCol >= 0 ? totalDedCol : nameCol + 27,
    netAmountCol: netAmountCol >= 0 ? netAmountCol : nameCol + 28,
    aadharCol: aadharCol >= 0 ? aadharCol : nameCol + 30,
    panCol,
    bankCol: bankCol >= 0 ? bankCol : panCol >= 0 ? nameCol + 32 : nameCol + 31,
    ifscCol: ifscCol >= 0 ? ifscCol : panCol >= 0 ? nameCol + 33 : nameCol + 32,
    mobileCol: mobileCol >= 0 ? mobileCol : panCol >= 0 ? nameCol + 34 : nameCol + 33,
  };
}

function detectSheetLayout(rows) {
  for (let i = 0; i < Math.min(rows.length, 25); i++) {
    if (isHeaderRow(rows[i])) {
      return buildLayoutFromHeaderRow(rows[i], i);
    }
  }
  return null;
}

function isValidEmployeeName(name) {
  if (!name) return false;
  const upper = name.toUpperCase();
  if (
    upper === '*' ||
    upper === 'TOTAL' ||
    upper === 'EMP' ||
    upper === 'NAME' ||
    upper === 'EMPLOYEE NAME' ||
    upper === 'GRAND TOTAL'
  ) {
    return false;
  }
  // Must contain at least two alphabetic characters
  return /[A-Za-z]{2}/.test(name);
}

function parseEmployeeWithLayout(row, layout, fallbackSerial) {
  if (!Array.isArray(row) || isHeaderRow(row)) return null;

  const employeeName = cleanText(row[layout.nameCol]);
  if (!isValidEmployeeName(employeeName)) return null;

  // Check if this is a total/summary row
  const beforeNameUpper = row
    .slice(Math.max(0, layout.nameCol - 3), layout.nameCol + 1)
    .map(normHeader);
  if (beforeNameUpper.includes('EMP') && beforeNameUpper.includes('TOTAL')) {
    return null;
  }

  // Check if early margin columns explicitly mark this row as LEFT
  const marginEnd = Math.max(1, layout.groupCol);
  const hasMarginLeftMarker = row
    .slice(0, marginEnd)
    .some((cell) => normHeader(cell) === 'LEFT');

  if (layout.schema === 'new') {
    // Resolve serial number: check column right before NAME first (unless it's UAN or PF NO), then SR. NO col
    let serialNumber = null;
    const preNameCol = layout.nameCol - 1;
    if (preNameCol >= 0 && preNameCol !== layout.uanCol && preNameCol !== layout.pfNoCol) {
      serialNumber = toInteger(row[preNameCol]);
    }
    if (!serialNumber && layout.srCol >= 0) {
      serialNumber = toInteger(row[layout.srCol]);
    }
    if (!serialNumber) {
      serialNumber = fallbackSerial;
    }

    const totalDays = toNumber(row[layout.totalDaysCol]);
    const presentDays = toNumber(row[layout.daysAttendedCol]);
    const salaryAmount = toNumber(row[layout.salaryAmountCol]);
    const basic = toNumber(row[layout.basicCol]);
    const hra = toNumber(row[layout.hraCol]);
    const totalEarningsFixed = toNumber(row[layout.grossSalaryCol]) || salaryAmount;
    const earnedTotal = toNumber(row[layout.actualPayableCol]);
    const earningBasic = toNumber(row[layout.payableBasicCol]);
    const otherAllowance = toNumber(row[layout.overtimeCol]);
    const gross = toNumber(row[layout.payableSalaryCol]) || earnedTotal;

    const pfEmployeeRaw = toNumber(row[layout.pfEmpCol]);
    const pfEmployer = toNumber(row[layout.pfEmprCol]);
    const esiEmployee = toNumber(row[layout.esiEmpCol]);
    const esiEmployer = toNumber(row[layout.esiEmprCol]);
    const professionalTax = toNumber(row[layout.ptCol]);
    const advance = toNumber(row[layout.advanceCol]);
    const meal = toNumber(row[layout.mealCol]);
    const store = toNumber(row[layout.storeCol]);
    const otherDeduction = toNumber(row[layout.otherDedCol]);
    const tds = layout.tdsCol >= 0 ? toNumber(row[layout.tdsCol]) : 0;
    const totalDeductionsRaw = toNumber(row[layout.totalDedCol]);
    const netAmount = toNumber(row[layout.netPayCol]);

    // Filter out scratch notes or LEFT zero-pay rows
    const hasSalaryStructure = basic > 0 || earningBasic > 0 || totalEarningsFixed > 0 || gross > 0 || netAmount > 0;
    const hasDays = totalDays > 0 || presentDays > 0;
    if (!hasSalaryStructure || !hasDays) return null;
    if (hasMarginLeftMarker && presentDays === 0 && gross === 0 && netAmount <= 0) {
      return null;
    }

    // In May & June 2026, Total Ded. includes both Employee PF (12%) and Employer PF (12%),
    // e.g. 1800 + 1800 = 3600 PF + 200 PT = 3800 Total Ded., Net Pay = 66600.
    // In July–Oct 2026, Total Ded. only deducts Employee PF.
    const sumWithoutEmployerPf =
      pfEmployeeRaw + esiEmployee + professionalTax + tds + advance + meal + store + otherDeduction;
    const sumWithEmployerPf = sumWithoutEmployerPf + pfEmployer;
    const pfEmployee =
      pfEmployer > 0 &&
      totalDeductionsRaw > 0 &&
      Math.abs(totalDeductionsRaw - sumWithEmployerPf) <= 5 &&
      Math.abs(totalDeductionsRaw - sumWithoutEmployerPf) > 5
        ? pfEmployeeRaw + pfEmployer
        : pfEmployeeRaw;

    const totalDeductions =
      totalDeductionsRaw > 0
        ? totalDeductionsRaw
        : pfEmployee + esiEmployee + professionalTax + tds + advance + meal + store + otherDeduction;

    const uanNumber = cleanMetaValue(row[layout.uanCol], 'uanNumber');
    const pfNoText = layout.pfNoCol >= 0 ? cleanText(row[layout.pfNoCol]) : '';
    const runningText = layout.runningCol >= 0 ? cleanText(row[layout.runningCol]) : '';
    const pfEligible = isPfEligible(pfNoText || runningText, uanNumber, pfEmployee);
    const pfStatus = pfNoText || (pfEligible ? 'UNDER PF' : 'NO');

    const post = resolvePost(row, layout.postCol, layout.newPostCol);
    // "..>" in NEW POST marks employees whose New Format slip uses GROSS SALARY.
    const newPostMarked = layout.newPostCol >= 0 && cleanText(row[layout.newPostCol]).includes('>');

    return {
      serialNumber,
      employeeName,
      departmentGroup: cleanMetaValue(row[layout.groupCol], 'departmentGroup'),
      post,
      status: cleanText(row[layout.statusCol]),
      pfStatus,
      pfEligible,
      newPostMarked,
      useGrossSalary: false,
      uanNumber,
      salaryAmount,
      basic,
      hra,
      conveyance: 0,
      medical: 0,
      specialAllowance: 0,
      totalEarningsFixed,
      pfSalary: 0,
      presentDays,
      weekOff: 0,
      otherAllowanceDays: 0,
      totalDays,
      earnedTotal,
      otherAllowance,
      gross,
      earningBasic,
      pfEmployee,
      pfEmployer,
      esiEmployee,
      esiEmployer,
      professionalTax,
      tds,
      advance,
      meal,
      store,
      otherDeduction,
      totalDeductions,
      netAmount,
      aadhar: '',
      pan: '',
      bankAccount: '',
      ifsc: '',
      mobile: '',
      rawData: row,
    };
  }

  // Legacy Multi-Allowance Schema
  const serialNumber = toInteger(row[layout.srCol]) || fallbackSerial;
  const salaryAmount = toNumber(row[layout.salaryAmountCol]);
  const basic = toNumber(row[layout.basicCol]);
  const hra = toNumber(row[layout.hraCol]);
  const conveyance = toNumber(row[layout.convCol]);
  const medical = toNumber(row[layout.medicalCol]);
  const specialAllowance = toNumber(row[layout.specialAlloCol]);
  const totalEarningsFixed = toNumber(row[layout.totalFixedCol]) || salaryAmount;
  const pfSalary = toNumber(row[layout.pfSalaryCol]);
  const presentDays = toNumber(row[layout.presentCol]);
  const weekOff = toNumber(row[layout.weekOffCol]);
  const otherAllowanceDays = toNumber(row[layout.otherAllDaysCol]);
  const totalDays = toNumber(row[layout.totalDaysCol]);
  const earnedTotal = toNumber(row[layout.earnedTotalCol]);
  const otherAllowance = toNumber(row[layout.otherAllowanceCol]);
  const gross = toNumber(row[layout.grossCol]);
  const earningBasic = toNumber(row[layout.earningBasicCol]);
  const pfEmployee = toNumber(row[layout.pfEmpCol]);
  const pfEmployer = toNumber(row[layout.pfEmprCol]);
  const esiEmployee = toNumber(row[layout.esiEmpCol]);
  const esiEmployer = toNumber(row[layout.esiEmprCol]);
  const professionalTax = toNumber(row[layout.ptCol]);
  const tds = toNumber(row[layout.tdsCol]);
  const advance = toNumber(row[layout.advanceCol]);
  const meal = toNumber(row[layout.mealCol]);
  const store = toNumber(row[layout.storeCol]);
  const otherDeduction = toNumber(row[layout.otherDedCol]);
  const sheetTotalDed = toNumber(row[layout.totalDedCol]);
  const netAmount = toNumber(row[layout.netAmountCol]);

  // Must have valid salary structure and attendance (excludes bottom scratch notes and 0-day LEFT rows)
  const hasSalaryStructure = basic > 0 || earningBasic > 0 || gross > 0 || netAmount > 0;
  const hasDays = totalDays > 0 || presentDays > 0;
  if (!hasSalaryStructure || !hasDays) return null;

  const runningLeftText = cleanText(row[layout.runningLeftCol]);
  const pfColText = cleanText(row[layout.pfCol]);
  if (
    (hasMarginLeftMarker || runningLeftText.toUpperCase() === 'LEFT') &&
    totalDays === 0 &&
    gross === 0 &&
    netAmount <= 0
  ) {
    return null;
  }

  const uanNumber = cleanMetaValue(row[layout.uanCol], 'uanNumber');
  const pfStatus = runningLeftText || pfColText;
  const pfEligible = isPfEligible(pfStatus, uanNumber, pfEmployee);

  // In Legacy Schema, the "Total" deduction column before NET AMOUNT only summed Other Deductions 02
  // (Advance + meal + store + Other). Compute full deductions including PF, ESI, PT, and TDS.
  const computedTotalDed =
    pfEmployee + esiEmployee + professionalTax + tds + advance + meal + store + otherDeduction;
  const totalDeductions = Math.max(sheetTotalDed, computedTotalDed);

  return {
    serialNumber,
    employeeName,
    departmentGroup: cleanMetaValue(row[layout.groupCol], 'departmentGroup'),
    post: resolvePost(row, layout.postCol, layout.newPostCol),
    status: cleanText(row[layout.statusCol]),
    pfStatus,
    pfEligible,
    uanNumber,
    salaryAmount,
    basic,
    hra,
    conveyance,
    medical,
    specialAllowance,
    totalEarningsFixed,
    pfSalary,
    presentDays,
    weekOff,
    otherAllowanceDays,
    totalDays,
    earnedTotal,
    otherAllowance,
    gross,
    earningBasic,
    pfEmployee,
    pfEmployer,
    esiEmployee,
    esiEmployer,
    professionalTax,
    tds,
    advance,
    meal,
    store,
    otherDeduction,
    totalDeductions,
    netAmount,
    aadhar: layout.aadharCol >= 0 ? cleanMetaValue(row[layout.aadharCol], 'aadhar') : '',
    pan: layout.panCol >= 0 ? cleanMetaValue(row[layout.panCol], 'pan') : '',
    bankAccount: layout.bankCol >= 0 ? cleanMetaValue(row[layout.bankCol], 'bankAccount') : '',
    ifsc: layout.ifscCol >= 0 ? cleanMetaValue(row[layout.ifscCol], 'ifsc') : '',
    mobile: layout.mobileCol >= 0 ? cleanMetaValue(row[layout.mobileCol], 'mobile') : '',
    rawData: row,
  };
}

/**
 * Checks whether a sheet name looks like a non-payroll sheet that should be skipped.
 */
function shouldSkipSheet(sheetName) {
  const name = cleanText(sheetName);
  if (!name) return true;
  return SKIP_SHEET_PATTERNS.some((pattern) => pattern.test(name));
}

/**
 * Parses a single sheet and returns { period, employees } or null if the sheet
 * has no valid employee data or cannot determine its period.
 */
function parseSingleSheet(workbook, sheetName, fileName, overrides = {}) {
  const sheet = workbook.Sheets[sheetName];
  if (!sheet) return null;

  const rows = XLSX.utils.sheet_to_json(sheet, { header: 1, defval: '' });
  if (rows.length === 0) return null;

  const period = detectPeriod(rows, sheetName, fileName, overrides);
  if (!period) return null;

  const layout = detectSheetLayout(rows);
  if (!layout || layout.nameCol < 0) return null;

  const employees = [];
  let nextFallbackSerial = 1;

  for (let i = layout.headerRowIndex + 1; i < rows.length; i++) {
    const row = rows[i];

    // If a second header row is encountered after we already collected employees,
    // stop here — everything below the second header row is the "LEFT" trail summary table.
    if (employees.length > 0 && isHeaderRow(row)) {
      break;
    }

    const emp = parseEmployeeWithLayout(row, layout, nextFallbackSerial);
    if (emp) {
      employees.push(emp);
      nextFallbackSerial = employees.length + 1;
    }
  }

  if (employees.length === 0) return null;

  return { period, employees };
}

/**
 * Parses a workbook that may contain multiple sheets, each representing a different
 * payroll month. Returns an array of { period, employees } objects.
 *
 * @param {Buffer} buffer - The XLSX file buffer
 * @param {string} fileName - Original filename (used for period detection)
 * @param {object} overrides - Optional { month, year } overrides
 * @returns {{ results: Array<{ period, employees }>, skippedSheets: string[], errors: string[] }}
 */
function parsePayrollWorkbook(buffer, fileName, overrides = {}) {
  let workbook;

  try {
    workbook = XLSX.read(buffer, { type: 'buffer' });
  } catch (readError) {
    throw new Error(
      `Failed to read the XLSX file. The file may be corrupted or in an unsupported format. (${readError.message})`
    );
  }

  if (!workbook.SheetNames || workbook.SheetNames.length === 0) {
    throw new Error('The uploaded workbook does not contain any sheets.');
  }

  const hasOverrides = normalizeMonth(overrides.month) && normalizeYear(overrides.year);
  const results = [];
  const skippedSheets = [];
  const deferredSheets = [];
  const errors = [];
  const seenPeriods = new Map(); // "month-year" → index in results

  function processSheet(sheetName) {
    try {
      const parsed = parseSingleSheet(
        workbook,
        sheetName,
        fileName,
        hasOverrides ? overrides : {},
      );

      if (!parsed) {
        skippedSheets.push(sheetName);
        return false;
      }

      const periodKey = `${parsed.period.month}-${parsed.period.year}`;

      // If this period already appeared in another sheet, merge employees by normalized name
      if (seenPeriods.has(periodKey)) {
        const existingIndex = seenPeriods.get(periodKey);
        const existing = results[existingIndex];

        const existingKeys = new Set(
          existing.employees.map((e) => e.employeeName.toUpperCase().replace(/[^A-Z0-9]/g, ''))
        );
        for (const emp of parsed.employees) {
          const key = emp.employeeName.toUpperCase().replace(/[^A-Z0-9]/g, '');
          if (!existingKeys.has(key)) {
            existing.employees.push(emp);
            existingKeys.add(key);
          }
        }
      } else {
        seenPeriods.set(periodKey, results.length);
        results.push(parsed);
      }

      return true;
    } catch (sheetError) {
      errors.push(`Sheet "${sheetName}": ${sheetError.message}`);
      return false;
    }
  }

  // First pass: process sheets that don't look like non-payroll data
  for (const sheetName of workbook.SheetNames) {
    if (shouldSkipSheet(sheetName)) {
      deferredSheets.push(sheetName);
      continue;
    }

    const found = processSheet(sheetName);

    // If overrides were provided, only process the first valid sheet
    if (found && hasOverrides) break;
  }

  // Second pass: if no results yet, try the deferred sheets as a fallback.
  if (results.length === 0 && deferredSheets.length > 0) {
    for (const sheetName of deferredSheets) {
      const found = processSheet(sheetName);
      if (found && hasOverrides) break;
    }
  } else {
    skippedSheets.push(...deferredSheets);
  }

  if (results.length === 0) {
    if (errors.length > 0) {
      throw new Error(
        `No valid payroll data found. Errors encountered:\n${errors.join('\n')}`
      );
    }
    throw new Error(
      'No valid payroll data found in the uploaded file. ' +
      'Ensure the workbook contains at least one sheet with employee salary data ' +
      'and a detectable month/year (in the sheet name, title row, or filename). ' +
      `Sheets found: ${workbook.SheetNames.join(', ')}`
    );
  }

  // Sort results chronologically (oldest → newest) and carry forward missing employee
  // metadata (post/designation, departmentGroup, uanNumber, bankAccount, etc.) from
  // earlier sheets to newer sheets within the same workbook.
  results.sort((a, b) => a.period.year - b.period.year || a.period.month - b.period.month);

  const knownProfiles = new Map();
  for (const { employees } of results) {
    for (const emp of employees) {
      const key = normalizeEmployeeKey(emp.employeeName);
      if (!key) continue;
      let profile = knownProfiles.get(key);
      if (!profile) {
        profile = {};
        knownProfiles.set(key, profile);
      }

      for (const field of BACKFILL_META_FIELDS) {
        if (isMeaningfulMeta(emp[field], field)) {
          profile[field] = cleanText(emp[field]);
        } else if (profile[field]) {
          emp[field] = profile[field];
        }
      }

      if (!emp.pfEligible && isMeaningfulMeta(emp.uanNumber, 'uanNumber')) {
        emp.pfEligible = true;
        if (!emp.pfStatus || emp.pfStatus.toUpperCase() === 'NO') {
          emp.pfStatus = 'UNDER PF';
        }
      }
    }
  }

  // PAN never changes for a person, but the sheets only carry a PANCARD column from
  // AUG-25 onwards: fill it back into the earlier months of the same workbook too.
  for (let r = results.length - 1; r >= 0; r--) {
    for (const emp of results[r].employees) {
      if (isMeaningfulMeta(emp.pan, 'pan')) continue;
      const profile = knownProfiles.get(normalizeEmployeeKey(emp.employeeName));
      if (profile?.pan) emp.pan = profile.pan;
    }
  }

  markGrossSalaryEmployees(results);

  return { results, skippedSheets, errors };
}

// New Format months, and the sheet whose "..>" marks in NEW POST decide who in those months
// gets GROSS SALARY instead of ACTUAL PAYABLE SALARY (the May/June sheets carry no marks).
const NEW_FORMAT_MONTHS = [
  { year: 2026, month: 5 },
  { year: 2026, month: 6 },
];
const GROSS_SALARY_MARK_SOURCE = { year: 2026, month: 9 };

function markGrossSalaryEmployees(results) {
  const samePeriod = (period, target) => period.year === target.year && period.month === target.month;
  const source = results.find((r) => samePeriod(r.period, GROSS_SALARY_MARK_SOURCE));
  const marked = new Set(
    (source?.employees || [])
      .filter((emp) => emp.newPostMarked)
      .map((emp) => normalizeEmployeeKey(emp.employeeName)),
  );

  for (const { period, employees } of results) {
    if (!NEW_FORMAT_MONTHS.some((target) => samePeriod(period, target))) continue;
    for (const emp of employees) {
      emp.useGrossSalary = Boolean(emp.newPostMarked) || marked.has(normalizeEmployeeKey(emp.employeeName));
    }
  }
}

module.exports = {
  MONTHS,
  BACKFILL_META_FIELDS,
  normalizeEmployeeKey,
  isMeaningfulMeta,
  parsePayrollWorkbook,
  periodLabel,
  detectSheetLayout,
  buildLayoutFromHeaderRow,
  parseEmployeeWithLayout,
};

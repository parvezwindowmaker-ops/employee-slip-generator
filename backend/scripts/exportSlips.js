/**
 * Writes every salary slip in a payroll workbook to PDF files, one folder per month.
 * May & June 2026 come out in the New Format, every other month in the Old Format
 * (see services/slipPdf.js). No database is needed.
 *
 * Usage:
 *   node scripts/exportSlips.js "<workbook.xlsx>" [output folder]
 *
 * Output folder defaults to backend/public/Salary_Slips. Each month goes into a folder such
 * as APRIL-2024, and an index.csv in the output folder lists every slip written.
 */
const fs = require('fs');
const path = require('path');
const { parsePayrollWorkbook } = require('../services/payrollParser');
const { createSlipFilename, generateSalarySlipPDF, usesNewFormat } = require('../services/slipPdf');

function csvCell(value) {
  const text = String(value ?? '');
  return /[",\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
}

async function main() {
  const [workbookPath, outArg] = process.argv.slice(2);
  if (!workbookPath) {
    console.error('Usage: node scripts/exportSlips.js "<workbook.xlsx>" [output folder]');
    process.exit(1);
  }

  const outRoot = path.resolve(outArg || path.join(__dirname, '..', 'public', 'Salary_Slips'));
  const { results, skippedSheets, errors } = parsePayrollWorkbook(
    fs.readFileSync(workbookPath),
    path.basename(workbookPath),
  );

  if (errors.length) console.warn('Sheet errors:\n' + errors.join('\n'));
  if (skippedSheets.length) console.log(`Skipped sheets: ${skippedSheets.join(', ')}`);

  const index = [['Month', 'Format', 'Employee', 'Gross', 'Total Deductions', 'Net Pay', 'File']];
  let total = 0;

  for (const { period, employees } of results) {
    const monthFolder = period.label.toUpperCase().replace(/\s+/g, '-');
    const dir = path.join(outRoot, monthFolder);
    fs.mkdirSync(dir, { recursive: true });
    const format = usesNewFormat(period) ? 'New' : 'Old';
    const used = new Set();

    for (const employee of employees) {
      // Two people with the same name in one month must not overwrite each other.
      let fileName = createSlipFilename(employee, period);
      if (used.has(fileName.toLowerCase())) {
        fileName = fileName.replace(/\.pdf$/i, `_${employee.serialNumber || used.size + 1}.pdf`);
      }
      used.add(fileName.toLowerCase());

      const pdf = await generateSalarySlipPDF(employee, period);
      fs.writeFileSync(path.join(dir, fileName), pdf);
      index.push([
        period.label,
        format,
        employee.employeeName,
        employee.gross,
        employee.totalDeductions,
        employee.netAmount,
        path.join(monthFolder, fileName),
      ]);
    }

    total += employees.length;
    console.log(`${period.label.padEnd(16)} ${format} Format  ${String(employees.length).padStart(4)} slips`);
  }

  fs.writeFileSync(path.join(outRoot, 'index.csv'), index.map((row) => row.map(csvCell).join(',')).join('\n'));
  console.log(`\n${total} slips written to ${outRoot}`);
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});

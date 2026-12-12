/**
 * Imports a payroll workbook straight into the database, exactly as the app's upload page
 * does (same parser, same save logic), for use on the server without logging in.
 *
 * Usage (inside the backend container, which has the DB settings):
 *   node scripts/importWorkbook.js "<workbook.xlsx>"
 *
 * Every month in the workbook replaces that month's stored slips.
 */
require('dotenv').config();
const fs = require('fs');
const path = require('path');
const { sequelize, Admin } = require('../models');
const { parsePayrollWorkbook } = require('../services/payrollParser');
const { importPayrollResults } = require('../services/payrollImport');

async function main() {
  const workbookPath = process.argv[2];
  if (!workbookPath) {
    console.error('Usage: node scripts/importWorkbook.js "<workbook.xlsx>"');
    process.exit(1);
  }

  const fileName = path.basename(workbookPath);
  const { results, skippedSheets, errors } = parsePayrollWorkbook(fs.readFileSync(workbookPath), fileName);
  if (errors.length) console.warn('Sheet errors:\n' + errors.join('\n'));
  if (skippedSheets.length) console.log(`Skipped sheets: ${skippedSheets.join(', ')}`);

  await sequelize.authenticate();
  await sequelize.sync({ alter: true });

  // Record the import against the configured admin, as an upload from the page would be.
  const admin = await Admin.findOne({ where: { username: process.env.ADMIN_USERNAME || 'admin' } });

  const imported = await importPayrollResults(results, {
    sourceFileName: fileName,
    uploadedByAdminId: admin?.id ?? null,
  });

  for (const { period, employeesImported, replacedExisting } of imported) {
    console.log(
      `${period.label.padEnd(16)} ${String(employeesImported).padStart(4)} slips  ` +
        `net ${Number(period.totalNetPay).toLocaleString('en-IN')}${replacedExisting ? '  (replaced)' : ''}`,
    );
  }
  const total = imported.reduce((sum, entry) => sum + entry.employeesImported, 0);
  console.log(`\n${imported.length} months, ${total} slips imported from ${fileName}`);

  await sequelize.close();
}

main().catch(async (error) => {
  console.error(error);
  await sequelize.close().catch(() => {});
  process.exit(1);
});

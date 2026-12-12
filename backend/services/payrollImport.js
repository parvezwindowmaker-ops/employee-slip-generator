const {
  sequelize,
  PayrollPeriod,
  SalarySlip,
} = require('../models');
const {
  BACKFILL_META_FIELDS,
  normalizeEmployeeKey,
  isMeaningfulMeta,
} = require('./payrollParser');

/**
 * Saves parsed payroll periods (from parsePayrollWorkbook) to the database in one transaction:
 * each period's slips are replaced, missing employee details are filled from other stored
 * periods, and older stored periods get details this upload provides.
 * Used by the upload route and by scripts/importWorkbook.js.
 *
 * @returns {Promise<Array<{ period, employeesImported, replacedExisting }>>}
 */
async function importPayrollResults(results, { sourceFileName, uploadedByAdminId = null }) {
  const importedPeriods = [];

  await sequelize.transaction(async (transaction) => {
    // Load existing periods and slip metadata from DB so any missing employee details
    // (designation/post, departmentGroup, UAN, bank details, etc.) in a newly uploaded
    // sheet are automatically backfilled from the employee's most recent previous period.
    const existingPeriods = await PayrollPeriod.findAll({
      order: [
        ['year', 'ASC'],
        ['month', 'ASC'],
      ],
      transaction,
    });

    const periodChronoMap = new Map();
    existingPeriods.forEach((p) => {
      periodChronoMap.set(p.id, p.year * 100 + p.month);
    });

    const existingSlips = existingPeriods.length > 0
      ? await SalarySlip.findAll({
          attributes: ['id', 'payrollPeriodId', 'employeeName', 'pfStatus', 'pfEligible', ...BACKFILL_META_FIELDS],
          transaction,
        })
      : [];

    // Sort existing slips chronologically (oldest → newest)
    existingSlips.sort(
      (a, b) => (periodChronoMap.get(a.payrollPeriodId) || 0) - (periodChronoMap.get(b.payrollPeriodId) || 0),
    );

    // Build per-employee history list: [{ chrono, slip }]
    const historyByEmployee = new Map();
    const recordProfileHistory = (employeeName, chrono, dataObj) => {
      const key = normalizeEmployeeKey(employeeName);
      if (!key) return;
      let list = historyByEmployee.get(key);
      if (!list) {
        list = [];
        historyByEmployee.set(key, list);
      }
      list.push({ chrono, data: dataObj });
    };

    for (const slip of existingSlips) {
      recordProfileHistory(slip.employeeName, periodChronoMap.get(slip.payrollPeriodId) || 0, slip);
    }

    // Helper to find best valid field value from previous periods (prefer most recent earlier period,
    // then fall back to any other stored period if no earlier one has it).
    const findHistoricalMeta = (employeeKey, targetChrono, field) => {
      const list = historyByEmployee.get(employeeKey);
      if (!list || list.length === 0) return '';

      let bestEarlier = '';
      let bestEarlierChrono = -1;
      let bestFallback = '';
      let bestFallbackChrono = -1;

      for (const item of list) {
        const val = item.data[field];
        if (!isMeaningfulMeta(val, field)) continue;
        const cleaned = String(val).replace(/\s+/g, ' ').trim();

        if (item.chrono < targetChrono && item.chrono >= bestEarlierChrono) {
          bestEarlier = cleaned;
          bestEarlierChrono = item.chrono;
        } else if (item.chrono !== targetChrono && item.chrono >= bestFallbackChrono) {
          bestFallback = cleaned;
          bestFallbackChrono = item.chrono;
        }
      }

      return bestEarlier || bestFallback;
    };

    const uploadedPeriodIds = new Set();

    for (const { period, employees } of results) {
      if (!employees || employees.length === 0) continue;

      const targetChrono = period.year * 100 + period.month;

      // Backfill missing metadata for each employee from previous periods
      for (const employee of employees) {
        const key = normalizeEmployeeKey(employee.employeeName);
        if (!key) continue;

        for (const field of BACKFILL_META_FIELDS) {
          if (!isMeaningfulMeta(employee[field], field)) {
            const recovered = findHistoricalMeta(key, targetChrono, field);
            if (recovered) {
              employee[field] = recovered;
            }
          }
        }

        if (!employee.pfEligible && isMeaningfulMeta(employee.uanNumber, 'uanNumber')) {
          employee.pfEligible = true;
          if (!employee.pfStatus || employee.pfStatus.toUpperCase() === 'NO') {
            employee.pfStatus = 'UNDER PF';
          }
        }

        // Add this newly parsed employee into history so subsequent periods in the same upload can inherit too
        recordProfileHistory(employee.employeeName, targetChrono, employee);
      }

      const totalNetPay = employees.reduce(
        (total, employee) => total + Number(employee.netAmount || 0),
        0,
      );

      const [payrollPeriod, created] = await PayrollPeriod.findOrCreate({
        where: {
          month: period.month,
          year: period.year,
        },
        defaults: {
          ...period,
          sourceFileName: sourceFileName,
          employeeCount: employees.length,
          totalNetPay,
          uploadedAt: new Date(),
          uploadedByAdminId: uploadedByAdminId,
        },
        transaction,
      });

      uploadedPeriodIds.add(payrollPeriod.id);

      await payrollPeriod.update({
        label: period.label,
        sourceFileName: sourceFileName,
        employeeCount: employees.length,
        totalNetPay,
        uploadedAt: new Date(),
        uploadedByAdminId: uploadedByAdminId,
      }, { transaction });

      await SalarySlip.destroy({
        where: { payrollPeriodId: payrollPeriod.id },
        transaction,
      });

      await SalarySlip.bulkCreate(
        employees.map((employee) => ({
          ...employee,
          payrollPeriodId: payrollPeriod.id,
        })),
        { transaction },
      );

      importedPeriods.push({
        period: payrollPeriod,
        employeesImported: employees.length,
        replacedExisting: !created,
      });
    }

    // Also backfill any already-stored periods in DB that were missing metadata now provided by this upload
    for (const slip of existingSlips) {
      if (uploadedPeriodIds.has(slip.payrollPeriodId)) continue;
      const key = normalizeEmployeeKey(slip.employeeName);
      if (!key) continue;
      const slipChrono = periodChronoMap.get(slip.payrollPeriodId) || 0;
      const updates = {};

      for (const field of BACKFILL_META_FIELDS) {
        if (!isMeaningfulMeta(slip[field], field)) {
          const recovered = findHistoricalMeta(key, slipChrono, field);
          if (recovered) {
            updates[field] = recovered;
          }
        }
      }

      if (updates.uanNumber && !slip.pfEligible) {
        updates.pfEligible = true;
        if (!slip.pfStatus || slip.pfStatus.toUpperCase() === 'NO') {
          updates.pfStatus = 'UNDER PF';
        }
      }

      if (Object.keys(updates).length > 0) {
        await slip.update(updates, { transaction });
      }
    }
  });

  // Reload all saved periods to get updated data
  for (const entry of importedPeriods) {
    await entry.period.reload();
  }

  return importedPeriods;
}

module.exports = { importPayrollResults };

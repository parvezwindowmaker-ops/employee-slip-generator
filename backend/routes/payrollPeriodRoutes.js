const express = require('express');
const multer = require('multer');
const { ZipArchive } = require('archiver');
const { Op } = require('sequelize');
const requireAdmin = require('../middleware/requireAdmin');
const { sequelize, PayrollPeriod, SalarySlip } = require('../models');
const {
  parsePayrollWorkbook,
  BACKFILL_META_FIELDS,
  normalizeEmployeeKey,
  isMeaningfulMeta,
} = require('../services/payrollParser');
const { createSlipFilename, generateSalarySlipPDF, sanitizeFilename } = require('../services/slipPdf');
const { getSignatureDataUrl } = require('../services/signatureStore');

const router = express.Router();

/**
 * Reads the `includeSignature` query flag and, when signature is requested,
 * loads the stored authorized signature. Returns options consumable by
 * generateSalarySlipPDF.
 */
async function resolveSignatureOptions(req) {
  const raw = String(req.query.includeSignature ?? req.query.signature ?? '').toLowerCase();
  const includeSignature = ['true', '1', 'yes', 'with'].includes(raw);

  if (!includeSignature) {
    return { includeSignature: false, signature: null };
  }

  const signature = await getSignatureDataUrl();
  return { includeSignature: true, signature };
}
const upload = multer({
  storage: multer.memoryStorage(),
  limits: {
    fileSize: 15 * 1024 * 1024,
  },
});

router.use(requireAdmin);

function isXlsxFile(fileName) {
  return /\.(xlsx|xls)$/i.test(fileName || '');
}

function buildSlipWhere(periodId, query) {
  const where = { payrollPeriodId: periodId };

  if (query.employeeId) {
    where.id = query.employeeId;
  }

  if (query.search) {
    where.employeeName = { [Op.iLike]: `%${String(query.search).trim()}%` };
  }

  return where;
}

async function findPeriod(req, res, next) {
  try {
    const period = await PayrollPeriod.findByPk(req.params.periodId);

    if (!period) {
      const error = new Error('Payroll period not found');
      error.status = 404;
      return next(error);
    }

    return period;
  } catch (error) {
    next(error);
    return null;
  }
}

router.get('/', async (req, res, next) => {
  try {
    const periods = await PayrollPeriod.findAll({
      order: [
        ['year', 'DESC'],
        ['month', 'DESC'],
      ],
    });

    res.json(periods);
  } catch (error) {
    next(error);
  }
});

router.post('/upload', upload.single('file'), async (req, res, next) => {
  try {
    if (!req.file) {
      const error = new Error('XLSX file is required');
      error.status = 400;
      return next(error);
    }

    if (!isXlsxFile(req.file.originalname)) {
      const error = new Error('Only .xlsx and .xls files are supported');
      error.status = 400;
      return next(error);
    }

    // Validate month and year if provided
    if (req.body.month && (isNaN(req.body.month) || req.body.month < 1 || req.body.month > 12)) {
      const error = new Error('Invalid month. Must be between 1 and 12');
      error.status = 400;
      return next(error);
    }

    if (req.body.year && isNaN(req.body.year)) {
      const error = new Error('Invalid year');
      error.status = 400;
      return next(error);
    }

    let parsed;

    try {
      parsed = parsePayrollWorkbook(req.file.buffer, req.file.originalname, {
        month: req.body.month,
        year: req.body.year,
      });
    } catch (parseError) {
      const error = new Error(parseError.message);
      error.status = 400;
      return next(error);
    }

    const { results, skippedSheets, errors: parseWarnings } = parsed;

    if (!results || results.length === 0) {
      const error = new Error('No valid employee records found in file');
      error.status = 400;
      return next(error);
    }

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
            sourceFileName: req.file.originalname,
            employeeCount: employees.length,
            totalNetPay,
            uploadedAt: new Date(),
            uploadedByAdminId: req.admin.id,
          },
          transaction,
        });

        uploadedPeriodIds.add(payrollPeriod.id);

        await payrollPeriod.update({
          label: period.label,
          sourceFileName: req.file.originalname,
          employeeCount: employees.length,
          totalNetPay,
          uploadedAt: new Date(),
          uploadedByAdminId: req.admin.id,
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

    const totalEmployees = importedPeriods.reduce((sum, p) => sum + p.employeesImported, 0);

    // Build response — keep backwards compatibility for single-period uploads
    // while also providing full multi-period info
    const response = {
      periods: importedPeriods.map((entry) => ({
        period: entry.period,
        employeesImported: entry.employeesImported,
        replacedExisting: entry.replacedExisting,
      })),
      totalPeriodsImported: importedPeriods.length,
      totalEmployeesImported: totalEmployees,
      // Backwards compat: also include first period as "period" for single-sheet uploads
      period: importedPeriods[0]?.period || null,
      employeesImported: totalEmployees,
    };

    if (skippedSheets.length > 0) {
      response.skippedSheets = skippedSheets;
    }
    if (parseWarnings.length > 0) {
      response.warnings = parseWarnings;
    }

    res.status(201).json(response);
  } catch (error) {
    next(error);
  }
});

router.get('/slips/multi-period-download', async (req, res, next) => {
  try {
    const { employeeName, periodIds } = req.query;

    if (!employeeName || !periodIds) {
      const error = new Error('Both employeeName and periodIds query parameters are required');
      error.status = 400;
      return next(error);
    }

    const parsedPeriodIds = periodIds.split(',').map((id) => parseInt(id.trim(), 10));

    if (parsedPeriodIds.some(isNaN)) {
      const error = new Error('periodIds must be a comma-separated list of integers');
      error.status = 400;
      return next(error);
    }

    const periods = await PayrollPeriod.findAll({
      where: { id: { [Op.in]: parsedPeriodIds } },
    });

    if (periods.length === 0) {
      const error = new Error('No payroll periods found for the given IDs');
      error.status = 404;
      return next(error);
    }

    const signatureOptions = await resolveSignatureOptions(req);
    const files = [];

    const normalizedTargetName = String(employeeName)
      .toUpperCase()
      .replace(/[^A-Z0-9]/g, '');

    for (const period of periods) {
      let slip = await SalarySlip.findOne({
        where: {
          payrollPeriodId: period.id,
          employeeName: { [Op.iLike]: employeeName.trim() },
        },
      });

      if (!slip && normalizedTargetName) {
        const periodSlips = await SalarySlip.findAll({
          where: { payrollPeriodId: period.id },
        });
        slip =
          periodSlips.find(
            (candidate) =>
              String(candidate.employeeName || '')
                .toUpperCase()
                .replace(/[^A-Z0-9]/g, '') === normalizedTargetName
          ) || null;
      }

      if (!slip) continue;

      try {
        const buffer = await generateSalarySlipPDF(slip, period, signatureOptions);
        files.push({
          name: createSlipFilename(slip, period),
          buffer,
        });
      } catch (slipError) {
        console.error(`Failed to generate PDF for slip ${slip.id}:`, slipError);
        throw new Error(`Failed to generate PDF for period ${period.label}: ${slipError.message}`);
      }
    }

    if (files.length === 0) {
      const error = new Error(`No salary slips found for employee "${employeeName}" in the selected periods`);
      error.status = 404;
      return next(error);
    }

    const archiveName = `Salary_Slips_${sanitizeFilename(employeeName)}_Multi_Period.zip`;
    const archive = new ZipArchive({ zlib: { level: 9 } });

    archive.on('error', (error) => {
      console.error('Archive error:', error);
      if (!res.headersSent) {
        res.status(500).json({ error: 'Failed to generate archive' });
      } else {
        res.destroy();
      }
    });

    res.setHeader('Content-Type', 'application/zip');
    res.setHeader('Content-Disposition', `attachment; filename="${archiveName}"`);

    archive.pipe(res);

    try {
      files.forEach((file) => {
        archive.append(file.buffer, { name: file.name });
      });
      await archive.finalize();
    } catch (finalizeError) {
      console.error('Archive finalize error:', finalizeError);
      if (!res.headersSent) {
        res.status(500).json({ error: 'Failed to finalize archive' });
      } else {
        res.destroy();
      }
    }
  } catch (error) {
    next(error);
  }
});

router.get('/:periodId/slips', async (req, res, next) => {
  try {
    const period = await findPeriod(req, res, next);
    if (!period) return;

    const slips = await SalarySlip.findAll({
      where: buildSlipWhere(period.id, req.query),
      order: [
        ['employeeName', 'ASC'],
        ['serialNumber', 'ASC'],
      ],
    });

    res.json({ period, slips });
  } catch (error) {
    next(error);
  }
});

router.get('/:periodId/slips/:slipId/pdf', async (req, res, next) => {
  try {
    const period = await findPeriod(req, res, next);
    if (!period) return;

    const slip = await SalarySlip.findOne({
      where: {
        id: req.params.slipId,
        payrollPeriodId: period.id,
      },
    });

    if (!slip) {
      const error = new Error('Salary slip not found');
      error.status = 404;
      return next(error);
    }

    const signatureOptions = await resolveSignatureOptions(req);
    const pdf = await generateSalarySlipPDF(slip, period, signatureOptions);
    const filename = createSlipFilename(slip, period);

    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
    res.send(pdf);
  } catch (error) {
    next(error);
  }
});

router.get('/:periodId/slips/download', async (req, res, next) => {
  try {
    const period = await findPeriod(req, res, next);
    if (!period) return;

    const slips = await SalarySlip.findAll({
      where: buildSlipWhere(period.id, req.query),
      order: [
        ['employeeName', 'ASC'],
        ['serialNumber', 'ASC'],
      ],
    });

    if (slips.length === 0) {
      const error = new Error('No salary slips matched the selected filters');
      error.status = 404;
      return next(error);
    }

    const signatureOptions = await resolveSignatureOptions(req);
    const files = [];

    // Generate PDFs sequentially with proper error handling
    try {
      for (const slip of slips) {
        try {
          const buffer = await generateSalarySlipPDF(slip, period, signatureOptions);
          files.push({
            name: createSlipFilename(slip, period),
            buffer,
          });
        } catch (slipError) {
          console.error(`Failed to generate PDF for slip ${slip.id}:`, slipError);
          throw new Error(`Failed to generate PDF for employee ${slip.employeeName}: ${slipError.message}`);
        }
      }
    } catch (pdfError) {
      const error = new Error(pdfError.message || 'Failed to generate salary slip PDFs');
      error.status = 500;
      return next(error);
    }

    const suffix = req.query.employeeId || req.query.search
      ? sanitizeFilename(req.query.search || slips[0].employeeName)
      : 'All_Employees';
    const archiveName = `Salary_Slips_${sanitizeFilename(period.label)}_${suffix}.zip`;
    const archive = new ZipArchive({ zlib: { level: 9 } });

    // Handle archive errors
    archive.on('error', (error) => {
      console.error('Archive error:', error);
      if (!res.headersSent) {
        res.status(500).json({ error: 'Failed to generate archive' });
      } else {
        res.destroy();
      }
    });

    res.setHeader('Content-Type', 'application/zip');
    res.setHeader('Content-Disposition', `attachment; filename="${archiveName}"`);

    archive.pipe(res);
    
    try {
      files.forEach((file) => {
        archive.append(file.buffer, { name: file.name });
      });
      await archive.finalize();
    } catch (finalizeError) {
      console.error('Archive finalize error:', finalizeError);
      if (!res.headersSent) {
        res.status(500).json({ error: 'Failed to finalize archive' });
      } else {
        res.destroy();
      }
    }
  } catch (error) {
    next(error);
  }
});

module.exports = router;

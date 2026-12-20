import ExcelJS from 'exceljs';

const downloadWorkbook = async (workbook, filename) => {
  const buffer = await workbook.xlsx.writeBuffer();
  const blob = new Blob([buffer], {
    type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  });
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = filename;
  document.body.appendChild(link);
  link.click();
  document.body.removeChild(link);
  setTimeout(() => URL.revokeObjectURL(url), 1000);
};

/**
 * Returns { startDate, endDate } strings (YYYY-MM-DD) covering the last 3 months up to today.
 */
export const getThreeMonthsDateRange = () => {
  const end = new Date();
  const start = new Date();
  start.setMonth(start.getMonth() - 3);
  const fmt = (d) => {
    const y = d.getFullYear();
    const m = String(d.getMonth() + 1).padStart(2, '0');
    const day = String(d.getDate()).padStart(2, '0');
    return `${y}-${m}-${day}`;
  };
  return { startDate: fmt(start), endDate: fmt(end) };
};

/**
 * Protects string cells from Excel formula injection.
 */
export const sanitizeExcelCell = (val) => {
  if (typeof val === 'string' && /^[=+\-@]/.test(val)) {
    return "'" + val;
  }
  return val ?? '';
};

/**
 * Creates a valid, unique Excel worksheet name (<= 31 chars, no invalid chars).
 */
export const makeUniqueSheetName = (rawName, usedNames) => {
  const cleaned = String(rawName || 'Sheet')
    .replace(/[\\/*?:[\]]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim() || 'Sheet';

  let base = cleaned.slice(0, 31).trim();
  if (!usedNames.has(base.toLowerCase())) {
    usedNames.add(base.toLowerCase());
    return base;
  }

  let counter = 2;
  while (counter < 1000) {
    const suffix = ` (${counter})`;
    const candidate = `${cleaned.slice(0, 31 - suffix.length).trim()}${suffix}`;
    if (!usedNames.has(candidate.toLowerCase())) {
      usedNames.add(candidate.toLowerCase());
      return candidate;
    }
    counter += 1;
  }
  const fallback = `Sheet_${usedNames.size + 1}`;
  usedNames.add(fallback.toLowerCase());
  return fallback;
};

const formatDateDisplay = (d) => {
  if (!d) return '-';
  const dt = new Date(d);
  if (Number.isNaN(dt.getTime())) return '-';
  return dt.toLocaleDateString('en-GB', { day: '2-digit', month: 'short', year: 'numeric' });
};

const styleHeaderRow = (row) => {
  row.eachCell((cell) => {
    cell.font = { bold: true, color: { argb: 'FFFFFFFF' }, size: 10 };
    cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF1E293B' } };
    cell.alignment = { vertical: 'middle', horizontal: 'left' };
    cell.border = {
      top: { style: 'thin', color: { argb: 'FFCBD5E1' } },
      bottom: { style: 'thin', color: { argb: 'FFCBD5E1' } },
    };
  });
  row.height = 22;
};

const styleTotalsRow = (row) => {
  row.eachCell((cell) => {
    cell.font = { bold: true, size: 10 };
    cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFF1F5F9' } };
    cell.border = {
      top: { style: 'medium', color: { argb: 'FF0F172A' } },
      bottom: { style: 'double', color: { argb: 'FF0F172A' } },
    };
  });
  row.height = 20;
};

/**
 * Exports all suppliers (last 3 months transactions + pending amounts) into a single .xlsx workbook,
 * with a Summary tab and one dedicated worksheet per supplier.
 */
export const exportSuppliersWorkbook = async ({ suppliers, transactions, startDate, endDate }) => {
  const workbook = new ExcelJS.Workbook();
  workbook.creator = 'Guesto Restaurant Admin';
  workbook.created = new Date();

  const usedNames = new Set();
  const txBySupplier = new Map();

  (transactions || []).forEach((tx) => {
    const supId = (tx.supplier?._id || tx.supplier || '').toString();
    if (!supId) return;
    if (!txBySupplier.has(supId)) txBySupplier.set(supId, []);
    txBySupplier.get(supId).push(tx);
  });

  // Ensure suppliers appearing only in transactions are also included
  const supplierMap = new Map();
  (suppliers || []).forEach((s) => {
    supplierMap.set(s._id.toString(), s);
  });
  (transactions || []).forEach((tx) => {
    if (tx.supplier && tx.supplier._id && !supplierMap.has(tx.supplier._id.toString())) {
      supplierMap.set(tx.supplier._id.toString(), tx.supplier);
    }
  });

  const allSuppliers = Array.from(supplierMap.values()).sort((a, b) =>
    (a.name || '').localeCompare(b.name || '')
  );

  // 1. Summary Sheet
  const summarySheet = workbook.addWorksheet(makeUniqueSheetName('Summary', usedNames));
  summarySheet.addRow([`SUPPLIERS 3-MONTH REPORT (${startDate} to ${endDate})`]).font = { bold: true, size: 14 };
  summarySheet.addRow([`Generated: ${new Date().toLocaleString('en-GB')}`]).font = { size: 9, color: { argb: 'FF64748B' } };
  summarySheet.addRow([]);

  const summaryHeader = summarySheet.addRow([
    'Supplier Name',
    'Category',
    'Phone',
    'Contact Person',
    '3M Bills (₹)',
    '3M Paid (₹)',
    '3M Advances (₹)',
    'Total Pending Balance (₹)',
    'Status',
  ]);
  styleHeaderRow(summaryHeader);

  let grandBills = 0;
  let grandPaid = 0;
  let grandAdvances = 0;
  let grandPending = 0;

  allSuppliers.forEach((sup) => {
    const supId = sup._id.toString();
    const list = txBySupplier.get(supId) || [];

    let bills3M = 0;
    let paid3M = 0;
    let adv3M = 0;
    list.forEach((tx) => {
      const amt = Number(tx.amount || 0);
      const paid = tx.paidAmount !== undefined ? Number(tx.paidAmount) : (tx.status === 'settled' ? amt : 0);
      if (tx.type === 'expense') {
        bills3M += amt;
        paid3M += paid;
      } else if (tx.type === 'advance') {
        adv3M += amt;
      } else if (tx.type === 'payment') {
        paid3M += amt;
      }
    });

    const pendingTotal = sup.pendingExpenses !== undefined
      ? Number(sup.pendingExpenses)
      : list.reduce((sum, tx) => {
          if (tx.type !== 'expense') return sum;
          const paid = tx.paidAmount !== undefined ? Number(tx.paidAmount) : (tx.status === 'settled' ? Number(tx.amount || 0) : 0);
          const bal = tx.balanceAmount !== undefined ? Number(tx.balanceAmount) : Math.max(0, Number(tx.amount || 0) - paid);
          return sum + bal;
        }, 0);

    grandBills += bills3M;
    grandPaid += paid3M;
    grandAdvances += adv3M;
    grandPending += pendingTotal;

    summarySheet.addRow([
      sanitizeExcelCell(sup.name || 'Unknown'),
      sanitizeExcelCell(sup.category || '-'),
      sanitizeExcelCell(sup.phone || '-'),
      sanitizeExcelCell(sup.contactPerson || '-'),
      bills3M,
      paid3M,
      adv3M,
      pendingTotal,
      sanitizeExcelCell((sup.status || 'active').toUpperCase()),
    ]);
  });

  const summaryTotals = summarySheet.addRow([
    'TOTAL',
    '',
    '',
    '',
    grandBills,
    grandPaid,
    grandAdvances,
    grandPending,
    '',
  ]);
  styleTotalsRow(summaryTotals);

  summarySheet.columns = [
    { width: 28 }, { width: 22 }, { width: 16 }, { width: 20 },
    { width: 16 }, { width: 16 }, { width: 16 }, { width: 24 }, { width: 12 },
  ];

  // 2. Per-Supplier Sheets
  allSuppliers.forEach((sup) => {
    const supId = sup._id.toString();
    const list = (txBySupplier.get(supId) || []).slice().sort(
      (a, b) => new Date(b.date) - new Date(a.date)
    );

    const pendingTotal = sup.pendingExpenses !== undefined
      ? Number(sup.pendingExpenses)
      : list.reduce((sum, tx) => {
          if (tx.type !== 'expense') return sum;
          const paid = tx.paidAmount !== undefined ? Number(tx.paidAmount) : (tx.status === 'settled' ? Number(tx.amount || 0) : 0);
          const bal = tx.balanceAmount !== undefined ? Number(tx.balanceAmount) : Math.max(0, Number(tx.amount || 0) - paid);
          return sum + bal;
        }, 0);

    // Skip suppliers with zero 3-month activity AND zero pending balance to keep workbook clean
    if (list.length === 0 && pendingTotal === 0) return;

    const sheet = workbook.addWorksheet(makeUniqueSheetName(sup.name || 'Supplier', usedNames));
    sheet.addRow([sanitizeExcelCell(sup.name || 'Unknown Supplier')]).font = { bold: true, size: 14 };
    sheet.addRow([
      `Category: ${sanitizeExcelCell(sup.category || '-')}`,
      `Phone: ${sanitizeExcelCell(sup.phone || '-')}`,
      `Contact: ${sanitizeExcelCell(sup.contactPerson || '-')}`,
    ]).font = { size: 10 };
    sheet.addRow([`Period: ${startDate} to ${endDate} (Last 3 Months)`]).font = { size: 10, color: { argb: 'FF475569' } };
    const pendRow = sheet.addRow([`Total Pending Amount: ₹${pendingTotal.toLocaleString()}`]);
    pendRow.font = { bold: true, size: 11, color: { argb: pendingTotal > 0 ? 'FFB91C1C' : 'FF15803D' } };
    sheet.addRow([]);

    const headerRow = sheet.addRow([
      'Date',
      'Type',
      'Bill # / Ref',
      'Description',
      'Payment Mode',
      'Total Amount (₹)',
      'Paid Amount (₹)',
      'Pending Balance (₹)',
      'Status',
    ]);
    styleHeaderRow(headerRow);

    let supTotalAmt = 0;
    let supTotalPaid = 0;
    let supTotalBal = 0;

    if (list.length === 0) {
      sheet.addRow(['No transactions in the last 3 months', '', '', '', '', 0, 0, pendingTotal, '']);
    } else {
      list.forEach((tx) => {
        const amt = Number(tx.amount || 0);
        const paid = tx.paidAmount !== undefined ? Number(tx.paidAmount) : (tx.status === 'settled' ? amt : 0);
        const bal = tx.balanceAmount !== undefined ? Number(tx.balanceAmount) : Math.max(0, amt - paid);

        if (tx.type === 'expense') {
          supTotalAmt += amt;
          supTotalPaid += paid;
          supTotalBal += bal;
        } else if (tx.type === 'payment') {
          supTotalPaid += amt;
        }

        const typeLabel = tx.type === 'expense' ? 'Bill' : tx.type === 'payment' ? 'Payment' : 'Advance';
        const statusLabel = bal === 0 ? 'Settled' : (paid > 0 ? 'Partial' : 'Pending');

        sheet.addRow([
          formatDateDisplay(tx.date),
          typeLabel,
          sanitizeExcelCell(tx.billNumber ? `#${tx.billNumber}` : '-'),
          sanitizeExcelCell(tx.description || '-'),
          sanitizeExcelCell(tx.paymentMethod || 'Cash'),
          amt,
          paid,
          bal,
          statusLabel,
        ]);
      });
    }

    const totalsRow = sheet.addRow([
      'TOTAL (3M Bills)',
      '',
      '',
      '',
      '',
      supTotalAmt,
      supTotalPaid,
      pendingTotal,
      '',
    ]);
    styleTotalsRow(totalsRow);

    sheet.columns = [
      { width: 14 }, { width: 12 }, { width: 16 }, { width: 32 },
      { width: 15 }, { width: 18 }, { width: 16 }, { width: 20 }, { width: 12 },
    ];
  });

  await downloadWorkbook(workbook, `Suppliers_3Months_Report_${startDate}_to_${endDate}.xlsx`);
};

/**
 * Exports all employees' wages & advances (last 3 months + pending amounts) into a single .xlsx workbook,
 * with a Summary tab and one dedicated worksheet per employee.
 */
export const exportWagesWorkbook = async ({ employees, advances, startDate, endDate }) => {
  const workbook = new ExcelJS.Workbook();
  workbook.creator = 'Guesto Restaurant Admin';
  workbook.created = new Date();

  const usedNames = new Set();
  const advByEmployee = new Map();

  (advances || []).forEach((adv) => {
    const empId = (adv.employee?._id || adv.employee || '').toString();
    if (!empId) return;
    if (!advByEmployee.has(empId)) advByEmployee.set(empId, []);
    advByEmployee.get(empId).push(adv);
  });

  const empMap = new Map();
  (employees || []).forEach((e) => {
    empMap.set(e._id.toString(), e);
  });
  (advances || []).forEach((adv) => {
    if (adv.employee && adv.employee._id && !empMap.has(adv.employee._id.toString())) {
      empMap.set(adv.employee._id.toString(), adv.employee);
    }
  });

  const allEmployees = Array.from(empMap.values()).sort((a, b) =>
    (a.name || '').localeCompare(b.name || '')
  );

  // 1. Summary Sheet
  const summarySheet = workbook.addWorksheet(makeUniqueSheetName('Summary', usedNames));
  summarySheet.addRow([`WAGES & ADVANCES 3-MONTH REPORT (${startDate} to ${endDate})`]).font = { bold: true, size: 14 };
  summarySheet.addRow([`Generated: ${new Date().toLocaleString('en-GB')}`]).font = { size: 9, color: { argb: 'FF64748B' } };
  summarySheet.addRow([]);

  const summaryHeader = summarySheet.addRow([
    'Employee Name',
    'Role',
    'Phone',
    'Base Wage (₹)',
    '3M Total Recorded (₹)',
    '3M Paid / Settled (₹)',
    'Total Pending (₹)',
    'Status',
  ]);
  styleHeaderRow(summaryHeader);

  let grandTotal = 0;
  let grandPaid = 0;
  let grandPending = 0;

  allEmployees.forEach((emp) => {
    const empId = emp._id.toString();
    const list = advByEmployee.get(empId) || [];

    let total3M = 0;
    let paid3M = 0;
    let pending3M = 0;

    list.forEach((adv) => {
      const amt = Number(adv.amount || 0);
      const paid = adv.paidAmount !== undefined ? Number(adv.paidAmount) : (adv.status === 'settled' ? amt : 0);
      const bal = adv.balanceAmount !== undefined ? Number(adv.balanceAmount) : Math.max(0, amt - paid);
      total3M += amt;
      paid3M += paid;
      pending3M += bal;
    });

    const pendingTotal = emp.pendingAmount !== undefined ? Number(emp.pendingAmount) : pending3M;

    grandTotal += total3M;
    grandPaid += paid3M;
    grandPending += pendingTotal;

    summarySheet.addRow([
      sanitizeExcelCell(emp.name || 'Unknown'),
      sanitizeExcelCell(emp.role || '-'),
      sanitizeExcelCell(emp.phone || '-'),
      Number(emp.monthlyWage || 0),
      total3M,
      paid3M,
      pendingTotal,
      sanitizeExcelCell((emp.status || 'active').toUpperCase()),
    ]);
  });

  const summaryTotals = summarySheet.addRow([
    'TOTAL',
    '',
    '',
    '',
    grandTotal,
    grandPaid,
    grandPending,
    '',
  ]);
  styleTotalsRow(summaryTotals);

  summarySheet.columns = [
    { width: 26 }, { width: 22 }, { width: 16 }, { width: 16 },
    { width: 22 }, { width: 22 }, { width: 18 }, { width: 12 },
  ];

  // 2. Per-Employee Sheets
  allEmployees.forEach((emp) => {
    const empId = emp._id.toString();
    const list = (advByEmployee.get(empId) || []).slice().sort(
      (a, b) => new Date(b.date) - new Date(a.date)
    );

    const pendingTotal = emp.pendingAmount !== undefined
      ? Number(emp.pendingAmount)
      : list.reduce((sum, adv) => {
          const amt = Number(adv.amount || 0);
          const paid = adv.paidAmount !== undefined ? Number(adv.paidAmount) : (adv.status === 'settled' ? amt : 0);
          const bal = adv.balanceAmount !== undefined ? Number(adv.balanceAmount) : Math.max(0, amt - paid);
          return sum + bal;
        }, 0);

    if (list.length === 0 && pendingTotal === 0) return;

    const sheet = workbook.addWorksheet(makeUniqueSheetName(emp.name || 'Employee', usedNames));
    sheet.addRow([sanitizeExcelCell(emp.name || 'Unknown Employee')]).font = { bold: true, size: 14 };
    sheet.addRow([
      `Role: ${sanitizeExcelCell(emp.role || '-')}`,
      `Phone: ${sanitizeExcelCell(emp.phone || '-')}`,
      `Base Wage: ₹${Number(emp.monthlyWage || 0).toLocaleString()}`,
    ]).font = { size: 10 };
    sheet.addRow([`Period: ${startDate} to ${endDate} (Last 3 Months)`]).font = { size: 10, color: { argb: 'FF475569' } };
    const pendRow = sheet.addRow([`Total Pending Amount: ₹${pendingTotal.toLocaleString()}`]);
    pendRow.font = { bold: true, size: 11, color: { argb: pendingTotal > 0 ? 'FFB91C1C' : 'FF15803D' } };
    sheet.addRow([]);

    const headerRow = sheet.addRow([
      'Date',
      'Entry Type',
      'Reason / Notes',
      'Payment Mode',
      'Amount (₹)',
      'Paid / Settled (₹)',
      'Pending Balance (₹)',
      'Status',
    ]);
    styleHeaderRow(headerRow);

    let empTotalAmt = 0;
    let empTotalPaid = 0;

    if (list.length === 0) {
      sheet.addRow(['No transactions in the last 3 months', '', '', '', 0, 0, pendingTotal, '']);
    } else {
      list.forEach((adv) => {
        const amt = Number(adv.amount || 0);
        const paid = adv.paidAmount !== undefined ? Number(adv.paidAmount) : (adv.status === 'settled' ? amt : 0);
        const bal = adv.balanceAmount !== undefined ? Number(adv.balanceAmount) : Math.max(0, amt - paid);

        empTotalAmt += amt;
        empTotalPaid += paid;

        const entryType = adv.type === 'expense' ? 'Wage Expense' : 'Advance Payment';
        const statusLabel = bal === 0 ? 'Settled' : (paid > 0 ? 'Partial' : 'Pending');

        sheet.addRow([
          formatDateDisplay(adv.date),
          entryType,
          sanitizeExcelCell(adv.reason || '-'),
          sanitizeExcelCell(adv.paymentMethod || 'Cash'),
          amt,
          paid,
          bal,
          statusLabel,
        ]);
      });
    }

    const totalsRow = sheet.addRow([
      'TOTAL (3M)',
      '',
      '',
      '',
      empTotalAmt,
      empTotalPaid,
      pendingTotal,
      '',
    ]);
    styleTotalsRow(totalsRow);

    sheet.columns = [
      { width: 14 }, { width: 18 }, { width: 32 }, { width: 15 },
      { width: 16 }, { width: 18 }, { width: 20 }, { width: 12 },
    ];
  });

  await downloadWorkbook(workbook, `Wages_3Months_Report_${startDate}_to_${endDate}.xlsx`);
};

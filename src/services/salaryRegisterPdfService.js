const fs = require('fs');
const path = require('path');
const puppeteer = require('puppeteer');
const { computeStaffAdvancePayroll } = require('./staffAdvancePayroll');

const LABEL_MAP = {
  basic_salary: 'BASIC',
  da: 'DA',
  hra: 'HRA',
  medical_allowance: 'MEDICAL',
  conveyance: 'CONVEYANCE',
  conveyance_allowance: 'CONVEYANCE',
  other_allowance: 'OTHER ALLOW.',
  overtimePay: 'OT PAY',
  overtime_pay: 'OT PAY',
  earlyOvertimePay: 'EARLY OT',
  fooding: 'FOODING',
  special_allowance: 'SPECIAL ALLOW.',
  OT_PAYABLE_DAYS: 'OT PAYABLE DAYS',
  ot_payable_days: 'OT PAYABLE DAYS',
  holiday_wo_benefit: 'OT PAYABLE DAYS',
  travel_allowance: 'TRAVEL ALLOW.',
  no_absent_pay: 'NO ABSENT PAY',
  pf: 'P.F.',
  provident_fund: 'P.F.',
  esi: 'E.S.I.',
  ptax: 'P.TAX',
  professional_tax: 'P.TAX',
  tds: 'T.D.S.',
  loan_advance: 'LOAN/ADVANCE',
  advance: 'LOAN/ADVANCE',
  latePunchInAmount: 'LATE PENALTY',
  late_punchin_penalty: 'LATE PENALTY',
  latePunchInPenalty: 'LATE PENALTY',
  earlyExitAmount: 'EXIT PEN',
  breakDeductionAmount: 'BREAK PEN',
};

function escapeHtml(val) {
  return String(val ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function parseJsonSafe(val) {
  if (!val) return {};
  if (typeof val === 'object') return val;
  try {
    return JSON.parse(val);
  } catch (_) {
    return {};
  }
}

function fmtAmount(num) {
  const n = Number(num || 0);
  if (!Number.isFinite(n)) return '0.00';
  return n.toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
}

function fmtNum(num) {
  const n = Number(num || 0);
  if (!Number.isFinite(n)) return '0';
  return Number.isInteger(n) ? String(n) : n.toFixed(2);
}

function loadUploadImageBase64(relativeUrl) {
  if (!relativeUrl) return '';
  try {
    const cleanPath = String(relativeUrl).startsWith('/') ? String(relativeUrl).slice(1) : String(relativeUrl);
    const fullPath = path.join(process.cwd(), cleanPath);
    if (!fs.existsSync(fullPath)) return '';
    const bitmap = fs.readFileSync(fullPath);
    const ext = path.extname(fullPath).toLowerCase();
    const mime = ext === '.png' ? 'image/png' : (ext === '.jpg' || ext === '.jpeg' ? 'image/jpeg' : 'image/png');
    return `data:${mime};base64,${Buffer.from(bitmap).toString('base64')}`;
  } catch (_) {
    return '';
  }
}

function uniqueByLabel(arr) {
  const seen = new Set();
  return arr.filter((item) => {
    if (seen.has(item.label)) return false;
    seen.add(item.label);
    return true;
  });
}

/**
 * Collect dynamic earning, incentive, and deduction/penalty columns across payroll lines.
 */
function collectDynamicColumns(lines, otMetaMap, includeEmptyFooding = false) {
  const earningKeys = new Set();
  const deductionKeys = new Set();
  const penaltyKeys = new Set();
  const incentiveKeys = new Set();

  (lines || []).forEach((line) => {
    const e = parseJsonSafe(line.earnings);
    const d = parseJsonSafe(line.deductions);
    const s = parseJsonSafe(line.attendanceSummary);
    const i = parseJsonSafe(line.incentives);

    Object.keys(e).forEach((k) => {
      if (Number(e[k])) earningKeys.add(k);
    });
    Object.keys(d).forEach((k) => {
      if (Number(d[k])) deductionKeys.add(k);
    });
    Object.keys(i).forEach((k) => incentiveKeys.add(k));

    if (Number(s.latePunchInAmount)) penaltyKeys.add('latePunchInAmount');
    if (Number(s.earlyExitAmount)) penaltyKeys.add('earlyExitAmount');
    if (Number(s.breakDeductionAmount)) penaltyKeys.add('breakDeductionAmount');

    const otMeta = otMetaMap.get(Number(line.userId)) || {};
    if (Number(otMeta.otPay || s.overtimePay)) earningKeys.add('overtimePay');
    if (includeEmptyFooding || Number(otMeta.fooding || 0) > 0) earningKeys.add('fooding');
    if (Number(s.earlyOvertimePay)) earningKeys.add('earlyOvertimePay');
  });

  const dE = [...earningKeys].map((k) => ({
    key: k,
    label: LABEL_MAP[k] || k.replace(/_/g, ' ').toUpperCase(),
  }));
  const dD = [...deductionKeys, ...penaltyKeys].map((k) => ({
    key: k,
    label: LABEL_MAP[k] || k.replace(/_/g, ' ').toUpperCase(),
  }));
  const dI = [...incentiveKeys].map((k) => ({
    key: k,
    label: k.replace(/_/g, ' ').toUpperCase(),
  }));

  return {
    fdE: uniqueByLabel(dE),
    fdD: uniqueByLabel(dD),
    dI,
    penaltyKeys,
  };
}

function createTotalsAccumulator(fdE, dI, fdD) {
  const acc = {
    workDays: 0,
    paidSun: 0,
    paidHoli: 0,
    absent: 0,
    totalPayDay: 0,
    otDays: 0,
    otHours: 0,
    basicRate: 0,
    grossPay: 0,
    totalDeduction: 0,
    netPay: 0,
    outstandingAdv: 0,
    netPayWithAdv: 0,
    hasAdv: false,
    e: {},
    i: {},
    d: {},
  };
  fdE.forEach((dk) => (acc.e[dk.key] = 0));
  dI.forEach((dk) => (acc.i[dk.key] = 0));
  fdD.forEach((dk) => (acc.d[dk.key] = 0));
  return acc;
}

function computeAdvanceFieldsForUser(advancesInMonth, userId, monthKey, totalsObj, generatedMonths) {
  const userAdvances = (advancesInMonth || []).filter((a) => Number(a.staffId) === Number(userId));
  if (userAdvances.length === 0) return { hasAdv: false, outstandingAdv: null, netPayWithAdv: null };

  let totalGiven = 0;
  let totalDeductionForThisMonth = 0;
  for (const adv of userAdvances) {
    totalGiven += Number(adv.amount || 0);
    let deductionForThisMonth = 0;
    let deductionsList = adv.deductions;
    while (typeof deductionsList === 'string') {
      try {
        deductionsList = JSON.parse(deductionsList);
      } catch (_) {
        break;
      }
    }
    if (Array.isArray(deductionsList) && deductionsList.length > 0) {
      const scheduled = deductionsList.find((x) => x.month === monthKey);
      if (scheduled) deductionForThisMonth = Number(scheduled.amount || 0);
    } else if (adv.deductionMonth === monthKey) {
      deductionForThisMonth = Number(adv.amount || 0);
    }
    totalDeductionForThisMonth += deductionForThisMonth;
  }

  let outstandingAdv = Number(totalsObj?.outstandingAdvance || 0);
  if (outstandingAdv === 0 && generatedMonths) {
    const computed = computeStaffAdvancePayroll(userAdvances, monthKey, generatedMonths);
    if (Number(computed.totalOutstandingAdvance || 0) > 0) {
      outstandingAdv = Number(computed.totalOutstandingAdvance);
    }
  }

  return {
    hasAdv: true,
    outstandingAdv,
    netPayWithAdv: Number(totalsObj?.netSalary || 0) + (totalGiven - totalDeductionForThisMonth),
  };
}

function buildRowObject({ line, user, otMeta, advancesInMonth, monthKey, generatedMonths, fdE, dI, fdD, penaltyKeys, sl }) {
  const e = parseJsonSafe(line.earnings);
  const d = parseJsonSafe(line.deductions);
  const i = parseJsonSafe(line.incentives);
  const s = parseJsonSafe(line.attendanceSummary);
  const t = parseJsonSafe(line.totals);

  const advInfo = computeAdvanceFieldsForUser(advancesInMonth, line.userId, monthKey, t, generatedMonths);
  const outstandingAdv = advInfo.hasAdv ? advInfo.outstandingAdv : null;

  const rowData = {
    sl,
    name: user?.profile?.name || user?.phone || `Staff #${line.userId}`,
    staffId: user?.profile?.staffId || '',
    bankName: user?.profile?.bankName || '-',
    bankAccount: user?.profile?.bankAccountNumber || '-',
    workDays: Number(s.present || 0),
    paidSun: Number(s.weeklyOff || 0),
    paidHoli: Number(s.holidays || 0),
    absent: Number(s.absent || 0),
    totalPayDay:
      s.payableDays !== undefined
        ? Number(s.payableDays || 0)
        : Number(s.present || 0) + Number(s.weeklyOff || 0) + Number(s.holidays || 0) + Number(s.half || 0) * 0.5,
    otDays: Number(otMeta.otDays || 0) + Number(s.woHolidayExtraDays || 0),
    otHours: Number((Number(otMeta.otMinutes || 0) / 60).toFixed(2)),
    basicRate: Number(user?.basicSalary || 0),
    grossPay: Number(t.grossSalary || 0),
    totalDeduction: Number(t.totalDeductions || 0),
    netPay: Number(t.netSalary || 0),
    outstandingAdv,
    netPayWithAdv: advInfo.netPayWithAdv,
    signature: line.paidAt
      ? new Date(line.paidAt).toLocaleDateString('en-IN', { day: '2-digit', month: '2-digit', year: 'numeric' })
      : '',
    e: {},
    i: {},
    d: {},
  };

  fdE.forEach((dk) => {
    const hasFreshOtMeta =
      Number(otMeta.otMinutes || 0) > 0 || Number(otMeta.otPay || 0) > 0 || Number(otMeta.fooding || 0) > 0;
    const val =
      dk.key === 'fooding'
        ? Number(otMeta.fooding || 0)
        : dk.key === 'overtimePay' || dk.key === 'overtime_pay'
          ? Number(hasFreshOtMeta ? otMeta.otPay : s.overtimePay || s[dk.key] || e[dk.key] || 0)
          : dk.key === 'earlyOvertimePay'
            ? Number(s[dk.key] || e[dk.key] || 0)
            : Number(e[dk.key] || 0);
    rowData.e[dk.key] = val;
  });

  dI.forEach((dk) => {
    rowData.i[dk.key] = Number(i[dk.key] || 0);
  });

  fdD.forEach((dk) => {
    rowData.d[dk.key] = penaltyKeys.has(dk.key) ? Number(s[dk.key] || 0) : Number(d[dk.key] || 0);
  });

  return rowData;
}

function accumulateTotals(acc, rowData, fdE, dI, fdD) {
  acc.workDays += rowData.workDays;
  acc.paidSun += rowData.paidSun;
  acc.paidHoli += rowData.paidHoli;
  acc.absent += rowData.absent;
  acc.totalPayDay += rowData.totalPayDay;
  acc.otDays += rowData.otDays;
  acc.otHours += rowData.otHours;
  acc.basicRate += rowData.basicRate;
  acc.grossPay += rowData.grossPay;
  acc.totalDeduction += rowData.totalDeduction;
  acc.netPay += rowData.netPay;

  if (typeof rowData.outstandingAdv === 'number') {
    acc.hasAdv = true;
    acc.outstandingAdv += rowData.outstandingAdv;
  }
  if (typeof rowData.netPayWithAdv === 'number') {
    acc.hasAdv = true;
    acc.netPayWithAdv += rowData.netPayWithAdv;
  }

  fdE.forEach((dk) => (acc.e[dk.key] += Number(rowData.e[dk.key] || 0)));
  dI.forEach((dk) => (acc.i[dk.key] += Number(rowData.i[dk.key] || 0)));
  fdD.forEach((dk) => (acc.d[dk.key] += Number(rowData.d[dk.key] || 0)));
}

function renderRegisterTableHtml({
  sectionTitle = null,
  groups, // [{ groupLabel, lines }]
  userMap,
  otMetaMap,
  advancesInMonth,
  monthKey,
  generatedMonths,
  showAdvanceCols,
  fdE,
  dI,
  fdD,
  penaltyKeys,
  totalLabel = 'GRAND TOTAL',
}) {
  const earningsColCount = fdE.length + dI.length;
  const deductionsColCount = fdD.length;
  const hasSubHeaderRow = earningsColCount > 0 || deductionsColCount > 0;
  const fixedRowSpan = hasSubHeaderRow ? 'rowspan="2"' : '';
  const totalCols = 12 + earningsColCount + 1 + deductionsColCount + 2 + (showAdvanceCols ? 2 : 0) + 1;

  const grandTotals = createTotalsAccumulator(fdE, dI, fdD);
  let sl = 1;
  let bodyHtml = '';

  groups.forEach(({ groupLabel, lines }) => {
    const showGroupBanner = groupLabel !== null && groupLabel !== undefined;
    if (showGroupBanner) {
      bodyHtml += `
        <tr class="group-row">
          <td colspan="${totalCols}">${escapeHtml(String(groupLabel || 'OTHER').toUpperCase())} <span class="group-count">(${lines.length} Staff)</span></td>
        </tr>
      `;
    }

    const subTotals = createTotalsAccumulator(fdE, dI, fdD);

    lines.forEach((line, idx) => {
      const user = userMap.get(line.userId);
      const otMeta = otMetaMap.get(Number(line.userId)) || {};
      const rowData = buildRowObject({
        line,
        user,
        otMeta,
        advancesInMonth,
        monthKey,
        generatedMonths,
        fdE,
        dI,
        fdD,
        penaltyKeys,
        sl: sl++,
      });
      accumulateTotals(subTotals, rowData, fdE, dI, fdD);
      accumulateTotals(grandTotals, rowData, fdE, dI, fdD);

      bodyHtml += `
        <tr class="${idx % 2 === 1 ? 'zebra' : ''}">
          <td class="c">${rowData.sl}</td>
          <td class="l name-col">
            <div class="emp-name">${escapeHtml(rowData.name)}</div>
            ${rowData.staffId ? `<div class="emp-id">${escapeHtml(rowData.staffId)}</div>` : ''}
          </td>
          <td class="l bank-col">${escapeHtml(rowData.bankName)}</td>
          <td class="l acc-col">${escapeHtml(rowData.bankAccount)}</td>
          <td class="c">${fmtNum(rowData.workDays)}</td>
          <td class="c">${fmtNum(rowData.paidSun)}</td>
          <td class="c">${fmtNum(rowData.paidHoli)}</td>
          <td class="c ${rowData.absent > 0 ? 'abs-text' : ''}">${fmtNum(rowData.absent)}</td>
          <td class="c bold">${fmtNum(rowData.totalPayDay)}</td>
          <td class="c">${fmtNum(rowData.otDays)}</td>
          <td class="r">${rowData.otHours.toFixed(2)}</td>
          <td class="r">${fmtAmount(rowData.basicRate)}</td>
          ${fdE.map((dk) => `<td class="r">${fmtAmount(rowData.e[dk.key])}</td>`).join('')}
          ${dI.map((dk) => `<td class="r">${fmtAmount(rowData.i[dk.key])}</td>`).join('')}
          <td class="r bold gross-col">${fmtAmount(rowData.grossPay)}</td>
          ${fdD.map((dk) => `<td class="r">${fmtAmount(rowData.d[dk.key])}</td>`).join('')}
          <td class="r bold ded-col">${fmtAmount(rowData.totalDeduction)}</td>
          <td class="r bold net-col">${fmtAmount(rowData.netPay)}</td>
          ${showAdvanceCols ? `
            <td class="r">${typeof rowData.outstandingAdv === 'number' ? fmtAmount(rowData.outstandingAdv) : '-'}</td>
            <td class="r bold">${typeof rowData.netPayWithAdv === 'number' ? fmtAmount(rowData.netPayWithAdv) : '-'}</td>
          ` : ''}
          <td class="c sign-col">${escapeHtml(rowData.signature)}</td>
        </tr>
      `;
    });

    if (showGroupBanner) {
      bodyHtml += `
        <tr class="subtotal-row">
          <td colspan="4" class="l">TOTAL: ${escapeHtml(String(groupLabel || 'OTHER').toUpperCase())}</td>
          <td class="c">${fmtNum(subTotals.workDays)}</td>
          <td class="c">${fmtNum(subTotals.paidSun)}</td>
          <td class="c">${fmtNum(subTotals.paidHoli)}</td>
          <td class="c">${fmtNum(subTotals.absent)}</td>
          <td class="c">${fmtNum(subTotals.totalPayDay)}</td>
          <td class="c">${fmtNum(subTotals.otDays)}</td>
          <td class="r">${subTotals.otHours.toFixed(2)}</td>
          <td class="r">${fmtAmount(subTotals.basicRate)}</td>
          ${fdE.map((dk) => `<td class="r">${fmtAmount(subTotals.e[dk.key])}</td>`).join('')}
          ${dI.map((dk) => `<td class="r">${fmtAmount(subTotals.i[dk.key])}</td>`).join('')}
          <td class="r">${fmtAmount(subTotals.grossPay)}</td>
          ${fdD.map((dk) => `<td class="r">${fmtAmount(subTotals.d[dk.key])}</td>`).join('')}
          <td class="r">${fmtAmount(subTotals.totalDeduction)}</td>
          <td class="r">${fmtAmount(subTotals.netPay)}</td>
          ${showAdvanceCols ? `
            <td class="r">${subTotals.hasAdv ? fmtAmount(subTotals.outstandingAdv) : '-'}</td>
            <td class="r">${subTotals.hasAdv ? fmtAmount(subTotals.netPayWithAdv) : '-'}</td>
          ` : ''}
          <td class="c"></td>
        </tr>
      `;
    }
  });

  // Grand / Table Total row
  bodyHtml += `
    <tr class="grand-total-row">
      <td colspan="4" class="l">${escapeHtml(totalLabel)}</td>
      <td class="c">${fmtNum(grandTotals.workDays)}</td>
      <td class="c">${fmtNum(grandTotals.paidSun)}</td>
      <td class="c">${fmtNum(grandTotals.paidHoli)}</td>
      <td class="c">${fmtNum(grandTotals.absent)}</td>
      <td class="c">${fmtNum(grandTotals.totalPayDay)}</td>
      <td class="c">${fmtNum(grandTotals.otDays)}</td>
      <td class="r">${grandTotals.otHours.toFixed(2)}</td>
      <td class="r">${fmtAmount(grandTotals.basicRate)}</td>
      ${fdE.map((dk) => `<td class="r">${fmtAmount(grandTotals.e[dk.key])}</td>`).join('')}
      ${dI.map((dk) => `<td class="r">${fmtAmount(grandTotals.i[dk.key])}</td>`).join('')}
      <td class="r">${fmtAmount(grandTotals.grossPay)}</td>
      ${fdD.map((dk) => `<td class="r">${fmtAmount(grandTotals.d[dk.key])}</td>`).join('')}
      <td class="r">${fmtAmount(grandTotals.totalDeduction)}</td>
      <td class="r">${fmtAmount(grandTotals.netPay)}</td>
      ${showAdvanceCols ? `
        <td class="r">${grandTotals.hasAdv ? fmtAmount(grandTotals.outstandingAdv) : '-'}</td>
        <td class="r">${grandTotals.hasAdv ? fmtAmount(grandTotals.netPayWithAdv) : '-'}</td>
      ` : ''}
      <td class="c"></td>
    </tr>
  `;

  const html = `
    ${sectionTitle ? `<div class="section-banner">${escapeHtml(sectionTitle)}</div>` : ''}
    <div class="table-wrap">
      <table>
        <thead>
          <tr>
            <th ${fixedRowSpan} class="th-fixed">SL</th>
            <th ${fixedRowSpan} class="th-fixed th-name">NAME OF EMPLOYEE</th>
            <th ${fixedRowSpan} class="th-fixed">BANK NAME</th>
            <th ${fixedRowSpan} class="th-fixed">A/C NUMBER</th>
            <th ${fixedRowSpan} class="th-fixed">WORK DAYS</th>
            <th ${fixedRowSpan} class="th-fixed">PAID SUN</th>
            <th ${fixedRowSpan} class="th-fixed">PAID HOL</th>
            <th ${fixedRowSpan} class="th-fixed">ABSENT</th>
            <th ${fixedRowSpan} class="th-fixed">PAY DAYS</th>
            <th ${fixedRowSpan} class="th-fixed">OT DAYS</th>
            <th ${fixedRowSpan} class="th-fixed">OT HRS</th>
            <th ${fixedRowSpan} class="th-fixed">BASIC RATE</th>
            ${earningsColCount > 0 ? `<th colspan="${earningsColCount}" class="th-earnings">E A R N I N G S</th>` : ''}
            <th ${fixedRowSpan} class="th-gross">GROSS PAY</th>
            ${deductionsColCount > 0 ? `<th colspan="${deductionsColCount}" class="th-deductions">D E D U C T I O N S</th>` : ''}
            <th ${fixedRowSpan} class="th-total-ded">TOTAL DED.</th>
            <th ${fixedRowSpan} class="th-net">NET PAY</th>
            ${showAdvanceCols ? `
              <th ${fixedRowSpan} class="th-fixed">OUTST. ADV.</th>
              <th ${fixedRowSpan} class="th-net">NET WITH ADV.</th>
            ` : ''}
            <th ${fixedRowSpan} class="th-fixed th-sign">SIGN / DATE</th>
          </tr>
          ${hasSubHeaderRow ? `
          <tr>
            ${fdE.map((e) => `<th class="th-sub">${escapeHtml(e.label)}</th>`).join('')}
            ${dI.map((i) => `<th class="th-sub">${escapeHtml(i.label)}</th>`).join('')}
            ${fdD.map((d) => `<th class="th-sub">${escapeHtml(d.label)}</th>`).join('')}
          </tr>
          ` : ''}
        </thead>
        <tbody>
          ${bodyHtml}
        </tbody>
      </table>
    </div>
  `;

  return { html, totalCols, grandTotals };
}

/**
 * Generates a formatted, landscape Salary Register PDF supporting
 * Designation Wise, Department Wise, and Salary Template Wise views.
 */
async function generateSalaryRegisterPDF({
  org,
  bizInfo = null,
  cycle,
  monthName,
  groupBy = 'department',
  lines = [],
  userMap,
  advancesInMonth = [],
  generatedMonths = new Set(),
  otMetaMap = new Map(),
}) {
  const effectiveGroupBy = ['designation', 'department', 'template'].includes(groupBy) ? groupBy : 'department';
  const companyName = String(org?.name || 'Organization').toUpperCase();
  const orgAddress = org?.address || '';
  const logoDataUri = loadUploadImageBase64(bizInfo?.logoUrl);
  const sigDataUri = loadUploadImageBase64(bizInfo?.signatureUrl);
  const showAdvanceCols = true;

  const groupModeLabel =
    effectiveGroupBy === 'designation'
      ? 'Designation Wise'
      : effectiveGroupBy === 'template'
        ? 'Salary Template Wise'
        : 'Department Wise';

  let maxCols = 16;
  let sectionsHtml = '';
  let overallTotals = { employees: lines.length, grossPay: 0, totalDeduction: 0, netPay: 0, netPayWithAdv: 0, hasAdv: false };

  if (effectiveGroupBy === 'template') {
    const templateGroups = new Map();
    lines.forEach((line) => {
      const u = userMap.get(line.userId);
      const tid = u?.salaryTemplateId || 0;
      if (!templateGroups.has(tid)) {
        templateGroups.set(tid, {
          templateName: u?.salaryTemplate?.name || 'No Salary Template',
          lines: [],
        });
      }
      templateGroups.get(tid).lines.push(line);
    });

    const sortedTemplateEntries = Array.from(templateGroups.values()).sort((a, b) =>
      String(a.templateName).localeCompare(String(b.templateName), undefined, { sensitivity: 'base' })
    );

    if (sortedTemplateEntries.length === 0) {
      sectionsHtml = `<div class="empty-box">No payroll records found for ${escapeHtml(monthName)}.</div>`;
    } else {
      sortedTemplateEntries.forEach((grp, idx) => {
        const { fdE, fdD, dI, penaltyKeys } = collectDynamicColumns(grp.lines, otMetaMap, false);
        const res = renderRegisterTableHtml({
          sectionTitle: `Salary Template: ${grp.templateName} (${grp.lines.length} Staff)`,
          groups: [{ groupLabel: null, lines: grp.lines }],
          userMap,
          otMetaMap,
          advancesInMonth,
          monthKey: cycle.monthKey,
          generatedMonths,
          showAdvanceCols,
          fdE,
          dI,
          fdD,
          penaltyKeys,
          totalLabel: `TOTAL (${String(grp.templateName).toUpperCase()})`,
        });
        maxCols = Math.max(maxCols, res.totalCols);
        overallTotals.grossPay += res.grandTotals.grossPay;
        overallTotals.totalDeduction += res.grandTotals.totalDeduction;
        overallTotals.netPay += res.grandTotals.netPay;
        if (res.grandTotals.hasAdv) {
          overallTotals.hasAdv = true;
          overallTotals.netPayWithAdv += res.grandTotals.netPayWithAdv;
        }
        sectionsHtml += `<div class="template-section ${idx > 0 ? 'page-break' : ''}">${res.html}</div>`;
      });
    }
  } else {
    if (lines.length === 0) {
      sectionsHtml = `<div class="empty-box">No payroll records found for ${escapeHtml(monthName)}.</div>`;
    } else {
      const { fdE, fdD, dI, penaltyKeys } = collectDynamicColumns(lines, otMetaMap, false);
      const grouped = new Map();
      lines.forEach((line) => {
        const u = userMap.get(line.userId);
        const groupVal =
          effectiveGroupBy === 'designation'
            ? u?.profile?.designation || 'OTHER'
            : u?.profile?.department || 'OTHER';
        if (!grouped.has(groupVal)) grouped.set(groupVal, []);
        grouped.get(groupVal).push(line);
      });

      const sortedGroups = Array.from(grouped.entries())
        .sort(([a], [b]) => String(a).localeCompare(String(b), undefined, { sensitivity: 'base' }))
        .map(([groupLabel, groupLines]) => ({ groupLabel, lines: groupLines }));

      const res = renderRegisterTableHtml({
        sectionTitle: null,
        groups: sortedGroups,
        userMap,
        otMetaMap,
        advancesInMonth,
        monthKey: cycle.monthKey,
        generatedMonths,
        showAdvanceCols,
        fdE,
        dI,
        fdD,
        penaltyKeys,
        totalLabel: 'GRAND TOTAL',
      });
      maxCols = Math.max(maxCols, res.totalCols);
      overallTotals.grossPay = res.grandTotals.grossPay;
      overallTotals.totalDeduction = res.grandTotals.totalDeduction;
      overallTotals.netPay = res.grandTotals.netPay;
      overallTotals.hasAdv = res.grandTotals.hasAdv;
      overallTotals.netPayWithAdv = res.grandTotals.netPayWithAdv;
      sectionsHtml = res.html;
    }
  }

  // Tune font size slightly when there are many dynamic earning/deduction columns so table fits width cleanly
  const fontSizePx = maxCols > 24 ? 7.2 : maxCols > 19 ? 7.8 : maxCols > 15 ? 8.3 : 9;
  const generatedOn = new Date().toLocaleString('en-IN', {
    day: '2-digit',
    month: 'short',
    year: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
  });

  const html = `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8" />
<style>
  * { box-sizing: border-box; margin: 0; padding: 0; }
  body {
    font-family: 'Segoe UI', Roboto, Arial, Helvetica, sans-serif;
    color: #0f172a;
    background: #ffffff;
    font-size: ${fontSizePx}px;
    line-height: 1.3;
  }
  .doc-header {
    display: flex;
    justify-content: space-between;
    align-items: center;
    border-bottom: 2px solid #1e3a8a;
    padding-bottom: 8px;
    margin-bottom: 10px;
    gap: 12px;
  }
  .doc-brand {
    display: flex;
    align-items: center;
    gap: 10px;
  }
  .doc-logo {
    max-height: 44px;
    max-width: 110px;
    object-fit: contain;
  }
  .company-name {
    font-size: 16px;
    font-weight: 800;
    color: #0f172a;
    letter-spacing: 0.3px;
  }
  .company-address {
    font-size: 9px;
    color: #475569;
    margin-top: 2px;
    max-width: 520px;
  }
  .doc-meta {
    text-align: right;
  }
  .report-title {
    font-size: 12.5px;
    font-weight: 700;
    color: #1e3a8a;
    text-transform: uppercase;
  }
  .meta-pills {
    margin-top: 4px;
    display: flex;
    justify-content: flex-end;
    gap: 6px;
    align-items: center;
  }
  .pill {
    display: inline-block;
    padding: 2px 8px;
    border-radius: 10px;
    font-size: 8.5px;
    font-weight: 700;
    background: #e0e7ff;
    color: #1e40af;
    border: 1px solid #c7d2fe;
  }
  .pill-muted {
    background: #f1f5f9;
    color: #475569;
    border-color: #cbd5e1;
  }
  .kpi-strip {
    display: flex;
    gap: 10px;
    margin-bottom: 10px;
  }
  .kpi-card {
    flex: 1;
    background: #f8fafc;
    border: 1px solid #e2e8f0;
    border-radius: 6px;
    padding: 6px 10px;
  }
  .kpi-label {
    font-size: 8px;
    font-weight: 600;
    color: #64748b;
    text-transform: uppercase;
    letter-spacing: 0.3px;
  }
  .kpi-val {
    font-size: 12px;
    font-weight: 800;
    color: #0f172a;
    margin-top: 2px;
  }
  .kpi-val.green { color: #15803d; }
  .kpi-val.red { color: #b91c1c; }
  .kpi-val.blue { color: #1d4ed8; }

  .section-banner {
    background: #1e293b;
    color: #ffffff;
    font-size: 10px;
    font-weight: 700;
    padding: 5px 10px;
    border-radius: 4px 4px 0 0;
    letter-spacing: 0.3px;
  }
  .page-break {
    page-break-before: always;
    margin-top: 8px;
  }
  .table-wrap {
    width: 100%;
  }
  table {
    width: 100%;
    border-collapse: collapse;
    table-layout: auto;
  }
  thead {
    display: table-header-group;
  }
  tr {
    break-inside: avoid;
    page-break-inside: avoid;
  }
  th, td {
    border: 1px solid #cbd5e1;
    padding: 3.5px 4px;
    vertical-align: middle;
  }
  th {
    font-weight: 700;
    text-align: center;
    font-size: ${Math.max(6.8, fontSizePx - 0.5)}px;
    line-height: 1.15;
  }
  .th-fixed, .th-sub {
    background: #e2e8f0;
    color: #0f172a;
  }
  .th-earnings {
    background: #1d4ed8;
    color: #ffffff;
    font-size: ${Math.max(7.5, fontSizePx)}px;
    letter-spacing: 1px;
  }
  .th-gross {
    background: #dbeafe;
    color: #1e3a8a;
  }
  .th-deductions {
    background: #b91c1c;
    color: #ffffff;
    font-size: ${Math.max(7.5, fontSizePx)}px;
    letter-spacing: 1px;
  }
  .th-total-ded {
    background: #fee2e2;
    color: #991b1b;
  }
  .th-net {
    background: #dcfce7;
    color: #166534;
  }
  .th-name { min-width: 95px; }
  .th-sign { min-width: 58px; }

  .c { text-align: center; }
  .l { text-align: left; }
  .r { text-align: right; font-variant-numeric: tabular-nums; white-space: nowrap; }
  .bold { font-weight: 700; }

  .emp-name { font-weight: 600; color: #0f172a; }
  .emp-id { font-size: ${Math.max(6.5, fontSizePx - 1.2)}px; color: #64748b; }
  .bank-col, .acc-col { max-width: 82px; word-break: break-word; }
  .abs-text { color: #b91c1c; font-weight: 700; }
  .gross-col { background: #f8fafc; }
  .ded-col { color: #991b1b; }
  .net-col { background: #f0fdf4; color: #166534; }
  .sign-col { height: 22px; }

  tr.zebra td { background: #f8fafc; }
  tr.zebra td.gross-col { background: #f1f5f9; }
  tr.zebra td.net-col { background: #ecfdf5; }

  tr.group-row td {
    background: #e0e7ff;
    color: #1e3a8a;
    font-weight: 700;
    text-align: left;
    padding: 4px 6px;
    font-size: ${Math.max(7.8, fontSizePx + 0.5)}px;
  }
  .group-count {
    font-weight: 500;
    color: #3b82f6;
    font-size: ${Math.max(7, fontSizePx - 0.5)}px;
  }
  tr.subtotal-row td {
    background: #dcfce7;
    color: #14532d;
    font-weight: 700;
    border-top: 1.5px solid #22c55e;
  }
  tr.grand-total-row td {
    background: #e2e8f0;
    color: #0f172a;
    font-weight: 800;
    border-top: 1.8px solid #0f172a;
    border-bottom: 2px solid #0f172a;
    padding: 5px 4px;
  }

  .empty-box {
    padding: 28px;
    text-align: center;
    border: 1px dashed #cbd5e1;
    border-radius: 8px;
    color: #64748b;
    font-size: 11px;
  }
  .sig-footer {
    margin-top: 18px;
    display: flex;
    justify-content: space-between;
    align-items: flex-end;
    page-break-inside: avoid;
  }
  .sig-box {
    text-align: center;
    min-width: 140px;
  }
  .sig-img {
    max-height: 36px;
    margin-bottom: 3px;
  }
  .sig-line {
    border-top: 1px solid #64748b;
    padding-top: 3px;
    font-size: 8.5px;
    font-weight: 600;
    color: #334155;
  }
</style>
</head>
<body>
  <div class="doc-header">
    <div class="doc-brand">
      ${logoDataUri ? `<img class="doc-logo" src="${logoDataUri}" alt="Logo" />` : ''}
      <div>
        <div class="company-name">${escapeHtml(companyName)}</div>
        ${orgAddress ? `<div class="company-address">${escapeHtml(orgAddress)}</div>` : ''}
      </div>
    </div>
    <div class="doc-meta">
      <div class="report-title">Pay Register &mdash; ${escapeHtml(monthName.toUpperCase())}</div>
      <div class="meta-pills">
        <span class="pill">${escapeHtml(groupModeLabel)}</span>
        <span class="pill pill-muted">All amounts in INR (&#8377;)</span>
      </div>
    </div>
  </div>

  <div class="kpi-strip">
    <div class="kpi-card">
      <div class="kpi-label">Total Staff</div>
      <div class="kpi-val">${overallTotals.employees}</div>
    </div>
    <div class="kpi-card">
      <div class="kpi-label">Total Gross Pay</div>
      <div class="kpi-val blue">&#8377; ${fmtAmount(overallTotals.grossPay)}</div>
    </div>
    <div class="kpi-card">
      <div class="kpi-label">Total Deductions</div>
      <div class="kpi-val red">&#8377; ${fmtAmount(overallTotals.totalDeduction)}</div>
    </div>
    <div class="kpi-card">
      <div class="kpi-label">Total Net Pay</div>
      <div class="kpi-val green">&#8377; ${fmtAmount(overallTotals.netPay)}</div>
    </div>
    ${overallTotals.hasAdv ? `
      <div class="kpi-card">
        <div class="kpi-label">Net Pay With Advance</div>
        <div class="kpi-val green">&#8377; ${fmtAmount(overallTotals.netPayWithAdv)}</div>
      </div>
    ` : ''}
  </div>

  ${sectionsHtml}

  <div class="sig-footer">
    <div class="sig-box">
      <div style="height: 28px;"></div>
      <div class="sig-line">Prepared By</div>
    </div>
    <div class="sig-box">
      <div style="height: 28px;"></div>
      <div class="sig-line">Checked / Accounts</div>
    </div>
    <div class="sig-box">
      ${sigDataUri ? `<img class="sig-img" src="${sigDataUri}" alt="Signature" />` : '<div style="height: 28px;"></div>'}
      <div class="sig-line">Authorized Signatory</div>
    </div>
  </div>
</body>
</html>`;

  const browser = await puppeteer.launch({
    headless: 'new',
    args: ['--no-sandbox', '--disable-setuid-sandbox'],
  });

  try {
    const page = await browser.newPage();
    await page.setContent(html, { waitUntil: 'networkidle0' });
    const pdfBuffer = await page.pdf({
      format: maxCols > 17 ? 'A3' : 'A4',
      landscape: true,
      printBackground: true,
      displayHeaderFooter: true,
      headerTemplate: '<div></div>',
      footerTemplate: `
        <div style="width:100%; font-size:8px; color:#64748b; padding:0 10mm; display:flex; justify-content:space-between; font-family:Arial,sans-serif;">
          <span>${escapeHtml(companyName)} &bull; Salary Register (${escapeHtml(groupModeLabel)}) &bull; ${escapeHtml(monthName)}</span>
          <span>Generated on ${escapeHtml(generatedOn)} &nbsp;|&nbsp; Page <span class="pageNumber"></span> of <span class="totalPages"></span></span>
        </div>
      `,
      margin: { top: '10mm', right: '8mm', bottom: '13mm', left: '8mm' },
    });
    return Buffer.from(pdfBuffer);
  } finally {
    await browser.close();
  }
}

module.exports = {
  generateSalaryRegisterPDF,
};

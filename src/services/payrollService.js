const puppeteer = require('puppeteer');
const fs = require('fs');
const path = require('path');
const { Op } = require('sequelize');
const axios = require('axios');
const {
  User, StaffProfile, StaffShiftAssignment, ShiftTemplate, SalaryAccess,
  StaffAttendanceAssignment, AttendanceTemplate, StaffSalaryAssignment, SalaryTemplate,
  Attendance, LeaveRequest, WeeklyOffTemplate, StaffWeeklyOffAssignment,
  HolidayTemplate, HolidayDate, StaffHolidayAssignment, PayrollCycle, PayrollLine,
  AppSetting, StaffLoan, OrgAccount, StaffSalesIncentive, SalesIncentiveRule,
  AttendanceAutomationRule, LeaveEncashment, StaffAdvance, TenureBonusRule, StaffTenureBonusAssignment,
  HolidayWorkPayRule, StaffHolidayWorkPayAssignment, StaffRoster
} = require('../models');
const holidayWorkPayService = require('./holidayWorkPayService');
const { coerceSalarySettings, computePayableDays, getSettingsPayableDays } = require('../utils/salarySettingsHelper');

const fl = fs;


const categoryNames = {
  'cl': 'Casual Leave',
  'sl': 'Sick Leave',
  'el': 'Earned Leave',
  'ml': 'Maternity Leave',
  'pt': 'Paternity Leave'
};

function getMonthRange(monthKey) {
  const [yy, mm] = String(monthKey || '').split('-').map(Number);
  const start = `${monthKey}-01`;
  const end = new Date(yy, mm, 0);
  const endKey = `${end.getFullYear()}-${String(end.getMonth() + 1).padStart(2, '0')}-${String(end.getDate()).padStart(2, '0')}`;
  return { yy, mm, start, end, endKey };
}

function normalizeComponentKey(k) {
  const raw = String(k || '').trim().toLowerCase();
  const norm = raw.replace(/\s+/g, '_');
  if (norm === 'provident_fund_employee' || norm === 'pf' || norm === 'provident_fund') return 'provident_fund';
  if (norm === 'esi_employee' || norm === 'esi') return 'esi';
  if (norm === 'professional_tax' || norm === 'pt' || norm === 'ptax') return 'professional_tax';
  if (norm === 'income_tax' || norm === 'tds') return 'tds';
  return norm;
}

function getTemplateComponentSets(salaryTemplate) {
  const earningKeys = new Set();
  const deductionKeys = new Set();
  if (!salaryTemplate) return { earningKeys, deductionKeys, hasTemplate: false };

  const parseArr = (val) => {
    if (!val) return [];
    if (Array.isArray(val)) return val;
    if (typeof val === 'string') {
      try { const p = JSON.parse(val); return Array.isArray(p) ? p : []; } catch { return []; }
    }
    return [];
  };

  for (const item of parseArr(salaryTemplate.earnings)) {
    if (item?.key) {
      earningKeys.add(normalizeComponentKey(item.key));
      earningKeys.add(String(item.key).trim().toLowerCase());
    }
  }
  for (const item of parseArr(salaryTemplate.deductions)) {
    if (item?.key) {
      deductionKeys.add(normalizeComponentKey(item.key));
      deductionKeys.add(String(item.key).trim().toLowerCase());
    }
  }
  return { earningKeys, deductionKeys, hasTemplate: true };
}

function sanitizeComponentsByTemplate(obj, allowedSet, hasTemplate, preserveBasic = false) {
  if (!obj || typeof obj !== 'object') return {};
  const out = {};
  for (const [k, v] of Object.entries(obj)) {
    const numVal = Number(v || 0);
    const norm = normalizeComponentKey(k);
    const raw = String(k || '').trim().toLowerCase();
    if (hasTemplate) {
      // Keep if configured in SalaryTemplate, or basic_salary fallback, or has non-zero computed/adjusted amount
      if (allowedSet.has(norm) || allowedSet.has(raw) || (preserveBasic && norm === 'basic_salary') || numVal !== 0) {
        out[k] = v;
      }
    } else {
      if (numVal !== 0 || (preserveBasic && norm === 'basic_salary')) {
        out[k] = v;
      }
    }
  }
  return out;
}

function calculateTenureMonths(joiningDate, targetMonthKey) {
  if (!joiningDate) return 0;
  const join = new Date(joiningDate);
  const [targetYear, targetMonth] = targetMonthKey.split('-').map(Number);
  // Target date is the first day of the next month to check completed calendar months
  const targetEnd = new Date(targetYear, targetMonth, 1);

  let months = (targetEnd.getFullYear() - join.getFullYear()) * 12 + (targetEnd.getMonth() - join.getMonth());
  if (targetEnd.getDate() < join.getDate()) {
    months--;
  }
  return Math.max(0, months);
}

// Helper to normalize weekly off weeks config
const normalizeWeeklyOffWeeks = (input) => {
  if (input === 'all' || input === 0 || input === '0') return 'all';
  if (Array.isArray(input)) {
    const lowered = input.map(v => String(v).toLowerCase());
    if (lowered.includes('all') || lowered.includes('0')) return 'all';
    const nums = Array.from(new Set(input.map(v => Number(v)).filter(n => Number.isFinite(n) && n >= 1 && n <= 5)));
    return nums.length > 0 ? nums : 'all';
  }
  const single = String(input ?? '').toLowerCase();
  if (single === 'all' || single === '0') return 'all';
  const n = Number(input);
  if (Number.isFinite(n) && n >= 1 && n <= 5) return [n];
  return 'all';
};

// Helper to check weekly off
const isWeeklyOffForDate = (configArray, jsDate) => {
  try {
    let config = configArray;
    while (typeof config === 'string' && config.trim().startsWith('[')) {
      try {
        const p = JSON.parse(config);
        if (p === config) break;
        config = p;
      } catch (e) { break; }
    }
    if (!Array.isArray(config)) return false;

    const dow = jsDate.getDay();
    const wk = Math.floor((jsDate.getDate() - 1) / 7) + 1;
    for (const cfg of config) {
      if (cfg && Number(cfg.day) === dow) {
        const weeks = normalizeWeeklyOffWeeks(cfg.weeks);
        if (weeks === 'all') return true;
        if (Array.isArray(weeks) && (weeks.includes(wk) || weeks.map(Number).includes(wk))) return true;
      }
    }
    return false;
  } catch (_) {
    return false;
  }
};

async function computeOvertimeMeta({ userId, monthKey, overtimeBaseSalary, orgAccount }) {
  const { start, endKey, end } = getMonthRange(monthKey);
  const rows = await Attendance.findAll({
    where: { userId, date: { [Op.gte]: start, [Op.lte]: endKey } },
    attributes: ['id', 'userId', 'orgAccountId', 'overtimeMinutes', 'overtimeAmount', 'overtimeRuleId', 'totalWorkHours', 'punchedInAt', 'punchedOutAt', 'date', 'status'],
    order: [['date', 'ASC']]
  });
  const daysInMonth = Number(end.getDate() || 30);
  const settingsPayableDays = await getSettingsPayableDays(orgAccount, monthKey);
  const daysForRate = settingsPayableDays > 0 ? settingsPayableDays : daysInMonth;

  const { calculateOvertime } = require('./overtimeService');

  let woHolidayAsOtEnabled = false;
  try {
    const profile = await StaffProfile.findOne({ where: { userId } });
    let extraObj = {};
    if (profile && profile.extra) {
      extraObj = typeof profile.extra === 'string' ? JSON.parse(profile.extra) : profile.extra;
    }
    woHolidayAsOtEnabled = !!extraObj?.woHolidayAsOt;
  } catch (e) {}

  let totalOvertimeMinutes = 0;
  let totalOvertimePay = 0;

  for (const row of rows) {
    let otAmount = Number(row.overtimeAmount !== undefined && row.overtimeAmount !== null ? row.overtimeAmount : (row.getDataValue ? row.getDataValue('overtime_amount') : (row.overtime_amount || 0))) || 0;
    let otMinutes = Number(row.overtimeMinutes !== undefined && row.overtimeMinutes !== null ? row.overtimeMinutes : (row.getDataValue ? row.getDataValue('overtime_minutes') : (row.overtime_minutes || 0))) || 0;

    let forceRecalc = false;
    if (woHolidayAsOtEnabled) {
      const { isWO, isH } = await require('./overtimeService').checkIfDateIsWoOrHoliday(userId, row.orgAccountId, row.date);
      if (isWO || isH) {
        forceRecalc = true;
      }
    }

    if (forceRecalc || (otAmount <= 0 && otMinutes > 0)) {
      const result = await calculateOvertime(row, orgAccount, daysForRate, row.punchedOutAt);
      otAmount = Number(result?.overtimeAmount || 0);
      otMinutes = Number(result?.overtimeMinutes || otMinutes);
    }

    totalOvertimeMinutes += otMinutes;
    totalOvertimePay += otAmount;
  }

  let shiftHours = 8;
  try {
    const shiftService = require('./shiftService');
    const tpl = await shiftService.getEffectiveShiftTemplate(userId, endKey || start);
    if (tpl) {
      const unpaidBreak = Number(tpl.unpaidBreakMinutes || 0);
      let mins = 0;
      if (tpl.shiftType === 'open' && tpl.workMinutes) {
        mins = Number(tpl.workMinutes);
      } else if (tpl.startTime && tpl.endTime) {
        const [sh, sm] = tpl.startTime.split(':').map(Number);
        const [eh, em] = tpl.endTime.split(':').map(Number);
        let startMin = sh * 60 + sm;
        let endMin = eh * 60 + em;
        if (endMin <= startMin) endMin += 1440;
        mins = endMin - startMin;
      } else if (tpl.workMinutes) {
        mins = Number(tpl.workMinutes);
      }
      if (unpaidBreak > 0 && mins > unpaidBreak) mins -= unpaidBreak;
      if (mins > 0) shiftHours = mins / 60;
    }
  } catch (_) {}
  const hourlyRate = daysForRate > 0 ? (Number(overtimeBaseSalary || 0) / (daysForRate * shiftHours)) : 0;

  return {
    overtimeMinutes: totalOvertimeMinutes,
    overtimeHours: Number((totalOvertimeMinutes / 60).toFixed(2)),
    overtimeHourlyRate: Number(hourlyRate.toFixed(2)),
    overtimePay: totalOvertimePay
  };
}

async function computeEarlyOvertimeMeta({ userId, monthKey, orgAccount }) {
  const { start, endKey, end } = getMonthRange(monthKey);
  const rows = await Attendance.findAll({
    where: { userId, date: { [Op.gte]: start, [Op.lte]: endKey } },
    attributes: ['id', 'userId', 'orgAccountId', 'earlyOvertimeMinutes', 'earlyOvertimeAmount', 'earlyOvertimeRuleId', 'date', 'punchedInAt']
  });

  const { calculateEarlyOvertime } = require('./earlyOvertimeService');
  const daysInMonth = Number(end.getDate() || 30);
  const settingsPayableDays = await getSettingsPayableDays(orgAccount, monthKey);
  const daysForRate = settingsPayableDays > 0 ? settingsPayableDays : daysInMonth;

  let totalEarlyOvertimeMinutes = 0;
  let totalEarlyOvertimePay = 0;

  for (const row of rows) {
    let eotAmount = Number(row.earlyOvertimeAmount !== undefined ? row.earlyOvertimeAmount : (row.getDataValue ? row.getDataValue('early_overtime_amount') : (row.early_overtime_amount || 0)));
    let eotMinutes = Number(row.earlyOvertimeMinutes !== undefined ? row.earlyOvertimeMinutes : (row.getDataValue ? row.getDataValue('early_overtime_minutes') : (row.early_overtime_minutes || 0)));

    if (orgAccount?.earlyOvertimeRuleId && eotAmount <= 0 && eotMinutes > 0) {
      const result = await calculateEarlyOvertime(row, orgAccount, daysForRate, row.punchedInAt);
      eotAmount = result.earlyOvertimeAmount;
      eotMinutes = result.earlyOvertimeMinutes;
    }

    totalEarlyOvertimeMinutes += eotMinutes;
    totalEarlyOvertimePay += eotAmount;
  }

  return {
    earlyOvertimeMinutes: totalEarlyOvertimeMinutes,
    earlyOvertimePay: totalEarlyOvertimePay
  };
}

async function computeEarlyExitMeta({ userId, monthKey, orgAccount }) {
  const { start, endKey, end } = getMonthRange(monthKey);
  const daysInMonth = Number(end.getDate() || 30);
  const settingsPayableDays = await getSettingsPayableDays(orgAccount, monthKey);
  const daysForRate = settingsPayableDays > 0 ? settingsPayableDays : daysInMonth;
  const rows = await Attendance.findAll({
    where: { userId, date: { [Op.gte]: start, [Op.lte]: endKey } },
    attributes: ['id', 'userId', 'orgAccountId', 'earlyExitMinutes', 'earlyExitAmount', 'earlyExitRuleId', 'date', 'punchedOutAt']
  });

  const earlyExitService = require('./earlyExitService');

  let totalEarlyExitMinutes = 0;
  let totalEarlyExitPenalty = 0;

  for (const row of rows) {
    let eeAmount = Number(row.earlyExitAmount !== undefined ? row.earlyExitAmount : (row.getDataValue ? row.getDataValue('early_exit_amount') : (row.early_exit_amount || 0)));
    let eeMinutes = Number(row.earlyExitMinutes !== undefined ? row.earlyExitMinutes : (row.getDataValue ? row.getDataValue('early_exit_minutes') : (row.early_exit_minutes || 0)));

    // If an Automation Rule is active and amount is missing, calculate it
    if (orgAccount?.earlyExitRuleId && eeAmount <= 0 && eeMinutes > 0) {
      const result = await earlyExitService.calculateEarlyExit(row, orgAccount, daysForRate, row.punchedOutAt);
      eeAmount = result.earlyExitAmount;
      eeMinutes = result.earlyExitMinutes;
    }

    totalEarlyExitMinutes += eeMinutes;
    totalEarlyExitPenalty += eeAmount;
  }

  return {
    earlyExitMinutes: totalEarlyExitMinutes,
    earlyExitPenalty: totalEarlyExitPenalty
  };
}

async function computeBreakMeta({ userId, monthKey, orgAccount }) {
  const { start, endKey, end } = getMonthRange(monthKey);
  const daysInMonth = Number(end.getDate() || 30);
  const settingsPayableDays = await getSettingsPayableDays(orgAccount, monthKey);
  const daysForRate = settingsPayableDays > 0 ? settingsPayableDays : daysInMonth;
  const rows = await Attendance.findAll({
    where: { userId, date: { [Op.gte]: start, [Op.lte]: endKey } },
    attributes: ['id', 'userId', 'orgAccountId', 'breakDeductionAmount', 'excessBreakMinutes', 'breakRuleId', 'date', 'punchedOutAt', 'breakTotalSeconds']
  });

  const breakService = require('./breakService');

  let totalExcessBreakMinutes = 0;
  let totalBreakPenalty = 0;

  for (const row of rows) {
    let bAmount = Number(row.breakDeductionAmount !== undefined ? row.breakDeductionAmount : (row.getDataValue ? row.getDataValue('break_deduction_amount') : (row.break_deduction_amount || 0)));
    let bMinutes = Number(row.excessBreakMinutes !== undefined ? row.excessBreakMinutes : (row.getDataValue ? row.getDataValue('excess_break_minutes') : (row.excess_break_minutes || 0)));

    // Re-calculate if rule is active but no penalty saved
    if (orgAccount?.breakRuleId && bAmount <= 0 && (row.breakTotalSeconds || 0) > 0) {
      const result = await breakService.calculateBreakDeduction(row, orgAccount, daysForRate, row.punchedOutAt);
      bAmount = result.breakDeductionAmount;
      bMinutes = result.excessBreakMinutes;
    }

    totalExcessBreakMinutes += bMinutes;
    totalBreakPenalty += bAmount;
  }

  return {
    excessBreakMinutes: totalExcessBreakMinutes,
    breakPenalty: totalBreakPenalty
  };
}

async function computeLatePenaltyMeta({ userId, monthKey, orgAccount, baseSalary }) {
  const { start, endKey, end } = getMonthRange(monthKey);
  const daysInMonth = Number(end.getDate() || 30);
  const settingsPayableDays = await getSettingsPayableDays(orgAccount, monthKey);
  const daysForRate = settingsPayableDays > 0 ? settingsPayableDays : daysInMonth;
  const dailySalary = baseSalary / daysForRate;

  // 1. Fetch all attendance records for the month
  const rows = await Attendance.findAll({
    where: { userId, date: { [Op.gte]: start, [Op.lte]: endKey } },
    attributes: ['id', 'userId', 'orgAccountId', 'latePunchInMinutes', 'latePunchInAmount', 'latePunchInRuleId', 'isLate', 'isLateWaived', 'date', 'status', 'punchedInAt'],
    order: [['date', 'ASC']]
  });

  let totalLateMinutes = 0;
  let totalLatePenalty = 0;
  let lateCount = 0;
  let totalLateDays = 0;

  const latePunchInService = require('./latePunchInService');
  const lp = await latePunchInService.calculateMonthlyLateDetails(userId, orgAccount.id, monthKey, rows, dailySalary);

  return {
    latePunchInMinutes: lp.lateCount > 0 ? lp.rows.reduce((sum, r) => sum + (r.latePunchInMinutes || 0), 0) : 0,
    latePunchInPenalty: lp.totalPenalty,
    latePenaltyDays: lp.totalDays,
    lateCount: lp.lateCount,
    lateDetails: lp.rows.filter(r => r.latePunchInMinutes > 0) // Optional: for debugging or extended response
  };
}

/**
 * Universal Dynamic Sandwich Rule Evaluator
 * Handles non-working day clusters (Weekly Offs, Holidays, Clusters) across any day of the week.
 * Finds immediate preceding & following working days and applies sandwich policy.
 */
function evaluateSandwichExclusions({
  daysInMonth,
  yy,
  mm,
  queryStart,
  queryEnd,
  attMap,
  attObjMap = {},
  paidLeaveSet = new Set(),
  unpaidLeaveSet = new Set(),
  holidaySet = new Set(),
  rosterWOSet = new Set(),
  rosterHSet = new Set(),
  woConfig = [],
  hasWeeklyOffAssignment = false,
  isWeeklyOffForDate = (cfg, d) => d.getDay() === 0,
  sandwichSettings = {},
}) {
  const woSandwichExclusions = new Set();
  const holidaySandwichExclusions = new Set();
  const sandwichAbsents = new Set();
  const sandwichUnpaidOffs = new Set();

  if (!sandwichSettings || !sandwichSettings.active) {
    return { woSandwichExclusions, holidaySandwichExclusions, sandwichAbsents, sandwichUnpaidOffs };
  }

  const toKey = (d) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;

  const checkIsWO = (dt, k) => {
    return rosterWOSet.has(k) || (hasWeeklyOffAssignment ? isWeeklyOffForDate(woConfig, dt) : dt.getDay() === 0);
  };

  const checkIsH = (dt, k) => {
    return holidaySet.has(k) || rosterHSet.has(k);
  };

  const isNonWorkingDay = (dt, k) => {
    const isWO = checkIsWO(dt, k);
    const isH = checkIsH(dt, k);
    if (!isWO && !isH) return false;
    const s = attMap[k];
    if (s === 'present' || s === 'overtime' || s === 'work_from_home' || s === 'half_day') {
      return false;
    }
    const attRec = attObjMap[k];
    if (attRec && (attRec.punchedInAt || (attRec.totalWorkHours && Number(attRec.totalWorkHours) > 0))) {
      return false;
    }
    return true;
  };

  const getWorkingDayStatus = (dt, k) => {
    const s = attMap[k];
    if (paidLeaveSet.has(k) || s === 'leave') return 'paid_leave';
    if (s === 'present' || s === 'overtime' || s === 'work_from_home') return 'present';
    if (s === 'half_day') return 'half_day';
    if (attObjMap[k]?.punchedInAt) return 'present';
    if (unpaidLeaveSet.has(k)) return 'absent';
    if (s === 'absent') return 'absent';

    const today = new Date();
    today.setHours(0, 0, 0, 0);
    const dCopy = new Date(dt);
    dCopy.setHours(0, 0, 0, 0);
    if (dCopy <= today) return 'absent';
    return 'unknown';
  };

  let i = 1;
  while (i <= daysInMonth) {
    const dt = new Date(yy, mm - 1, i);
    const k = toKey(dt);

    if (!isNonWorkingDay(dt, k)) {
      i++;
      continue;
    }

    const cluster = [];
    let j = i;
    while (j <= daysInMonth) {
      const cDt = new Date(yy, mm - 1, j);
      const cKey = toKey(cDt);
      if (isNonWorkingDay(cDt, cKey)) {
        cluster.push({ date: cDt, key: cKey, isWO: checkIsWO(cDt, cKey), isH: checkIsH(cDt, cKey) });
        j++;
      } else {
        break;
      }
    }

    // Look backward for previous working day
    let prevWorkingDate = new Date(cluster[0].date);
    prevWorkingDate.setDate(prevWorkingDate.getDate() - 1);
    let prevFound = false;
    for (let step = 0; step < 15; step++) {
      const pk = toKey(prevWorkingDate);
      if (!isNonWorkingDay(prevWorkingDate, pk)) {
        prevFound = true;
        break;
      }
      prevWorkingDate.setDate(prevWorkingDate.getDate() - 1);
    }

    // Look forward for next working day
    let nextWorkingDate = new Date(cluster[cluster.length - 1].date);
    nextWorkingDate.setDate(nextWorkingDate.getDate() + 1);
    let nextFound = false;
    for (let step = 0; step < 15; step++) {
      const nk = toKey(nextWorkingDate);
      if (!isNonWorkingDay(nextWorkingDate, nk)) {
        nextFound = true;
        break;
      }
      nextWorkingDate.setDate(nextWorkingDate.getDate() + 1);
    }

    if (prevFound && nextFound) {
      const prevKey = toKey(prevWorkingDate);
      const nextKey = toKey(nextWorkingDate);
      const prevStatus = getWorkingDayStatus(prevWorkingDate, prevKey);
      const nextStatus = getWorkingDayStatus(nextWorkingDate, nextKey);

      const isBothAbsent = (prevStatus === 'absent' && nextStatus === 'absent');
      const isBothPaidLeave = (prevStatus === 'paid_leave' && nextStatus === 'paid_leave');
      const isMixed = ((prevStatus === 'absent' && nextStatus === 'paid_leave') || (prevStatus === 'paid_leave' && nextStatus === 'absent'));

      let targetDays = cluster;
      if (sandwichSettings.consecutiveOffPolicy === 'deduct_first_only' && cluster.length > 1) {
        targetDays = [cluster[0]];
      } else if (sandwichSettings.consecutiveOffPolicy === 'deduct_last_only' && cluster.length > 1) {
        targetDays = [cluster[cluster.length - 1]];
      }

      for (const item of targetDays) {
        if (sandwichSettings.effectiveFrom && item.key < sandwichSettings.effectiveFrom) {
          continue;
        }

        if (item.isWO && sandwichSettings.applyToWeeklyOff !== false) {
          if (isBothAbsent && sandwichSettings.woTriggerAbsent !== false) {
            woSandwichExclusions.add(item.key);
            sandwichAbsents.add(item.key);
          } else if (isBothPaidLeave && sandwichSettings.woTriggerPaidLeave !== false) {
            woSandwichExclusions.add(item.key);
            sandwichUnpaidOffs.add(item.key);
          } else if (isMixed && sandwichSettings.woTriggerMixed !== false) {
            woSandwichExclusions.add(item.key);
            sandwichUnpaidOffs.add(item.key);
          }
        }

        if (item.isH && sandwichSettings.applyToHoliday !== false) {
          if (isBothAbsent && sandwichSettings.holidayTriggerAbsent !== false) {
            holidaySandwichExclusions.add(item.key);
            sandwichAbsents.add(item.key);
          } else if (isBothPaidLeave && sandwichSettings.holidayTriggerPaidLeave !== false) {
            holidaySandwichExclusions.add(item.key);
            sandwichUnpaidOffs.add(item.key);
          } else if (isMixed && sandwichSettings.holidayTriggerMixed !== false) {
            holidaySandwichExclusions.add(item.key);
            sandwichUnpaidOffs.add(item.key);
          }
        }
      }
    }

    i = j;
  }

  return { woSandwichExclusions, holidaySandwichExclusions, sandwichAbsents, sandwichUnpaidOffs };
}

async function calculateSalary(userId, monthKey, options = {}) {
  const u = await User.findByPk(userId, {
    include: [
      { association: 'profile' },
      { association: 'orgAccount', required: false },
      { model: SalaryTemplate, as: 'salaryTemplate' }
    ]
  });
  // If association not defined in User.js, fetch separately
  let staffProfile = u.profile;
  if (!staffProfile) {
    staffProfile = await StaffProfile.findOne({ where: { userId: u.id } });
    u.profile = staffProfile; // Attach for later
  }

  let extraObj = {};
  if (staffProfile && staffProfile.extra) {
    try {
      extraObj = typeof staffProfile.extra === 'string' ? JSON.parse(staffProfile.extra) : staffProfile.extra;
    } catch (e) {}
  }

  let orgAccount = u.orgAccount;
  if (!orgAccount && u.orgAccountId) {
    // const { OrgAccount } = require('../models'); // Already imported above
    orgAccount = await OrgAccount.findByPk(u.orgAccountId);
    u.orgAccount = orgAccount;
  }

  if (!u) throw new Error('User not found');

  let salarySettings = null;
  try {
    const orgAccountId = u.orgAccountId || u.org_account_id || u.orgAccount?.id;
    if (orgAccountId) {
      const salarySettingsRow = await AppSetting.findOne({
        where: { key: 'salary_settings', orgAccountId }
      });
      if (salarySettingsRow?.value) {
        salarySettings = JSON.parse(salarySettingsRow.value);
      }
    }
  } catch (e) {}
  if (!salarySettings) {
    salarySettings = coerceSalarySettings({});
  }

  const settingsPayableDays = await getSettingsPayableDays(u.orgAccount, monthKey);

  // Check if payroll line exists for this month across cycles for this user's org
  const cycles = await PayrollCycle.findAll({ where: { monthKey, orgAccountId: u.orgAccountId }, order: [['id', 'DESC']] });
  let line = null;
  let cycle = null;
  for (const c of cycles) {
    const l = await PayrollLine.findOne({ where: { cycleId: c.id, userId: u.id } });
    if (l) { line = l; cycle = c; break; }
  }
  console.log(`[CalculateSalary] User ${u.id}, Month ${monthKey}, Line found: ${line ? line.id : 'NONE'}, Cycle status: ${cycle ? cycle.status : 'NONE'}`);

  // Prepare to return data. Even if locked, we might need to refresh user details for PDF? 
  // But if locked, values are fixed.
  // If NOT locked, we calculate.

  // Logic for Loan Calculation (Only if calculating fresh/projected or updating)
  // We calculate it and add to 'deductions' if strictly implied.
  // Ideally, loan deduction should be part of 'salaryValues' or computed on fly.

  // Helper to calc loans
  const calculateLoanDeduction = async () => {
    // const { StaffLoan } = require('../models'); // Already imported above
    const activeLoans = await StaffLoan.findAll({
      where: { staffId: u.id, status: 'active' }
    });

    let totalLoanEmi = 0;
    const [targetYear, targetMonth] = monthKey.split('-').map(Number);

    for (const loan of activeLoans) {
      // Check if month is within range
      const startD = new Date(loan.startDate);
      // const loanStartMonthKey = `${startD.getFullYear()}-${String(startD.getMonth() + 1).padStart(2, '0')}`;

      // simple check: is targetMonth >= startMonth?
      // And is it within tenure?
      // Calculate month difference
      const mDiff = (targetYear - startD.getFullYear()) * 12 + (targetMonth - (startD.getMonth() + 1));

      if (mDiff >= 0 && mDiff < loan.tenure) {
        totalLoanEmi += Number(loan.emiAmount);
      }
    }
    return totalLoanEmi;
  };

  const calculateAdvanceDeduction = async () => {
    const { loadGeneratedPayrollMonths, computeStaffAdvancePayroll } = require('./staffAdvancePayroll');
    const staffAdvances = await StaffAdvance.findAll({
      where: {
        staffId: u.id,
        orgAccountId: u.orgAccountId,
        status: { [Op.ne]: 'cancelled' },
      },
    });
    const generatedMonths = u.orgAccountId
      ? await loadGeneratedPayrollMonths(u.orgAccountId)
      : new Set();
    const { advanceDeductions } = computeStaffAdvancePayroll(staffAdvances, monthKey, generatedMonths);
    return advanceDeductions;
  };

  // 1. If PayrollLine exists and has computed totals, use stored snapshot (ensures payslip matches payroll screen exactly)
  if (cycle && line && (cycle.status === 'LOCKED' || cycle.status === 'PAID' || (line.totals && !options?.forceRecalculate))) {
    // ... parse existing ...
    // We do NOT recalculate loans here if it's already generated/locked, 
    // UNLESS the user explicitly requested "regeneration" via the API which calls this.
    // But PayrollLine stores the snapshot.
    // If the user wants to see loan deduction, it must be IN the snapshot.
    // If it wasn't there, we can't magically add it without updating the Line.
    // But the PDF generation uses this data.

    let totalsObj = line.totals;
    if (typeof totalsObj === 'string') { try { totalsObj = JSON.parse(totalsObj); } catch (e) { totalsObj = {}; } }

    let earnings = line.earnings;
    if (typeof earnings === 'string') { try { earnings = JSON.parse(earnings); } catch (e) { earnings = {}; } }

    let incentives = line.incentives;
    if (typeof incentives === 'string') { try { incentives = JSON.parse(incentives); } catch (e) { incentives = {}; } }

    let deductions = line.deductions;
    if (typeof deductions === 'string') { try { deductions = JSON.parse(deductions); } catch (e) { deductions = {}; } }

    // Fix for missing attendance summary
    let attendanceSummary = line.attendanceSummary;
    if (attendanceSummary && typeof attendanceSummary === 'string') {
      try { attendanceSummary = JSON.parse(attendanceSummary); } catch (e) { attendanceSummary = null; }
    }
    if (!attendanceSummary && totalsObj.ratio !== undefined) {
      const [yy, mm] = monthKey.split('-').map(Number);
      const daysInMonth = new Date(yy, mm, 0).getDate();
      const payableDays = Math.round(totalsObj.ratio * daysInMonth);
      // For legacy lines without summary, we still have to derive, but let's cap it or just set to 0 to avoid confusion
      attendanceSummary = { present: payableDays, absent: Math.max(0, daysInMonth - payableDays), note: 'Derived from ratio' };
    }

    // Backfill overtime and early exit info for legacy lines
    try {
      let sv = {};
      if (u?.salaryValues) {
        try { sv = typeof u.salaryValues === 'string' ? JSON.parse(u.salaryValues) : u.salaryValues; } catch (e) { sv = {}; }
      }
      const basic = Number(earnings?.basic_salary || u.basicSalary || 0) || Number(sv?.earnings?.basic_salary || sv?.earnings?.BASIC_SALARY || 0);
      const da = Number(earnings?.da || u.da || 0) || Number(sv?.earnings?.da || sv?.earnings?.DA || 0);
      const basicSalaryBase = basic + da;
      const grossSalaryBase = Number(earnings?.gross_salary || u.grossSalary || 0) || Number(sv?.earnings?.gross_salary || sv?.earnings?.GROSS_SALARY || 0) || basicSalaryBase;

      const orgAccount = await OrgAccount.findByPk(u.orgAccountId);

      const [ee, br, eot, lp, ot] = await Promise.all([
        computeEarlyExitMeta({ userId: u.id, monthKey, orgAccount, baseSalary: grossSalaryBase }),
        computeBreakMeta({ userId: u.id, monthKey, orgAccount, baseSalary: grossSalaryBase }),
        computeEarlyOvertimeMeta({ userId: u.id, monthKey, orgAccount }),
        computeLatePenaltyMeta({ userId: u.id, monthKey, orgAccount, baseSalary: grossSalaryBase }),
        computeOvertimeMeta({ userId: u.id, monthKey, overtimeBaseSalary: basicSalaryBase, orgAccount })
      ]);

      // fl is globally defined
      fl.appendFileSync('payroll_debug.log', `[${new Date().toISOString()}] [User ${u.id}] calculateSalary (Existing): lpResult: ${JSON.stringify(lp)}\n`);

      // Note: Regular overtime (ot) usually fetched separately or part of another flow, 
      // but let's ensure these 4 automated deductions/earnings are correctly mapped.

      if (eot.earlyOvertimePay > 0 && !Number(earnings?.early_overtime_pay || 0)) {
        earnings = { ...(earnings || {}), early_overtime_pay: eot.earlyOvertimePay };
      }

      if (ee.earlyExitPenalty > 0 && !Number(deductions?.early_exit_penalty || 0)) {
        deductions = { ...(deductions || {}), early_exit_penalty: ee.earlyExitPenalty };
      }

      if (br.breakPenalty > 0 && !Number(deductions?.break_penalty || 0)) {
        deductions = { ...(deductions || {}), break_penalty: br.breakPenalty };
      }

      if (lp.latePunchInPenalty > 0) {
        deductions = { ...(deductions || {}), late_punchin_penalty: lp.latePunchInPenalty };
      } else {
        if (deductions && 'late_punchin_penalty' in deductions) {
          delete deductions.late_punchin_penalty;
        }
      }

      if (ot.overtimePay > 0 && !Number(earnings?.overtime_pay || 0)) {
        earnings = { ...(earnings || {}), overtime_pay: ot.overtimePay };
      }

      attendanceSummary = {
        ...(attendanceSummary || {}),
        earlyExitMinutes: Number(ee.earlyExitMinutes || 0),
        earlyExitPenalty: Number(ee.earlyExitPenalty || 0),
        excessBreakMinutes: Number(br.excessBreakMinutes || 0),
        breakPenalty: Number(br.breakPenalty || 0),
        earlyOvertimeMinutes: Number(eot.earlyOvertimeMinutes || 0),
        earlyOvertimePay: Number(eot.earlyOvertimePay || 0),
        latePunchInMinutes: Number(lp.latePunchInMinutes || 0),
        latePunchInPenalty: Number(lp.latePunchInPenalty || 0),
        latePenalty: Number(lp.latePunchInPenalty || 0),
        latePenaltyDays: Number(lp.latePenaltyDays || 0),
        lateCount: Number(lp.lateCount || 0),
        overtimeMinutes: Number(ot.overtimeMinutes || 0),
        overtimePay: Number(ot.overtimePay || 0),
      };

      if (salarySettings?.pfCalculationMode === 'basic_minus_penalties' && Number(deductions?.provident_fund || 0) > 0) {
        const getB = (obj) => Number(obj?.basic_salary ?? obj?.BASIC_SALARY ?? obj?.['BASIC SALARY'] ?? obj?.basicSalary ?? obj?.basic ?? 0);
        const getD = (obj) => Number(obj?.da ?? obj?.DA ?? obj?.['DA SALARY'] ?? obj?.da_salary ?? obj?.daSalary ?? 0);
        const bVal = getB(earnings);
        const dVal = getD(earnings);
        const eePen = Number(deductions?.early_exit_penalty || 0);
        const lpPen = Number(deductions?.late_punchin_penalty || 0);
        let pfRate = 12;
        if (u.salaryTemplate) {
          const tD = u.salaryTemplate.deductions ? (typeof u.salaryTemplate.deductions === 'string' ? JSON.parse(u.salaryTemplate.deductions) : u.salaryTemplate.deductions) : [];
          const pfRule = (Array.isArray(tD) ? tD : []).find(d => d.key === 'PROVIDENT_FUND_EMPLOYEE' || d.key === 'PROVIDENT_FUND');
          if (pfRule && Number(pfRule.valueNumber || 0) > 0) pfRate = Number(pfRule.valueNumber);
        }
        const pfBase = Math.max(0, bVal + dVal - eePen - lpPen);
        let calcPf = Number((pfBase * (pfRate / 100)).toFixed(2));
        if (salarySettings?.pfCapEnabled && Number(salarySettings?.pfCapAmount) > 0) {
          calcPf = Math.min(calcPf, Number(salarySettings.pfCapAmount));
        }
        deductions.provident_fund = calcPf;
      }

      // Preserve manual totals if they exist and earnings/deductions are missing or zeroed out (prevents zeroing out historical entries)
      const hasDetailedData = Object.values(earnings || {}).some(v => Number(v) > 0) || Object.values(deductions || {}).some(v => Number(v) > 0);
      const isManualWithTotals = line.isManual && totalsObj?.netSalary > 0 && !hasDetailedData;

      const { earningKeys: tplEarns, deductionKeys: tplDeds, hasTemplate } = getTemplateComponentSets(u.salaryTemplate);
      earnings = sanitizeComponentsByTemplate(earnings, tplEarns, hasTemplate, true);
      deductions = sanitizeComponentsByTemplate(deductions, tplDeds, hasTemplate, false);

      if (isManualWithTotals) {
        // Backfill a basic row so it shows up in PDFs/UI as a non-zero total
        const manualNet = Number(totalsObj.netSalary || 0);
        earnings = { BASIC_SALARY: manualNet };
        deductions = {};
        totalsObj = {
          ...totalsObj,
          totalEarnings: manualNet,
          totalIncentives: 0,
          totalDeductions: 0,
          grossSalary: manualNet,
          netSalary: manualNet,
        };
      } else {
        const te = Object.values(earnings || {}).reduce((s, v) => s + (Number(v) || 0), 0);
        const ti = Object.values(incentives || {}).reduce((s, v) => s + (Number(v) || 0), 0);
        const td = Object.values(deductions || {}).reduce((s, v) => s + (Number(v) || 0), 0);
        totalsObj = {
          ...(totalsObj || {}),
          totalEarnings: te,
          totalIncentives: ti,
          totalDeductions: td,
          grossSalary: te + ti,
          netSalary: te + ti - td,
        };
      }

      if (cycle && cycle.status === 'DRAFT' && line) {
        try {
          await line.update({
            earnings: earnings,
            deductions: deductions,
            attendanceSummary: attendanceSummary,
            totals: totalsObj
          });
        } catch (_) {}
      }
    } catch (_) { /* non-fatal */ }

    return {
      success: true,
      monthKey,
      totals: totalsObj,
      attendanceSummary: attendanceSummary || {},
      earnings: earnings || {},
      incentives: incentives || {},
      deductions: deductions || {},
      isProjected: false,
      user: u,
      paymentStatus: line.paidAt ? 'PAID' : 'DUE',
      generatedAt: line.createdAt,
      isGenerated: true,
      payslipPath: line.payslipPath
    };
  }

  // 2. Fallback: Live Compute (Projected Salary)
  // [Logic adapted from me.js live compute section]
  const [yy, mm] = monthKey.split('-').map(Number);
  const start = `${monthKey}-01`;
  const end = new Date(yy, mm, 0);
  const endKey = `${end.getFullYear()}-${String(end.getMonth() + 1).padStart(2, '0')}-${String(end.getDate()).padStart(2, '0')}`;

  const parseMaybe = (v) => { if (!v) return v; if (typeof v !== 'string') return v; try { v = JSON.parse(v); } catch { return v; } if (typeof v === 'string') { try { v = JSON.parse(v); } catch { } } return v; };

  let sv = parseMaybe(u.salaryValues || u.salary_values || null);
  const sd = {
    basicSalary: Number(u.basicSalary || 0),
    hra: Number(u.hra || 0),
    da: Number(u.da || 0),
    specialAllowance: Number(u.specialAllowance || 0),
    conveyanceAllowance: Number(u.conveyanceAllowance || 0),
    medicalAllowance: Number(u.medicalAllowance || 0),
    telephoneAllowance: Number(u.telephoneAllowance || 0),
    otherAllowances: Number(u.otherAllowances || 0),
    pfDeduction: Number(u.pfDeduction || 0),
    esiDeduction: Number(u.esiDeduction || 0),
    professionalTax: Number(u.professionalTax || 0),
    tdsDeduction: Number(u.tdsDeduction || 0),
    otherDeductions: Number(u.otherDeductions || 0),
  };

  let earnings = {}, incentives = {}, deductions = {};

  const { earningKeys: tplEarningKeys, deductionKeys: tplDeductionKeys, hasTemplate } = getTemplateComponentSets(u.salaryTemplate);

  if (sv && typeof sv === 'object' && (sv.earnings || sv.deductions)) {
    const getVal = (v1, v2, fallback) => {
      const n = Number(v1 ?? v2);
      return Number.isFinite(n) && n !== 0 ? n : Number(fallback || 0);
    };

    earnings = {
      ...(sv.earnings || {}),
      basic_salary: getVal(sv.earnings?.BASIC_SALARY, sv.earnings?.basic_salary, sd.basicSalary),
    };
    const hraVal = getVal(sv.earnings?.HRA, sv.earnings?.hra, sd.hra);
    if (hraVal !== 0 || tplEarningKeys.has('hra')) earnings.hra = hraVal;
    const daVal = getVal(sv.earnings?.DA, sv.earnings?.da, sd.da);
    if (daVal !== 0 || tplEarningKeys.has('da')) earnings.da = daVal;
    const saVal = getVal(sv.earnings?.SPECIAL_ALLOWANCE, sv.earnings?.special_allowance, sd.specialAllowance);
    if (saVal !== 0 || tplEarningKeys.has('special_allowance')) earnings.special_allowance = saVal;

    incentives = (sv.incentives && typeof sv.incentives === 'object') ? sv.incentives : {};
    deductions = { ...(sv.deductions || {}) };

    const pfVal = getVal(sv.deductions?.PROVIDENT_FUND_EMPLOYEE, sv.deductions?.provident_fund, sd.pfDeduction);
    if (pfVal !== 0 || tplDeductionKeys.has('provident_fund')) deductions.provident_fund = pfVal;
    const esiVal = getVal(sv.deductions?.ESI_EMPLOYEE, sv.deductions?.esi, sd.esiDeduction);
    if (esiVal !== 0 || tplDeductionKeys.has('esi')) deductions.esi = esiVal;
    const ptVal = getVal(sv.deductions?.['PROFESSIONAL TAX'], sv.deductions?.professional_tax, sd.professionalTax);
    if (ptVal !== 0 || tplDeductionKeys.has('professional_tax')) deductions.professional_tax = ptVal;
  } else {
    // Construct from flat fields (only include non-zero or template-configured components)
    const rawEarns = {
      basic_salary: sd.basicSalary,
      hra: sd.hra,
      da: sd.da,
      special_allowance: sd.specialAllowance,
      conveyance_allowance: sd.conveyanceAllowance,
      medical_allowance: sd.medicalAllowance,
      telephone_allowance: sd.telephoneAllowance,
      other_allowances: sd.otherAllowances,
    };
    const rawDeds = {
      provident_fund: sd.pfDeduction,
      esi: sd.esiDeduction,
      professional_tax: sd.professionalTax,
      tds: sd.tdsDeduction,
      other_deductions: sd.otherDeductions,
    };
    earnings = sanitizeComponentsByTemplate(rawEarns, tplEarningKeys, hasTemplate, true);
    deductions = sanitizeComponentsByTemplate(rawDeds, tplDeductionKeys, hasTemplate, false);
  }

  let pfCalculatedFromRule = false;
  // Smart Deduction Fallback (Rule-based) if stored values are 0
  if (u.salaryTemplate) {
    const tD = u.salaryTemplate.deductions ? (typeof u.salaryTemplate.deductions === 'string' ? JSON.parse(u.salaryTemplate.deductions) : u.salaryTemplate.deductions) : [];
    const getRule = (key) => (Array.isArray(tD) ? tD : []).find(d => d.key === key);

    const pfRule = getRule('PROVIDENT_FUND_EMPLOYEE') || getRule('PROVIDENT_FUND');
    if (
      pfRule &&
      pfRule.type === 'percent'
    ) {
      const pfBaseAmount = Number(earnings.basic_salary || 0) + Number(earnings.da || 0);
      deductions.provident_fund = Number((pfBaseAmount * (Number(pfRule.valueNumber || 0) / 100)).toFixed(2));
      pfCalculatedFromRule = true;
    } else if (Number(deductions.provident_fund || 0) > 0 || Number(sd.pfDeduction || 0) > 0) {
      const bVal = Number(earnings.basic_salary || 0);
      const daVal = Number(earnings.da || 0);
      const storedPf = Number(deductions.provident_fund || sd.pfDeduction || 0);
      if (bVal > 0 && daVal > 0 && storedPf > 0) {
        const ratio = storedPf / bVal;
        if (ratio > 0 && ratio <= 0.25) {
          deductions.provident_fund = Number(((bVal + daVal) * ratio).toFixed(2));
        }
      }
    }
    if (Number(deductions.esi || 0) === 0) {
      const esiRule = getRule('ESI_EMPLOYEE');
      if (esiRule && esiRule.type === 'percent' && (esiRule.meta?.basedOn === 'TOTAL EARNINGS' || esiRule.meta?.basedOn === 'TOTAL_EARNINGS')) {
        const currentGross = Object.values(earnings).reduce((s, v) => s + (Number(v) || 0), 0);
        deductions.esi = Number((currentGross * (Number(esiRule.valueNumber || 0) / 100)).toFixed(2));
      }
    }
  }

  // Calculate excludeWoLimit and fixedDaysCalcRule from settings
  let excludeWoLimit = 0;
  let excludeWoEffectiveDate = null;
  let salarySettingsObj = null;
  let sandwichSettings = null;
  try {
    const orgAccountId = u.orgAccountId || u.org_account_id;
    if (orgAccountId) {
      const salarySettingsRow = await AppSetting.findOne({
        where: { key: 'salary_settings', orgAccountId }
      });
      if (salarySettingsRow?.value) {
        salarySettingsObj = JSON.parse(salarySettingsRow.value);
        excludeWoLimit = Number(salarySettingsObj?.excludeWoOnAbsentsLimit || 0);
        excludeWoEffectiveDate = salarySettingsObj?.excludeWoOnAbsentsEffectiveDate || null;
      }
      const sandwichRow = await AppSetting.findOne({
        where: { key: 'sandwich_rule_settings', orgAccountId }
      });
      if (sandwichRow?.value) {
        sandwichSettings = JSON.parse(sandwichRow.value);
      }
    }
  } catch (err) {
    console.error('[Payroll] Failed to load excludeWoLimit / sandwichSettings:', err.message);
  }

  // Calculate extended range to cover full calendar weeks overlapping the month
  const getMondayOfDate = (d) => {
    const day = d.getDay();
    const diff = d.getDate() - day + (day === 0 ? -6 : 1);
    return new Date(d.getFullYear(), d.getMonth(), diff);
  };
  const firstDt = new Date(yy, mm - 1, 1);
  const lastDt = new Date(yy, mm - 1, end.getDate());
  
  const mondayOfFirst = getMondayOfDate(firstDt);
  const sundayOfLast = new Date(getMondayOfDate(lastDt).getTime() + 6 * 24 * 60 * 60 * 1000);

  const queryStart = `${mondayOfFirst.getFullYear()}-${String(mondayOfFirst.getMonth() + 1).padStart(2, '0')}-${String(mondayOfFirst.getDate()).padStart(2, '0')}`;
  const queryEnd = `${sundayOfLast.getFullYear()}-${String(sundayOfLast.getMonth() + 1).padStart(2, '0')}-${String(sundayOfLast.getDate()).padStart(2, '0')}`;

  // Calculate REAL attendance from database
  const atts = await Attendance.findAll({
    where: { userId: u.id, date: { [Op.gte]: queryStart, [Op.lte]: queryEnd } },
    attributes: ['status', 'date', 'totalWorkHours', 'punchedInAt', 'punchedOutAt']
  });
  const attMap = {};
  const attObjMap = {};
  for (const a of atts) {
    const k = String(a.date || '').slice(0, 10);
    let st = String(a.status || '').toLowerCase();
    // Treat single punch-in without checkout (where status remained null) as present, consistent with biometric/history
    if (!st && (a.punchedInAt || Number(a.totalWorkHours || 0) > 0)) {
      st = 'present';
    }
    attMap[k] = st;
    attObjMap[k] = a;
  }

  // Build paid/unpaid leave sets from approved leave requests
  let paidLeaveSet = new Set();
  let unpaidLeaveSet = new Set();
  let paidLeaveWeightMap = {};
  try {
    const { LeaveTemplateCategory, StaffLeaveAssignment, LeaveTemplate } = require('../models');
    let categoryMap = new Map();
    try {
      const allCats = await LeaveTemplateCategory.findAll();
      for (const cat of (allCats || [])) {
        const c = cat.toJSON ? cat.toJSON() : cat;
        if (c.key) {
          categoryMap.set(String(c.key).trim().toLowerCase(), c);
          categoryMap.set(String(c.key).trim().toLowerCase().replace(/[\s_]/g, ''), c);
        }
        if (c.name) {
          categoryMap.set(String(c.name).trim().toLowerCase(), c);
          categoryMap.set(String(c.name).trim().toLowerCase().replace(/[\s_]/g, ''), c);
        }
      }
      const leaveAsg = await StaffLeaveAssignment.findOne({
        where: { userId: u.id },
        order: [['effectiveFrom', 'DESC'], ['id', 'DESC']],
        include: [{ model: LeaveTemplate, as: 'template', include: [{ model: LeaveTemplateCategory, as: 'categories' }] }]
      });
      let categories = leaveAsg?.template?.categories || [];
      for (const cat of categories) {
        const c = cat.toJSON ? cat.toJSON() : cat;
        if (c.key) {
          categoryMap.set(String(c.key).trim().toLowerCase(), c);
          categoryMap.set(String(c.key).trim().toLowerCase().replace(/[\s_]/g, ''), c);
        }
        if (c.name) {
          categoryMap.set(String(c.name).trim().toLowerCase(), c);
          categoryMap.set(String(c.name).trim().toLowerCase().replace(/[\s_]/g, ''), c);
        }
      }
    } catch (_) {}

    const lrs = await LeaveRequest.findAll({
      where: { userId: u.id, status: 'APPROVED', startDate: { [Op.lte]: queryEnd }, endDate: { [Op.gte]: queryStart } }
    });
    for (const lr of (lrs || [])) {
      const lrStart = new Date(Math.max(new Date(String(lr.startDate)), new Date(queryStart)));
      const lrEnd = new Date(Math.min(new Date(String(lr.endDate)), new Date(queryEnd)));
      const catKey1 = String(lr.categoryKey || '').trim().toLowerCase();
      const catKey2 = String(lr.leaveType || '').trim().toLowerCase();
      const matchedCat = categoryMap.get(catKey1) || categoryMap.get(catKey2) || categoryMap.get(catKey1.replace(/[\s_]/g, '')) || categoryMap.get(catKey2.replace(/[\s_]/g, ''));
      const isHalfDayPay = !!(matchedCat?.payAsHalfDay === true || matchedCat?.payAsHalfDay === 1 || matchedCat?.pay_as_half_day === true || matchedCat?.pay_as_half_day === 1);
      const dayWeight = isHalfDayPay ? 0.5 : 1.0;

      let paidRem = Number(lr.paidDays || 0);
      let unpaidRem = Number(lr.unpaidDays || 0);
      if (isHalfDayPay && paidRem === Number(lr.days || 0)) {
        paidRem = Number(lr.days || 0);
      }

      for (let dte = new Date(lrStart); dte <= lrEnd; dte.setDate(dte.getDate() + 1)) {
        const k = `${dte.getFullYear()}-${String(dte.getMonth() + 1).padStart(2, '0')}-${String(dte.getDate()).padStart(2, '0')}`;
        if (paidRem > 0) { paidLeaveSet.add(k); paidLeaveWeightMap[k] = dayWeight; paidRem -= 1; }
        else if (unpaidRem > 0) { unpaidLeaveSet.add(k); unpaidRem -= 1; }
        else { paidLeaveSet.add(k); paidLeaveWeightMap[k] = dayWeight; }
      }
    }
  } catch (_) { }

  // Weekly off config (apply only when staff has an effective assignment in this month window)
  let woConfig = [];
  let hasWeeklyOffAssignment = false;
  try {
    if (WeeklyOffTemplate && StaffWeeklyOffAssignment) {
      let asgList = await StaffWeeklyOffAssignment.findAll({
        where: {
          userId: u.id,
          effectiveFrom: { [Op.lte]: queryEnd },
          [Op.or]: [{ effectiveTo: null }, { effectiveTo: { [Op.gte]: queryStart } }],
        },
        order: [['effectiveFrom', 'DESC'], ['id', 'DESC']]
      });
      if (!asgList || !asgList.length) {
        asgList = await StaffWeeklyOffAssignment.findAll({
          where: { userId: u.id },
          order: [['effectiveFrom', 'DESC'], ['id', 'DESC']]
        });
      }
      let asg = (asgList || [])[0];
      if (!asg) {
        const orgId = u.orgAccountId || (u.orgAccount ? u.orgAccount.id : null);
        if (orgId) {
          const orgWoTpl = await WeeklyOffTemplate.findOne({
            where: { orgAccountId: orgId, active: true },
            order: [['id', 'DESC']]
          });
          if (orgWoTpl) {
            hasWeeklyOffAssignment = true;
            let rawCfg = orgWoTpl.config;
            while (typeof rawCfg === 'string' && rawCfg.trim().startsWith('[')) {
              try {
                const p = JSON.parse(rawCfg);
                if (p === rawCfg) break;
                rawCfg = p;
              } catch (e) { break; }
            }
            woConfig = Array.isArray(rawCfg) ? rawCfg : [];
          }
        }
      }
      if (asg) {
        hasWeeklyOffAssignment = true;
        const tplId = asg.weeklyOffTemplateId || asg.weekly_off_template_id || (asg.getDataValue ? asg.getDataValue('weekly_off_template_id') : null);
        const tpl = tplId ? await WeeklyOffTemplate.findByPk(tplId) : null;
        let rawCfg = tpl?.config;
        while (typeof rawCfg === 'string' && rawCfg.trim().startsWith('[')) {
          try {
            const p = JSON.parse(rawCfg);
            if (p === rawCfg) break;
            rawCfg = p;
          } catch (e) { break; }
        }
        woConfig = Array.isArray(rawCfg) ? rawCfg : [];
      }
    }
  } catch (_) { }

  // Holiday set
  let holidaySet = new Set();
  const toDateKey = (v) => {
    if (!v) return '';
    if (v instanceof Date && !Number.isNaN(v.getTime())) {
      return `${v.getFullYear()}-${String(v.getMonth() + 1).padStart(2, '0')}-${String(v.getDate()).padStart(2, '0')}`;
    }
    const raw = String(v);
    const m = raw.match(/\d{4}-\d{2}-\d{2}/);
    if (m && m[0]) return m[0];
    const d = new Date(v);
    if (!Number.isNaN(d.getTime())) {
      return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
    }
    return '';
  };

  // Build roster sets
  const rosterWOSet = new Set();
  const rosterHSet = new Set();
  try {
    const rosters = await StaffRoster.findAll({
      where: { userId: u.id, date: { [Op.gte]: queryStart, [Op.lte]: queryEnd } }
    });
    for (const r of rosters) {
      const k = toDateKey(r.date);
      if (r.status === 'WEEKLY_OFF') rosterWOSet.add(k);
      else if (r.status === 'HOLIDAY') rosterHSet.add(k);
    }
    if (rosters.length > 0) {
      fl.appendFileSync('payroll_debug.log', `[${new Date().toISOString()}] [User ${u.id}] Roster found: WO=${Array.from(rosterWOSet).join(',')}, H=${Array.from(rosterHSet).join(',')}\n`);
    }
  } catch (err) {
    console.error('[Payroll] Failed to fetch rosters:', err.message);
  }

  try {
    let hasg = await StaffHolidayAssignment.findOne({
      where: {
        userId: u.id,
        effectiveFrom: { [Op.lte]: queryEnd },
        [Op.or]: [{ effectiveTo: null }, { effectiveTo: { [Op.gte]: queryStart } }],
      },
      order: [['effectiveFrom', 'DESC'], ['id', 'DESC']],
    });
    let hs = [];
    if (hasg) {
      const tplId = Number(hasg.holidayTemplateId || hasg.holiday_template_id);
      if (Number.isFinite(tplId)) {
        hs = await HolidayDate.findAll({
          where: {
            holidayTemplateId: tplId,
            active: { [Op.not]: false },
            date: { [Op.gte]: queryStart, [Op.lte]: queryEnd },
          },
          attributes: ['date', 'active', 'name'],
        });
      }
    }
    if (!hs || hs.length === 0) {
      const orgId = u.orgAccountId || (u.orgAccount ? u.orgAccount.id : null);
      if (orgId) {
        const orgTpls = await HolidayTemplate.findAll({
          where: { orgAccountId: orgId, active: true },
          attributes: ['id']
        });
        const orgTplIds = orgTpls.map(t => t.id);
        if (orgTplIds.length > 0) {
          hs = await HolidayDate.findAll({
            where: {
              holidayTemplateId: { [Op.in]: orgTplIds },
              active: { [Op.not]: false },
              date: { [Op.gte]: queryStart, [Op.lte]: queryEnd },
            },
            attributes: ['date', 'active', 'name'],
          });
        }
      }
    }
    holidaySet = new Set(
      (hs || [])
        .map(h => ({ h, key: toDateKey(h?.date) }))
        .filter(x => x.h && x.h.active !== false && x.key && x.key >= queryStart && x.key <= queryEnd)
        .map(x => x.key)
    );
  } catch (_) { }

  // Helper to normalize weekly off weeks config
  const normalizeWeeklyOffWeeks = (input) => {
    if (input === 'all' || input === 0 || input === '0') return 'all';
    if (Array.isArray(input)) {
      const lowered = input.map(v => String(v).toLowerCase());
      if (lowered.includes('all') || lowered.includes('0')) return 'all';
      const nums = Array.from(new Set(input.map(v => Number(v)).filter(n => Number.isFinite(n) && n >= 1 && n <= 5)));
      return nums.length > 0 ? nums : 'all';
    }
    const single = String(input ?? '').toLowerCase();
    if (single === 'all' || single === '0') return 'all';
    const n = Number(input);
    if (Number.isFinite(n) && n >= 1 && n <= 5) return [n];
    return 'all';
  };

  // Helper to check weekly off
  const isWeeklyOffForDate = (configArray, jsDate) => {
    try {
      let config = configArray;
      while (typeof config === 'string' && config.trim().startsWith('[')) {
        try {
          const p = JSON.parse(config);
          if (p === config) break;
          config = p;
        } catch (e) { break; }
      }
      if (!Array.isArray(config)) return false;

      const dow = jsDate.getDay();
      const wk = Math.floor((jsDate.getDate() - 1) / 7) + 1;
      for (const cfg of config) {
        if (cfg && Number(cfg.day) === dow) {
          const weeks = normalizeWeeklyOffWeeks(cfg.weeks);
          if (weeks === 'all') return true;
          if (Array.isArray(weeks) && (weeks.includes(wk) || weeks.map(Number).includes(wk))) return true;
        }
      }
      return false;
    } catch (_) { return false; }
  };

  // Fetch Holiday Work Pay Assignments for this staff member
  let payRuleAssignments = [];
  try {
    payRuleAssignments = await StaffHolidayWorkPayAssignment.findAll({
      where: {
        userId: u.id,
        effectiveFrom: { [Op.lte]: queryEnd },
        [Op.or]: [{ effectiveTo: null }, { effectiveTo: { [Op.gte]: queryStart } }],
        active: true
      },
      include: [{ model: HolidayWorkPayRule, as: 'rule' }],
      order: [['effectiveFrom', 'ASC']]
    });
  } catch (err) {
    console.error(`Error fetching pay rule assignments for user ${u.id}:`, err);
  }

  // Pre-calculate weekly off exclusions based on weekly absents limit
  const weekExclusions = new Set();
  if (excludeWoLimit > 0) {
    const weeksMap = {};
    let curr = new Date(mondayOfFirst);
    while (curr <= sundayOfLast) {
      const mon = getMondayOfDate(curr);
      const monKey = `${mon.getFullYear()}-${String(mon.getMonth() + 1).padStart(2, '0')}-${String(mon.getDate()).padStart(2, '0')}`;
      if (!weeksMap[monKey]) {
        weeksMap[monKey] = [];
        for (let i = 0; i < 7; i++) {
          const d = new Date(mon.getFullYear(), mon.getMonth(), mon.getDate() + i);
          weeksMap[monKey].push(d);
        }
      }
      curr = new Date(curr.getTime() + 7 * 24 * 60 * 60 * 1000);
    }

    const todayStart = new Date();
    todayStart.setHours(0, 0, 0, 0);

    for (const monKey of Object.keys(weeksMap)) {
      let absentCountInWeek = 0;
      const daysOfSubWeek = weeksMap[monKey];
      for (const d of daysOfSubWeek) {
        if (d > todayStart) continue;

        const k = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
        const s = attMap[k];

        const isWO = rosterWOSet.has(k) || (hasWeeklyOffAssignment ? isWeeklyOffForDate(woConfig, d) : false);
        const isH = holidaySet.has(k) || rosterHSet.has(k);
        const isPL = paidLeaveSet.has(k);

        if (s === 'present' || s === 'overtime' || s === 'work_from_home' || s === 'half_day') {
          // not absent
        } else if (isWO || isH || isPL) {
          // not absent
        } else if (excludeWoEffectiveDate && k < excludeWoEffectiveDate) {
          // not absent (before effective date)
        } else if (s === 'absent' || unpaidLeaveSet.has(k) || !s) {
          absentCountInWeek += 1;
        }
      }

      if (absentCountInWeek >= excludeWoLimit) {
        for (const d of daysOfSubWeek) {
          const k = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
          const isWO = rosterWOSet.has(k) || (hasWeeklyOffAssignment ? isWeeklyOffForDate(woConfig, d) : false);
          if (isWO) {
            if (!excludeWoEffectiveDate || k >= excludeWoEffectiveDate) {
              weekExclusions.add(k);
            }
          }
        }
      }
    }
  }

  // Sandwich Rule Pre-calculation
  const {
    woSandwichExclusions,
    holidaySandwichExclusions,
    sandwichAbsents,
    sandwichUnpaidOffs,
  } = evaluateSandwichExclusions({
    daysInMonth: end.getDate(),
    yy,
    mm,
    queryStart,
    queryEnd,
    attMap,
    attObjMap,
    paidLeaveSet,
    unpaidLeaveSet,
    holidaySet,
    rosterWOSet,
    rosterHSet,
    woConfig,
    hasWeeklyOffAssignment,
    isWeeklyOffForDate,
    sandwichSettings,
  });

  // Classify calendar days (for current month, only count till today)
  let present = 0, actualPresent = 0, half = 0, leave = 0, paidLeaveCount = 0, unpaidLeave = 0, weeklyOffCount = 0, holidaysCount = 0, absent = 0, woHolidayExtraDays = 0, woHolidayExtraDaysFromSetting = 0, workedHolidayDays = 0, workedWeeklyOffDays = 0;
  let multiplierBreakdown = [];
  let woHolidayExtraDetails = [];
  let paidLeaveDates = [];
  const daysInMonth = end.getDate();
  const daysForRate = settingsPayableDays > 0 ? settingsPayableDays : daysInMonth;
  const now = new Date();
  const todayStart = new Date(now.getFullYear(), now.getMonth(), now.getDate());
  const isCurrentMonth = Number(yy) === now.getFullYear() && Number(mm) === (now.getMonth() + 1);

  for (let dnum = 1; dnum <= daysInMonth; dnum++) {
    const dt = new Date(yy, mm - 1, dnum);
    const key = `${dt.getFullYear()}-${String(dt.getMonth() + 1).padStart(2, '0')}-${String(dnum).padStart(2, '0')}`;
    const s = attMap[key];

    // For current month projection, future days are absent unless explicitly marked with work/leave state.
    if (isCurrentMonth && dt > todayStart && (!s || s === 'weekly_off' || s === 'holiday' || s === 'leave')) {
      const isWO = hasWeeklyOffAssignment ? isWeeklyOffForDate(woConfig, dt) : false;
      const isH = holidaySet.has(key);
      const isPaidL = paidLeaveSet.has(key);
      const isUnpaidL = unpaidLeaveSet.has(key);

      if (isPaidL || s === 'leave') { leave += 1; const w = paidLeaveWeightMap[key] !== undefined ? paidLeaveWeightMap[key] : 1.0; paidLeaveCount += w; paidLeaveDates.push(key); }
      else if (isUnpaidL) { leave += 1; unpaidLeave += 1; }
      else if (isH || s === 'holiday') {
        if (!holidaySandwichExclusions.has(key)) {
          holidaysCount += 1;
        } else if (sandwichAbsents.has(key)) {
          absent += 1;
        }
      }
      else if (isWO || s === 'weekly_off') { 
        if (!weekExclusions.has(key) && !woSandwichExclusions.has(key)) {
          weeklyOffCount += 1; 
        } else if (sandwichAbsents.has(key)) {
          absent += 1;
        }
      }
      continue;
    }

    if (s === 'present' || s === 'overtime' || s === 'work_from_home') {
      const activeAsg = payRuleAssignments.filter(a => a.effectiveFrom <= key && (!a.effectiveTo || a.effectiveTo >= key)).pop();
      const rule = activeAsg?.rule;

      const isWO = rosterWOSet.has(key) || (hasWeeklyOffAssignment ? isWeeklyOffForDate(woConfig, dt) : false);
      const isH = holidaySet.has(key) || rosterHSet.has(key);
      const isPL = paidLeaveSet.has(key);

      let orgExtra = {};
      if (u.orgAccount?.extra) {
        try { orgExtra = typeof u.orgAccount.extra === 'string' ? JSON.parse(u.orgAccount.extra) : u.orgAccount.extra; } catch (e) {}
      }
      const minWorkHours = Number(extraObj.woHolidayMinWorkHours !== undefined ? extraObj.woHolidayMinWorkHours : (orgExtra.woHolidayMinWorkHours || 0));
      const attRec = attObjMap[key];
      let workedHours = Number(attRec?.totalWorkHours || 0);
      if (!workedHours && attRec?.punchedInAt && attRec?.punchedOutAt) {
        workedHours = (new Date(attRec.punchedOutAt) - new Date(attRec.punchedInAt)) / 3600000;
      }
      const meetsMinHours = minWorkHours <= 0 ? true : (workedHours >= minWorkHours || (attRec?.punchedInAt && !attRec?.punchedOutAt));

      if (isH) {
        workedHolidayDays += 1;
        if (extraObj.woHolidayAsExtraDay && meetsMinHours) {
          present += 1;
          actualPresent += 1;
          woHolidayExtraDays += 1;
          woHolidayExtraDaysFromSetting += 1;
          woHolidayExtraDetails.push({
            date: key,
            type: 'Holiday',
            workedHours: Number(workedHours.toFixed(2)),
            addedUnits: 1,
            status: s,
          });
        } else if (extraObj.woHolidayAsOt) {
          holidaysCount += 1;
        } else {
          const mult = (rule?.holidayMultiplier || 1);
          present += mult;
          fl.appendFileSync('payroll_debug.log', `[${new Date().toISOString()}] [User ${u.id}] Date ${key}: HOLIDAY PRESENT. Multiplier=${mult}. New Present Total=${present}\n`);
          actualPresent += 1;
          const added = mult > 1 ? mult - 1 : 0;
          multiplierBreakdown.push({
            date: key,
            type: 'Holiday',
            multiplier: `${mult}x`,
            addedUnits: added,
            baseUnits: 1,
            status: s,
          });
        }
      }
      else if (isWO) {
        workedWeeklyOffDays += 1;
        if (extraObj.woHolidayAsExtraDay && meetsMinHours) {
          present += 1;
          actualPresent += 1;
          woHolidayExtraDays += 1;
          woHolidayExtraDaysFromSetting += 1;
          woHolidayExtraDetails.push({
            date: key,
            type: 'Weekly Off',
            workedHours: Number(workedHours.toFixed(2)),
            addedUnits: 1,
            status: s,
          });
        } else if (extraObj.woHolidayAsOt) {
          weeklyOffCount += 1;
        } else {
          const mult = (rule?.weeklyOffMultiplier || 1);
          present += mult;
          fl.appendFileSync('payroll_debug.log', `[${new Date().toISOString()}] [User ${u.id}] Date ${key}: WEEKLY_OFF PRESENT. Multiplier=${mult}. New Present Total=${present}\n`);
          actualPresent += 1;
          const added = mult > 1 ? mult - 1 : 0;
          multiplierBreakdown.push({
            date: key,
            type: 'Weekly Off',
            multiplier: `${mult}x`,
            addedUnits: added,
            baseUnits: 1,
            status: s,
          });
        }
      }
      else {
        present += 1;
        actualPresent += 1;
      }
      continue;
    }
    if (s === 'half_day') {
      half += 1; // Count for summary
      const activeAsg = payRuleAssignments.filter(a => a.effectiveFrom <= key && (!a.effectiveTo || a.effectiveTo >= key)).pop();
      const rule = activeAsg?.rule;

      const isWO = rosterWOSet.has(key) || (hasWeeklyOffAssignment ? isWeeklyOffForDate(woConfig, dt) : false);
      const isH = holidaySet.has(key) || rosterHSet.has(key);

      let orgExtra = {};
      if (u.orgAccount?.extra) {
        try { orgExtra = typeof u.orgAccount.extra === 'string' ? JSON.parse(u.orgAccount.extra) : u.orgAccount.extra; } catch (e) {}
      }
      const minWorkHours = Number(extraObj.woHolidayMinWorkHours !== undefined ? extraObj.woHolidayMinWorkHours : (orgExtra.woHolidayMinWorkHours || 0));
      const attRec = attObjMap[key];
      let workedHours = Number(attRec?.totalWorkHours || 0);
      if (!workedHours && attRec?.punchedInAt && attRec?.punchedOutAt) {
        workedHours = (new Date(attRec.punchedOutAt) - new Date(attRec.punchedInAt)) / 3600000;
      }
      const meetsMinHours = minWorkHours <= 0 ? true : (workedHours >= minWorkHours || (attRec?.punchedInAt && !attRec?.punchedOutAt));

      if (isH) {
        workedHolidayDays += 0.5;
        if (extraObj.woHolidayAsExtraDay && meetsMinHours) {
          holidaysCount += 0.5;
          present += 0.5;
          actualPresent += 0.5;
          woHolidayExtraDays += 0.5;
          woHolidayExtraDaysFromSetting += 0.5;
          woHolidayExtraDetails.push({
            date: key,
            type: 'Holiday',
            workedHours: Number(workedHours.toFixed(2)),
            addedUnits: 0.5,
            status: s,
          });
        } else if (extraObj.woHolidayAsOt) {
          holidaysCount += 1;
        } else {
          const mult = (rule?.holidayMultiplier || 1);
          let val = 0.5 * mult;
          present += val;
          actualPresent += 0.5;
          multiplierBreakdown.push({
            date: key,
            type: 'Holiday',
            multiplier: `${mult}x`,
            addedUnits: (mult - 1) * 0.5 + 0.5,
            baseUnits: 0.5,
            status: s,
          });
        }
      }
      else if (isWO) {
        workedWeeklyOffDays += 0.5;
        if (extraObj.woHolidayAsExtraDay && meetsMinHours) {
          weeklyOffCount += 0.5;
          present += 0.5;
          actualPresent += 0.5;
          woHolidayExtraDays += 0.5;
          woHolidayExtraDaysFromSetting += 0.5;
          woHolidayExtraDetails.push({
            date: key,
            type: 'Weekly Off',
            workedHours: Number(workedHours.toFixed(2)),
            addedUnits: 0.5,
            status: s,
          });
        } else if (extraObj.woHolidayAsOt) {
          weeklyOffCount += 1;
        } else {
          const mult = (rule?.weeklyOffMultiplier || 1);
          let val = 0.5 * mult;
          present += val;
          actualPresent += 0.5;
          multiplierBreakdown.push({
            date: key,
            type: 'Weekly Off',
            multiplier: `${mult}x`,
            addedUnits: (mult - 1) * 0.5 + 0.5,
            baseUnits: 0.5,
            status: s,
          });
        }
      }
      else {
        present += 0.5;
        actualPresent += 0.5;
      }
      continue;
    }
    // If approved leave covers this day (including sandwich leaves across weekly off/holidays), count as leave
    if (s === 'leave' || paidLeaveSet.has(key)) { 
      leave += 1; 
      const w = paidLeaveWeightMap[key] !== undefined ? paidLeaveWeightMap[key] : 1.0; 
      paidLeaveCount += w; 
      paidLeaveDates.push(key); 
      continue; 
    }
    if (unpaidLeaveSet.has(key)) { 
      leave += 1; 
      unpaidLeave += 1; 
      continue; 
    }

    if (s === 'weekly_off') { 
      if (!weekExclusions.has(key) && !woSandwichExclusions.has(key)) {
        weeklyOffCount += 1; 
      } else if (sandwichAbsents.has(key)) {
        absent += 1;
      }
      continue; 
    }
    if (s === 'holiday') {
      if (!holidaySandwichExclusions.has(key)) {
        holidaysCount += 1;
      } else if (sandwichAbsents.has(key)) {
        absent += 1;
      }
      continue;
    }

    // No explicit attendance or 'absent' marked: check if it's a WO/Holiday first
    const isWO = rosterWOSet.has(key) || (hasWeeklyOffAssignment ? isWeeklyOffForDate(woConfig, dt) : false);
    const isH = holidaySet.has(key) || rosterHSet.has(key);

    if (isH) {
      if (!holidaySandwichExclusions.has(key)) {
        holidaysCount += 1;
      } else if (sandwichAbsents.has(key)) {
        absent += 1;
      }
      continue;
    }
    if (isWO) { 
      if (!weekExclusions.has(key) && !woSandwichExclusions.has(key)) {
        weeklyOffCount += 1; 
      } else if (sandwichAbsents.has(key)) {
        absent += 1;
      }
      continue; 
    }

    if (s === 'absent') { absent += 1; continue; }

    // For past days with no record at all
    // Only count as absent if the date is in the past (today or before)
    const today = new Date(); today.setHours(0, 0, 0, 0);
    if (dt <= today) { absent += 1; }
  }

  let payableUnits = present + paidLeaveCount + weeklyOffCount + holidaysCount;
  const basePayableUnits = payableUnits;
  const coercedSettings = coerceSalarySettings(salarySettingsObj);
  const isFixedDaysMode = ['every_30', 'every_28', 'every_26'].includes(coercedSettings.payableDaysMode);
  const fixedCalcRule = coercedSettings.fixedDaysCalcRule || coercedSettings.thirtyDaysCalcRule || 'deduct_extra_days';

  const totalBaseEarnings = Object.values(earnings || {}).reduce((s, v) => s + (Number(v) || 0), 0);
  const baseGross = Number(u.grossSalary) > 0 ? Number(u.grossSalary) : (Number(sd.grossSalary) > 0 ? Number(sd.grossSalary) : totalBaseEarnings);
  const dailySalary = daysForRate > 0 ? (baseGross / daysForRate) : (baseGross / 30);

  let computedPayableUnits = basePayableUnits;
  let extraHolidayWoBenefit =
    woHolidayExtraDaysFromSetting > 0
      ? Math.round(woHolidayExtraDaysFromSetting * dailySalary)
      : 0;

  if (isFixedDaysMode) {
    if (fixedCalcRule === 'actual_earned_days') {
      computedPayableUnits = basePayableUnits;
    } else if (fixedCalcRule === 'capped_30_benefit') {
      if (basePayableUnits <= daysForRate) {
        // Earned <= 30 (e.g. 29 earned days): Pay exact earned days without -1 deduction
        computedPayableUnits = basePayableUnits;
      } else {
        // Earned > 30:
        // Extra benefit applies ONLY if staff was present/worked on Holiday or Weekly Off
        computedPayableUnits = daysForRate; // Base capped at exactly 30
        if (woHolidayExtraDaysFromSetting === 0) {
          const hasWorkedHolidayOrWo = (workedHolidayDays > 0 || workedWeeklyOffDays > 0 || (woHolidayExtraDays || 0) > 0);
          if (hasWorkedHolidayOrWo) {
            const extraWorkedDays = (workedHolidayDays + workedWeeklyOffDays) > 0
              ? (workedHolidayDays + workedWeeklyOffDays)
              : (woHolidayExtraDays || 0);
            extraHolidayWoBenefit = Math.round(extraWorkedDays * dailySalary);
            if (extraWorkedDays > 0) {
              woHolidayExtraDays = extraWorkedDays;
            }
          }
        }
      }

      // Rule 3 Cap: In 31-day months, Payable Days + Absent must not exceed daysForRate (e.g. 30)
      if (daysInMonth > daysForRate && (computedPayableUnits + absent) > daysForRate) {
        computedPayableUnits = Math.max(0, daysForRate - absent);
      }
    } else {
      // Rule 1: Fixed Base Days (deduct extra calendar days)
      computedPayableUnits = Math.max(0, basePayableUnits - (daysInMonth - daysForRate));
    }
  } else {
    computedPayableUnits = basePayableUnits;
  }

  let ratio = daysForRate > 0 ? Math.max(0, computedPayableUnits / daysForRate) : 0;



  // Calculate Late Penalty separately via the new meta function
  let lp = await computeLatePenaltyMeta({
    userId: u.id,
    monthKey,
    orgAccount: u.orgAccount,
    baseSalary: Number(earnings.basic_salary || sd.basicSalary || 0) + Number(earnings.da || sd.da || 0)
  });

  // fl is globally defined
  fl.appendFileSync('payroll_debug.log', `[${new Date().toISOString()}] [User ${u.id}] calculateSalary (Live): lpResult: ${JSON.stringify(lp)}\n`);

  const latePenaltyAmount = Number(lp?.latePunchInPenalty || 0);
  if (latePenaltyAmount > 0) {
    deductions = { ...deductions, late_punchin_penalty: latePenaltyAmount };
  }
  ratio = daysForRate > 0 ? Math.max(0, computedPayableUnits / daysForRate) : 1;

  let rmoTargetHours = 480;
  let rmoTotalWorkedHours = 0;
  let rmoAssignedHours = 120;
  let isRmo = false;

  // Load RMO settings
  try {
    const rmoRow = await AppSetting.findOne({ where: { key: 'rmo_settings', orgAccountId: u.orgAccountId } });
    if (rmoRow) {
      const rmoSettings = JSON.parse(rmoRow.value);
      isRmo = Array.isArray(rmoSettings?.staffIds) && rmoSettings.staffIds.map(Number).includes(Number(u.id));
      if (isRmo) {
        rmoTargetHours = Number(rmoSettings.targetHours || 480);
      }
    }
  } catch (e) {
    console.error('[RMO Settings Load Fail]', e);
  }

  if (isRmo) {
    // Sum actual worked hours from month's attendance records
    rmoTotalWorkedHours = atts.reduce((sum, a) => sum + Number(a.totalWorkHours || 0), 0);

    // Resolve assigned shift template to get work minutes / 60
    try {
      const shiftAsg = await StaffShiftAssignment.findOne({
        where: {
          userId: u.id,
          effectiveFrom: { [Op.lte]: endKey },
          [Op.or]: [{ effectiveTo: null }, { effectiveTo: { [Op.gte]: start } }]
        },
        include: [{ model: ShiftTemplate, as: 'template' }],
        order: [['effectiveFrom', 'DESC'], ['id', 'DESC']]
      });
      if (shiftAsg?.template?.workMinutes) {
        rmoAssignedHours = Number((shiftAsg.template.workMinutes / 60).toFixed(2));
      }
    } catch (e) {
      console.error('[RMO Shift Resolve Fail]', e);
    }

    ratio = rmoTargetHours > 0 ? Math.min(1.0, rmoTotalWorkedHours / rmoTargetHours) : 1.0;
  }

  const loanDeduction = await calculateLoanDeduction();
  const advanceDeduction = await calculateAdvanceDeduction();

  // Re-construct deductions for live compute
  // Use the deductions object which already has merged values from sv and flat columns
  let liveDeductions = { ...deductions };

  // Ensure basic keys are present and mapped from any aliases
  if (!liveDeductions.provident_fund && sd.pfDeduction) liveDeductions.provident_fund = sd.pfDeduction;
  if (!liveDeductions.esi && sd.esiDeduction) liveDeductions.esi = sd.esiDeduction;
  if (!liveDeductions.professional_tax && sd.professionalTax) liveDeductions.professional_tax = sd.professionalTax;
  if (!liveDeductions.income_tax && sd.tdsDeduction) liveDeductions.income_tax = sd.tdsDeduction;
  if (!liveDeductions.other_deductions && sd.otherDeductions) liveDeductions.other_deductions = sd.otherDeductions;

  if (loanDeduction > 0) {
    liveDeductions['loan_emi'] = loanDeduction;
  }
  if (advanceDeduction > 0) {
    liveDeductions['advance_deduction'] = advanceDeduction;
  }

  const finalEarnings = { ...earnings };
  const finalIncentives = incentives;
  const finalDeductions = liveDeductions;

  // FETCH SETTLED EXPENSES & ADVANCE AGAINST EXPENSE RECONCILIATION
  try {
    const { ExpenseClaim, StaffAdvance } = require('../models');

    // 1. Fetch Advance Against Expense for this employee in current cycle
    const expenseAdvances = await StaffAdvance.findAll({
      where: {
        staffId: u.id,
        orgAccountId: u.orgAccountId,
        advanceCategory: 'expense',
        status: { [Op.ne]: 'cancelled' },
        [Op.or]: [
          { deductionMonth: monthKey },
          { advanceDate: { [Op.gte]: start, [Op.lte]: endKey } }
        ]
      }
    });
    const totalExpenseAdvance = expenseAdvances.reduce((sum, a) => sum + (Number(a.amount) || 0), 0);

    // 2. Fetch ONLY SETTLED expenses for this staff in this payroll cycle
    // (Only claims that are approved and marked as settled will be adjusted against advance in payroll)
    const settledClaims = await ExpenseClaim.findAll({
      where: {
        userId: u.id,
        status: 'settled',
        expenseDate: { [Op.gte]: start, [Op.lte]: endKey }
      }
    });

    let totalSettledExpense = 0;
    for (const exp of settledClaims) {
      const baseAmt = Number(exp.approvedAmount !== null && exp.approvedAmount !== undefined ? exp.approvedAmount : (exp.amount || 0));
      const paidAmt = Number(exp.paidAmount || 0);
      const remainingAmt = Math.max(0, baseAmt - paidAmt);
      totalSettledExpense += remainingAmt;
    }

    // ONLY reconcile with payroll if there are SETTLED claims for this staff!
    // Until claims are approved and marked as settled, do NOT deduct or adjust advance against expense in payroll!
    if (totalExpenseAdvance > 0 && settledClaims.length > 0) {
      const diff = totalSettledExpense - totalExpenseAdvance;
      if (diff < 0) {
        // Advance > Settled Expense => Deduct remaining advance from salary
        finalDeductions['advance_against_expense'] = Math.round(Math.abs(diff) * 100) / 100;
      } else if (diff > 0) {
        // Settled Expense > Advance => Add extra reimbursement to salary
        finalEarnings['expense_reimbursement'] = Math.round(diff * 100) / 100;
      }
    } else if (totalExpenseAdvance === 0) {
      // Normal flow when NO advance against expense was taken:
      for (const exp of settledClaims) {
        const label = `EXPENSE: ${exp.expenseType || 'Claim'}`;
        const baseAmt = Number(exp.approvedAmount !== null && exp.approvedAmount !== undefined ? exp.approvedAmount : (exp.amount || 0));
        const paidAmt = Number(exp.paidAmount || 0);
        const remainingAmt = Math.max(0, baseAmt - paidAmt);
        if (remainingAmt > 0) {
          finalEarnings[label] = (finalEarnings[label] || 0) + remainingAmt;
        }
      }
    }
  } catch (e) {
    console.error('Error reconciling expenses with advances for payroll:', e);
  }

  const sumObj = (o) => Object.values(o || {}).reduce((s, v) => s + (Number(v) || 0), 0);

  // Pro-rate deductions (Except LOAN_EMI and ADVANCE_DEDUCTION)
  Object.keys(finalDeductions).forEach(k => {
    if (k !== 'loan_emi' && k !== 'advance_deduction' && k !== 'advance_against_expense') {
      finalDeductions[k] = Math.round(Number(finalDeductions[k] || 0) * ratio);
    }
  });

  // Pro-rate standard incentives
  Object.keys(finalIncentives).forEach(k => {
    finalIncentives[k] = Math.round(Number(finalIncentives[k] || 0) * ratio);
  });

  // FETCH APPROVED SALES INCENTIVES (Not pro-rated)
  try {
    const approvedIncentives = await StaffSalesIncentive.findAll({
      where: {
        staffUserId: u.id,
        status: 'approved',
        approvedAt: { [Op.gte]: start, [Op.lte]: endKey }
      },
      include: [{ model: SalesIncentiveRule, as: 'rule', attributes: ['name'] }]
    });

    for (const inc of approvedIncentives) {
      const label = `SALES_INCENTIVE: ${inc.rule?.name || 'Incentive'}`;
      finalIncentives[label] = (finalIncentives[label] || 0) + Number(inc.incentiveAmount || 0);
    }
  } catch (e) {
    console.error('Error fetching sales incentives for payroll:', e);
  }

  // Pro-rate standard earnings, keep Expenses as is
  Object.keys(finalEarnings).forEach(k => {
    if (!k.startsWith('EXPENSE:') && k !== 'expense_reimbursement') {
      finalEarnings[k] = Math.round(Number(finalEarnings[k] || 0) * ratio);
    }
  });
  if (extraHolidayWoBenefit > 0) {
    finalEarnings.OT_PAYABLE_DAYS = (finalEarnings.OT_PAYABLE_DAYS || 0) + extraHolidayWoBenefit;
  }

  // FETCH APPROVED LEAVE ENCASHMENTS (Not pro-rated)
  try {
    const encashments = await LeaveEncashment.findAll({
      where: {
        userId: u.id,
        status: 'APPROVED',
        monthKey: monthKey
      }
    });

    for (const enc of encashments) {
      // Calculate amount if not already stored: (Basic + DA) / 30 * days
      // Or if staff has a specific Rate, use that. For now, we take from flat fields.
      let amount = Number(enc.amount || 0);
      if (amount <= 0) {
        const base = Number(earnings?.basic_salary || sd.basicSalary || 0) + Number(earnings?.da || sd.da || 0);
        const dailyRate = base / daysForRate;
        amount = Math.round(dailyRate * Number(enc.days || 0));
      }
      const catName = categoryNames[enc.categoryKey.toLowerCase()] || enc.categoryKey.toUpperCase();
      const label = `LEAVE_ENCASHMENT: ${catName}`;
      finalEarnings[label] = (finalEarnings[label] || 0) + amount;
    }
  } catch (e) {
    console.error('Error fetching leave encashment for payroll:', e);
  }

  // Overtime pay
  const basicSalary = Number(finalEarnings.basic_salary || sd.basicSalary || 0) + Number(finalEarnings.da || sd.da || 0);
  const [overtime, earlyExit, breakMeta, earlyOvertime] = await Promise.all([
    computeOvertimeMeta({ userId: u.id, monthKey, overtimeBaseSalary: basicSalary, orgAccount: u.orgAccount }),
    computeEarlyExitMeta({ userId: u.id, monthKey, orgAccount: u.orgAccount }),
    computeBreakMeta({ userId: u.id, monthKey, orgAccount: u.orgAccount }),
    computeEarlyOvertimeMeta({ userId: u.id, monthKey, orgAccount: u.orgAccount }),
  ]);

  if (overtime.overtimePay > 0) {
    finalEarnings.overtime_pay = overtime.overtimePay;
  } else {
    // FORCE DELETE if no rule or zero
    delete finalEarnings.overtime_pay;
    delete finalEarnings.OVERTIME_PAY;
  }

  if (earlyOvertime.earlyOvertimePay > 0) {
    finalEarnings.early_overtime_pay = (finalEarnings.early_overtime_pay || 0) + earlyOvertime.earlyOvertimePay;
  } else {
    delete finalEarnings.early_overtime_pay;
  }

  // Early Exit penalties
  if (earlyExit.earlyExitPenalty > 0) {
    finalDeductions.early_exit_penalty = (finalDeductions.early_exit_penalty || 0) + earlyExit.earlyExitPenalty;
  }

  // Break penalties
  if (breakMeta.breakPenalty > 0) {
    finalDeductions.break_penalty = (finalDeductions.break_penalty || 0) + breakMeta.breakPenalty;
  }

  // Recalculate PF on Basic + DA (and subtract penalties if basic_minus_penalties mode)
  let pfRule = null;
  let hasPfEnabled = false;
  if (u.salaryTemplate) {
    const tD = u.salaryTemplate.deductions ? (typeof u.salaryTemplate.deductions === 'string' ? JSON.parse(u.salaryTemplate.deductions) : u.salaryTemplate.deductions) : [];
    const getRule = (key) => (Array.isArray(tD) ? tD : []).find(d => d.key === key);
    pfRule = getRule('PROVIDENT_FUND_EMPLOYEE') || getRule('PROVIDENT_FUND');
    hasPfEnabled = !!pfRule;
  } else {
    hasPfEnabled = Number(finalDeductions.provident_fund || 0) > 0 || Number(sd.pfDeduction || 0) > 0;
  }

  if (hasPfEnabled) {
    let pfRate = 12; // Statutory default rate (12%)
    if (pfRule && Number(pfRule.valueNumber || 0) > 0) {
      pfRate = Number(pfRule.valueNumber);
    }

    const getBasicVal = (obj) => Number(obj?.basic_salary ?? obj?.BASIC_SALARY ?? obj?.['BASIC SALARY'] ?? obj?.basicSalary ?? obj?.basic ?? sd.basicSalary ?? 0);
    const getDaVal = (obj) => Number(obj?.da ?? obj?.DA ?? obj?.['DA SALARY'] ?? obj?.da_salary ?? obj?.daSalary ?? sd.da ?? 0);
    let pfBase = getBasicVal(finalEarnings) + getDaVal(finalEarnings);

    const activePfMode = salarySettings?.pfCalculationMode || coercedSettings?.pfCalculationMode || salarySettingsObj?.pfCalculationMode;
    if (activePfMode === 'basic_minus_penalties') {
      const earlyExitPenalty = Number(finalDeductions.early_exit_penalty || 0);
      const latePenalty = Number(finalDeductions.late_punchin_penalty || 0);
      pfBase = Math.max(0, pfBase - earlyExitPenalty - latePenalty);
    }
    finalDeductions.provident_fund = Number((pfBase * (pfRate / 100)).toFixed(2));

    // Apply PF Capping Limit if enabled
    if (coercedSettings.pfCapEnabled && Number(coercedSettings.pfCapAmount) > 0) {
      const isEffective = !coercedSettings.pfCapEffectiveDate || (endKey && endKey >= coercedSettings.pfCapEffectiveDate);
      if (isEffective) {
        const capLimit = Number(coercedSettings.pfCapAmount);
        if (Number(finalDeductions.provident_fund || 0) > capLimit) {
          finalDeductions.provident_fund = capLimit;
        }
      }
    }
  } else {
    delete finalDeductions.provident_fund;
    delete finalDeductions.PROVIDENT_FUND;
    delete finalDeductions.PROVIDENT_FUND_EMPLOYEE;
  }

  // 3. APPLY TENURE BONUS (Only if live compute and month matches)
  let newMonthsPaid = 0;
  let tenureBonusMeta = null;
  try {
    const assignment = await StaffTenureBonusAssignment.findOne({
      where: {
        userId: u.id,
        effectiveFrom: { [Op.lte]: endKey }
      },
      include: [{ model: TenureBonusRule, as: 'rule' }],
      order: [['effectiveFrom', 'DESC']]
    });

    if (assignment && assignment.rule && assignment.rule.active) {
      const bRule = assignment.rule;
      const ruleMonthPart = (bRule.paymentMonth || '').split('-')[1];
      const currentMonthPart = (monthKey || '').split('-')[1];

      if (ruleMonthPart && currentMonthPart && ruleMonthPart === currentMonthPart) {
        let bConfig = bRule.config;
        while (typeof bConfig === 'string') {
          try {
            const parsed = JSON.parse(bConfig);
            if (parsed === bConfig) break;
            bConfig = parsed;
          } catch (_) {
            break;
          }
        }
        if (!Array.isArray(bConfig)) bConfig = [];

      const p = u.profile ? (typeof u.profile.get === 'function' ? u.profile.get({ plain: true }) : u.profile) : {};
      const joiningDate = p.dateOfJoining || p.date_of_joining;

      if (joiningDate) {
        const tenureMonths = calculateTenureMonths(joiningDate, monthKey);

        // Find how many months were already paid
        const currentCycleId = cycle ? cycle.id : null;
        const pastLines = await PayrollLine.findAll({
          where: {
            userId: u.id,
            status: 'INCLUDED',
            ...(currentCycleId ? { cycleId: { [Op.ne]: currentCycleId } } : {})
          }
        });
        let paidMonths = 0;
        for (const pl of pastLines) {
          let parsedTotals = pl.totals;
          if (typeof parsedTotals === 'string') {
            try {
              parsedTotals = JSON.parse(parsedTotals);
            } catch (_) {}
          }
          if (parsedTotals && parsedTotals.tenureBonusMonthsPaid) {
            paidMonths += Number(parsedTotals.tenureBonusMonthsPaid || 0);
          }
        }

        const unpaidMonths = tenureMonths - paidMonths;
        if (unpaidMonths > 0) {
          const sortedBrackets = [...bConfig].sort((a, b) => Number(a.min || 0) - Number(b.min || 0));
          let totalBonusAmount = 0;
          const grossSalary_pre = sumObj(finalEarnings) + sumObj(finalIncentives);

          let matchedMin = '';
          let matchedMax = '';
          let matchedPercent = '';

          for (let i = 0; i < sortedBrackets.length; i++) {
            const bracket = sortedBrackets[i];
            const min = Number(bracket.min || 0);
            const max = Number(bracket.max || 999);
            
            if (tenureMonths >= min) {
              const startIdx = i === 0 ? 1 : min;
              const start = Math.max(paidMonths + 1, startIdx);
              const end = Math.min(tenureMonths, max);
              
              if (end >= start) {
                const monthsInBracket = end - start + 1;
                const type = bracket.type || 'percent';
                const val = Number(bracket.value !== undefined ? bracket.value : bracket.percent || 0);

                matchedMin = bracket.min;
                matchedMax = bracket.max ? bracket.max : '';
                matchedPercent = val;

                if (type === 'days') {
                  const dailyRate = daysForRate > 0 ? (grossSalary_pre / daysForRate) : (grossSalary_pre / 30);
                  const monthlyRate = (val * dailyRate) / 12;
                  totalBonusAmount += monthlyRate * monthsInBracket;
                } else {
                  totalBonusAmount += grossSalary_pre * (val / 100) * monthsInBracket;
                }
              }
            }
          }

          if (totalBonusAmount > 0) {
            const bonusAmt = Number(totalBonusAmount.toFixed(2));
            if (bonusAmt > 0) {
              finalEarnings.TENURE_BONUS = bonusAmt;
              newMonthsPaid = unpaidMonths;
              tenureBonusMeta = {
                ruleName: bRule.name,
                totalTenureMonths: tenureMonths,
                tenureMonths: tenureMonths,
                paidMonthsBefore: paidMonths,
                newMonthsPaid: unpaidMonths,
                amount: bonusAmt,
                bracketMin: matchedMin,
                bracketMax: matchedMax,
                bracketPercent: matchedPercent,
                bracketDetails: sortedBrackets.map(b => ({
                  min: b.min,
                  max: b.max,
                  percent: b.percent,
                  type: b.type || 'percent',
                  value: b.value !== undefined ? b.value : b.percent
                }))
              };
              try {
                require('fs').appendFileSync('payroll_debug.log', `[Bonus] User ${u.id}: Rule=${bRule.name}, Tenure=${tenureMonths}mo, PaidBefore=${paidMonths}mo, NewPaid=${unpaidMonths}mo, Bonus=${bonusAmt}\n`);
              } catch (_) { }
            }
          }
        }
      }
    }
  }
  } catch (e) {
    console.error(`[Payroll-Bonus] Failed to calculate bonus: ${e.message}`);
  }

  // Round all components to 2 decimal places first to prevent summation mismatch
  for (const k of Object.keys(finalEarnings)) {
    finalEarnings[k] = Math.round(Number(finalEarnings[k] || 0) * 100) / 100;
  }
  for (const k of Object.keys(finalIncentives)) {
    finalIncentives[k] = Math.round(Number(finalIncentives[k] || 0) * 100) / 100;
  }
  for (const k of Object.keys(finalDeductions)) {
    finalDeductions[k] = Math.round(Number(finalDeductions[k] || 0) * 100) / 100;
  }

  const _totalEarnings = sumObj(finalEarnings);
  const _totalIncentives = sumObj(finalIncentives);
  const _totalDeductions = sumObj(finalDeductions);

  const grossSalary = _totalEarnings + _totalIncentives;

  // --- Dynamic ESI and PT Logic ---
  if (u.salaryTemplate) {
    const template = u.salaryTemplate;
    let templateDeductions = [];
    try {
      templateDeductions = typeof template.deductions === 'string' ? JSON.parse(template.deductions) : (template.deductions || []);
    } catch (e) { }

    for (const rule of templateDeductions) {
      // ESI Rule: 0.75% only if gross <= dynamic salaryLimit (default 21000)
      if (rule.key === 'ESI_EMPLOYEE' || rule.type === 'ESI') {
        const limit = rule.meta?.salaryLimit !== undefined && rule.meta?.salaryLimit !== null ? Number(rule.meta.salaryLimit) : 21000;
        
        let esiBaseSalary = grossSalary;
        let isEsiSettingsEffective = false;
        if (salarySettings?.esiEffectiveDate) {
          const cycleDateStr = `${monthKey}-01`;
          const effDateStr = salarySettings.esiEffectiveDate;
          if (cycleDateStr >= effDateStr) {
            isEsiSettingsEffective = true;
          }
        } else if (salarySettings?.esiCalculationBase) {
          isEsiSettingsEffective = true;
        }

        if (isEsiSettingsEffective) {
          let earningsBase = _totalEarnings + _totalIncentives;
          
          if (salarySettings.esiExcludeOt) {
            earningsBase -= Number(finalEarnings.overtime_pay || 0);
            earningsBase -= Number(finalEarnings.early_overtime_pay || 0);
          }
          if (salarySettings.esiExcludeNoAbsentPay) {
            earningsBase -= Number(finalEarnings.no_absent_pay || 0);
          }
          
          if (salarySettings.esiCalculationBase === "net_pay") {
            const totalDeductionsBeforeEsi = Object.keys(finalDeductions).reduce((sum, k) => {
              if (k === 'esi' || k === 'ESI') return sum;
              if (salarySettings.esiExcludePf && (k === 'provident_fund' || k === 'pf' || k === 'PROVIDENT_FUND')) return sum;
              if (salarySettings.esiExcludePt && (k === 'professional_tax' || k === 'pt' || k === 'ptax' || k === 'PROFESSIONAL_TAX' || k === 'PT')) return sum;
              if (salarySettings.esiExcludeTds && (k === 'income_tax' || k === 'tds' || k === 'TDS' || k === 'INCOME TAX')) return sum;
              if (salarySettings.esiExcludeAdvance && (k === 'advance_deduction' || k === 'advance')) return sum;
              if (salarySettings.esiExcludeLoan && (k === 'loan_emi' || k === 'loan')) return sum;
              return sum + Number(finalDeductions[k] || 0);
            }, 0);
            
            esiBaseSalary = Math.max(0, earningsBase - totalDeductionsBeforeEsi);
          } else {
            esiBaseSalary = earningsBase;
          }
          
          esiBaseSalary = Math.round(esiBaseSalary * 100) / 100;
        }

        if (esiBaseSalary > limit) {
          finalDeductions.esi = 0;
          if (finalDeductions.ESI) finalDeductions.ESI = 0;
        } else {
          // Recalculate 0.75% on the custom ESI base salary with 2 decimal precision
          const esiPercent = Number(rule.valueNumber || 0.75);
          const calculatedEsi = Number((esiBaseSalary * (esiPercent / 100)).toFixed(2));
          finalDeductions.esi = calculatedEsi;
          if (finalDeductions.ESI) finalDeductions.ESI = calculatedEsi;
        }
      }

      // Professional Tax Slab Rule
      if (rule.key === 'PROFESSIONAL_TAX' || rule.key === 'PROFESSIONAL TAX' || rule.type === 'PT' || rule.key === 'PT') {
        const slabs = rule.slabs || rule.meta?.slabs || [];
        if (Array.isArray(slabs) && slabs.length > 0) {
          let ptAmount = 0;
          for (const slab of slabs) {
            const from = Number(slab.from || slab.min || 0);
            const to = Number(slab.to || slab.max || 9999999);
            if (grossSalary >= from && grossSalary <= to) {
              ptAmount = Number(slab.amount || slab.value || 0);
              break;
            }
          }
          finalDeductions.professional_tax = ptAmount;
          if (finalDeductions.PT) finalDeductions.PT = ptAmount;
        }
      }
    }
  }
  // --- ESI as TA Logic ---
  let updatedTotalEarnings = _totalEarnings;
  let updatedGrossSalary = grossSalary;
  if (extraObj && (extraObj.esiAsTa === true || extraObj.esiAsTa === 'true')) {
    const esiAmt = Number(finalDeductions.esi || finalDeductions.ESI || 0);
    if (esiAmt > 0) {
      finalEarnings.travel_allowance = Number(finalEarnings.travel_allowance || 0) + esiAmt;
      updatedTotalEarnings = sumObj(finalEarnings);
      updatedGrossSalary = updatedTotalEarnings + _totalIncentives;
    }
  }

  const noAbsentPayAmt = Number(extraObj?.noAbsentPay || 0);
  if (noAbsentPayAmt > 0 && Number(absent || 0) === 0) {
    finalEarnings.no_absent_pay = noAbsentPayAmt;
    updatedTotalEarnings = sumObj(finalEarnings);
    updatedGrossSalary = updatedTotalEarnings + _totalIncentives;
  } else if (finalEarnings.no_absent_pay !== undefined) {
    delete finalEarnings.no_absent_pay;
    updatedTotalEarnings = sumObj(finalEarnings);
    updatedGrossSalary = updatedTotalEarnings + _totalIncentives;
  }

  // Filter earnings & deductions strictly against assigned Salary Template (avoid zero-valued unconfigured keys like PF: 0)
  const cleanedEarnings = sanitizeComponentsByTemplate(finalEarnings, tplEarningKeys, hasTemplate, true);
  const cleanedDeductions = sanitizeComponentsByTemplate(finalDeductions, tplDeductionKeys, hasTemplate, false);
  const finalTotalEarnings = Object.values(cleanedEarnings).reduce((s, v) => s + (Number(v) || 0), 0);
  const finalGrossSalary = finalTotalEarnings + _totalIncentives;

  // Recalculate total deductions and net salary after overrides
  const updatedTotalDeductions = Object.values(cleanedDeductions).reduce((s, v) => s + (Number(v) || 0), 0);
  const netSalary = finalGrossSalary - updatedTotalDeductions;
  // --- End Dynamic Logic ---

  return {
    success: true,
    monthKey,
    totals: {
      totalEarnings: finalTotalEarnings,
      totalIncentives: _totalIncentives,
      totalDeductions: updatedTotalDeductions,
      grossSalary: finalGrossSalary,
      netSalary: Math.max(0, netSalary),
      ratio,
      tenureBonusMonthsPaid: newMonthsPaid
    },
    attendanceSummary: {
      present: actualPresent, half, leave, paidLeave: paidLeaveCount, paidLeaveDates,
      absent, weeklyOff: weeklyOffCount, holidays: holidaysCount, ratio, woHolidayExtraDays, woHolidayExtraDetails, multiplierBreakdown,
      excludedWeeklyOffDates: Array.from(weekExclusions),
      sandwichExclusions: {
        woSandwichExclusions: Array.from(woSandwichExclusions),
        holidaySandwichExclusions: Array.from(holidaySandwichExclusions),
        sandwichAbsents: Array.from(sandwichAbsents),
        sandwichUnpaidOffs: Array.from(sandwichUnpaidOffs),
      },
      payableDays: computedPayableUnits, // Base payable days (extra WO/Holiday days paid separately in OT_PAYABLE_DAYS)
      isRmo,
      rmoTargetHours,
      rmoTotalWorkedHours: Number(rmoTotalWorkedHours.toFixed(2)),
      rmoAssignedHours,
      lateCount: lp.lateCount,
      latePenalty: lp.latePunchInPenalty,
      latePunchInPenalty: lp.latePunchInPenalty,
      latePenaltyDays: 0, // Set to 0 so UI doesn't subtract it from Payable Days
      latePunchInMinutes: lp.latePunchInMinutes,
      overtimeMinutes: overtime.overtimePay > 0 ? overtime.overtimeMinutes : 0,
      overtimeHours: overtime.overtimePay > 0 ? overtime.overtimeHours : 0,
      overtimeHourlyRate: overtime.overtimePay > 0 ? overtime.overtimeHourlyRate : 0,
      overtimePay: overtime.overtimePay > 0 ? overtime.overtimePay : 0,
      earlyExitMinutes: earlyExit.earlyExitMinutes,
      earlyExitPenalty: earlyExit.earlyExitPenalty,
      breakPenalty: breakMeta.breakPenalty,
      excessBreakMinutes: breakMeta.excessBreakMinutes,
      earlyOvertimeMinutes: earlyOvertime.earlyOvertimePay > 0 ? earlyOvertime.earlyOvertimeMinutes : 0,
      earlyOvertimePay: earlyOvertime.earlyOvertimePay > 0 ? earlyOvertime.earlyOvertimePay : 0,
      tenureBonus: tenureBonusMeta,
    },
    earnings: cleanedEarnings,
    incentives: finalIncentives,
    deductions: cleanedDeductions,
    isProjected: !line,
    isGenerated: !!line,
    payslipPath: line ? line.payslipPath : null,
    user: u,
    paymentStatus: line && line.paidAt ? 'PAID' : ((Number(yy) < now.getFullYear() || (Number(yy) === now.getFullYear() && Number(mm) < (now.getMonth() + 1))) ? 'DUE' : 'ESTIMATED'),
    generatedAt: line ? line.createdAt : new Date()
  };

  if (line && cycle && cycle.status === 'DRAFT') {
    try {
      console.log(`[PayrollService] Updating draft line ${line.id} for user ${u.id} month ${monthKey}...`);
      line.set('attendanceSummary', resultData.attendanceSummary);
      line.changed('attendanceSummary', true);
      line.set('totals', resultData.totals);
      line.changed('totals', true);
      line.set('earnings', resultData.earnings);
      line.changed('earnings', true);
      line.set('incentives', resultData.incentives);
      line.changed('incentives', true);
      line.set('deductions', resultData.deductions);
      line.changed('deductions', true);
      await line.save();
      console.log(`[PayrollService] Successfully saved draft line ${line.id}!`);
    } catch (e) {
      console.error(`[PayrollService] Failed to update draft line ${line.id}:`, e);
    }
  }

  return resultData;
}

async function generatePayslipPDF(data, savePath = null) {
  const browser = await puppeteer.launch({
    headless: 'new',
    args: ['--no-sandbox', '--disable-setuid-sandbox']
  });
  const page = await browser.newPage();

  const { user, monthKey, earnings, incentives, deductions, totals, attendanceSummary, generatedAt } = data;

  const { OrgBusinessInfo, StaffAdvance, Attendance, HolidayDate, HolidayTemplate, StaffHolidayAssignment, StaffWeeklyOffAssignment, WeeklyOffTemplate, LeaveRequest, StaffRoster, LeaveBalance, StaffLeaveAssignment, LeaveTemplate, LeaveTemplateCategory } = require('../models');
  const { computeStaffAdvancePayroll, loadGeneratedPayrollMonths, parseDeductionsList } = require('./staffAdvancePayroll');
  const { Op } = require('sequelize');

  // Get Details
  const employeeName = (user.profile && user.profile.name) || user.name || user.fullName || 'Unknown';
  const employeeId = (user.profile && user.profile.staffId) || user.id;
  const department = (user.profile && user.profile.department) || user.department || '-';
  const designation = (user.profile && user.profile.designation) || user.designation || '-';

  let businessName = 'Thinktech Software';
  let logoHtml = '';
  let employerSignatureHtml = '';

  if (user.orgAccount) {
    businessName = user.orgAccount.name;
    // Fetch Business Info for Logo and Signature
    try {
      const bizInfo = await OrgBusinessInfo.findOne({ where: { orgAccountId: user.orgAccount.id } });
      if (bizInfo) {
        if (bizInfo.logoUrl) {
          const cleanPath = bizInfo.logoUrl.startsWith('/') ? bizInfo.logoUrl.slice(1) : bizInfo.logoUrl;
          const logoPath = path.join(process.cwd(), cleanPath);

          if (fs.existsSync(logoPath)) {
            const bitmap = fs.readFileSync(logoPath);
            const base64 = Buffer.from(bitmap).toString('base64');
            const ext = path.extname(logoPath).toLowerCase();
            const mime = ext === '.png' ? 'image/png' : (ext === '.jpg' || ext === '.jpeg' ? 'image/jpeg' : 'image/png');
            logoHtml = `<img src="data:${mime};base64,${base64}" alt="Logo" style="max-height: 50px; margin-bottom: 6px;" />`;
          }
        }
        if (bizInfo.signatureUrl) {
          const cleanSigPath = bizInfo.signatureUrl.startsWith('/') ? bizInfo.signatureUrl.slice(1) : bizInfo.signatureUrl;
          const sigPath = path.join(process.cwd(), cleanSigPath);

          if (fs.existsSync(sigPath)) {
            const bitmap = fs.readFileSync(sigPath);
            const base64 = Buffer.from(bitmap).toString('base64');
            const ext = path.extname(sigPath).toLowerCase();
            const mime = ext === '.png' ? 'image/png' : (ext === '.jpg' || ext === '.jpeg' ? 'image/jpeg' : 'image/png');
            employerSignatureHtml = `<img src="data:${mime};base64,${base64}" alt="Employer Signature" style="max-height: 40px; max-width: 130px; margin-bottom: 2px;" />`;
          }
        }
      }
    } catch (e) {
      console.error('Error fetching logo/signature:', e);
    }
  }

  // Format amounts & dates
  const fmt = (n) => Number(n || 0).toLocaleString('en-IN', { minimumFractionDigits: 0, maximumFractionDigits: 0 });
  const dateFmt = (d) => d ? new Date(d).toLocaleDateString('en-IN', { day: '2-digit', month: 'short', year: 'numeric' }) : '-';

  // Resolve employee SalaryTemplate so only configured components (or non-zero dynamic items) render
  let tplObj = user.salaryTemplate || null;
  if (!tplObj && user.salaryTemplateId) {
    try { tplObj = await SalaryTemplate.findByPk(user.salaryTemplateId); } catch (_) {}
  }
  const { earningKeys: pdfEarnKeys, deductionKeys: pdfDedKeys, hasTemplate: pdfHasTpl } = getTemplateComponentSets(tplObj);
  const cleanPdfEarnings = sanitizeComponentsByTemplate(earnings, pdfEarnKeys, pdfHasTpl, true);
  const cleanPdfDeductions = sanitizeComponentsByTemplate(deductions, pdfDedKeys, pdfHasTpl, false);

  // Prepare earnings & deductions rows
  const earningRows = Object.entries(cleanPdfEarnings).map(([k, v]) =>
    `<tr><td>${k.replace(/_/g, ' ').toUpperCase()}</td><td class="text-right">${fmt(v)}</td></tr>`
  ).join('');

  const incentiveRows = Object.entries(incentives || {}).map(([k, v]) =>
    `<tr><td>${k.replace(/_/g, ' ').toUpperCase()} (Inc.)</td><td class="text-right">${fmt(v)}</td></tr>`
  ).join('');

  const deductionEntries = Object.entries(cleanPdfDeductions);
  const deductionRows = deductionEntries.length > 0
    ? deductionEntries.map(([k, v]) =>
        `<tr><td>${k.replace(/_/g, ' ').toUpperCase()}</td><td class="text-right">${fmt(v)}</td></tr>`
      ).join('')
    : `<tr><td colspan="2" style="text-align: center; color: #9ca3af; font-style: italic;">No deductions</td></tr>`;

  // Attendance details
  const att = attendanceSummary || {};
  const workDays = att.present !== undefined ?
    (Number(att.present || 0) + Number(att.absent || 0) + Number(att.paidLeave || 0) + Number(att.weeklyOff || 0) + Number(att.holidays || 0))
    : new Date(new Date(monthKey + '-01').getFullYear(), new Date(monthKey + '-01').getMonth() + 1, 0).getDate();
  const overtimeHours = Number(att.overtimeHours || 0);
  const overtimeMinutes = Number(att.overtimeMinutes || 0);
  const overtimeRate = Number(att.overtimeHourlyRate || 0);
  const overtimePay = Number(att.overtimePay || (earnings && earnings.overtime_pay) || 0);
  const showOvertime = overtimeMinutes > 0 || overtimePay > 0;

  // Advance & Payments Details
  let advanceRowsHtml = '';
  try {
    const orgId = user.orgAccountId || (user.orgAccount ? user.orgAccount.id : null);
    const staffAdvances = await StaffAdvance.findAll({
      where: {
        staffId: user.id,
        ...(orgId ? { orgAccountId: orgId } : {})
      },
      order: [['advanceDate', 'ASC'], ['id', 'ASC']]
    });

    const generatedMonths = orgId ? await loadGeneratedPayrollMonths(orgId) : new Set();
    const { perAdvance } = computeStaffAdvancePayroll(staffAdvances, monthKey, generatedMonths);

    if (perAdvance && perAdvance.length > 0) {
      advanceRowsHtml = perAdvance.map((adv) => {
        const rawAdv = staffAdvances.find(a => a.id === adv.id);
        const deductionsList = parseDeductionsList(rawAdv);

        let clearanceMonthText = adv.deductionMonth || '-';
        if (deductionsList && deductionsList.length > 0) {
          const sortedMonths = [...deductionsList].sort((a, b) => (a.month || '').localeCompare(b.month || ''));
          const lastInstallment = sortedMonths[sortedMonths.length - 1];
          clearanceMonthText = lastInstallment?.month || adv.deductionMonth;
        }

        const remainingBalance = Math.max(0, (adv.outstandingBeforeMonth || adv.amount) - (adv.deductionThisMonth || 0));

        let statusBadge = '';
        if (remainingBalance <= 0 || adv.status === 'deducted') {
          statusBadge = '<span class="status-badge badge-cleared">CLEARED</span>';
        } else if (adv.deductionThisMonth > 0) {
          statusBadge = '<span class="status-badge badge-partial">PARTIAL</span>';
        } else {
          statusBadge = '<span class="status-badge badge-active">ACTIVE</span>';
        }

        let clearanceFormatted = clearanceMonthText;
        try {
          if (clearanceMonthText && clearanceMonthText.includes('-')) {
            const [cYear, cMonth] = clearanceMonthText.split('-');
            clearanceFormatted = new Date(cYear, cMonth - 1, 1).toLocaleString('default', { month: 'short', year: 'numeric' });
          }
        } catch (_) {}

        return `
          <tr>
            <td>${dateFmt(adv.advanceDate)}</td>
            <td>${clearanceFormatted}</td>
            <td class="text-right">₹${fmt(adv.amount)}</td>
            <td class="text-right">₹${fmt(adv.deductionThisMonth)}</td>
            <td class="text-right">₹${fmt(remainingBalance)}</td>
            <td style="text-align: center;">${statusBadge}</td>
          </tr>
        `;
      }).join('');
    }
  } catch (err) {
    console.error('Error fetching advance details for payslip:', err);
  }

  if (!advanceRowsHtml) {
    advanceRowsHtml = `
      <tr>
        <td colspan="6" style="text-align: center; color: #777; font-style: italic; padding: 6px;">No advance taken or pending for this period</td>
      </tr>
    `;
  }

  // Parse Month and dates for Calendar (Page 2)
  const [yearStr, monthStr] = monthKey.split('-');
  const year = parseInt(yearStr, 10);
  const month = parseInt(monthStr, 10);
  const daysInMonth = new Date(year, month, 0).getDate();
  const startDateStr = `${year}-${String(month).padStart(2, '0')}-01`;
  const endDateStr = `${year}-${String(month).padStart(2, '0')}-${String(daysInMonth).padStart(2, '0')}`;
  const monthName = new Date(year, month - 1, 1).toLocaleString('default', { month: 'long' });

  let calendarRowsHtml = '';
  try {
    const attendances = await Attendance.findAll({
      where: {
        userId: user.id,
        date: { [Op.gte]: startDateStr, [Op.lte]: endDateStr }
      },
      attributes: ['date', 'status', 'punchedInAt', 'punchedOutAt', 'totalWorkHours', 'overtimeMinutes']
    });

    const attByDate = {};
    for (const a of attendances) {
      const k = String(a.date).slice(0, 10);
      attByDate[k] = a;
    }

    // Roster
    const rosterWOSet = new Set();
    const rosterHSet = new Set();
    try {
      const rosters = await StaffRoster.findAll({
        where: { userId: user.id, date: { [Op.gte]: startDateStr, [Op.lte]: endDateStr } }
      });
      for (const r of rosters) {
        const k = String(r.date).slice(0, 10);
        if (r.status === 'WEEKLY_OFF') rosterWOSet.add(k);
        else if (r.status === 'HOLIDAY') rosterHSet.add(k);
      }
    } catch (_) {}

    // Holidays
    const holidayMap = {};
    try {
      let hasg = await StaffHolidayAssignment.findOne({
        where: {
          userId: user.id,
          effectiveFrom: { [Op.lte]: endDateStr },
          [Op.or]: [{ effectiveTo: null }, { effectiveTo: { [Op.gte]: startDateStr } }],
        },
        order: [['effectiveFrom', 'DESC'], ['id', 'DESC']],
        include: [{
          model: HolidayTemplate,
          as: 'template',
          include: [{
            model: HolidayDate,
            as: 'holidays',
            where: {
              active: { [Op.ne]: false },
              date: { [Op.gte]: startDateStr, [Op.lte]: endDateStr }
            },
            required: false
          }]
        }]
      });

      let hList = [];
      if (hasg?.template?.holidays?.length) {
        hList = hasg.template.holidays;
      } else if (hasg?.holidayTemplateId) {
        hList = await HolidayDate.findAll({
          where: {
            holidayTemplateId: hasg.holidayTemplateId,
            active: { [Op.ne]: false },
            date: { [Op.gte]: startDateStr, [Op.lte]: endDateStr }
          }
        });
      }

      if (!hList || hList.length === 0) {
        const orgId = user.orgAccountId || (user.orgAccount ? user.orgAccount.id : null);
        if (orgId) {
          const orgTpls = await HolidayTemplate.findAll({
            where: { orgAccountId: orgId, active: true },
            attributes: ['id']
          });
          const orgTplIds = orgTpls.map(t => t.id);
          if (orgTplIds.length > 0) {
            hList = await HolidayDate.findAll({
              where: {
                holidayTemplateId: { [Op.in]: orgTplIds },
                active: { [Op.ne]: false },
                date: { [Op.gte]: startDateStr, [Op.lte]: endDateStr }
              }
            });
          }
        }
      }

      for (const h of (hList || [])) {
        const k = String(h.date).slice(0, 10);
        holidayMap[k] = h.name || 'Holiday';
      }
    } catch (err) {
      console.error('Error fetching holidays for payslip calendar:', err);
    }

    // Approved Leaves
    const leaveDateSet = new Set();
    try {
      const leaves = await LeaveRequest.findAll({
        where: {
          userId: user.id,
          status: { [Op.in]: ['APPROVED', 'approved'] },
          startDate: { [Op.lte]: endDateStr },
          endDate: { [Op.gte]: startDateStr }
        }
      });
      for (const l of leaves) {
        const sDate = new Date(l.startDate);
        const eDate = new Date(l.endDate);
        for (let d = new Date(sDate); d <= eDate; d.setDate(d.getDate() + 1)) {
          const k = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
          if (k >= startDateStr && k <= endDateStr) {
            leaveDateSet.add(k);
          }
        }
      }
    } catch (err) {
      console.error('Error fetching leaves for payslip calendar:', err);
    }

    // Weekly Off
    let woConfig = null;
    let hasWoAssignment = false;
    try {
      const woAsg = await StaffWeeklyOffAssignment.findOne({
        where: {
          userId: user.id,
          effectiveFrom: { [Op.lte]: endDateStr },
          [Op.or]: [{ effectiveTo: null }, { effectiveTo: { [Op.gte]: startDateStr } }]
        },
        order: [['effectiveFrom', 'DESC'], ['id', 'DESC']],
        include: [{ model: WeeklyOffTemplate, as: 'template' }]
      });
      if (woAsg?.template) {
        hasWoAssignment = true;
        let rawCfg = woAsg.template.config;
        while (typeof rawCfg === 'string' && rawCfg.trim().startsWith('[')) {
          try {
            const p = JSON.parse(rawCfg);
            if (p === rawCfg) break;
            rawCfg = p;
          } catch (e) { break; }
        }
        woConfig = Array.isArray(rawCfg) ? rawCfg : [];
      } else if (woAsg?.weeklyOffTemplateId) {
        const tpl = await WeeklyOffTemplate.findByPk(woAsg.weeklyOffTemplateId);
        if (tpl) {
          hasWoAssignment = true;
          let rawCfg = tpl.config;
          while (typeof rawCfg === 'string' && rawCfg.trim().startsWith('[')) {
            try {
              const p = JSON.parse(rawCfg);
              if (p === rawCfg) break;
              rawCfg = p;
            } catch (e) { break; }
          }
          woConfig = Array.isArray(rawCfg) ? rawCfg : [];
        }
      }

      if (!hasWoAssignment) {
        const orgId = user.orgAccountId || (user.orgAccount ? user.orgAccount.id : null);
        if (orgId) {
          const orgWoTpl = await WeeklyOffTemplate.findOne({
            where: { orgAccountId: orgId, active: true },
            order: [['id', 'DESC']]
          });
          if (orgWoTpl) {
            hasWoAssignment = true;
            let rawCfg = orgWoTpl.config;
            while (typeof rawCfg === 'string' && rawCfg.trim().startsWith('[')) {
              try {
                const p = JSON.parse(rawCfg);
                if (p === rawCfg) break;
                rawCfg = p;
              } catch (e) { break; }
            }
            woConfig = Array.isArray(rawCfg) ? rawCfg : [];
          }
        }
      }
    } catch (_) {}

    const isWeeklyOff = (d, dateKey) => {
      if (rosterWOSet.has(dateKey)) return true;
      if (hasWoAssignment && woConfig && Array.isArray(woConfig)) {
        return isWeeklyOffForDate(woConfig, d);
      }
      return d.getDay() === 0; // Default Sunday
    };

    // Calendar HTML
    const firstDay = new Date(year, month - 1, 1);
    let startCol = firstDay.getDay() - 1;
    if (startCol === -1) startCol = 6; // Sunday

    calendarRowsHtml = '<tr>';
    for (let i = 0; i < startCol; i++) {
      calendarRowsHtml += '<td class="cal-cell empty"></td>';
    }

    let currentCol = startCol;
    for (let day = 1; day <= daysInMonth; day++) {
      const dObj = new Date(year, month - 1, day);
      const dateKey = `${year}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
      const attRec = attByDate[dateKey];
      const rawStatus = attRec ? String(attRec.status).toLowerCase() : null;

      let badgeClass = 'badge-a';
      let badgeText = 'A';
      let timingText = '';

      const hasPunches = attRec && (attRec.punchedInAt || (attRec.totalWorkHours && Number(attRec.totalWorkHours) > 0));
      const isPresentStatus = rawStatus === 'present' || rawStatus === 'overtime' || rawStatus === 'work_from_home';
      const isHalfDayStatus = rawStatus === 'half_day' || rawStatus === 'half';
      const isLeaveStatus = rawStatus === 'leave' || rawStatus === 'paid_leave' || rawStatus === 'unpaid_leave' || leaveDateSet.has(dateKey);
      const isHolidayDate = holidayMap[dateKey] !== undefined || rosterHSet.has(dateKey) || rawStatus === 'holiday';
      const isWeeklyOffDate = isWeeklyOff(dObj, dateKey) || rawStatus === 'weekly_off';

      const isSandwichExcluded = att?.sandwichExclusions?.sandwichAbsents?.includes(dateKey) || att?.sandwichExclusions?.sandwichUnpaidOffs?.includes(dateKey);

      if (isPresentStatus || (hasPunches && !isHalfDayStatus)) {
        badgeClass = 'badge-p';
        badgeText = 'P';
      } else if (isHalfDayStatus) {
        badgeClass = 'badge-hd';
        badgeText = 'HD';
      } else if (isLeaveStatus) {
        badgeClass = 'badge-l';
        badgeText = 'L';
      } else if (isSandwichExcluded) {
        badgeClass = 'badge-a';
        badgeText = 'A';
      } else if (isHolidayDate) {
        badgeClass = 'badge-h';
        badgeText = 'H';
      } else if (isWeeklyOffDate) {
        badgeClass = 'badge-wo';
        badgeText = 'WO';
      } else {
        badgeClass = 'badge-a';
        badgeText = 'A';
      }

      if (attRec && attRec.punchedInAt) {
        const inTime = new Date(attRec.punchedInAt).toLocaleTimeString('en-IN', { hour: '2-digit', minute: '2-digit', hour12: false, timeZone: 'Asia/Kolkata' });
        if (attRec.punchedOutAt) {
          const outTime = new Date(attRec.punchedOutAt).toLocaleTimeString('en-IN', { hour: '2-digit', minute: '2-digit', hour12: false, timeZone: 'Asia/Kolkata' });
          timingText = `${inTime}-${outTime}`;
        } else {
          timingText = inTime;
        }
      }

      calendarRowsHtml += `
        <td class="cal-cell">
          <div class="cal-day-num">${day}</div>
          <div class="cal-badge ${badgeClass}">${badgeText}</div>
          ${timingText ? `<div class="cal-timing">${timingText}</div>` : ''}
        </td>
      `;

      currentCol++;
      if (currentCol === 7 && day < daysInMonth) {
        calendarRowsHtml += '</tr><tr>';
        currentCol = 0;
      }
    }

    if (currentCol > 0 && currentCol < 7) {
      for (let i = currentCol; i < 7; i++) {
        calendarRowsHtml += '<td class="cal-cell empty"></td>';
      }
    }
    calendarRowsHtml += '</tr>';
  } catch (err) {
    console.error('Error generating calendar grid for payslip:', err);
  }

  // Leave Summary for Page 2
  let leaveRowsHtml = '';
  try {
    const leaveCategoryNames = {
      'cl': 'Casual Leave',
      'sl': 'Sick Leave',
      'el': 'Earned Leave',
      'pl': 'Privilege Leave',
      'ml': 'Maternity Leave',
      'pt': 'Paternity Leave',
      'co': 'Compensatory Off'
    };

    const { start: mStartStr, endKey: mEndStr } = getMonthRange(monthKey);

    const assignment = await StaffLeaveAssignment.findOne({
      where: {
        userId: user.id,
        effectiveFrom: { [Op.lte]: mEndStr },
        [Op.or]: [
          { effectiveTo: null },
          { effectiveTo: { [Op.gte]: mStartStr } }
        ]
      },
      order: [['effectiveFrom', 'DESC'], ['id', 'DESC']],
      include: [{
        model: LeaveTemplate,
        as: 'template',
        include: [{ model: LeaveTemplateCategory, as: 'categories' }]
      }]
    }) || await StaffLeaveAssignment.findOne({
      where: { userId: user.id },
      order: [['effectiveFrom', 'DESC'], ['id', 'DESC']],
      include: [{
        model: LeaveTemplate,
        as: 'template',
        include: [{ model: LeaveTemplateCategory, as: 'categories' }]
      }]
    });

    const template = assignment?.template || null;
    const formatYmd = (d) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;

    let cycleStart = null;
    let cycleEnd = null;
    let elapsedMonths = 1;

    if (template) {
      const cyc = String(template.cycle || 'yearly').toLowerCase();
      const targetD = new Date(`${mStartStr}T00:00:00`);
      const y = targetD.getFullYear();
      const m = targetD.getMonth();
      const dt = targetD.getDate();

      let sObj, eObj;
      if (cyc === 'yearly') {
        let sM = 0;
        let sD = 1;
        if (template.cycleStartDate) {
          const csd = new Date(template.cycleStartDate);
          if (!isNaN(csd.getTime())) {
            sM = csd.getMonth();
            sD = csd.getDate();
          }
        }
        sObj = new Date(y, sM, sD);
        if (targetD < sObj) sObj = new Date(y - 1, sM, sD);
        eObj = new Date(sObj.getFullYear() + 1, sM, sD - 1);
      } else if (cyc === 'quarterly') {
        let sM = 0;
        let sD = 1;
        if (template.cycleStartDate) {
          const csd = new Date(template.cycleStartDate);
          if (!isNaN(csd.getTime())) {
            sM = csd.getMonth();
            sD = csd.getDate();
          }
        }
        const mDiff = (m - sM + 12) % 12;
        const qIdx = Math.floor(mDiff / 3);
        const cStartM = (sM + qIdx * 3) % 12;
        let cStartY = y;
        if (m < sM && cStartM >= sM) cStartY--;
        sObj = new Date(cStartY, cStartM, sD);
        eObj = new Date(sObj.getFullYear(), sObj.getMonth() + 3, sD - 1);
      } else {
        const sDay = Number(template.cycleStartDay || 1);
        sObj = new Date(y, m, sDay);
        if (dt < sDay) sObj = new Date(y, m - 1, sDay);
        eObj = new Date(sObj.getFullYear(), sObj.getMonth() + 1, sDay - 1);
      }

      cycleStart = formatYmd(sObj);
      cycleEnd = formatYmd(eObj);
      const totalMonthsInCycle = Math.max(1, (eObj.getFullYear() - sObj.getFullYear()) * 12 + (eObj.getMonth() - sObj.getMonth()) + 1);
      elapsedMonths = Math.min(
        totalMonthsInCycle,
        Math.max(1, (targetD.getFullYear() - sObj.getFullYear()) * 12 + (targetD.getMonth() - sObj.getMonth()) + 1)
      );
    }

    const balWhere = { userId: user.id };
    if (cycleStart && cycleEnd) {
      balWhere.cycleStart = cycleStart;
      balWhere.cycleEnd = cycleEnd;
    }
    const balances = await LeaveBalance.findAll({ where: balWhere });
    const balanceMap = new Map();
    balances.forEach(b => {
      balanceMap.set(String(b.categoryKey || '').trim().toLowerCase(), b);
    });

    const leaveReqWhere = {
      userId: user.id,
      status: 'APPROVED',
    };
    if (cycleStart && cycleEnd) {
      leaveReqWhere.startDate = { [Op.gte]: cycleStart };
      leaveReqWhere.endDate = { [Op.lte]: cycleEnd };
    }
    const approvedLeaves = await LeaveRequest.findAll({ where: leaveReqWhere }).catch(() => []);

    const leaveItems = [];
    const handledKeys = new Set();

    const categories = template?.categories || [];
    for (const cat of categories) {
      const rawKey = String(cat.key || '').trim().toLowerCase();
      handledKeys.add(rawKey);
      const b = balanceMap.get(rawKey);
      let displayName = (cat.name || leaveCategoryNames[rawKey] || rawKey.toUpperCase()).trim();
      displayName = displayName.replace(/\b\w/g, c => c.toUpperCase());
      if (cat.key && !displayName.toLowerCase().includes('(' + String(cat.key).toLowerCase() + ')')) {
        displayName += ` (${String(cat.key).toUpperCase()})`;
      }

      const carriedForward = Number(b?.carriedForward || 0);
      const allocated = Number(cat.leaveCount || 0) + carriedForward;
      const openingUsed = Number(b?.openingUsed ?? b?.opening_used ?? 0);
      const encashed = Number(b?.encashed || 0);

      const reqsForCat = approvedLeaves.filter(r => String(r.categoryKey || '').trim().toLowerCase() === rawKey);
      let systemUsedFullCycle = 0;
      let systemUsedToDate = 0;
      let systemTakenInMonth = 0;

      for (const r of reqsForCat) {
        const dVal = Number(r.paidDays ?? r.days ?? 0);
        systemUsedFullCycle += dVal;
        if (String(r.startDate) <= mEndStr) {
          systemUsedToDate += dVal;
        }
        if (String(r.endDate) >= mStartStr && String(r.startDate) <= mEndStr) {
          systemTakenInMonth += dVal;
        }
      }

      const totalUsedFull = Math.round((openingUsed + systemUsedFullCycle) * 10) / 10;
      const usedToDate = Math.round((openingUsed + systemUsedToDate) * 10) / 10;
      const annualBalance = Math.max(0, Math.round((allocated - totalUsedFull - encashed) * 10) / 10);

      const maxLimit = cat.maxLeavePerMonth != null ? Number(cat.maxLeavePerMonth) : null;
      const isAcc = !!(cat.accumulation === true || cat.accumulation === 1);
      let availableThisMonth = annualBalance;
      if (maxLimit != null) {
        if (isAcc) {
          const cumAllowed = Math.min(allocated, elapsedMonths * maxLimit);
          availableThisMonth = Math.min(annualBalance, Math.max(0, cumAllowed - usedToDate));
        } else {
          availableThisMonth = Math.min(annualBalance, Math.max(0, maxLimit - systemTakenInMonth));
        }
        availableThisMonth = Math.round(availableThisMonth * 10) / 10;
      }

      leaveItems.push({
        name: displayName,
        allocated,
        used: usedToDate,
        availableThisMonth,
        annualBalance
      });
    }

    // Also include any balances not defined in assigned template for this cycle
    for (const [rawKey, b] of balanceMap.entries()) {
      if (!handledKeys.has(rawKey)) {
        handledKeys.add(rawKey);
        let displayName = (leaveCategoryNames[rawKey] || rawKey.toUpperCase()).trim();
        displayName = displayName.replace(/\b\w/g, c => c.toUpperCase());
        if (b.categoryKey && !displayName.toLowerCase().includes('(' + String(b.categoryKey).toLowerCase() + ')')) {
          displayName += ` (${String(b.categoryKey).toUpperCase()})`;
        }
        const allocated = Number(b.allocated || 0);
        const used = Number(b.used || 0);
        const remaining = Number(b.remaining || 0);
        leaveItems.push({
          name: displayName,
          allocated,
          used,
          availableThisMonth: remaining,
          annualBalance: remaining
        });
      }
    }

    if (leaveItems.length > 0) {
      leaveRowsHtml = leaveItems.map(item => `
        <tr>
          <td style="font-weight: 600; color: #1f2937;">${item.name}</td>
          <td style="text-align: center; color: #4b5563;">${item.allocated} days</td>
          <td style="text-align: center; color: ${item.used > 0 ? '#d97706' : '#6b7280'}; font-weight: ${item.used > 0 ? '700' : 'normal'};">${item.used} days</td>
          <td style="text-align: center;">
            <span class="status-badge" style="background: #ecfdf5; color: #047857; font-size: 10px; padding: 2px 8px;">
              ${item.availableThisMonth} days
            </span>
          </td>
          <td style="text-align: center; font-weight: 700; color: ${item.annualBalance > 0 ? '#15803d' : '#dc2626'};">
            ${item.annualBalance} days
          </td>
        </tr>
      `).join('');
    } else {
      leaveRowsHtml = `
        <tr>
          <td colspan="5" style="text-align: center; color: #9ca3af; font-style: italic; padding: 8px;">
            No leave policy assigned for this employee.
          </td>
        </tr>
      `;
    }
  } catch (err) {
    console.error('Error fetching leave summary for payslip:', err);
    leaveRowsHtml = `
      <tr>
        <td colspan="4" style="text-align: center; color: #9ca3af; font-style: italic; padding: 8px;">
          Leave details not available
        </td>
      </tr>
    `;
  }

  const html = `
    <!DOCTYPE html>
    <html>
    <head>
      <title>Payslip ${monthKey}</title>
      <style>
        @page { size: A4; margin: 12mm 15mm; }
        body { font-family: 'Helvetica Neue', Helvetica, Arial, sans-serif; color: #1f2937; margin: 0; padding: 0; font-size: 11px; line-height: 1.4; }
        
        .header { text-align: center; margin-bottom: 12px; }
        .company-name { font-size: 18px; font-weight: 700; color: #111827; margin-bottom: 2px; }
        .doc-title { font-size: 13px; font-weight: 600; color: #4b5563; }
        
        .grid-header { display: flex; justify-content: space-between; margin-bottom: 14px; background: #f9fafb; border: 1px solid #e5e7eb; border-radius: 6px; padding: 10px 14px; }
        .info-col { font-size: 11px; }
        .info-row { margin-bottom: 3px; }
        
        .tables-container { display: flex; gap: 14px; margin-bottom: 12px; }
        .table-box { flex: 1; border: 1px solid #e5e7eb; border-radius: 6px; overflow: hidden; }
        
        table { width: 100%; border-collapse: collapse; font-size: 11px; }
        th { text-align: left; font-weight: 600; background: #f3f4f6; color: #374151; padding: 6px 8px; border-bottom: 1px solid #e5e7eb; }
        td { padding: 5px 8px; border-bottom: 1px solid #f3f4f6; }
        .text-right { text-align: right; }
        .amount-col { width: 85px; }
        
        .total-row td { font-weight: 700; background: #f9fafb; border-top: 1px solid #d1d5db; border-bottom: none; }
        
        .net-pay-box { display: flex; justify-content: space-between; align-items: center; background: #eff6ff; border: 1px solid #bfdbfe; border-radius: 6px; padding: 8px 14px; margin-bottom: 12px; }
        .net-pay-title { font-size: 13px; font-weight: 700; color: #1e40af; }
        .net-pay-amount { font-size: 16px; font-weight: 800; color: #1d4ed8; }
        
        .section-box { border: 1px solid #e5e7eb; border-radius: 6px; overflow: hidden; margin-bottom: 12px; }
        .section-header { font-size: 11px; font-weight: 700; background: #f3f4f6; color: #374151; padding: 6px 8px; border-bottom: 1px solid #e5e7eb; letter-spacing: 0.5px; }
        
        .att-summary-grid { width: 100%; border-collapse: collapse; }
        .att-summary-grid td { width: 25%; padding: 6px 10px; border: 1px solid #f3f4f6; }
        .att-label { display: block; font-size: 9.5px; color: #6b7280; text-transform: uppercase; font-weight: 600; margin-bottom: 2px; }
        .att-value { font-size: 13px; font-weight: 700; color: #111827; }
        .att-highlight { background: #ecfdf5 !important; }
        .att-highlight .att-value { color: #047857; font-size: 14px; }
        
        .status-badge { display: inline-block; padding: 2px 6px; border-radius: 4px; font-weight: 700; font-size: 9px; letter-spacing: 0.5px; }
        .badge-cleared { background: #d1fae5; color: #065f46; }
        .badge-partial { background: #fef3c7; color: #92400e; }
        .badge-active { background: #dbeafe; color: #1e40af; }
        
        .signatures { display: flex; justify-content: space-between; margin-top: 25px; margin-bottom: 15px; font-size: 11px; }
        .sig-box { width: 180px; text-align: center; }
        .sig-line { border-top: 1px solid #9ca3af; margin-top: 35px; padding-top: 4px; font-weight: 600; color: #4b5563; }
        
        .footer { text-align: center; font-size: 9.5px; color: #9ca3af; border-top: 1px solid #f3f4f6; padding-top: 8px; }

        /* Page 2 Calendar */
        .page-2 { page-break-before: always; padding-top: 10px; }
        .calendar-table { width: 100%; border-collapse: collapse; margin-top: 12px; table-layout: fixed; }
        .calendar-table th { background: #1f2937; color: #ffffff; text-align: center; font-weight: 600; font-size: 11px; padding: 6px 2px; border: 1px solid #374151; }
        .cal-cell { height: 58px; vertical-align: top; border: 1px solid #e5e7eb; padding: 4px; text-align: center; background: #ffffff; }
        .cal-cell.empty { background: #f9fafb; }
        .cal-day-num { font-size: 10px; font-weight: 700; color: #6b7280; text-align: left; }
        .cal-badge { display: inline-block; width: 24px; height: 24px; line-height: 24px; border-radius: 50%; font-size: 11px; font-weight: 700; margin-top: 2px; }
        .badge-p { background: #d1fae5; color: #065f46; }
        .badge-a { background: #fee2e2; color: #991b1b; }
        .badge-hd { background: #fef3c7; color: #92400e; }
        .badge-wo { background: #e0e7ff; color: #3730a3; }
        .badge-h { background: #f3e8ff; color: #6b21a8; }
        .badge-l { background: #ffedd5; color: #9a3412; }
        .cal-timing { font-size: 8.5px; color: #4b5563; margin-top: 3px; font-family: monospace; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
        
        .legend-container { display: flex; justify-content: center; gap: 16px; margin-top: 14px; background: #f9fafb; border: 1px solid #e5e7eb; border-radius: 6px; padding: 7px 12px; }
        .legend-item { display: flex; align-items: center; gap: 6px; font-size: 10px; font-weight: 600; color: #374151; }
        .legend-badge { display: inline-block; width: 18px; height: 18px; line-height: 18px; text-align: center; border-radius: 50%; font-size: 9px; font-weight: 700; }

        .leave-summary-table { width: 100%; border-collapse: collapse; }
        .leave-summary-table th { background: #f9fafb; font-size: 10px; font-weight: 700; color: #4b5563; padding: 6px 10px; border-bottom: 1px solid #e5e7eb; }
        .leave-summary-table td { padding: 6px 10px; border-bottom: 1px solid #f3f4f6; font-size: 10.5px; }
        .leave-summary-table tr:last-child td { border-bottom: none; }
      </style>
    </head>
    <body>
      <!-- PAGE 1 -->
      <div class="header">
        ${logoHtml ? `<div>${logoHtml}</div>` : ''}
        <div class="company-name">${businessName}</div>
        <div class="doc-title">Payslip for the month of ${monthName} ${year}</div>
      </div>

      <div class="grid-header">
        <div class="info-col">
          <div class="info-row"><strong>Employee Name:</strong> ${employeeName}</div>
          <div class="info-row"><strong>Employee ID:</strong> ${employeeId}</div>
          <div class="info-row"><strong>Department:</strong> ${department}</div>
          <div class="info-row"><strong>Designation:</strong> ${designation}</div>
        </div>
        <div class="info-col" style="text-align: right;">
          <div class="info-row"><strong>Pay Period:</strong> ${monthKey}</div>
          <div class="info-row"><strong>Status:</strong> ${data.isPaid || data.paidAt || data.paymentStatus === 'PAID' ? 'PAID' : 'DUE'}</div>
          <div class="info-row"><strong>Generated:</strong> ${dateFmt(generatedAt || new Date())}</div>
          <div class="info-row"><strong>Working Days:</strong> ${workDays}</div>
          ${showOvertime ? `<div class="info-row"><strong>Overtime:</strong> ${overtimeHours.toFixed(2)}h (${overtimeMinutes}m)</div>` : ''}
          ${showOvertime ? `<div class="info-row"><strong>OT Rate:</strong> ₹${fmt(overtimeRate)}/hr</div>` : ''}
          ${showOvertime ? `<div class="info-row"><strong>OT Pay:</strong> ₹${fmt(overtimePay)}</div>` : ''}
          ${(att.earlyExitMinutes > 0 || att.earlyExitPenalty > 0) ? `<div class="info-row"><strong>Early Exit:</strong> ${att.earlyExitMinutes}m</div>` : ''}
          ${(att.earlyExitPenalty > 0) ? `<div class="info-row"><strong>Early Exit Fine:</strong> ₹${fmt(att.earlyExitPenalty)}</div>` : ''}
        </div>
      </div>

      <div class="tables-container">
        <div class="table-box">
          <table>
            <thead>
              <tr>
                <th>EARNINGS</th>
                <th class="text-right amount-col">AMOUNT</th>
              </tr>
            </thead>
            <tbody>
              ${earningRows}
              ${incentiveRows}
            </tbody>
            <tfoot>
              <tr class="total-row">
                <td>Total Earnings</td>
                <td class="text-right">₹${fmt((totals.totalEarnings || 0) + (totals.totalIncentives || 0))}</td>
              </tr>
            </tfoot>
          </table>
        </div>
        
        <div class="table-box">
          <table>
            <thead>
              <tr>
                <th>DEDUCTIONS</th>
                <th class="text-right amount-col">AMOUNT</th>
              </tr>
            </thead>
            <tbody>
              ${deductionRows}
            </tbody>
            <tfoot>
              <tr class="total-row">
                <td>Total Deductions</td>
                <td class="text-right">₹${fmt(totals.totalDeductions)}</td>
              </tr>
            </tfoot>
          </table>
        </div>
      </div>

      <div class="net-pay-box">
        <div class="net-pay-title">NET SALARY PAYABLE</div>
        <div class="net-pay-amount">₹${fmt(totals.netSalary)}</div>
      </div>

      <!-- ADVANCE & PAYMENTS DETAILS -->
      <div class="section-box">
        <div class="section-header">ADVANCE & PAYMENTS DETAILS</div>
        <table>
          <thead>
            <tr>
              <th>ADVANCE DATE</th>
              <th>CLEARANCE / DEDUCTION MONTH</th>
              <th class="text-right">TOTAL ADVANCE</th>
              <th class="text-right">DEDUCTED THIS MONTH</th>
              <th class="text-right">REMAINING BALANCE</th>
              <th style="text-align: center;">STATUS</th>
            </tr>
          </thead>
          <tbody>
            ${advanceRowsHtml}
          </tbody>
        </table>
      </div>

      <!-- ATTENDANCE SUMMARY -->
      <div class="section-box">
        <div class="section-header">ATTENDANCE SUMMARY</div>
        <table class="att-summary-grid">
          <tr>
            <td><span class="att-label">Present</span><span class="att-value">${att.present || 0}</span></td>
            <td><span class="att-label">Absent</span><span class="att-value">${att.absent || 0}</span></td>
            <td><span class="att-label">Half Day</span><span class="att-value">${att.half || 0}</span></td>
            <td><span class="att-label">Weekly Off</span><span class="att-value">${att.weeklyOff || 0}</span></td>
          </tr>
          <tr>
            <td><span class="att-label">Paid Leaves</span><span class="att-value">${att.paidLeave || 0}</span></td>
            <td><span class="att-label">Holidays</span><span class="att-value">${att.holidays || 0}</span></td>
            <td><span class="att-label">Overtime</span><span class="att-value">${overtimeHours > 0 || overtimeMinutes > 0 ? `${overtimeHours.toFixed(1)}h (${overtimeMinutes}m)` : '-'}</span></td>
            <td class="att-highlight"><span class="att-label">Payable Days</span><span class="att-value">${att.payableDays !== undefined ? att.payableDays : workDays}</span></td>
          </tr>
          ${(att.lateMinutes > 0 || att.latePenalty > 0 || att.earlyExitMinutes > 0 || att.earlyExitPenalty > 0) ? `
          <tr>
            <td colspan="2"><span class="att-label">Late Arrival</span><span class="att-value">${att.lateMinutes || 0} mins ${att.latePenalty > 0 ? `(Fine: ₹${fmt(att.latePenalty)})` : ''}</span></td>
            <td colspan="2"><span class="att-label">Early Exit</span><span class="att-value">${att.earlyExitMinutes || 0} mins ${att.earlyExitPenalty > 0 ? `(Fine: ₹${fmt(att.earlyExitPenalty)})` : ''}</span></td>
          </tr>` : ''}
        </table>
      </div>

      <div class="signatures">
        <div class="sig-box">
          <div class="sig-line">Employee Signature</div>
        </div>
        <div class="sig-box">
          <div style="min-height: 40px; display: flex; align-items: flex-end; justify-content: center;">
            ${employerSignatureHtml}
          </div>
          <div class="sig-line" style="margin-top: 5px;">Employer Signature</div>
        </div>
      </div>

      <div class="footer">
        Page 1 of 2 | Generated on ${new Date().toLocaleString('en-IN')} | This is a computer generated document.
      </div>

      <!-- PAGE 2: MONTHLY ATTENDANCE CALENDAR -->
      <div class="page-2">
        <div class="header">
          ${logoHtml ? `<div>${logoHtml}</div>` : ''}
          <div class="company-name">${businessName}</div>
          <div class="doc-title">Monthly Attendance Calendar - ${monthName} ${year}</div>
          <div style="font-size: 11px; color: #4b5563; margin-top: 4px;">
            Employee: <strong>${employeeName}</strong> (ID: ${employeeId}) &nbsp;|&nbsp; Department: ${department}
          </div>
        </div>

        <table class="calendar-table">
          <thead>
            <tr>
              <th>Mon</th>
              <th>Tue</th>
              <th>Wed</th>
              <th>Thu</th>
              <th>Fri</th>
              <th>Sat</th>
              <th>Sun</th>
            </tr>
          </thead>
          <tbody>
            ${calendarRowsHtml}
          </tbody>
        </table>

        <div class="legend-container">
          <div class="legend-item"><span class="legend-badge badge-p">P</span> Present</div>
          <div class="legend-item"><span class="legend-badge badge-a">A</span> Absent</div>
          <div class="legend-item"><span class="legend-badge badge-hd">HD</span> Half Day</div>
          <div class="legend-item"><span class="legend-badge badge-wo">WO</span> Weekly Off</div>
          <div class="legend-item"><span class="legend-badge badge-h">H</span> Holiday</div>
          <div class="legend-item"><span class="legend-badge badge-l">L</span> Leave</div>
        </div>

        <!-- LEAVE SUMMARY TABLE -->
        <div class="section-box" style="margin-top: 14px; margin-bottom: 0;">
          <div class="section-header" style="display: flex; justify-content: space-between; align-items: center;">
            <span>LEAVE BALANCE & USAGE SUMMARY</span>
            <span style="font-weight: 500; font-size: 9.5px; color: #6b7280; text-transform: none;">Period: ${monthName} ${year}</span>
          </div>
          <table class="leave-summary-table">
            <thead>
              <tr>
                <th style="width: 32%;">Leave Type</th>
                <th style="width: 17%; text-align: center;">Total Assigned</th>
                <th style="width: 15%; text-align: center;">Used</th>
                <th style="width: 18%; text-align: center;">Avail. This Month</th>
                <th style="width: 18%; text-align: center;">Annual Balance</th>
              </tr>
            </thead>
            <tbody>
              ${leaveRowsHtml}
            </tbody>
          </table>
        </div>

        <div class="signatures" style="margin-top: 22px;">
          <div class="sig-box">
            <div class="sig-line">Employee Signature</div>
          </div>
          <div class="sig-box">
            <div style="min-height: 40px; display: flex; align-items: flex-end; justify-content: center;">
              ${employerSignatureHtml}
            </div>
            <div class="sig-line" style="margin-top: 5px;">Employer Signature</div>
          </div>
        </div>

        <div class="footer">
          Page 2 of 2 | Generated on ${new Date().toLocaleString('en-IN')} | This is a computer generated document.
        </div>
      </div>
    </body>
    </html>
    `;

  await page.setContent(html, { waitUntil: 'networkidle0' });
  const pdfBuffer = await page.pdf({ format: 'A4', printBackground: true });
  await browser.close();

  if (savePath) {
    const dir = path.dirname(savePath);
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(savePath, pdfBuffer);
  }

  return pdfBuffer;
}

async function generateFnFStatementPDF(data, savePath = null) {
  const browser = await puppeteer.launch({
    headless: 'new',
    args: ['--no-sandbox', '--disable-setuid-sandbox']
  });
  const page = await browser.newPage();

  const {
    settlementId,
    employeeName,
    employeeId,
    designation,
    department,
    dateOfJoining,
    finalWorkingDate,
    resignationDate,
    settlementDate,
    noticeDaysRequired,
    noticeDaysServed,
    noticeRecoveryAmount,
    leaveEncashmentDays,
    leaveEncashmentAmount,
    gratuityAmount,
    pendingSalaryAmount,
    loansDeductionAmount,
    advancesDeductionAmount,
    expenseReimbursementAmount,
    otherEarnings,
    otherDeductions,
    totalEarnings,
    totalDeductions,
    netAmount,
    remarks,
    orgName
  } = data;

  const fmt = (n) => Number(n || 0).toLocaleString('en-IN', { minimumFractionDigits: 0, maximumFractionDigits: 0 });
  const dateFmt = (d) => d && d !== '—' ? new Date(d).toLocaleDateString('en-IN') : '—';

  // Safely parse otherEarnings and otherDeductions which might be JSON strings or arrays
  let parsedEarnings = [];
  try {
    parsedEarnings = otherEarnings
      ? (typeof otherEarnings === 'string' ? JSON.parse(otherEarnings) : otherEarnings)
      : [];
  } catch (_) {
    parsedEarnings = [];
  }
  if (!Array.isArray(parsedEarnings)) parsedEarnings = [];

  let parsedDeductions = [];
  try {
    parsedDeductions = otherDeductions
      ? (typeof otherDeductions === 'string' ? JSON.parse(otherDeductions) : otherDeductions)
      : [];
  } catch (_) {
    parsedDeductions = [];
  }
  if (!Array.isArray(parsedDeductions)) parsedDeductions = [];

  // Earnings Rows
  const earningItems = [];
  if (pendingSalaryAmount > 0) earningItems.push(`<tr><td>FINAL MONTH PRORATED SALARY</td><td class="text-right">${fmt(pendingSalaryAmount)}</td></tr>`);
  if (leaveEncashmentAmount > 0) earningItems.push(`<tr><td>LEAVE ENCASHMENT (${leaveEncashmentDays} days)</td><td class="text-right">${fmt(leaveEncashmentAmount)}</td></tr>`);
  if (gratuityAmount > 0) earningItems.push(`<tr><td>GRATUITY PAYOUT</td><td class="text-right">${fmt(gratuityAmount)}</td></tr>`);
  if (expenseReimbursementAmount > 0) earningItems.push(`<tr><td>EXPENSE REIMBURSEMENT</td><td class="text-right">${fmt(expenseReimbursementAmount)}</td></tr>`);
  
  parsedEarnings.forEach(e => {
    earningItems.push(`<tr><td>${String(e.label || '').toUpperCase()}</td><td class="text-right">${fmt(e.amount)}</td></tr>`);
  });

  // Deductions Rows
  const deductionItems = [];
  if (noticeRecoveryAmount > 0) deductionItems.push(`<tr><td>NOTICE PERIOD RECOVERY</td><td class="text-right">${fmt(noticeRecoveryAmount)}</td></tr>`);
  if (loansDeductionAmount > 0) deductionItems.push(`<tr><td>LOAN RECOVERY</td><td class="text-right">${fmt(loansDeductionAmount)}</td></tr>`);
  if (advancesDeductionAmount > 0) deductionItems.push(`<tr><td>ADVANCE DEDUCTION</td><td class="text-right">${fmt(advancesDeductionAmount)}</td></tr>`);

  parsedDeductions.forEach(d => {
    deductionItems.push(`<tr><td>${String(d.label || '').toUpperCase()}</td><td class="text-right">${fmt(d.amount)}</td></tr>`);
  });

  const earningRows = earningItems.join('') || '<tr><td>No Earnings</td><td class="text-right">0</td></tr>';
  const deductionRows = deductionItems.join('') || '<tr><td>No Deductions</td><td class="text-right">0</td></tr>';

  const html = `
    <!DOCTYPE html>
    <html>
    <head>
      <title>Full & Final Settlement Statement</title>
      <style>
        body { font-family: Helvetica, Arial, sans-serif; padding: 40px; color: #1e293b; max-width: 800px; margin: 0 auto; line-height: 1.5; }
        .header { text-align: center; margin-bottom: 30px; border-bottom: 2px solid #3b82f6; padding-bottom: 15px; }
        .company-name { font-size: 20px; font-weight: bold; color: #1e3a8a; margin-bottom: 5px; text-transform: uppercase; }
        .doc-title { font-size: 14px; color: #64748b; font-weight: 600; letter-spacing: 0.5px; }
        
        .grid-header { display: flex; justify-content: space-between; margin-bottom: 25px; border-bottom: 1px solid #e2e8f0; padding-bottom: 15px; font-size: 11px; }
        .info-col { width: 48%; }
        .info-row { margin-bottom: 6px; display: flex; }
        .info-label { width: 150px; font-weight: bold; color: #475569; }
        .info-val { flex: 1; color: #0f172a; }
        
        .tables-container { display: flex; gap: 20px; margin-bottom: 25px; }
        .table-box { flex: 1; }
        
        table { width: 100%; border-collapse: collapse; font-size: 11px; }
        th { text-align: left; font-weight: bold; background-color: #f8fafc; border-bottom: 2px solid #cbd5e1; padding: 8px; color: #334155; }
        td { padding: 8px; border-bottom: 1px solid #f1f5f9; color: #334155; }
        .text-right { text-align: right; }
        .amount-col { width: 80px; }
        
        .total-row td { font-weight: bold; border-top: 2px solid #cbd5e1; padding-top: 8px; color: #0f172a; }
        
        .net-pay-container { text-align: center; margin-top: 25px; margin-bottom: 35px; border: 1px solid #93c5fd; background-color: #eff6ff; border-radius: 8px; padding: 15px; }
        .net-pay-label { font-size: 12px; color: #1e40af; font-weight: bold; margin-bottom: 4px; }
        .net-pay { font-size: 18px; font-weight: 900; color: #1d4ed8; }
        
        .remarks-container { font-size: 11px; background-color: #f8fafc; border: 1px solid #e2e8f0; border-radius: 8px; padding: 12px; margin-bottom: 35px; }
        .remarks-title { font-weight: bold; color: #475569; margin-bottom: 4px; }
        
        .signatures { display: flex; justify-content: space-between; margin-top: 60px; font-size: 11px; }
        .sig-box { width: 220px; text-align: center; }
        .sig-line { border-top: 1px solid #94a3b8; margin-top: 45px; padding-top: 6px; color: #475569; }
        
        .footer { margin-top: 40px; text-align: center; font-size: 9px; color: #94a3b8; border-top: 1px solid #f1f5f9; padding-top: 15px; }
      </style>
    </head>
    <body>
      <div class="header">
        <div class="company-name">${orgName}</div>
        <div class="doc-title">FULL & FINAL SETTLEMENT STATEMENT</div>
      </div>

      <div class="grid-header">
        <div class="info-col">
          <div class="info-row"><span class="info-label">Employee Name:</span> <span class="info-val">${employeeName}</span></div>
          <div class="info-row"><span class="info-label">Employee ID:</span> <span class="info-val">${employeeId}</span></div>
          <div class="info-row"><span class="info-label">Designation:</span> <span class="info-val">${designation}</span></div>
          <div class="info-row"><span class="info-label">Department:</span> <span class="info-val">${department}</span></div>
        </div>
        <div class="info-col">
          <div class="info-row"><span class="info-label">Date of Joining:</span> <span class="info-val">${dateFmt(dateOfJoining)}</span></div>
          <div class="info-row"><span class="info-label">Resignation Date:</span> <span class="info-val">${dateFmt(resignationDate)}</span></div>
          <div class="info-row"><span class="info-label">Last Working Day:</span> <span class="info-val">${dateFmt(finalWorkingDate)}</span></div>
          <div class="info-row"><span class="info-label">Settlement Date:</span> <span class="info-val">${dateFmt(settlementDate)}</span></div>
        </div>
      </div>

      <div class="tables-container">
        <div class="table-box">
          <table>
            <thead>
              <tr>
                <th>EARNINGS & PAYOUTS</th>
                <th class="text-right amount-col">AMOUNT (₹)</th>
              </tr>
            </thead>
            <tbody>
              ${earningRows}
            </tbody>
            <tfoot>
              <tr class="total-row">
                <td>Total Earnings (A)</td>
                <td class="text-right">${fmt(totalEarnings)}</td>
              </tr>
            </tfoot>
          </table>
        </div>
        
        <div class="table-box">
          <table>
            <thead>
              <tr>
                <th>DEDUCTIONS & RECOVERIES</th>
                <th class="text-right amount-col">AMOUNT (₹)</th>
              </tr>
            </thead>
            <tbody>
              ${deductionRows}
            </tbody>
             <tfoot>
              <tr class="total-row">
                <td>Total Deductions (B)</td>
                <td class="text-right">${fmt(totalDeductions)}</td>
              </tr>
            </tfoot>
          </table>
        </div>
      </div>

      <div class="net-pay-container">
        <div class="net-pay-label">NET SETTLEMENT PAYABLE (A - B)</div>
        <div class="net-pay">INR ${fmt(netAmount)}</div>
      </div>

      ${remarks && remarks !== '—' ? `
      <div class="remarks-container">
        <div class="remarks-title">Remarks:</div>
        <div>${remarks}</div>
      </div>
      ` : ''}

      <div class="signatures">
        <div class="sig-box">
          <div class="sig-line">Employee Signature</div>
        </div>
        <div class="sig-box">
          <div class="sig-line">Authorized Signatory</div>
        </div>
      </div>

      <div class="footer">
        Settlement Statement ID: FNF-${settlementId} | Generated on ${new Date().toLocaleString('en-IN')} <br>
        This is a computer generated document and does not require physical signature.
      </div>
    </body>
    </html>
  `;

  await page.setContent(html, { waitUntil: 'networkidle0' });
  const pdfBuffer = await page.pdf({ format: 'A4', printBackground: true });
  await browser.close();

  if (savePath) {
    const dir = path.dirname(savePath);
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(savePath, pdfBuffer);
  }

  return pdfBuffer;
}

module.exports = {
  calculateSalary,
  computeOvertimeMeta,
  computeEarlyOvertimeMeta,
  computeEarlyExitMeta,
  computeBreakMeta,
  computeLatePenaltyMeta,
  evaluateSandwichExclusions,
  generatePayslipPDF,
  generateFnFStatementPDF
};
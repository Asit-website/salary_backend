const { sequelize, OvertimeRule, ShiftTemplate, StaffShiftAssignment, User, StaffProfile, StaffRoster, OrgAccount, StaffOvertimeAssignment } = require('../models');
const dayjs = require('dayjs');
const shiftService = require('./shiftService');
const { getSettingsPayableDays } = require('../utils/salarySettingsHelper');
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

    const dow = jsDate.getDay(); // 0=Sun
    const wk = Math.floor((jsDate.getDate() - 1) / 7) + 1; // 1..5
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

async function checkIfDateIsWoOrHoliday(userId, orgAccountId, dateKey) {
  const { StaffRoster, StaffWeeklyOffAssignment, WeeklyOffTemplate, StaffHolidayAssignment, HolidayDate } = require('../models');
  const { Op } = require('sequelize');

  const roster = await StaffRoster.findOne({ where: { userId, date: dateKey } });
  if (roster) {
    if (roster.status === 'WEEKLY_OFF') return { isWO: true, isH: false };
    if (roster.status === 'HOLIDAY') return { isWO: false, isH: true };
  }

  let isWO = false;
  const asg = await StaffWeeklyOffAssignment.findOne({
    where: {
      userId,
      effectiveFrom: { [Op.lte]: dateKey },
      [Op.or]: [{ effectiveTo: null }, { effectiveTo: { [Op.gte]: dateKey } }],
    },
    order: [['effectiveFrom', 'DESC'], ['id', 'DESC']]
  });
  if (asg) {
    const tpl = await WeeklyOffTemplate.findByPk(asg.weeklyOffTemplateId || asg.weekly_off_template_id);
    const jsDate = new Date(dateKey);
    isWO = isWeeklyOffForDate(tpl?.config, jsDate);
  }

  let isH = false;
  const hasg = await StaffHolidayAssignment.findOne({
    where: {
      userId,
      effectiveFrom: { [Op.lte]: dateKey },
      [Op.or]: [{ effectiveTo: null }, { effectiveTo: { [Op.gte]: dateKey } }],
    },
    order: [['effectiveFrom', 'DESC'], ['id', 'DESC']],
  });
  if (hasg) {
    const tplId = Number(hasg.holidayTemplateId || hasg.holiday_template_id);
    if (Number.isFinite(tplId)) {
      const hDate = await HolidayDate.findOne({
        where: {
          holidayTemplateId: tplId,
          active: { [Op.not]: false },
          date: dateKey
        }
      });
      if (hDate) isH = true;
    }
  }

  return { isWO, isH };
}


/**
 * Calculates overtime based on a specific Rule or fallback ShiftTemplate.
 * 
 * @param {Object} attendance - The attendance record (must have userId, totalWorkHours, etc.)
 * @param {Object} orgAccount - The organization account object (to find activeOvertimeRule)

/**
 * Calculates overtime based on a specific Rule or fallback ShiftTemplate.
 * 
 * @param {Object} attendance - The attendance record (must have userId, totalWorkHours, etc.)
 * @param {Object} orgAccount - The organization account object (to find activeOvertimeRule)
 * @param {Date} now - Current time for Shift End calculations
 */

/**
 * Helper to find minutes exceeding the threshold based on Calculation Type
 */
async function getOvertimeMinutes(attendance, rule, shiftTemplate) {
  let totalWorkMinutes = Math.round((attendance.totalWorkHours || 0) * 60);

  // Check if shift is an Open Shift (no fixed start/end time, or shiftType === 'open')
  const isOpenShift = shiftTemplate && (shiftTemplate.shiftType === 'open' || (!shiftTemplate.startTime && !shiftTemplate.endTime && shiftTemplate.workMinutes > 0));

  if (isOpenShift) {
    const unpaidBreak = Number(shiftTemplate?.unpaidBreakMinutes || 0);
    const grossShiftWorkMins = Number(shiftTemplate.workMinutes) || 510;
    let netShiftWorkMins = grossShiftWorkMins;
    if (unpaidBreak > 0 && netShiftWorkMins > unpaidBreak) {
      netShiftWorkMins = netShiftWorkMins - unpaidBreak;
    }
    const ruleMinMins = (rule.thresholds && rule.thresholds.length > 0) ? Number(rule.thresholds[0].minMinutes) || 0 : 0;

    const netWorkedMinutes = (unpaidBreak > 0 && totalWorkMinutes > unpaidBreak)
      ? (totalWorkMinutes - unpaidBreak)
      : totalWorkMinutes;

    let overtimeByPeriod = 0;
    if (ruleMinMins >= netShiftWorkMins) {
      overtimeByPeriod = Math.max(0, netWorkedMinutes - ruleMinMins);
    } else {
      const extraMins = Math.max(0, netWorkedMinutes - netShiftWorkMins);
      if (extraMins >= ruleMinMins) {
        overtimeByPeriod = extraMins;
      }
    }

    let overtimeByShift = 0;
    if (attendance.punchedInAt && attendance.punchedOutAt) {
      const punchInLocal = dayjs(attendance.punchedInAt).second(0).millisecond(0);
      const punchOutLocal = dayjs(attendance.punchedOutAt).second(0).millisecond(0);

      const dynamicShiftEnd = punchInLocal.add(grossShiftWorkMins, 'minute');
      if (punchOutLocal.isAfter(dynamicShiftEnd)) {
        const diffMins = punchOutLocal.diff(dynamicShiftEnd, 'minute');
        if (ruleMinMins >= netShiftWorkMins) {
          overtimeByShift = Math.max(0, netWorkedMinutes - ruleMinMins);
        } else if (diffMins >= ruleMinMins) {
          overtimeByShift = diffMins;
        }
      }
    }

    console.log(`[OvertimeService] Open Shift OT Calculation - totalWorkMinutes: ${totalWorkMinutes}, shiftWorkMins: ${netShiftWorkMins}, ruleMinMins: ${ruleMinMins}, OTPeriod: ${overtimeByPeriod}, OTShift: ${overtimeByShift}, calcType: ${rule.calculationType}`);

    switch (rule.calculationType) {
      case 'SHIFT_END':
        return overtimeByShift;
      case 'POST_PAYABLE_HOURS_AND_SHIFT_END':
        return Math.min(overtimeByPeriod, overtimeByShift);
      case 'POST_PAYABLE_HOURS_OR_SHIFT_END':
        return Math.max(overtimeByPeriod, overtimeByShift);
      case 'POST_PAYABLE_HOURS':
      default:
        return overtimeByPeriod;
    }
  }

  // If ignoreLateInOT is enabled and staff punched in LATE,
  // add the late minutes back to totalWorkMinutes so they don't reduce OT.
  // e.g. Shift 11:00, punch-in 11:05 (5 min late), total work = 9h (540 min)
  //      Without fix: overtimeByPeriod = 540 - 480 = 60, min(60,65) = 60
  //      With fix:    totalWorkMinutes = 545, OT period = 65, min(65,65) = 65 ✓
  if (rule.ignoreLateInOT && attendance.punchedInAt && shiftTemplate && shiftTemplate.startTime) {
    const punchInLocal = dayjs(attendance.punchedInAt).second(0).millisecond(0);
    const shiftDate = dayjs(attendance.date || attendance.punchedInAt);
    const [sh, sm] = shiftTemplate.startTime.split(':').map(Number);
    const shiftStartLocal = shiftDate.hour(sh).minute(sm).second(0).millisecond(0);

    if (punchInLocal.isAfter(shiftStartLocal)) {
      // Staff was LATE — compensate by adding lost minutes back
      const lateMinutes = punchInLocal.diff(shiftStartLocal, 'minute');
      if (lateMinutes > 0) {
        totalWorkMinutes += lateMinutes;
        console.log(`[OvertimeService] ignoreLateInOT: Adding back ${lateMinutes} late min(s) -> totalWorkMinutes now ${totalWorkMinutes}`);
      }
    }
  }

  // If includeEarlyArrival is false, exclude minutes worked before shift start from total work minutes
  // to ensure they don't contribute to reaching thresholds.
  if (!rule.includeEarlyArrival && attendance.punchedInAt && shiftTemplate && shiftTemplate.startTime) {
    const punchInLocal = dayjs(attendance.punchedInAt).second(0).millisecond(0);
    const shiftDate = dayjs(attendance.date || attendance.punchedInAt);
    const [sh, sm] = shiftTemplate.startTime.split(':').map(Number);
    const shiftStartLocal = shiftDate.hour(sh).minute(sm).second(0).millisecond(0);

    if (punchInLocal.isBefore(shiftStartLocal)) {
      const earlyMins = shiftStartLocal.diff(punchInLocal, 'minute');
      if (earlyMins > 0) {
        totalWorkMinutes = Math.max(0, totalWorkMinutes - earlyMins);
      }
    }
  }

  // 1. Resolve Threshold (Rule > ShiftTemplate > Calculated Shift Time)
  let baseThreshold = (rule.thresholds && rule.thresholds.length > 0) ? rule.thresholds[0].minMinutes : 0;

  // FALLBACK: If rule threshold is 0/missing, use Shift Template's required work minutes
  // REINFORCEMENT: For calculation types that depend on shift boundaries,
  // ensure the threshold is at least the shift duration to avoid "ghost" overtime.
  let rawSlots = [];
  if (shiftTemplate?.timeSlots) {
    try { rawSlots = Array.isArray(shiftTemplate.timeSlots) ? shiftTemplate.timeSlots : JSON.parse(shiftTemplate.timeSlots); } catch (_) { rawSlots = []; }
  } else if (shiftTemplate?.time_slots) {
    try { rawSlots = Array.isArray(shiftTemplate.time_slots) ? shiftTemplate.time_slots : JSON.parse(shiftTemplate.time_slots); } catch (_) { rawSlots = []; }
  }

  if (shiftTemplate) {
    let shiftWorkMins = 0;
    if (rawSlots.length > 1) {
      for (const s of rawSlots) {
        if (s.startTime && s.endTime) {
          const [sh, sm] = s.startTime.split(':').map(Number);
          const [eh, em] = s.endTime.split(':').map(Number);
          let sMin = sh * 60 + sm;
          let eMin = eh * 60 + em;
          if (eMin <= sMin) eMin += 1440;
          shiftWorkMins += (eMin - sMin);
        }
      }
    } else if (shiftTemplate.workMinutes) {
      shiftWorkMins = shiftTemplate.workMinutes;
    } else if (shiftTemplate.startTime && shiftTemplate.endTime) {
      const [sh, sm] = shiftTemplate.startTime.split(':').map(Number);
      const [eh, em] = shiftTemplate.endTime.split(':').map(Number);
      let startMin = sh * 60 + sm;
      let endMin = eh * 60 + em;
      if (endMin <= startMin) endMin += 1440; // overnight shift
      shiftWorkMins = endMin - startMin;
    }

    const unpaidBreak = Number(shiftTemplate?.unpaidBreakMinutes || 0);
    if (unpaidBreak > 0 && shiftWorkMins > unpaidBreak) {
      shiftWorkMins = shiftWorkMins - unpaidBreak;
    }

    // If the rule threshold is missing OR smaller than the shift duration,
    // we use the shift duration as the baseline payability threshold.
    if (!baseThreshold || (shiftWorkMins > 0 && baseThreshold < shiftWorkMins)) {
      baseThreshold = shiftWorkMins;
    }
  }

  const unpaidBreakFixed = Number(shiftTemplate?.unpaidBreakMinutes || 0);
  const netWorkedMinutesFixed = (unpaidBreakFixed > 0 && totalWorkMinutes > unpaidBreakFixed)
    ? (totalWorkMinutes - unpaidBreakFixed)
    : totalWorkMinutes;

  let overtimeByPeriod = 0;
  let overtimeByShift = 0;

  overtimeByPeriod = Math.max(0, netWorkedMinutesFixed - baseThreshold);

  if (attendance.punchedOutAt && shiftTemplate && (shiftTemplate.endTime || rawSlots.length > 1)) {
    const firstSlotStart = (rawSlots.length > 0 && rawSlots[0].startTime) ? rawSlots[0].startTime : (shiftTemplate.startTime || '00:00');
    const lastSlotEnd = (rawSlots.length > 0 && rawSlots[rawSlots.length - 1].endTime) ? rawSlots[rawSlots.length - 1].endTime : (shiftTemplate.endTime || '00:00');

    const [sh, sm] = firstSlotStart.split(':').map(Number);
    const [eh, em, es] = lastSlotEnd.split(':').map(Number);

    const punchInLocal = dayjs(attendance.punchedInAt).second(0).millisecond(0);
    const punchOutLocal = dayjs(attendance.punchedOutAt).second(0).millisecond(0);
    const shiftDate = dayjs(attendance.date || attendance.punchedInAt || attendance.punchedOutAt);

    let shiftStartLocal = shiftDate.hour(sh).minute(sm).second(0).millisecond(0);
    let shiftEndLocal = shiftDate.hour(eh).minute(em).second(es || 0).millisecond(0);

    // Overnight logic
    if (shiftEndLocal.isBefore(shiftStartLocal)) {
      shiftEndLocal = shiftEndLocal.add(1, 'day');
    }

    // Late Stay Overtime
    if (punchOutLocal.isAfter(shiftEndLocal)) {
      overtimeByShift += punchOutLocal.diff(shiftEndLocal, 'minute');
    }

    // Early Arrival Overtime (if enabled)
    if (rule.includeEarlyArrival && punchInLocal.isBefore(shiftStartLocal)) {
      const earlyMins = shiftStartLocal.diff(punchInLocal, 'minute');
      if (earlyMins > 0) {
        overtimeByShift += earlyMins;
      }
    }
  }

  // Return based on calculation type
  switch (rule.calculationType) {
    case 'SHIFT_END':
      return overtimeByShift;
    case 'POST_PAYABLE_HOURS_AND_SHIFT_END':
      return Math.min(overtimeByPeriod, overtimeByShift);
    case 'POST_PAYABLE_HOURS_OR_SHIFT_END':
      return Math.max(overtimeByPeriod, overtimeByShift);
    case 'POST_PAYABLE_HOURS':
    default:
      return overtimeByPeriod;
  }
}

function isHalfDayThresholdTriggered(attendance, shiftTemplate, totalWorkMinutes) {
  if (!attendance || !attendance.punchedOutAt) return false;
  if (!shiftTemplate || !shiftTemplate.halfDayThresholdMinutes) return false;

  let effectiveMins = totalWorkMinutes;

  if (
    shiftTemplate.calculateHalfDayFromShiftStart &&
    shiftTemplate.startTime &&
    attendance.punchedInAt &&
    attendance.punchedOutAt
  ) {
    try {
      const [sh, sm] = shiftTemplate.startTime.split(':').map(Number);
      const inDate = attendance.date ? dayjs(attendance.date) : dayjs(attendance.punchedInAt);
      const shiftStartTs = inDate.hour(sh).minute(sm).second(0).millisecond(0).valueOf();
      const inTs = new Date(attendance.punchedInAt).getTime();
      const outTs = new Date(attendance.punchedOutAt).getTime();

      // If punched in after official shift start time (late punch-in)
      if (inTs > shiftStartTs) {
        const rawSpanMinutes = Math.max(0, Math.floor((outTs - shiftStartTs) / 60000));
        const breakMins = Math.floor((attendance.breakTotalSeconds || 0) / 60);
        effectiveMins = Math.max(0, rawSpanMinutes - breakMins);
      }
    } catch (e) {
      console.error('[OvertimeService] Error calculating half-day from shift start:', e.message);
    }
  }

  return effectiveMins < shiftTemplate.halfDayThresholdMinutes;
}

async function calculateOvertime(params, orgAccountArg, daysInMonthArg = 30, nowArg = null) {
  const attendance = (params.toJSON ? params.toJSON() : params);

  // Robust derivation of totalWorkHours if missing or 0
  let totalWorkHours = Number(attendance.totalWorkHours || 0);
  if (totalWorkHours <= 0 && attendance.punchedInAt && attendance.punchedOutAt) {
    const durMs = new Date(attendance.punchedOutAt) - new Date(attendance.punchedInAt);
    totalWorkHours = Math.max(0, durMs / 3600000);
  }
  attendance.totalWorkHours = totalWorkHours;

  const totalWorkMinutes = Math.round(totalWorkHours * 60);
  const now = nowArg || new Date();

  // Ensure we have numbers for IDs
  const userId = attendance.userId ? Number(attendance.userId) : null;
  const orgAccountId = attendance.orgAccountId ? Number(attendance.orgAccountId) : (params.orgId ? Number(params.orgId) : null);
  const dateKey = attendance.date || (new Date(now).toISOString().split('T')[0]);
  if (!userId || !orgAccountId) {
    console.log(`[OvertimeService] Missing userId (${userId}) or orgAccountId (${orgAccountId})`);
    return { overtimeMinutes: 0, overtimeAmount: 0, overtimeRuleId: null, status: 'present' };
  }

  // Resolve OrgAccount if missing
  let orgAccount = orgAccountArg;
  if (!orgAccount && orgAccountId) {
    orgAccount = await OrgAccount.findByPk(orgAccountId);
  }

  // 1. Resolve effective Shift Template
  const shiftTemplate = await shiftService.getEffectiveShiftTemplate(userId, dateKey, { forDuty: true });

  // 2. Resolve Automation Rule (Assignment > Org Default)
  const { Op } = require('sequelize');
  const assignment = await StaffOvertimeAssignment.findOne({
    where: {
      userId,
      orgAccountId,
      effectiveFrom: { [Op.lte]: dateKey }
    },
    order: [['effectiveFrom', 'DESC'], ['id', 'DESC']]
  });

  const ruleId = assignment ? assignment.overtimeRuleId : null;
  console.log(`[OvertimeService] User: ${userId}, Date: ${dateKey}. Assignment Found: ${!!assignment}, RuleID: ${ruleId}`);

  let finalRule = ruleId ? await OvertimeRule.findByPk(ruleId) : null;

  let thresholds = [];

  if (!finalRule) {
    return {
      overtimeMinutes: 0,
      overtimeAmount: 0,
      overtimeRuleId: null,
      status: (!attendance.punchedOutAt) ? 'present' : (isHalfDayThresholdTriggered(attendance, shiftTemplate, totalWorkMinutes) ? 'half_day' : 'present')
    };
  } else {
    // Parse thresholds from the actual rule
    thresholds = finalRule.thresholds || [];
    if (typeof thresholds === 'string') {
      try { thresholds = JSON.parse(thresholds); } catch (e) { thresholds = []; }
    }
  }

  // Check if woHolidayAsOt is enabled for this employee
  let woHolidayAsOtEnabled = false;
  let isWoOrHoliday = false;
  try {
    const profile = await StaffProfile.findOne({ where: { userId } });
    let extraObj = {};
    if (profile && profile.extra) {
      extraObj = profile.extra;
      while (typeof extraObj === 'string') {
        try {
          const next = JSON.parse(extraObj);
          if (next === extraObj) break;
          extraObj = next;
        } catch (e) { break; }
      }
    }
    woHolidayAsOtEnabled = !!extraObj?.woHolidayAsOt;
    if (woHolidayAsOtEnabled) {
      const { isWO, isH } = await checkIfDateIsWoOrHoliday(userId, orgAccountId, dateKey);
      isWoOrHoliday = isWO || isH;
    }
  } catch (e) {
    console.error('[OvertimeService] Error loading profile extra:', e);
  }

  let overtimeMinutes = 0;
  if (woHolidayAsOtEnabled && isWoOrHoliday) {
    let rawOtMins = totalWorkMinutes;
    
    // Always fresh-load org config to get latest grace setting
    let extraConfig = {};
    try {
      const freshOrg = await OrgAccount.findByPk(orgAccountId);
      if (freshOrg && freshOrg.extra) {
        extraConfig = freshOrg.extra;
        while (typeof extraConfig === 'string') {
          try {
            const next = JSON.parse(extraConfig);
            if (next === extraConfig) break;
            extraConfig = next;
          } catch (e) { break; }
        }
      }
    } catch (e) {
      console.error('[OvertimeService] Error reading org grace config:', e.message);
    }

    const graceMins = Number(extraConfig?.woHolidayAsOtGrace || 0);

    if (graceMins > 0 && shiftTemplate) {
      let shiftWorkMins = 0;
      if (shiftTemplate.workMinutes) {
        shiftWorkMins = shiftTemplate.workMinutes;
      } else if (shiftTemplate.startTime && shiftTemplate.endTime) {
        const [sh, sm] = shiftTemplate.startTime.split(':').map(Number);
        const [eh, em] = shiftTemplate.endTime.split(':').map(Number);
        let startMin = sh * 60 + sm;
        let endMin = eh * 60 + em;
        if (endMin <= startMin) endMin += 1440; // overnight shift
        shiftWorkMins = endMin - startMin;
      }

      if (shiftWorkMins > 0 && rawOtMins < shiftWorkMins && (shiftWorkMins - rawOtMins) <= graceMins) {
        rawOtMins = shiftWorkMins;
        console.log(`[OvertimeService] woHolidayAsOtGrace: Adjusted OT from ${totalWorkMinutes} to ${shiftWorkMins} min (grace ${graceMins} min)`);
      }
    }
    overtimeMinutes = rawOtMins;
  } else {
    overtimeMinutes = await getOvertimeMinutes(attendance, { ...(finalRule.toJSON ? finalRule.toJSON() : finalRule), thresholds }, shiftTemplate);
  }

  if (overtimeMinutes <= 0) {
    return {
      overtimeMinutes: 0,
      overtimeAmount: 0,
      overtimeRuleId: (finalRule && finalRule.id) || null,
      status: (!attendance.punchedOutAt) ? 'present' : (isHalfDayThresholdTriggered(attendance, shiftTemplate, Math.round((Number(attendance.totalWorkHours) || 0) * 60)) ? 'half_day' : 'present')
    };
  }

  // 3. Calculate Reward (Amount) based on Tiers or Rule Overrides
  const { isWO, isH } = await checkIfDateIsWoOrHoliday(userId, orgAccountId, dateKey);

  const sortedTiers = [...(thresholds || [])].sort((a, b) => b.minMinutes - a.minMinutes);
  const tier = sortedTiers.find(t => overtimeMinutes >= t.minMinutes);

  let overtimeAmount = 0;
  let activeRewardType = tier?.rewardType || (finalRule && finalRule.rewardType);
  let activeRewardValue = tier?.rewardValue || tier?.value || 0;

  // Check if Weekly Off or Holiday override is enabled on the active rule
  if (isWO && finalRule?.overrideWeeklyOffMultiplier && finalRule?.weeklyOffMultiplier != null) {
    activeRewardType = finalRule.weeklyOffRewardType || 'SALARY_MULTIPLIER';
    activeRewardValue = Number(finalRule.weeklyOffMultiplier);
  } else if (isH && finalRule?.overrideHolidayMultiplier && finalRule?.holidayMultiplier != null) {
    activeRewardType = finalRule.holidayRewardType || 'SALARY_MULTIPLIER';
    activeRewardValue = Number(finalRule.holidayMultiplier);
  }

  const user = await User.findByPk(userId);
  let sv = {};
  if (user?.salaryValues) {
    try { sv = typeof user.salaryValues === 'string' ? JSON.parse(user.salaryValues) : user.salaryValues; } catch (e) { sv = {}; }
  }

  const sumSvValues = (obj) =>
    Object.entries(obj || {}).reduce((sum, [k, v]) => {
      if (k.startsWith('EXPENSE:') || k === 'expense_reimbursement' || k === 'overtime_pay' || k === 'early_overtime_pay' || k === 'OT_PAYABLE_DAYS') {
        return sum;
      }
      return sum + (Number(v) || 0);
    }, 0);

  const monthKeyForSv = dateKey ? String(dateKey).substring(0, 7) : null;
  const monthSv = (monthKeyForSv && sv && typeof sv[monthKeyForSv] === 'object') ? sv[monthKeyForSv] : null;
  const svEarnings = monthSv?.earnings || sv?.earnings;
  const svIncentives = monthSv?.incentives || sv?.incentives;
  const svTotal = sumSvValues(svEarnings) + sumSvValues(svIncentives);

  let baseSalary = 0;
  if (finalRule.calculateOnGross) {
    // Prefer live component sum from salaryValues (matches payroll module), then flat grossSalary/totalEarnings
    baseSalary = svTotal > 0
      ? svTotal
      : (Number(user?.grossSalary || 0)
        || Number(sv?.gross_salary || sv?.GROSS_SALARY || sv?.grossSalary || 0)
        || Number(user?.totalEarnings || 0)
        || Number(sv?.total_earnings || sv?.TOTAL_EARNINGS || 0));
    if (baseSalary <= 0) {
      baseSalary = Number(user?.basicSalary || 0) + Number(user?.da || 0);
    }
  } else {
    // Default: Basic + DA (check month-wise salaryValues first, then user columns/global salaryValues)
    const basic = Number(svEarnings?.basic_salary || svEarnings?.BASIC_SALARY || svEarnings?.['BASIC SALARY'] || svEarnings?.basicSalary || 0) || Number(user?.basicSalary || 0);
    const da = Number(svEarnings?.da || svEarnings?.DA || svEarnings?.['DA SALARY'] || svEarnings?.daSalary || 0) || Number(user?.da || 0);
    baseSalary = basic + da;
  }

  let daysForRate = daysInMonthArg || 30;
  if (orgAccount && dateKey) {
    const monthKey = dateKey.substring(0, 7);
    const settingsDays = await getSettingsPayableDays(orgAccount, monthKey);
    if (settingsDays > 0) {
      daysForRate = settingsDays;
    }
  }
  const daysInMonth = daysForRate;


  if (activeRewardType === 'FIXED_AMOUNT') {
    overtimeAmount = activeRewardValue;
  } else if (activeRewardType === 'FIXED_AMOUNT_PER_HOUR') {
    overtimeAmount = (overtimeMinutes / 60) * activeRewardValue;
  } else if (activeRewardType === 'SALARY_MULTIPLIER' || activeRewardType === 'MULTIPLIER') {
    let shiftWorkMins = shiftTemplate?.workMinutes || 0;
    if (!shiftWorkMins && shiftTemplate?.startTime && shiftTemplate?.endTime) {
      const [sh, sm] = shiftTemplate.startTime.split(':').map(Number);
      const [eh, em] = shiftTemplate.endTime.split(':').map(Number);
      let startMin = sh * 60 + sm;
      let endMin = eh * 60 + em;
      if (endMin <= startMin) endMin += 1440;
      shiftWorkMins = endMin - startMin;
    }
    const unpaidBreak = Number(shiftTemplate?.unpaidBreakMinutes || 0);
    if (unpaidBreak > 0 && shiftWorkMins > unpaidBreak) {
      shiftWorkMins = shiftWorkMins - unpaidBreak;
    }
    const shiftHours = (shiftWorkMins || 480) / 60;
    let hourlySalary = daysInMonth > 0 ? (baseSalary / (daysInMonth * shiftHours)) : 0;

    // CUSTOM: If user has 'Half Day' bonus enabled at 0 mins, 
    // it implies they want 1 hour of OT to be worth at least half a day (standard in some Indian orgs)


    if (finalRule.giveHalfDayOvertime && Number(finalRule.halfDayThresholdMinutes) === 0) {
      const dailyRate = daysInMonth > 0 ? (baseSalary / daysInMonth) : 0;
      hourlySalary = dailyRate / 2; // 1 hour = 0.5 days
    }

    if (hourlySalary <= 0) {
      console.log(`[OvertimeService] Warning: Salary Multiplier rule used for user ${userId} but no base salary found.`);
      overtimeAmount = 0;
    } else {
      const multiplier = Number(activeRewardValue) || Number(finalRule.multiplier) || 1;
      overtimeAmount = (hourlySalary * multiplier) * (overtimeMinutes / 60);
    }
  }

  // Handle extra bonus on matched threshold tier (if configured)
  let thresholdExtraBonusApplied = false;
  let thresholdExtraBonusAmount = 0;
  if (tier && Boolean(tier.giveExtraBonus) && Number(tier.extraBonusAmount) > 0) {
    thresholdExtraBonusAmount = Number(tier.extraBonusAmount || 0);
    if (thresholdExtraBonusAmount > 0) {
      overtimeAmount += thresholdExtraBonusAmount;
      thresholdExtraBonusApplied = true;
    }
  }

  // Handle Half/Full Day Bonuses - These should OVERRIDE the base amount if they result in more pay,
  // or as per user request: "lekin agar 4 hour... to full day milega" implies override.
  let fullDayOvertimeApplied = false;
  let extraFullDayBonusApplied = false;
  let extraFullDayBonusAmount = 0;
  if (finalRule && finalRule.id) {
    const dailyRate = daysInMonth > 0 ? (baseSalary / daysInMonth) : 0;

    if (finalRule.giveFullDayOvertime && finalRule.fullDayThresholdMinutes) {
      if (overtimeMinutes >= finalRule.fullDayThresholdMinutes) {
        fullDayOvertimeApplied = true;
        overtimeAmount = Math.max(overtimeAmount, dailyRate);
        
        // Add extra bonus if configured
        if (finalRule.giveExtraFullDayBonus) {
          extraFullDayBonusAmount = Number(finalRule.extraFullDayBonusAmount || 25);
          overtimeAmount += extraFullDayBonusAmount;
          extraFullDayBonusApplied = extraFullDayBonusAmount > 0;
        }

      } else if (finalRule.giveHalfDayOvertime && finalRule.halfDayThresholdMinutes) {
        if (overtimeMinutes >= finalRule.halfDayThresholdMinutes) {
          overtimeAmount = Math.max(overtimeAmount, dailyRate / 2);
          if (finalRule.giveExtraHalfDayBonus) {
            const extraHalfDayBonus = Number(finalRule.extraHalfDayBonusAmount || 25);
            overtimeAmount += extraHalfDayBonus;
            extraFullDayBonusAmount += extraHalfDayBonus;
            extraFullDayBonusApplied = true;
          }
        }
      }
    } else if (finalRule.giveHalfDayOvertime && finalRule.halfDayThresholdMinutes) {
      if (overtimeMinutes >= finalRule.halfDayThresholdMinutes) {
        overtimeAmount = Math.max(overtimeAmount, dailyRate / 2);
        if (finalRule.giveExtraHalfDayBonus) {
          const extraHalfDayBonus = Number(finalRule.extraHalfDayBonusAmount || 25);
          overtimeAmount += extraHalfDayBonus;
          extraFullDayBonusAmount += extraHalfDayBonus;
          extraFullDayBonusApplied = true;
        }
      }
    }
  }

  if (thresholdExtraBonusApplied) {
    extraFullDayBonusAmount += thresholdExtraBonusAmount;
    extraFullDayBonusApplied = true;
  }

  return {
    overtimeMinutes: Math.round(overtimeMinutes),
    overtimeAmount: assignment ? parseFloat(overtimeAmount.toFixed(2)) : 0,
    overtimeRuleId: finalRule.id || null,
    fullDayOvertimeApplied,
    extraFullDayBonusApplied,
    extraFullDayBonusAmount: extraFullDayBonusApplied ? extraFullDayBonusAmount : 0,
    status: overtimeMinutes > 0 ? 'overtime' : ((!attendance.punchedOutAt) ? 'present' : (isHalfDayThresholdTriggered(attendance, shiftTemplate, totalWorkMinutes) ? 'half_day' : 'present'))
  };
}

module.exports = {
  calculateOvertime,
  checkIfDateIsWoOrHoliday
};

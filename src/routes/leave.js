const express = require('express');
const { Op } = require('sequelize');

const { LeaveRequest, User, StaffProfile, StaffLeaveAssignment, LeaveTemplate, LeaveTemplateCategory, LeaveBalance, LeaveEncashment, OrgAccount, StaffWeeklyOffAssignment, WeeklyOffTemplate, StaffHolidayAssignment, HolidayTemplate, HolidayDate, Notification, Badge, BadgePermission } = require('../models');
const { authRequired } = require('../middleware/auth');
const { requireRole } = require('../middleware/roles');
const { tenantEnforce } = require('../middleware/tenant');

const router = express.Router();
const { getMonthWeekNumber, isWeeklyOffForDate } = require('./weeklyOff');
const { formatDate } = require('../utils/dateUtils');
const { upload } = require('../upload');

router.use(authRequired);
router.use(tenantEnforce);

router.post('/upload', upload.single('file'), (req, res) => {
  try {
    if (!req.file) {
      return res.status(400).json({ success: false, message: 'No file uploaded' });
    }
    const fileUrl = `/uploads/${req.file.filename}`;
    return res.json({ success: true, url: fileUrl, fileUrl });
  } catch (err) {
    console.error('Leave attachment upload error:', err);
    return res.status(500).json({ success: false, message: 'Failed to upload attachment' });
  }
});

async function hasLeavePermission(userId, orgAccountId, requiredPerms = ['leave_tab', 'leave_requests_tab', 'leave_encashment_tab']) {
  if (!userId || !orgAccountId) return false;
  const user = await User.findOne({
    where: { id: userId, orgAccountId },
    include: [
      {
        model: Badge,
        as: 'badges',
        where: { isActive: true },
        required: false,
        through: { where: { isActive: true }, attributes: [] },
        include: [{ model: BadgePermission, as: 'permissions' }],
      },
    ],
  });

  const badges = user?.badges || [];
  return badges.some((badge) =>
    (badge.permissions || []).some((p) => requiredPerms.includes(p.permissionKey))
  );
}

function requireLeaveAccess(requiredPerms = ['leave_tab', 'leave_requests_tab', 'leave_encashment_tab']) {
  return async (req, res, next) => {
    try {
      if (!req.user) {
        return res.status(401).json({ success: false, message: 'Unauthenticated' });
      }

      if (['admin', 'superadmin'].includes(req.user.role)) {
        return next();
      }

      if (req.user.role === 'staff') {
        const allowed = await hasLeavePermission(req.user.id, req.tenantOrgAccountId, requiredPerms);
        if (allowed) {
          return next();
        }
      }

      return res.status(403).json({ success: false, message: 'Forbidden: Insufficient leave management permission' });
    } catch (error) {
      console.error('requireLeaveAccess error:', error);
      return res.status(500).json({ success: false, message: 'Authorization check failed' });
    }
  };
}

function getCycleRange(cycle, forDate /* YYYY-MM-DD */, tpl = null) {
  const d = new Date(`${forDate}T00:00:00`);
  const y = d.getFullYear();
  const m = d.getMonth();
  const dt = d.getDate();

  if (cycle === 'yearly') {
    let startMonth = 0; // Jan
    let startDay = 1;
    if (tpl && tpl.cycleStartDate) {
      const csd = new Date(tpl.cycleStartDate);
      startMonth = csd.getMonth();
      startDay = csd.getDate();
    }
    let start = new Date(y, startMonth, startDay);
    if (d < start) {
      start = new Date(y - 1, startMonth, startDay);
    }
    const end = new Date(start.getFullYear() + 1, startMonth, startDay - 1);
    return { start: formatDate(start), end: formatDate(end) };
  }

  if (cycle === 'quarterly') {
    let startMonth = 0; // Jan
    let startDay = 1;
    if (tpl && tpl.cycleStartDate) {
      const csd = new Date(tpl.cycleStartDate);
      startMonth = csd.getMonth();
      startDay = csd.getDate();
    }
    const monthDiff = (m - startMonth + 12) % 12;
    const qIndex = Math.floor(monthDiff / 3);
    const cycleStartMonth = (startMonth + (qIndex * 3)) % 12;
    let cycleStartYear = y;
    if (m < startMonth && cycleStartMonth >= startMonth) cycleStartYear--;
    const start = new Date(cycleStartYear, cycleStartMonth, startDay);
    if (d < start) {
      const prevStart = new Date(start.getFullYear(), start.getMonth() - 3, startDay);
      return { start: formatDate(prevStart), end: formatDate(new Date(start.getFullYear(), start.getMonth(), startDay - 1)) };
    }
    const end = new Date(start.getFullYear(), start.getMonth() + 3, startDay - 1);
    return { start: formatDate(start), end: formatDate(end) };
  }

  if (cycle === 'monthly') {
    let startDay = 1;
    if (tpl && tpl.cycleStartDay) {
      startDay = Number(tpl.cycleStartDay);
    }
    let start = new Date(y, m, startDay);
    if (dt < startDay) {
      start = new Date(y, m - 1, startDay);
    }
    const end = new Date(start.getFullYear(), start.getMonth() + 1, startDay - 1);
    return { start: formatDate(start), end: formatDate(end) };
  }

  const start = new Date(y, m, 1);
  const end = new Date(y, m + 1, 0);
  return { start: formatDate(start), end: formatDate(end) };
}

function getPrevCycleRange(cycle, forDate /* YYYY-MM-DD */, tpl = null) {
  const current = getCycleRange(cycle, forDate, tpl);
  const prevDate = new Date(new Date(`${current.start}T00:00:00`).getTime() - 86400000);
  return getCycleRange(cycle, formatDate(prevDate), tpl);
}

/**
 * Helper to get the effective leave balance for a user.
 * If a row in LeaveBalance exists, it uses it.
 * Otherwise, it calculates balance based on the Template Category.
 */
async function getEffectiveLeaveBalance(userId, categoryKey, onDate) {
  const tpl = await getActiveLeaveTemplateForUser(userId, onDate);
  if (!tpl) return null;

  const cyc = tpl.cycle || 'monthly';
  const { start, end } = getCycleRange(cyc, onDate, tpl);
  const key = String(categoryKey).toLowerCase();

  const lb = await LeaveBalance.findOne({ where: { userId, categoryKey: key, cycleStart: start, cycleEnd: end } });

  const catCfg = (tpl.categories || []).find(c => String(c.key).toLowerCase() === key);
  if (!catCfg) return null;

  const total = Number(catCfg.leaveCount || 0);

  if (lb) {
    const used = Number(lb.used || 0);
    const carried = Number(lb.carriedForward || 0);
    const encashed = Number(lb.encashed || 0);
    const allocated = total + carried;
    const remaining = Math.max(0, allocated - used - encashed);
    return { lb, total: allocated, used, remaining, start, end, cycle: cyc, carriedForward: carried };
  }

  // Fallback: derive used from approved requests within cycle when balance row is missing
  // ALSO: check carry forward from previous cycle
  let carry = 0;
  const isCarryForward = !!catCfg.carryForward;
  const rule = String(catCfg.unusedRule || 'lapse');

  if (isCarryForward || rule === 'carry_forward') {
    const prev = getPrevCycleRange(cyc, onDate, tpl);
    const prevBal = await LeaveBalance.findOne({ where: { userId, categoryKey: key, cycleStart: prev.start, cycleEnd: prev.end } });
    
    if (prevBal) {
      const rem = Number(prevBal.remaining || 0);
      const cap = catCfg.carryLimitDays == null ? rem : Math.min(rem, Number(catCfg.carryLimitDays));
      carry = cap;
    } else {
      // Check if user was assigned to the template in the previous cycle
      const prevTpl = await getActiveLeaveTemplateForUser(userId, prev.end);
      if (prevTpl && prevTpl.id === tpl.id) {
        const prevReqs = await LeaveRequest.findAll({
          where: {
            userId,
            status: 'APPROVED',
            categoryKey: key,
            startDate: { [Op.gte]: prev.start },
            endDate: { [Op.lte]: prev.end },
          }
        }).catch(() => []);
        const prevUsed = Array.isArray(prevReqs) ? prevReqs.reduce((s, r) => s + (Number(r.days || 0) || 0), 0) : 0;
        const prevRem = Math.max(0, total - prevUsed);
        const cap = catCfg.carryLimitDays == null ? prevRem : Math.min(prevRem, Number(catCfg.carryLimitDays));
        carry = cap;
      }
    }
  }

  const reqs = await LeaveRequest.findAll({
    where: {
      userId,
      status: 'APPROVED',
      categoryKey: key,
      startDate: { [Op.gte]: start },
      endDate: { [Op.lte]: end },
    }
  }).catch(() => []);

  const totalWithCarry = total + carry;
  const usedDays = Array.isArray(reqs) ? reqs.reduce((s, r) => s + (Number(r.days || 0) || 0), 0) : 0;
  const used = Math.min(totalWithCarry, Math.max(0, usedDays));
  const remaining = Math.max(0, totalWithCarry - used);

  return { lb: null, total: totalWithCarry, used, remaining, start, end, cycle: cyc, carriedForward: carry };
}

// STAFF/ADMIN: get leave categories and balances for current cycle
router.get('/categories', requireRole(['staff', 'admin', 'superadmin']), async (req, res) => {
  try {
    const forDate = typeof req.query.date === 'string' && req.query.date.match(/^\d{4}-\d{2}-\d{2}$/)
      ? req.query.date
      : formatDate(new Date());

    const isAdmin = ['admin', 'superadmin'].includes(req.user.role);
    const userId = (isAdmin && req.query.userId) ? Number(req.query.userId) : req.user.id;

    const tpl = await getActiveLeaveTemplateForUser(userId, forDate);
    if (!tpl) {
      const cycle = 'monthly';
      const { start, end } = getCycleRange(cycle, forDate);
      return res.json({
        success: true, cycle: { type: cycle, start, end }, categories: []
      });
    }

    const cycle = tpl.cycle || 'monthly';
    const { start, end } = getCycleRange(cycle, forDate, tpl);

    const monthKey = forDate.slice(0, 7);
    const [tYear, tMonth] = monthKey.split('-').map(Number);
    const endOfMonth = formatDate(new Date(tYear, tMonth, 0));
    const monthName = new Date(`${monthKey}-01T00:00:00`).toLocaleString('en-US', { month: 'short', year: 'numeric' });

    const categories = await Promise.all((tpl.categories || []).map(async (c) => {
      const balanceInfo = await getEffectiveLeaveBalance(userId, c.key, forDate);
      const maxLimit = c.maxLeavePerMonth != null ? Number(c.maxLeavePerMonth) : null;
      const isAcc = !!(c.accumulation === true || c.accumulation === 1);
      const hasMonthlyLimit = maxLimit != null && maxLimit > 0;

      if (!balanceInfo) {
        return {
          key: String(c.key).toLowerCase(),
          name: c.name,
          total: Number(c.leaveCount || 0),
          used: 0,
          remaining: Number(c.leaveCount || 0),
          maxLeavePerMonth: maxLimit,
          accumulation: isAcc,
          hasMonthlyLimit,
          availableThisMonth: hasMonthlyLimit ? Math.min(Number(c.leaveCount || 0), maxLimit) : null,
          monthName
        };
      }

      let availableThisMonth = null;
      if (hasMonthlyLimit) {
        if ((cycle === 'yearly' || cycle === 'quarterly') && isAcc) {
          const cStart = new Date(`${balanceInfo.start}T00:00:00`);
          const monthsElapsed = (tYear - cStart.getFullYear()) * 12 + (tMonth - 1 - cStart.getMonth()) + 1;
          const maxMonthsInCycle = cycle === 'quarterly' ? 3 : 12;
          const effectiveMonths = Math.min(Math.max(monthsElapsed, 1), maxMonthsInCycle);
          const cumulativeAllowed = Math.min(balanceInfo.total, effectiveMonths * maxLimit);
          const openingUsed = Number(balanceInfo.lb?.openingUsed || balanceInfo.lb?.opening_used || 0);
          const alreadyTakenInCycle = await getLeavesTakenInWindow(userId, c.key, balanceInfo.start, endOfMonth, null, ['APPROVED']);
          const usedToDate = openingUsed + alreadyTakenInCycle;
          availableThisMonth = Math.max(0, Math.min(balanceInfo.remaining, cumulativeAllowed - usedToDate));
        } else {
          const takenInMonth = await getLeavesTakenInMonth(userId, c.key, monthKey, null, ['APPROVED']);
          availableThisMonth = Math.max(0, Math.min(balanceInfo.remaining, maxLimit - takenInMonth));
        }
        availableThisMonth = Math.round(availableThisMonth * 10) / 10;
      }

      return {
        key: String(c.key).toLowerCase(),
        name: c.name,
        total: balanceInfo.total,
        used: balanceInfo.used,
        remaining: balanceInfo.remaining,
        maxLeavePerMonth: maxLimit,
        accumulation: isAcc,
        hasMonthlyLimit,
        availableThisMonth,
        monthName
      };
    }));

    return res.json({ success: true, cycle: { type: cycle, start, end }, categories });
  } catch (e) {
    return res.status(500).json({ success: false, message: 'Failed to load leave categories' });
  }
});

async function getActiveLeaveTemplateForUser(userId, onDate /* YYYY-MM-DD */) {
  const row = await StaffLeaveAssignment.findOne({
    where: { userId },
    order: [['effectiveFrom', 'DESC']],
    include: [{ model: LeaveTemplate, as: 'template', include: [{ model: LeaveTemplateCategory, as: 'categories' }] }],
  });
  if (!row) return null;
  const ef = row.effectiveFrom;
  const et = row.effectiveTo; // can be null
  if (onDate < ef) return null;
  if (et && onDate > et) return null;
  return row.template;
}

function getLeaveDaysSplitByMonth(startDateStr, endDateStr) {
  const start = new Date(`${startDateStr}T00:00:00`);
  const end = new Date(`${endDateStr}T00:00:00`);
  const splits = {}; // "YYYY-MM" -> days
  
  let current = new Date(start);
  while (current <= end) {
    const year = current.getFullYear();
    const month = String(current.getMonth() + 1).padStart(2, '0');
    const key = `${year}-${month}`;
    splits[key] = (splits[key] || 0) + 1;
    
    current.setDate(current.getDate() + 1);
  }
  return splits;
}

async function getLeavesTakenInWindow(userId, categoryKey, windowStartStr, windowEndStr, excludeRequestId = null, statuses = ['APPROVED']) {
  const whereClause = {
    userId,
    categoryKey: String(categoryKey).toLowerCase(),
    status: { [Op.in]: statuses },
    startDate: { [Op.lte]: windowEndStr },
    endDate: { [Op.gte]: windowStartStr }
  };
  
  if (excludeRequestId) {
    whereClause.id = { [Op.ne]: excludeRequestId };
  }
  
  const reqs = await LeaveRequest.findAll({ where: whereClause });
  
  let totalDays = 0;
  const winStart = new Date(`${windowStartStr}T00:00:00`);
  const winEnd = new Date(`${windowEndStr}T00:00:00`);
  
  for (const req of reqs) {
    const reqStart = new Date(`${req.startDate}T00:00:00`);
    const reqEnd = new Date(`${req.endDate}T00:00:00`);
    
    const overlapStart = new Date(Math.max(reqStart, winStart));
    const overlapEnd = new Date(Math.min(reqEnd, winEnd));
    
    if (overlapEnd >= overlapStart) {
      const overlapDays = Math.round((overlapEnd - overlapStart) / (24 * 3600 * 1000)) + 1;
      const fullReqDays = Math.round((reqEnd - reqStart) / (24 * 3600 * 1000)) + 1;
      const actualDays = req.days != null ? Number(req.days) : fullReqDays;
      if (fullReqDays > 0 && actualDays < fullReqDays) {
        totalDays += (overlapDays / fullReqDays) * actualDays;
      } else {
        totalDays += overlapDays;
      }
    }
  }
  return totalDays;
}

async function getLeavesTakenInMonth(userId, categoryKey, yearMonthStr, excludeRequestId = null, statuses = ['APPROVED']) {
  const startOfMonth = `${yearMonthStr}-01`;
  const [year, month] = yearMonthStr.split('-').map(Number);
  const endOfMonth = formatDate(new Date(year, month, 0)); // last day of month
  return await getLeavesTakenInWindow(userId, categoryKey, startOfMonth, endOfMonth, excludeRequestId, statuses);
}

async function validateMonthlyLimit({ userId, catKey, catCfg, tpl, startDate, endDate, excludeRequestId }) {
  if (!catCfg || (tpl.cycle !== 'yearly' && tpl.cycle !== 'quarterly') || catCfg.maxLeavePerMonth == null) {
    return { ok: true };
  }
  const maxLimit = Number(catCfg.maxLeavePerMonth);
  if (maxLimit <= 0) return { ok: true };

  const isAccumulation = !!(catCfg.accumulation === true || catCfg.accumulation === 1);
  const split = getLeaveDaysSplitByMonth(startDate, endDate);
  const monthKeys = Object.keys(split).sort();

  let cumulativeSplitRequested = 0;
  for (const monthKey of monthKeys) {
    const currentMonthRequested = split[monthKey];
    cumulativeSplitRequested += currentMonthRequested;

    const [tYear, tMonth] = monthKey.split('-').map(Number);
    const endOfMonth = formatDate(new Date(tYear, tMonth, 0));
    const monthName = new Date(`${monthKey}-01T00:00:00`).toLocaleString('default', { month: 'long', year: 'numeric' });

    if (isAccumulation) {
      const { start: cycleStart, end: cycleEnd } = getCycleRange(tpl.cycle, `${monthKey}-01`, tpl);
      const cStart = new Date(`${cycleStart}T00:00:00`);
      const monthsElapsed = (tYear - cStart.getFullYear()) * 12 + (tMonth - 1 - cStart.getMonth()) + 1;
      const maxMonthsInCycle = tpl.cycle === 'quarterly' ? 3 : 12;
      const effectiveMonths = Math.min(Math.max(monthsElapsed, 1), maxMonthsInCycle);
      const cumulativeAllowed = effectiveMonths * maxLimit;

      const lb = await LeaveBalance.findOne({ where: { userId, categoryKey: catKey, cycleStart, cycleEnd } }).catch(() => null);
      const openingUsed = Number(lb?.openingUsed || lb?.opening_used || 0);

      const alreadyTakenInCycle = await getLeavesTakenInWindow(userId, catKey, cycleStart, endOfMonth, excludeRequestId, ['APPROVED']);
      const totalInCycle = openingUsed + alreadyTakenInCycle + cumulativeSplitRequested;

      if (totalInCycle > cumulativeAllowed) {
        return {
          ok: false,
          message: `Max limit exceeded for this staff. Accumulated limit up to ${monthName} is ${cumulativeAllowed} day(s), but total would be ${totalInCycle} day(s).`
        };
      }
    } else {
      const alreadyTaken = await getLeavesTakenInMonth(userId, catKey, monthKey, excludeRequestId, ['APPROVED']);
      const totalInMonth = alreadyTaken + currentMonthRequested;

      if (totalInMonth > maxLimit) {
        return {
          ok: false,
          message: `Max limit exceeded for this staff. Monthly limit allowed is ${maxLimit} day(s) for ${monthName}, but total would be ${totalInMonth} day(s).`
        };
      }
    }
  }
  return { ok: true };
}

// STAFF/ADMIN: create leave request
router.post('/', requireRole(['staff', 'admin', 'superadmin']), (req, res, next) => {
  upload.single('file')(req, res, (err) => {
    next();
  });
}, async (req, res) => {
  try {
    const { startDate, endDate, leaveType, reason, categoryKey, userId: targetUserId, status: requestedStatus, attachment: bodyAttachment } = req.body || {};
    const attachment = req.file ? `/uploads/${req.file.filename}` : (bodyAttachment || null);
    const effectiveLeaveType = leaveType || categoryKey;

    if (!startDate || !endDate || !effectiveLeaveType) {
      return res.status(400).json({ success: false, message: 'startDate, endDate and leave category/type are required' });
    }

    // Determine target user
    const isAdmin = ['admin', 'superadmin'].includes(req.user.role) || await hasLeavePermission(req.user.id, req.tenantOrgAccountId, ['leave_tab', 'leave_requests_tab']);
    const userId = (isAdmin && targetUserId) ? Number(targetUserId) : req.user.id;

    const sd = new Date(`${startDate}T00:00:00`);
    const ed = new Date(`${endDate}T00:00:00`);
    if (Number.isNaN(sd.getTime()) || Number.isNaN(ed.getTime())) {
      return res.status(400).json({ success: false, message: 'Invalid date format' });
    }
    if (ed < sd) {
      return res.status(400).json({ success: false, message: 'endDate must be >= startDate' });
    }

    // Compute requested days
    const days = Math.round((ed - sd) / (24 * 3600 * 1000)) + 1;

    // Load target user's leave template on start date
    const tpl = await getActiveLeaveTemplateForUser(userId, startDate);
    let approvalLevelRequired = null;
    let catKey = categoryKey || null;
    if (tpl) {
      // If template has countSandwich !== true (No), block leave if date range contains weekly off or holiday
      if (tpl && tpl.countSandwich !== true) {
        const sandwichValidationMsg = 'You are not currently covered under the Sandwich Leave Policy. Please go to Leave Policy Settings and select Yes under Sandwich Count for the respective leave policy template.';
        const woRows = await StaffWeeklyOffAssignment.findAll({ 
          where: { userId }, 
          include: [{ model: WeeklyOffTemplate, as: 'template' }] 
        });
        const hAsg = await StaffHolidayAssignment.findOne({
          where: { userId, effectiveFrom: { [Op.lte]: endDate } },
          order: [['effectiveFrom', 'DESC']],
          include: [{ model: HolidayTemplate, as: 'template', include: [{ model: HolidayDate, as: 'holidays', where: { active: { [Op.ne]: false } }, required: false }] }]
        });
        const checkStart = new Date(`${startDate}T00:00:00`);
        const checkEnd = new Date(`${endDate}T00:00:00`);
        for (let d = new Date(checkStart); d <= checkEnd; d.setDate(d.getDate() + 1)) {
          const dateStr = formatDate(d);
          for (const asg of woRows) {
            const ef = new Date(asg.effectiveFrom);
            const et = asg.effectiveTo ? new Date(asg.effectiveTo) : null;
            if (d >= ef && (!et || d <= et)) {
              let raw = asg.template?.config;
              while (typeof raw === 'string' && raw.trim().startsWith('[')) {
                try { raw = JSON.parse(raw); } catch (_) { break; }
              }
              if (isWeeklyOffForDate(Array.isArray(raw) ? raw : [], d)) {
                return res.status(400).json({ success: false, message: sandwichValidationMsg });
              }
            }
          }
          if (hAsg?.template?.holidays) {
            const isH = hAsg.template.holidays.some(h => String(h.date) === dateStr);
            if (isH) {
              return res.status(400).json({ success: false, message: sandwichValidationMsg });
            }
          }
        }
      }
      approvalLevelRequired = Number(tpl.approvalLevel || 1);
      if (catKey) {
        const exists = (tpl.categories || []).some((c) => String(c.key).toLowerCase() === String(catKey).toLowerCase());
        if (!exists) return res.status(400).json({ success: false, message: 'Invalid categoryKey for assigned template' });
        catKey = String(catKey).toLowerCase();

        // CHECK BALANCE BEFORE APPLYING
        const balanceInfo = await getEffectiveLeaveBalance(userId, catKey, startDate);
        if (balanceInfo) {
          const totalRequested = days;
          if (balanceInfo.remaining < totalRequested) {
            return res.status(400).json({
              success: false,
              message: `Insufficient balance. Staff has only ${balanceInfo.remaining} leaves remaining.`
            });
          }
        }

        // ONLY CHECK MONTHLY MAXIMUM LIMIT IF ADMIN IS DIRECTLY PRE-APPROVING
        const finalStatusCandidate = (isAdmin && requestedStatus === 'APPROVED') ? 'APPROVED' : 'PENDING';
        if (finalStatusCandidate === 'APPROVED') {
          const catCfg = (tpl.categories || []).find((c) => String(c.key).toLowerCase() === catKey);
          const limitCheck = await validateMonthlyLimit({
            userId,
            catKey,
            catCfg,
            tpl,
            startDate,
            endDate,
            excludeRequestId: null
          });
          if (!limitCheck.ok) {
            return res.status(400).json({ success: false, message: limitCheck.message });
          }
        }
      } else {
        return res.status(400).json({ success: false, message: 'Leave category is required' });
      }
    } else {
      return res.status(400).json({ success: false, message: 'No leave template assigned to target user.' });
    }

    // Admin created leaves can be pre-approved
    const finalStatus = (isAdmin && requestedStatus === 'APPROVED') ? 'APPROVED' : 'PENDING';
    let paidDays = 0;
    let unpaidDays = 0;

    if (finalStatus === 'APPROVED') {
        // If pre-approved by admin, we must deduct balance immediately
        const eff = await getEffectiveLeaveBalance(userId, catKey, startDate);
        if (!eff) return res.status(400).json({ success: false, message: 'Failed to resolve balance for approval' });

        const { lb, total: totalForCycle, remaining: remainingBefore, start, end, carriedForward } = eff;
        paidDays = days;
        
        if (!lb) {
            await LeaveBalance.create({
                userId,
                categoryKey: catKey,
                cycleStart: start,
                cycleEnd: end,
                allocated: totalForCycle,
                carriedForward: carriedForward || 0,
                used: paidDays,
                remaining: Math.max(0, totalForCycle - paidDays),
                orgAccountId: req.tenantOrgAccountId
            });
        } else {
            const used = Number(lb.used || 0) + paidDays;
            const remaining = Math.max(0, Number(lb.remaining || 0) - paidDays);
            await lb.update({ used, remaining });
        }
    }

    const lr = await LeaveRequest.create({
      userId,
      orgAccountId: req.tenantOrgAccountId,
      startDate,
      endDate,
      leaveType: effectiveLeaveType,
      categoryKey: catKey,
      days,
      approvalLevelRequired,
      approvalLevelDone: finalStatus === 'APPROVED' ? approvalLevelRequired : 0,
      reason: reason || 'Created by Admin',
      status: finalStatus,
      reviewedBy: finalStatus === 'APPROVED' ? req.user.id : null,
      reviewedAt: finalStatus === 'APPROVED' ? new Date() : null,
      paidDays,
      unpaidDays,
      attachment: attachment || null
    });

    if (finalStatus === 'PENDING') {
      try {
        const staffUser = await User.findOne({
          where: { id: userId },
          include: [{ model: StaffProfile, as: 'profile', attributes: ['name'] }]
        });
        const staffName = staffUser?.profile?.name || 'A staff member';
        await Notification.create({
          orgAccountId: req.tenantOrgAccountId,
          title: 'New Leave Request',
          message: `${staffName} has applied for leave from ${startDate} to ${endDate} (${days} days) for ${leaveType}.`,
          type: 'leave_request',
          isRead: false
        });
      } catch (err) {
        console.error('Failed to create leave request notification:', err);
      }
    }

    return res.json({ success: true, leave: lr });
  } catch (e) {
    return res.status(500).json({ success: false, message: 'Failed to create leave request' });
  }
});

// STAFF/ADMIN: check if range contains weekly off or holiday
router.get('/check-range', requireRole(['staff', 'admin', 'superadmin']), async (req, res) => {
  try {
    const { start, end, userId: targetUserId } = req.query;
    if (!start || !end) return res.json({ success: true, conflict: false });

    const isAdmin = ['admin', 'superadmin'].includes(req.user.role);
    const userId = (isAdmin && targetUserId) ? Number(targetUserId) : req.user.id;

    // Check staff's assigned leave template for sandwich rule
    const tpl = await getActiveLeaveTemplateForUser(userId, start);

    // If template has countSandwich === true (Yes), sandwich policy is allowed -> no validation error
    if (tpl && tpl.countSandwich === true) {
      return res.json({ success: true, conflict: false });
    }

    const s = new Date(`${start}T00:00:00`);
    const e = new Date(`${end}T00:00:00`);

    // Fetch Weekly Offs
    const woRows = await StaffWeeklyOffAssignment.findAll({ 
      where: { userId }, 
      include: [{ model: WeeklyOffTemplate, as: 'template' }] 
    });

    // Fetch Holidays
    const hAsg = await StaffHolidayAssignment.findOne({
      where: { userId, effectiveFrom: { [Op.lte]: end } },
      order: [['effectiveFrom', 'DESC']],
      include: [{ model: HolidayTemplate, as: 'template', include: [{ model: HolidayDate, as: 'holidays', where: { active: { [Op.ne]: false } }, required: false }] }]
    });

    for (let d = new Date(s); d <= e; d.setDate(d.getDate() + 1)) {
      const dateStr = formatDate(d);
      const dayNum = d.getDate();

      // Check Weekly Off
      for (const asg of woRows) {
        const ef = new Date(asg.effectiveFrom);
        const et = asg.effectiveTo ? new Date(asg.effectiveTo) : null;
        if (d >= ef && (!et || d <= et)) {
          let raw = asg.template?.config;
          while (typeof raw === 'string' && raw.trim().startsWith('[')) {
            try { raw = JSON.parse(raw); } catch (_) { break; }
          }
          if (isWeeklyOffForDate(Array.isArray(raw) ? raw : [], d)) {
            return res.json({ success: true, conflict: true, type: 'weekly_off', date: dateStr, day: dayNum, message: 'You are not currently covered under the Sandwich Leave Policy. Please go to Leave Policy Settings and select Yes under Sandwich Count for the respective leave policy template.' });
          }
        }
      }

      // Check Holiday
      if (hAsg?.template?.holidays) {
        const isH = hAsg.template.holidays.some(h => String(h.date) === dateStr);
        if (isH) {
          return res.json({ success: true, conflict: true, type: 'holiday', date: dateStr, day: dayNum, message: 'You are not currently covered under the Sandwich Leave Policy. Please go to Leave Policy Settings and select Yes under Sandwich Count for the respective leave policy template.' });
        }
      }
    }

    return res.json({ success: true, conflict: false });
  } catch (e) {
    console.error(e);
    return res.status(500).json({ success: false, message: 'Failed to check range' });
  }
});

// STAFF/ADMIN: delete leave request (Staff can cancel pending; Admin can delete any and restore balance if approved)
router.delete('/:id', requireRole(['staff', 'admin', 'superadmin']), async (req, res) => {
  try {
    const id = String(req.params.id);
    const isAdmin = ['admin', 'superadmin'].includes(req.user.role) || await hasLeavePermission(req.user.id, req.tenantOrgAccountId, ['leave_tab', 'leave_requests_tab']);

    const where = { id };
    if (!isAdmin) {
      where.userId = req.user.id;
    } else if (req.tenantOrgAccountId) {
      where.orgAccountId = req.tenantOrgAccountId;
    }

    const record = await LeaveRequest.findOne({ where });
    if (!record) {
      return res.status(404).json({ success: false, message: 'Leave request not found' });
    }

    if (!isAdmin && record.status !== 'PENDING') {
      return res.status(409).json({ success: false, message: 'Only pending requests can be cancelled' });
    }

    // If leave was APPROVED, restore deducted balance back to user's LeaveBalance
    if (record.status === 'APPROVED') {
      const catKey = String(record.categoryKey || record.leaveType || '').toLowerCase().trim();
      const startDate = record.startDate;
      const daysToRestore = Number((record.paidDays !== undefined && record.paidDays !== null) ? record.paidDays : (record.days || 0));

      if (daysToRestore > 0 && catKey && catKey !== 'unpaid') {
        const eff = await getEffectiveLeaveBalance(record.userId, catKey, startDate);
        if (eff && eff.lb) {
          const lb = eff.lb;
          const currentUsed = Number(lb.used || 0);
          const currentRemaining = Number(lb.remaining || 0);
          const newUsed = Math.max(0, currentUsed - daysToRestore);
          const newRemaining = currentRemaining + daysToRestore;
          await lb.update({ used: newUsed, remaining: newRemaining });
        }
      }
    }

    await record.destroy();
    return res.json({ success: true, message: 'Leave request deleted successfully and balance restored.' });
  } catch (e) {
    console.error('Failed to delete leave request:', e);
    return res.status(500).json({ success: false, message: 'Failed to delete leave request' });
  }
});

// STAFF: list own leaves
router.get('/me', requireRole(['staff', 'admin', 'superadmin']), async (req, res) => {
  try {
    const status = typeof req.query.status === 'string' && req.query.status.trim() ? req.query.status.trim().toUpperCase() : null;
    const where = { userId: req.user.id, orgAccountId: req.tenantOrgAccountId };
    if (status && ['PENDING', 'APPROVED', 'REJECTED'].includes(status)) where.status = status;

    const rows = await LeaveRequest.findAll({ where, order: [['createdAt', 'DESC']] });
    const leaves = await Promise.all(rows.map(async (r) => {
      const it = r.toJSON ? r.toJSON() : r;
      let paid = it.paidDays;
      let unpaid = it.unpaidDays;
      let isHalfDayPay = false;
      const catSearchKey = String(it.categoryKey || it.leaveType || '').toLowerCase().trim();
      const normCatSearchKey = catSearchKey.replace(/[\s_]/g, '');
      const tpl = await getActiveLeaveTemplateForUser(it.userId, String(it.startDate));
      let matchedCategory = null;
      if (tpl && catSearchKey) {
        matchedCategory = (tpl?.categories || []).find(c => {
          const ck = String(c.key || '').toLowerCase().trim();
          const cn = String(c.name || '').toLowerCase().trim();
          return ck === catSearchKey || cn === catSearchKey || ck.replace(/[\s_]/g, '') === normCatSearchKey || cn.replace(/[\s_]/g, '') === normCatSearchKey;
        });
      }
      if (!matchedCategory && catSearchKey) {
        const allCats = await LeaveTemplateCategory.findAll();
        matchedCategory = (allCats || []).find(c => {
          const ck = String(c.key || '').toLowerCase().trim();
          const cn = String(c.name || '').toLowerCase().trim();
          return ck === catSearchKey || cn === catSearchKey || ck.replace(/[\s_]/g, '') === normCatSearchKey || cn.replace(/[\s_]/g, '') === normCatSearchKey;
        });
      }

      if (matchedCategory && (matchedCategory.payAsHalfDay === true || matchedCategory.payAsHalfDay === 1 || matchedCategory.pay_as_half_day === true || matchedCategory.pay_as_half_day === 1)) {
        isHalfDayPay = true;
      }

      const totalDays = Number(it.days || 0) || 0;
      const isUnpaid = catSearchKey === 'unpaid';
      if (isHalfDayPay) {
        paid = isUnpaid ? 0 : totalDays * 0.5;
        unpaid = isUnpaid ? totalDays : 0;
      } else if (paid == null && unpaid == null) {
        paid = isUnpaid ? 0 : totalDays;
        unpaid = isUnpaid ? totalDays : 0;
      }
      return { ...it, payAsHalfDay: isHalfDayPay, paidDays: Number(paid || 0), unpaidDays: Number(unpaid || 0) };
    }));
    return res.json({ success: true, leaves });
  } catch (e) {
    return res.status(500).json({ success: false, message: 'Failed to load leaves' });
  }
});

// ADMIN/SUPERADMIN: list all leaves (filterable)
router.get('/', requireLeaveAccess(['leave_tab', 'leave_requests_tab']), async (req, res) => {
  try {
    const status = typeof req.query.status === 'string' && req.query.status.trim() ? req.query.status.trim().toUpperCase() : null;
    const userId = req.query.userId;
    const where = { orgAccountId: req.tenantOrgAccountId };
    if (status && ['PENDING', 'APPROVED', 'REJECTED'].includes(status)) where.status = status;
    if (userId) where.userId = userId;
    const rows = await LeaveRequest.findAll({
      where,
      include: [
        {
          model: User, as: 'user',
          attributes: ['id', 'phone', 'role'],
          include: [{ model: StaffProfile, as: 'profile', attributes: ['name', 'staffId'] }]
        },
        { model: User, as: 'reviewer', attributes: ['id', 'phone', 'role'] },
      ],
      order: [['createdAt', 'DESC']],
    });

    const leaves = await Promise.all(rows.map(async (r) => {
      const it = r.toJSON ? r.toJSON() : r;
      let paid = it.paidDays;
      let unpaid = it.unpaidDays;
      let categoryName = null;
      let isHalfDayPay = false;
      const catSearchKey = String(it.categoryKey || it.leaveType || '').toLowerCase().trim();
      const normCatSearchKey = catSearchKey.replace(/[\s_]/g, '');
      const tpl = await getActiveLeaveTemplateForUser(it.userId, String(it.startDate));
      let matchedCategory = null;
      if (tpl && catSearchKey) {
        matchedCategory = (tpl?.categories || []).find(c => {
          const ck = String(c.key || '').toLowerCase().trim();
          const cn = String(c.name || '').toLowerCase().trim();
          return ck === catSearchKey || cn === catSearchKey || ck.replace(/[\s_]/g, '') === normCatSearchKey || cn.replace(/[\s_]/g, '') === normCatSearchKey;
        });
      }
      if (!matchedCategory && catSearchKey) {
        const allCats = await LeaveTemplateCategory.findAll();
        matchedCategory = (allCats || []).find(c => {
          const ck = String(c.key || '').toLowerCase().trim();
          const cn = String(c.name || '').toLowerCase().trim();
          return ck === catSearchKey || cn === catSearchKey || ck.replace(/[\s_]/g, '') === normCatSearchKey || cn.replace(/[\s_]/g, '') === normCatSearchKey;
        });
      }

      if (matchedCategory) {
        categoryName = matchedCategory.name || null;
        if (matchedCategory.payAsHalfDay === true || matchedCategory.payAsHalfDay === 1 || matchedCategory.pay_as_half_day === true || matchedCategory.pay_as_half_day === 1) {
          isHalfDayPay = true;
        }
      }

      const totalDays = Number(it.days || 0) || 0;
      const isUnpaid = catSearchKey === 'unpaid';
      if (isHalfDayPay) {
        paid = isUnpaid ? 0 : totalDays * 0.5;
        unpaid = isUnpaid ? totalDays : 0;
      } else if (paid == null && unpaid == null) {
        paid = isUnpaid ? 0 : totalDays;
        unpaid = isUnpaid ? totalDays : 0;
      }
      return { ...it, categoryName, payAsHalfDay: isHalfDayPay, paidDays: Number(paid || 0), unpaidDays: Number(unpaid || 0) };
    }));
    return res.json({ success: true, leaves });
  } catch (e) {
    return res.status(500).json({ success: false, message: 'Failed to load leaves' });
  }
});

// ADMIN/SUPERADMIN: approve/reject
router.patch('/:id/status', requireLeaveAccess(['leave_tab', 'leave_requests_tab']), async (req, res) => {
  try {
    const id = String(req.params.id);
    const { status, note } = req.body || {};
    const normalized = String(status || '').toUpperCase();

    if (!['APPROVED', 'REJECTED'].includes(normalized)) {
      return res.status(400).json({ success: false, message: 'status must be APPROVED or REJECTED' });
    }

    const record = await LeaveRequest.findOne({ where: { id, orgAccountId: req.tenantOrgAccountId } });
    if (!record) {
      return res.status(404).json({ success: false, message: 'Leave request not found' });
    }

    if (normalized === 'REJECTED') {
      await record.update({
        status: 'REJECTED',
        reviewedBy: req.user.id,
        reviewedAt: new Date(),
        reviewNote: note || null,
      });
      return res.json({ success: true, leave: record });
    }

    // APPROVED path: handle multilevel
    const reqLevels = Number(record.approvalLevelRequired || 1);
    const done = Number(record.approvalLevelDone || 0) + 1;

    if (done < reqLevels) {
      await record.update({ approvalLevelDone: done, reviewNote: note || record.reviewNote });
      return res.json({ success: true, leave: record, message: `Level ${done}/${reqLevels} approved` });
    }

    // Final approval: deduct balance using effective balance helper
    const startDate = record.startDate;
    const eff = await getEffectiveLeaveBalance(record.userId, record.categoryKey || '', startDate);
    
    if (!eff) {
       return res.status(400).json({ success: false, message: 'Leave category missing or template not found. Only company provided leaves can be approved.' });
    }

    const { lb, total: totalForCycle, remaining: remainingBefore, start, end, carriedForward } = eff;
    const catKey = String(record.categoryKey).toLowerCase();

    if (catKey === 'unpaid') {
      return res.status(400).json({ success: false, message: 'Unpaid leave is no longer allowed. Only company provided leaves can be approved.' });
    }

    // CHECK MONTHLY MAXIMUM LIMIT FOR YEARLY/QUARTERLY CYCLE ON APPROVAL (WITH ACCUMULATION LOGIC)
    const tpl = await getActiveLeaveTemplateForUser(record.userId, record.startDate);
    if (tpl) {
      const catCfg = (tpl.categories || []).find((c) => String(c.key).toLowerCase() === catKey);
      const limitCheck = await validateMonthlyLimit({
        userId: record.userId,
        catKey,
        catCfg,
        tpl,
        startDate: record.startDate,
        endDate: record.endDate,
        excludeRequestId: record.id
      });
      if (!limitCheck.ok) {
        return res.status(400).json({ success: false, message: limitCheck.message });
      }
    }

    const need = Number(record.days || 0);
    if (need > remainingBefore) {
      return res.status(400).json({ success: false, message: `Insufficient balance. This staff has only ${remainingBefore} leaves remaining.` });
    }

    const paidDays = need;
    const unpaidDays = 0;

    if (!lb) {
      // Create balance row if missing, using the derived total (which includes carry forward)
      await LeaveBalance.create({
        userId: record.userId,
        categoryKey: catKey,
        cycleStart: start,
        cycleEnd: end,
        allocated: totalForCycle,
        carriedForward: carriedForward || 0,
        used: paidDays,
        remaining: Math.max(0, totalForCycle - paidDays),
        orgAccountId: record.orgAccountId || req.tenantOrgAccountId || null
      });
    } else {
      const used = Number(lb.used || 0) + paidDays;
      const remaining = Math.max(0, Number(lb.remaining || 0) - paidDays);
      await lb.update({ used, remaining });
    }

    await record.update({
      status: 'APPROVED',
      approvalLevelDone: reqLevels,
      reviewedBy: req.user.id,
      reviewedAt: new Date(),
      reviewNote: note || record.reviewNote,
      paidDays,
      unpaidDays,
    });

    return res.json({ success: true, leave: record, paidDays, unpaidDays });
  } catch (e) {
    return res.status(500).json({ success: false, message: 'Failed to update leave status' });
  }
});

// --- LEAVE ENCASHMENT ---

// STAFF: list assigned organization holidays
router.get('/holidays/my', requireRole(['staff', 'admin', 'superadmin']), async (req, res) => {
  try {
    const userId = req.user.id;
    const hAsg = await StaffHolidayAssignment.findOne({
      where: { userId },
      order: [['effectiveFrom', 'DESC']],
      include: [{
        model: HolidayTemplate,
        as: 'template',
        include: [{
          model: HolidayDate,
          as: 'holidays',
          where: { active: { [Op.ne]: false } },
          required: false
        }]
      }]
    });

    let holidays = [];
    let templateName = 'Organization Holidays';

    if (hAsg?.template?.holidays?.length) {
      templateName = hAsg.template.name;
      holidays = hAsg.template.holidays;
    } else {
      const orgTpl = await HolidayTemplate.findOne({
        where: { orgAccountId: req.tenantOrgAccountId },
        include: [{
          model: HolidayDate,
          as: 'holidays',
          where: { active: { [Op.ne]: false } },
          required: false
        }]
      });
      if (orgTpl?.holidays?.length) {
        templateName = orgTpl.name;
        holidays = orgTpl.holidays;
      }
    }

    const sortedHolidays = [...holidays].sort((a, b) => (String(a.date) > String(b.date) ? 1 : -1));

    return res.json({
      success: true,
      templateName,
      holidays: sortedHolidays
    });
  } catch (e) {
    console.error('Failed to load my holidays:', e);
    return res.status(500).json({ success: false, message: 'Failed to load holidays' });
  }
});

// STAFF: claim encashment
router.post('/encash/claim', requireRole(['staff', 'admin', 'superadmin']), async (req, res) => {
  try {
    const { categoryKey, days, monthKey } = req.body || {};
    if (!categoryKey || !days || !monthKey) {
      return res.status(400).json({ success: false, message: 'categoryKey, days and monthKey (YYYY-MM) are required' });
    }

    // Check if enough balance exists
    const balanceInfo = await getEffectiveLeaveBalance(req.user.id, categoryKey, formatDate(new Date()));
    if (!balanceInfo) return res.status(400).json({ success: false, message: 'Invalid leave category or no active template' });

    if (balanceInfo.remaining < Number(days)) {
      return res.status(400).json({ success: false, message: 'Insufficient leave balance for encashment' });
    }

    const claim = await LeaveEncashment.create({
      userId: req.user.id,
      orgAccountId: req.tenantOrgAccountId,
      categoryKey: categoryKey.toLowerCase(),
      days,
      monthKey,
      status: 'PENDING'
    });

    return res.json({ success: true, claim });
  } catch (e) {
    console.error(e);
    return res.status(500).json({ success: false, message: 'Failed to submit encashment claim' });
  }
});

// STAFF: list my own encashment claims
router.get('/encash/claims/me', requireRole(['staff', 'admin', 'superadmin']), async (req, res) => {
  try {
    const claims = await LeaveEncashment.findAll({
      where: { userId: req.user.id, orgAccountId: req.tenantOrgAccountId },
      order: [['createdAt', 'DESC']]
    });
    return res.json({ success: true, claims });
  } catch (e) {
    return res.status(500).json({ success: false, message: 'Failed to load your encashment claims' });
  }
});

// ADMIN/STAFF BADGE: list encashment claims
router.get('/encash/claims', requireLeaveAccess(['leave_tab', 'leave_encashment_tab']), async (req, res) => {
  try {
    const where = { orgAccountId: req.tenantOrgAccountId };

    const claims = await LeaveEncashment.findAll({
      where,
      include: [{ model: User, as: 'user', attributes: ['id', 'phone'], include: [{ model: StaffProfile, as: 'profile', attributes: ['name', 'staffId'] }] }],
      order: [['createdAt', 'DESC']]
    });

    return res.json({ success: true, claims });
  } catch (e) {
    return res.status(500).json({ success: false, message: 'Failed to load encashment claims' });
  }
});

// ADMIN/STAFF BADGE: Review encashment claim
router.post('/encash/review', requireLeaveAccess(['leave_tab', 'leave_encashment_tab']), async (req, res) => {
  try {
    const { id, status, reviewNote } = req.body || {};
    if (!id || !['APPROVED', 'REJECTED'].includes(status)) {
      return res.status(400).json({ success: false, message: 'id and status (APPROVED/REJECTED) are required' });
    }

    const claim = await LeaveEncashment.findOne({ where: { id, orgAccountId: req.tenantOrgAccountId } });
    if (!claim) return res.status(404).json({ success: false, message: 'Claim not found' });

    if (claim.status !== 'PENDING') return res.status(400).json({ success: false, message: 'Claim already processed' });

    if (status === 'REJECTED') {
      await claim.update({ status: 'REJECTED', reviewedBy: req.user.id, reviewedAt: new Date(), reviewNote });
      return res.json({ success: true, claim });
    }

    // Process Approval: Deduct from LeaveBalance for target month
    let evalDate = formatDate(new Date());
    if (claim.monthKey && /^\d{4}-\d{2}$/.test(claim.monthKey)) {
      evalDate = `${claim.monthKey}-28`;
    }

    const balanceInfo = await getEffectiveLeaveBalance(claim.userId, claim.categoryKey, evalDate);
    if (!balanceInfo || balanceInfo.remaining < Number(claim.days)) {
      return res.status(400).json({ success: false, message: 'Insufficient leave balance at time of approval' });
    }

    // Update balance
    let lb = balanceInfo.lb;
    const daysToEncash = Number(claim.days);

    if (lb) {
      const encashed = Number(lb.encashed || 0) + daysToEncash;
      const remaining = Number(lb.remaining || 0) - daysToEncash;
      await lb.update({ encashed, remaining });
    } else {
      // Create balance row if missing
      lb = await LeaveBalance.create({
        userId: claim.userId,
        categoryKey: claim.categoryKey.toLowerCase(),
        cycleStart: balanceInfo.start,
        cycleEnd: balanceInfo.end,
        allocated: balanceInfo.total,
        used: balanceInfo.used,
        encashed: daysToEncash,
        remaining: balanceInfo.remaining - daysToEncash,
        orgAccountId: req.tenantOrgAccountId
      });
    }

    await claim.update({
      status: 'APPROVED',
      reviewedBy: req.user.id,
      reviewedAt: new Date(),
      reviewNote
    });

    return res.json({ success: true, claim });
  } catch (e) {
    console.error(e);
    return res.status(500).json({ success: false, message: 'Failed to process encashment claim' });
  }
});

// ADMIN/STAFF: Check live remaining leave balance for encashment
router.get('/encash/balance-check', async (req, res) => {
  try {
    const { userId, categoryKey, monthKey } = req.query || {};
    const targetUserId = userId || req.user?.id;
    if (!targetUserId || !categoryKey) {
      return res.status(400).json({ success: false, message: 'userId and categoryKey are required' });
    }

    let evalDate = formatDate(new Date());
    if (monthKey && /^\d{4}-\d{2}$/.test(monthKey)) {
      evalDate = `${monthKey}-28`;
    }

    const balanceInfo = await getEffectiveLeaveBalance(targetUserId, categoryKey, evalDate);
    return res.json({
      success: true,
      balanceInfo,
      remaining: balanceInfo ? Number(balanceInfo.remaining || 0) : 0
    });
  } catch (e) {
    console.error("Balance check error:", e);
    return res.status(500).json({ success: false, message: 'Failed to check leave balance' });
  }
});

// ADMIN/STAFF BADGE: Directly create & process Leave Encashment claim for any staff
router.post('/encash/admin-create', requireLeaveAccess(['leave_tab', 'leave_encashment_tab']), async (req, res) => {
  try {
    const { userId, categoryKey, days, monthKey, status = 'APPROVED', reviewNote } = req.body || {};
    if (!userId || !categoryKey || !days || !monthKey) {
      return res.status(400).json({ success: false, message: 'userId, categoryKey, days, and monthKey (YYYY-MM) are required' });
    }

    const encashDays = Number(days);
    if (isNaN(encashDays) || encashDays <= 0) {
      return res.status(400).json({ success: false, message: 'Invalid days value' });
    }

    let evalDate = formatDate(new Date());
    if (monthKey && /^\d{4}-\d{2}$/.test(monthKey)) {
      evalDate = `${monthKey}-28`;
    }

    // Check balance
    const balanceInfo = await getEffectiveLeaveBalance(userId, categoryKey, evalDate);
    if (!balanceInfo || balanceInfo.remaining < encashDays) {
      const avail = balanceInfo ? Number(balanceInfo.remaining || 0) : 0;
      return res.status(400).json({
        success: false,
        message: `Insufficient leave balance. Available: ${avail} day(s), requested: ${encashDays} day(s)`
      });
    }

    const claimStatus = status === 'PENDING' ? 'PENDING' : 'APPROVED';

    const claim = await LeaveEncashment.create({
      userId,
      orgAccountId: req.tenantOrgAccountId,
      categoryKey: categoryKey.toLowerCase(),
      days: encashDays,
      monthKey,
      status: claimStatus,
      reviewedBy: claimStatus === 'APPROVED' ? req.user.id : null,
      reviewedAt: claimStatus === 'APPROVED' ? new Date() : null,
      reviewNote: reviewNote || 'Created by Admin'
    });

    if (claimStatus === 'APPROVED') {
      let lb = balanceInfo.lb;
      if (lb) {
        const encashed = Number(lb.encashed || 0) + encashDays;
        const remaining = Number(lb.remaining || 0) - encashDays;
        await lb.update({ encashed, remaining });
      } else {
        await LeaveBalance.create({
          userId,
          categoryKey: categoryKey.toLowerCase(),
          cycleStart: balanceInfo.start,
          cycleEnd: balanceInfo.end,
          allocated: balanceInfo.total,
          used: balanceInfo.used,
          encashed: encashDays,
          remaining: balanceInfo.remaining - encashDays,
          orgAccountId: req.tenantOrgAccountId
        });
      }
    }

    return res.json({ success: true, claim });
  } catch (e) {
    console.error("Admin create encashment error:", e);
    return res.status(500).json({ success: false, message: 'Failed to create encashment claim' });
  }
});

// ADMIN/STAFF BADGE: Delete leave encashment claim and restore balance if approved
router.delete('/encash/claims/:id', requireLeaveAccess(['leave_tab', 'leave_encashment_tab']), async (req, res) => {
  try {
    const id = String(req.params.id);
    const claim = await LeaveEncashment.findOne({ where: { id, orgAccountId: req.tenantOrgAccountId } });
    if (!claim) {
      return res.status(404).json({ success: false, message: 'Encashment claim not found' });
    }

    if (claim.status === 'APPROVED') {
      let evalDate = formatDate(new Date());
      if (claim.monthKey && /^\d{4}-\d{2}$/.test(claim.monthKey)) {
        evalDate = `${claim.monthKey}-28`;
      }

      const balanceInfo = await getEffectiveLeaveBalance(claim.userId, claim.categoryKey, evalDate);
      if (balanceInfo && balanceInfo.lb) {
        const lb = balanceInfo.lb;
        const daysToRestore = Number(claim.days || 0);
        const newEncashed = Math.max(0, Number(lb.encashed || 0) - daysToRestore);
        const newRemaining = Number(lb.remaining || 0) + daysToRestore;
        await lb.update({ encashed: newEncashed, remaining: newRemaining });
      }
    }

    await claim.destroy();
    return res.json({ success: true, message: 'Leave encashment claim deleted and balance restored' });
  } catch (e) {
    console.error('Failed to delete encashment claim:', e);
    return res.status(500).json({ success: false, message: 'Failed to delete encashment claim' });
  }
});

module.exports = router;
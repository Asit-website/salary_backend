const { formatDate } = require('../utils/dateUtils');
const express = require('express');
const { Op } = require('sequelize');
const puppeteer = require('puppeteer');
const dayjs = require('dayjs');

const { User, StaffProfile, Attendance, LeaveRequest, AppSetting, AttendanceTemplate, StaffAttendanceAssignment, StaffShiftAssignment, ShiftTemplate, StaffHolidayAssignment, HolidayTemplate, HolidayDate, StaffGeofenceAssignment, GeofenceTemplate, GeofenceSite, LocationPing, DeviceInfo, WeeklyOffTemplate, StaffWeeklyOffAssignment, AttendanceAutomationRule, OrgAccount, StaffRoster, StaffLatePunchInAssignment, LatePunchInRule, OrgAddonSetting, AttendancePunch, AttendanceRegularization, OutdoorDutyRequest } = require('../models');
const { authRequired } = require('../middleware/auth');
const { requireRole } = require('../middleware/roles');
const { tenantEnforce } = require('../middleware/tenant');
const { upload } = require('../upload');
const earlyOvertimeService = require('../services/earlyOvertimeService');
const latePunchInService = require('../services/latePunchInService');
const holidayWorkPayService = require('../services/holidayWorkPayService');
const { formatDate: isoDate, todayKey } = require('../utils/dateUtils');
const shiftService = require('../services/shiftService');
const { logAudit } = require('../utils/auditLogger');

const router = express.Router();

router.use(authRequired);
router.use(tenantEnforce);
router.use(requireRole(['staff', 'admin', 'superadmin']));
router.use(async (req, res, next) => {
  if (req.user && !req.user.orgAccountId) {
    req.user.orgAccountId = req.tenantOrgAccountId || (await User.findByPk(req.user.id))?.orgAccountId;
  }
  next();
});

async function isMultiPunchEnabled(orgAccountId) {
  try {
    if (!orgAccountId) return false;
    const addon = await OrgAddonSetting.findOne({ where: { orgAccountId } });
    return !!addon?.enableMultiplePunches;
  } catch (_) {
    return false;
  }
}



async function hasApprovedLeave(userId, dateKey) {
  try {
    const row = await LeaveRequest.findOne({
      where: {
        userId,
        status: 'APPROVED',
        startDate: { [Op.lte]: dateKey },
        endDate: { [Op.gte]: dateKey },
      },
      order: [['id', 'DESC']],
    });
    return !!row;
  } catch (_) { return false; }
}

async function getAssignedGeofenceSites(userId, dateKey) {
  try {
    const where = { userId };
    if (dateKey) where.effectiveFrom = { [Op.lte]: dateKey };
    const asg = await StaffGeofenceAssignment.findOne({ where, order: [['effectiveFrom', 'DESC']], include: [{ model: GeofenceTemplate, as: 'template', include: [{ model: GeofenceSite, as: 'sites' }] }] });
    if (!asg || asg.active === false || !asg.template || asg.template.active === false) return [];
    if (dateKey && asg.effectiveTo && String(asg.effectiveTo) < String(dateKey)) return [];
    const sites = Array.isArray(asg.template.sites) ? asg.template.sites : [];
    return sites.filter(s => s && s.active !== false);
  } catch (_) { return []; }
}

function haversineMeters(lat1, lon1, lat2, lon2) {
  const toRad = (d) => (d * Math.PI) / 180;
  const R = 6371000;
  const dLat = toRad(lat2 - lat1);
  const dLon = toRad(lon2 - lon1);
  const a = Math.sin(dLat / 2) ** 2 + Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLon / 2) ** 2;
  const c = 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
  return R * c;
}

async function validateAssignedGeofence(userId, dateKey, lat, lng) {
  const assignedSites = await getAssignedGeofenceSites(userId, dateKey);
  if (!assignedSites.length) {
    return { ok: true, assigned: false };
  }

  if (!Number.isFinite(lat) || !Number.isFinite(lng)) {
    return {
      ok: false,
      status: 400,
      message: 'Location is required for punch because geofence is assigned',
    };
  }

  let nearest = null;
  for (const site of assignedSites) {
    const siteLat = Number(site.latitude);
    const siteLng = Number(site.longitude);
    const siteRadius = Number(site.radiusMeters || 0);
    if (!Number.isFinite(siteLat) || !Number.isFinite(siteLng) || !Number.isFinite(siteRadius) || siteRadius <= 0) {
      continue;
    }
    const dist = haversineMeters(lat, lng, siteLat, siteLng);
    if (!nearest || dist < nearest.distanceMeters) {
      nearest = { distanceMeters: dist, radiusMeters: siteRadius, siteName: site.name || null };
    }
    if (dist <= siteRadius) {
      return { ok: true, assigned: true, within: true };
    }
  }

  return {
    ok: false,
    status: 403,
    message: nearest
      ? `Outside assigned geofence. You are ${Math.round(nearest.distanceMeters)}m away from ${nearest.siteName || 'assigned site'} (allowed radius ${Math.round(nearest.radiusMeters)}m).`
      : 'Outside assigned geofence radius. Punch-in/out allowed only within assigned site radius.',
    nearest,
  };
}

function diffSeconds(a, b) {
  if (!a || !b) return 0;
  return Math.max(0, Math.floor((b.getTime() - a.getTime()) / 1000));
}

async function getMobilePunchRestriction(userId, orgAccountId) {
  let globalRestricted = false;
  const orgConfigRow = await AppSetting.findOne({ where: { key: 'org_config', orgAccountId } });
  if (orgConfigRow?.value) {
    try {
      const config = JSON.parse(orgConfigRow.value);
      globalRestricted = !!config.mobilePunchRestricted;
    } catch (_) { }
  }

  const user = await User.findOne({
    where: { id: userId, orgAccountId },
    attributes: ['id', 'mobilePunchEnabled'],
  });
  const individualRestricted = user?.mobilePunchEnabled === false;

  return {
    restricted: globalRestricted || individualRestricted,
    globalRestricted,
    individualRestricted,
    message: globalRestricted
      ? 'Mobile punch is currently restricted for your organization. Please use the office biometric device.'
      : 'Mobile punch is disabled for your account. Please use the office biometric device.',
  };
}

async function getQrPunchRestriction(userId, orgAccountId) {
  let globalRestricted = false;
  const orgConfigRow = await AppSetting.findOne({ where: { key: 'org_config', orgAccountId } });
  if (orgConfigRow?.value) {
    try {
      const config = JSON.parse(orgConfigRow.value);
      globalRestricted = !!config.qrPunchRestricted;
    } catch (_) { }
  }

  const user = await User.findOne({
    where: { id: userId, orgAccountId },
    attributes: ['id', 'qrPunchEnabled'],
  });
  const individualRestricted = user?.qrPunchEnabled === false;

  return {
    restricted: globalRestricted || individualRestricted,
    globalRestricted,
    individualRestricted,
    message: 'This feature is disabled for you by your organization',
  };
}

async function enforceMobilePunchAllowed(req, res) {
  const access = await getMobilePunchRestriction(req.user.id, req.user.orgAccountId);
  if (access.restricted) {
    res.status(403).json({ success: false, message: access.message });
    return false;
  }
  return true;
}

function parseMonth(monthStr) {
  const m = String(monthStr || '').trim();
  if (!/^\d{4}-\d{2}$/.test(m)) return null;
  const [y, mo] = m.split('-').map((x) => Number(x));
  if (!y || !mo || mo < 1 || mo > 12) return null;
  return { y, mo };
}



function addDays(d, n) {
  const x = new Date(d.getFullYear(), d.getMonth(), d.getDate() + n);
  return x;
}

function toHhMmSs(date) {
  const h = String(date.getHours()).padStart(2, '0');
  const m = String(date.getMinutes()).padStart(2, '0');
  const s = String(date.getSeconds()).padStart(2, '0');
  return `${h}:${m}:${s}`;
}

function getMonthWeekNumber(d) {
  const day = d.getDate();
  return Math.floor((day - 1) / 7) + 1; // 1..5
}

function normalizeWeeklyOffWeeks(input) {
  if (input === 'all') return 'all';
  if (Array.isArray(input)) {
    const lowered = input.map(v => String(v).toLowerCase());
    if (lowered.includes('all') || lowered.includes('0')) return 'all';
    const nums = Array.from(new Set(input.map(v => Number(v)).filter(n => Number.isFinite(n) && n >= 1 && n <= 5)));
    return nums;
  }
  const single = String(input ?? '').toLowerCase();
  if (single === 'all' || single === '0') return 'all';
  const n = Number(input);
  if (Number.isFinite(n) && n >= 1 && n <= 5) return [n];
  return [];
}

function isWeeklyOffForDate(configArray, jsDate) {
  try {
    let config = configArray;
    // Robust mult-stage parsing for potentially multi-stringified JSON
    while (typeof config === 'string' && config.trim().startsWith('[')) {
      try {
        const p = JSON.parse(config);
        if (p === config) break;
        config = p;
      } catch (e) { break; }
    }
    if (!Array.isArray(config)) return false;

    const dow = jsDate.getDay(); // 0=Sun
    const wk = getMonthWeekNumber(jsDate);

    for (const cfg of config) {
      if (cfg && Number(cfg.day) === dow) {
        const weeks = normalizeWeeklyOffWeeks(cfg.weeks);
        if (weeks === 'all') return true;
        if (Array.isArray(weeks) && weeks.includes(wk)) return true;
      }
    }
    return false;
  } catch (_) { return false; }
}

function cmpTime(a, b) {
  // compare "HH:MM:SS" strings lexicographically
  return String(a).localeCompare(String(b));
}

// Removed local getEffectiveShiftTemplate in favor of centralized shiftService

async function getEffectiveTemplate(userId) {
  try {
    const asg = await StaffAttendanceAssignment.findOne({ where: { userId } });
    if (!asg) return null;
    const tpl = await AttendanceTemplate.findByPk(asg.attendanceTemplateId);
    return tpl || null;
  } catch (_) { return null; }
}

async function getAssignedHolidayTemplate(userId, dateKey) {
  try {
    const where = { userId };
    if (dateKey) {
      where.effectiveFrom = { [Op.lte]: dateKey };
    }
    const asg = await StaffHolidayAssignment.findOne({ where, order: [['effectiveFrom', 'DESC']] });
    if (!asg) return null;
    if (dateKey && asg.effectiveTo && String(asg.effectiveTo) < String(dateKey)) return null;
    const tpl = await HolidayTemplate.findByPk(asg.holidayTemplateId, { include: [{ model: HolidayDate, as: 'holidays' }] });
    return tpl || null;
  } catch (_) { return null; }
}

async function isPaidHoliday(userId, dateKey) {
  try {
    const rosterEntry = await StaffRoster.findOne({ where: { userId, date: dateKey } });
    if (rosterEntry?.status === 'HOLIDAY') return true;

    const tpl = await getAssignedHolidayTemplate(userId, dateKey);
    if (!tpl) return false;
    const list = Array.isArray(tpl.holidays) ? tpl.holidays : [];
    return list.some(h => h && h.active !== false && String(h.date) === String(dateKey));
  } catch (_) { return false; }
}

async function isWeeklyOff(userId, dateKey) {
  try {
    const rosterEntry = await StaffRoster.findOne({ where: { userId, date: dateKey } });
    if (rosterEntry?.status === 'WEEKLY_OFF') return true;

    const woAsg = await StaffWeeklyOffAssignment.findOne({
      where: { userId, effectiveFrom: { [Op.lte]: dateKey } },
      order: [['effectiveFrom', 'DESC']]
    });
    if (!woAsg) return false;
    const wTpl = await WeeklyOffTemplate.findByPk(woAsg.weeklyOffTemplateId || woAsg.weekly_off_template_id);
    if (!wTpl) return false;
    let raw = wTpl.config;
    while (typeof raw === 'string' && raw.trim().startsWith('[')) {
      try { raw = JSON.parse(raw); } catch (_) { break; }
    }
    const woConfig = Array.isArray(raw) ? raw : [];
    return isWeeklyOffForDate(woConfig, new Date(dateKey));
  } catch (_) { return false; }
}

async function getRequiredWorkSecondsFor(userId, dateKey) {
  try {
    // If a shift is assigned, prefer its requirements
    if (userId) {
      const tpl = await shiftService.getEffectiveShiftTemplate(userId, dateKey || todayKey());
      if (tpl) {
        if (tpl.shiftType === 'open' && Number.isFinite(Number(tpl.workMinutes))) {
          const mins = Number(tpl.workMinutes) || 0;
          if (mins > 0) return mins * 60;
        }
        if ((tpl.shiftType === 'fixed' || tpl.shiftType === 'rotational') && tpl.startTime && tpl.endTime) {
          // compute duration in minutes; ignore overnight wrap for simplicity
          const [sh, sm] = String(tpl.startTime).split(':').map(Number);
          const [eh, em] = String(tpl.endTime).split(':').map(Number);
          const startM = sh * 60 + sm;
          const endM = eh * 60 + em;
          let diff = endM - startM;
          if (diff < 0) diff += 24 * 60; // handle overnight
          const buf = Number(tpl.bufferMinutes || 0);
          const mins = Math.max(0, diff - (Number.isFinite(buf) ? buf : 0));
          if (mins > 0) return mins * 60;
        }
      }
    }
    const s = await AppSetting.findOne({ where: { key: 'required_work_hours' } });
    const hours = Number(s?.value || 8);
    if (!Number.isFinite(hours) || hours <= 0) return 8 * 60 * 60;
    return Math.round(hours * 60 * 60);
  } catch (e) {
    return 8 * 60 * 60;
  }
}

// Compute effective working seconds based on template rule
function computeEffectiveWorkingSeconds({ totalWorkSeconds, actualBreakSeconds, requiredWorkSeconds, maxBreakMinutes, effectiveHoursRule }) {
  const maxBreakSeconds = (Number(maxBreakMinutes) || 0) * 60;
  const paidBreakSeconds = Math.max(0, Math.min(actualBreakSeconds || 0, maxBreakSeconds));

  switch (effectiveHoursRule) {
    case 'total_time':
      // No deductions
      return Math.max(0, totalWorkSeconds);
    case 'deduct_overtime':
      // Cap at required work seconds (ignore overtime)
      return Math.max(0, Math.min(totalWorkSeconds, requiredWorkSeconds));
    case 'deduct_all_breaks':
      // Deduct all breaks
      return Math.max(0, totalWorkSeconds - (actualBreakSeconds || 0));
    case 'deduct_overtime_and_paid_breaks':
      // Cap and deduct paid (allowed) breaks
      return Math.max(0, Math.min(totalWorkSeconds - paidBreakSeconds, requiredWorkSeconds));
    default:
      // Default: deduct only excess breaks beyond the allowed max
      const deductibleBreakSeconds = Math.max(0, (actualBreakSeconds || 0) - maxBreakSeconds);
      return Math.max(0, totalWorkSeconds - deductibleBreakSeconds);
  }
}

function deriveDevicePayload(req) {
  const body = req.body || {};
  const ua = String(req.headers['user-agent'] || '').trim();
  const rawDeviceId = body.deviceId || req.headers['x-device-id'] || ua || `${req.user?.id || 'staff'}-unknown`;
  const source = String(body.source || '').toLowerCase();
  return {
    deviceId: String(rawDeviceId).slice(0, 128),
    brand: body.deviceBrand || req.headers['x-device-brand'] || null,
    model: body.deviceModel || req.headers['x-device-model'] || null,
    platform: body.platform || req.headers['x-platform'] || (source.includes('web') ? 'web' : 'mobile'),
    osVersion: body.osVersion || req.headers['x-os-version'] || null,
    appVersion: body.appVersion || req.headers['x-app-version'] || null,
    userAgent: ua ? ua.slice(0, 255) : null,
  };
}

async function touchDeviceInfo(req) {
  try {
    const orgAccountId = Number(req.user?.orgAccountId || req.tenantOrgAccountId || 0);
    if (!orgAccountId || !req.user?.id) return;
    const payload = deriveDevicePayload(req);
    if (!payload.deviceId) return;

    const existing = await DeviceInfo.findOne({
      where: {
        orgAccountId,
        userId: req.user.id,
        deviceId: payload.deviceId,
      },
    });

    const next = {
      ...payload,
      lastSeenAt: new Date(),
      isActive: true,
    };

    if (existing) {
      await existing.update(next);
    } else {
      await DeviceInfo.create({
        orgAccountId,
        userId: req.user.id,
        ...next,
      });
    }
  } catch (_) {
    // Device capture is best-effort and must not block attendance flow.
  }
}

router.get('/status', async (req, res) => {
  const key = typeof req.query.date === 'string' && req.query.date.trim() ? String(req.query.date).trim() : todayKey();
  const userId = req.user.id;
  let effectiveKey = key;
  let record = await Attendance.findOne({ where: { userId, date: key } });

  // Night Shift Look-back: If no record for today and checking "today", check yesterday for an open night shift
  if (!record && key === todayKey()) {
    const yesterday = isoDate(addDays(new Date(), -1));
    const prevRecord = await Attendance.findOne({ where: { userId, date: yesterday, punchedOutAt: null } });
    if (prevRecord) {
      const prevShift = await shiftService.getEffectiveShiftTemplate(userId, yesterday);
      if (prevShift && prevShift.startTime && prevShift.endTime) {
        const [sh] = prevShift.startTime.split(':').map(Number);
        const [eh] = prevShift.endTime.split(':').map(Number);
        if (sh > eh || (sh === eh && prevShift.startTime > prevShift.endTime)) { // Basic overnight check
          record = prevRecord;
          effectiveKey = yesterday;
        }
      }
    }
  }

  // Parallelize independent DB queries for blazing fast response
  const [
    REQUIRED_WORK_SECONDS,
    maxBreakSetting,
    tpl,
    assignedShift,
    mobilePunchAccess,
    qrPunchAccess,
    multiPunchActive,
    zonesRow,
    isApprovedLeave,
    isHoliday,
    woAsg,
    rosterEntry
  ] = await Promise.all([
    getRequiredWorkSecondsFor(userId, effectiveKey),
    AppSetting.findOne({ where: { key: 'MAX_BREAK_DURATION' } }),
    getEffectiveTemplate(userId),
    shiftService.getEffectiveShiftTemplate(userId, effectiveKey),
    getMobilePunchRestriction(userId, req.user.orgAccountId),
    getQrPunchRestriction(userId, req.user.orgAccountId),
    isMultiPunchEnabled(req.user.orgAccountId),
    AppSetting.findOne({ where: { key: 'qr_attendance_zones', orgAccountId: req.user.orgAccountId } }).catch(() => null),
    hasApprovedLeave(userId, effectiveKey),
    isPaidHoliday(userId, effectiveKey),
    StaffWeeklyOffAssignment.findOne({
      where: { userId, effectiveFrom: { [Op.lte]: effectiveKey } },
      order: [['effectiveFrom', 'DESC']]
    }),
    StaffRoster.findOne({ where: { userId, date: effectiveKey } })
  ]);

  const maxBreakMinutes = maxBreakSetting ? parseInt(maxBreakSetting.value) : 0;
  const effectiveHoursRule = tpl ? (tpl.effectiveHoursRule ?? tpl.effective_hours_rule ?? null) : null;
  const mobilePunchRestricted = mobilePunchAccess?.restricted ?? false;
  const qrPunchRestricted = qrPunchAccess?.restricted ?? false;

  let parsedShiftSlots = [];
  if (assignedShift?.timeSlots) {
    try { parsedShiftSlots = Array.isArray(assignedShift.timeSlots) ? assignedShift.timeSlots : JSON.parse(assignedShift.timeSlots); } catch (_) { parsedShiftSlots = []; }
  } else if (assignedShift?.time_slots) {
    try { parsedShiftSlots = Array.isArray(assignedShift.time_slots) ? assignedShift.time_slots : JSON.parse(assignedShift.time_slots); } catch (_) { parsedShiftSlots = []; }
  }
  const isMultiSlotShift = (assignedShift?.enableMultipleShifts === true || parsedShiftSlots.length > 1);
  const effectiveMultiPunch = multiPunchActive || isMultiSlotShift;

  let activePunch = null;
  let todayPunches = [];
  if (effectiveMultiPunch) {
    const [ap, tp] = await Promise.all([
      AttendancePunch.findOne({ where: { userId, date: effectiveKey, status: 'ACTIVE' } }),
      AttendancePunch.findAll({ where: { userId, date: effectiveKey }, order: [['punchNumber', 'ASC']] })
    ]);
    activePunch = ap;
    todayPunches = tp;
  }

  // Verify staff QR zone assignment
  let isQrZoneAssigned = true;
  try {
    if (zonesRow) {
      const zones = JSON.parse(zonesRow.value);
      const activeZones = zones.filter(z => z.active !== false);
      if (activeZones.length > 0) {
        const canPunchAny = activeZones.some(z => {
          const isDefaultWithoutAssignments = z.id === 'zone_default' && (!z.assignedUserIds || z.assignedUserIds.length === 0);
          if (isDefaultWithoutAssignments) return true;
          return Array.isArray(z.assignedUserIds) && z.assignedUserIds.map(Number).includes(Number(userId));
        });
        isQrZoneAssigned = canPunchAny;
      }
    }
  } catch (_) {
    isQrZoneAssigned = true;
  }

  const now = new Date();

  // Weekly Off Check
  let isWO = false;
  if (woAsg) {
    const wTpl = await WeeklyOffTemplate.findByPk(woAsg.weeklyOffTemplateId || woAsg.weekly_off_template_id);
    let raw = wTpl?.config;
    while (typeof raw === 'string' && raw.trim().startsWith('[')) {
      try { raw = JSON.parse(raw); } catch (_) { break; }
    }
    const woConfig = Array.isArray(raw) ? raw : [];
    isWO = isWeeklyOffForDate(woConfig, new Date(effectiveKey));
  }

  // 0. Roster override check
  const isRosterWO = rosterEntry?.status === 'WEEKLY_OFF';
  const isRosterHoliday = rosterEntry?.status === 'HOLIDAY';

  const assignedShiftPayload = assignedShift ? {
    id: assignedShift.id, name: assignedShift.name, shiftType: assignedShift.shiftType,
    startTime: assignedShift.startTime, endTime: assignedShift.endTime,
    workMinutes: assignedShift.workMinutes, bufferMinutes: assignedShift.bufferMinutes,
    earliestPunchInTime: assignedShift.earliestPunchInTime, latestPunchOutTime: assignedShift.latestPunchOutTime,
    minPunchOutAfterMinutes: assignedShift.minPunchOutAfterMinutes, maxPunchOutAfterMinutes: assignedShift.maxPunchOutAfterMinutes,
  } : null;

  // Default behaviors when no record exists
  if (!record) {
    if (isRosterHoliday || isHoliday) {
      return res.json({
        success: true,
        status: {
          date: effectiveKey, punchedInAt: null, punchedOutAt: null, punchInPhotoUrl: null, punchOutPhotoUrl: null,
          isOnBreak: false, breakStartedAt: null, breakSeconds: 0, workingSeconds: 0, overtimeSeconds: 0,
          requiredWorkSeconds: REQUIRED_WORK_SECONDS, dayStatus: 'HOLIDAY', mobilePunchRestricted, qrPunchRestricted, isQrZoneAssigned,
          assignedShift: assignedShiftPayload,
        },
      });
    }
    if (isRosterWO || isWO) {
      return res.json({
        success: true,
        status: {
          date: effectiveKey, punchedInAt: null, punchedOutAt: null, punchInPhotoUrl: null, punchOutPhotoUrl: null,
          isOnBreak: false, breakStartedAt: null, breakSeconds: 0, workingSeconds: 0, overtimeSeconds: 0,
          requiredWorkSeconds: REQUIRED_WORK_SECONDS, dayStatus: 'WEEKLY_OFF', mobilePunchRestricted, qrPunchRestricted, isQrZoneAssigned,
          assignedShift: assignedShiftPayload,
        },
      });
    }
    if (isApprovedLeave) {
      return res.json({
        success: true,
        status: {
          date: effectiveKey, punchedInAt: null, punchedOutAt: null, punchInPhotoUrl: null, punchOutPhotoUrl: null,
          isOnBreak: false, breakStartedAt: null, breakSeconds: 0, workingSeconds: 0, overtimeSeconds: 0,
          requiredWorkSeconds: REQUIRED_WORK_SECONDS, dayStatus: 'LEAVE', mobilePunchRestricted, qrPunchRestricted, isQrZoneAssigned,
          assignedShift: assignedShiftPayload,
        },
      });
    }
  }

  const punchedInAt = record?.punchedInAt ? new Date(record.punchedInAt) : null;
  const punchedOutAt = record?.punchedOutAt ? new Date(record.punchedOutAt) : null;

  const breakStartedAt = record?.breakStartedAt ? new Date(record.breakStartedAt) : null;
  const breakBase = Number(record?.breakTotalSeconds || 0);
  const breakRunning = record?.isOnBreak ? diffSeconds(breakStartedAt, now) : 0;
  const breakSeconds = breakBase + breakRunning;

  // If admin marked Leave explicitly on this date, reflect immediately
  if (record && (Number(record.breakTotalSeconds) === -1 || String(record.status || '').toLowerCase() === 'leave')) {
    return res.json({
      success: true,
      status: {
        date: key, punchedInAt: null, punchedOutAt: null, punchInPhotoUrl: null, punchOutPhotoUrl: null,
        isOnBreak: false, breakStartedAt: null, breakSeconds: 0, workingSeconds: 0, overtimeSeconds: 0,
        requiredWorkSeconds: REQUIRED_WORK_SECONDS, dayStatus: 'LEAVE', mobilePunchRestricted, qrPunchRestricted, isQrZoneAssigned,
      },
    });
  }

  const workEnd = punchedOutAt || (record?.isOnBreak ? breakStartedAt : now);
  const totalWorkSeconds = punchedInAt && workEnd ? Math.max(0, diffSeconds(punchedInAt, workEnd)) : 0;
  const workSeconds = computeEffectiveWorkingSeconds({
    totalWorkSeconds,
    actualBreakSeconds: breakSeconds,
    requiredWorkSeconds: REQUIRED_WORK_SECONDS,
    maxBreakMinutes,
    effectiveHoursRule,
  });

  let overtimeSeconds = 0;
  let overtimeAmount = 0;

  const { calculateOvertime } = require('../services/overtimeService');
  const orgAccount = await OrgAccount.findByPk(req.user.orgAccountId);

  if (record?.punchedInAt) {
    const daysInMonth = new Date(now.getFullYear(), now.getMonth() + 1, 0).getDate();
    const otData = await calculateOvertime({ ...record.toJSON(), totalWorkHours: workSeconds / 3600 }, orgAccount, daysInMonth);
    overtimeSeconds = (otData.overtimeMinutes || 0) * 60;
    overtimeAmount = otData.overtimeAmount || 0;
  } else {
    // If no record, we no longer do basic shift-level OT fallback.
    overtimeSeconds = 0;
  }

  // Use the stored status from database if available, otherwise calculate
  let dayStatus = record?.status?.toUpperCase() || (isWO ? 'WEEKLY_OFF' : (isHoliday ? 'HOLIDAY' : 'ABSENT'));

  // If no stored status but user has punched in, calculate based on work hours and shift rules
  if (!record?.status && record?.punchedInAt) {
    const totalWorkMinutes = Math.floor(workSeconds / 60);
    if (assignedShift) {
      let effectiveHalfDayMins = totalWorkMinutes;
      if (assignedShift.calculateHalfDayFromShiftStart && assignedShift.startTime && record.punchedInAt && record.punchedOutAt) {
        try {
          const [sh, sm] = assignedShift.startTime.split(':').map(Number);
          const shiftStartMs = dayjs(record.date || record.punchedInAt).hour(sh).minute(sm).second(0).valueOf();
          const inMs = new Date(record.punchedInAt).getTime();
          const outMs = new Date(record.punchedOutAt).getTime();
          if (inMs > shiftStartMs) {
            const spanMinutes = Math.max(0, Math.floor((outMs - shiftStartMs) / 60000));
            const breakMins = Math.floor((record.breakTotalSeconds || 0) / 60);
            effectiveHalfDayMins = Math.max(0, spanMinutes - breakMins);
          }
        } catch (_) {}
      }
      if (Number.isFinite(Number(assignedShift.halfDayThresholdMinutes)) && effectiveHalfDayMins < assignedShift.halfDayThresholdMinutes) {
        dayStatus = !record.punchedOutAt ? 'PRESENT' : 'HALF_DAY';
      } else {
        dayStatus = 'PRESENT';
      }
    } else {
      // Fallback if no shift assigned: Any work counts as PRESENT
      dayStatus = 'PRESENT';
    }
  }

  // If admin marked half-day explicitly via sentinel, force HALF_DAY
  if (record && Number(record.breakTotalSeconds) === -2) {
    dayStatus = 'HALF_DAY';
  }

  // Late check for the current day
  let isLate = false;
  try {
    const penaltyRule = await AttendanceAutomationRule.findOne({
      where: { key: 'late_punchin_penalty', orgAccountId: req.user.orgAccountId, active: true }
    });
    if (penaltyRule && punchedInAt && assignedShift?.startTime) {
      let config = penaltyRule.config;
      if (typeof config === 'string') {
        try { config = JSON.parse(config); } catch (e) {
          try { config = JSON.parse(JSON.parse(config)); } catch (__) { config = {}; }
        }
      }

      let tiers = [];
      if (Array.isArray(config.tiers) && config.tiers.length > 0) {
        tiers = config.tiers;
      } else {
        tiers = [{ minMinutes: Number(config.lateMinutes || 15), maxMinutes: 9999, deduction: 1, frequency: 1 }];
      }

      const [sh, sm, ss] = assignedShift.startTime.split(':').map(Number);
      const shiftStartSeconds = sh * 3600 + sm * 60 + (ss || 0);

      const punchInSeconds = punchedInAt.getHours() * 3600 + punchedInAt.getMinutes() * 60 + punchedInAt.getSeconds();

      if (punchInSeconds > shiftStartSeconds) {
        const lateMins = Math.floor((punchInSeconds - shiftStartSeconds) / 60);
        for (const t of tiers) {
          if (lateMins >= Number(t.minMinutes) && lateMins <= Number(t.maxMinutes)) {
            isLate = true;
            break;
          }
        }
      }
    }
  } catch (_) { }

  return res.json({
    success: true,
    status: {
      date: effectiveKey,
      punchedInAt: punchedInAt ? punchedInAt.toISOString() : null,
      punchedOutAt: punchedOutAt ? punchedOutAt.toISOString() : null,
      punchInPhotoUrl: record?.punchInPhotoUrl || null,
      punchOutPhotoUrl: record?.punchOutPhotoUrl || null,
      isOnBreak: record?.isOnBreak || false,
      breakStartedAt: breakStartedAt ? breakStartedAt.toISOString() : null,
      breakSeconds,
      workingSeconds: workSeconds,
      totalDurationSeconds: totalWorkSeconds,
      overtimeSeconds,
      requiredWorkSeconds: REQUIRED_WORK_SECONDS,
      dayStatus,
      isLate,
      totalWorkHours: record?.totalWorkHours || null,
      assignedShift: assignedShift ? {
        id: assignedShift.id, name: assignedShift.name, shiftType: assignedShift.shiftType,
        startTime: assignedShift.startTime, endTime: assignedShift.endTime,
        workMinutes: assignedShift.workMinutes, bufferMinutes: assignedShift.bufferMinutes,
        timeSlots: parsedShiftSlots,
        enableMultipleShifts: isMultiSlotShift,
        earliestPunchInTime: assignedShift.earliestPunchInTime, latestPunchOutTime: assignedShift.latestPunchOutTime,
        minPunchOutAfterMinutes: assignedShift.minPunchOutAfterMinutes, maxPunchOutAfterMinutes: assignedShift.maxPunchOutAfterMinutes,
      } : null,
      mobilePunchRestricted,
      qrPunchRestricted,
      isQrZoneAssigned,
      multiPunchActive: effectiveMultiPunch,
      activePunch: activePunch ? {
        id: activePunch.id,
        punchNumber: activePunch.punchNumber,
        punchedInAt: activePunch.punchedInAt,
        status: activePunch.status,
      } : null,
      todayPunches: todayPunches.map(p => ({
        id: p.id,
        punchNumber: p.punchNumber,
        punchedInAt: p.punchedInAt,
        punchedOutAt: p.punchedOutAt,
        workMinutes: p.workMinutes,
        status: p.status,
      })),
    },
  });
});

router.get('/history', async (req, res) => {
  try {
    const userId = req.user.id;
    const REQUIRED_WORK_SECONDS = await getRequiredWorkSecondsFor(userId);
    const parsed = parseMonth(req.query.month);
    const now = new Date();
    const todayStr = todayKey(now);

    const tpl = await getEffectiveTemplate(userId);
    const effectiveHoursRule = tpl ? (tpl.effectiveHoursRule ?? tpl.effective_hours_rule ?? null) : null;

    const maxBreakSetting = await AppSetting.findOne({ where: { key: 'MAX_BREAK_DURATION' } });
    const maxBreakMinutes = maxBreakSetting ? parseInt(maxBreakSetting.value) : 0;

    const y = parsed ? parsed.y : now.getFullYear();
    const mo = parsed ? parsed.mo : now.getMonth() + 1;

    const start = new Date(y, mo - 1, 1);
    const end = new Date(y, mo, 0);
    const startKey = isoDate(start);
    const endKey = isoDate(end);

    const lookupStartDate = new Date(start);
    lookupStartDate.setDate(lookupStartDate.getDate() - 5);
    const lookupStartKey = isoDate(lookupStartDate);

    // Fetch RMO Settings
    const rmoSettingsRow = await AppSetting.findOne({ where: { key: 'rmo_settings' } });
    const rmoSettings = rmoSettingsRow ? JSON.parse(rmoSettingsRow.value) : { targetHours: 480, staffIds: [] };
    const isRmo = Array.isArray(rmoSettings?.staffIds) && rmoSettings.staffIds.map(Number).includes(Number(userId));

    // Fetch everything needed once
    const attendanceRows = await Attendance.findAll({
      where: { userId, date: { [Op.between]: [lookupStartKey, endKey] } },
      order: [['date', 'ASC']],
    });
    const attMap = new Map(attendanceRows.map((r) => [isoDate(r.date), r]));

    const leaveRows = await LeaveRequest.findAll({
      where: { userId, status: 'APPROVED', startDate: { [Op.lte]: endKey }, endDate: { [Op.gte]: startKey } },
    });

    // Holiday Template
    const holidayAsg = await StaffHolidayAssignment.findOne({
      where: { userId, effectiveFrom: { [Op.lte]: endKey } },
      order: [['effectiveFrom', 'DESC']]
    });
    let holidaySet = new Set();
    const holidayNameMap = new Map();
    if (holidayAsg) {
      const hTpl = await HolidayTemplate.findByPk(holidayAsg.holidayTemplateId, {
        include: [{ model: HolidayDate, as: 'holidays', where: { active: { [Op.ne]: false } }, required: false }]
      });
      if (hTpl?.holidays) {
        hTpl.holidays.forEach(h => {
          const dKey = String(h.date);
          holidaySet.add(dKey);
          if (h.name) holidayNameMap.set(dKey, String(h.name));
        });
      }
    }

    // Weekly Off Template
    const woAsg = await StaffWeeklyOffAssignment.findOne({
      where: { userId, effectiveFrom: { [Op.lte]: endKey } },
      order: [['effectiveFrom', 'DESC']]
    });
    let woConfig = [];
    if (woAsg) {
      const wTpl = await WeeklyOffTemplate.findByPk(woAsg.weeklyOffTemplateId || woAsg.weekly_off_template_id);
      let raw = wTpl?.config;
      while (typeof raw === 'string' && raw.trim().startsWith('[')) {
        try { raw = JSON.parse(raw); } catch (_) { break; }
      }
      woConfig = Array.isArray(raw) ? raw : [];
    }

    // Late Rule Assignment Check
    const userLateAsg = await StaffLatePunchInAssignment.findOne({
      where: {
        userId,
        orgAccountId: req.user.orgAccountId || (await User.findByPk(req.user.id))?.orgAccountId,
        active: true,
        effectiveFrom: { [Op.lte]: new Date().toISOString().split('T')[0] }
      },
      include: [{ model: LatePunchInRule, as: 'rule' }],
      order: [['effectiveFrom', 'DESC']]
    });
    const hasLateRule = !!(userLateAsg && userLateAsg.rule && userLateAsg.rule.active);

    // Late Penalty Rule Fetch
    let lateTiers = [];
    let lateRuleActive = false;
    try {
      const penaltyRule = await AttendanceAutomationRule.findOne({
        where: { key: 'late_punchin_penalty', orgAccountId: req.user.orgAccountId, active: true }
      });
      if (penaltyRule) {
        let config = penaltyRule.config;
        if (typeof config === 'string') {
          try { config = JSON.parse(config); } catch (e) {
            try { config = JSON.parse(JSON.parse(config)); } catch (__) { config = {}; }
          }
        }
        if (Array.isArray(config.tiers) && config.tiers.length > 0) {
          lateTiers = config.tiers;
        } else {
          lateTiers = [{
            minMinutes: Number(config.lateMinutes || 15),
            maxMinutes: 9999,
            deduction: Number(config.deduction || 1),
            frequency: Number(config.threshold || 3)
          }];
        }
        lateRuleActive = penaltyRule.active && config.active !== false;
      }
    } catch (_) { }

    const summary = { present: 0, absent: 0, halfDay: 0, leave: 0, overtime: 0, weeklyOff: 0, holiday: 0, lateCount: 0, latePenaltyDays: 0 };
    let lateRunningCounts = new Array(lateTiers.length).fill(0);
    const days = [];

    const totalDaysRemainingInMonth = end.getDate();
    for (let i = 0; i < totalDaysRemainingInMonth; i++) {
      const d = new Date(y, mo - 1, i + 1);
      const key = isoDate(d);
      let record = attMap.get(key);
      let isRmoIntermediate = false;

      if (isRmo && !record) {
        const rmoRecord = attendanceRows.find(r => {
          if (!r.punchedInAt) return false;
          const inDateStr = isoDate(r.punchedInAt);
          if (r.punchedOutAt) {
            const outDateStr = isoDate(r.punchedOutAt);
            return key >= inDateStr && key <= outDateStr;
          } else {
            const diffDays = Math.floor((d - new Date(r.punchedInAt)) / (1000 * 60 * 60 * 24));
            return key >= inDateStr && diffDays >= 0 && diffDays < 5;
          }
        });
        if (rmoRecord && key !== isoDate(rmoRecord.date)) {
          isRmoIntermediate = true;
          record = {
            status: rmoRecord.status || 'PRESENT',
            totalWorkHours: 0,
            breakTotalSeconds: 0,
            overtimeMinutes: 0,
            punchedInAt: rmoRecord.punchedInAt,
            punchedOutAt: rmoRecord.punchedOutAt,
            isRmoIntermediate: true
          };
        }
      }

      const isH = holidaySet.has(key);
      const isWO = isWeeklyOffForDate(woConfig, d);

      let leaveReq = null;
      for (const lr of leaveRows) {
        if (String(lr.startDate) <= key && String(lr.endDate) >= key) {
          leaveReq = lr;
          break;
        }
      }

      let dayStatus = 'ABSENT';
      let workingSeconds = 0;
      let totalDurationSeconds = 0;
      let breakSeconds = 0;
      let overtimeSeconds = 0;
      let leaveType = null;
      let lateReason = null;

      const isAdminLeave = record && (Number(record.breakTotalSeconds) === -1 || String(record.status || '').toLowerCase() === 'leave');
      const isAdminHalf = record && (Number(record.breakTotalSeconds) === -2 || String(record.status || '').toLowerCase() === 'half_day');

      // Fetch roster entry for this specific day
      const rosterEntry = await StaffRoster.findOne({ where: { userId, date: key } });
      const isRosterWO = rosterEntry?.status === 'WEEKLY_OFF';
      const isRosterHoliday = rosterEntry?.status === 'HOLIDAY';

      const shiftTpl = await shiftService.getEffectiveShiftTemplate(userId, key);

      if (record?.punchedInAt && !record.isRmoIntermediate && !isAdminLeave && !isAdminHalf) {
        const inAt = new Date(record.punchedInAt);
        const outAt = record.punchedOutAt ? new Date(record.punchedOutAt) : (key === todayStr ? now : inAt);
        const bBase = Number(record.breakTotalSeconds || 0);
        const bRun = record.isOnBreak && record.breakStartedAt ? diffSeconds(new Date(record.breakStartedAt), now) : 0;
        breakSeconds = bBase + bRun;
        totalDurationSeconds = Math.max(0, diffSeconds(inAt, outAt));
        workingSeconds = computeEffectiveWorkingSeconds({
          totalWorkSeconds: totalDurationSeconds,
          actualBreakSeconds: breakSeconds,
          requiredWorkSeconds: REQUIRED_WORK_SECONDS,
          maxBreakMinutes,
          effectiveHoursRule
        });
        const totalWorkMinutes = Math.floor(workingSeconds / 60);

        const { calculateOvertime } = require('../services/overtimeService');
        const orgAcc = await OrgAccount.findByPk(req.user.orgAccountId);
        const otData = await calculateOvertime({ ...record.toJSON(), totalWorkHours: workingSeconds / 3600 }, orgAcc, totalDaysRemainingInMonth);
        overtimeSeconds = (otData.overtimeMinutes || 0) * 60;

        if (record.status) {
          dayStatus = record.status.toUpperCase();
        } else {
          // Calculate status based on shift rules for history consistency
          if (shiftTpl) {
            let effectiveHalfDayMins = totalWorkMinutes;
            if (shiftTpl.calculateHalfDayFromShiftStart && shiftTpl.startTime && record.punchedInAt && record.punchedOutAt) {
              try {
                const [sh, sm] = shiftTpl.startTime.split(':').map(Number);
                const shiftStartMs = dayjs(record.date || record.punchedInAt).hour(sh).minute(sm).second(0).valueOf();
                const inMs = new Date(record.punchedInAt).getTime();
                const outMs = new Date(record.punchedOutAt).getTime();
                if (inMs > shiftStartMs) {
                  const spanMinutes = Math.max(0, Math.floor((outMs - shiftStartMs) / 60000));
                  const breakMins = Math.floor((record.breakTotalSeconds || 0) / 60);
                  effectiveHalfDayMins = Math.max(0, spanMinutes - breakMins);
                }
              } catch (_) {}
            }
            if (Number.isFinite(Number(shiftTpl.halfDayThresholdMinutes)) && effectiveHalfDayMins < shiftTpl.halfDayThresholdMinutes) {
              dayStatus = !record.punchedOutAt ? 'PRESENT' : 'HALF_DAY';
            } else {
              dayStatus = 'PRESENT';
            }
          } else {
            // Case 1: No shift assigned -> always PRESENT for any work
            dayStatus = 'PRESENT';
          }
        }
      } else if (record?.status && !isAdminLeave && !isAdminHalf) {
        dayStatus = record.status.toUpperCase();
        workingSeconds = Math.round((Number(record.totalWorkHours) || 0) * 3600);
        totalDurationSeconds = workingSeconds;
        breakSeconds = Number(record.breakTotalSeconds || 0);
        overtimeSeconds = (Number(record.overtimeMinutes) || 0) * 60;
      } else {
        // No attendance record or explicit admin override
        if (leaveReq || isAdminLeave) {
          dayStatus = 'LEAVE';
          leaveType = leaveReq?.leaveType || 'ADMIN';
        } else if (isAdminHalf) {
          dayStatus = 'HALF_DAY';
          if (record) {
            const inAt = record.punchedInAt ? new Date(record.punchedInAt) : null;
            const outAt = record.punchedOutAt ? new Date(record.punchedOutAt) : null;
            const baseBreak = Math.max(0, Number(record.breakTotalSeconds || 0));

            if (inAt && outAt) {
              totalDurationSeconds = Math.max(0, diffSeconds(inAt, outAt));
            } else if (inAt && key === todayStr) {
              totalDurationSeconds = Math.max(0, diffSeconds(inAt, now));
            }

            breakSeconds = baseBreak;

            if (Number.isFinite(Number(record.totalWorkHours)) && Number(record.totalWorkHours) > 0) {
              workingSeconds = Math.round(Number(record.totalWorkHours) * 3600);
            } else if (totalDurationSeconds > 0) {
              workingSeconds = computeEffectiveWorkingSeconds({
                totalWorkSeconds: totalDurationSeconds,
                actualBreakSeconds: breakSeconds,
                requiredWorkSeconds: REQUIRED_WORK_SECONDS,
                maxBreakMinutes,
                effectiveHoursRule
              });
            }

            overtimeSeconds = Math.max(0, Number(record.overtimeMinutes || 0)) * 60;
          }
        } else if (isRosterHoliday || isH) {
          dayStatus = 'HOLIDAY';
        } else if (isRosterWO || isWO) {
          dayStatus = 'WEEKLY_OFF';
        } else {
          const todayObj = new Date(now.getFullYear(), now.getMonth(), now.getDate());
          const curObj = new Date(d.getFullYear(), d.getMonth(), d.getDate());
          dayStatus = curObj > todayObj ? 'NA' : 'ABSENT';
        }
      }

      // Late Penalty (Use persisted data if available)
      let isLateThisDay = !!record?.isLate;
      let lateAmt = Number(record?.latePunchInAmount || 0);
      let lateMins = Number(record?.latePunchInMinutes || 0);

      // Robustness: If lateMins is 0 but we have a shift and a punch-in, calculate it on-the-fly (skip if waived)
      if (!record?.isLateWaived && lateMins === 0 && record?.punchedInAt && shiftTpl?.startTime && !isAdminLeave && !isAdminHalf) {
        try {
          const [sh, sm, ss] = shiftTpl.startTime.split(':').map(Number);
          const inAtLocal = dayjs(record.punchedInAt);
          const shiftStartLocal = inAtLocal.startOf('day').hour(sh).minute(sm).second(ss || 0).millisecond(0);

          if (inAtLocal.isAfter(shiftStartLocal)) {
            const diff = Math.round(inAtLocal.diff(shiftStartLocal, 'minute', true));
            if (diff > 0) {
              lateMins = diff;
              isLateThisDay = true;
            }
          }
        } catch (_) { /* ignore errors in dynamic calculation */ }
      }

      // Even if no rule assigned, we want to show late status and minutes on mobile
      if (lateAmt > 0) {
        lateReason = `Late Penalty: ₹${lateAmt} (${lateMins} min)`;
      } else if (isLateThisDay || lateMins > 0) {
        lateReason = `Late arrival (${lateMins} min)`;
        isLateThisDay = true; // ensure flag is set if minutes exists
      }

      if (isLateThisDay) {
        summary.lateCount++;
      }

      if (dayStatus === 'PRESENT') summary.present += 1;
      else if (dayStatus === 'OVERTIME') { summary.present += 1; summary.overtime += 1; }
      else if (dayStatus === 'ABSENT') summary.absent += 1;
      else if (dayStatus === 'HALF_DAY') summary.halfDay += 1;
      else if (dayStatus === 'LEAVE') summary.leave += 1;
      else if (dayStatus === 'HOLIDAY') summary.holiday += 1;
      else if (dayStatus === 'WEEKLY_OFF') summary.weeklyOff += 1;

      days.push({
        date: key,
        dayStatus,
        isHoliday: Boolean(isRosterHoliday || isH),
        holidayName: (isRosterHoliday || isH) ? (holidayNameMap.get(key) || 'Holiday') : null,
        isWeeklyOff: Boolean(isRosterWO || isWO),
        workingSeconds,
        totalDurationSeconds,
        breakSeconds,
        overtimeSeconds,
        totalWorkHours: record?.totalWorkHours || null,
        leaveType,
        isLate: isLateThisDay,
        hasLateRule,
        isPenaltyDay: lateAmt > 0,
        latePunchInAmount: lateAmt,
        latePunchInMinutes: lateMins,
        reason: lateReason,
        punchedInAt: record?.punchedInAt || null,
        punchedOutAt: record?.punchedOutAt || null
      });
    }

    let rmoTotalWorkHours = 0;
    if (isRmo) {
      const monthRecords = attendanceRows.filter(r => isoDate(r.date) >= startKey && isoDate(r.date) <= endKey);
      rmoTotalWorkHours = monthRecords.reduce((sum, r) => sum + Number(r.totalWorkHours || 0), 0);
    }

    return res.json({
      success: true,
      month: `${y}-${String(mo).padStart(2, '0')}`,
      requiredWorkSeconds: REQUIRED_WORK_SECONDS,
      maxBreakMinutes: maxBreakMinutes,
      summary: isRmo ? { ...summary, isRmo: true, totalWorkHours: Number(rmoTotalWorkHours.toFixed(2)) } : summary,
      days,
    });
  } catch (e) {
    console.error('Attendance history error:', e);
    return res.status(500).json({ success: false, message: 'Failed to load attendance history' });
  }
});

router.post('/start-break', async (req, res) => {
  try {
    const key = todayKey();
    const record = await Attendance.findOne({ where: { userId: req.user.id, date: key } });

    if (!await enforceMobilePunchAllowed(req, res)) return;

    if (!record?.punchedInAt) {
      return res.status(409).json({ success: false, message: 'Please punch-in first' });
    }

    if (record?.punchedOutAt) {
      return res.status(409).json({ success: false, message: 'Already punched out' });
    }

    if (record?.isOnBreak) {
      return res.status(409).json({ success: false, message: 'Break already started' });
    }

    const now = new Date();
    await record.update({ isOnBreak: true, breakStartedAt: now });
    logAudit({
      req,
      action: 'ATTENDANCE_BREAK_START',
      remarks: `Staff started break on ${key}.`,
      details: { attendanceId: record.id, date: key }
    });
    return res.json({ success: true, attendance: record });
  } catch (e) {
    return res.status(500).json({ success: false, message: 'Failed to start break' });
  }
});

router.post('/end-break', async (req, res) => {
  try {
    const key = todayKey();
    const record = await Attendance.findOne({ where: { userId: req.user.id, date: key } });

    if (!await enforceMobilePunchAllowed(req, res)) return;

    if (!record?.punchedInAt) {
      return res.status(409).json({ success: false, message: 'Please punch-in first' });
    }

    if (!record?.isOnBreak || !record?.breakStartedAt) {
      return res.status(409).json({ success: false, message: 'No active break' });
    }

    const now = new Date();
    const started = new Date(record.breakStartedAt);
    const add = diffSeconds(started, now);
    const total = Number(record.breakTotalSeconds || 0) + add;

    await record.update({ isOnBreak: false, breakStartedAt: null, breakTotalSeconds: total });
    logAudit({
      req,
      action: 'ATTENDANCE_BREAK_END',
      remarks: `Staff ended break on ${key}. Total break duration: ${Math.round(total / 60)} minutes.`,
      details: { attendanceId: record.id, date: key, breakTotalSeconds: total }
    });
    return res.json({ success: true, attendance: record });
  } catch (e) {
    return res.status(500).json({ success: false, message: 'Failed to end break' });
  }
});

router.post('/punch-in', upload.single('photo'), async (req, res) => {
  try {
    const dateKey = todayKey();

    // Check Outdoor Duty request for today
    const odReq = await OutdoorDutyRequest.findOne({
      where: { userId: req.user.id, date: dateKey, orgAccountId: req.user.orgAccountId }
    });
    if (odReq && odReq.status !== 'APPROVED') {
      return res.status(403).json({
        success: false,
        message: 'Outdoor request not approved.. please contact administrator'
      });
    }

    if (!await enforceMobilePunchAllowed(req, res)) return;

    const isH = await isPaidHoliday(req.user.id, dateKey);
    const isWO = await isWeeklyOff(req.user.id, dateKey);
    const hasPayRule = await holidayWorkPayService.getEffectiveRule(req.user.id, dateKey);

    if (!hasPayRule && (isH || isWO)) {
      return res.status(403).json({ success: false, message: 'Punch-in not allowed: No Holiday/Weekly off Work Pay Rule assigned.' });
    }

    // Enforce template rules
    const tpl = await getEffectiveTemplate(req.user.id);
    const shiftTpl = await shiftService.getEffectiveShiftTemplate(req.user.id, dateKey);
    if (tpl) {
      // Holidays rule
      if (!hasPayRule && (tpl.holidaysRule ?? tpl.holidays_rule) === 'disallow' && isH) {
        return res.status(409).json({ success: false, message: 'Punch-in disabled on paid holidays' });
      }

      if (!hasPayRule && isWO) {
        return res.status(409).json({ success: false, message: 'Punch-in disabled on weekly off' });
      }
    }
    // Enforce earliest punch-in if a fixed shift is assigned
    if (shiftTpl && (shiftTpl.shiftType === 'fixed' || shiftTpl.shiftType === 'rotational') && shiftTpl.earliestPunchInTime) {
      const now = new Date();
      const nowStr = toHhMmSs(now);
      if (cmpTime(nowStr, shiftTpl.earliestPunchInTime) < 0) {
        return res.status(409).json({ success: false, message: 'Punch-in before earliest allowed time' });
      }
    }
    // Block punch-in if approved leave exists for today
    if (await hasApprovedLeave(req.user.id, dateKey)) {
      return res.status(409).json({ success: false, message: 'You are on leave today' });
    }
    const rawLat = req.body?.lat ?? req.body?.latitude;
    const rawLng = req.body?.lng ?? req.body?.longitude;
    const lat = (rawLat !== undefined && rawLat !== null && rawLat !== '' && Number.isFinite(Number(rawLat))) ? Number(rawLat) : null;
    const lng = (rawLng !== undefined && rawLng !== null && rawLng !== '' && Number.isFinite(Number(rawLng))) ? Number(rawLng) : null;
    const geoCheck = await validateAssignedGeofence(req.user.id, dateKey, lat, lng);
    if (!geoCheck.ok) {
      return res.status(geoCheck.status || 403).json({
        success: false,
        message: geoCheck.message,
        geofence: geoCheck.nearest || null,
      });
    }
    // const photoUrl = req.file ? `/uploads/${req.file.filename}` : null;


    const key = todayKey();
    const now = new Date();
    const photoUrl = req.file ? `/uploads/${req.file.filename}` : null;
    const address = req.body?.address ? String(req.body.address) : null;

    const userOrgId = req.user.orgAccountId || (await User.findByPk(req.user.id))?.orgAccountId;
    let rawSlots = [];
    if (shiftTpl?.timeSlots) {
      try { rawSlots = Array.isArray(shiftTpl.timeSlots) ? shiftTpl.timeSlots : JSON.parse(shiftTpl.timeSlots); } catch (_) { rawSlots = []; }
    } else if (shiftTpl?.time_slots) {
      try { rawSlots = Array.isArray(shiftTpl.time_slots) ? shiftTpl.time_slots : JSON.parse(shiftTpl.time_slots); } catch (_) { rawSlots = []; }
    }
    const isMultiSlotShift = (shiftTpl?.enableMultipleShifts === true || rawSlots.length > 1);
    const multiPunchActive = (await isMultiPunchEnabled(userOrgId)) || isMultiSlotShift;

    if (multiPunchActive) {
      let master = await Attendance.findOne({ where: { userId: req.user.id, date: key } });
      if (!master) {
        master = await Attendance.create({
          userId: req.user.id,
          date: key,
          orgAccountId: userOrgId,
          punchedInAt: now,
          punchInPhotoUrl: photoUrl,
          latitude: lat,
          longitude: lng,
          address,
          status: 'PRESENT'
        });
      }

      const activePunch = await AttendancePunch.findOne({
        where: { userId: req.user.id, date: key, status: 'ACTIVE' }
      });
      if (activePunch) {
        const inTime = dayjs(activePunch.punchedInAt).format('hh:mm A');
        return res.status(409).json({ success: false, message: `You are already punched in at ${inTime}. Please punch out before punching in again.` });
      }

      const punches = await AttendancePunch.findAll({ where: { userId: req.user.id, date: key } });
      const maxSlots = rawSlots.length > 0 ? rawSlots.length : 99;

      if (punches.length >= maxSlots) {
        return res.status(409).json({ success: false, message: `All ${maxSlots} scheduled shift slot(s) for today have been completed.` });
      }

      const punchNumber = punches.length + 1;
      const punchRecord = await AttendancePunch.create({
        orgAccountId: userOrgId,
        userId: req.user.id,
        attendanceId: master.id,
        shiftId: shiftTpl?.id || null,
        date: key,
        punchNumber,
        slotNumber: punchNumber,
        punchedInAt: now,
        punchInAt: now,
        punchInPhotoUrl: photoUrl,
        latitude: lat,
        longitude: lng,
        address,
        status: 'ACTIVE'
      });

      // Recalculate late punch in if applicable
      let lateMinutes = master.latePunchInMinutes || 0;
      let lateAmount = master.latePunchInAmount || 0;
      let lateRuleId = master.latePunchInRuleId || null;
      let isLate = master.isLate || false;
      try {
        const lateService = require('../services/latePunchInService');
        const orgAccount = await OrgAccount.findByPk(userOrgId);
        const daysInMonth = new Date(now.getFullYear(), now.getMonth() + 1, 0).getDate();
        const lateRes = await lateService.calculateLatePenalty(master, orgAccount, daysInMonth, now);
        if (lateRes) {
          lateMinutes = lateRes.latePunchInMinutes || 0;
          lateAmount = lateRes.latePunchInAmount || 0;
          lateRuleId = lateRes.latePunchInRuleId || null;
          isLate = lateRes.isLate || false;
        }
      } catch (e) {
        console.error('[PunchIn] Multi-slot late calculation error:', e);
      }

      await master.update({
        punchedInAt: master.punchedInAt || now,
        punchInPhotoUrl: master.punchInPhotoUrl || photoUrl,
        punchedOutAt: null,
        status: 'PRESENT',
        latePunchInMinutes: lateMinutes,
        latePunchInAmount: lateAmount,
        latePunchInRuleId: lateRuleId,
        isLate,
        latitude: lat,
        longitude: lng,
        address
      });

      logAudit({
        req,
        action: 'ATTENDANCE_PUNCH_IN_SLOT',
        remarks: `Staff punched in for Slot #${punchNumber} at ${now.toISOString()} on ${key}.`,
        details: { attendanceId: master.id, punchId: punchRecord.id, slot: punchNumber, date: key }
      });

      return res.json({ success: true, attendance: master, punch: punchRecord, multiPunch: true });
    }

    const existing = await Attendance.findOne({ where: { userId: req.user.id, date: key } });
    if (existing?.punchedInAt && !existing?.punchedOutAt) {
      const inTime = dayjs(existing.punchedInAt).format('hh:mm A');
      return res.status(409).json({ success: false, message: `Already punched in today at ${inTime}` });
    }

    // Enforce latest punch-out if a fixed shift is assigned
    if (shiftTpl && (shiftTpl.shiftType === 'fixed' || shiftTpl.shiftType === 'rotational') && shiftTpl.latestPunchOutTime) {
      const nowStr = toHhMmSs(now);
      if (cmpTime(nowStr, shiftTpl.latestPunchOutTime) > 0) {
        return res.status(409).json({ success: false, message: 'Punch-out after latest allowed time' });
      }
    }
    const record = existing
      ? await existing.update({
        punchedInAt: now,
        punchInPhotoUrl: photoUrl,
        status: (existing.status && !['ABSENT', 'NA', ''].includes(String(existing.status).toUpperCase())) ? existing.status : 'PRESENT',
        orgAccountId: req.user.orgAccountId || (await User.findByPk(req.user.id))?.orgAccountId,
        latitude: lat,
        longitude: lng,
        address
      })
      : await Attendance.create({
        userId: req.user.id,
        date: key,
        punchedInAt: now,
        punchInPhotoUrl: photoUrl,
        status: 'PRESENT',
        orgAccountId: req.user.orgAccountId || (await User.findByPk(req.user.id))?.orgAccountId,
        latitude: lat,
        longitude: lng,
        address
      });

    // Calculate Early Overtime if applicable
    try {
      const orgAccount = await OrgAccount.findByPk(req.user.orgAccountId);
      const daysInMonth = new Date(now.getFullYear(), now.getMonth() + 1, 0).getDate();
      const eotResult = await earlyOvertimeService.calculateEarlyOvertime({
        userId: req.user.id,
        orgAccountId: req.user.orgAccountId || (await User.findByPk(req.user.id))?.orgAccountId,
        date: key,
        punchedInAt: now
      }, orgAccount, daysInMonth, now);

      if (eotResult && eotResult.earlyOvertimeMinutes > 0) {
        await record.update({
          earlyOvertimeMinutes: eotResult.earlyOvertimeMinutes,
          earlyOvertimeAmount: eotResult.earlyOvertimeAmount,
          earlyOvertimeRuleId: eotResult.ruleId || eotResult.earlyOvertimeRuleId,
          status: 'OVERTIME'
        });
      }
    } catch (eotErr) {
      console.error('Mobile Early OT calculation error:', eotErr);
    }

    // Calculate Late Punch-In Penalty if applicable
    try {
      const orgAccount = await OrgAccount.findByPk(req.user.orgAccountId);
      const daysInMonth = new Date(now.getFullYear(), now.getMonth() + 1, 0).getDate();
      const lpResult = await latePunchInService.calculateLatePenalty({
        userId: req.user.id,
        orgAccountId: req.user.orgAccountId || (await User.findByPk(req.user.id))?.orgAccountId,
        date: key,
        punchedInAt: now
      }, orgAccount, daysInMonth, now);

      if (lpResult && lpResult.isLate) {
        await record.update({
          latePunchInMinutes: lpResult.latePunchInMinutes,
          latePunchInAmount: lpResult.latePunchInAmount,
          latePunchInRuleId: lpResult.latePunchInRuleId,
          isLate: true
        });

        try {
          const { Notification, User, StaffProfile } = require('../models');
          const { Op } = require('sequelize');
          const staff = await User.findByPk(req.user.id, { include: [{ model: StaffProfile, as: 'profile' }] });
          const staffName = staff?.profile?.name || staff?.name || 'Staff';

          const startOfToday = new Date();
          startOfToday.setHours(0, 0, 0, 0);
          const endOfToday = new Date();
          endOfToday.setHours(23, 59, 59, 999);

          const existingNotif = await Notification.findOne({
            where: {
              orgAccountId: req.user.orgAccountId || (await User.findByPk(req.user.id))?.orgAccountId,
              type: 'late',
              message: {
                [Op.and]: [
                  { [Op.like]: `%${staffName}%` },
                  { [Op.like]: `%checked in late%` }
                ]
              },
              createdAt: {
                [Op.between]: [startOfToday, endOfToday]
              }
            }
          });

          let notificationMins = lpResult.latePunchInMinutes;
          try {
            const shiftTpl = await shiftService.getEffectiveShiftTemplate(req.user.id, key);
            if (shiftTpl && shiftTpl.startTime) {
              const punchIn = new Date(now);
              const punchInSec = punchIn.getHours() * 3600 + punchIn.getMinutes() * 60 + punchIn.getSeconds();
              const [sh, sm, ss] = shiftTpl.startTime.split(':').map(Number);
              const shiftStartSec = sh * 3600 + sm * 60 + (ss || 0);
              if (punchInSec > shiftStartSec) {
                notificationMins = Math.floor((punchInSec - shiftStartSec) / 60);
              }
            }
          } catch (err) {
            console.error('Error calculating floored late minutes:', err);
          }

          const newTitle = 'Late Punch-in Alert';
          const newMessage = `${staffName} has checked in late today by ${notificationMins} minutes.`;

          if (existingNotif) {
            const shouldMarkUnread = existingNotif.message !== newMessage || existingNotif.title !== newTitle;
            await existingNotif.update({
              title: newTitle,
              message: newMessage,
              isRead: shouldMarkUnread ? false : existingNotif.isRead
            });
          } else {
            await Notification.create({
              orgAccountId: req.user.orgAccountId || (await User.findByPk(req.user.id))?.orgAccountId,
              title: newTitle,
              message: newMessage,
              type: 'late',
              isRead: false
            });
          }
        } catch (notifErr) {
          console.error('[NOTIFICATION] Failed to create late punch-in notification:', notifErr.message);
        }
      }
    } catch (lpErr) {
      console.error('Mobile Late Penalty calculation error:', lpErr);
    }

    // Late Arrival Approval check if enabled in settings
    try {
      const lateApprovalService = require('../services/lateApprovalService');
      const lateApprRes = await lateApprovalService.checkAndCreateLateApproval({
        userId: req.user.id,
        orgAccountId: req.user.orgAccountId || (await User.findByPk(req.user.id))?.orgAccountId,
        date: key,
        punchedInAt: now
      });
      if (lateApprRes && lateApprRes.isRequired) {
        await record.update({ status: 'PENDING_APPROVAL' });
      }
    } catch (laErr) {
      console.error('Mobile Late arrival approval check error:', laErr);
    }

    logAudit({
      req,
      action: 'ATTENDANCE_PUNCH_IN',
      remarks: `Staff punched in at ${now.toISOString()} on ${key}.`,
      details: { attendanceId: record.id, date: key, latitude: lat, longitude: lng, address }
    });
    return res.json({ success: true, attendance: record });
  } catch (e) {
    console.error('[punch-in] ERROR:', e);
    return res.status(500).json({ success: false, message: e?.message || 'Punch-in failed' });
  }
});

// Live location ping
router.post('/location/ping', async (req, res) => {
  try {
    const rawLat = req.body?.lat ?? req.body?.latitude;
    const rawLng = req.body?.lng ?? req.body?.longitude;
    const lat = (rawLat !== undefined && rawLat !== null && rawLat !== '' && Number.isFinite(Number(rawLat))) ? Number(rawLat) : null;
    const lng = (rawLng !== undefined && rawLng !== null && rawLng !== '' && Number.isFinite(Number(rawLng))) ? Number(rawLng) : null;
    const accuracy = req.body?.accuracyMeters !== undefined ? Number(req.body.accuracyMeters) : null;
    const address = req.body?.address ? String(req.body.address).slice(0, 255) : null;
    const timestamp = req.body?.timestamp || req.body?.createdAt;
    
    if (!Number.isFinite(lat) || !Number.isFinite(lng)) return res.status(400).json({ success: false, message: 'lat/lng required' });
    
    const pingData = {
      userId: req.user.id,
      latitude: lat,
      longitude: lng,
      accuracyMeters: Number.isFinite(accuracy) ? accuracy : null,
      address,
      source: req.body?.source ? String(req.body.source).slice(0, 32) : 'staff'
    };
    
    if (timestamp) {
      pingData.createdAt = new Date(timestamp);
    }
    
    const row = await LocationPing.create(pingData);
    await touchDeviceInfo(req);
    return res.json({ success: true, ping: row });
  } catch (e) {
    return res.status(500).json({ success: false, message: 'Failed to record location' });
  }
});

router.post('/punch-out', upload.single('photo'), async (req, res) => {
  try {
    const dateKey = todayKey();

    // Check Outdoor Duty request for today
    const odReq = await OutdoorDutyRequest.findOne({
      where: { userId: req.user.id, date: dateKey, orgAccountId: req.user.orgAccountId }
    });
    if (odReq && odReq.status !== 'APPROVED') {
      return res.status(403).json({
        success: false,
        message: 'Outdoor request not approved.. please contact administrator'
      });
    }

    if (!await enforceMobilePunchAllowed(req, res)) return;

    // Enforce template rules
    const tpl = await getEffectiveTemplate(req.user.id);
    const shiftTpl = await shiftService.getEffectiveShiftTemplate(req.user.id, todayKey());
    const trackInOutEnabled = tpl ? (tpl.trackInOutEnabled ?? tpl.track_in_out_enabled ?? false) : false;
    const requirePunchOut = tpl ? (tpl.requirePunchOut ?? tpl.require_punch_out ?? false) : false;
    const allowMultiplePunches = tpl ? (tpl.allowMultiplePunches ?? tpl.allow_multiple_punches ?? false) : true;
    // If a concrete shift is assigned for the day, allow punch-out even if attendance template hasn't enabled it
    // Also allow punch-out if no template is configured (fallback behavior)
    const canTrackOut = trackInOutEnabled || !!shiftTpl || (!tpl && !shiftTpl);
    if (!canTrackOut) {
      return res.status(409).json({ success: false, message: 'Punch-out disabled by your template' });
    }
    // const photoUrl = req.file ? `/uploads/${req.file.filename}` : null;


    let key = todayKey();
    const rawLat = req.body?.lat ?? req.body?.latitude;
    const rawLng = req.body?.lng ?? req.body?.longitude;
    const lat = (rawLat !== undefined && rawLat !== null && rawLat !== '' && Number.isFinite(Number(rawLat))) ? Number(rawLat) : null;
    const lng = (rawLng !== undefined && rawLng !== null && rawLng !== '' && Number.isFinite(Number(rawLng))) ? Number(rawLng) : null;
    const geoCheck = await validateAssignedGeofence(req.user.id, key, lat, lng);
    if (!geoCheck.ok) {
      return res.status(geoCheck.status || 403).json({
        success: false,
        message: geoCheck.message,
        geofence: geoCheck.nearest || null,
      });
    }
    const userOrgId = req.user.orgAccountId || (await User.findByPk(req.user.id))?.orgAccountId;
    let rawSlots = [];
    if (shiftTpl?.timeSlots) {
      try { rawSlots = Array.isArray(shiftTpl.timeSlots) ? shiftTpl.timeSlots : JSON.parse(shiftTpl.timeSlots); } catch (_) { rawSlots = []; }
    } else if (shiftTpl?.time_slots) {
      try { rawSlots = Array.isArray(shiftTpl.time_slots) ? shiftTpl.time_slots : JSON.parse(shiftTpl.time_slots); } catch (_) { rawSlots = []; }
    }
    const isMultiSlotShift = (shiftTpl?.enableMultipleShifts === true || rawSlots.length > 1);
    const multiPunchActive = (await isMultiPunchEnabled(userOrgId)) || isMultiSlotShift;

    if (multiPunchActive) {
      const now = new Date();
      const photoUrl = req.file ? `/uploads/${req.file.filename}` : null;
      const activePunch = await AttendancePunch.findOne({
        where: { userId: req.user.id, date: key, status: 'ACTIVE' }
      });

      if (!activePunch) {
        return res.status(409).json({ success: false, message: 'No active punch-in session found to punch out from.' });
      }

      const sessionMins = Math.max(0, Math.floor((now.getTime() - new Date(activePunch.punchedInAt).getTime()) / 60000));
      await activePunch.update({
        punchedOutAt: now,
        punchOutAt: now,
        punchOutPhotoUrl: photoUrl,
        workMinutes: sessionMins,
        status: 'COMPLETED'
      });

      const completedPunches = await AttendancePunch.findAll({
        where: { userId: req.user.id, date: key, status: 'COMPLETED' }
      });
      const totalMinutes = completedPunches.reduce((sum, p) => sum + (Number(p.workMinutes) || 0), 0);
      const totalHours = Number((totalMinutes / 60).toFixed(2));

      let master = await Attendance.findOne({ where: { userId: req.user.id, date: key } });
      if (master) {
        // Run aggregated calculations: Overtime, Early Exit, Late Punch In, and Break Deduction
        const { calculateOvertime } = require('../services/overtimeService');
        const earlyExitService = require('../services/earlyExitService');
        const lateService = require('../services/latePunchInService');
        const breakService = require('../services/breakService');
        const orgAccount = await OrgAccount.findByPk(userOrgId);
        const daysInMonth = new Date(now.getFullYear(), now.getMonth() + 1, 0).getDate();

        const [otResult, eeResult, lateResult, breakResult] = await Promise.all([
          calculateOvertime({
            ...master.toJSON(),
            totalWorkHours: totalHours,
            punchedOutAt: now
          }, orgAccount, daysInMonth, now).catch(err => ({ overtimeMinutes: 0, overtimeAmount: 0, overtimeRuleId: null, status: 'PRESENT' })),
          earlyExitService.calculateEarlyExit({
            ...master.toJSON(),
            punchedOutAt: now
          }, orgAccount, daysInMonth, now).catch(err => ({ earlyExitMinutes: 0, earlyExitAmount: 0, earlyExitRuleId: null })),
          lateService.calculateLatePenalty(master, orgAccount, daysInMonth, now).catch(err => ({ latePunchInMinutes: 0, latePunchInAmount: 0, latePunchInRuleId: null, isLate: false })),
          breakService.calculateBreakDeduction(master, orgAccount, daysInMonth, now).catch(err => ({ breakDeductionAmount: 0, excessBreakMinutes: 0, breakRuleId: null }))
        ]);

        // Check late punch approval status
        let targetPunchStatus = otResult?.status || 'PRESENT';
        try {
          const { LatePunchApproval } = require('../models');
          const lateAppr = await LatePunchApproval.findOne({ where: { userId: req.user.id, date: key } });
          if (lateAppr) {
            if (lateAppr.status === 'REJECTED') targetPunchStatus = 'REJECTED';
            else if (lateAppr.status === 'PENDING') targetPunchStatus = 'PENDING_APPROVAL';
          } else if (master.status === 'REJECTED' || master.status === 'PENDING_APPROVAL') {
            targetPunchStatus = master.status;
          }
        } catch (_) {}

        await master.update({
          punchedOutAt: now,
          punchOutPhotoUrl: photoUrl || master.punchOutPhotoUrl,
          totalWorkHours: totalHours,
          status: targetPunchStatus,
          overtimeMinutes: otResult?.overtimeMinutes || 0,
          overtimeAmount: otResult?.overtimeAmount || 0,
          overtimeRuleId: otResult?.overtimeRuleId || null,
          earlyExitMinutes: eeResult?.earlyExitMinutes || 0,
          earlyExitAmount: eeResult?.earlyExitAmount || 0,
          earlyExitRuleId: eeResult?.earlyExitRuleId || null,
          latePunchInMinutes: lateResult?.latePunchInMinutes || 0,
          latePunchInAmount: lateResult?.latePunchInAmount || 0,
          latePunchInRuleId: lateResult?.latePunchInRuleId || null,
          isLate: lateResult?.isLate || false,
          breakDeductionAmount: breakResult?.breakDeductionAmount || 0,
          excessBreakMinutes: breakResult?.excessBreakMinutes || 0,
          breakRuleId: breakResult?.breakRuleId || null
        });
      }

      logAudit({
        req,
        action: 'ATTENDANCE_PUNCH_OUT_SLOT',
        remarks: `Staff punched out from Slot #${activePunch.punchNumber} on ${key}. Slot duration: ${sessionMins} mins, Total day work: ${totalHours} hrs.`,
        details: { attendanceId: master?.id, punchId: activePunch.id, slot: activePunch.punchNumber, sessionMins, totalHours }
      });

      return res.json({ success: true, attendance: master, punch: activePunch, multiPunch: true });
    }

    let record = await Attendance.findOne({ where: { userId: req.user.id, date: key } });

    // Cross-Day / Night Shift Look-back: If no open record today, look back at yesterday (within 24 hours)
    if (!record || !record.punchedInAt) {
      const yesterday = isoDate(addDays(new Date(), -1));
      const prevRecord = await Attendance.findOne({ where: { userId: req.user.id, date: yesterday, punchedOutAt: null } });
      if (prevRecord && prevRecord.punchedInAt) {
        const diffMs = new Date().getTime() - new Date(prevRecord.punchedInAt).getTime();
        if (diffMs > 0 && diffMs <= 24 * 60 * 60 * 1000) {
          record = prevRecord;
          key = yesterday;
        }
      }
    }

    if (!record?.punchedInAt) {
      return res.status(409).json({ success: false, message: 'Please punch-in first' });
    }

    if (record?.punchedOutAt) {
      if (!allowMultiplePunches) {
        return res.status(409).json({ success: false, message: 'Multiple punches are not allowed by your template' });
      }
      // If multiple punches allowed, we can proceed to update punchedOutAt again
    }

    const now = new Date();
    // Enforce punch-out window relative to punch-in if configured
    const hasTimeRestrictions = (shiftTpl && (shiftTpl.minPunchOutAfterMinutes || shiftTpl.maxPunchOutAfterMinutes)) ||
      (tpl && (tpl.minPunchOutAfterMinutes || tpl.maxPunchOutAfterMinutes));

    if (hasTimeRestrictions) {
      const inAt = record?.punchedInAt ? new Date(record.punchedInAt) : null;
      if (!inAt) {
        return res.status(409).json({ success: false, message: 'Please punch-in first' });
      }

      // Check shift template restrictions first, then template restrictions
      const minMinutes = shiftTpl?.minPunchOutAfterMinutes || tpl?.minPunchOutAfterMinutes || 0;
      const maxMinutes = shiftTpl?.maxPunchOutAfterMinutes || tpl?.maxPunchOutAfterMinutes || 0;

      const minMs = Number(minMinutes) * 60000;
      const maxMs = Number(maxMinutes) * 60000;

      if (Number(minMinutes)) {
        if (now.getTime() < inAt.getTime() + minMs) {
          return res.status(409).json({ success: false, message: `Punch-out allowed after ${minMinutes} minutes from punch-in` });
        }
      }
      if (Number(maxMinutes)) {
        if (now.getTime() > inAt.getTime() + maxMs) {
          return res.status(409).json({ success: false, message: `Punch-out must be within ${maxMinutes} minutes from punch-in` });
        }
      }
    }
    const photoUrl = req.file ? `/uploads/${req.file.filename}` : null;


    let breakTotalSeconds = Number(record.breakTotalSeconds || 0);
    if (record.isOnBreak && record.breakStartedAt) {
      breakTotalSeconds += diffSeconds(new Date(record.breakStartedAt), now);
    }

    // Calculate attendance status based on shift template rules
    const punchedInAt = new Date(record.punchedInAt);
    const totalWorkSeconds = diffSeconds(punchedInAt, now) - breakTotalSeconds;
    const totalWorkMinutes = Math.floor(totalWorkSeconds / 60);
    const totalWorkHours = totalWorkSeconds / 3600;

    // Use centralized services for OT and Early Exit
    const { calculateOvertime } = require('../services/overtimeService');
    const earlyExitService = require('../services/earlyExitService');
    const orgAccount = await OrgAccount.findByPk(req.user.orgAccountId);

    const daysInMonth = new Date(now.getFullYear(), now.getMonth() + 1, 0).getDate();

    // 1. Overtime Calculation
    const otResult = await calculateOvertime({
      userId: req.user.id,
      orgAccountId: req.user.orgAccountId,
      date: key,
      totalWorkHours: totalWorkHours,
      punchedInAt: record.punchedInAt,
      punchedOutAt: now
    }, orgAccount, daysInMonth, now);

    // 2. Early Exit Calculation
    const eeResult = await earlyExitService.calculateEarlyExit({
      userId: req.user.id,
      orgAccountId: req.user.orgAccountId,
      date: key,
      punchedOutAt: now
    }, orgAccount, daysInMonth, now);

    // 3. Break Deduction Calculation
    const breakService = require('../services/breakService');
    const breakResult = await breakService.calculateBreakDeduction(record, orgAccount, daysInMonth, now);

    let status = otResult.status || 'present';
    if (record.earlyOvertimeMinutes > 0) {
      status = 'overtime';
    }

    let finalPunchStatus = status.toUpperCase();
    try {
      const { LatePunchApproval } = require('../models');
      const lateAppr = await LatePunchApproval.findOne({ where: { userId: req.user.id, date: key } });
      if (lateAppr) {
        if (lateAppr.status === 'REJECTED') finalPunchStatus = 'REJECTED';
        else if (lateAppr.status === 'PENDING') finalPunchStatus = 'PENDING_APPROVAL';
      } else if (record.status === 'REJECTED' || record.status === 'PENDING_APPROVAL') {
        finalPunchStatus = record.status;
      }
    } catch (_) {}

    const address = req.body?.address ? String(req.body.address) : null;
    const newSource = (record.source && record.source !== 'mobile') ? 'hybrid' : (record.source || 'mobile');

    await record.update({
      punchedOutAt: now,
      punchOutPhotoUrl: photoUrl,
      isOnBreak: false,
      breakStartedAt: null,
      breakTotalSeconds,
      status: finalPunchStatus,
      totalWorkHours: totalWorkHours,
      overtimeMinutes: otResult.overtimeMinutes || 0,
      overtimeAmount: otResult.overtimeAmount || 0,
      overtimeRuleId: otResult.overtimeRuleId || null,
      earlyExitMinutes: eeResult.earlyExitMinutes || 0,
      earlyExitAmount: eeResult.earlyExitAmount || 0,
      earlyExitRuleId: eeResult.earlyExitRuleId || null,
      breakDeductionAmount: breakResult.breakDeductionAmount || 0,
      breakRuleId: breakResult.breakRuleId || null,
      excessBreakMinutes: breakResult.excessBreakMinutes || 0,
      punchOutLatitude: lat,
      punchOutLongitude: lng,
      punchOutAddress: address,
      source: newSource
    });

    logAudit({
      req,
      action: 'ATTENDANCE_PUNCH_OUT',
      remarks: `Staff punched out at ${now.toISOString()} on ${key}. Status: ${status.toUpperCase()}.`,
      details: { attendanceId: record.id, date: key, totalWorkHours, status }
    });
    return res.json({ success: true, attendance: record });
  } catch (e) {
    console.error('[punch-out] ERROR:', e);
    return res.status(500).json({ success: false, message: e?.message || 'Punch-out failed' });
  }
});

// Get attendance report for a specific date
router.get('/report', async (req, res) => {
  try {
    let date = req.query.date;
    if (!date) {
      return res.status(400).json({ success: false, message: 'Date parameter required' });
    }

    // Handle different date formats
    let formattedDate;
    if (/^\d{4}-\d{2}-\d{2}$/.test(date)) {
      formattedDate = date; // Already in YYYY-MM-DD format
    } else if (/^\d{2}-\d{2}-\d{4}$/.test(date)) {
      // Convert DD-MM-YYYY to YYYY-MM-DD
      const [day, month, year] = date.split('-');
      formattedDate = `${year}-${month}-${day}`;
    } else {
      return res.status(400).json({ success: false, message: 'Valid date required (YYYY-MM-DD or DD-MM-YYYY)' });
    }

    console.log('Fetching attendance for date:', date, 'formatted as:', formattedDate, 'user:', req.user.id);

    const record = await Attendance.findOne({ where: { userId: req.user.id, date: formattedDate } });

    console.log('Found record:', record ? 'YES' : 'NO');
    if (record) {
      console.log('Record data:', {
        id: record.id,
        userId: record.userId,
        date: record.date,
        punchedInAt: record.punchedInAt,
        punchedOutAt: record.punchedOutAt,
        breakTotalSeconds: record.breakTotalSeconds,
        isOnBreak: record.isOnBreak,
        breakStartedAt: record.breakStartedAt
      });
    } else {
      // Try to find any record for this user around this date (for debugging)
      const nearbyRecords = await Attendance.findAll({
        where: {
          userId: req.user.id,
          date: {
            [Op.between]: [
              new Date(new Date(formattedDate).getTime() - 7 * 24 * 60 * 60 * 1000).toISOString().split('T')[0],
              new Date(new Date(formattedDate).getTime() + 7 * 24 * 60 * 60 * 1000).toISOString().split('T')[0]
            ]
          }
        },
        limit: 5
      });
      console.log('Nearby records found:', nearbyRecords.length);
      nearbyRecords.forEach(r => console.log(`- ${r.date}: ${r.punchedInAt ? 'PUNCHED IN' : 'NO PUNCH IN'}`));
    }

    if (!record) {
      return res.json({
        success: true,
        data: {
          punchIn: null,
          punchOut: null,
          breakDuration: null
        }
      });
    }

    // Get max break duration setting and template rule
    const maxBreakSetting = await AppSetting.findOne({ where: { key: 'MAX_BREAK_DURATION' } });
    const maxBreakMinutes = maxBreakSetting ? parseInt(maxBreakSetting.value) : 0;
    const tpl = await getEffectiveTemplate(req.user.id);
    const effectiveHoursRule = tpl ? (tpl.effectiveHoursRule ?? tpl.effective_hours_rule ?? null) : null;
    const REQUIRED_WORK_SECONDS = await getRequiredWorkSecondsFor(req.user.id, formattedDate);

    // If admin marked LEAVE explicitly, reflect directly in report with zeroes
    if (Number(record.breakTotalSeconds) === -1 || String(record.status || '').toLowerCase() === 'leave') {
      const data = {
        punchIn: null,
        punchOut: null,
        breakDuration: 0,
        breakDurationSeconds: 0,
        effectiveWorkingHours: 0,
        maxBreakAllowedMinutes: maxBreakMinutes,
      };
      return res.json({ success: true, data });
    }

    // Calculate effective working hours
    let effectiveWorkingHours = 0;
    if (record.punchedInAt && record.punchedOutAt) {
      const totalWorkSeconds = diffSeconds(new Date(record.punchedInAt), new Date(record.punchedOutAt));
      const actualBreakSeconds = record.breakTotalSeconds || 0;
      const effectiveWorkSeconds = computeEffectiveWorkingSeconds({
        totalWorkSeconds,
        actualBreakSeconds,
        requiredWorkSeconds: REQUIRED_WORK_SECONDS,
        maxBreakMinutes,
        effectiveHoursRule,
      });
      effectiveWorkingHours = effectiveWorkSeconds / 3600;

      console.log(`Effective hours calculation: Total=${Math.floor(totalWorkSeconds / 60)}min, Break=${Math.floor(actualBreakSeconds / 60)}min, Rule=${effectiveHoursRule || 'default'}, MaxAllowed=${maxBreakMinutes}min, Effective=${effectiveWorkingHours.toFixed(2)}hr`);
    }

    const data = {
      punchIn: record.punchedInAt,
      punchOut: record.punchedOutAt,
      breakDuration: record.breakTotalSeconds ? Math.floor(record.breakTotalSeconds / 60) : 0,
      breakDurationSeconds: record.breakTotalSeconds || 0,
      effectiveWorkingHours: effectiveWorkingHours,
      maxBreakAllowedMinutes: maxBreakMinutes
    };

    console.log('Returning data:', data);

    return res.json({ success: true, data });
  } catch (e) {
    console.error('Attendance report error:', e);
    return res.status(500).json({ success: false, message: 'Failed to fetch attendance report' });
  }
});

// Get weekly attendance data
router.get('/weekly', async (req, res) => {
  try {
    const { startDate, endDate } = req.query;

    if (!startDate || !endDate || !/^\d{4}-\d{2}-\d{2}$/.test(startDate) || !/^\d{4}-\d{2}-\d{2}$/.test(endDate)) {
      return res.status(400).json({ success: false, message: 'Valid start and end dates required (YYYY-MM-DD)' });
    }

    const records = await Attendance.findAll({
      where: {
        userId: req.user.id,
        date: {
          [Op.between]: [startDate, endDate]
        }
      },
      order: [['date', 'ASC']]
    });

    // Get max break duration setting and template rule
    const maxBreakSetting = await AppSetting.findOne({ where: { key: 'MAX_BREAK_DURATION' } });
    const maxBreakMinutes = maxBreakSetting ? parseInt(maxBreakSetting.value) : 0;

    // Get effective hours rule from template
    const tpl = await getEffectiveTemplate(req.user.id);
    const effectiveHoursRule = tpl ? (tpl.effectiveHoursRule ?? tpl.effective_hours_rule ?? null) : null;

    console.log('Weekly calculation - Max break allowed:', maxBreakMinutes, 'minutes');

    // Calculate weekly hours for each day using effective working hours
    const weeklyHours = [];
    const start = new Date(startDate);
    const end = new Date(endDate);

    console.log(`Found ${records.length} attendance records for user ${req.user.id} from ${startDate} to ${endDate}`);
    console.log('Records:', records.map(r => ({ date: r.date, punchedInAt: r.punchedInAt, punchedOutAt: r.punchedOutAt })));

    for (let d = new Date(start); d <= end; d.setDate(d.getDate() + 1)) {
      const dateStr = isoDate(d);
      const record = records.find(r => r.date === dateStr);

      console.log(`Processing date ${dateStr}, record found:`, !!record);

      if (record && record.punchedInAt && record.punchedOutAt) {
        // Calculate total work time (punch out - punch in)
        const totalWorkSeconds = diffSeconds(new Date(record.punchedInAt), new Date(record.punchedOutAt));
        const actualBreakSeconds = record.breakTotalSeconds || 0;

        const effectiveWorkSeconds = computeEffectiveWorkingSeconds({
          totalWorkSeconds,
          actualBreakSeconds,
          requiredWorkSeconds: await getRequiredWorkSecondsFor(req.user.id, dateStr),
          maxBreakMinutes,
          effectiveHoursRule,
        });
        const effectiveHours = effectiveWorkSeconds / 3600;

        console.log(`Date ${dateStr}: Total=${Math.floor(totalWorkSeconds / 60)}min, Break=${Math.floor(actualBreakSeconds / 60)}min, Rule=${effectiveHoursRule || 'default'}, MaxAllowed=${maxBreakMinutes}min, Effective=${effectiveHours.toFixed(2)}hr`);

        weeklyHours.push(effectiveHours);
      } else {
        console.log(`Date ${dateStr}: No complete attendance record (punchedInAt: ${record?.punchedInAt}, punchedOutAt: ${record?.punchedOutAt})`);
        weeklyHours.push(0);
      }
    }

    return res.json({
      success: true,
      data: {
        weeklyHours,
        startDate,
        endDate,
        maxBreakMinutes
      }
    });
  } catch (e) {
    console.error('Weekly attendance error:', e);
    return res.status(500).json({ success: false, message: 'Failed to fetch weekly attendance' });
  }
});

// Generate and download PDF attendance report
router.get('/report/pdf', async (req, res) => {
  try {
    const date = req.query.date;
    if (!date || !/^\d{4}-\d{2}-\d{2}$/.test(date)) {
      return res.status(400).json({ success: false, message: 'Valid date required (YYYY-MM-DD)' });
    }

    const record = await Attendance.findOne({ where: { userId: req.user.id, date } });

    if (!record) {
      return res.status(404).json({ success: false, message: 'No attendance record found for this date' });
    }

    // Generate PDF HTML
    const html = `
      <!DOCTYPE html>
      <html>
      <head>
        <meta charset="utf-8">
        <title>Attendance Report - ${date}</title>
        <style>
          body { font-family: Arial, sans-serif; margin: 20px; }
          .header { text-align: center; margin-bottom: 30px; }
          .header h1 { color: #125EC9; }
          .info-table { width: 100%; border-collapse: collapse; margin-bottom: 20px; }
          .info-table th, .info-table td { border: 1px solid #ddd; padding: 12px; text-align: left; }
          .info-table th { background-color: #125EC9; color: white; }
          .footer { margin-top: 30px; text-align: center; color: #666; }
        </style>
      </head>
      <body>
        <div class="header">
          <h1>Attendance Report</h1>
          <p>Date: ${date}</p>
        </div>
        
        <table class="info-table">
          <tr>
            <th>Field</th>
            <th>Details</th>
          </tr>
          <tr>
            <td>Punch In</td>
            <td>${record.punchedInAt ? new Date(record.punchedInAt).toLocaleString() : '--'}</td>
          </tr>
          <tr>
            <td>Punch Out</td>
            <td>${record.punchedOutAt ? new Date(record.punchedOutAt).toLocaleString() : '--'}</td>
          </tr>
          <tr>
            <td>Break Duration</td>
            <td>${record.breakTotalSeconds ?
        (record.breakTotalSeconds < 60 ?
          `${record.breakTotalSeconds} sec` :
          `${Math.floor(record.breakTotalSeconds / 60)} min ${record.breakTotalSeconds % 60} sec`) :
        '0 min'}</td>
          </tr>
          <tr>
            <td>Total Work Hours</td>
            <td>${record.punchedInAt && record.punchedOutAt ?
        `${Math.floor((new Date(record.punchedOutAt) - new Date(record.punchedInAt)) / 3600000)} hours` : '--'}</td>
          </tr>
        </table>
        
        <div class="footer">
          <p>Generated on: ${new Date().toLocaleString()}</p>
          <p>ThinkTech Attendance System</p>
        </div>
      </body>
      </html>
    `;

    // Launch Puppeteer with Windows-compatible configuration
    const browser = await puppeteer.launch({
      headless: true,
      args: [
        '--no-sandbox',
        '--disable-setuid-sandbox',
        '--disable-dev-shm-usage',
        '--disable-accelerated-2d-canvas',
        '--no-first-run',
        '--no-zygote',
        '--single-process',
        '--disable-gpu'
      ]
    });

    const page = await browser.newPage();
    await page.setContent(html, { waitUntil: 'networkidle0' });

    const pdf = await page.pdf({
      format: 'A4',
      printBackground: true,
      margin: {
        top: '20mm',
        right: '20mm',
        bottom: '20mm',
        left: '20mm'
      }
    });

    await browser.close();

    // Set headers for PDF download
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', `attachment; filename=attendance-report-${date}.pdf`);
    res.setHeader('Content-Length', pdf.length);

    res.send(pdf);
  } catch (e) {
    console.error('PDF generation error:', e);

    // Fallback: return HTML if PDF generation fails
    if (e.message.includes('Puppeteer') || e.message.includes('browser')) {
      const record = await Attendance.findOne({ where: { userId: req.user.id, date: req.query.date } });
      const html = `
        <!DOCTYPE html>
        <html>
        <head>
          <meta charset="utf-8">
          <title>Attendance Report - ${req.query.date}</title>
          <style>
            body { font-family: Arial, sans-serif; margin: 20px; }
            .header { text-align: center; margin-bottom: 30px; }
            .header h1 { color: #125EC9; }
            .info-table { width: 100%; border-collapse: collapse; margin-bottom: 20px; }
            .info-table th, .info-table td { border: 1px solid #ddd; padding: 12px; text-align: left; }
            .info-table th { background-color: #125EC9; color: white; }
            .footer { margin-top: 30px; text-align: center; color: #666; }
          </style>
        </head>
        <body>
          <div class="header">
            <h1>Attendance Report</h1>
            <p>Date: ${req.query.date}</p>
            <p><strong>Note: PDF generation failed. Please print this page as PDF.</strong></p>
          </div>
          
          <table class="info-table">
            <tr>
              <th>Field</th>
              <th>Details</th>
            </tr>
            <tr>
              <td>Punch In</td>
              <td>${record.punchedInAt ? new Date(record.punchedInAt).toLocaleString() : '--'}</td>
            </tr>
            <tr>
              <td>Punch Out</td>
              <td>${record.punchedOutAt ? new Date(record.punchedOutAt).toLocaleString() : '--'}</td>
            </tr>
            <tr>
              <td>Break Duration</td>
              <td>${record.breakTotalSeconds ? `${Math.floor(record.breakTotalSeconds / 60)} min ${record.breakTotalSeconds % 60} sec` : '0 min'}</td>
            </tr>
            <tr>
              <td>Total Work Hours</td>
              <td>${record.punchedInAt && record.punchedOutAt ?
          `${Math.floor((new Date(record.punchedOutAt) - new Date(record.punchedInAt)) / 3600000)} hours` : '--'}</td>
            </tr>
          </table>
          
          <div class="footer">
            <p>Generated on: ${new Date().toLocaleString()}</p>
            <p>ThinkTech Attendance System</p>
          </div>
        </body>
        </html>
      `;

      res.setHeader('Content-Type', 'text/html');
      res.setHeader('Content-Disposition', `inline; filename=attendance-report-${req.query.date}.html`);
      return res.send(html);
    }

    return res.status(500).json({ success: false, message: 'Failed to generate PDF report' });
  }
});

// Set maximum allowed break duration (admin only)
router.put('/settings/max-break', async (req, res) => {
  try {
    const { maxBreakMinutes } = req.body;

    if (typeof maxBreakMinutes !== 'number' || maxBreakMinutes < 0) {
      return res.status(400).json({ success: false, message: 'Valid maxBreakMinutes required' });
    }

    // Update or create the setting
    await AppSetting.upsert({
      key: 'MAX_BREAK_DURATION',
      value: String(maxBreakMinutes)
    });

    return res.json({
      success: true,
      message: 'Maximum break duration updated successfully',
      maxBreakMinutes
    });
  } catch (e) {
    console.error('Update max break error:', e);
    return res.status(500).json({ success: false, message: 'Failed to update max break duration' });
  }
});

// Get maximum allowed break duration
router.get('/settings/max-break', async (req, res) => {
  try {
    const setting = await AppSetting.findOne({ where: { key: 'MAX_BREAK_DURATION' } });
    const maxBreakMinutes = setting ? parseInt(setting.value) : 0;

    return res.json({
      success: true,
      data: { maxBreakMinutes }
    });
  } catch (e) {
    console.error('Get max break error:', e);
    return res.status(500).json({ success: false, message: 'Failed to get max break duration' });
  }
});

// Helper function to get current max break setting
const getCurrentMaxBreakMinutes = async () => {
  try {
    const setting = await AppSetting.findOne({ where: { key: 'MAX_BREAK_DURATION' } });
    return setting ? parseInt(setting.value) : 0;
  } catch (e) {
    console.error('Error getting max break setting:', e);
    return 0;
  }
};

// Helper function to calculate effective working hours
const calculateEffectiveWorkingHours = (punchedInAt, punchedOutAt, breakTotalSeconds, maxBreakMinutes = 0) => {
  if (!punchedInAt || !punchedOutAt) return 0;

  const totalWorkSeconds = diffSeconds(new Date(punchedInAt), new Date(punchedOutAt));
  const maxBreakSeconds = maxBreakMinutes * 60;

  // Only deduct break time that exceeds the allowed maximum
  const deductibleBreakSeconds = Math.max(0, (breakTotalSeconds || 0) - maxBreakSeconds);
  const effectiveWorkSeconds = Math.max(0, totalWorkSeconds - deductibleBreakSeconds);

  return effectiveWorkSeconds / 3600; // Convert to hours
};

// Get user attendance data for salary calculation
router.get('/user/:userId', async (req, res) => {
  try {
    const { userId } = req.params;
    const { year, month } = req.query;

    if (!year || !month) {
      return res.status(400).json({ success: false, message: 'Year and month are required' });
    }

    // Parse year and month
    const yearNum = parseInt(year);
    const monthNum = parseInt(month);

    if (isNaN(yearNum) || isNaN(monthNum) || monthNum < 1 || monthNum > 12) {
      return res.status(400).json({ success: false, message: 'Invalid year or month' });
    }

    // Get all attendance records for the user in the specified month
    const startDate = new Date(yearNum, monthNum - 1, 1);
    const endDate = new Date(yearNum, monthNum, 0); // Last day of month

    const lookupStartDate = new Date(startDate);
    lookupStartDate.setDate(lookupStartDate.getDate() - 5);

    const attendanceRecords = await Attendance.findAll({
      where: {
        userId: userId,
        date: {
          [Op.between]: [lookupStartDate, endDate]
        }
      },
      order: [['date', 'ASC']]
    });

    // Fetch RMO Settings
    const rmoSettingsRow = await AppSetting.findOne({ where: { key: 'rmo_settings' } });
    const rmoSettings = rmoSettingsRow ? JSON.parse(rmoSettingsRow.value) : { targetHours: 480, staffIds: [] };
    const isRmo = Array.isArray(rmoSettings?.staffIds) && rmoSettings.staffIds.map(Number).includes(Number(userId));

    // Get leave requests for this month
    const leaveRequests = await LeaveRequest.findAll({
      where: {
        userId: userId,
        startDate: {
          [Op.between]: [startDate, endDate]
        },
        status: 'approved'
      },
      order: [['startDate', 'ASC']]
    });

    // Process attendance records to determine status for each day
    const processedRecords = [];

    for (let day = 1; day <= endDate.getDate(); day++) {
      const currentDate = new Date(yearNum, monthNum - 1, day);
      const dateStr = formatDate(currentDate);

      // Check if there's an attendance record for this date
      const attendance = attendanceRecords.find(record => {
        const recordDate = formatDate(record.date);
        return recordDate === dateStr;
      });

      // Check if there's an approved leave for this date
      const leave = leaveRequests.find(leave => {
        const leaveStart = new Date(leave.startDate).toISOString().split('T')[0];
        const leaveEnd = new Date(leave.endDate).toISOString().split('T')[0];
        return dateStr >= leaveStart && dateStr <= leaveEnd;
      });

      let status = 'absent'; // Default status
      let matchedRmoSession = null;

      if (isRmo) {
        // Find if any RMO multi-day shift covers dateStr
        matchedRmoSession = attendanceRecords.find(record => {
          if (!record.punchedInAt) return false;
          const inDateStr = new Date(record.punchedInAt).toISOString().split('T')[0];
          if (record.punchedOutAt) {
            const outDateStr = new Date(record.punchedOutAt).toISOString().split('T')[0];
            return dateStr >= inDateStr && dateStr <= outDateStr;
          } else {
            // Still active/ongoing: up to 5 days
            const inDate = new Date(record.punchedInAt);
            const diffDays = Math.floor((currentDate - inDate) / (1000 * 60 * 60 * 24));
            return dateStr >= inDateStr && diffDays >= 0 && diffDays < 5;
          }
        });
      }

      if (leave) {
        // If there's an approved leave, mark as leave
        status = 'leave';
      } else if (matchedRmoSession) {
        // If covered by RMO shift
        status = matchedRmoSession.status ? String(matchedRmoSession.status).toLowerCase() : 'present';
        if (status !== 'present' && status !== 'half_day' && status !== 'overtime') {
          status = 'present';
        }
      } else if (attendance) {
        // Determine status based on attendance data
        if (attendance.punchedInAt && attendance.punchedOutAt) {
          status = 'present';
        } else if (attendance.punchedInAt && !attendance.punchedOutAt) {
          status = 'half_day';
        } else if (attendance.leaveType) {
          status = 'leave';
        }
      } else {
        // Check if it's a weekend
        const dayOfWeek = currentDate.getDay();
        if (dayOfWeek === 0 || dayOfWeek === 6) { // Sunday or Saturday
          status = 'weekly_off';
        }
      }

      processedRecords.push({
        date: dateStr,
        status: status,
        checkIn: matchedRmoSession?.punchedInAt || attendance?.punchedInAt || null,
        checkOut: matchedRmoSession?.punchedOutAt || attendance?.punchedOutAt || null,
        leaveType: leave?.leaveType || matchedRmoSession?.leaveType || attendance?.leaveType || null,
        leaveReason: leave?.reason || matchedRmoSession?.note || attendance?.note || null
      });
    }

    res.json({
      success: true,
      data: processedRecords
    });

  } catch (error) {
    console.error('Error fetching user attendance:', error);
    res.status(500).json({ success: false, message: 'Internal server error' });
  }
});

// Location ping endpoint for tracking staff between punch-in and punch-out
router.post('/ping', async (req, res) => {
  try {
    const { latitude, longitude, accuracy, source, address } = req.body || {};

    // Validate required fields
    if (!latitude || !longitude) {
      return res.status(400).json({
        success: false,
        message: 'Latitude and longitude are required'
      });
    }

    // Validate coordinates
    const lat = parseFloat(latitude);
    const lng = parseFloat(longitude);

    if (isNaN(lat) || isNaN(lng) || lat < -90 || lat > 90 || lng < -180 || lng > 180) {
      return res.status(400).json({
        success: false,
        message: 'Invalid latitude or longitude values'
      });
    }

    // Create location ping record
    const locationPing = await LocationPing.create({
      userId: req.user.id,
      latitude: lat,
      longitude: lng,
      accuracyMeters: accuracy ? parseInt(accuracy) : null,
      address: address ? String(address).slice(0, 255) : null,
      source: source || 'mobile'
    });
    await touchDeviceInfo(req);

    console.log(`Location ping recorded for user ${req.user.id}:`, {
      latitude: lat,
      longitude: lng,
      accuracy: accuracy,
      source: source
    });

    res.json({
      success: true,
      message: 'Location ping recorded successfully',
      data: {
        id: locationPing.id,
        timestamp: locationPing.createdAt
      }
    });

  } catch (error) {
    console.error('Location ping error:', error);
    res.status(500).json({
      success: false,
      message: 'Failed to record location ping'
    });
  }
});

// Auto-punchout function to be called by cron job
async function processAutoPunchouts() {
  try {
    console.log('Starting auto-punchout process...');

    const now = new Date();
    const today = todayKey(now);

    // Find all staff who are punched in but not punched out today
    const pendingAttendances = await Attendance.findAll({
      where: {
        dateKey: today,
        punchedInAt: { [Op.not]: null },
        punchedOutAt: null,
        isOnBreak: false
      },
      include: [
        {
          model: StaffShiftAssignment,
          as: 'shiftAssignment',
          include: [
            {
              model: ShiftTemplate,
              as: 'template',
              where: { autoPunchoutAfterShiftEnd: { [Op.not]: null } }
            }
          ]
        }
      ]
    });

    console.log(`Found ${pendingAttendances.length} pending attendances for auto-punchout`);

    for (const attendance of pendingAttendances) {
      const shiftTemplate = attendance.shiftAssignment?.template;

      if (!shiftTemplate || !shiftTemplate.autoPunchoutAfterShiftEnd) continue;

      // Calculate shift end time
      const punchedInAt = new Date(attendance.punchedInAt);
      let shiftEndTime;

      if (shiftTemplate.shiftType === 'fixed' && shiftTemplate.startTime && shiftTemplate.endTime) {
        // For fixed shifts, use the defined end time
        const [hours, minutes, seconds] = shiftTemplate.endTime.split(':').map(Number);
        shiftEndTime = new Date(punchedInAt);
        shiftEndTime.setHours(hours, minutes, seconds || 0, 0);

        // Handle overnight shifts
        if (shiftEndTime < punchedInAt) {
          shiftEndTime.setDate(shiftEndTime.getDate() + 1);
        }
      } else {
        // For open shifts, calculate based on work minutes
        const workMinutes = shiftTemplate.workMinutes || 480; // Default 8 hours
        shiftEndTime = new Date(punchedInAt.getTime() + workMinutes * 60 * 1000);
      }

      // Calculate auto-punchout time (shift end + configured hours)
      const autoPunchoutTime = new Date(shiftEndTime.getTime() + (shiftTemplate.autoPunchoutAfterShiftEnd * 60 * 60 * 1000));

      // Check if it's time to auto-punchout
      if (now >= autoPunchoutTime) {
        console.log(`Auto-punching out user ${attendance.userId} at ${now.toISOString()}`);

        // Calculate work duration and attendance status
        const totalWorkSeconds = (now.getTime() - punchedInAt.getTime()) / 1000;
        const totalWorkMinutes = Math.floor(totalWorkSeconds / 60);
        const totalWorkHours = totalWorkSeconds / 3600;

        let status = 'present';
        let overtimeMinutes = 0;

        // Use shift template rules for attendance calculation
        let effectiveHalfDayMins = totalWorkMinutes;
        if (shiftTemplate.calculateHalfDayFromShiftStart && shiftTemplate.startTime && attendance.punchedInAt) {
          try {
            const [sh, sm] = shiftTemplate.startTime.split(':').map(Number);
            const shiftStartMs = dayjs(attendance.date || attendance.punchedInAt).hour(sh).minute(sm).second(0).valueOf();
            const inMs = new Date(attendance.punchedInAt).getTime();
            const outMs = now.getTime();
            if (inMs > shiftStartMs) {
              const spanMinutes = Math.max(0, Math.floor((outMs - shiftStartMs) / 60000));
              effectiveHalfDayMins = spanMinutes;
            }
          } catch (_) {}
        }
        if (shiftTemplate.halfDayThresholdMinutes && effectiveHalfDayMins < shiftTemplate.halfDayThresholdMinutes) {
          status = 'half_day';
        } else if (totalWorkMinutes < 60) { // Less than 1 hour
          status = 'absent';
        } else if (shiftTemplate.overtimeStartMinutes && totalWorkMinutes > shiftTemplate.overtimeStartMinutes) {
          status = 'overtime'; // Status includes overtime
        } else {
          status = 'present';
        }

        // Calculate overtime
        if (shiftTemplate.overtimeStartMinutes && totalWorkMinutes > shiftTemplate.overtimeStartMinutes) {
          overtimeMinutes = totalWorkMinutes - shiftTemplate.overtimeStartMinutes;
        }

        // Update attendance record
        await attendance.update({
          punchedOutAt: now,
          punchOutPhotoUrl: null, // No photo for auto-punchout
          isOnBreak: false,
          breakStartedAt: null,
          breakTotalSeconds: 0,
          status: status,
          totalWorkHours: totalWorkHours,
          overtimeMinutes: overtimeMinutes,
          autoPunchout: true, // Mark as auto-punchout
        });

        console.log(`Auto-punchout completed for user ${attendance.userId}: ${status}, ${totalWorkMinutes} mins worked, ${overtimeMinutes} mins overtime`);
      }
    }

    console.log('Auto-punchout process completed');
  } catch (error) {
    console.error('Auto-punchout process error:', error);
  }
}

// Manual endpoint to trigger auto-punchout (for testing)
router.post('/auto-punchout', async (req, res) => {
  try {
    const orgId = requireOrg(req, res);
    if (!orgId) return;

    // Only allow admin users to trigger auto-punchout
    if (!req.user.roles || !req.user.roles.includes('admin')) {
      return res.status(403).json({
        success: false,
        message: 'Admin access required'
      });
    }

    await processAutoPunchouts();

    res.json({
      success: true,
      message: 'Auto-punchout process completed'
    });
  } catch (error) {
    console.error('Auto-punchout endpoint error:', error);
    res.status(500).json({
      success: false,
      message: 'Failed to process auto-punchout'
    });
  }
});

router.post('/qr-punch', upload.single('photo'), async (req, res) => {
  try {
    const dateKey = todayKey();

    // Check Outdoor Duty request for today
    const odReq = await OutdoorDutyRequest.findOne({
      where: { userId: req.user.id, date: dateKey, orgAccountId: req.user.orgAccountId }
    });
    if (odReq && odReq.status !== 'APPROVED') {
      return res.status(403).json({
        success: false,
        message: 'Outdoor request not approved.. please contact administrator'
      });
    }

    const access = await getQrPunchRestriction(req.user.id, req.user.orgAccountId);
    if (access.restricted) {
      return res.status(403).json({ success: false, message: access.message });
    }

    const { token } = req.body;
    if (!token) {
      return res.status(400).json({ success: false, message: 'QR token is required' });
    }

    // Fetch QR config (zones array first, then fallback to single config)
    let matchedZone = null;
    
    const zonesRow = await AppSetting.findOne({ where: { key: 'qr_attendance_zones', orgAccountId: req.user.orgAccountId } });
    if (zonesRow) {
      const zones = JSON.parse(zonesRow.value);
      matchedZone = zones.find(z => z.token === token);
    }
    
    if (!matchedZone) {
      // Fallback/Migration check
      const legacyRow = await AppSetting.findOne({ where: { key: 'qr_attendance_config', orgAccountId: req.user.orgAccountId } });
      if (legacyRow) {
        const legacyConfig = JSON.parse(legacyRow.value);
        if (legacyConfig.token === token) {
          // Convert legacy to a zone structure for verification
          matchedZone = {
            id: 'zone_default',
            name: 'Main Office',
            token: legacyConfig.token,
            latitude: legacyConfig.latitude != null ? Number(legacyConfig.latitude) : null,
            longitude: legacyConfig.longitude != null ? Number(legacyConfig.longitude) : null,
            radiusMeters: legacyConfig.radiusMeters != null ? Number(legacyConfig.radiusMeters) : 100,
            active: legacyConfig.active !== false,
            assignedUserIds: [] // Legacy has no user assignment restrictions initially
          };
        }
      }
    }

    if (!matchedZone) {
      return res.status(400).json({ success: false, message: 'Invalid or expired QR token.' });
    }

    if (!matchedZone.active) {
      return res.status(400).json({ success: false, message: 'QR attendance zone is inactive.' });
    }

    // Verify staff assignment: jo qr jo staff ko denge vo usi mai attendence kar payega
    const isDefaultZoneWithoutAssignments = matchedZone.id === 'zone_default' && (!matchedZone.assignedUserIds || matchedZone.assignedUserIds.length === 0);
    if (!isDefaultZoneWithoutAssignments) {
      const isAssigned = Array.isArray(matchedZone.assignedUserIds) && matchedZone.assignedUserIds.map(Number).includes(Number(req.user.id));
      if (!isAssigned) {
        return res.status(403).json({ success: false, message: `You are not assigned to this QR zone (${matchedZone.name}).` });
      }
    }

    const rawLat = req.body?.lat ?? req.body?.latitude;
    const rawLng = req.body?.lng ?? req.body?.longitude;
    const lat = (rawLat !== undefined && rawLat !== null && rawLat !== '' && Number.isFinite(Number(rawLat))) ? Number(rawLat) : null;
    const lng = (rawLng !== undefined && rawLng !== null && rawLng !== '' && Number.isFinite(Number(rawLng))) ? Number(rawLng) : null;

    // Verify coordinates if configured
    if (matchedZone.latitude != null && matchedZone.longitude != null) {
      if (!Number.isFinite(lat) || !Number.isFinite(lng)) {
        return res.status(400).json({ success: false, message: 'Location is required for QR attendance.' });
      }
      const dist = haversineMeters(lat, lng, Number(matchedZone.latitude), Number(matchedZone.longitude));
      const allowedRadius = Number(matchedZone.radiusMeters || 100);
      if (dist > allowedRadius) {
        return res.status(403).json({
          success: false,
          message: `Outside allowed QR radius. You are ${Math.round(dist)}m away (allowed radius ${Math.round(allowedRadius)}m).`
        });
      }
    }

    let record = await Attendance.findOne({ where: { userId: req.user.id, date: dateKey } });
    let action = 'PUNCH_IN';

    // Night shift lookback / active record lookup
    if (record && !record.punchedOutAt) {
      action = 'PUNCH_OUT';
    } else if (!record) {
      const yesterday = isoDate(addDays(new Date(), -1));
      const prevRecord = await Attendance.findOne({ where: { userId: req.user.id, date: yesterday, punchedOutAt: null } });
      if (prevRecord && prevRecord.punchedInAt) {
        const diffMs = new Date().getTime() - new Date(prevRecord.punchedInAt).getTime();
        if (diffMs > 0 && diffMs <= 24 * 60 * 60 * 1000) {
          record = prevRecord;
          action = 'PUNCH_OUT';
        }
      }
    }

    const now = new Date();
    const photoUrl = req.file ? `/uploads/${req.file.filename}` : null;
    const address = req.body?.address ? String(req.body.address) : null;

    if (action === 'PUNCH_IN') {
      const isH = await isPaidHoliday(req.user.id, dateKey);
      const isWO = await isWeeklyOff(req.user.id, dateKey);
      const hasPayRule = await holidayWorkPayService.getEffectiveRule(req.user.id, dateKey);

      if (!hasPayRule && (isH || isWO)) {
        return res.status(403).json({ success: false, message: 'Punch-in not allowed: No Holiday/Weekly off Work Pay Rule assigned.' });
      }

      // Enforce template rules
      const tpl = await getEffectiveTemplate(req.user.id);
      const shiftTpl = await shiftService.getEffectiveShiftTemplate(req.user.id, dateKey);
      if (tpl) {
        if (!hasPayRule && (tpl.holidaysRule ?? tpl.holidays_rule) === 'disallow' && isH) {
          return res.status(409).json({ success: false, message: 'Punch-in disabled on paid holidays' });
        }
        if (!hasPayRule && isWO) {
          return res.status(409).json({ success: false, message: 'Punch-in disabled on weekly off' });
        }
      }
      if (shiftTpl && (shiftTpl.shiftType === 'fixed' || shiftTpl.shiftType === 'rotational') && shiftTpl.earliestPunchInTime) {
        const nowStr = toHhMmSs(now);
        if (cmpTime(nowStr, shiftTpl.earliestPunchInTime) < 0) {
          return res.status(409).json({ success: false, message: 'Punch-in before earliest allowed time' });
        }
      }
      if (await hasApprovedLeave(req.user.id, dateKey)) {
        return res.status(409).json({ success: false, message: 'You are on leave today' });
      }

      if (record?.source === 'biometric') {
        return res.status(409).json({ success: false, message: 'You have already punched in using biometric device. Mobile punch is disabled for today.' });
      }
      if (record?.punchedInAt) {
        return res.status(409).json({ success: false, message: 'Already punched in today' });
      }

      if (shiftTpl && (shiftTpl.shiftType === 'fixed' || shiftTpl.shiftType === 'rotational') && shiftTpl.latestPunchOutTime) {
        const nowStr = toHhMmSs(now);
        if (cmpTime(nowStr, shiftTpl.latestPunchOutTime) > 0) {
          return res.status(409).json({ success: false, message: 'Punch-out after latest allowed time' });
        }
      }

      record = record
        ? await record.update({ punchedInAt: now, punchInPhotoUrl: photoUrl, orgAccountId: req.user.orgAccountId, latitude: lat, longitude: lng, address })
        : await Attendance.create({ userId: req.user.id, date: dateKey, punchedInAt: now, punchInPhotoUrl: photoUrl, orgAccountId: req.user.orgAccountId, latitude: lat, longitude: lng, address });

      // Calculate Early Overtime
      try {
        const orgAccount = await OrgAccount.findByPk(req.user.orgAccountId);
        const daysInMonth = new Date(now.getFullYear(), now.getMonth() + 1, 0).getDate();
        const eotResult = await earlyOvertimeService.calculateEarlyOvertime({
          userId: req.user.id,
          orgAccountId: req.user.orgAccountId || (await User.findByPk(req.user.id))?.orgAccountId,
          date: dateKey,
          punchedInAt: now
        }, orgAccount, daysInMonth, now);

        if (eotResult && eotResult.earlyOvertimeMinutes > 0) {
          await record.update({
            earlyOvertimeMinutes: eotResult.earlyOvertimeMinutes,
            earlyOvertimeAmount: eotResult.earlyOvertimeAmount,
            earlyOvertimeRuleId: eotResult.ruleId || eotResult.earlyOvertimeRuleId,
            status: 'OVERTIME'
          });
        }
      } catch (eotErr) {
        console.error('QR Early OT error:', eotErr);
      }

      // Calculate Late Punch-In Penalty
      try {
        const orgAccount = await OrgAccount.findByPk(req.user.orgAccountId);
        const daysInMonth = new Date(now.getFullYear(), now.getMonth() + 1, 0).getDate();
        const lpResult = await latePunchInService.calculateLatePenalty({
          userId: req.user.id,
          orgAccountId: req.user.orgAccountId || (await User.findByPk(req.user.id))?.orgAccountId,
          date: dateKey,
          punchedInAt: now
        }, orgAccount, daysInMonth, now);

        if (lpResult && lpResult.isLate) {
          await record.update({
            latePunchInMinutes: lpResult.latePunchInMinutes,
            latePunchInAmount: lpResult.latePunchInAmount,
            latePunchInRuleId: lpResult.latePunchInRuleId,
            isLate: true
          });

          try {
            const { Notification, User, StaffProfile } = require('../models');
            const { Op } = require('sequelize');
            const staff = await User.findByPk(req.user.id, { include: [{ model: StaffProfile, as: 'profile' }] });
            const staffName = staff?.profile?.name || staff?.name || 'Staff';

            const startOfToday = new Date();
            startOfToday.setHours(0, 0, 0, 0);
            const endOfToday = new Date();
            endOfToday.setHours(23, 59, 59, 999);

            const existingNotif = await Notification.findOne({
              where: {
                orgAccountId: req.user.orgAccountId || (await User.findByPk(req.user.id))?.orgAccountId,
                type: 'late',
                message: {
                  [Op.and]: [
                    { [Op.like]: `%${staffName}%` },
                    { [Op.like]: `%checked in late%` }
                  ]
                },
                createdAt: {
                  [Op.between]: [startOfToday, endOfToday]
                }
              }
            });

            let notificationMins = lpResult.latePunchInMinutes;
            try {
              const shiftTpl = await shiftService.getEffectiveShiftTemplate(req.user.id, dateKey);
              if (shiftTpl && shiftTpl.startTime) {
                const punchIn = new Date(now);
                const punchInSec = punchIn.getHours() * 3600 + punchIn.getMinutes() * 60 + punchIn.getSeconds();
                const [sh, sm, ss] = shiftTpl.startTime.split(':').map(Number);
                const shiftStartSec = sh * 3600 + sm * 60 + (ss || 0);
                if (punchInSec > shiftStartSec) {
                  notificationMins = Math.floor((punchInSec - shiftStartSec) / 60);
                }
              }
            } catch (err) {
              console.error('Error calculating floored late minutes:', err);
            }

            const newTitle = 'Late Punch-in Alert (QR)';
            const newMessage = `${staffName} has checked in late via QR today by ${notificationMins} minutes.`;

            if (existingNotif) {
              const shouldMarkUnread = existingNotif.message !== newMessage || existingNotif.title !== newTitle;
              await existingNotif.update({
                title: newTitle,
                message: newMessage,
                isRead: shouldMarkUnread ? false : existingNotif.isRead
              });
            } else {
              await Notification.create({
                orgAccountId: req.user.orgAccountId || (await User.findByPk(req.user.id))?.orgAccountId,
                title: newTitle,
                message: newMessage,
                type: 'late',
                isRead: false
              });
            }
          } catch (notifErr) {
            console.error('[NOTIFICATION] Failed to create QR late notification:', notifErr.message);
          }
        }
      } catch (lpErr) {
        console.error('QR Late Penalty error:', lpErr);
      }

      // Late Arrival Approval check if enabled in settings
      try {
        const lateApprovalService = require('../services/lateApprovalService');
        const lateApprRes = await lateApprovalService.checkAndCreateLateApproval({
          userId: req.user.id,
          orgAccountId: req.user.orgAccountId || (await User.findByPk(req.user.id))?.orgAccountId,
          date: dateKey,
          punchedInAt: now
        });
        if (lateApprRes && lateApprRes.isRequired) {
          await record.update({ status: 'PENDING_APPROVAL' });
        }
      } catch (laErr) {
        console.error('QR Late arrival approval check error:', laErr);
      }

    } else {
      // PUNCH_OUT
      const tpl = await getEffectiveTemplate(req.user.id);
      const shiftTpl = await shiftService.getEffectiveShiftTemplate(req.user.id, record.date);
      const trackInOutEnabled = tpl ? (tpl.trackInOutEnabled ?? tpl.track_in_out_enabled ?? false) : false;
      const allowMultiplePunches = tpl ? (tpl.allowMultiplePunches ?? tpl.allow_multiple_punches ?? false) : true;
      const canTrackOut = trackInOutEnabled || !!shiftTpl || (!tpl && !shiftTpl);

      if (!canTrackOut) {
        return res.status(409).json({ success: false, message: 'Punch-out disabled by your template' });
      }

      if (record.punchedOutAt && !allowMultiplePunches) {
        return res.status(409).json({ success: false, message: 'Multiple punches are not allowed by your template' });
      }

      const hasTimeRestrictions = (shiftTpl && (shiftTpl.minPunchOutAfterMinutes || shiftTpl.maxPunchOutAfterMinutes)) ||
        (tpl && (tpl.minPunchOutAfterMinutes || tpl.maxPunchOutAfterMinutes));

      if (hasTimeRestrictions) {
        const inAt = record.punchedInAt ? new Date(record.punchedInAt) : null;
        if (!inAt) {
          return res.status(409).json({ success: false, message: 'Please punch-in first' });
        }

        const minMinutes = shiftTpl?.minPunchOutAfterMinutes || tpl?.minPunchOutAfterMinutes || 0;
        const maxMinutes = shiftTpl?.maxPunchOutAfterMinutes || tpl?.maxPunchOutAfterMinutes || 0;

        const minMs = Number(minMinutes) * 60000;
        const maxMs = Number(maxMinutes) * 60000;

        if (Number(minMinutes)) {
          if (now.getTime() < inAt.getTime() + minMs) {
            return res.status(409).json({ success: false, message: `Punch-out allowed after ${minMinutes} minutes from punch-in` });
          }
        }
        if (Number(maxMinutes)) {
          if (now.getTime() > inAt.getTime() + maxMs) {
            return res.status(409).json({ success: false, message: `Punch-out must be within ${maxMinutes} minutes from punch-in` });
          }
        }
      }

      let breakTotalSeconds = Number(record.breakTotalSeconds || 0);
      if (record.isOnBreak && record.breakStartedAt) {
        breakTotalSeconds += diffSeconds(new Date(record.breakStartedAt), now);
      }

      const punchedInAt = new Date(record.punchedInAt);
      const totalWorkSeconds = diffSeconds(punchedInAt, now) - breakTotalSeconds;
      const totalWorkMinutes = Math.floor(totalWorkSeconds / 60);
      const totalWorkHours = totalWorkSeconds / 3600;

      const { calculateOvertime } = require('../services/overtimeService');
      const earlyExitService = require('../services/earlyExitService');
      const orgAccount = await OrgAccount.findByPk(req.user.orgAccountId);
      const daysInMonth = new Date(now.getFullYear(), now.getMonth() + 1, 0).getDate();

      const otResult = await calculateOvertime({
        userId: req.user.id,
        orgAccountId: req.user.orgAccountId || (await User.findByPk(req.user.id))?.orgAccountId,
        date: record.date,
        totalWorkHours: totalWorkHours,
        punchedInAt: record.punchedInAt,
        punchedOutAt: now
      }, orgAccount, daysInMonth, now);

      const eeResult = await earlyExitService.calculateEarlyExit({
        userId: req.user.id,
        orgAccountId: req.user.orgAccountId || (await User.findByPk(req.user.id))?.orgAccountId,
        date: record.date,
        punchedOutAt: now
      }, orgAccount, daysInMonth, now);

      const breakService = require('../services/breakService');
      const breakResult = await breakService.calculateBreakDeduction(record, orgAccount, daysInMonth, now);

      let status = otResult.status || 'present';
      if (record.earlyOvertimeMinutes > 0) {
        status = 'overtime';
      }

      await record.update({
        punchedOutAt: now,
        punchOutPhotoUrl: photoUrl,
        isOnBreak: false,
        breakStartedAt: null,
        breakTotalSeconds,
        status: status.toUpperCase(),
        totalWorkHours: totalWorkHours,
        overtimeMinutes: otResult.overtimeMinutes || 0,
        overtimeAmount: otResult.overtimeAmount || 0,
        overtimeRuleId: otResult.overtimeRuleId || null,
        earlyExitMinutes: eeResult.earlyExitMinutes || 0,
        earlyExitAmount: eeResult.earlyExitAmount || 0,
        earlyExitRuleId: eeResult.earlyExitRuleId || null,
        breakDeductionAmount: breakResult.breakDeductionAmount || 0,
        breakRuleId: breakResult.breakRuleId || null,
        excessBreakMinutes: breakResult.excessBreakMinutes || 0,
        punchOutLatitude: lat,
        punchOutLongitude: lng,
        punchOutAddress: address
      });
    }

    logAudit({
      req,
      action: `ATTENDANCE_QR_${action}`,
      remarks: `Staff punched ${action === 'PUNCH_IN' ? 'in' : 'out'} via QR on ${record.date}.`,
      details: { attendanceId: record.id, date: record.date, action, zoneName: matchedZone?.name }
    });
    return res.json({ success: true, action, attendance: record });
  } catch (error) {
    console.error('QR punch error:', error);
    return res.status(500).json({ success: false, message: 'QR punch failed' });
  }
});


// ==================== ATTENDANCE REGULARIZATION ====================
router.post('/regularization', authRequired, tenantEnforce, async (req, res) => {
  try {
    const { date, requestedInTime, requestedOutTime, reason } = req.body;
    if (!date || !reason) {
      return res.status(400).json({ success: false, message: 'Date and reason are required' });
    }

    const reg = await AttendanceRegularization.create({
      orgAccountId: req.user.orgAccountId,
      userId: req.user.id,
      date,
      requestedInTime: requestedInTime || null,
      requestedOutTime: requestedOutTime || null,
      reason,
      status: 'PENDING'
    });

    return res.json({ success: true, message: 'Regularization request submitted successfully', regularization: reg });
  } catch (err) {
    console.error('Error submitting regularization request:', err);
    return res.status(500).json({ success: false, message: 'Failed to submit regularization request' });
  }
});

// Staff checks if Late Arrival Approval is enabled for their organization
router.get('/late-arrival-settings', authRequired, tenantEnforce, async (req, res) => {
  try {
    const orgAccountId = req.user?.orgAccountId || req.tenantOrgAccountId || (await User.findByPk(req.user.id))?.orgAccountId;
    const lateApprovalService = require('../services/lateApprovalService');
    const settings = await lateApprovalService.getSettings(orgAccountId);
    return res.json({ success: true, settings, enabled: Boolean(settings?.enabled) });
  } catch (err) {
    console.error('Error fetching late arrival settings:', err);
    return res.json({ success: true, settings: { enabled: false }, enabled: false });
  }
});

// Staff lists their own Late Punch-In Approval requests
router.get('/late-approval/my', authRequired, tenantEnforce, async (req, res) => {
  try {
    const orgAccountId = req.user?.orgAccountId || req.tenantOrgAccountId || (await User.findByPk(req.user.id))?.orgAccountId;
    const { month, status } = req.query;
    const { Op } = require('sequelize');
    const where = { userId: req.user.id, orgAccountId };
    if (status && status !== 'ALL') where.status = status;
    if (month && /^\d{4}-\d{2}$/.test(month)) {
      const [y, m] = month.split('-').map(Number);
      const lastDay = new Date(y, m, 0).getDate();
      where.date = { [Op.between]: [`${month}-01`, `${month}-${String(lastDay).padStart(2, '0')}`] };
    }
    const list = await LatePunchApproval.findAll({
      where,
      include: [
        {
          model: User,
          as: 'reviewer',
          attributes: ['id', 'phone', 'role'],
          include: [{ model: StaffProfile, as: 'profile', attributes: ['name', 'staffId'] }]
        }
      ],
      order: [['date', 'DESC'], ['createdAt', 'DESC']]
    });
    return res.json({ success: true, list });
  } catch (err) {
    console.error('Error fetching my late punch requests:', err);
    return res.status(500).json({ success: false, message: 'Failed to fetch late punch requests' });
  }
});

router.get('/regularization/my', authRequired, tenantEnforce, async (req, res) => {
  try {
    const { month } = req.query;
    const { Op } = require('sequelize');
    const where = { userId: req.user.id, orgAccountId: req.user.orgAccountId };
    if (month && /^\d{4}-\d{2}$/.test(month)) {
      const [y, m] = month.split('-').map(Number);
      const lastDay = new Date(y, m, 0).getDate();
      where.date = { [Op.between]: [`${month}-01`, `${month}-${String(lastDay).padStart(2, '0')}`] };
    }
    const list = await AttendanceRegularization.findAll({
      where,
      order: [['date', 'DESC'], ['createdAt', 'DESC']]
    });
    return res.json({ success: true, regularizations: list });
  } catch (err) {
    console.error('Error fetching my regularizations:', err);
    return res.status(500).json({ success: false, message: 'Failed to fetch regularization requests' });
  }
});

router.get('/regularization/list', authRequired, tenantEnforce, async (req, res) => {
  try {
    const { month, status } = req.query;
    const { Op } = require('sequelize');
    const where = { orgAccountId: req.user.orgAccountId };
    if (status) where.status = status;
    if (month && /^\d{4}-\d{2}$/.test(month)) {
      const [y, m] = month.split('-').map(Number);
      const lastDay = new Date(y, m, 0).getDate();
      where.date = { [Op.between]: [`${month}-01`, `${month}-${String(lastDay).padStart(2, '0')}`] };
    }

    const list = await AttendanceRegularization.findAll({
      where,
      include: [
        {
          model: User,
          as: 'user',
          attributes: ['id', 'phone', 'role'],
          include: [{
            model: StaffProfile,
            as: 'profile',
            attributes: ['name', 'staffId', 'department', 'designation']
          }]
        },
        {
          model: User,
          as: 'reviewer',
          attributes: ['id', 'phone'],
          include: [{ model: StaffProfile, as: 'profile', attributes: ['name', 'staffId'] }]
        }
      ],
      order: [['date', 'DESC'], ['createdAt', 'DESC']]
    });
    return res.json({ success: true, regularizations: list });
  } catch (err) {
    console.error('Error listing regularizations:', err);
    return res.status(500).json({ success: false, message: 'Failed to list regularization requests' });
  }
});

router.patch('/regularization/:id', authRequired, tenantEnforce, async (req, res) => {
  try {
    const { id } = req.params;
    const { status, adminRemarks } = req.body;
    if (!['APPROVED', 'REJECTED'].includes(status)) {
      return res.status(400).json({ success: false, message: 'Invalid status' });
    }

    const reg = await AttendanceRegularization.findOne({
      where: { id, orgAccountId: req.user.orgAccountId }
    });
    if (!reg) {
      return res.status(404).json({ success: false, message: 'Regularization request not found' });
    }

    await reg.update({
      status,
      adminRemarks: adminRemarks || null,
      reviewedBy: req.user.id,
      reviewedAt: new Date()
    });

    if (status === 'APPROVED') {
      let att = await Attendance.findOne({
        where: { userId: reg.userId, date: reg.date }
      });

      const inDateTime = reg.requestedInTime ? new Date(`${reg.date}T${reg.requestedInTime}`) : null;
      const outDateTime = reg.requestedOutTime ? new Date(`${reg.date}T${reg.requestedOutTime}`) : null;
      let totalWorkHours = null;
      if (inDateTime && outDateTime) {
        totalWorkHours = Number((Math.max(0, (outDateTime - inDateTime) / (1000 * 3600))).toFixed(2));
      }

      if (att) {
        await att.update({
          status: 'PRESENT',
          punchedInAt: inDateTime || att.punchedInAt,
          punchedOutAt: outDateTime || att.punchedOutAt,
          totalWorkHours: totalWorkHours !== null ? totalWorkHours : att.totalWorkHours
        });
      } else {
        await Attendance.create({
          userId: reg.userId,
          date: reg.date,
          status: 'PRESENT',
          punchedInAt: inDateTime,
          punchedOutAt: outDateTime,
          totalWorkHours: totalWorkHours || 8
        });
      }
    }

    return res.json({ success: true, message: `Regularization request ${status.toLowerCase()} successfully`, regularization: reg });
  } catch (err) {
    console.error('Error reviewing regularization:', err);
    return res.status(500).json({ success: false, message: 'Failed to review regularization request' });
  }
});

// ==================== OUTDOOR DUTY (OD) ATTENDANCE ====================
// 1. Staff submits Outdoor Duty Request (Single or Multi-date)
router.post('/outdoor-duty', authRequired, tenantEnforce, upload.single('attachment'), async (req, res) => {
  try {
    const orgAccountId = req.user?.orgAccountId || req.tenantOrgAccountId || (await User.findByPk(req.user.id))?.orgAccountId;
    if (!orgAccountId) {
      return res.status(400).json({ success: false, message: 'Organization ID not found' });
    }
    if (req.user && !req.user.orgAccountId) {
      req.user.orgAccountId = orgAccountId;
    }

    let { dates, fromTime, toTime, reason, visitLocation, clientName, remarks } = req.body;

    if (!reason || !visitLocation) {
      return res.status(400).json({ success: false, message: 'Reason and Visit Location are required' });
    }

    // Parse dates array
    let dateList = [];
    if (Array.isArray(dates)) {
      dateList = dates;
    } else if (typeof dates === 'string') {
      try {
        const parsed = JSON.parse(dates);
        if (Array.isArray(parsed)) dateList = parsed;
        else dateList = [dates];
      } catch (_) {
        dateList = dates.split(',').map(d => d.trim()).filter(Boolean);
      }
    }

    if (!dateList || dateList.length === 0) {
      return res.status(400).json({ success: false, message: 'At least one date is required' });
    }

    // Validation: Block submission if user has already punched in/out or marked attendance on any requested date
    for (const d of dateList) {
      const trimmedDate = String(d).slice(0, 10);
      if (!/^\d{4}-\d{2}-\d{2}$/.test(trimmedDate)) continue;

      const existingAtt = await Attendance.findOne({
        where: {
          orgAccountId,
          userId: req.user.id,
          date: trimmedDate
        }
      });
      const existingPunch = await AttendancePunch.findOne({
        where: {
          orgAccountId,
          userId: req.user.id,
          date: trimmedDate
        }
      });

      const hasAttendancePunch = (existingAtt && (
        existingAtt.punchedInAt ||
        existingAtt.punchedOutAt ||
        ['PRESENT', 'HALF_DAY', 'OVERTIME'].includes(String(existingAtt.status || '').toUpperCase())
      )) || !!existingPunch;

      if (hasAttendancePunch) {
        return res.status(400).json({
          success: false,
          message: `Attendance already marked for ${trimmedDate}. Attendance Pre-Approval cannot be submitted for a date where punch is already recorded.`
        });
      }
    }

    const attachmentUrl = req.file ? `/uploads/${req.file.filename}` : (req.body.attachmentUrl || null);
    const groupId = 'OD-' + Date.now() + '-' + Math.random().toString(36).substr(2, 6);

    const createdRequests = [];
    for (const d of dateList) {
      const trimmedDate = String(d).slice(0, 10);
      if (!/^\d{4}-\d{2}-\d{2}$/.test(trimmedDate)) continue;

      // Check if request already exists for this date and user
      const existing = await OutdoorDutyRequest.findOne({
        where: {
          orgAccountId,
          userId: req.user.id,
          date: trimmedDate
        }
      });

      if (existing) {
        // Update if existing is PENDING or REJECTED
        await existing.update({
          groupId,
          fromTime: fromTime || null,
          toTime: toTime || null,
          reason,
          visitLocation,
          clientName: clientName || null,
          remarks: remarks || null,
          attachmentUrl: attachmentUrl || existing.attachmentUrl,
          status: 'PENDING',
          rejectionReason: null
        });
        createdRequests.push(existing);
      } else {
        const od = await OutdoorDutyRequest.create({
          orgAccountId,
          userId: req.user.id,
          groupId,
          date: trimmedDate,
          fromTime: fromTime || null,
          toTime: toTime || null,
          reason,
          visitLocation,
          clientName: clientName || null,
          remarks: remarks || null,
          attachmentUrl,
          status: 'PENDING'
        });
        createdRequests.push(od);
      }
    }

    return res.json({
      success: true,
      message: `Outdoor duty request submitted successfully for ${createdRequests.length} date(s)`,
      count: createdRequests.length,
      groupId,
      requests: createdRequests
    });
  } catch (err) {
    console.error('Error submitting outdoor duty request:', err);
    return res.status(500).json({ success: false, message: 'Failed to submit outdoor duty request' });
  }
});

// 2. Staff views their own Outdoor Duty Requests
router.get('/outdoor-duty/my', authRequired, tenantEnforce, async (req, res) => {
  try {
    const orgAccountId = req.user?.orgAccountId || req.tenantOrgAccountId || (await User.findByPk(req.user.id))?.orgAccountId;
    const { month, status } = req.query;
    const where = {
      userId: req.user.id,
      orgAccountId
    };

    if (status && status !== 'ALL') where.status = status;
    if (month && /^\d{4}-\d{2}$/.test(month)) {
      const [y, m] = month.split('-').map(Number);
      const lastDay = new Date(y, m, 0).getDate();
      where.date = { [Op.between]: [`${month}-01`, `${month}-${String(lastDay).padStart(2, '0')}`] };
    }

    const list = await OutdoorDutyRequest.findAll({
      where,
      include: [
        {
          model: User,
          as: 'reviewer',
          attributes: ['id', 'phone', 'role'],
          include: [{ model: StaffProfile, as: 'profile', attributes: ['name', 'staffId'] }]
        }
      ],
      order: [['date', 'DESC'], ['createdAt', 'DESC']]
    });

    return res.json({ success: true, list });
  } catch (err) {
    console.error('Error fetching my outdoor duty requests:', err);
    return res.status(500).json({ success: false, message: 'Failed to fetch outdoor duty requests' });
  }
});

// 3. Staff cancels/deletes their own PENDING Outdoor Duty Request
router.delete('/outdoor-duty/:id', authRequired, tenantEnforce, async (req, res) => {
  try {
    const orgAccountId = req.user?.orgAccountId || req.tenantOrgAccountId || (await User.findByPk(req.user.id))?.orgAccountId;
    const { id } = req.params;
    const record = await OutdoorDutyRequest.findOne({
      where: {
        id,
        userId: req.user.id,
        orgAccountId
      }
    });

    if (!record) {
      return res.status(404).json({ success: false, message: 'Request not found' });
    }

    if (record.status !== 'PENDING') {
      return res.status(400).json({ success: false, message: 'Only pending requests can be cancelled' });
    }

    await record.destroy();
    return res.json({ success: true, message: 'Outdoor duty request cancelled successfully' });
  } catch (err) {
    console.error('Error cancelling outdoor duty request:', err);
    return res.status(500).json({ success: false, message: 'Failed to cancel outdoor duty request' });
  }
});

// 4. Admin lists all Outdoor Duty Requests
router.get('/outdoor-duty/list', authRequired, tenantEnforce, async (req, res) => {
  try {
    const orgAccountId = req.user?.orgAccountId || req.tenantOrgAccountId || (await User.findByPk(req.user.id))?.orgAccountId;
    const { month, status, userId } = req.query;
    const where = { orgAccountId };

    if (status && status !== 'ALL') where.status = status;
    if (userId) where.userId = userId;
    if (month && /^\d{4}-\d{2}$/.test(month)) {
      const [y, m] = month.split('-').map(Number);
      const lastDay = new Date(y, m, 0).getDate();
      where.date = { [Op.between]: [`${month}-01`, `${month}-${String(lastDay).padStart(2, '0')}`] };
    }

    const list = await OutdoorDutyRequest.findAll({
      where,
      include: [
        {
          model: User,
          as: 'user',
          attributes: ['id', 'phone', 'role'],
          include: [
            {
              model: StaffProfile,
              as: 'profile',
              attributes: ['name', 'staffId', 'department', 'designation']
            }
          ]
        },
        {
          model: User,
          as: 'reviewer',
          attributes: ['id', 'phone'],
          include: [{ model: StaffProfile, as: 'profile', attributes: ['name', 'staffId'] }]
        }
      ],
      order: [['date', 'DESC'], ['createdAt', 'DESC']]
    });

    return res.json({ success: true, list });
  } catch (err) {
    console.error('Error listing outdoor duty requests:', err);
    return res.status(500).json({ success: false, message: 'Failed to list outdoor duty requests' });
  }
});

// 5. Admin reviews Outdoor Duty Request (Approve / Reject)
router.patch('/outdoor-duty/:id', authRequired, tenantEnforce, async (req, res) => {
  try {
    const orgAccountId = req.user?.orgAccountId || req.tenantOrgAccountId || (await User.findByPk(req.user.id))?.orgAccountId;
    const { id } = req.params;
    let { status, rejectionReason, applyToGroup } = req.body || {};

    if (typeof status === 'object' && status !== null) {
      if (status.rejectionReason && !rejectionReason) rejectionReason = status.rejectionReason;
      if (status.status) status = status.status;
    }
    if (typeof status === 'string') status = status.toUpperCase();

    if (!['APPROVED', 'REJECTED'].includes(status)) {
      return res.status(400).json({ success: false, message: 'Invalid status. Must be APPROVED or REJECTED' });
    }

    const record = await OutdoorDutyRequest.findOne({
      where: { id, orgAccountId }
    });

    if (!record) {
      return res.status(404).json({ success: false, message: 'Outdoor duty request not found' });
    }

    const updatePayload = {
      status,
      reviewedBy: req.user.id,
      reviewedAt: new Date(),
      rejectionReason: rejectionReason || null
    };

    if (applyToGroup && record.groupId) {
      await OutdoorDutyRequest.update(updatePayload, {
        where: { groupId: record.groupId, orgAccountId }
      });
    } else {
      await record.update(updatePayload);
    }

    return res.json({
      success: true,
      message: `Outdoor duty request ${status.toLowerCase()} successfully`,
      record
    });
  } catch (err) {
    console.error('Error reviewing outdoor duty request:', err);
    return res.status(500).json({ success: false, message: 'Failed to review outdoor duty request' });
  }
});

module.exports = router;

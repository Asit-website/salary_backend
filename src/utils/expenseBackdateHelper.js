const { User } = require('../models');

/**
 * Returns current calendar date string (YYYY-MM-DD) in IST (Asia/Kolkata).
 */
function getIstTodayKey() {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Kolkata',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(new Date());
}

/**
 * Normalizes a Date, YYYY-MM-DD, or ISO string into YYYY-MM-DD.
 * Plain YYYY-MM-DD strings are returned directly without timezone shifting.
 */
function normalizeDateKey(input) {
  if (!input) return null;
  if (typeof input === 'string') {
    const trimmed = input.trim();
    const match = /^(\d{4}-\d{2}-\d{2})/.exec(trimmed);
    if (match && trimmed.length === 10) return match[1];
    const parsed = new Date(trimmed);
    if (!isNaN(parsed.getTime())) {
      return new Intl.DateTimeFormat('en-CA', {
        timeZone: 'Asia/Kolkata',
        year: 'numeric',
        month: '2-digit',
        day: '2-digit',
      }).format(parsed);
    }
    return match ? match[1] : null;
  }
  if (input instanceof Date && !isNaN(input.getTime())) {
    return new Intl.DateTimeFormat('en-CA', {
      timeZone: 'Asia/Kolkata',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    }).format(input);
  }
  return null;
}

/**
 * Pure calendar arithmetic on YYYY-MM-DD in UTC so local DST never shifts the date.
 */
function shiftDateKey(dateKey, deltaDays) {
  const [y, m, d] = String(dateKey).split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d + deltaDays));
  const yy = dt.getUTCFullYear();
  const mm = String(dt.getUTCMonth() + 1).padStart(2, '0');
  const dd = String(dt.getUTCDate()).padStart(2, '0');
  return `${yy}-${mm}-${dd}`;
}

/**
 * Formats YYYY-MM-DD cleanly for error messages (e.g. "03 Dec 2026").
 */
function formatDisplayDate(dateKey) {
  if (!dateKey) return '-';
  const [y, m, d] = String(dateKey).split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d));
  return dt.toLocaleDateString('en-IN', {
    timeZone: 'UTC',
    day: '2-digit',
    month: 'short',
    year: 'numeric',
  });
}

/**
 * Computes inclusive backdate boundary:
 * limitDays = 7 on 9 Dec -> today minus (7 - 1) = 3 Dec allowed (1, 2 Dec blocked).
 * null / <= 0 => unlimited (no restriction).
 */
function computeExpenseBackdatePolicy(limitDays, todayKey = getIstTodayKey()) {
  if (limitDays === null || limitDays === undefined || limitDays === '') {
    return { limitDays: null, minAllowedDate: null, today: todayKey };
  }
  const num = Number(limitDays);
  if (!Number.isFinite(num) || Math.floor(num) < 1) {
    return { limitDays: null, minAllowedDate: null, today: todayKey };
  }
  const days = Math.floor(num);
  const minAllowedDate = shiftDateKey(todayKey, -(days - 1));
  return { limitDays: days, minAllowedDate, today: todayKey };
}

async function getStaffExpenseBackdatePolicy(userId) {
  const user = await User.findByPk(userId, {
    attributes: ['id', 'expenseBackdateDays'],
  });
  return computeExpenseBackdatePolicy(user ? user.expenseBackdateDays : null);
}

async function validateExpenseBackdate(userId, rawExpenseDate) {
  const policy = await getStaffExpenseBackdatePolicy(userId);
  if (!policy.minAllowedDate) {
    return { allowed: true, policy };
  }
  const dateKey = normalizeDateKey(rawExpenseDate) || policy.today;
  if (dateKey < policy.minAllowedDate) {
    return {
      allowed: false,
      policy,
      dateKey,
      message: `Expense date cannot be before ${formatDisplayDate(policy.minAllowedDate)} (Allowed backdate limit: ${policy.limitDays} day${policy.limitDays > 1 ? 's' : ''})`,
    };
  }
  return { allowed: true, policy, dateKey };
}

module.exports = {
  getIstTodayKey,
  normalizeDateKey,
  shiftDateKey,
  formatDisplayDate,
  computeExpenseBackdatePolicy,
  getStaffExpenseBackdatePolicy,
  validateExpenseBackdate,
};

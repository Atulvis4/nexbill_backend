/**
 * Subscription date/time helpers.
 * Dates are stored in UTC in MariaDB, while calendar dates are interpreted
 * in Asia/Kolkata (IST, UTC+05:30).
 * End date is treated as end of day (23:59:59.999) in Asia/Kolkata.
 */

const IST_OFFSET_MINUTES = 330; // +05:30
const IST_OFFSET_MS = IST_OFFSET_MINUTES * 60 * 1000;
const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * Extracts YYYY-MM-DD in Asia/Kolkata for a Date or date-like string.
 */
export const getIstDateParts = (dateInput) => {
  if (!dateInput) return null;

  if (typeof dateInput === 'string') {
    const trimmed = dateInput.trim();
    const dateOnlyMatch = /^(\d{4})-(\d{2})-(\d{2})$/.exec(trimmed);
    if (dateOnlyMatch) {
      return {
        year: Number(dateOnlyMatch[1]),
        month: Number(dateOnlyMatch[2]),
        day: Number(dateOnlyMatch[3]),
      };
    }
  }

  const d = new Date(dateInput);
  if (Number.isNaN(d.getTime())) return null;

  const istShifted = new Date(d.getTime() + IST_OFFSET_MS);
  return {
    year: istShifted.getUTCFullYear(),
    month: istShifted.getUTCMonth() + 1,
    day: istShifted.getUTCDate(),
  };
};

/**
 * Converts a date (YYYY-MM-DD or ISO) to start-of-day (00:00:00.000) in Asia/Kolkata, returned as UTC Date.
 */
export const toIstStartOfDayUtc = (dateInput) => {
  const parts = getIstDateParts(dateInput);
  if (!parts) return null;
  const utcMidnight = Date.UTC(parts.year, parts.month - 1, parts.day, 0, 0, 0, 0);
  return new Date(utcMidnight - IST_OFFSET_MS);
};

/**
 * Converts a date (YYYY-MM-DD or ISO) to end-of-day (23:59:59.999) in Asia/Kolkata, returned as UTC Date.
 */
export const toIstEndOfDayUtc = (dateInput) => {
  const parts = getIstDateParts(dateInput);
  if (!parts) return null;
  const utcEndOfDay = Date.UTC(parts.year, parts.month - 1, parts.day, 23, 59, 59, 999);
  return new Date(utcEndOfDay - IST_OFFSET_MS);
};

/**
 * Returns true if the subscription end date has already passed `now`.
 */
export const isSubscriptionExpired = (subscriptionEndDate, now = new Date()) => {
  if (!subscriptionEndDate) return true;
  const end = new Date(subscriptionEndDate);
  if (Number.isNaN(end.getTime())) return true;
  return end.getTime() <= now.getTime();
};

/**
 * Calculates whole/ceil days remaining until subscriptionEndDate in IST.
 * Returns negative numbers if expired, 0 if expiring today (later today), >=1 if future days remain.
 */
export const getDaysRemaining = (subscriptionEndDate, now = new Date()) => {
  if (!subscriptionEndDate) return -1;
  const end = new Date(subscriptionEndDate);
  if (Number.isNaN(end.getTime())) return -1;

  const diffMs = end.getTime() - now.getTime();
  if (diffMs <= 0) {
    return Math.floor(diffMs / DAY_MS);
  }
  return Math.ceil(diffMs / DAY_MS);
};

/**
 * Formats a Date into YYYY-MM-DD in Asia/Kolkata.
 */
export const formatIstDateKey = (dateInput) => {
  const parts = getIstDateParts(dateInput);
  if (!parts) return null;
  const m = String(parts.month).padStart(2, '0');
  const d = String(parts.day).padStart(2, '0');
  return `${parts.year}-${m}-${d}`;
};

export default {
  getIstDateParts,
  toIstStartOfDayUtc,
  toIstEndOfDayUtc,
  isSubscriptionExpired,
  getDaysRemaining,
  formatIstDateKey,
};

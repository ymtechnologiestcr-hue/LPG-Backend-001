/**
 * Converts a MySQL TIMESTAMP/DATETIME expression to IST (+05:30) using the
 * live session UTC offset (works without timezone tables and never
 * double-shifts if @@session.time_zone is 'SYSTEM' on an IST host).
 */
export const toIstSql = (expr) =>
  `DATE_ADD(${expr}, INTERVAL (330 - TIMESTAMPDIFF(MINUTE, UTC_TIMESTAMP(), NOW())) MINUTE)`;

export const getTodayIstSql = () => toIstSql("NOW()");

export const getIstDateString = (date = new Date()) =>
  new Intl.DateTimeFormat("en-CA", {
    timeZone: "Asia/Kolkata",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(date);

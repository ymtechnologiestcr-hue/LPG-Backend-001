/**
 * Converts a MySQL TIMESTAMP/DATETIME expression to IST (+05:30) using the
 * active session timezone so pools configured with `+05:30` are never
 * double-shifted while UTC/SYSTEM sessions still convert accurately.
 */
export const toIstSql = (expr) =>
  `CONVERT_TZ(${expr}, IF(@@session.time_zone = 'SYSTEM', '+00:00', @@session.time_zone), '+05:30')`;

export const getTodayIstSql = () => toIstSql("NOW()");

export const getIstDateString = (date = new Date()) =>
  new Intl.DateTimeFormat("en-CA", {
    timeZone: "Asia/Kolkata",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(date);

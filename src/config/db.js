import mysql from "mysql2/promise";

// Prefer a full connection URL (Railway provides DATABASE_URL / MYSQL_URL),
// then discrete env vars (Railway's MYSQL* or custom DB_*), and finally fall
// back to local development defaults so `npm run dev` keeps working as before.
const connectionUrl = process.env.DATABASE_URL || process.env.MYSQL_URL;

// mysql2's `timezone` option controls JS Date conversion only. Set MySQL's
// session timezone as well so NOW(), CURRENT_DATE(), and DATE(TIMESTAMP) use
// the same local calendar date that the app sends in date-range filters.
const MYSQL_TIMEZONE = process.env.DB_TIMEZONE || "+05:30";

const db = connectionUrl
  ? mysql.createPool({ uri: connectionUrl, timezone: MYSQL_TIMEZONE, connectionLimit: 20, queueLimit: 0 })
  : mysql.createPool({
      host: process.env.MYSQLHOST || process.env.DB_HOST || "localhost",
      user: process.env.MYSQLUSER || process.env.DB_USER || "root",
      password: process.env.MYSQLPASSWORD || process.env.DB_PASSWORD || "M@nish@123",
      database: process.env.MYSQLDATABASE || process.env.DB_NAME || "auth_db",
      port: Number(process.env.MYSQLPORT || process.env.DB_PORT || 3306),
      timezone: MYSQL_TIMEZONE,
      connectionLimit: 20,
      queueLimit: 0,
    });

// Each pooled connection has its own MySQL session timezone. Queue the SET
// immediately on connection creation, before the pool hands it to a query.
db.on("connection", (connection) => {
  connection.query("SET SESSION time_zone = ?", [MYSQL_TIMEZONE], (error) => {
    if (error) {
      console.error("Failed to set MySQL session timezone:", error.message);
    }
  });
});

export default db;

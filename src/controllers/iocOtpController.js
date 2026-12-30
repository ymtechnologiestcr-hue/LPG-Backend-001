import db from "../config/db.js";
import { resolveOrCreateAgencyStockAreaId } from "../utils/agencyStockScope.js";
import { syncTodaySnapshotWithLiveStock } from "../utils/stockLedger.js";
import { getTodayIstSql, toIstSql } from "../utils/sqlTimezone.js";

const DEFAULT_STOCK_AREA_ID = 1;

// IOC confirmation records a sale in the system ledger, so it reduces the
// system stock baseline on the canonical stock row and increases system empty stock. Creates a row if needed.
const deductSystemQuantity = async (connection, productId, qty, agencyId = 1) => {
  const amount = Number(qty || 0);

  if (!Number(productId) || amount <= 0) {
    return;
  }

  const [rows] = await connection.query(
    `
    SELECT id
    FROM stock
    WHERE product_id = ? AND agency_id = ?
    ORDER BY (stock_area_id = ?) DESC, id ASC
    LIMIT 1
    FOR UPDATE
    `,
    [Number(productId), agencyId, DEFAULT_STOCK_AREA_ID]
  );

  if (rows.length) {
    await connection.query(
      `
      UPDATE stock
      SET system_quantity = GREATEST(COALESCE(system_quantity, 0) - ?, 0),
          system_empty_quantity = COALESCE(system_empty_quantity, 0) + ?,
          updated_at = NOW()
      WHERE id = ?
      `,
      [amount, amount, rows[0].id]
    );
  } else {
    const resolvedAreaId = await resolveOrCreateAgencyStockAreaId(
      connection,
      agencyId
    );
    await connection.query(
      `
      INSERT INTO stock (product_id, stock_area_id, quantity, system_quantity, empty_quantity, system_empty_quantity, agency_id)
      VALUES (?, ?, 0, 0, 0, ?, ?)
      `,
      [Number(productId), resolvedAreaId, amount, agencyId]
    );
  }

  // Reflect in today's daily_stock_snapshots
  try {
    await syncTodaySnapshotWithLiveStock(connection, agencyId, Number(productId));
  } catch (err) {
    console.warn("Could not sync daily_stock_snapshots in deductSystemQuantity:", err.message);
  }
};

export const getIocOtpSummary = async (req, res) => {
  const connection = await db.getConnection();

  try {
    const agencyId = req.user?.agency_id || 1;

    const [rows] = await connection.query(`
      SELECT
        COUNT(CASE WHEN DATE(${toIstSql("dso.created_at")}) = DATE(${getTodayIstSql()}) THEN 1 END) AS today_received,
        COUNT(CASE WHEN DATE(${toIstSql("dso.created_at")}) = DATE(${getTodayIstSql()}) AND dso.status = 'PENDING' THEN 1 END) AS today_pending,
        COUNT(CASE WHEN DATE(${toIstSql("dso.created_at")}) = DATE(${getTodayIstSql()}) AND dso.status = 'SENT' THEN 1 END) AS today_sent,
        COUNT(CASE WHEN dso.status = 'PENDING' THEN 1 END) AS all_pending
      FROM driver_sale_otps dso
      INNER JOIN sales s ON s.id = dso.sale_id
      LEFT JOIN customer_complaints cc ON cc.id = s.complaint_id
      LEFT JOIN drivers d ON d.id = s.driver_id
      LEFT JOIN users du ON du.id = d.user_id
      WHERE (s.agency_id = ? OR dso.agency_id = ? OR du.agency_id = ?)
        AND NOT (COALESCE(s.is_complaint_replacement, 0) = 1 AND UPPER(COALESCE(cc.issue_type, '')) = 'LEAKAGE')
    `, [agencyId, agencyId, agencyId]);

    const summary = rows[0] || {};

    return res.status(200).json({
      success: true,
      data: {
        todayReceived: Number(summary.today_received || 0),
        todayPending: Number(summary.today_pending || 0),
        todaySent: Number(summary.today_sent || 0),
        allPending: Number(summary.all_pending || 0),
      },
    });
  } catch (error) {
    console.error("getIocOtpSummary error:", error);
    return res.status(500).json({
      success: false,
      message: "Failed to fetch OTP summary",
      error: error.message,
    });
  } finally {
    connection.release();
  }
};

const normalizeMatchKey = (value) =>
  String(value ?? "")
    .trim()
    .toLowerCase()
    .replace(/\s+/g, "");

const normalizePhoneLast10 = (value) => {
  const digits = String(value ?? "").replace(/\D/g, "");
  return digits.length >= 10 ? digits.slice(-10) : digits;
};

const pickPreferredBooking = (existing, candidate) => {
  if (!existing) return candidate;
  const existingPending = String(existing.status || "").toUpperCase() === "PENDING";
  const candidatePending = String(candidate.status || "").toUpperCase() === "PENDING";
  if (candidatePending && !existingPending) return candidate;
  if (existingPending && !candidatePending) return existing;

  const existingTs = new Date(existing.updated_at || existing.created_at || 0).getTime();
  const candidateTs = new Date(candidate.updated_at || candidate.created_at || 0).getTime();
  if (candidateTs !== existingTs) {
    return candidateTs > existingTs ? candidate : existing;
  }
  return Number(candidate.id || 0) > Number(existing.id || 0) ? candidate : existing;
};

const enrichOtpRowsWithBookings = async (connection, agencyId, rows) => {
  if (!Array.isArray(rows) || !rows.length) return [];

  const saleIds = new Set();
  const consumerNumbers = new Set();
  const consumerIds = new Set();
  const mobileNumbers = new Set();

  for (const row of rows) {
    if (row.sale_id) saleIds.add(Number(row.sale_id));
    const cn = String(row.consumer_number || "").trim();
    if (cn) consumerNumbers.add(cn);
    const cid = String(row.consumer_id || "").trim();
    if (cid) consumerIds.add(cid);
    const ph = String(row.customer_phone || "").trim();
    if (ph) {
      mobileNumbers.add(ph);
      const last10 = normalizePhoneLast10(ph);
      if (last10) mobileNumbers.add(last10);
    }
  }

  const conditions = [];
  const params = [agencyId];

  if (saleIds.size) {
    const arr = Array.from(saleIds);
    conditions.push(`delivered_sale_id IN (${arr.map(() => "?").join(",")})`);
    params.push(...arr);
  }
  if (consumerNumbers.size) {
    const arr = Array.from(consumerNumbers);
    conditions.push(`consumer_number IN (${arr.map(() => "?").join(",")})`);
    params.push(...arr);
  }
  if (consumerIds.size) {
    const arr = Array.from(consumerIds);
    conditions.push(`consumer_id IN (${arr.map(() => "?").join(",")})`);
    params.push(...arr);
  }
  if (mobileNumbers.size) {
    const arr = Array.from(mobileNumbers);
    conditions.push(`customer_mobile IN (${arr.map(() => "?").join(",")})`);
    params.push(...arr);
  }

  const bySaleId = new Map();
  const byConsumerNumber = new Map();
  const byConsumerId = new Map();
  const byMobile = new Map();
  const byBookingNumber = new Map();

  // Also include direct booking_number lookups from sales so we can attach booking status/mobile
  const directBookingNumbers = new Set();
  for (const row of rows) {
    const bn = String(row.sale_booking_number || "").trim();
    if (bn) directBookingNumbers.add(bn);
  }
  if (directBookingNumbers.size) {
    const arr = Array.from(directBookingNumbers);
    conditions.push(`booking_number IN (${arr.map(() => "?").join(",")})`);
    params.push(...arr);
  }

  if (conditions.length) {
    const [bookingRows] = await connection.query(
      `
      SELECT
        id,
        booking_number,
        consumer_number,
        consumer_id,
        customer_name,
        customer_mobile,
        status,
        delivered_sale_id,
        created_at,
        updated_at
      FROM ioc_pending_bookings
      WHERE agency_id = ?
        AND (${conditions.join(" OR ")})
      ORDER BY
        CASE WHEN status = 'PENDING' THEN 0 ELSE 1 END,
        updated_at DESC,
        id DESC
      `,
      params
    );

    for (const bk of bookingRows) {
      if (bk.booking_number) {
        const key = normalizeMatchKey(bk.booking_number);
        byBookingNumber.set(key, pickPreferredBooking(byBookingNumber.get(key), bk));
      }
      if (bk.delivered_sale_id) {
        const sid = Number(bk.delivered_sale_id);
        bySaleId.set(sid, pickPreferredBooking(bySaleId.get(sid), bk));
      }
      if (bk.consumer_number) {
        const cnKey = normalizeMatchKey(bk.consumer_number);
        byConsumerNumber.set(cnKey, pickPreferredBooking(byConsumerNumber.get(cnKey), bk));
      }
      if (bk.consumer_id) {
        const cidKey = normalizeMatchKey(bk.consumer_id);
        byConsumerId.set(cidKey, pickPreferredBooking(byConsumerId.get(cidKey), bk));
      }
      if (bk.customer_mobile) {
        const rawKey = normalizeMatchKey(bk.customer_mobile);
        const last10 = normalizePhoneLast10(bk.customer_mobile);
        byMobile.set(rawKey, pickPreferredBooking(byMobile.get(rawKey), bk));
        if (last10) {
          byMobile.set(last10, pickPreferredBooking(byMobile.get(last10), bk));
        }
      }
    }
  }

  return rows.map((row) => {
    const directBookingNo = String(row.sale_booking_number || "").trim() || null;
    const directBooking = directBookingNo
      ? byBookingNumber.get(normalizeMatchKey(directBookingNo)) || null
      : null;
    const saleLinkedBooking = row.sale_id
      ? bySaleId.get(Number(row.sale_id)) || null
      : null;
    const consumerNoKey = normalizeMatchKey(row.consumer_number);
    const consumerIdKey = normalizeMatchKey(row.consumer_id);
    const phoneKey = normalizeMatchKey(row.customer_phone);
    const phoneLast10 = normalizePhoneLast10(row.customer_phone);

    const mappedBooking =
      directBooking ||
      saleLinkedBooking ||
      (consumerNoKey ? byConsumerNumber.get(consumerNoKey) : null) ||
      (consumerIdKey ? byConsumerId.get(consumerIdKey) : null) ||
      (phoneKey ? byMobile.get(phoneKey) : null) ||
      (phoneLast10 ? byMobile.get(phoneLast10) : null) ||
      null;

    const resolvedBookingNumber =
      directBookingNo || mappedBooking?.booking_number || null;
    const bookingSource = directBookingNo || saleLinkedBooking
      ? "SALE"
      : mappedBooking
      ? "EXCEL_MAPPING"
      : null;

    return {
      ...row,
      otp: row.otp === "" ? "OTP Skipped" : row.otp,
      customer_phone: row.customer_phone || mappedBooking?.customer_mobile || null,
      booking_number: resolvedBookingNumber,
      booking_status: mappedBooking?.status || (directBookingNo ? "DELIVERED" : null),
      booking_source: bookingSource,
    };
  });
};

const buildOtpSelectSql = (whereClause) => `
  SELECT
    dso.id,
    dso.sale_id,
    dso.otp,
    dso.status,
    DATE_FORMAT(${toIstSql("dso.created_at")}, '%d/%m/%Y, %H:%i:%s') AS created_at_formatted,
    cu.name AS customer_name,
    cu.phone AS customer_phone,
    cu.consumer_number AS consumer_number,
    cu.consumer_id AS consumer_id,
    s.booking_number AS sale_booking_number,
    s.payment_method AS payment_method,
    s.driver_id,
    du.name AS driver_name,
    (
      SELECT COALESCE(GROUP_CONCAT(DISTINCT pr.name SEPARATOR ', '), '14.2 KG Domestic')
      FROM sales_items si
      INNER JOIN products pr ON pr.id = si.product_id
      WHERE si.sale_id = dso.sale_id
    ) AS item_name,
    (
      SELECT COALESCE(SUM(si.quantity), 1)
      FROM sales_items si
      WHERE si.sale_id = dso.sale_id
    ) AS quantity,
    CASE
      WHEN s.payment_method = 'ONLINE' THEN 'Direct'
      WHEN EXISTS (SELECT 1 FROM payments pm WHERE pm.sale_id = s.id AND pm.type = 'COMPANY') THEN 'Direct'
      WHEN s.payment_method = 'UPI' AND NOT EXISTS (SELECT 1 FROM payments pm WHERE pm.sale_id = s.id AND pm.type = 'DRIVER') THEN 'Direct'
      ELSE 'Indirect'
    END AS settlement,
    (
      SELECT COALESCE(
        CASE
          WHEN COUNT(DISTINCT pr.type) > 1 THEN 'Mixed'
          ELSE MAX(CASE WHEN pr.type = 'COMMERCIAL' THEN 'Commercial' ELSE 'Domestic' END)
        END,
        'Domestic'
      )
      FROM sales_items si
      INNER JOIN products pr ON pr.id = si.product_id
      WHERE si.sale_id = dso.sale_id
    ) AS category
  FROM driver_sale_otps dso
  INNER JOIN sales s ON s.id = dso.sale_id
  LEFT JOIN customer_complaints cc ON cc.id = s.complaint_id
  LEFT JOIN users cu ON cu.id = s.customer_id
  LEFT JOIN drivers d ON d.id = s.driver_id
  LEFT JOIN users du ON du.id = d.user_id
  ${whereClause}
  ORDER BY dso.created_at DESC, dso.id DESC
`;

export const listIocOtps = async (req, res) => {
  const connection = await db.getConnection();

  try {
    const agencyId = req.user?.agency_id || 1;
    const status = String(req.query.status || "").trim().toUpperCase();
    const date = String(req.query.date || "").trim();
    const driverId = Number(req.query.driverId) || null;

    const filters = [
      "(s.agency_id = ? OR dso.agency_id = ? OR du.agency_id = ?)",
      "NOT (COALESCE(s.is_complaint_replacement, 0) = 1 AND UPPER(COALESCE(cc.issue_type, '')) = 'LEAKAGE')",
    ];
    const params = [agencyId, agencyId, agencyId];

    if (status && status !== "ALL") {
      filters.push("dso.status = ?");
      params.push(status);
    }

    if (date) {
      filters.push(`DATE(${toIstSql("dso.created_at")}) = ?`);
      params.push(date);
    }

    if (driverId) {
      filters.push("s.driver_id = ?");
      params.push(driverId);
    }

    const whereClause = filters.length ? `WHERE ${filters.join(" AND ")}` : "";

    const [rows] = await connection.query(buildOtpSelectSql(whereClause), params);
    const processedRows = await enrichOtpRowsWithBookings(connection, agencyId, rows);

    return res.status(200).json({
      success: true,
      data: processedRows,
    });
  } catch (error) {
    console.error("listIocOtps error:", error);
    return res.status(500).json({
      success: false,
      message: "Failed to fetch IOC OTPs",
      error: error.message,
    });
  } finally {
    connection.release();
  }
};

export const getIocOtpDetails = async (req, res) => {
  const connection = await db.getConnection();

  try {
    const agencyId = req.user?.agency_id || 1;
    const otpId = Number(req.params.id);

    if (!otpId) {
      return res.status(400).json({
        success: false,
        message: "Valid OTP id is required",
      });
    }

    const [rows] = await connection.query(
      buildOtpSelectSql(
        "WHERE dso.id = ? AND (s.agency_id = ? OR dso.agency_id = ? OR du.agency_id = ?) AND NOT (COALESCE(s.is_complaint_replacement, 0) = 1 AND UPPER(COALESCE(cc.issue_type, '')) = 'LEAKAGE')"
      ),
      [otpId, agencyId, agencyId, agencyId]
    );

    if (!rows.length) {
      return res.status(404).json({
        success: false,
        message: "IOC OTP record not found",
      });
    }

    const [enriched] = await enrichOtpRowsWithBookings(connection, agencyId, rows);

    return res.status(200).json({
      success: true,
      data: enriched,
    });
  } catch (error) {
    console.error("getIocOtpDetails error:", error);
    return res.status(500).json({
      success: false,
      message: "Failed to fetch IOC OTP details",
      error: error.message,
    });
  } finally {
    connection.release();
  }
};

export const markIocOtpSent = async (req, res) => {
  const connection = await db.getConnection();

  try {
    const agencyId = req.user?.agency_id || 1;
    const otpId = Number(req.params.id);

    if (!otpId) {
      return res.status(400).json({
        success: false,
        message: "Valid OTP id is required",
      });
    }

    await connection.beginTransaction();

    // The PENDING guard makes this transition (and the stock update below)
    // fire exactly once per OTP, so system_quantity is never double-counted.
    const [result] = await connection.query(
      `UPDATE driver_sale_otps dso 
       INNER JOIN sales s ON s.id = dso.sale_id 
       LEFT JOIN customer_complaints cc ON cc.id = s.complaint_id
       LEFT JOIN drivers d ON d.id = s.driver_id
       LEFT JOIN users du ON du.id = d.user_id
       SET dso.status = 'SENT', dso.agency_id = ?
       WHERE dso.id = ? AND dso.status = 'PENDING' AND (s.agency_id = ? OR dso.agency_id = ? OR du.agency_id = ?)
         AND NOT (COALESCE(s.is_complaint_replacement, 0) = 1 AND UPPER(COALESCE(cc.issue_type, '')) = 'LEAKAGE')`,
      [agencyId, otpId, agencyId, agencyId, agencyId]
    );

    if (!result.affectedRows) {
      await connection.rollback();
      return res.status(404).json({
        success: false,
        message: "Pending OTP not found",
      });
    }

    const [otpRows] = await connection.query(
      "SELECT sale_id FROM driver_sale_otps WHERE id = ? LIMIT 1",
      [otpId]
    );

    const saleId = Number(otpRows[0]?.sale_id) || null;

    if (saleId) {
      // Ensure sales row also has the correct agency_id if it was defaulted to 1
      await connection.query(
        "UPDATE sales SET agency_id = ? WHERE id = ? AND agency_id != ?",
        [agencyId, saleId, agencyId]
      );

      // A sale can have multiple products; accumulate system stock per product
      // by the quantity sold in this sale.
      const [items] = await connection.query(
        `
        SELECT product_id, SUM(quantity) AS quantity
        FROM sales_items
        WHERE sale_id = ?
        GROUP BY product_id
        `,
        [saleId]
      );

      for (const item of items) {
        await deductSystemQuantity(connection, item.product_id, item.quantity, agencyId);
      }
    }

    await connection.commit();

    return res.status(200).json({
      success: true,
      message: "OTP marked as sent to IOC",
    });
  } catch (error) {
    await connection.rollback();
    console.error("markIocOtpSent error:", error);
    return res.status(500).json({
      success: false,
      message: "Failed to update OTP status",
      error: error.message,
    });
  } finally {
    connection.release();
  }
};

export const addIocOtp = async (req, res) => {
  const connection = await db.getConnection();

  try {
    const agencyId = req.user?.agency_id || 1;
    const saleId = Number(req.body?.saleId);
    const otp = String(req.body?.otp || "").trim();

    if (!saleId) {
      return res.status(400).json({ success: false, message: "saleId is required" });
    }

    if (!otp) {
      return res.status(400).json({ success: false, message: "otp is required" });
    }

    const [saleRows] = await connection.query(
      `SELECT s.id, s.is_complaint_replacement, cc.issue_type
       FROM sales s
       LEFT JOIN customer_complaints cc ON cc.id = s.complaint_id
       LEFT JOIN drivers d ON d.id = s.driver_id
       LEFT JOIN users du ON du.id = d.user_id
       WHERE s.id = ? AND (s.agency_id = ? OR du.agency_id = ?) LIMIT 1`,
      [saleId, agencyId, agencyId]
    );

    if (!saleRows.length) {
      return res.status(404).json({ success: false, message: "Sale not found" });
    }

    if (
      Number(saleRows[0].is_complaint_replacement || 0) === 1 &&
      String(saleRows[0].issue_type || "").toUpperCase() === "LEAKAGE"
    ) {
      return res.status(400).json({
        success: false,
        message: "Leakage complaint replacements do not use DAC / IOC OTP",
      });
    }

    const [result] = await connection.query(
      "INSERT INTO driver_sale_otps (sale_id, otp, status, agency_id) VALUES (?, ?, 'PENDING', ?)",
      [saleId, otp, agencyId]
    );

    return res.status(201).json({
      success: true,
      message: "OTP added successfully",
      data: { id: Number(result.insertId) },
    });
  } catch (error) {
    console.error("addIocOtp error:", error);
    return res.status(500).json({
      success: false,
      message: "Failed to add OTP",
      error: error.message,
    });
  } finally {
    connection.release();
  }
};


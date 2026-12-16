import fs from "fs";
import db from "../config/db.js";
import {
  InvalidExcelFormatError,
  extractBookingLookupCandidates,
  parseIocPendingBookingExcel,
} from "../utils/iocBookingParser.js";
import {
  CUSTOMER_TYPE,
  canCustomerReturnCylinder,
  normalizeCustomerType,
} from "../utils/customerType.js";

const CHUNK_SIZE = 300;

const safeUnlink = (filePath) => {
  if (!filePath) return;
  try {
    if (fs.existsSync(filePath)) {
      fs.unlinkSync(filePath);
    }
  } catch {
    // Ignore cleanup errors for temp upload files
  }
};

const chunkArray = (items, size = CHUNK_SIZE) => {
  const chunks = [];
  for (let i = 0; i < items.length; i += size) {
    chunks.push(items.slice(i, i + size));
  }
  return chunks;
};

const inferProductTypeHint = (equipment = "", category = "") => {
  const text = `${equipment} ${category}`.toUpperCase();
  if (text.includes("COMMERCIAL") || text.includes("19") || text.includes("47.5") || text.includes("35 KG")) {
    return "Commercial";
  }
  return "Domestic";
};

export const formatBookingRow = (row) => ({
  id: Number(row.id),
  agencyId: Number(row.agency_id),
  bookingNumber: row.booking_number,
  consumerNumber: row.consumer_number,
  consumerId: row.consumer_id || null,
  customerName: row.customer_name || "",
  customerMobile: row.customer_mobile || "",
  equipment: row.equipment || "",
  productType: inferProductTypeHint(row.equipment, row.category),
  quantity: Number(row.quantity || 1),
  bookDate: row.book_date || null,
  bookTime: row.book_time || null,
  cashmemoNumber: row.cashmemo_number || null,
  cashmemoDate: row.cashmemo_date || null,
  cashmemoTime: row.cashmemo_time || null,
  localCashmemo: row.local_cashmemo || null,
  totalAmount:
    row.total_amount !== null && row.total_amount !== undefined
      ? Number(row.total_amount)
      : null,
  category: row.category || null,
  deliveryBoyName: row.delivery_boy_name || null,
  status: row.status || "PENDING",
  lastUploadId: row.last_upload_id ? Number(row.last_upload_id) : null,
  deliveredAt: row.delivered_at || null,
  deliveredSaleId: row.delivered_sale_id ? Number(row.delivered_sale_id) : null,
  deliveredByDriverId: row.delivered_by_driver_id
    ? Number(row.delivered_by_driver_id)
    : null,
  createdAt: row.created_at || null,
  updatedAt: row.updated_at || null,
});

export const getIocBookingSummaryStats = async (executor, agencyId) => {
  const [[bookingStats]] = await executor.query(
    `
    SELECT
      COUNT(*) AS totalBookings,
      SUM(CASE WHEN status = 'PENDING' THEN 1 ELSE 0 END) AS pendingBookings,
      SUM(CASE WHEN status = 'DELIVERED' THEN 1 ELSE 0 END) AS deliveredBookings
    FROM ioc_pending_bookings
    WHERE agency_id = ?
    `,
    [agencyId]
  );

  const [[uploadStats]] = await executor.query(
    `
    SELECT
      COUNT(*) AS totalUploads,
      MAX(created_at) AS lastUploadAt,
      SUM(
        CASE
          WHEN DATE(CONVERT_TZ(created_at, '+00:00', '+05:30')) =
               DATE(CONVERT_TZ(UTC_TIMESTAMP(), '+00:00', '+05:30'))
          THEN 1
          ELSE 0
        END
      ) AS uploadsToday
    FROM ioc_booking_uploads
    WHERE agency_id = ?
    `,
    [agencyId]
  );

  return {
    totalBookings: Number(bookingStats?.totalBookings || 0),
    pendingBookings: Number(bookingStats?.pendingBookings || 0),
    deliveredBookings: Number(bookingStats?.deliveredBookings || 0),
    totalUploads: Number(uploadStats?.totalUploads || 0),
    uploadsToday: Number(uploadStats?.uploadsToday || 0),
    uploadedToday: Number(uploadStats?.uploadsToday || 0) > 0,
    lastUploadAt: uploadStats?.lastUploadAt || null,
  };
};

const fetchExistingBookingStatuses = async (
  executor,
  agencyId,
  bookingNumbers,
  forUpdate = false
) => {
  const statusMap = new Map();
  const lockSql = forUpdate ? " FOR UPDATE" : "";

  for (const chunk of chunkArray(bookingNumbers, 500)) {
    const placeholders = chunk.map(() => "?").join(",");
    const [rows] = await executor.query(
      `
      SELECT booking_number, status
      FROM ioc_pending_bookings
      WHERE agency_id = ?
        AND booking_number IN (${placeholders})${lockSql}
      `,
      [agencyId, ...chunk]
    );

    for (const row of rows) {
      statusMap.set(row.booking_number, row.status);
    }
  }

  return statusMap;
};

const resolveUploaderName = async (executor, user) => {
  if (user?.name && String(user.name).trim()) {
    return String(user.name).trim();
  }
  if (user?.id) {
    const [rows] = await executor.query(
      "SELECT name, email FROM users WHERE id = ? LIMIT 1",
      [Number(user.id)]
    );
    if (rows.length) {
      return rows[0].name || rows[0].email || `User #${user.id}`;
    }
  }
  return user?.email || "Agency Staff";
};

export const previewIocPendingBookings = async (req, res) => {
  const filePath = req.file?.path;
  if (!req.file) {
    return res.status(400).json({
      success: false,
      message: "Please select an Excel file (.xlsx, .xls, or .csv) to upload.",
    });
  }

  try {
    const agencyId = Number(req.user?.agency_id || 1);
    const parsed = parseIocPendingBookingExcel(filePath);
    const bookingNumbers = parsed.records.map((r) => r.bookingNumber);
    const existingStatusMap = await fetchExistingBookingStatuses(
      db,
      agencyId,
      bookingNumbers,
      false
    );

    let newBookings = 0;
    let updatedBookings = 0;
    let alreadyDeliveredPreserved = 0;

    const previewRows = parsed.records.map((rec) => {
      const existingStatus = existingStatusMap.get(rec.bookingNumber);
      let action = "NEW";
      if (existingStatus === "DELIVERED") {
        action = "DELIVERED_LOCKED";
        alreadyDeliveredPreserved += 1;
      } else if (existingStatus) {
        action = "UPDATE";
        updatedBookings += 1;
      } else {
        newBookings += 1;
      }

      return {
        ...rec,
        existingStatus: existingStatus || null,
        action,
      };
    });

    return res.status(200).json({
      success: true,
      message: "IOC Pending Booking Excel validated and previewed successfully.",
      data: {
        fileName: req.file.originalname,
        headerRowNumber: parsed.headerRowNumber,
        detectedColumns: parsed.detectedColumns,
        totalRecords: parsed.totalRecords,
        newBookings,
        updatedBookings,
        alreadyDeliveredPreserved,
        skippedRecords: parsed.skippedRecords,
        warnings: parsed.warnings,
        previewRows: previewRows.slice(0, 250),
        hasMoreRows: previewRows.length > 250,
      },
    });
  } catch (error) {
    if (error instanceof InvalidExcelFormatError) {
      return res.status(400).json({
        success: false,
        message: error.message,
      });
    }
    console.error("previewIocPendingBookings error:", error);
    return res.status(500).json({
      success: false,
      message: "Failed to preview IOC Pending Booking Excel.",
      error: error.message,
    });
  } finally {
    safeUnlink(filePath);
  }
};

export const uploadIocPendingBookings = async (req, res) => {
  const filePath = req.file?.path;
  if (!req.file) {
    return res.status(400).json({
      success: false,
      message: "Please select an Excel file (.xlsx, .xls, or .csv) to upload.",
    });
  }

  let connection;
  try {
    const agencyId = Number(req.user?.agency_id || 1);
    const uploadedBy = req.user?.id ? Number(req.user.id) : null;
    const parsed = parseIocPendingBookingExcel(filePath);

    connection = await db.getConnection();
    await connection.beginTransaction();

    const uploadedByName = await resolveUploaderName(connection, req.user);
    const bookingNumbers = parsed.records.map((r) => r.bookingNumber);
    const existingStatusMap = await fetchExistingBookingStatuses(
      connection,
      agencyId,
      bookingNumbers,
      true
    );

    let newBookings = 0;
    let updatedBookings = 0;
    let alreadyDeliveredPreserved = 0;

    for (const rec of parsed.records) {
      const existingStatus = existingStatusMap.get(rec.bookingNumber);
      if (existingStatus === "DELIVERED") {
        alreadyDeliveredPreserved += 1;
      } else if (existingStatus) {
        updatedBookings += 1;
      } else {
        newBookings += 1;
      }
    }

    const [uploadInsertResult] = await connection.query(
      `
      INSERT INTO ioc_booking_uploads
      (
        agency_id,
        file_name,
        uploaded_by,
        uploaded_by_name,
        total_records,
        new_bookings,
        updated_bookings,
        skipped_records,
        already_delivered_preserved
      )
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
      `,
      [
        agencyId,
        String(req.file.originalname || "ioc-pending-bookings.xlsx").slice(0, 255),
        uploadedBy,
        uploadedByName,
        parsed.totalRecords,
        newBookings,
        updatedBookings,
        parsed.skippedRecords,
        alreadyDeliveredPreserved,
      ]
    );

    const uploadId = uploadInsertResult.insertId;

    // Upsert bookings in chunks; never reset already DELIVERED bookings back to PENDING
    for (const chunk of chunkArray(parsed.records, CHUNK_SIZE)) {
      const values = chunk.map((rec) => [
        agencyId,
        rec.bookingNumber,
        rec.consumerNumber,
        rec.consumerId,
        rec.customerName,
        rec.customerMobile,
        rec.equipment,
        rec.quantity,
        rec.bookDate,
        rec.bookTime,
        rec.cashmemoNumber,
        rec.cashmemoDate,
        rec.cashmemoTime,
        rec.localCashmemo,
        rec.totalAmount,
        rec.category,
        rec.deliveryBoyName,
        "PENDING",
        uploadId,
      ]);

      await connection.query(
        `
        INSERT INTO ioc_pending_bookings
        (
          agency_id,
          booking_number,
          consumer_number,
          consumer_id,
          customer_name,
          customer_mobile,
          equipment,
          quantity,
          book_date,
          book_time,
          cashmemo_number,
          cashmemo_date,
          cashmemo_time,
          local_cashmemo,
          total_amount,
          category,
          delivery_boy_name,
          status,
          last_upload_id
        )
        VALUES ?
        ON DUPLICATE KEY UPDATE
          consumer_number = IF(status = 'DELIVERED', consumer_number, VALUES(consumer_number)),
          consumer_id = IF(status = 'DELIVERED', consumer_id, VALUES(consumer_id)),
          customer_name = IF(status = 'DELIVERED', customer_name, VALUES(customer_name)),
          customer_mobile = IF(status = 'DELIVERED', customer_mobile, VALUES(customer_mobile)),
          equipment = IF(status = 'DELIVERED', equipment, VALUES(equipment)),
          quantity = IF(status = 'DELIVERED', quantity, VALUES(quantity)),
          book_date = IF(status = 'DELIVERED', book_date, VALUES(book_date)),
          book_time = IF(status = 'DELIVERED', book_time, VALUES(book_time)),
          cashmemo_number = IF(status = 'DELIVERED', cashmemo_number, VALUES(cashmemo_number)),
          cashmemo_date = IF(status = 'DELIVERED', cashmemo_date, VALUES(cashmemo_date)),
          cashmemo_time = IF(status = 'DELIVERED', cashmemo_time, VALUES(cashmemo_time)),
          local_cashmemo = IF(status = 'DELIVERED', local_cashmemo, VALUES(local_cashmemo)),
          total_amount = IF(status = 'DELIVERED', total_amount, VALUES(total_amount)),
          category = IF(status = 'DELIVERED', category, VALUES(category)),
          delivery_boy_name = IF(status = 'DELIVERED', delivery_boy_name, VALUES(delivery_boy_name)),
          last_upload_id = IF(status = 'DELIVERED', last_upload_id, VALUES(last_upload_id)),
          status = IF(status = 'DELIVERED', 'DELIVERED', 'PENDING')
        `,
        [values]
      );
    }

    const summary = await getIocBookingSummaryStats(connection, agencyId);
    await connection.commit();

    return res.status(200).json({
      success: true,
      message: "IOC Pending Bookings uploaded and synced successfully.",
      data: {
        uploadId,
        fileName: req.file.originalname,
        uploadedByName,
        totalRecords: parsed.totalRecords,
        newBookings,
        updatedBookings,
        alreadyDeliveredPreserved,
        skippedRecords: parsed.skippedRecords,
        warnings: parsed.warnings,
        summary,
      },
    });
  } catch (error) {
    if (connection) {
      await connection.rollback().catch(() => {});
    }
    if (error instanceof InvalidExcelFormatError) {
      return res.status(400).json({
        success: false,
        message: error.message,
      });
    }
    console.error("uploadIocPendingBookings error:", error);
    return res.status(500).json({
      success: false,
      message: "Failed to upload IOC Pending Bookings Excel.",
      error: error.message,
    });
  } finally {
    if (connection) {
      connection.release();
    }
    safeUnlink(filePath);
  }
};

export const listIocPendingBookings = async (req, res) => {
  const connection = await db.getConnection();

  try {
    const agencyId = Number(req.user?.agency_id || 1);
    const statusFilter = String(req.query.status || "ALL").trim().toUpperCase();
    const search = String(req.query.search || "").trim();

    const params = [agencyId];
    let whereClause = "WHERE b.agency_id = ?";

    if (statusFilter === "PENDING" || statusFilter === "DELIVERED") {
      whereClause += " AND b.status = ?";
      params.push(statusFilter);
    }

    if (search) {
      whereClause += `
        AND (
          b.booking_number LIKE ?
          OR b.consumer_number LIKE ?
          OR b.consumer_id LIKE ?
          OR b.customer_name LIKE ?
          OR b.customer_mobile LIKE ?
        )
      `;
      const term = `%${search}%`;
      params.push(term, term, term, term, term);
    }

    const [rows] = await connection.query(
      `
      SELECT b.*
      FROM ioc_pending_bookings b
      ${whereClause}
      ORDER BY
        CASE WHEN b.status = 'PENDING' THEN 0 ELSE 1 END,
        b.updated_at DESC,
        b.id DESC
      `,
      params
    );

    const [uploadRows] = await connection.query(
      `
      SELECT
        id,
        agency_id,
        file_name,
        uploaded_by,
        uploaded_by_name,
        total_records,
        new_bookings,
        updated_bookings,
        skipped_records,
        already_delivered_preserved,
        created_at
      FROM ioc_booking_uploads
      WHERE agency_id = ?
      ORDER BY created_at DESC, id DESC
      `,
      [agencyId]
    );

    const summary = await getIocBookingSummaryStats(connection, agencyId);

    return res.status(200).json({
      success: true,
      data: {
        summary,
        bookings: rows.map(formatBookingRow),
        uploads: uploadRows.map((u) => ({
          id: Number(u.id),
          fileName: u.file_name || "IOC Pending Bookings.xlsx",
          uploadedBy: u.uploaded_by ? Number(u.uploaded_by) : null,
          uploadedByName: u.uploaded_by_name || "Staff",
          totalRecords: Number(u.total_records || 0),
          newBookings: Number(u.new_bookings || 0),
          updatedBookings: Number(u.updated_bookings || 0),
          skippedRecords: Number(u.skipped_records || 0),
          alreadyDeliveredPreserved: Number(u.already_delivered_preserved || 0),
          uploadedAt: u.created_at,
        })),
      },
    });
  } catch (error) {
    console.error("listIocPendingBookings error:", error);
    return res.status(500).json({
      success: false,
      message: "Failed to fetch IOC pending bookings.",
      error: error.message,
    });
  } finally {
    connection.release();
  }
};

export const getIocBookingUploadHistory = async (req, res) => {
  const connection = await db.getConnection();

  try {
    const agencyId = Number(req.user?.agency_id || 1);
    const [rows] = await connection.query(
      `
      SELECT
        id,
        agency_id,
        file_name,
        uploaded_by,
        uploaded_by_name,
        total_records,
        new_bookings,
        updated_bookings,
        skipped_records,
        already_delivered_preserved,
        created_at
      FROM ioc_booking_uploads
      WHERE agency_id = ?
      ORDER BY created_at DESC, id DESC
      `,
      [agencyId]
    );

    return res.status(200).json({
      success: true,
      data: rows.map((u) => ({
        id: Number(u.id),
        fileName: u.file_name || "IOC Pending Bookings.xlsx",
        uploadedBy: u.uploaded_by ? Number(u.uploaded_by) : null,
        uploadedByName: u.uploaded_by_name || "Staff",
        totalRecords: Number(u.total_records || 0),
        newBookings: Number(u.new_bookings || 0),
        updatedBookings: Number(u.updated_bookings || 0),
        skippedRecords: Number(u.skipped_records || 0),
        alreadyDeliveredPreserved: Number(u.already_delivered_preserved || 0),
        uploadedAt: u.created_at,
      })),
    });
  } catch (error) {
    console.error("getIocBookingUploadHistory error:", error);
    return res.status(500).json({
      success: false,
      message: "Failed to fetch IOC booking upload history.",
      error: error.message,
    });
  } finally {
    connection.release();
  }
};

/**
 * Resolves an uploaded IOC Pending Booking record by exact or stripped candidate codes.
 */
export const findIocBookingForDriver = async (executor, agencyId, rawQuery) => {
  const { primaryCode, candidates } = extractBookingLookupCandidates(rawQuery);
  if (!candidates.length) {
    return { primaryCode: "", candidates: [], bookingRow: null };
  }

  const normalizedCandidates = Array.from(
    new Set(
      candidates
        .map((c) => c.replace(/[\s\-_]+/g, "").toLowerCase())
        .filter((c) => c.length >= 3)
    )
  );

  const exactPlaceholders = candidates.map(() => "?").join(",");
  let sql = `
    SELECT *
    FROM ioc_pending_bookings
    WHERE agency_id = ?
      AND (booking_number IN (${exactPlaceholders})
  `;
  const params = [agencyId, ...candidates];

  if (normalizedCandidates.length) {
    const normPlaceholders = normalizedCandidates.map(() => "?").join(",");
    sql += ` OR LOWER(REPLACE(REPLACE(REPLACE(booking_number, '-', ''), ' ', ''), '_', '')) IN (${normPlaceholders})`;
    params.push(...normalizedCandidates);
  }

  sql += `
      )
    ORDER BY
      CASE WHEN booking_number = ? THEN 0 ELSE 1 END,
      id DESC
    LIMIT 1
  `;
  params.push(primaryCode);

  const [rows] = await executor.query(sql, params);
  return {
    primaryCode,
    candidates,
    bookingRow: rows[0] || null,
  };
};

/**
 * Resolves linked user/address info for a matched IOC booking record so the driver
 * app receives consumer, address, customerType, and booking details together.
 */
export const hydrateDriverCustomerFromBooking = async (executor, agencyId, bookingRow) => {
  const booking = formatBookingRow(bookingRow);

  const matchClauses = [];
  const matchParams = [agencyId];

  if (booking.consumerNumber) {
    matchClauses.push("u.consumer_number = ?");
    matchParams.push(booking.consumerNumber);
  }
  if (booking.consumerId) {
    matchClauses.push("u.consumer_id = ?");
    matchParams.push(booking.consumerId);
  }
  if (booking.customerMobile) {
    matchClauses.push("u.phone = ?");
    matchParams.push(booking.customerMobile);
  }

  let matchedUser = null;
  if (matchClauses.length) {
    const [userRows] = await executor.query(
      `
      SELECT
        u.id,
        u.name,
        u.phone,
        u.email,
        u.consumer_number,
        u.consumer_id,
        u.customer_type,
        a.address
      FROM users u
      LEFT JOIN addresses a ON a.user_id = u.id
      WHERE u.role = 'CUSTOMER'
        AND u.agency_id = ?
        AND (${matchClauses.join(" OR ")})
      ORDER BY
        CASE WHEN u.consumer_number = ? THEN 0 ELSE 1 END,
        a.is_default DESC,
        a.id DESC
      LIMIT 1
      `,
      [...matchParams, booking.consumerNumber || ""]
    );
    matchedUser = userRows[0] || null;
  }

  const customerType = matchedUser
    ? normalizeCustomerType(matchedUser.customer_type)
    : CUSTOMER_TYPE.NEW;

  return {
    id: matchedUser ? Number(matchedUser.id) : null,
    name: matchedUser?.name || booking.customerName || "IOC Customer",
    phone: booking.customerMobile || matchedUser?.phone || "",
    email: matchedUser?.email || null,
    consumerNumber: booking.consumerNumber || matchedUser?.consumer_number || null,
    consumerId: booking.consumerId || matchedUser?.consumer_id || null,
    address: matchedUser?.address || "",
    customerType,
    customer_type: customerType,
    canReturnCylinder: canCustomerReturnCylinder(customerType),
    productType: booking.productType,
    quantity: booking.quantity,
    bookingNumber: booking.bookingNumber,
    bookingStatus: booking.status,
    booking,
  };
};

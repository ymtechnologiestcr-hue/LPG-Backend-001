import { iocAmountSql } from "../utils/onlineAmounts.js";
import db from "../config/db.js";
import { getDriverCarryForward } from "../utils/driverCarryForward.js";
import {
  getAgencyProductFilterParams,
  getAgencyProductSqlFilter,
  resolveOrCreateAgencyStockAreaId,
} from "../utils/agencyStockScope.js";
import { syncTodaySnapshotWithLiveStock } from "../utils/stockLedger.js";
import {
  CUSTOMER_TYPE,
  canCustomerReturnCylinder,
  isCylinderProduct,
  normalizeCustomerType,
  promoteCustomerToExisting,
} from "../utils/customerType.js";
import {
  findIocBookingForDriver,
  getIocBookingSummaryStats,
  hydrateDriverCustomerFromBooking,
} from "./iocBookingController.js";

const getBatchNo = (saleId) => `B-${saleId}`;
const toNumber = (value) => Number(value || 0);
const DEFAULT_STOCK_AREA_ID = 1;
const getProductSizeFromName = (name = "") => {
  const match = String(name).match(/\d+\.?\d*\s?kg/i);
  return match ? match[0].replace(/\s/g, " ") : "";
};

const DATE_ONLY_REGEX = /^\d{4}-\d{2}-\d{2}$/;

const getTodayIsoDate = () => {
  const now = new Date();
  const y = now.getFullYear();
  const m = String(now.getMonth() + 1).padStart(2, "0");
  const d = String(now.getDate()).padStart(2, "0");
  return `${y}-${m}-${d}`;
};

// Normalises a DB timestamp/date into a local YYYY-MM-DD string so it can be
// compared against getTodayIsoDate() without timezone drift.
const toIsoDateString = (value) => {
  if (!value) {
    return null;
  }

  if (typeof value === "string") {
    return value.slice(0, 10);
  }

  const parsed = value instanceof Date ? value : new Date(value);

  if (Number.isNaN(parsed.getTime())) {
    return null;
  }

  const y = parsed.getFullYear();
  const m = String(parsed.getMonth() + 1).padStart(2, "0");
  const d = String(parsed.getDate()).padStart(2, "0");

  return `${y}-${m}-${d}`;
};

const resolveDateRange = (query = {}) => {
  const rawStartDate = String(query?.startDate || "");
  const rawEndDate = String(query?.endDate || "");

  const startDate = DATE_ONLY_REGEX.test(rawStartDate) ? rawStartDate : null;
  const endDate = DATE_ONLY_REGEX.test(rawEndDate) ? rawEndDate : null;

  if (!startDate && !endDate) {
    const today = getTodayIsoDate();
    return { startDate: today, endDate: today };
  }

  const computedStartDate = startDate || endDate;
  const computedEndDate = endDate || startDate;

  if (computedStartDate <= computedEndDate) {
    return { startDate: computedStartDate, endDate: computedEndDate };
  }

  return { startDate: computedEndDate, endDate: computedStartDate };
};

const resolveDriverId = async (value, queryRunner = db) => {
  const numericValue = Number(value);

  if (!numericValue || Number.isNaN(numericValue)) {
    return null;
  }

  const [driverRows] = await queryRunner.execute(
    `
    SELECT id
    FROM drivers
    WHERE id = ?
    LIMIT 1
    `,
    [numericValue],
  );

  if (driverRows.length) {
    return Number(driverRows[0].id);
  }

  const [userMappedRows] = await queryRunner.execute(
    `
    SELECT id
    FROM drivers
    WHERE user_id = ?
    LIMIT 1
    `,
    [numericValue],
  );

  if (userMappedRows.length) {
    return Number(userMappedRows[0].id);
  }

  // Self-healing: if the user is a driver in users table but missing from drivers table, create the driver record
  try {
    const [userRows] = await queryRunner.execute(
      `
      SELECT id, role, agency_id
      FROM users
      WHERE id = ?
        AND role IN ('DRIVER', 'DELIVERY_AGENT')
      LIMIT 1
      `,
      [numericValue],
    );

    if (userRows.length) {
      const [insertRes] = await queryRunner.execute(
        `
        INSERT INTO drivers (user_id, agency_id, is_available, rating, created_at)
        VALUES (?, ?, 1, 0.0, NOW())
        `,
        [userRows[0].id, userRows[0].agency_id || null],
      );
      if (insertRes.insertId) {
        return Number(insertRes.insertId);
      }
    }
  } catch (err) {
    console.warn("Could not auto-create missing driver record:", err);
  }

  return null;
};

const resolveDriverAgencyId = async (user, queryRunner = db) => {
  if (user?.agency_id && Number(user.agency_id) > 0) {
    return Number(user.agency_id);
  }
  const userId = user?.id || user?.user_id;
  if (userId && Number(userId) > 0) {
    const [uRows] = await queryRunner.execute(
      "SELECT agency_id FROM users WHERE id = ? LIMIT 1",
      [Number(userId)]
    );
    if (uRows.length && uRows[0].agency_id) {
      return Number(uRows[0].agency_id);
    }
    const [dRows] = await queryRunner.execute(
      "SELECT agency_id FROM drivers WHERE id = ? OR user_id = ? LIMIT 1",
      [Number(userId), Number(userId)]
    );
    if (dRows.length && dRows[0].agency_id) {
      return Number(dRows[0].agency_id);
    }
  }
  if (user?.driver_id && Number(user.driver_id) > 0) {
    const [dRows] = await queryRunner.execute(
      "SELECT agency_id FROM drivers WHERE id = ? LIMIT 1",
      [Number(user.driver_id)]
    );
    if (dRows.length && dRows[0].agency_id) {
      return Number(dRows[0].agency_id);
    }
  }
  return null;
};

const reserveStockForBooking = async (connection, productId, requiredQty, agencyId = 1) => {
  let remaining = Number(requiredQty || 0);

  if (remaining <= 0) {
    return;
  }

  const effectiveAgencyId = agencyId || 1;

  const [availableRows] = await connection.execute(
    `
    SELECT COALESCE(SUM(quantity), 0) AS available_qty
    FROM stock
    WHERE product_id = ? AND agency_id = ?
    FOR UPDATE
    `,
    [Number(productId), effectiveAgencyId],
  );

  const availableQty = Number(availableRows[0]?.available_qty || 0);

  if (availableQty < remaining) {
    throw new Error(
      `Insufficient stock for product ${productId}. Available ${availableQty}, required ${remaining}`,
    );
  }

  const [rows] = await connection.execute(
    `
    SELECT id, COALESCE(quantity, 0) AS quantity
    FROM stock
    WHERE product_id = ? AND agency_id = ?
    ORDER BY (stock_area_id = ?) DESC, id ASC
    FOR UPDATE
    `,
    [Number(productId), effectiveAgencyId, DEFAULT_STOCK_AREA_ID],
  );

  for (const row of rows) {
    if (remaining <= 0) {
      break;
    }

    const currentQty = Number(row.quantity || 0);

    if (currentQty <= 0) {
      continue;
    }

    const deductQty = Math.min(currentQty, remaining);

    await connection.execute(
      `
      UPDATE stock
      SET quantity = GREATEST(COALESCE(quantity, 0) - ?, 0),
          updated_at = NOW()
      WHERE id = ?
      `,
      [deductQty, row.id],
    );

    remaining -= deductQty;
  }
};

const restoreStockForBooking = async (connection, productId, quantity, agencyId = 1) => {
  const qty = Number(quantity || 0);

  if (qty <= 0) {
    return;
  }

  const effectiveAgencyId = agencyId || 1;

  const [rows] = await connection.execute(
    `
    SELECT id
    FROM stock
    WHERE product_id = ? AND agency_id = ?
    ORDER BY (stock_area_id = ?) DESC, id ASC
    LIMIT 1
    FOR UPDATE
    `,
    [Number(productId), effectiveAgencyId, DEFAULT_STOCK_AREA_ID],
  );

  if (rows.length) {
    await connection.execute(
      `
      UPDATE stock
      SET quantity = COALESCE(quantity, 0) + ?,
          updated_at = NOW()
      WHERE id = ?
      `,
      [qty, rows[0].id],
    );
    try {
      await syncTodaySnapshotWithLiveStock(connection, effectiveAgencyId, Number(productId));
    } catch (e) {
      console.warn("Could not sync snapshot in restoreStockForBooking:", e.message);
    }
    return;
  }

  const stockAreaId = await resolveOrCreateAgencyStockAreaId(
    connection,
    effectiveAgencyId
  );

  await connection.execute(
    `
    INSERT INTO stock
    (
      product_id,
      stock_area_id,
      quantity,
      empty_quantity,
      defective_quantity,
      agency_id
    )
    VALUES (?, ?, ?, 0, 0, ?)
    `,
    [Number(productId), stockAreaId, qty, effectiveAgencyId],
  );
  try {
    await syncTodaySnapshotWithLiveStock(connection, effectiveAgencyId, Number(productId), stockAreaId);
  } catch (e) {
    console.warn("Could not sync snapshot in restoreStockForBooking insert:", e.message);
  }
};

const addEmptyStockToGodown = async (connection, productId, qty, agencyId = 1) => {
  const quantity = Number(qty || 0);

  if (!quantity || quantity <= 0) {
    return;
  }

  const effectiveAgencyId = agencyId || 1;

  const [rows] = await connection.execute(
    `
    SELECT id
    FROM stock
    WHERE product_id = ? AND agency_id = ?
    ORDER BY (stock_area_id = ?) DESC, id ASC
    LIMIT 1
    FOR UPDATE
    `,
    [Number(productId), effectiveAgencyId, DEFAULT_STOCK_AREA_ID],
  );

  if (rows.length) {
    await connection.execute(
      `
      UPDATE stock
      SET empty_quantity = COALESCE(empty_quantity, 0) + ?,
          updated_at = NOW()
      WHERE id = ?
      `,
      [quantity, rows[0].id],
    );
    try {
      await syncTodaySnapshotWithLiveStock(connection, effectiveAgencyId, Number(productId));
    } catch (e) {
      console.warn("Could not sync snapshot in addEmptyStockToGodown:", e.message);
    }
    return;
  }

  await connection.execute(
    `
    INSERT INTO stock
    (
      product_id,
      stock_area_id,
      quantity,
      empty_quantity,
      defective_quantity,
      agency_id
    )
    VALUES (?, NULL, 0, ?, 0, ?)
    `,
    [Number(productId), quantity, effectiveAgencyId],
  );
  try {
    await syncTodaySnapshotWithLiveStock(connection, effectiveAgencyId, Number(productId));
  } catch (e) {
    console.warn("Could not sync snapshot in addEmptyStockToGodown insert:", e.message);
  }
};

export const getDriverDashboard = async (req, res) => {
  try {
    const { page = 1, limit = 10, search = "", startDate, endDate } = req.query;

    const offset = (page - 1) * limit;

    // =========================
    // DATE FILTER
    // =========================
    let dateFilter = "";
    let dateValues = [];

    if (startDate && endDate) {
      dateFilter = `AND DATE(s.delivered_at) BETWEEN ? AND ?`;
      dateValues = [startDate, endDate];
    }

    // =========================
    // SEARCH FILTER
    // =========================
    let searchFilter = "";
    let searchValues = [];

    if (search) {
      searchFilter = `AND u.name LIKE ?`;
      searchValues = [`%${search}%`];
    }

    // =========================
    // SUMMARY CARDS
    // =========================
    const [summary] = await db.query(
      `
      SELECT 
        COUNT(DISTINCT d.id) AS totalDrivers,

        COUNT(DISTINCT CASE 
          WHEN u.status = 'ACTIVE' AND d.is_available = 1 THEN d.id 
        END) AS activeToday,

        COALESCE(SUM(CASE 
          WHEN s.status = 'DELIVERED' 
          ${startDate && endDate ? "AND DATE(s.delivered_at) BETWEEN ? AND ?" : ""}
          THEN si.quantity ELSE 0 
        END), 0) AS deliveredToday,

        COALESCE(SUM(CASE 
          WHEN s.status = 'ASSIGNED' 
          THEN si.quantity ELSE 0 
        END), 0) AS cylindersInHand

      FROM drivers d
      JOIN users u ON d.user_id = u.id
      LEFT JOIN sales s ON s.driver_id = d.id AND s.agency_id = ?
      LEFT JOIN sales_items si ON si.sale_id = s.id
      WHERE u.agency_id = ? AND (d.agency_id = ? OR d.agency_id IS NULL)
      `,
      [...dateValues, req.user.agency_id, req.user.agency_id, req.user.agency_id]
    );

    // =========================
    // DRIVER TABLE DATA
    // =========================
    const [drivers] = await db.query(
      `
      SELECT 
        d.id,
        u.name,
        u.phone,
        d.rating,
        u.status,
        d.is_available,
        d.vehicle_number,

        COALESCE(SUM(CASE 
          WHEN s.status = 'DELIVERED'
          ${dateFilter}
          THEN si.quantity ELSE 0 
        END), 0) AS deliveriesToday,

        COALESCE(SUM(CASE 
          WHEN s.status = 'ASSIGNED' 
          THEN si.quantity ELSE 0 
        END), 0) AS inHand

      FROM drivers d
      JOIN users u ON d.user_id = u.id
      LEFT JOIN sales s ON s.driver_id = d.id AND s.agency_id = ?
      LEFT JOIN sales_items si ON si.sale_id = s.id

      WHERE u.agency_id = ? AND (d.agency_id = ? OR d.agency_id IS NULL)
      ${searchFilter}

      GROUP BY d.id, u.name, u.phone, d.rating, u.status, d.is_available, d.vehicle_number
      ORDER BY deliveriesToday DESC

      LIMIT ? OFFSET ?
      `,
      [...dateValues, req.user.agency_id, req.user.agency_id, req.user.agency_id, ...searchValues, Number(limit), Number(offset)],
    );

    console.log({ drivers });
    // =========================
    // COUNT FOR PAGINATION
    // =========================
    const [countResult] = await db.query(
      `
      SELECT COUNT(*) AS total
      FROM drivers d
      JOIN users u ON d.user_id = u.id
      WHERE u.agency_id = ? AND (d.agency_id = ? OR d.agency_id IS NULL)
      ${searchFilter}
      `,
      [req.user.agency_id, req.user.agency_id, ...searchValues],
    );

    return res.json({
      success: true,
      summary: {
        totalDrivers: summary[0].totalDrivers || 0,
        activeToday: summary[0].activeToday || 0,
        deliveredToday: summary[0].deliveredToday || 0,
        cylindersInHand: summary[0].cylindersInHand || 0,
      },
      data: drivers,
      pagination: {
        total: countResult[0].total,
        page: Number(page),
        limit: Number(limit),
        totalPages: Math.ceil(countResult[0].total / limit),
      },
    });
  } catch (error) {
    console.error("Driver Dashboard Error:", error);
    res.status(500).json({ message: "Server Error" });
  }
};

export const createDriver = async (req, res) => {
  try {
    const {
      user_id,
      vehicle_number,
      license_number,
      is_available = 1,
      rating = 0,
    } = req.body;

    // =========================
    // VALIDATION
    // =========================
    if (!user_id) {
      return res.status(400).json({
        success: false,
        message: "user_id is required",
      });
    }

    const [userRows] = await db.query(
      `SELECT agency_id FROM users WHERE id = ? LIMIT 1`,
      [user_id]
    );
    const agencyId = req.user?.agency_id || userRows?.[0]?.agency_id || null;

    // =========================
    // INSERT DRIVER
    // =========================
    const [result] = await db.execute(
      `
      INSERT INTO drivers 
      (user_id, agency_id, vehicle_number, license_number, is_available, rating, created_at)
      VALUES (?, ?, ?, ?, ?, ?, NOW())
      `,
      [
        user_id,
        agencyId,
        vehicle_number || null,
        license_number || null,
        is_available,
        rating,
      ],
    );

    return res.status(201).json({
      success: true,
      message: "Driver created successfully",
      driver_id: result.insertId,
    });
  } catch (error) {
    console.error("Create Driver Error:", error);
    res.status(500).json({
      success: false,
      message: "Server Error",
    });
  }
};

export const resolveDriverCustomerOrBooking = async (req, res, options = {}) => {
  try {
    const rawQuery = req.query.code || req.query.bookingNumber || req.query.query;
    const source = String(req.query.source || options.source || "AUTO").toUpperCase();

    if (!rawQuery || !String(rawQuery).trim()) {
      return res.status(400).json({
        success: false,
        message: "query or booking code is required",
      });
    }

    const searchValue = String(rawQuery).trim();
    const agencyId = await resolveDriverAgencyId(req.user);

    if (!agencyId) {
      return res.status(403).json({
        success: false,
        message: "Driver agency could not be determined. Please log in again.",
      });
    }

    // 1. Check uploaded IOC Pending Bookings by Booking Number / QR payload first
    const { candidates, bookingRow } = await findIocBookingForDriver(
      db,
      agencyId,
      searchValue,
    );

    if (bookingRow) {
      const hydrated = await hydrateDriverCustomerFromBooking(
        db,
        agencyId,
        bookingRow,
      );

      if (String(bookingRow.status).toUpperCase() === "DELIVERED") {
        return res.status(409).json({
          success: false,
          code: "BOOKING_ALREADY_DELIVERED",
          message: "This Booking Is Already Delivered",
          data: hydrated,
        });
      }

      const summary = await getIocBookingSummaryStats(db, agencyId);

      return res.status(200).json({
        success: true,
        message: "Customer details retrieved successfully",
        data: {
          ...hydrated,
          pendingBookingsCount: summary.pendingBookings,
          totalBookingsCount: summary.totalBookings,
        },
      });
    }

    // 2. Fallback to existing agency customer directory by phone / consumer number
    const lookupTerms = Array.from(new Set([searchValue, ...candidates].filter(Boolean)));
    for (const term of lookupTerms) {
      const [rows] = await db.execute(
        `
        SELECT
          u.id,
          u.name,
          u.phone,
          u.email,
          u.consumer_number,
          u.customer_type,
          a.address
        FROM users u
        LEFT JOIN addresses a
          ON a.user_id = u.id
        WHERE u.role = 'CUSTOMER'
          AND u.agency_id = ?
          AND (
            u.phone = ?
            OR u.consumer_number = ?
            OR u.consumer_id = ?
            OR u.consumer_number REGEXP CONCAT('^[^0-9]*', ?, '$')
          )
        ORDER BY a.is_default DESC, a.id DESC
        LIMIT 1
        `,
        [agencyId, term, term, term, term],
      );

      if (rows.length) {
        const customerType = normalizeCustomerType(rows[0].customer_type);
        const summary = await getIocBookingSummaryStats(db, agencyId);

        return res.status(200).json({
          success: true,
          message: "Customer found successfully",
          data: {
            id: Number(rows[0].id),
            name: rows[0].name,
            phone: rows[0].phone,
            email: rows[0].email,
            consumerNumber: rows[0].consumer_number || null,
            address: rows[0].address || "",
            customerType,
            customer_type: customerType,
            canReturnCylinder: canCustomerReturnCylinder(customerType),
            pendingBookingsCount: summary.pendingBookings,
            totalBookingsCount: summary.totalBookings,
          },
        });
      }
    }

    // 3. Distinguish missing Excel upload vs booking/customer not found
    const summary = await getIocBookingSummaryStats(db, agencyId);
    if (summary.totalUploads === 0 || summary.totalBookings === 0) {
      return res.status(404).json({
        success: false,
        code: "NO_BOOKING_EXCEL_UPLOADED",
        message:
          "No IOC Pending Booking Excel has been uploaded yet. Please upload an updated booking file from Customer Dashboard.",
        data: { uploadedToday: false, totalUploads: 0 },
      });
    }

    if (!summary.uploadedToday && (source === "QR" || source === "BOOKING")) {
      return res.status(404).json({
        success: false,
        code: "EXCEL_NOT_UPLOADED_TODAY",
        message:
          "Booking Not Found. Today's IOC Pending Booking Excel has not been uploaded — please upload an updated booking file.",
        data: { uploadedToday: false, totalUploads: summary.totalUploads },
      });
    }

    return res.status(404).json({
      success: false,
      code: "BOOKING_NOT_FOUND",
      message: summary.uploadedToday
        ? "Booking Not Found"
        : "Booking Not Found. No IOC Pending Booking Excel uploaded today — please upload an updated booking file.",
      data: {
        uploadedToday: summary.uploadedToday,
        totalUploads: summary.totalUploads,
      },
    });
  } catch (error) {
    console.error("resolveDriverCustomerOrBooking error:", error);
    return res.status(500).json({
      success: false,
      message: "Failed to find booking or customer",
      error: error.message,
    });
  }
};

export const findCustomerForDriverApp = (req, res) =>
  resolveDriverCustomerOrBooking(req, res, { source: "AUTO" });

export const lookupBookingForDriverApp = (req, res) =>
  resolveDriverCustomerOrBooking(req, res, { source: "BOOKING" });

export const getDriverDeliveriesApp = async (req, res) => {
  try {
    const { driverId } = req.params;
    const { flag } = req.query;
    const { startDate, endDate } = resolveDateRange(req.query);

    if (!driverId) {
      return res.status(400).json({
        success: false,
        message: "driverId is required",
      });
    }

    const numericDriverId = await resolveDriverId(driverId);

    if (!numericDriverId) {
      return res.status(400).json({
        success: false,
        message: "Valid driverId is required",
      });
    }

    const [statsRows] = await db.execute(
      `
      SELECT
        COALESCE(SUM(batch_stats.allocated_qty), 0) AS allocated,
        COALESCE(SUM(batch_stats.return_qty), 0) AS returned,
        COALESCE(SUM(batch_stats.defective_qty), 0) AS defective
      FROM (
        SELECT
          asi.id,
          COALESCE(asi.quantity, 0) AS allocated_qty,
          COALESCE(return_data.return_qty, 0) AS return_qty,
          COALESCE(return_data.defective_qty, 0) AS defective_qty
        FROM sales_items asi
        INNER JOIN sales a ON a.id = asi.sale_id
        LEFT JOIN (
          SELECT
            st.allocation_sales_item_id,
            SUM(CASE WHEN st.is_defective = 0 THEN COALESCE(st.quantity, 0) ELSE 0 END) AS return_qty,
            SUM(CASE WHEN st.is_defective = 1 THEN COALESCE(st.quantity, 0) ELSE 0 END) AS defective_qty
          FROM stock_transactions st
          WHERE st.driver_id = ?
            AND st.stock_from = 'driver'
            AND st.type = 'PURCHASE_RETURN'
            AND st.isApproved IN (0, 1)
            AND st.allocation_sales_item_id IS NOT NULL
          GROUP BY st.allocation_sales_item_id
        ) return_data ON return_data.allocation_sales_item_id = asi.id
        WHERE a.driver_id = ?
          AND a.status = 'ASSIGNED'
          AND asi.allocation_sales_item_id IS NULL
          AND DATE(COALESCE(a.assigned_at, a.created_at)) BETWEEN ? AND ?
      ) batch_stats
      `,
      [numericDriverId, numericDriverId, startDate, endDate],
    );

    // Delivered: actual DELIVERED sales in the date range — same source as the delivered list page
    const [deliveredRows] = await db.execute(
      `
      SELECT COALESCE(SUM(si.delivered_qty), 0) AS delivered
      FROM sales s
      INNER JOIN sales_items si ON si.sale_id = s.id
      WHERE s.driver_id = ?
        AND s.status = 'DELIVERED'
        AND DATE(COALESCE(s.delivered_at, s.created_at)) BETWEEN ? AND ?
      `,
      [numericDriverId, startDate, endDate],
    );

    // Dashboard collection should match driver collection flow:
    // include ASSIGNED (not yet sent) + PENDING (sent, awaiting cashier approval)
    // including carried forward unsettled collections up to the end of the date range.
    const [pendingCollectionRows] = await db.execute(
      `
      SELECT COALESCE(SUM(sh.amount), 0) AS pending_collection
      FROM settlement_history sh
      WHERE sh.driver_id = ?
        AND sh.status IN ('ASSIGNED', 'PENDING')
        AND DATE(sh.created_at) <= ?
      `,
      [numericDriverId, endDate],
    );

    let statusFilterQuery = "";

    if (flag === "allocated") {
      statusFilterQuery = `
        AND s.status IN ('PENDING', 'ASSIGNED')
        AND si.status IN ('PENDING', 'ASSIGNED')
      `;
    } else {
      statusFilterQuery = `
        AND s.status = 'DELIVERED'
        AND si.status = 'DELIVERED'
      `;
    }

    const [deliveryRows] = await db.execute(
      `
      SELECT
        s.id AS sale_id,
        s.customer_id,
        s.booking_number,
        u.name AS customer_name,
        u.consumer_number,
        u.customer_type,
        a.address,
        COALESCE(
          GROUP_CONCAT(DISTINCT pr.name ORDER BY pr.name SEPARATOR ', '),
          'N/A'
        ) AS product_name,
        COALESCE(SUM(si.delivered_qty), 0) AS quantity,
        COALESCE(MAX(pr.type), 'N/A') AS cylinder_type,
        s.status AS raw_status,
        CASE
          WHEN s.status = 'DELIVERED' THEN 'Delivered'
          WHEN s.status = 'ASSIGNED' THEN 'Pending'
          WHEN s.status = 'PENDING' THEN 'Pending'
          ELSE s.status
        END AS display_status,
        COALESCE(s.total_amount, 0) AS total_amount,
        COALESCE(s.transportation_charge, 0) AS transportation_charge,
        COALESCE(s.transportation_charge_tax, 0) AS transportation_charge_tax,
        s.created_at,
        s.delivered_at,
        CASE
          WHEN s.payment_method = 'ONLINE' THEN 'ONLINE'
          ELSE COALESCE(
            MAX(CASE WHEN p.status = 'SUCCESS' THEN p.method ELSE NULL END),
            s.payment_method,
            'N/A'
          )
        END AS payment_mode
      FROM sales s
      LEFT JOIN users u ON u.id = s.customer_id
      LEFT JOIN addresses a ON a.id = s.address_id
      LEFT JOIN sales_items si ON si.sale_id = s.id
      LEFT JOIN products pr ON pr.id = si.product_id
      LEFT JOIN payments p ON p.sale_id = s.id
      WHERE s.driver_id = ?
        ${statusFilterQuery}
        AND DATE(COALESCE(s.delivered_at, s.created_at)) BETWEEN ? AND ?
      GROUP BY
        s.id,
        s.customer_id,
        s.booking_number,
        u.name,
        u.consumer_number,
        u.customer_type,
        a.address,
        s.status,
        s.total_amount,
        s.transportation_charge,
        s.transportation_charge_tax,
        s.created_at,
        s.delivered_at,
        s.payment_method
      ORDER BY COALESCE(s.delivered_at, s.created_at) DESC, s.id DESC
      `,
      [numericDriverId, startDate, endDate],
    );

    // Cylinders the driver was still holding when the range opened. They are
    // carried forward and counted as allocated for this range.
    const { total: carriedForward } = await getDriverCarryForward(db, {
      driverId: numericDriverId,
      asOfDate: startDate,
      openingBalance: true,
    });

    // Batch-linked deliveries and returns that happened inside the range, so
    // clearing carried-forward stock lowers the in-hand figure for this range.
    const [batchDeliveredRows] = await db.execute(
      `
      SELECT COALESCE(SUM(COALESCE(child.delivered_qty, child.quantity, 0)), 0) AS delivered
      FROM sales_items child
      INNER JOIN sales cs ON cs.id = child.sale_id
      WHERE cs.driver_id = ?
        AND cs.status = 'DELIVERED'
        AND child.allocation_sales_item_id IS NOT NULL
        AND DATE(COALESCE(cs.delivered_at, cs.created_at)) BETWEEN ? AND ?
      `,
      [numericDriverId, startDate, endDate],
    );

    const [batchReturnedRows] = await db.execute(
      `
      SELECT
        COALESCE(SUM(
          CASE WHEN st.is_defective = 0 THEN COALESCE(st.quantity, 0) ELSE 0 END
        ), 0) AS returned,
        COALESCE(SUM(
          CASE WHEN st.is_defective = 1 THEN COALESCE(st.quantity, 0) ELSE 0 END
        ), 0) AS defective
      FROM stock_transactions st
      WHERE st.driver_id = ?
        AND st.stock_from = 'driver'
        AND st.type = 'PURCHASE_RETURN'
        AND st.isApproved IN (0, 1)
        AND st.allocation_sales_item_id IS NOT NULL
        AND DATE(st.created_at) BETWEEN ? AND ?
      `,
      [numericDriverId, startDate, endDate],
    );

    const allocatedInRange = Number(statsRows[0]?.allocated || 0);
    const allocated = allocatedInRange + carriedForward;
    const returned = Number(statsRows[0]?.returned || 0);
    const defective = Number(statsRows[0]?.defective || 0);

    // delivered: from actual delivered sales in date range
    const delivered = Number(deliveredRows[0]?.delivered || 0);

    // inHand: opening balance + this range's allocations, minus everything
    // delivered or returned during the range.
    const ihAllocated = allocated;
    const ihDelivered = Number(batchDeliveredRows[0]?.delivered || 0);
    const ihReturned = Number(batchReturnedRows[0]?.returned || 0);
    const ihDefective = Number(batchReturnedRows[0]?.defective || 0);
    const inHand = Math.max(
      ihAllocated - ihDelivered - ihReturned - ihDefective,
      0,
    );
    const inHandOriginal = Math.max(ihAllocated, 0);

    // Req 10: empties are cumulative up to endDate (carry forward unreturned empties across days,
    // matching how allocated stock carries forward above).
    const [emptiesCollectedRows] = await db.execute(
      `
      SELECT COALESCE(SUM(si.empty_cylinder_qty), 0) AS collected
      FROM sales s
      INNER JOIN sales_items si ON si.sale_id = s.id
      WHERE s.driver_id = ?
        AND s.status = 'DELIVERED'
        AND si.empty_cylinder_status IN ('DELIVERED', 'PARTIAL_DELIVERED')
        AND DATE(COALESCE(s.delivered_at, s.created_at)) <= ?
      `,
      [numericDriverId, endDate],
    );

    // Returned empties count only APPROVED explicit empty return requests, so the
    // driver's returned/in-hand numbers match what the godown has actually received.
    const [emptiesReturnedRows] = await db.execute(
      `
      SELECT COALESCE(SUM(st.quantity), 0) AS returned
      FROM stock_transactions st
      LEFT JOIN sales linked_sale
        ON linked_sale.id = st.reference_id
       AND linked_sale.driver_id = st.driver_id
      WHERE st.driver_id = ?
        AND st.stock_from = 'driver'
        AND st.type = 'EMPTY_RETURN'
        AND COALESCE(st.isApproved, 0) = 1
        AND linked_sale.id IS NULL
        AND DATE(st.created_at) <= ?
      `,
      [numericDriverId, endDate],
    );

    const emptiesOriginal = Number(emptiesCollectedRows[0]?.collected || 0);
    const emptiesReturned = Number(emptiesReturnedRows[0]?.returned || 0);
    const empties = Math.max(emptiesOriginal - emptiesReturned, 0);

    const pendingCollection = Number(
      pendingCollectionRows[0]?.pending_collection || 0,
    );

    // System stock for this driver: quantity of products sold on sales whose
    // IOC OTP has been marked SENT from the customer-issues dashboard, scoped to
    // the same date range as the other stats (by sale delivered/created date).
    const [systemStockRows] = await db.execute(
      `
      SELECT COALESCE(SUM(si.quantity), 0) AS system_stock
      FROM sales s
      INNER JOIN sales_items si ON si.sale_id = s.id
      WHERE s.driver_id = ?
        AND EXISTS (
          SELECT 1 FROM driver_sale_otps dso
          WHERE dso.sale_id = s.id AND dso.status = 'SENT'
        )
        AND DATE(COALESCE(s.delivered_at, s.created_at)) BETWEEN ? AND ?
      `,
      [numericDriverId, startDate, endDate],
    );

    const systemStock = Number(systemStockRows[0]?.system_stock || 0);
    const driverAgencyId = Number(req.user?.agency_id || (await resolveDriverAgencyId(req.user)) || 1);
    const bookingSummary = await getIocBookingSummaryStats(db, driverAgencyId);

    const stats = {
      allocated,
      allocatedToday: allocatedInRange,
      carriedForward,
      delivered,
      pendingCollection,
      empties,
      emptiesOriginal,
      inHand,
      inHandOriginal,
      systemStock,
      newDelivery: 0,
      pendingIocBookings: bookingSummary.pendingBookings,
      totalIocBookings: bookingSummary.totalBookings,
      deliveredIocBookings: bookingSummary.deliveredBookings,
    };

    const deliveries = deliveryRows.map((item) => {
      const customerType = normalizeCustomerType(item.customer_type);
      return {
        saleId: Number(item.sale_id),
        customerId: item.customer_id ? Number(item.customer_id) : null,
        bookingNumber: item.booking_number || null,
        customerName: item.customer_name || "Unknown Customer",
        consumerNumber: item.consumer_number || null,
        customerType,
        customer_type: customerType,
        canReturnCylinder: canCustomerReturnCylinder(customerType),
        address: item.address || "No address available",
        product: item.product_name || "N/A",
        quantity: Number(item.quantity || 0),
        rawStatus: item.raw_status,
        status: item.display_status,
        totalAmount: Number(item.total_amount || 0),
        transportationCharge: Number(item.transportation_charge || 0),
      transportationChargeTax: Number(item.transportation_charge_tax || 0),
        createdAt: item.created_at,
        deliveredAt: item.delivered_at,
        paymentMode: item.payment_mode || "N/A",
        showMarkDelivered: item.raw_status !== "DELIVERED",
        cylinderType: item.cylinder_type || "N/A",
      };
    });

    return res.status(200).json({
      success: true,
      message: "Driver deliveries fetched successfully",
      data: {
        flag: flag || null,
        stats,
        deliveries,
      },
    });
  } catch (error) {
    console.error("getDriverDeliveriesApp error:", error);

    return res.status(500).json({
      success: false,
      message: "Failed to fetch driver deliveries",
      error: error.message,
    });
  }
};

export const markSaleAsDelivered = async (req, res) => {
  const connection = await db.getConnection();

  try {
    const { saleId } = req.params;
    const {
      saleIds,
      payment_method,
      empty_cylinder_qty = 0,
      transportation_charge = 0,
      empty_product_id,
      created_by,
    } = req.body || {};

    // =====================================================
    // BULK MODE
    // PUT /drivers/sales/deliver
    // =====================================================
    if (!saleId) {
      if (!Array.isArray(saleIds) || !saleIds.length) {
        return res.status(400).json({
          success: false,
          message: "saleId param or saleIds array is required",
        });
      }

      const numericSaleIds = saleIds
        .map((id) => Number(id))
        .filter((id) => !Number.isNaN(id));

      if (!numericSaleIds.length) {
        return res.status(400).json({
          success: false,
          message: "saleIds must contain valid numeric ids",
        });
      }

      const placeholders = numericSaleIds.map(() => "?").join(",");

      const [existingRows] = await connection.execute(
        `
        SELECT id, status
        FROM sales
        WHERE id IN (${placeholders})
        `,
        numericSaleIds,
      );

      if (!existingRows.length) {
        return res.status(404).json({
          success: false,
          message: "No matching sales found",
        });
      }

      const updatableIds = existingRows
        .filter(
          (item) => item.status === "PENDING" || item.status === "ASSIGNED",
        )
        .map((item) => item.id);

      if (!updatableIds.length) {
        return res.status(200).json({
          success: true,
          message: "No pending or assigned sales to update",
          data: {
            updatedCount: 0,
            mode: "bulk",
            saleIds: [],
          },
        });
      }

      const updatePlaceholders = updatableIds.map(() => "?").join(",");

      const [updateResult] = await connection.execute(
        `
        UPDATE sales
        SET status = 'DELIVERED',
            delivered_at = NOW()
        WHERE id IN (${updatePlaceholders})
        `,
        updatableIds,
      );

      await connection.execute(
        `
        UPDATE sales_items
        SET status = 'DELIVERED',
            delivered_qty = quantity
        WHERE sale_id IN (${updatePlaceholders})
        `,
        updatableIds,
      );

      await connection.execute(
        `
        UPDATE users u
        INNER JOIN sales s ON s.customer_id = u.id
        SET u.customer_type = 'EXISTING'
        WHERE s.id IN (${updatePlaceholders})
          AND u.role = 'CUSTOMER'
          AND u.customer_type = 'NEW'
          AND EXISTS (
            SELECT 1
            FROM sales_items si
            INNER JOIN products p ON p.id = si.product_id
            LEFT JOIN categories c ON c.id = p.category_id
            WHERE si.sale_id = s.id
              AND LOWER(COALESCE(c.name, '')) NOT LIKE '%regulator%'
              AND LOWER(COALESCE(p.name, '')) NOT LIKE '%regulator%'
              AND LOWER(COALESCE(p.name, '')) NOT REGEXP '(^|[^a-z])pr([^a-z]|$)'
          )
        `,
        updatableIds,
      );

      return res.status(200).json({
        success: true,
        message: "Sales marked as delivered successfully",
        data: {
          updatedCount: updateResult.affectedRows || 0,
          mode: "bulk",
          saleIds: updatableIds,
        },
      });
    }

    // =====================================================
    // SINGLE MODE
    // PUT /drivers/sale/:saleId/deliver
    // =====================================================
    const numericSaleId = Number(saleId);

    if (Number.isNaN(numericSaleId)) {
      return res.status(400).json({
        success: false,
        message: "Invalid saleId",
      });
    }

    const numericEmptyQty = Number(empty_cylinder_qty || 0);
    const transportationCharge = Number(transportation_charge || 0);

    if (Number.isNaN(numericEmptyQty) || numericEmptyQty < 0) {
      return res.status(400).json({
        success: false,
        message: "empty_cylinder_qty must be a valid non-negative number",
      });
    }

    if (!Number.isFinite(transportationCharge) || transportationCharge < 0) {
      return res.status(400).json({
        success: false,
        message: "transportation_charge must be a valid non-negative amount",
      });
    }

    const normalizedPaymentMethod = String(payment_method || "").toUpperCase();
    if (!["CASH", "UPI", "ONLINE", "CREDIT"].includes(normalizedPaymentMethod)) {
      return res.status(400).json({
        success: false,
        message: "payment_method must be CASH, UPI, ONLINE, or CREDIT",
      });
    }

    await connection.beginTransaction();

    const [saleRows] = await connection.execute(
      `
      SELECT id, customer_id, booking_number, status, total_amount, driver_id, agency_id,
             amount_received, pending_amount, credit_status
      FROM sales
      WHERE id = ?
      FOR UPDATE
      `,
      [numericSaleId],
    );

    if (!saleRows.length) {
      await connection.rollback();
      return res.status(404).json({
        success: false,
        message: "Sale not found",
      });
    }

    const sale = saleRows[0];
    if (sale.status === "DELIVERED") {
      await connection.rollback();
      return res.status(200).json({
        success: true,
        message: "Sale was already delivered",
        data: { updatedCount: 0, mode: "single", saleId: numericSaleId },
      });
    }

    let customerType = CUSTOMER_TYPE.NEW;
    if (sale.customer_id) {
      const [custRows] = await connection.execute(
        `SELECT customer_type FROM users WHERE id = ? AND role = 'CUSTOMER' LIMIT 1 FOR UPDATE`,
        [sale.customer_id],
      );
      if (custRows.length) {
        customerType = normalizeCustomerType(custRows[0].customer_type);
      }
    }

    if (!canCustomerReturnCylinder(customerType) && numericEmptyQty > 0) {
      await connection.rollback();
      return res.status(400).json({
        success: false,
        message:
          "New customers have not purchased a cylinder before and cannot return empty cylinders on their first purchase.",
      });
    }

    const effectiveEmptyQty = canCustomerReturnCylinder(customerType)
      ? numericEmptyQty
      : 0;

    if (transportationCharge > 0) {
      const isCredit = normalizedPaymentMethod === "CREDIT";
      const [productRows] = await connection.execute(
        `SELECT p.type
         FROM sales_items si
         INNER JOIN products p ON p.id = si.product_id
         WHERE si.sale_id = ?
         LIMIT 1`,
        [numericSaleId],
      );
      const transportationTaxRate = productRows[0]?.type === "COMMERCIAL" ? 0.18 : 0.05;
      const transportationChargeTax = Math.round(transportationCharge * transportationTaxRate * 100) / 100;
      const totalTransportationCost = transportationCharge + transportationChargeTax;
      const transportCash = normalizedPaymentMethod === "ONLINE" && req.body.transportation_cash === true;
      const updatedPending =
        Number(sale.pending_amount || 0) +
        (isCredit ? totalTransportationCost : 0);
      const updatedReceived =
        Number(sale.amount_received || 0) +
        (isCredit ? 0 : totalTransportationCost);
      const updatedCreditStatus = updatedPending <= 0
        ? "PAID"
        : updatedReceived > 0
          ? "PARTIAL"
          : "PENDING";
      await connection.execute(
        `
        UPDATE sales
        SET total_amount = COALESCE(total_amount, 0) + ?,
            transportation_charge = COALESCE(transportation_charge, 0) + ?,
            transportation_charge_tax = COALESCE(transportation_charge_tax, 0) + ?,
            transportation_cash = ?,
            pending_amount = ?,
            amount_received = ?,
            credit_status = ?
        WHERE id = ?
        `,
        [
          totalTransportationCost,
          transportationCharge,
          transportationChargeTax,
          transportCash ? 1 : 0,
          updatedPending,
          updatedReceived,
          updatedCreditStatus,
          numericSaleId,
        ],
      );

      if (!isCredit) {
        const paymentMode = normalizedPaymentMethod === "ONLINE"
          ? (transportCash ? "CASH" : "CARD")
          : normalizedPaymentMethod;
        const [paymentResult] = await connection.execute(
          `
          INSERT INTO payments (agency_id, sale_id, amount, method, status, type)
          VALUES (?, ?, ?, ?, 'SUCCESS', 'DRIVER')
          `,
          [sale.agency_id, numericSaleId, totalTransportationCost, paymentMode],
        );

        if (["CASH", "UPI"].includes(paymentMode)) {
          await connection.execute(
            `
            INSERT INTO settlement_history
              (agency_id, driver_id, sale_id, payment_id, method, amount, status, created_at)
            VALUES (?, ?, ?, ?, ?, ?, 'ASSIGNED', NOW())
            `,
            [
              sale.agency_id,
              sale.driver_id,
              numericSaleId,
              paymentResult.insertId,
              paymentMode,
              totalTransportationCost,
            ],
          );
        }
      }
    }

    // update sale status always
    await connection.execute(
      `
      UPDATE sales
      SET status = 'DELIVERED',
          delivered_at = NOW(),
          payment_method = ?
      WHERE id = ?
      `,
      [normalizedPaymentMethod, numericSaleId],
    );

    // update payment status only, as requested
    await connection.execute(
      `
      UPDATE payments
      SET status = 'SUCCESS'
      WHERE sale_id = ?
        AND ? <> 'CREDIT'
      `,
      [numericSaleId, normalizedPaymentMethod],
    );

    // Empty cylinders collected during delivery are tracked on sales_items.
    // A godown return request is created only from the explicit return flow.
    await connection.execute(
      `
      UPDATE sales_items
      SET status = 'DELIVERED',
          empty_cylinder_qty = ?,
          empty_cylinder_status = CASE
            WHEN ? <= 0 THEN 'PENDING'
            WHEN ? >= quantity THEN 'DELIVERED'
            ELSE 'PARTIAL_DELIVERED'
          END,
          delivered_qty = quantity
      WHERE sale_id = ?
      `,
      [effectiveEmptyQty, effectiveEmptyQty, effectiveEmptyQty, numericSaleId],
    );

    const [saleProductRows] = await connection.execute(
      `
      SELECT p.id, p.name, c.name AS category_name
      FROM sales_items si
      INNER JOIN products p ON p.id = si.product_id
      LEFT JOIN categories c ON c.id = p.category_id
      WHERE si.sale_id = ?
      `,
      [numericSaleId],
    );
    const hasCylinderDelivery =
      !saleProductRows.length ||
      saleProductRows.some((prod) => isCylinderProduct(prod));
    let nextCustomerType = customerType;
    if (sale.customer_id && hasCylinderDelivery) {
      await promoteCustomerToExisting(connection, sale.customer_id);
      nextCustomerType = CUSTOMER_TYPE.EXISTING;
    }

    const linkedBookingNumber =
      String(sale.booking_number || req.body?.booking_number || req.body?.bookingNumber || "").trim() || null;
    if (linkedBookingNumber) {
      await connection.execute(
        `
        UPDATE ioc_pending_bookings
        SET status = 'DELIVERED',
            delivered_at = COALESCE(delivered_at, NOW()),
            delivered_sale_id = COALESCE(delivered_sale_id, ?),
            delivered_by_driver_id = COALESCE(delivered_by_driver_id, ?)
        WHERE agency_id = ?
          AND booking_number = ?
          AND status = 'PENDING'
        `,
        [numericSaleId, sale.driver_id || null, sale.agency_id, linkedBookingNumber],
      );
    }

    await connection.commit();

    return res.status(200).json({
      success: true,
      message: "Sale marked as delivered successfully",
      data: {
        updatedCount: 1,
        mode: "single",
        saleId: numericSaleId,
        customerType: nextCustomerType,
        canReturnCylinder: canCustomerReturnCylinder(nextCustomerType),
      },
    });
  } catch (error) {
    await connection.rollback();
    console.error("markSaleAsDelivered error:", error);
    return res.status(500).json({
      success: false,
      message: "Failed to update delivery status",
      error: error.message,
    });
  } finally {
    connection.release();
  }
};

const getEmptyCylinderStatus = (orderedQty, emptyQty) => {
  const ordered = Number(orderedQty || 0);
  const empty = Number(emptyQty || 0);

  if (empty === 0) return "PENDING";

  if (empty === ordered) return "DELIVERED";

  if (empty > 0 && empty < ordered) return "PARTIAL_DELIVERED";

  return "PENDING";
};

export const createDriverSale = async (req, res) => {
  const connection = await db.getConnection();
  let normalizedClientTxId = null;

  try {
    const {
      driver_id,
      customer_id = null,
      customer_name,
      phone,
      address,

      cylinder_type,
      product_id,
      quantity = 1,

      payment_method = "CASH",
      amount = 0,
      transportation_charge = 0,

      empty_cylinder_collected = false,
      delivered_qty = 1,
      empty_cylinder_qty = 0,
      empty_cylinder_status,
      defective_qty = 0,

      allocation_sale_id = null,
      allocation_sales_item_id = null,
      batch_no = null,
      otp = null,
      client_tx_id = null,
      idempotency_key = null,
      booking_number = null,
      bookingNumber = null,
      consumer_number = null,
      consumerNumber = null,
      consumer_id = null,
      consumerId = null,
      complaint_id = null,
      complaintId = null,
      is_complaint_replacement = false,
      isComplaintReplacement = false,
    } = req.body;

    const requestedBookingNumber =
      String(booking_number || bookingNumber || "").trim() || null;
    const requestedConsumerNumber =
      String(consumer_number || consumerNumber || "").trim() || null;
    const requestedConsumerId =
      String(consumer_id || consumerId || "").trim() || null;
    const linkedComplaintId = Number(complaint_id || complaintId || 0) || null;
    const isZeroValueReplacement = Boolean(
      is_complaint_replacement || isComplaintReplacement || linkedComplaintId
    );

    const numericDriverId = await resolveDriverId(driver_id, connection);
    const numericProductId = Number(product_id);
    const numericQuantity = Number(quantity || 1);
    const requestedAmount = Number(amount || 0);
    const transportationCharge = Number(transportation_charge || 0);
    const numericDeliveredQty = Number(delivered_qty || numericQuantity);
    const numericEmptyCylinderQty = Number(empty_cylinder_qty || 0);
    const numericDefectiveQty = Number(defective_qty || 0);

    if (!numericDriverId) {
      return res.status(400).json({
        success: false,
        message: "valid driver_id is required",
      });
    }

    // Fetch the driver's user_id and agency_id so they can be used for attribution
    const [driverUserRows] = await connection.execute(
      `SELECT d.user_id, u.agency_id FROM drivers d JOIN users u ON u.id = d.user_id WHERE d.id = ? LIMIT 1`,
      [numericDriverId],
    );
    const driverUserId = driverUserRows[0]?.user_id || null;
    const agencyId = req.user?.agency_id || driverUserRows[0]?.agency_id || 1;

    if (!allocation_sales_item_id) {
      return res.status(400).json({
        success: false,
        message: "Please select a cylinder batch",
      });
    }

    if (!customer_name || (!address && !requestedBookingNumber)) {
      return res.status(400).json({
        success: false,
        message: "customer_name and address are required",
      });
    }

    if (!numericProductId) {
      return res.status(400).json({
        success: false,
        message: "product_id is required",
      });
    }

    if (!numericQuantity || numericQuantity <= 0) {
      return res.status(400).json({
        success: false,
        message: "quantity must be greater than 0",
      });
    }

    if (!Number.isFinite(transportationCharge) || transportationCharge < 0) {
      return res.status(400).json({
        success: false,
        message: "transportation_charge must be a valid non-negative amount",
      });
    }

    const normalizedOtp = String(otp || "").trim();

    // Idempotency / Duplicate Check. The database unique key is authoritative;
    // this lookup returns the original result for retries after a timeout or
    // process restart.
    const effectiveClientTxId = client_tx_id || idempotency_key;
    normalizedClientTxId = effectiveClientTxId
      ? String(effectiveClientTxId).trim().slice(0, 80)
      : null;
    if (normalizedClientTxId) {
      const [existingTxRows] = await connection.execute(
        `SELECT id FROM sales WHERE agency_id = ? AND driver_id = ? AND client_tx_id = ? LIMIT 1`,
        [agencyId, numericDriverId, normalizedClientTxId],
      );
      if (existingTxRows.length) {
        const existingSaleId = Number(existingTxRows[0].id);
        return res.status(200).json({
          success: true,
          message: "Sale created successfully (duplicate request handled)",
          data: { saleId: existingSaleId },
        });
      }
    }

    // 2. Hardware double-tap protection:
    // Only match if the exact same customer phone was submitted within the last 2 seconds.
    let duplicateCheckRows = [];
    const trimmedPhone = phone ? String(phone).trim() : "";
    if (trimmedPhone && allocation_sales_item_id) {
      [duplicateCheckRows] = await connection.execute(
        `
        SELECT s.id
        FROM sales s
        JOIN sales_items si ON s.id = si.sale_id
        JOIN users u ON u.id = s.customer_id
        WHERE s.driver_id = ?
          AND u.phone = ?
          AND si.product_id = ?
          AND si.quantity = ?
          AND si.allocation_sales_item_id = ?
          AND s.created_at >= NOW() - INTERVAL 2 SECOND
        LIMIT 1
        `,
        [numericDriverId, trimmedPhone, numericProductId, numericQuantity, Number(allocation_sales_item_id)]
      );
    }

    if (duplicateCheckRows.length) {
      connection.release();
      return res.status(200).json({
        success: true,
        message: "Sale created successfully (duplicate request handled)",
        data: { saleId: duplicateCheckRows[0].id }
      });
    }

    await connection.beginTransaction();

    let lockedBooking = null;
    if (requestedBookingNumber) {
      const [bookingRows] = await connection.execute(
        `
        SELECT *
        FROM ioc_pending_bookings
        WHERE agency_id = ?
          AND booking_number = ?
        LIMIT 1
        FOR UPDATE
        `,
        [agencyId, requestedBookingNumber],
      );

      if (!bookingRows.length) {
        await connection.rollback();
        return res.status(404).json({
          success: false,
          code: "BOOKING_NOT_FOUND",
          message: "Booking Not Found",
        });
      }

      lockedBooking = bookingRows[0];
      if (String(lockedBooking.status).toUpperCase() === "DELIVERED") {
        await connection.rollback();
        return res.status(409).json({
          success: false,
          code: "BOOKING_ALREADY_DELIVERED",
          message: "This Booking Is Already Delivered",
        });
      }
    }

    const effectiveConsumerNumber =
      requestedConsumerNumber || lockedBooking?.consumer_number || null;
    const effectiveConsumerId =
      requestedConsumerId || lockedBooking?.consumer_id || null;

    const [productRows] = await connection.execute(
      `
      SELECT p.id, p.name, p.type, p.price, c.name AS category_name
      FROM products p
      LEFT JOIN categories c ON c.id = p.category_id
      WHERE p.id = ?
        AND ${getAgencyProductSqlFilter("p")}
      LIMIT 1
      `,
      [numericProductId, ...getAgencyProductFilterParams(agencyId)],
    );

    if (!productRows.length) {
      await connection.rollback();
      return res.status(404).json({
        success: false,
        message: "Product not found",
      });
    }

    const selectedProduct = productRows[0];

    if (allocation_sales_item_id) {
      const [batchRows] = await connection.execute(
        `
        SELECT
          asi.id AS allocation_sales_item_id,
          asi.sale_id AS allocation_sale_id,
          COALESCE(asi.batch_no, CONCAT('B-', asi.sale_id)) AS batch_no,
          asi.product_id,
          COALESCE(asi.quantity, 0) AS total_allocated,

          COALESCE(delivered_data.delivered_qty, 0) AS delivered_qty,
          COALESCE(return_data.return_qty, 0) AS return_qty,
          COALESCE(return_data.defective_qty, 0) AS defective_qty

        FROM sales_items asi
        INNER JOIN sales a
          ON a.id = asi.sale_id

        LEFT JOIN (
          SELECT
            child.allocation_sales_item_id,
            SUM(COALESCE(child.delivered_qty, child.quantity, 0)) AS delivered_qty
          FROM sales_items child
          INNER JOIN sales cs
            ON cs.id = child.sale_id
          WHERE child.allocation_sales_item_id = ?
            AND cs.status = 'DELIVERED'
          GROUP BY child.allocation_sales_item_id
        ) delivered_data
          ON delivered_data.allocation_sales_item_id = asi.id

        LEFT JOIN (
          SELECT
            st.allocation_sales_item_id,
            SUM(CASE WHEN st.is_defective = 0 THEN COALESCE(st.quantity, 0) ELSE 0 END) AS return_qty,
            SUM(CASE WHEN st.is_defective = 1 THEN COALESCE(st.quantity, 0) ELSE 0 END) AS defective_qty
          FROM stock_transactions st
          WHERE st.allocation_sales_item_id = ?
            AND st.stock_from = 'driver'
            AND st.type = 'PURCHASE_RETURN'
            AND st.isApproved IN (0, 1)
          GROUP BY st.allocation_sales_item_id
        ) return_data
          ON return_data.allocation_sales_item_id = asi.id

        WHERE asi.id = ?
          AND a.driver_id = ?
          AND a.status = 'ASSIGNED'
          AND asi.allocation_sales_item_id IS NULL
        LIMIT 1
        FOR UPDATE
        `,
        [
          Number(allocation_sales_item_id),
          Number(allocation_sales_item_id),
          Number(allocation_sales_item_id),
          numericDriverId
        ],
      );

      if (!batchRows.length) {
        await connection.rollback();
        return res.status(404).json({
          success: false,
          message: "Selected batch not found",
        });
      }

      const batch = batchRows[0];

      if (Number(batch.product_id) !== numericProductId) {
        await connection.rollback();
        return res.status(400).json({
          success: false,
          message: "Selected batch product does not match selected product",
        });
      }

      const pending =
        toNumber(batch.total_allocated) -
        toNumber(batch.delivered_qty) -
        toNumber(batch.return_qty) -
        toNumber(batch.defective_qty);

      if (numericQuantity > pending) {
        await connection.rollback();
        return res.status(400).json({
          success: false,
          message: `Only ${pending} cylinder(s) available in selected batch`,
        });
      }
    }

    let customerId = customer_id ? Number(customer_id) : null;
    let resolvedCustomerType = CUSTOMER_TYPE.NEW;

    // Verify if the passed customerId actually exists in this agency
    if (customerId && customerId > 0) {
      const [existingUserRows] = await connection.execute(
        `SELECT id, customer_type FROM users WHERE id = ? AND agency_id = ? LIMIT 1`,
        [customerId, agencyId],
      );
      if (!existingUserRows.length) {
        console.warn(`createDriverSale: customer_id ${customerId} does not exist in agency ${agencyId}; re-resolving by phone/name.`);
        customerId = null;
      } else {
        resolvedCustomerType = normalizeCustomerType(
          existingUserRows[0].customer_type,
        );
      }
    } else {
      customerId = null;
    }

    if (!customerId && allocation_sale_id) {
      const [origSaleRows] = await connection.execute(
        `SELECT s.customer_id, u.customer_type FROM sales s INNER JOIN users u ON u.id = s.customer_id WHERE s.id = ? AND s.agency_id = ? LIMIT 1`,
        [Number(allocation_sale_id), agencyId],
      );
      if (origSaleRows.length && origSaleRows[0].customer_id) {
        customerId = origSaleRows[0].customer_id;
        resolvedCustomerType = normalizeCustomerType(
          origSaleRows[0].customer_type,
        );
      }
    }

    let existingCustomers = [];

    if (!customerId && effectiveConsumerNumber) {
      [existingCustomers] = await connection.execute(
        `
        SELECT id, customer_type
        FROM users
        WHERE consumer_number = ? AND agency_id = ? AND role = 'CUSTOMER'
        LIMIT 1
        `,
        [effectiveConsumerNumber, agencyId],
      );
    }

    if (!customerId && !existingCustomers.length && effectiveConsumerId) {
      [existingCustomers] = await connection.execute(
        `
        SELECT id, customer_type
        FROM users
        WHERE consumer_id = ? AND agency_id = ? AND role = 'CUSTOMER'
        LIMIT 1
        `,
        [effectiveConsumerId, agencyId],
      );
    }

    if (!customerId && phone && String(phone).trim() !== "") {
      [existingCustomers] = await connection.execute(
        `
        SELECT id, customer_type
        FROM users
        WHERE phone = ? AND agency_id = ? AND role = 'CUSTOMER'
        LIMIT 1
        `,
        [phone, agencyId],
      );
    }

    if (!customerId && !existingCustomers.length && customer_name && String(customer_name).trim() !== "") {
      [existingCustomers] = await connection.execute(
        `
        SELECT id, customer_type
        FROM users
        WHERE name = ? AND agency_id = ? AND role = 'CUSTOMER'
        LIMIT 1
        `,
        [String(customer_name).trim(), agencyId],
      );
    }

    if (!customerId) {
      if (existingCustomers.length) {
        customerId = existingCustomers[0].id;
        resolvedCustomerType = normalizeCustomerType(
          existingCustomers[0].customer_type,
        );

        await connection.execute(
          `
          UPDATE users
          SET name = COALESCE(?, name),
              role = 'CUSTOMER',
              consumer_number = COALESCE(consumer_number, ?),
              consumer_id = COALESCE(consumer_id, ?)
          WHERE id = ?
          `,
          [customer_name, effectiveConsumerNumber, effectiveConsumerId, customerId],
        );
      } else {
        resolvedCustomerType = CUSTOMER_TYPE.NEW;
        const [customerResult] = await connection.execute(
          `
          INSERT INTO users
          (
            agency_id,
            name,
            phone,
            consumer_number,
            consumer_id,
            role,
            customer_type,
            created_at,
            updated_at
          )
          VALUES (?, ?, ?, ?, ?, 'CUSTOMER', ?, NOW(), NOW())
          `,
          [
            agencyId,
            customer_name,
            phone || null,
            effectiveConsumerNumber,
            effectiveConsumerId,
            CUSTOMER_TYPE.NEW,
          ],
        );

        customerId = customerResult.insertId;
      }
    }

    if (
      !canCustomerReturnCylinder(resolvedCustomerType) &&
      (numericEmptyCylinderQty > 0 || numericDefectiveQty > 0)
    ) {
      await connection.rollback();
      return res.status(400).json({
        success: false,
        message:
          "New customers have not purchased a cylinder before and cannot return empty cylinders on their first purchase.",
      });
    }

    let addressId = null;

    if (customerId && address && String(address).trim() !== "") {
      try {
        const [addressRows] = await connection.execute(
          `
          SELECT id
          FROM addresses
          WHERE user_id = ?
            AND address = ?
          LIMIT 1
          `,
          [customerId, address],
        );

        if (addressRows.length) {
          addressId = addressRows[0].id;
        } else {
          const [addressResult] = await connection.execute(
            `
            INSERT INTO addresses
            (
              user_id,
              address,
              created_at,
              updated_at
            )
            VALUES (?, ?, NOW(), NOW())
            `,
            [customerId, address],
          );

          addressId = addressResult.insertId;
        }
      } catch (addrErr) {
        console.warn("createDriverSale: Could not save address to addresses table:", addrErr.message);
      }
    }

    // Req 11: Check linked complaint issue_type before inserting sale/OTP/items so
    // LEAKAGE zero-value replacements skip DAC/IOC OTP and queue a defective return for GM.
    let linkedComplaintRow = null;
    if (linkedComplaintId) {
      const [cmpRows] = await connection.execute(
        `SELECT id, issue_type, customer_id, status FROM customer_complaints WHERE id = ? AND agency_id = ? LIMIT 1`,
        [linkedComplaintId, agencyId],
      );
      linkedComplaintRow = cmpRows[0] || null;
    }
    const isLeakageComplaintReplacement = Boolean(
      isZeroValueReplacement &&
      String(linkedComplaintRow?.issue_type || "").toUpperCase() === "LEAKAGE",
    );
    const effectiveEmptyCylinderQty = isLeakageComplaintReplacement ? 0 : numericEmptyCylinderQty;
    const effectiveDefectiveQty = isLeakageComplaintReplacement ? numericQuantity : numericDefectiveQty;

    const unitPrice = Number(selectedProduct.price || 0);
    const effectiveUnitPrice = isZeroValueReplacement ? 0 : unitPrice;
    const effectiveTransportationCharge = isZeroValueReplacement ? 0 : transportationCharge;
    const baseAmount = isZeroValueReplacement ? 0 : unitPrice > 0 ? unitPrice * numericQuantity : requestedAmount;
    const transportCash = payment_method === "ONLINE" && effectiveTransportationCharge > 0 &&
      req.body.transportation_cash === true;
    const transportationTaxRate = selectedProduct.type === "COMMERCIAL" ? 0.18 : 0.05;
    const transportationChargeTax = isZeroValueReplacement
      ? 0
      : Math.round(effectiveTransportationCharge * transportationTaxRate * 100) / 100;
    const finalAmount = baseAmount + effectiveTransportationCharge + transportationChargeTax;

    const isCreditSale = !isZeroValueReplacement && String(payment_method).toUpperCase() === "CREDIT";
    const initialReceived = isCreditSale ? 0 : finalAmount;
    const initialPending = isCreditSale ? finalAmount : 0;
    const initialCreditStatus = isCreditSale ? "PENDING" : "PAID";

    const [saleResult] = await connection.execute(
      `
      INSERT INTO sales
      (
        agency_id,
        customer_id,
        driver_id,
        client_tx_id,
        booking_number,
        complaint_id,
        is_complaint_replacement,
        address_id,
        total_amount,
        transportation_charge,
        transportation_charge_tax,
        transportation_cash,
        payment_method,
        status,
        created_at,
        updated_at,
        delivered_at,
        amount_received,
        pending_amount,
        credit_status
      )
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'DELIVERED', NOW(), NOW(), NOW(), ?, ?, ?)
      `,
      [
        agencyId,
        customerId,
        numericDriverId,
        normalizedClientTxId,
        requestedBookingNumber,
        linkedComplaintId,
        isZeroValueReplacement ? 1 : 0,
        addressId,
        finalAmount,
        effectiveTransportationCharge,
        transportationChargeTax,
        transportCash ? 1 : 0,
        payment_method,
        initialReceived,
        initialPending,
        initialCreditStatus,
      ],
    );

    const saleId = saleResult.insertId;

    // Diagnostic: makes it visible in server logs whether the client actually
    // sent the OTP for this sale (the IOC OTP row is only created when it did).
    console.log(
      `createDriverSale: saleId=${saleId} agencyId=${agencyId} otpReceived=${normalizedOtp ? "yes" : "no"} otpLength=${normalizedOtp.length} isLeakageReplacement=${isLeakageComplaintReplacement}`,
    );

    // Req 11: Do NOT insert a DAC / IOC OTP record for LEAKAGE complaint replacements
    if (!isLeakageComplaintReplacement) {
      await connection.execute(
        `
        INSERT INTO driver_sale_otps
        (
          agency_id,
          sale_id,
          otp,
          status
        )
        VALUES (?, ?, ?, 'PENDING')
        `,
        [agencyId, saleId, normalizedOtp],
      );
    }

    const finalEmptyCylinderStatus = isLeakageComplaintReplacement
      ? "PENDING"
      : empty_cylinder_status ||
        (effectiveEmptyCylinderQty <= 0
          ? "PENDING"
          : effectiveEmptyCylinderQty >= numericQuantity
            ? "DELIVERED"
            : "PARTIAL_DELIVERED");

    const finalBatchNo =
      batch_no || (allocation_sale_id ? getBatchNo(allocation_sale_id) : null);

    await connection.execute(
      `
      INSERT INTO sales_items
      (
        agency_id,
        sale_id,
        product_id,
        quantity,
        price,
        status,
        delivered_qty,
        empty_cylinder_qty,
        empty_cylinder_status,
        defective_qty,
        batch_no,
        allocation_sale_id,
        allocation_sales_item_id
      )
      VALUES (?, ?, ?, ?, ?, 'DELIVERED', ?, ?, ?, ?, ?, ?, ?)
      `,
      [
        agencyId,
        saleId,
        numericProductId,
        numericQuantity,
        effectiveUnitPrice,
        numericDeliveredQty,
        effectiveEmptyCylinderQty,
        finalEmptyCylinderStatus,
        effectiveDefectiveQty,
        finalBatchNo,
        allocation_sale_id ? Number(allocation_sale_id) : null,
        allocation_sales_item_id ? Number(allocation_sales_item_id) : null,
      ],
    );

    // Req 11: For LEAKAGE complaint replacements, automatically send a pending defective
    // return to Godown Manager. Keep allocation_sales_item_id NULL so driver in-hand is
    // NOT double-deducted (sales_items.delivered_qty already deducts from the batch).
    if (isLeakageComplaintReplacement) {
      const [[areaRow]] = await connection.execute(
        `SELECT id FROM stock_areas WHERE agency_id = ? ORDER BY id ASC LIMIT 1`,
        [agencyId],
      );
      await connection.execute(
        `
        INSERT INTO stock_transactions
        (
          agency_id,
          product_id,
          stock_area_id,
          type,
          quantity,
          isApproved,
          reference_id,
          created_by,
          driver_id,
          stock_from,
          is_defective,
          allocation_sale_id,
          allocation_sales_item_id,
          customer_id,
          complaint_id,
          created_at
        )
        VALUES (?, ?, ?, 'PURCHASE_RETURN', ?, 0, ?, ?, ?, 'driver', 1, NULL, NULL, ?, ?, NOW())
        `,
        [
          agencyId,
          numericProductId,
          areaRow?.id || null,
          numericQuantity,
          saleId,
          driverUserId,
          numericDriverId,
          customerId || linkedComplaintRow?.customer_id || null,
          linkedComplaintId,
        ],
      );
    }

    // Empty return requests are created only from the explicit
    // "Return Empties to Godown" action.

    let paymentMethodForPayments = null;
    let paymentStatus = "PENDING";

    if (payment_method === "CASH") {
      paymentMethodForPayments = "CASH";
      paymentStatus = "SUCCESS";
    } else if (payment_method === "UPI") {
      paymentMethodForPayments = "UPI";
      paymentStatus = "SUCCESS";
    } else if (payment_method === "ONLINE") {
      paymentMethodForPayments = "CARD";
      paymentStatus = "SUCCESS";
    }

    const [paymentInsertResult] = await connection.execute(
      `
      INSERT INTO payments
      (
        agency_id,
        sale_id,
        amount,
        method,
        status,
        type
      )
      VALUES (?, ?, ?, ?, ?, 'DRIVER')
      `,
      [agencyId, saleId, transportCash ? baseAmount : finalAmount, paymentMethodForPayments, paymentStatus],
    );

    let paymentId = paymentInsertResult.insertId;
    const collectedAmount = transportCash ? effectiveTransportationCharge + transportationChargeTax : finalAmount;
    const collectionMethod = transportCash ? "CASH" : payment_method;
    if (transportCash) {
      const [cashPayment] = await connection.execute(
        `INSERT INTO payments (agency_id, sale_id, amount, method, status, type)
         VALUES (?, ?, ?, 'CASH', 'SUCCESS', 'DRIVER')`,
        [agencyId, saleId, collectedAmount]
      );
      paymentId = cashPayment.insertId;
    }

    if (!isZeroValueReplacement && collectedAmount > 0 && ["CASH", "UPI"].includes(collectionMethod)) {
      await connection.execute(
        `
        INSERT INTO settlement_history
        (
          agency_id,
          driver_id,
          sale_id,
          payment_id,
          method,
          amount,
          status,
          created_at
        )
        VALUES (?, ?, ?, ?, ?, ?, 'ASSIGNED', NOW())
        `,
        [agencyId, numericDriverId, saleId, paymentId, collectionMethod, collectedAmount],
      );
    }

    if (linkedComplaintId) {
      await connection.execute(
        `UPDATE customer_complaints
         SET status = 'RESOLVED',
             resolution_sale_id = ?,
             resolution_notes = COALESCE(resolution_notes, 'Zero-value replacement supply completed'),
             updated_at = NOW()
         WHERE id = ? AND agency_id = ?`,
        [saleId, linkedComplaintId, agencyId],
      );
    }

    const purchasedCylinder = isCylinderProduct(selectedProduct);
    let finalCustomerType = resolvedCustomerType;
    if (purchasedCylinder) {
      await promoteCustomerToExisting(connection, customerId);
      finalCustomerType = CUSTOMER_TYPE.EXISTING;
    }

    let iocBookingUpdate = null;
    if (lockedBooking) {
      const [bookingUpdateResult] = await connection.execute(
        `
        UPDATE ioc_pending_bookings
        SET status = 'DELIVERED',
            delivered_at = NOW(),
            delivered_sale_id = ?,
            delivered_by_driver_id = ?
        WHERE id = ? AND status = 'PENDING'
        `,
        [saleId, numericDriverId, lockedBooking.id],
      );

      if (!bookingUpdateResult.affectedRows) {
        await connection.rollback();
        return res.status(409).json({
          success: false,
          code: "BOOKING_ALREADY_DELIVERED",
          message: "This Booking Is Already Delivered",
        });
      }

      const bookingSummary = await getIocBookingSummaryStats(connection, agencyId);
      iocBookingUpdate = {
        bookingNumber: lockedBooking.booking_number,
        consumerNumber: lockedBooking.consumer_number,
        status: "DELIVERED",
        pendingBookingsCount: bookingSummary.pendingBookings,
        deliveredBookingsCount: bookingSummary.deliveredBookings,
      };
    }

    await connection.commit();

    return res.status(201).json({
      success: true,
      message: "Sale created successfully",
      data: {
        saleId,
        customerId,
        consumerNumber: effectiveConsumerNumber,
        bookingNumber: requestedBookingNumber,
        booking: iocBookingUpdate,
        customerType: finalCustomerType,
        canReturnCylinder: canCustomerReturnCylinder(finalCustomerType),
        addressId,
        paymentId,

        product: {
          id: Number(selectedProduct.id),
          name: selectedProduct.name,
          type: selectedProduct.type,
        },

        batch: {
          batchNo: finalBatchNo,
          allocationSaleId: allocation_sale_id
            ? Number(allocation_sale_id)
            : null,
          allocationSalesItemId: allocation_sales_item_id
            ? Number(allocation_sales_item_id)
            : null,
        },

        quantity: numericQuantity,
        deliveredQty: numericDeliveredQty,
        amount: finalAmount,
        transportationCharge,
        transportationChargeTax,
        paymentMethod: payment_method,
        emptyCylinderCollected: numericEmptyCylinderQty > 0,
        emptyCylinderQty: numericEmptyCylinderQty,
        emptyCylinderStatus: finalEmptyCylinderStatus,
        defectiveQty: numericDefectiveQty,
      },
    });
  } catch (error) {
    await connection.rollback();

    // Concurrent duplicate requests can both pass the lookup above. The
    // unique index serializes that race; resolve the loser to the committed
    // sale instead of reporting a failure that would trigger another replay.
    if (error?.code === "ER_DUP_ENTRY" && normalizedClientTxId) {
      const [existingRows] = await connection.execute(
        `SELECT id FROM sales WHERE client_tx_id = ? LIMIT 1`,
        [normalizedClientTxId],
      );
      if (existingRows.length) {
        return res.status(200).json({
          success: true,
          message: "Sale created successfully (duplicate request handled)",
          data: { saleId: Number(existingRows[0].id) },
        });
      }
    }

    console.error("createDriverSale error:", error);

    return res.status(500).json({
      success: false,
      message: "Failed to create sale",
      error: error.message,
    });
  } finally {
    connection.release();
  }
};

const RETURN_REASONS = ["DISCONNECTION", "TRANSFER", "SURRENDER", "OTHER"];
const RETURN_PAYMENT_METHODS = ["CASH", "UPI", "CARD"];

// Ensures the tables backing the driver-collected customer return flow exist.
// Follows the same CREATE TABLE IF NOT EXISTS convention used elsewhere in the
// codebase so no separate migration step is required.
const ensureDriverReturnTables = async (connection) => {
  await connection.execute(
    `
    CREATE TABLE IF NOT EXISTS driver_returns (
      id BIGINT NOT NULL AUTO_INCREMENT,
      driver_id INT NOT NULL,
      customer_id INT NULL,
      address_id INT NULL,
      category VARCHAR(20) NOT NULL,
      product_id INT NOT NULL,
      quantity INT NOT NULL,
      return_reason VARCHAR(30) NULL,
      payment_method VARCHAR(20) NULL,
      amount DECIMAL(10,2) NOT NULL DEFAULT 0,
      stock_transaction_id BIGINT NULL,
      status VARCHAR(20) NOT NULL DEFAULT 'PENDING',
      created_by INT NULL,
      created_at TIMESTAMP NULL DEFAULT CURRENT_TIMESTAMP,
      PRIMARY KEY (id),
      KEY idx_driver_returns_driver_id (driver_id),
      KEY idx_driver_returns_customer_id (customer_id),
      KEY idx_driver_returns_product_id (product_id)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci
    `,
  );

  await connection.execute(
    `
    CREATE TABLE IF NOT EXISTS driver_return_otps (
      id BIGINT NOT NULL AUTO_INCREMENT,
      return_id BIGINT NOT NULL,
      otp VARCHAR(10) NOT NULL,
      status VARCHAR(20) NOT NULL DEFAULT 'PENDING',
      created_at TIMESTAMP NULL DEFAULT CURRENT_TIMESTAMP,
      PRIMARY KEY (id),
      KEY idx_driver_return_otps_return_id (return_id)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci
    `,
  );
};

// Driver-collected customer return: the driver picks up empty cylinders from a
// customer (commercial return with payment, or domestic return with a reason)
// without delivering a replacement. The collected empties are added to the
// driver's return stock as an unapproved EMPTY_RETURN transaction — the exact
// same mechanism the godown settlement approves into the empty stock. The
// stock_transaction row also serves as the audit/activity entry (the godown
// activity feed is derived from stock_transactions).
export const createDriverReturn = async (req, res) => {
  const connection = await db.getConnection();

  try {
    const {
      driver_id,
      customer_id = null,
      customer_name,
      phone,
      address,

      category,
      product_id,
      quantity = 1,

      return_reason = null,
      payment_method = null,
      amount = 0,

      otp = null,
    } = req.body;

    const numericDriverId = await resolveDriverId(driver_id, connection);
    const numericProductId = Number(product_id);
    const numericQuantity = Number(quantity || 0);
    const normalizedCategory = String(category || "").toUpperCase();
    const normalizedReason = return_reason
      ? String(return_reason).toUpperCase()
      : null;
    const normalizedPaymentMethod = payment_method
      ? String(payment_method).toUpperCase()
      : null;
    const numericAmount = Number(amount || 0);
    const normalizedOtp = String(otp || "").trim();

    if (!numericDriverId) {
      return res.status(400).json({
        success: false,
        message: "valid driver_id is required",
      });
    }

    if (!customer_name || !address) {
      return res.status(400).json({
        success: false,
        message: "customer_name and address are required",
      });
    }

    if (!["COMMERCIAL", "DOMESTIC"].includes(normalizedCategory)) {
      return res.status(400).json({
        success: false,
        message: "category must be COMMERCIAL or DOMESTIC",
      });
    }

    if (!numericProductId || Number.isNaN(numericProductId)) {
      return res.status(400).json({
        success: false,
        message: "product_id is required",
      });
    }

    if (!numericQuantity || numericQuantity <= 0) {
      return res.status(400).json({
        success: false,
        message: "quantity must be greater than 0",
      });
    }

    if (normalizedOtp.length !== 6) {
      return res.status(400).json({
        success: false,
        message: "A 6 digit customer OTP is required",
      });
    }

    if (normalizedCategory === "COMMERCIAL") {
      if (!RETURN_PAYMENT_METHODS.includes(normalizedPaymentMethod)) {
        return res.status(400).json({
          success: false,
          message:
            "payment_method must be CASH, UPI or CARD for a commercial return",
        });
      }
    } else {
      if (!RETURN_REASONS.includes(normalizedReason)) {
        return res.status(400).json({
          success: false,
          message:
            "return_reason must be DISCONNECTION, TRANSFER, SURRENDER or OTHER for a domestic return",
        });
      }
    }

    // Fetch the driver's user_id and agency_id so it can be attributed to the correct agency.
    const [driverUserRows] = await connection.execute(
      `SELECT d.user_id, d.agency_id AS driver_agency_id, u.agency_id AS user_agency_id
       FROM drivers d
       LEFT JOIN users u ON u.id = d.user_id
       WHERE d.id = ? LIMIT 1`,
      [numericDriverId],
    );
    const driverUserId = driverUserRows[0]?.user_id || null;
    const effectiveAgencyId =
      driverUserRows[0]?.driver_agency_id ||
      driverUserRows[0]?.user_agency_id ||
      req.user?.agency_id ||
      1;

    await connection.beginTransaction();

    await ensureDriverReturnTables(connection);

    const [productRows] = await connection.execute(
      `SELECT id, name, type, price FROM products p WHERE id = ? AND ${getAgencyProductSqlFilter("p")} LIMIT 1`,
      [numericProductId, ...getAgencyProductFilterParams(effectiveAgencyId)],
    );

    if (!productRows.length) {
      await connection.rollback();
      return res.status(404).json({
        success: false,
        message: "Product not found",
      });
    }

    const selectedProduct = productRows[0];

    if (String(selectedProduct.type).toUpperCase() !== normalizedCategory) {
      await connection.rollback();
      return res.status(400).json({
        success: false,
        message: "Selected product does not match the chosen category",
      });
    }

    // Only existing customers who have already purchased at least one cylinder
    // from this agency are allowed to return an empty cylinder.
    let customerId = customer_id ? Number(customer_id) : null;
    let resolvedCustomerType = CUSTOMER_TYPE.NEW;

    if (customerId && Number.isInteger(customerId) && customerId > 0) {
      const [idRows] = await connection.execute(
        `SELECT id, customer_type FROM users WHERE id = ? AND agency_id = ? AND role = 'CUSTOMER' LIMIT 1`,
        [customerId, effectiveAgencyId],
      );
      if (idRows.length) {
        resolvedCustomerType = normalizeCustomerType(idRows[0].customer_type);
      } else {
        customerId = null;
      }
    } else {
      customerId = null;
    }

    let existingCustomers = [];

    if (!customerId && phone && String(phone).trim() !== "") {
      [existingCustomers] = await connection.execute(
        `SELECT id, customer_type FROM users WHERE phone = ? AND agency_id = ? AND role = 'CUSTOMER' LIMIT 1`,
        [String(phone).trim(), effectiveAgencyId],
      );
    }

    if (
      !customerId &&
      !existingCustomers.length &&
      (!phone || String(phone).trim() === "") &&
      customer_name &&
      String(customer_name).trim() !== ""
    ) {
      [existingCustomers] = await connection.execute(
        `SELECT id, customer_type FROM users WHERE name = ? AND agency_id = ? AND role = 'CUSTOMER' LIMIT 1`,
        [String(customer_name).trim(), effectiveAgencyId],
      );
    }

    if (!customerId && existingCustomers.length) {
      customerId = existingCustomers[0].id;
      resolvedCustomerType = normalizeCustomerType(
        existingCustomers[0].customer_type,
      );
    }

    if (!customerId || !canCustomerReturnCylinder(resolvedCustomerType)) {
      await connection.rollback();
      return res.status(400).json({
        success: false,
        message:
          "New customers must purchase a cylinder from the agency before returning an empty cylinder.",
      });
    }

    await connection.execute(
      `UPDATE users SET name = COALESCE(?, name) WHERE id = ? AND role = 'CUSTOMER'`,
      [customer_name, customerId],
    );

    let addressId = null;

    const [addressRows] = await connection.execute(
      `SELECT id FROM addresses WHERE user_id = ? AND address = ? LIMIT 1`,
      [customerId, address],
    );

    if (addressRows.length) {
      addressId = addressRows[0].id;
    } else {
      const [addressResult] = await connection.execute(
        `
        INSERT INTO addresses (user_id, address, created_at, updated_at)
        VALUES (?, ?, NOW(), NOW())
        `,
        [customerId, address],
      );

      addressId = addressResult.insertId;
    }

    const finalAmount =
      normalizedCategory === "COMMERCIAL" ? Math.max(numericAmount, 0) : 0;

    const [returnResult] = await connection.execute(
      `
      INSERT INTO driver_returns
      (
        driver_id,
        customer_id,
        address_id,
        category,
        product_id,
        quantity,
        return_reason,
        payment_method,
        amount,
        status,
        created_by
      )
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'PENDING', ?)
      `,
      [
        numericDriverId,
        customerId,
        addressId,
        normalizedCategory,
        numericProductId,
        numericQuantity,
        normalizedCategory === "DOMESTIC" ? normalizedReason : null,
        normalizedCategory === "COMMERCIAL" ? normalizedPaymentMethod : null,
        finalAmount,
        driverUserId,
      ],
    );

    const returnId = returnResult.insertId;

    // Add the collected empties to the driver's return stock. reference_id is
    // left NULL so this row is never mis-linked to a sale — the godown "return
    // to godown" settlement picks up unapproved driver EMPTY_RETURN rows and
    // calls addEmptyStockToGodown for each.
    const [stockResult] = await connection.execute(
      `
      INSERT INTO stock_transactions
      (
        agency_id,
        product_id,
        stock_area_id,
        type,
        quantity,
        isApproved,
        reference_id,
        created_by,
        driver_id,
        stock_from,
        is_defective
      )
      VALUES (?, ?, NULL, 'EMPTY_RETURN', ?, 0, NULL, ?, ?, 'driver', 0)
      `,
      [
        effectiveAgencyId,
        numericProductId,
        numericQuantity,
        driverUserId,
        numericDriverId,
      ],
    );

    await connection.execute(
      `UPDATE driver_returns SET stock_transaction_id = ? WHERE id = ?`,
      [stockResult.insertId, returnId],
    );

    await connection.execute(
      `
      INSERT INTO driver_return_otps (return_id, otp, status)
      VALUES (?, ?, 'PENDING')
      `,
      [returnId, normalizedOtp],
    );

    await connection.commit();

    return res.status(201).json({
      success: true,
      message: "Return recorded successfully",
      data: {
        returnId,
        customerId,
        addressId,
        category: normalizedCategory,
        product: {
          id: Number(selectedProduct.id),
          name: selectedProduct.name,
          type: selectedProduct.type,
        },
        quantity: numericQuantity,
        returnReason:
          normalizedCategory === "DOMESTIC" ? normalizedReason : null,
        paymentMethod:
          normalizedCategory === "COMMERCIAL" ? normalizedPaymentMethod : null,
        amount: finalAmount,
        stockTransactionId: Number(stockResult.insertId),
      },
    });
  } catch (error) {
    await connection.rollback();

    console.error("createDriverReturn error:", error);

    return res.status(500).json({
      success: false,
      message: "Failed to record return",
      error: error.message,
    });
  } finally {
    connection.release();
  }
};

export const getDriverCollectionSummary = async (req, res) => {
  try {
    const driverId = await resolveDriverId(req.params.driverId);
    const { startDate, endDate } = resolveDateRange(req.query);

    if (!driverId) {
      return res.status(400).json({
        success: false,
        message: "Driver id is required",
      });
    }

    const [periodRows] = await db.execute(
      `
      SELECT
        sh.id,
        sh.sale_id,
        sh.payment_id,
        sh.method,
        IF(s.transportation_cash = 1, 'CASH', s.payment_method) AS original_method,
        sh.amount,
        sh.status,
        sh.created_at,
        u.name AS customer_name
      FROM settlement_history sh
      INNER JOIN sales s ON s.id = sh.sale_id
      LEFT JOIN users u ON u.id = s.customer_id
      WHERE sh.driver_id = ?
        AND DATE(sh.created_at) BETWEEN ? AND ?
      ORDER BY sh.created_at ASC
      `,
      [driverId, startDate, endDate],
    );

    const [unsettledRows] = await db.execute(
      `
      SELECT
        sh.id,
        sh.sale_id,
        sh.payment_id,
        sh.method,
        IF(s.transportation_cash = 1, 'CASH', s.payment_method) AS original_method,
        sh.amount,
        sh.status,
        sh.created_at,
        u.name AS customer_name
      FROM settlement_history sh
      INNER JOIN sales s ON s.id = sh.sale_id
      LEFT JOIN users u ON u.id = s.customer_id
      WHERE sh.driver_id = ?
        AND sh.status = 'ASSIGNED'
        AND DATE(sh.created_at) <= CURDATE()
      ORDER BY sh.created_at ASC
      `,
      [driverId],
    );

    const [cashierPendingRows] = await db.execute(
      `
      SELECT
        sh.id,
        sh.sale_id,
        sh.payment_id,
        sh.method,
        IF(s.transportation_cash = 1, 'CASH', s.payment_method) AS original_method,
        sh.amount,
        sh.status,
        sh.created_at,
        u.name AS customer_name
      FROM settlement_history sh
      INNER JOIN sales s ON s.id = sh.sale_id
      LEFT JOIN users u ON u.id = s.customer_id
      WHERE sh.driver_id = ?
        AND sh.status = 'PENDING'
        AND DATE(sh.created_at) <= CURDATE()
      ORDER BY sh.created_at ASC
      `,
      [driverId],
    );

    const buildGroup = (sourceRows, method, status) => {
      const items = sourceRows.filter(
        (item) => item.method === method && item.status === status,
      );

      const amount = items.reduce(
        (sum, item) => sum + Number(item.amount || 0),
        0,
      );

      let displayMessage = "";
      if (status === "ASSIGNED") {
        displayMessage =
          amount > 0 ? "Ready to Settle" : "No pending collection";
      } else if (status === "PENDING") {
        displayMessage =
          amount > 0
            ? "Pending for approval"
            : "No collections pending approval";
      } else if (status === "SETTLED") {
        displayMessage = amount > 0 ? "Settled" : "No settled collections";
      }

      return {
        amount,
        count: items.length,
        status: amount > 0 ? status : null,
        displayMessage,
        transactions: items.map((item) => ({
          id: Number(item.id),
          saleId: Number(item.sale_id),
          paymentId: Number(item.payment_id),
          amount: Number(item.amount || 0),
          customerName: item.customer_name || "Unknown Customer",
          createdAt: item.created_at,
          status: item.status,
          method: item.method,
          isCarryForward: toIsoDateString(item.created_at) < startDate,
        })),
      };
    };

    const cashAssigned = buildGroup(unsettledRows, "CASH", "ASSIGNED");
    const cashPending = buildGroup(cashierPendingRows, "CASH", "PENDING");
    const cashSettled = buildGroup(periodRows, "CASH", "SETTLED");
    const upiAssigned = buildGroup(unsettledRows, "UPI", "ASSIGNED");
    const upiPending = buildGroup(cashierPendingRows, "UPI", "PENDING");
    const upiSettled = buildGroup(periodRows, "UPI", "SETTLED");
    const onlineAssigned = buildGroup(unsettledRows, "ONLINE", "ASSIGNED");
    const onlinePending = buildGroup(cashierPendingRows, "ONLINE", "PENDING");
    const onlineSettled = buildGroup(periodRows, "ONLINE", "SETTLED");
    const totalUpiPending = buildGroup(cashierPendingRows, "TOTAL_UPI", "PENDING");

    // cashCollected / upiCollected = total collected based on the ORIGINAL sale method (invariant)
    const cashCollected = periodRows
      .filter((r) => r.original_method === "CASH")
      .reduce((sum, r) => sum + Number(r.amount || 0), 0);

    const upiCollected = periodRows
      .filter((r) => r.original_method === "UPI")
      .reduce((sum, r) => sum + Number(r.amount || 0), 0);

    const onlineCollected = periodRows
      .filter((r) => ["ONLINE", "CARD"].includes(r.original_method))
      .reduce((sum, r) => sum + Number(r.amount || 0), 0);

    const totalSettled = cashSettled.amount + upiSettled.amount + onlineSettled.amount;
    const totalUnsettled = unsettledRows.reduce(
      (sum, row) => sum + Number(row.amount || 0),
      0,
    );
    const totalPending = cashierPendingRows.reduce(
      (sum, row) => sum + Number(row.amount || 0),
      0,
    );

    const [deliveredRows] = await db.execute(
      `
      SELECT COALESCE(SUM(si.delivered_qty), 0) AS delivered
      FROM sales s
      INNER JOIN sales_items si ON si.sale_id = s.id
      WHERE s.driver_id = ?
        AND s.status = 'DELIVERED'
        AND DATE(COALESCE(s.delivered_at, s.created_at)) BETWEEN ? AND ?
      `,
      [driverId, startDate, endDate],
    );

    const totalDeliveries = Number(deliveredRows[0].delivered);

    const carriedForward = unsettledRows
      .filter((row) => toIsoDateString(row.created_at) < startDate)
      .reduce((sum, row) => sum + Number(row.amount || 0), 0);

    const cashierPendingCarryForward = cashierPendingRows
      .filter((row) => toIsoDateString(row.created_at) < startDate)
      .reduce((sum, row) => sum + Number(row.amount || 0), 0);

    return res.status(200).json({
      success: true,
      message: "Collection summary fetched successfully",
      data: {
        summary: {
          cashCollected,
          upiCollected,
          onlineCollected,
          totalCollected: cashCollected + upiCollected + onlineCollected,
          totalDeliveries,
          totalSettled,
          carriedForward,
          cashierPendingCarryForward,
          totalUnsettled,
          totalPending,
        },
        settlements: {
          cashAssigned,
          cashPending,
          cashSettled,
          upiAssigned,
          upiPending,
          upiSettled,
          onlineAssigned,
          onlinePending,
          onlineSettled,
          totalUpiPending,
        },
      },
    });
  } catch (error) {
    console.error("getDriverCollectionSummary error:", error);

    return res.status(500).json({
      success: false,
      message: "Failed to fetch collection summary",
      error: error.message,
    });
  }
};

export const settleDriverCollectionsByMethod = async (req, res) => {
  const connection = await db.getConnection();

  try {
    const driverId = await resolveDriverId(req.params.driverId);
    const { method, denominations, amount } = req.body || {};

    if (!driverId) {
      return res.status(400).json({
        success: false,
        message: "Driver id is required",
      });
    }

    if (!["CASH", "UPI", "ONLINE", "TOTAL_UPI"].includes(method)) {
      return res.status(400).json({
        success: false,
        message: "method must be CASH, UPI, ONLINE or TOTAL_UPI",
      });
    }

    await connection.beginTransaction();

    // Fetch ALL assigned records up to today regardless of original payment method.
    // The driver should be able to hand over cash collections via UPI and vice versa.
    // DATE(created_at) <= CURDATE() allows settling carried forward assigned collections from previous days.
    const [rows] = await connection.execute(
      `
      SELECT sh.id, sh.amount, sh.method AS original_method, s.payment_method AS sale_payment_method
      FROM settlement_history sh
      LEFT JOIN sales s ON s.id = sh.sale_id
      WHERE sh.driver_id = ?
        AND sh.status = 'ASSIGNED'
        AND DATE(sh.created_at) <= CURDATE()
      ORDER BY (CASE WHEN (IF(s.transportation_cash = 1, 'CASH', s.payment_method) = ? OR (s.payment_method IS NULL AND sh.method = ?)) THEN 0 ELSE 1 END), sh.created_at ASC
      FOR UPDATE
      `,
      [driverId, method, method],
    );

    if (!rows.length) {
      await connection.rollback();
      return res.status(404).json({
        success: false,
        message: "No assigned collection found to settle",
      });
    }

    const totalAmount = rows.reduce(
      (sum, row) => sum + Number(row.amount || 0),
      0,
    );

    const requestedAmount = amount !== undefined ? Number(amount) : totalAmount;

    if (requestedAmount > totalAmount) {
      await connection.rollback();
      return res.status(400).json({
        success: false,
        message: `Requested amount (₹${requestedAmount}) cannot exceed total assigned amount (₹${totalAmount})`,
      });
    }

    if (method === "CASH") {
      if (denominations && Object.keys(denominations).length > 0) {
        const enteredCashTotal =
          Number(denominations?.["500"] || 0) * 500 +
          Number(denominations?.["100"] || 0) * 100 +
          Number(denominations?.["50"] || 0) * 50 +
          Number(denominations?.["20"] || 0) * 20 +
          Number(denominations?.["10"] || 0) * 10 +
          Number(denominations?.coins || 0);

        if (enteredCashTotal !== requestedAmount) {
          await connection.rollback();
          return res.status(400).json({
            success: false,
            message: `Expected ₹${requestedAmount} but got ₹${enteredCashTotal}`,
          });
        }
      }
    }

    let remainingToSettle = requestedAmount;

    for (const row of rows) {
      if (remainingToSettle <= 0) break;
      const rowAmount = Number(row.amount);
      // Record the exact handover mode chosen by the driver (CASH or UPI),
      // rather than overwriting CASH settlements with the original sale's UPI mode.
      const newMethod = method;

      if (rowAmount <= remainingToSettle) {
        await connection.execute(
          `UPDATE settlement_history SET status = 'PENDING', method = ? WHERE id = ?`,
          [newMethod, row.id],
        );
        remainingToSettle -= rowAmount;
      } else {
        await connection.execute(
          `UPDATE settlement_history SET amount = ? WHERE id = ?`,
          [rowAmount - remainingToSettle, row.id],
        );
        await connection.execute(
          `INSERT INTO settlement_history (agency_id, driver_id, sale_id, payment_id, method, amount, status, created_at)
           SELECT agency_id, driver_id, sale_id, payment_id, ?, ?, 'PENDING', created_at
           FROM settlement_history WHERE id = ?`,
          [newMethod, remainingToSettle, row.id],
        );
        remainingToSettle = 0;
      }
    }

    await connection.commit();

    return res.status(200).json({
      success: true,
      message: "Collection moved to pending cashier approval",
      data: {
        amount: requestedAmount,
        method,
      },
    });
  } catch (error) {
    await connection.rollback();
    console.error("settleDriverCollectionsByMethod error:", error);

    return res.status(500).json({
      success: false,
      message: "Failed to settle collection",
      error: error.message,
    });
  } finally {
    connection.release();
  }
};

export const getDriverInHandSummary = async (req, res) => {
  try {
    const driverId = await resolveDriverId(req.params.driverId);
    const { startDate, endDate } = resolveDateRange(req.query);

    if (!driverId) {
      return res.status(400).json({
        success: false,
        message: "driverId is required",
      });
    }

    // Cylinders freshly allocated inside the selected range.
    const [allocationRows] = await db.execute(
      `
      SELECT COALESCE(SUM(asi.quantity), 0) AS allocated
      FROM sales_items asi
      INNER JOIN sales a
        ON a.id = asi.sale_id
      WHERE a.driver_id = ?
        AND a.status = 'ASSIGNED'
        AND asi.allocation_sales_item_id IS NULL
        AND DATE(COALESCE(a.assigned_at, a.created_at)) BETWEEN ? AND ?
      `,
      [driverId, startDate, endDate],
    );

    // Cylinders still in hand from before the range - carried forward and
    // added to the allocated figure instead of being lost from the summary.
    const { total: carriedForward } = await getDriverCarryForward(db, {
      driverId,
      asOfDate: startDate,
      openingBalance: true,
    });

    // Deliveries made inside the range out of ANY open batch, including the
    // carried-forward ones, so delivering yesterday's stock lowers today's
    // in-hand figure.
    const [deliveredRows] = await db.execute(
      `
      SELECT COALESCE(SUM(COALESCE(child.delivered_qty, child.quantity, 0)), 0) AS delivered
      FROM sales_items child
      INNER JOIN sales cs
        ON cs.id = child.sale_id
      WHERE cs.driver_id = ?
        AND cs.status = 'DELIVERED'
        AND child.allocation_sales_item_id IS NOT NULL
        AND DATE(COALESCE(cs.delivered_at, cs.created_at)) BETWEEN ? AND ?
      `,
      [driverId, startDate, endDate],
    );

    // Returns raised inside the range against any open batch. Pending requests
    // count as well, matching the batch-level pending figures in the app.
    const [returnedRows] = await db.execute(
      `
      SELECT
        COALESCE(SUM(
          CASE WHEN st.is_defective = 0 THEN COALESCE(st.quantity, 0) ELSE 0 END
        ), 0) AS returned,
        COALESCE(SUM(
          CASE WHEN st.is_defective = 1 THEN COALESCE(st.quantity, 0) ELSE 0 END
        ), 0) AS defective
      FROM stock_transactions st
      WHERE st.driver_id = ?
        AND st.stock_from = 'driver'
        AND st.type = 'PURCHASE_RETURN'
        AND st.isApproved IN (0, 1)
        AND st.allocation_sales_item_id IS NOT NULL
        AND DATE(st.created_at) BETWEEN ? AND ?
      `,
      [driverId, startDate, endDate],
    );

    const allocatedInRange = toNumber(allocationRows[0]?.allocated);
    const allocated = allocatedInRange + carriedForward;
    const delivered = toNumber(deliveredRows[0]?.delivered);
    const returned = toNumber(returnedRows[0]?.returned);
    const defective = toNumber(returnedRows[0]?.defective);

    const inHand = Math.max(allocated - delivered - returned - defective, 0);

    const [requestRows] = await db.execute(
      `
      SELECT
        st.id,
        st.product_id,
        st.stock_area_id,
        st.quantity,
        st.created_at,
        st.isApproved,
        st.is_defective,
        st.batch_no,
        st.allocation_sale_id,
        st.allocation_sales_item_id,
        p.name AS product_name,
        p.type AS product_type
      FROM stock_transactions st
      LEFT JOIN products p
        ON p.id = st.product_id
      WHERE st.driver_id = ?
        AND st.stock_from = 'driver'
        AND st.type = 'PURCHASE_RETURN'
        AND st.isApproved = 0
      ORDER BY st.created_at DESC, st.id DESC
      `,
      [driverId],
    );

    const returnRequests = [];
    const defectiveRequests = [];

    requestRows.forEach((item) => {
      const mapped = {
        id: Number(item.id),
        productId: Number(item.product_id),
        stockAreaId: item.stock_area_id ? Number(item.stock_area_id) : null,
        quantity: Number(item.quantity || 0),
        productName: item.product_name || "Cylinder",
        productType: item.product_type || "",
        createdAt: item.created_at,
        isApproved: Number(item.isApproved || 0),
        batchNo: item.batch_no || null,
        allocationSaleId: item.allocation_sale_id
          ? Number(item.allocation_sale_id)
          : null,
        allocationSalesItemId: item.allocation_sales_item_id
          ? Number(item.allocation_sales_item_id)
          : null,
      };

      if (Number(item.is_defective) === 1) {
        defectiveRequests.push(mapped);
      } else {
        returnRequests.push(mapped);
      }
    });

    return res.status(200).json({
      success: true,
      message: "In-hand summary fetched successfully",
      data: {
        summary: {
          allocated,
          allocatedToday: allocatedInRange,
          carriedForward,
          delivered,
          returned,
          defective,
          inHand,
        },
        returnRequests,
        defectiveRequests,
      },
    });
  } catch (error) {
    console.error("getDriverInHandSummary error:", error);

    return res.status(500).json({
      success: false,
      message: "Failed to fetch in-hand summary",
      error: error.message,
    });
  }
};

export const returnInHandToGodown = async (req, res) => {
  const connection = await db.getConnection();

  try {
    const { driverId } = req.params;

    if (!driverId) {
      return res.status(400).json({
        success: false,
        message: "driverId is required",
      });
    }

    const numericDriverId = Number(driverId);

    if (Number.isNaN(numericDriverId)) {
      return res.status(400).json({
        success: false,
        message: "driverId must be a valid number",
      });
    }

    await connection.beginTransaction();

    // =========================
    // GET PENDING RETURN REQUESTS
    // =========================
    const [pendingRows] = await connection.execute(
      `
      SELECT
        id,
        product_id,
        stock_area_id,
        quantity
      FROM stock_transactions
      WHERE created_by = ?
        AND type = 'PURCHASE_RETURN'
        AND isApproved = 0
      FOR UPDATE
      `,
      [numericDriverId],
    );

    if (!pendingRows.length) {
      await connection.rollback();
      return res.status(404).json({
        success: false,
        message: "No pending return requests found",
      });
    }

    // =========================
    // UPDATE STOCK TABLE
    // =========================
    for (const row of pendingRows) {
      const productId = Number(row.product_id);
      const stockAreaId = row.stock_area_id ? Number(row.stock_area_id) : null;
      const qty = Number(row.quantity || 0);

      const [stockRows] = stockAreaId
        ? await connection.execute(
            `
            SELECT id, quantity, quantity_return
            FROM stock
            WHERE product_id = ?
              AND stock_area_id = ?
            LIMIT 1
            FOR UPDATE
            `,
            [productId, stockAreaId],
          )
        : await connection.execute(
            `
            SELECT id, quantity, quantity_return
            FROM stock
            WHERE product_id = ?
              AND stock_area_id IS NULL
            LIMIT 1
            FOR UPDATE
            `,
            [productId],
          );

      if (stockRows.length) {
        await connection.execute(
          `
          UPDATE stock
          SET quantity = quantity + ?,
              quantity_return = quantity_return + ?
          WHERE id = ?
          `,
          [qty, qty, stockRows[0].id],
        );
      } else {
        const effectiveAgencyId = Number(req.user?.agency_id || 1);
        const targetAreaId =
          stockAreaId ||
          (await resolveOrCreateAgencyStockAreaId(connection, effectiveAgencyId));
        await connection.execute(
          `
          INSERT INTO stock (
            product_id,
            stock_area_id,
            quantity,
            quantity_return,
            agency_id
          )
          VALUES (?, ?, ?, ?, ?)
          `,
          [productId, targetAreaId, qty, qty, effectiveAgencyId],
        );
      }
    }

    // =========================
    // APPROVE RETURN REQUESTS
    // =========================
    await connection.execute(
      `
      UPDATE stock_transactions
      SET isApproved = 1
      WHERE created_by = ?
        AND type = 'PURCHASE_RETURN'
        AND isApproved = 0
      `,
      [numericDriverId],
    );

    await connection.commit();

    return res.status(200).json({
      success: true,
      message: "In-hand cylinders returned to godown successfully",
      data: {
        updatedCount: pendingRows.length,
      },
    });
  } catch (error) {
    await connection.rollback();
    console.error("returnInHandToGodown error:", error);
    return res.status(500).json({
      success: false,
      message: "Failed to return in-hand cylinders",
      error: error.message,
    });
  } finally {
    connection.release();
  }
};

// Use the database calendar day. Two mysql2 DATE values for the same day
// can be distinct Date objects, and the server may run in a different timezone.
const groupHistoryRows = (rows) => {
  const byDate = new Map();
  for (const row of rows) {
    const key = row.history_date.valueOf();
    if (!byDate.has(key)) byDate.set(key, []);
    byDate.get(key).push(row);
  }
  return byDate;
};

const getHistoryPageRows = async (sql, driverId, dates) => {
  if (!dates.length) return new Map();
  // mysql2 query expands the date array into the IN (?) list.
  const [rows] = await db.query(sql, [driverId, dates]);
  return groupHistoryRows(rows);
};

export const getDriverCollectionHistory = async (req, res) => {
  try {
    const { driverId } = req.params;
    const { startDate, endDate } = resolveDateRange(req.query);

    const parsedPage = parseInt(req.query.page, 10);
    const parsedLimit = parseInt(req.query.limit, 10);

    const safePage =
      Number.isInteger(parsedPage) && parsedPage > 0 ? parsedPage : 1;

    const safeLimit =
      Number.isInteger(parsedLimit) && parsedLimit > 0 ? parsedLimit : 2;

    const offset = (safePage - 1) * safeLimit;

    const numericDriverId = await resolveDriverId(driverId);

    if (!numericDriverId) {
      return res.status(400).json({
        success: false,
        message: "Valid driverId is required",
      });
    }

    // Include dates from both settlement_history AND ONLINE sales (which have no settlement_history entry)
    const [dateRows] = await db.execute(
      `
      SELECT collection_date FROM (
        SELECT DATE(sh.created_at) AS collection_date
        FROM settlement_history sh
        WHERE sh.driver_id = ?
          AND sh.status IN ('SETTLED', 'PENDING', 'ASSIGNED')
          AND DATE(sh.created_at) BETWEEN ? AND ?
        UNION
        SELECT DATE(COALESCE(s.delivered_at, s.created_at)) AS collection_date
        FROM sales s
        WHERE s.driver_id = ?
          AND s.status = 'DELIVERED'
          AND s.payment_method IN ('ONLINE', 'CREDIT')
          AND DATE(COALESCE(s.delivered_at, s.created_at)) BETWEEN ? AND ?
          AND NOT EXISTS (SELECT 1 FROM settlement_history sh2 WHERE sh2.sale_id = s.id)
      ) combined
      GROUP BY collection_date
      ORDER BY collection_date DESC
      LIMIT ${safeLimit} OFFSET ${offset}
      `,
      [numericDriverId, startDate, endDate, numericDriverId, startDate, endDate],
    );

    const [countRows] = await db.execute(
      `
      SELECT COUNT(*) AS totalDates
      FROM (
        SELECT collection_date FROM (
          SELECT DATE(sh.created_at) AS collection_date
          FROM settlement_history sh
          WHERE sh.driver_id = ?
            AND sh.status IN ('SETTLED', 'PENDING', 'ASSIGNED')
            AND DATE(sh.created_at) BETWEEN ? AND ?
          UNION
          SELECT DATE(COALESCE(s.delivered_at, s.created_at)) AS collection_date
          FROM sales s
          WHERE s.driver_id = ?
            AND s.status = 'DELIVERED'
            AND s.payment_method IN ('ONLINE', 'CREDIT')
            AND DATE(COALESCE(s.delivered_at, s.created_at)) BETWEEN ? AND ?
            AND NOT EXISTS (SELECT 1 FROM settlement_history sh2 WHERE sh2.sale_id = s.id)
        ) combined
        GROUP BY collection_date
      ) t
      `,
      [numericDriverId, startDate, endDate, numericDriverId, startDate, endDate],
    );

    const totalDates = Number(countRows[0]?.totalDates || 0);
    const totalPages = Math.ceil(totalDates / safeLimit);

    const dates = dateRows.map(row => row.collection_date);
    const summaries = await getHistoryPageRows(
      `
      SELECT
        DATE(sh.created_at) AS history_date,
        COALESCE(SUM(CASE WHEN (s.transportation_cash = 1 OR s.payment_method = 'CASH' OR (s.payment_method IS NULL AND sh.method = 'CASH')) THEN sh.amount ELSE 0 END), 0) AS cash_amount,
        COALESCE(SUM(CASE WHEN COALESCE(s.transportation_cash, 0) = 0 AND (s.payment_method IN ('UPI', 'ONLINE') OR sh.method IN ('UPI', 'ONLINE')) THEN sh.amount ELSE 0 END), 0) AS upi_amount
      FROM settlement_history sh
      LEFT JOIN sales s ON s.id = sh.sale_id
      WHERE sh.driver_id = ?
        AND sh.status IN ('SETTLED', 'PENDING', 'ASSIGNED')
        AND DATE(sh.created_at) IN (?)
      GROUP BY DATE(sh.created_at)
      `,
      numericDriverId,
      dates,
    );

    const settlements = await getHistoryPageRows(
      `
      SELECT settlement_date AS history_date, status
      FROM settlements
      WHERE driver_id = ?
        AND settlement_date IN (?)
      `,
      numericDriverId,
      dates,
    );

    const transactions = await getHistoryPageRows(
      `
      SELECT
        DATE(sh.created_at) AS history_date,
        sh.id,
        sh.sale_id,
        sh.amount,
        COALESCE(s.transportation_cash, 0) AS transport_only,
        CASE
          WHEN s.transportation_cash = 1 THEN 'CASH'
          WHEN s.payment_method IN ('UPI', 'ONLINE') THEN s.payment_method
          WHEN sh.method IN ('UPI', 'ONLINE', 'CARD') THEN sh.method
          ELSE 'CASH'
        END AS payment_mode,
        sh.status AS settlement_history_status,
        sh.created_at,
        u.name AS customer_name,
        COALESCE(u.phone, '') AS customer_phone,
        COALESCE(u.consumer_number, '') AS consumer_number,
        COALESCE(SUM(CASE WHEN p.type = 'DOMESTIC' THEN si.quantity ELSE 0 END), 0) AS dom_qty,
        COALESCE(SUM(CASE WHEN p.type = 'COMMERCIAL' THEN si.quantity ELSE 0 END), 0) AS com_qty,
        COALESCE(SUM(CASE WHEN p.type != 'DOMESTIC' AND p.type != 'COMMERCIAL' THEN si.quantity ELSE 0 END), 0) AS items_qty
      FROM settlement_history sh
      LEFT JOIN sales s ON s.id = sh.sale_id
      LEFT JOIN users u ON u.id = s.customer_id
      LEFT JOIN sales_items si ON s.id = si.sale_id
      LEFT JOIN products p ON si.product_id = p.id
      WHERE sh.driver_id = ?
        AND sh.status IN ('SETTLED', 'PENDING', 'ASSIGNED')
        AND DATE(sh.created_at) IN (?)
      GROUP BY sh.id, sh.sale_id, sh.amount, sh.method, s.payment_method, s.transportation_cash, sh.status, sh.created_at, u.name, u.phone, u.consumer_number
      ORDER BY sh.created_at DESC, sh.id DESC
      `,
      numericDriverId,
      dates,
    );

    // Split transport has a cash settlement. Show the online cylinder payment separately.
    const onlineSales = await getHistoryPageRows(
      `
      SELECT
        DATE(COALESCE(s.delivered_at, s.created_at)) AS history_date,
        s.id AS sale_id,
        IF(s.payment_method = 'ONLINE', ${iocAmountSql}, s.total_amount) AS amount,
        s.payment_method AS payment_mode,
        COALESCE(s.credit_status, 'PENDING') AS settlement_history_status,
        COALESCE(s.delivered_at, s.created_at) AS created_at,
        u.name AS customer_name,
        COALESCE(u.phone, '') AS customer_phone,
        COALESCE(u.consumer_number, '') AS consumer_number,
        COALESCE(SUM(CASE WHEN p.type = 'DOMESTIC' THEN si.quantity ELSE 0 END), 0) AS dom_qty,
        COALESCE(SUM(CASE WHEN p.type = 'COMMERCIAL' THEN si.quantity ELSE 0 END), 0) AS com_qty,
        COALESCE(SUM(CASE WHEN p.type != 'DOMESTIC' AND p.type != 'COMMERCIAL' THEN si.quantity ELSE 0 END), 0) AS items_qty
      FROM sales s
      LEFT JOIN users u ON u.id = s.customer_id
      LEFT JOIN sales_items si ON si.sale_id = s.id
      LEFT JOIN products p ON p.id = si.product_id
      WHERE s.driver_id = ?
        AND s.status = 'DELIVERED'
        AND s.payment_method IN ('ONLINE', 'CREDIT')
        AND DATE(COALESCE(s.delivered_at, s.created_at)) IN (?)
        AND (s.transportation_cash = 1 OR NOT EXISTS (SELECT 1 FROM settlement_history sh3 WHERE sh3.sale_id = s.id))
      GROUP BY s.id, s.total_amount, s.payment_method, s.credit_status, s.delivered_at, s.created_at, u.name, u.phone, u.consumer_number
      ORDER BY COALESCE(s.delivered_at, s.created_at) DESC, s.id DESC
      `,
      numericDriverId,
      dates,
    );

    const saleIds = new Set();
    for (const groups of [transactions, onlineSales]) {
      for (const rows of groups.values()) {
        for (const row of rows) {
          if (row.sale_id) saleIds.add(row.sale_id);
        }
      }
    }
    const saleItemsMap = {};
    if (saleIds.size > 0) {
      try {
        const [saleItemRows] = await db.query(
          `
          SELECT
            si.sale_id,
            si.product_id,
            COALESCE(p.name, 'LPG Cylinder') AS product_name,
            COALESCE(p.type, 'DOMESTIC') AS product_type,
            si.quantity,
            COALESCE(si.price, p.price, 0) AS rate,
            (si.quantity * COALESCE(si.price, p.price, 0)) AS item_total
          FROM sales_items si
          LEFT JOIN products p ON p.id = si.product_id
          WHERE si.sale_id IN (?)
          `,
          [Array.from(saleIds)],
        );
        for (const item of saleItemRows) {
          if (!saleItemsMap[item.sale_id]) saleItemsMap[item.sale_id] = [];
          saleItemsMap[item.sale_id].push({
            productId: item.product_id,
            productName: item.product_name,
            productType: item.product_type,
            quantity: Number(item.quantity || 0),
            rate: Number(item.rate || 0),
            totalAmount: Number(item.item_total || 0),
          });
        }
      } catch (itemErr) {
        console.warn("Could not fetch sales_items for collection breakdown:", itemErr);
      }
    }

    const items = [];
    for (const collectionDate of dates) {
      const key = collectionDate.valueOf();
      const summary = summaries.get(key)?.[0];
      const cashierStatus = settlements.get(key)?.[0]?.status || "PENDING";
      const transactionRows = transactions.get(key) || [];
      const onlineSaleRows = onlineSales.get(key) || [];
      const allTransactionRows = [...transactionRows, ...onlineSaleRows];

      // Aggregate consolidated item-wise breakdown for this collection
      const itemMap = new Map();
      for (const row of allTransactionRows) {
        if (row.transport_only) continue;
        const itemsList = saleItemsMap[row.sale_id] || [];
        if (itemsList.length > 0) {
          for (const it of itemsList) {
            const key = it.productName || "LPG Cylinder";
            if (!itemMap.has(key)) {
              itemMap.set(key, {
                itemName: key,
                productType: it.productType,
                quantity: 0,
                rate: it.rate,
                totalAmount: 0,
              });
            }
            const agg = itemMap.get(key);
            agg.quantity += it.quantity;
            agg.totalAmount += it.totalAmount;
            if (it.rate > 0) agg.rate = it.rate;
          }
        } else {
          if (row.dom_qty > 0) {
            const key = "14.2kg Domestic Cylinder";
            if (!itemMap.has(key)) {
              itemMap.set(key, { itemName: key, productType: "DOMESTIC", quantity: 0, rate: 0, totalAmount: 0 });
            }
            itemMap.get(key).quantity += Number(row.dom_qty);
          }
          if (row.com_qty > 0) {
            const key = "19kg Commercial Cylinder";
            if (!itemMap.has(key)) {
              itemMap.set(key, { itemName: key, productType: "COMMERCIAL", quantity: 0, rate: 0, totalAmount: 0 });
            }
            itemMap.get(key).quantity += Number(row.com_qty);
          }
        }
      }
      const itemWiseBreakdown = Array.from(itemMap.values());

      const mappedTransactions = allTransactionRows.map((row) => {
        const modeUpper = String(row.payment_mode || "").toUpperCase();
        const isCredit = modeUpper === "CREDIT";
        const isOnline = ["UPI", "ONLINE", "CARD", "NET_BANKING"].includes(modeUpper);
        const itemsList = row.transport_only ? [] : saleItemsMap[row.sale_id] || [];
        return {
          saleId: Number(row.sale_id),
          customerName: row.customer_name || "Unknown Customer",
          customerPhone: row.customer_phone || "",
          consumerNumber: row.consumer_number || "",
          amount: Number(row.amount || 0),
          paymentMode: row.payment_mode || "N/A",
          isOnline,
          isCredit,
          domQty: row.transport_only ? 0 : Number(row.dom_qty || 0),
          comQty: row.transport_only ? 0 : Number(row.com_qty || 0),
          itemsQty: row.transport_only ? 0 : Number(row.items_qty || 0),
          deliveredAt: row.created_at,
          status: row.settlement_history_status || (cashierStatus === "SETTLED" ? "APPROVED" : "PENDING_APPROVAL"),
          items: itemsList,
        };
      });

      const cashTransactions = mappedTransactions.filter((t) => !t.isOnline && !t.isCredit);
      const creditTransactions = mappedTransactions.filter((t) => t.isCredit);
      const upiTransactions = mappedTransactions.filter(
        (t) => String(t.paymentMode || "").toUpperCase() === "UPI",
      );
      const iocOnlineTransactions = mappedTransactions.filter((t) =>
        ["ONLINE", "CARD", "NET_BANKING"].includes(
          String(t.paymentMode || "").toUpperCase(),
        ),
      );
      const onlineTransactions = mappedTransactions.filter((t) => t.isOnline);

      const cashAmount = Number(summary?.cash_amount || 0);
      // Include ONLINE-only sales separately from CREDIT sales
      const onlineSalesOnlyAmount = onlineSaleRows
        .filter((r) => String(r.payment_mode || "").toUpperCase() === "ONLINE")
        .reduce((sum, r) => sum + Number(r.amount || 0), 0);
      const creditAmount = creditTransactions.reduce((sum, r) => sum + Number(r.amount || 0), 0);
      const upiAmount = Number(summary?.upi_amount || 0) + onlineSalesOnlyAmount;

      const displayStatus =
        cashierStatus === "SETTLED" ? "APPROVED" : "PENDING_APPROVAL";

      items.push({
        date: collectionDate,
        totalAmount: cashAmount + upiAmount + creditAmount,
        summary: {
          cash: {
            amount: cashAmount,
            status: cashAmount > 0 ? displayStatus : null,
            count: cashTransactions.length,
            settledAt: null,
          },
          upi: {
            amount: upiAmount,
            status: upiAmount > 0 ? displayStatus : null,
            count: onlineTransactions.length,
            settledAt: null,
          },
          credit: {
            amount: creditAmount,
            status: creditAmount > 0 ? "PENDING" : null,
            count: creditTransactions.length,
            settledAt: null,
          },
        },
        itemWiseBreakdown,
        transactions: mappedTransactions,
        cashTransactions,
        creditTransactions,
        upiTransactions,
        iocOnlineTransactions,
        onlineTransactions,
      });
    }

    return res.status(200).json({
      success: true,
      message: "Collection history fetched successfully",
      data: {
        items,
        pagination: {
          page: safePage,
          limit: safeLimit,
          totalItems: totalDates,
          totalPages,
          hasNextPage: safePage < totalPages,
          hasPrevPage: safePage > 1,
        },
      },
    });
  } catch (error) {
    console.error("getDriverCollectionHistory error:", error);

    return res.status(500).json({
      success: false,
      message: "Failed to fetch collection history",
      error: error.message,
    });
  }
};

export const getDriverEmptyCylindersToday = async (req, res) => {
  try {
    const { driverId } = req.params;
    const { startDate, endDate } = resolveDateRange(req.query);

    const numericDriverId = await resolveDriverId(driverId);

    if (!numericDriverId) {
      return res.status(400).json({
        success: false,
        message: "Valid driverId is required",
      });
    }

    const [collectedRows] = await db.execute(
      `
      SELECT
        si.id,
        s.id AS sale_id,
        u.name AS customer_name,
        p.type AS product_type,
        COALESCE(si.empty_cylinder_qty, 0) AS quantity,
        COALESCE(s.delivered_at, s.created_at) AS created_at
      FROM sales s
      INNER JOIN sales_items si ON si.sale_id = s.id
      LEFT JOIN users u ON u.id = s.customer_id
      LEFT JOIN products p ON p.id = si.product_id
      WHERE s.driver_id = ?
        AND s.status = 'DELIVERED'
        AND si.empty_cylinder_status IN ('DELIVERED', 'PARTIAL_DELIVERED')
        AND COALESCE(si.empty_cylinder_qty, 0) > 0
        AND DATE(COALESCE(s.delivered_at, s.created_at)) BETWEEN ? AND ?
      ORDER BY COALESCE(s.delivered_at, s.created_at) ASC, si.id ASC
      `,
      [numericDriverId, startDate, endDate],
    );

    const [returnRows] = await db.execute(
      `
      SELECT
        st.id,
        st.product_id,
        st.quantity,
        st.created_at,
        st.isApproved,
        p.name AS product_name
      FROM stock_transactions st
      LEFT JOIN products p ON p.id = st.product_id
      LEFT JOIN sales linked_sale
        ON linked_sale.id = st.reference_id
       AND linked_sale.driver_id = st.driver_id
      WHERE st.driver_id = ?
        AND st.stock_from = 'driver'
        AND st.type IN ('EMPTY_RETURN')
        AND COALESCE(st.isApproved, 0) IN (0, 1)
        AND linked_sale.id IS NULL
        AND DATE(st.created_at) BETWEEN ? AND ?
      ORDER BY st.created_at DESC, st.id DESC
      `,
      [numericDriverId, startDate, endDate],
    );

    // Req 10: Cumulative carry-forward empty balance up to endDate (matches returnable-products)
    const [priorCollectedRows] = await db.execute(
      `
      SELECT COALESCE(SUM(si.empty_cylinder_qty), 0) AS collected
      FROM sales s
      INNER JOIN sales_items si ON si.sale_id = s.id
      WHERE s.driver_id = ?
        AND s.status = 'DELIVERED'
        AND si.empty_cylinder_status IN ('DELIVERED', 'PARTIAL_DELIVERED')
        AND COALESCE(si.empty_cylinder_qty, 0) > 0
        AND DATE(COALESCE(s.delivered_at, s.created_at)) < ?
      `,
      [numericDriverId, startDate],
    );
    const [priorReturnedRows] = await db.execute(
      `
      SELECT COALESCE(SUM(st.quantity), 0) AS returned
      FROM stock_transactions st
      LEFT JOIN sales linked_sale
        ON linked_sale.id = st.reference_id
       AND linked_sale.driver_id = st.driver_id
      WHERE st.driver_id = ?
        AND st.stock_from = 'driver'
        AND st.type IN ('EMPTY_RETURN')
        AND COALESCE(st.isApproved, 0) = 1
        AND linked_sale.id IS NULL
        AND DATE(st.created_at) < ?
      `,
      [numericDriverId, startDate],
    );
    const priorCollected = Number(priorCollectedRows[0]?.collected || 0);
    const priorReturned = Number(priorReturnedRows[0]?.returned || 0);
    const carriedForward = Math.max(priorCollected - priorReturned, 0);

    const periodCollected = collectedRows.reduce(
      (sum, row) => sum + Number(row.quantity || 0),
      0,
    );

    // Count as "returned" only once the godown manager has approved the return
    // (matches what physically enters godown stock). Pending requests still
    // appear in returnRequests below as "awaiting approval".
    const periodReturned = returnRows.reduce(
      (sum, row) =>
        Number(row.isApproved) === 1 ? sum + Number(row.quantity || 0) : sum,
      0,
    );
    const collected = priorCollected + periodCollected;
    const returned = priorReturned + periodReturned;

    return res.status(200).json({
      success: true,
      message: "Empty cylinder today data fetched successfully",
      data: {
        summary: {
          collected,
          returned,
          inHand: Math.max(collected - returned, 0),
          todayCollected: periodCollected,
          todayReturned: periodReturned,
          carriedForward,
        },
        collectedFrom: collectedRows.map((row) => ({
          id: Number(row.id),
          saleId: Number(row.sale_id),
          customerName: row.customer_name || "Unknown Customer",
          productType: row.product_type || "N/A",
          quantity: Number(row.quantity || 0),
          createdAt: row.created_at,
        })),
        returnRequests: returnRows.map((row) => ({
          id: Number(row.id),
          productId: Number(row.product_id),
          productName: row.product_name || "",
          quantity: Number(row.quantity || 0),
          createdAt: row.created_at,
          isApproved: Number(row.isApproved || 0),
        })),
      },
    });
  } catch (error) {
    console.error("getDriverEmptyCylindersToday error:", error);

    return res.status(500).json({
      success: false,
      message: "Failed to fetch empty cylinders today data",
      error: error.message,
    });
  }
};

export const getDriverEmptyCylindersHistory = async (req, res) => {
  try {
    const { driverId } = req.params;
    const { startDate, endDate } = resolveDateRange(req.query);

    const numericDriverId = await resolveDriverId(driverId);

    if (!numericDriverId) {
      return res.status(400).json({
        success: false,
        message: "Valid driverId is required",
      });
    }

    // Req 10: Seed running balance before startDate so history shows cumulated in-hand per day
    const [histPriorCol] = await db.execute(
      `
      SELECT COALESCE(SUM(si.empty_cylinder_qty), 0) AS collected
      FROM sales s
      INNER JOIN sales_items si ON si.sale_id = s.id
      WHERE s.driver_id = ?
        AND s.status = 'DELIVERED'
        AND si.empty_cylinder_status IN ('DELIVERED', 'PARTIAL_DELIVERED')
        AND COALESCE(si.empty_cylinder_qty, 0) > 0
        AND DATE(COALESCE(s.delivered_at, s.created_at)) < ?
      `,
      [numericDriverId, startDate],
    );
    const [histPriorRet] = await db.execute(
      `
      SELECT COALESCE(SUM(st.quantity), 0) AS returned
      FROM stock_transactions st
      LEFT JOIN sales linked_sale
        ON linked_sale.id = st.reference_id
       AND linked_sale.driver_id = st.driver_id
      WHERE st.driver_id = ?
        AND st.stock_from = 'driver'
        AND st.is_defective = 0
        AND COALESCE(st.isApproved, 0) = 1
        AND st.type IN ('EMPTY_RETURN')
        AND linked_sale.id IS NULL
        AND DATE(st.created_at) < ?
      `,
      [numericDriverId, startDate],
    );
    let runningInHand = Math.max(
      Number(histPriorCol[0]?.collected || 0) - Number(histPriorRet[0]?.returned || 0),
      0,
    );

    const [collectionRows] = await db.execute(
      `
      SELECT
        DATE_FORMAT(COALESCE(s.delivered_at, s.created_at), '%Y-%m-%d') AS history_date,
        si.id,
        s.id AS sale_id,
        u.name AS customer_name,
        p.type AS product_type,
        COALESCE(si.empty_cylinder_qty, 0) AS quantity,
        COALESCE(s.delivered_at, s.created_at) AS created_at
      FROM sales s
      INNER JOIN sales_items si ON si.sale_id = s.id
      LEFT JOIN users u ON u.id = s.customer_id
      LEFT JOIN products p ON p.id = si.product_id
      WHERE s.driver_id = ?
        AND s.status = 'DELIVERED'
        AND si.empty_cylinder_status IN ('DELIVERED', 'PARTIAL_DELIVERED')
        AND COALESCE(si.empty_cylinder_qty, 0) > 0
        AND DATE(COALESCE(s.delivered_at, s.created_at)) BETWEEN ? AND ?
      ORDER BY COALESCE(s.delivered_at, s.created_at) ASC, si.id ASC
      `,
      [numericDriverId, startDate, endDate],
    );

    const [returnRows] = await db.execute(
      `
      SELECT
        DATE_FORMAT(st.created_at, '%Y-%m-%d') AS history_date,
        st.id,
        st.product_id,
        st.quantity,
        st.created_at,
        st.isApproved,
        p.name AS product_name
      FROM stock_transactions st
      LEFT JOIN products p ON p.id = st.product_id
      LEFT JOIN sales linked_sale
        ON linked_sale.id = st.reference_id
       AND linked_sale.driver_id = st.driver_id
      WHERE st.driver_id = ?
        AND st.stock_from = 'driver'
        AND st.is_defective = 0
        AND COALESCE(st.isApproved, 0) IN (0, 1)
        AND st.type IN ('EMPTY_RETURN')
        AND linked_sale.id IS NULL
        AND DATE(st.created_at) BETWEEN ? AND ?
      ORDER BY st.created_at DESC, st.id DESC
      `,
      [numericDriverId, startDate, endDate],
    );

    const collectionsByDate = groupHistoryRows(collectionRows);
    const returnsByDate = groupHistoryRows(returnRows);
    // Include return-only days and roll balances forward before displaying newest first.
    const days = new Set([...collectionsByDate.keys(), ...returnsByDate.keys()]);
    const itemsAsc = [];
    for (const key of [...days].sort((a, b) => a < b ? -1 : a > b ? 1 : 0)) {
      const collections = collectionsByDate.get(key) || [];
      const returns = returnsByDate.get(key) || [];
      const historyDate = (collections[0] || returns[0]).history_date;

      const collected = collections.reduce(
        (sum, row) => sum + Number(row.quantity || 0),
        0,
      );

      // Approved returns only (see getDriverEmptyCylindersToday for rationale).
      const returned = returns.reduce(
        (sum, row) =>
          Number(row.isApproved) === 1 ? sum + Number(row.quantity || 0) : sum,
        0,
      );

      const carriedForward = runningInHand;
      runningInHand = Math.max(carriedForward + collected - returned, 0);

      itemsAsc.push({
        date: historyDate,
        carriedForward,
        collected,
        returned,
        inHand: runningInHand,
        collections: collections.map((row) => ({
          id: Number(row.id),
          saleId: Number(row.sale_id),
          customerName: row.customer_name || "Unknown Customer",
          productType: row.product_type || "N/A",
          quantity: Number(row.quantity || 0),
          createdAt: row.created_at,
        })),
        returns: returns.map((row) => ({
          id: Number(row.id),
          productId: Number(row.product_id),
          productName: row.product_name || "",
          quantity: Number(row.quantity || 0),
          createdAt: row.created_at,
          isApproved: Number(row.isApproved || 0),
        })),
      });
    }

    const items = itemsAsc.reverse();

    return res.status(200).json({
      success: true,
      message: "Empty cylinder history fetched successfully",
      data: {
        items,
      },
    });
  } catch (error) {
    console.error("getDriverEmptyCylindersHistory error:", error);

    return res.status(500).json({
      success: false,
      message: "Failed to fetch empty cylinders history",
      error: error.message,
    });
  }
};

export const createEmptyCylinderReturnRequest = async (req, res) => {
  const connection = await db.getConnection();

  try {
    const { driver_id, product_id, quantity } = req.body;

    const numericDriverId = await resolveDriverId(driver_id);
    const numericProductId = Number(product_id);
    const numericQuantity = Number(quantity);

    if (!numericDriverId) {
      return res.status(400).json({
        success: false,
        message: "valid driver_id is required",
      });
    }

    if (!numericProductId || Number.isNaN(numericProductId)) {
      return res.status(400).json({
        success: false,
        message: "product_id is required",
      });
    }

    if (
      !numericQuantity ||
      Number.isNaN(numericQuantity) ||
      numericQuantity <= 0
    ) {
      return res.status(400).json({
        success: false,
        message: "quantity must be greater than 0",
      });
    }

    await connection.beginTransaction();

    const [collectedRows] = await connection.execute(
      `
      SELECT
        COALESCE(SUM(si.empty_cylinder_qty), 0) AS collected_qty,
        COALESCE(SUM(CASE WHEN DATE(COALESCE(s.delivered_at, s.created_at)) = CURRENT_DATE() THEN si.empty_cylinder_qty ELSE 0 END), 0) AS today_collected_qty
      FROM sales s
      INNER JOIN sales_items si
        ON si.sale_id = s.id
      WHERE s.driver_id = ?
        AND s.status = 'DELIVERED'
        AND si.product_id = ?
        AND si.empty_cylinder_status IN ('DELIVERED', 'PARTIAL_DELIVERED')
        AND COALESCE(si.empty_cylinder_qty, 0) > 0
      `,
      [numericDriverId, numericProductId],
    );

    const [returnedRows] = await connection.execute(
      `
      SELECT
        COALESCE(SUM(st.quantity), 0) AS returned_qty,
        COALESCE(SUM(CASE WHEN DATE(st.created_at) = CURRENT_DATE() THEN st.quantity ELSE 0 END), 0) AS today_returned_qty
      FROM stock_transactions st
      LEFT JOIN sales linked_sale
        ON linked_sale.id = st.reference_id
       AND linked_sale.driver_id = st.driver_id
      WHERE st.driver_id = ?
        AND st.product_id = ?
        AND st.stock_from = 'driver'
        AND COALESCE(st.isApproved, 0) IN (0, 1)
        AND st.type = 'EMPTY_RETURN'
        AND linked_sale.id IS NULL
      `,
      [numericDriverId, numericProductId],
    );

    const collectedQty = Number(collectedRows[0]?.collected_qty || 0);
    const todayCollectedQty = Number(
      collectedRows[0]?.today_collected_qty || 0,
    );
    const returnedQty = Number(returnedRows[0]?.returned_qty || 0);
    const todayReturnedQty = Number(returnedRows[0]?.today_returned_qty || 0);

    const allTimeAvailable = Math.max(collectedQty - returnedQty, 0);
    const todayAvailable = Math.max(todayCollectedQty - todayReturnedQty, 0);
    const availableQty = Math.max(allTimeAvailable, todayAvailable);

    if (availableQty <= 0) {
      await connection.rollback();
      return res.status(400).json({
        success: false,
        message: "No collected empty cylinders available for this product",
      });
    }

    if (numericQuantity > availableQty) {
      await connection.rollback();
      return res.status(400).json({
        success: false,
        message: `Only ${availableQty} empty cylinder(s) can be returned for this product`,
      });
    }

    let driverAgencyId = req.user?.agency_id;
    if (!driverAgencyId && numericDriverId) {
      const [driverRows] = await connection.execute(
        `SELECT d.agency_id AS driver_agency_id, u.agency_id AS user_agency_id
         FROM drivers d
         LEFT JOIN users u ON u.id = d.user_id
         WHERE d.id = ?
         LIMIT 1`,
        [numericDriverId],
      );
      driverAgencyId =
        driverRows[0]?.driver_agency_id || driverRows[0]?.user_agency_id;
    }
    const effectiveAgencyId = driverAgencyId || 1;

    await connection.execute(
      `
      INSERT INTO stock_transactions
      (
        agency_id,
        product_id,
        stock_area_id,
        type,
        quantity,
        isApproved,
        reference_id,
        created_by,
        driver_id,
        stock_from,
        is_defective
      )
      VALUES (?, ?, NULL, 'EMPTY_RETURN', ?, 0, ?, ?, ?, 'driver', 0)
      `,
      [
        effectiveAgencyId,
        numericProductId,
        numericQuantity,
        Date.now(),
        req.user?.id || null,
        numericDriverId,
      ],
    );

    await connection.commit();

    return res.status(201).json({
      success: true,
      message: "Empty cylinder return request created successfully",
    });
  } catch (error) {
    await connection.rollback();

    console.error("createEmptyCylinderReturnRequest error:", error);

    return res.status(500).json({
      success: false,
      message: "Failed to create empty cylinder return request",
      error: error.message,
    });
  } finally {
    connection.release();
  }
};

export const getDriverReturnableEmptyProducts = async (req, res) => {
  try {
    const { driverId } = req.params;
    const search = String(req.query.search || "").trim();

    const numericDriverId = await resolveDriverId(driverId);

    if (!numericDriverId) {
      return res.status(400).json({
        success: false,
        message: "Valid driverId is required",
      });
    }

    const [rows] = await db.execute(
      `
      SELECT
        p.id,
        p.name,
        p.type,
        c.name AS category_name,

        COALESCE(collected_data.collected_qty, 0) AS collected_qty,
        COALESCE(returned_data.returned_qty, 0) AS returned_qty,
        COALESCE(returned_data.today_returned_qty, 0) AS today_returned_qty,
        COALESCE(today_collected_data.today_collected_qty, 0) AS today_collected_qty
      FROM products p
      LEFT JOIN categories c
        ON c.id = p.category_id

      LEFT JOIN (
        SELECT
          si.product_id,
          COALESCE(SUM(si.empty_cylinder_qty), 0) AS collected_qty
        FROM sales s
        INNER JOIN sales_items si
          ON si.sale_id = s.id
        WHERE s.driver_id = ?
          AND s.status = 'DELIVERED'
          AND si.empty_cylinder_status IN ('DELIVERED', 'PARTIAL_DELIVERED')
          AND COALESCE(si.empty_cylinder_qty, 0) > 0
        GROUP BY si.product_id
      ) collected_data
        ON collected_data.product_id = p.id

      LEFT JOIN (
        SELECT
          si.product_id,
          COALESCE(SUM(si.empty_cylinder_qty), 0) AS today_collected_qty
        FROM sales s
        INNER JOIN sales_items si
          ON si.sale_id = s.id
        WHERE s.driver_id = ?
          AND s.status = 'DELIVERED'
          AND si.empty_cylinder_status IN ('DELIVERED', 'PARTIAL_DELIVERED')
          AND COALESCE(si.empty_cylinder_qty, 0) > 0
          AND DATE(COALESCE(s.delivered_at, s.created_at)) = CURRENT_DATE()
        GROUP BY si.product_id
      ) today_collected_data
        ON today_collected_data.product_id = p.id

      LEFT JOIN (
        SELECT
          st.product_id,
          COALESCE(SUM(st.quantity), 0) AS returned_qty,
          COALESCE(SUM(CASE WHEN DATE(st.created_at) = CURRENT_DATE() THEN st.quantity ELSE 0 END), 0) AS today_returned_qty
        FROM stock_transactions st
        LEFT JOIN sales linked_sale
          ON linked_sale.id = st.reference_id
         AND linked_sale.driver_id = st.driver_id
        WHERE st.driver_id = ?
          AND st.stock_from = 'driver'
          AND COALESCE(st.isApproved, 0) IN (0, 1)
          AND st.type = 'EMPTY_RETURN'
          AND linked_sale.id IS NULL
        GROUP BY st.product_id
      ) returned_data
        ON returned_data.product_id = p.id

      WHERE (
        COALESCE(collected_data.collected_qty, 0) > 0
        OR COALESCE(returned_data.returned_qty, 0) > 0
      )
        AND (
          ? = ''
          OR p.name LIKE ?
        )

      ORDER BY p.name ASC
      `,
      [
        numericDriverId,
        numericDriverId,
        numericDriverId,
        search,
        `%${search}%`,
      ],
    );

    const data = rows.map((row) => {
      const collectedQty = Number(row.collected_qty || 0);
      const returnedQty = Number(row.returned_qty || 0);
      const todayCollectedQty = Number(row.today_collected_qty || 0);
      const todayReturnedQty = Number(row.today_returned_qty || 0);

      const allTimeAvailable = Math.max(collectedQty - returnedQty, 0);
      const todayAvailable = Math.max(todayCollectedQty - todayReturnedQty, 0);
      const availableQty = Math.max(allTimeAvailable, todayAvailable);

      return {
        id: Number(row.id),
        name: row.name,
        type: row.type,
        categoryName: row.category_name || "",
        collectedQty,
        returnedQty,
        availableQty,
      };
    });

    return res.status(200).json({
      success: true,
      message: "Returnable empty cylinder products fetched successfully",
      data,
    });
  } catch (error) {
    console.error("getDriverReturnableEmptyProducts error:", error);

    return res.status(500).json({
      success: false,
      message: "Failed to fetch returnable empty cylinder products",
      error: error.message,
    });
  }
};

export const approveTodayEmptyCylinderReturns = async (req, res) => {
  const connection = await db.getConnection();

  try {
    const { driverId } = req.params;

    if (!driverId) {
      return res.status(400).json({
        success: false,
        message: "driverId is required",
      });
    }

    const numericDriverId = Number(driverId);

    if (Number.isNaN(numericDriverId)) {
      return res.status(400).json({
        success: false,
        message: "driverId must be a valid number",
      });
    }

    await connection.beginTransaction();

    const [pendingRows] = await connection.execute(
      `
      SELECT
        st.id,
        st.product_id,
        st.quantity
      FROM stock_transactions st
      LEFT JOIN sales linked_sale
        ON linked_sale.id = st.reference_id
       AND linked_sale.driver_id = st.driver_id
      WHERE st.driver_id = ?
        AND st.stock_from = 'driver'
        AND st.type = 'EMPTY_RETURN'
        AND COALESCE(st.isApproved, 0) = 0
        AND linked_sale.id IS NULL
        AND DATE(st.created_at) = CURDATE()
      FOR UPDATE
      `,
      [numericDriverId],
    );

    if (!pendingRows.length) {
      await connection.rollback();
      return res.status(404).json({
        success: false,
        message: "No pending empty cylinder requests found for today",
      });
    }

    for (const row of pendingRows) {
      const transactionId = Number(row.id);
      const productId = Number(row.product_id);
      const qty = Number(row.quantity || 0);

      await connection.execute(
        `
        UPDATE stock_transactions
        SET isApproved = 1
        WHERE id = ?
          AND driver_id = ?
        `,
        [transactionId, numericDriverId],
      );

      if (productId && qty > 0) {
        await addEmptyStockToGodown(connection, productId, qty, req.user?.agency_id);
      }
    }

    await connection.commit();

    return res.status(200).json({
      success: true,
      message: "Today empty cylinders returned to godown successfully",
      data: {
        updatedCount: pendingRows.length,
      },
    });
  } catch (error) {
    await connection.rollback();
    console.error("approveTodayEmptyCylinderReturns error:", error);
    return res.status(500).json({
      success: false,
      message: "Failed to approve today empty cylinder returns",
      error: error.message,
    });
  } finally {
    connection.release();
  }
};

export const getDriverProfileHistory = async (req, res) => {
  try {
    const { driverId } = req.params;

    const parsedPage = parseInt(req.query.page, 10);
    const parsedLimit = parseInt(req.query.limit, 10);

    const safePage =
      Number.isInteger(parsedPage) && parsedPage > 0 ? parsedPage : 1;

    const safeLimit =
      Number.isInteger(parsedLimit) && parsedLimit > 0 ? parsedLimit : 4;

    const offset = (safePage - 1) * safeLimit;

    if (!driverId) {
      return res.status(400).json({
        success: false,
        message: "driverId is required",
      });
    }

    const numericDriverId = Number(driverId);

    if (Number.isNaN(numericDriverId)) {
      return res.status(400).json({
        success: false,
        message: "driverId must be a valid number",
      });
    }

    const [driverRows] = await db.execute(
      `
      SELECT
        d.id,
        d.user_id,
        d.vehicle_number,
        u.name,
        u.phone
      FROM users u
      LEFT JOIN drivers d
        ON d.user_id = u.id
      WHERE u.role = 'DRIVER'
        AND (
          d.id = ?
          OR d.user_id = ?
          OR u.id = ?
        )
      LIMIT 1
      `,
      [numericDriverId, numericDriverId, numericDriverId],
    );

    if (!driverRows.length) {
      return res.status(404).json({
        success: false,
        message: "Driver not found",
      });
    }

    const resolvedDriverId = driverRows[0].id ? Number(driverRows[0].id) : null;

    if (!resolvedDriverId) {
      return res.status(200).json({
        success: true,
        message: "Driver profile fetched successfully",
        data: {
          driver: {
            id: Number(numericDriverId),
            name: driverRows[0].name || "Driver",
            phone: driverRows[0].phone || "",
            vehicleNumber: "N/A",
          },
          performance: {
            today: 0,
            thisWeek: 0,
            total: 0,
          },
          items: [],
          pagination: {
            page: safePage,
            limit: safeLimit,
            totalItems: 0,
            totalPages: 1,
            hasNextPage: false,
            hasPrevPage: false,
          },
        },
      });
    }

    const [performanceRows] = await db.execute(
      `
      SELECT
        COALESCE(SUM(
          CASE
            WHEN DATE(s.created_at) = CURDATE()
            THEN COALESCE(si.delivered_qty, si.quantity, 0)
            ELSE 0
          END
        ), 0) AS today_count,

        COALESCE(SUM(
          CASE
            WHEN YEARWEEK(s.created_at, 1) = YEARWEEK(CURDATE(), 1)
            THEN COALESCE(si.delivered_qty, si.quantity, 0)
            ELSE 0
          END
        ), 0) AS this_week_count,

        COALESCE(SUM(
          COALESCE(si.delivered_qty, si.quantity, 0)
        ), 0) AS total_count
      FROM sales s
      INNER JOIN sales_items si
        ON si.sale_id = s.id
      WHERE s.driver_id = ?
        AND s.status = 'DELIVERED'
        AND si.status = 'DELIVERED'
      `,
      [resolvedDriverId],
    );

    const [dateRows] = await db.execute(
      `
      SELECT
        DATE(s.created_at) AS delivery_date
      FROM sales s
      WHERE s.driver_id = ?
        AND s.status = 'DELIVERED'
      GROUP BY DATE(s.created_at)
      ORDER BY delivery_date DESC
      LIMIT ${safeLimit} OFFSET ${offset}
      `,
      [resolvedDriverId],
    );

    const [countRows] = await db.execute(
      `
      SELECT COUNT(*) AS totalDates
      FROM (
        SELECT DATE(s.created_at) AS delivery_date
        FROM sales s
        WHERE s.driver_id = ?
          AND s.status = 'DELIVERED'
        GROUP BY DATE(s.created_at)
      ) t
      `,
      [resolvedDriverId],
    );

    const totalDates = Number(countRows[0]?.totalDates || 0);
    const totalPages = Math.max(Math.ceil(totalDates / safeLimit), 1);

    const dates = dateRows.map(row => row.delivery_date);
    const deliveries = await getHistoryPageRows(
      `
      SELECT
        DATE(s.created_at) AS history_date,
        s.id AS sale_id,
        u.name AS customer_name,
        COALESCE(a.address, '') AS address,

        COALESCE(MAX(p.type), 'N/A') AS cylinder_type,

        COALESCE(
          SUM(COALESCE(si.delivered_qty, si.quantity, 0)),
          0
        ) AS quantity,

        COALESCE(s.total_amount, 0) AS total_amount,

        COALESCE(s.payment_method, 'N/A') AS payment_mode,

        s.created_at
      FROM sales s
      LEFT JOIN users u
        ON u.id = s.customer_id
      LEFT JOIN addresses a
        ON a.id = s.address_id
      LEFT JOIN sales_items si
        ON si.sale_id = s.id
      LEFT JOIN products p
        ON p.id = si.product_id
      WHERE s.driver_id = ?
        AND s.status = 'DELIVERED'
        AND si.status = 'DELIVERED'
        AND DATE(s.created_at) IN (?)
      GROUP BY
        s.id,
        u.name,
        a.address,
        s.total_amount,
        s.payment_method,
        s.created_at
      ORDER BY s.created_at ASC, s.id ASC
      `,
      resolvedDriverId,
      dates,
    );

    const items = [];
    for (const deliveryDate of dates) {
      const dailyRows = deliveries.get(deliveryDate?.valueOf()) || [];
      const totalAmount = dailyRows.reduce(
        (sum, row) => sum + Number(row.total_amount || 0),
        0,
      );

      const totalDeliveries = dailyRows.length;

      items.push({
        date: deliveryDate,
        totalAmount,
        totalDeliveries,
        deliveries: dailyRows.map((row) => ({
          saleId: Number(row.sale_id),
          customerName: row.customer_name || "Unknown Customer",
          address: row.address || "No address available",
          cylinderType: row.cylinder_type || "N/A",
          quantity: Number(row.quantity || 0),
          totalAmount: Number(row.total_amount || 0),
          paymentMode: row.payment_mode || "N/A",
          deliveredAt: row.created_at,
        })),
      });
    }

    return res.status(200).json({
      success: true,
      message: "Driver profile history fetched successfully",
      data: {
        driver: {
          id: Number(resolvedDriverId),
          name: driverRows[0].name || "Driver",
          phone: driverRows[0].phone || "",
          vehicleNumber: driverRows[0].vehicle_number || "N/A",
        },
        performance: {
          today: Number(performanceRows[0]?.today_count || 0),
          thisWeek: Number(performanceRows[0]?.this_week_count || 0),
          total: Number(performanceRows[0]?.total_count || 0),
        },
        items,
        pagination: {
          page: safePage,
          limit: safeLimit,
          totalItems: totalDates,
          totalPages,
          hasNextPage: safePage < totalPages,
          hasPrevPage: safePage > 1,
        },
      },
    });
  } catch (error) {
    console.error("getDriverProfileHistory error:", error);

    return res.status(500).json({
      success: false,
      message: "Failed to fetch driver profile history",
      error: error.message,
    });
  }
};

export const correctDriverSalePaymentMode = async (req, res) => {
  const connection = await db.getConnection();

  try {
    const userId = Number(req.user?.id);
    const role = String(req.user?.role || "").toUpperCase().replace(/\s+/g, "_");
    const requestedMethod = String(req.body?.payment_method || "").toUpperCase();
    const allowedMethods = ["CASH", "UPI", "ONLINE", "CREDIT"];

    if (!userId || !["DRIVER", "DELIVERY_AGENT"].includes(role)) {
      return res.status(403).json({ success: false, message: "Only delivery agents can correct payment mode" });
    }

    if (!allowedMethods.includes(requestedMethod)) {
      return res.status(400).json({
        success: false,
        message: "payment_method must be CASH, UPI, ONLINE, or CREDIT",
      });
    }

    const [driverRows] = await connection.execute(
      `SELECT id, agency_id FROM drivers WHERE user_id = ? LIMIT 1`,
      [userId],
    );
    const driver = driverRows[0];
    const agencyId = Number(driver?.agency_id || req.user?.agency_id || 1);
    const requestedDriverId = await resolveDriverId(req.params.driverId, connection);
    if (!driver || requestedDriverId !== Number(driver.id)) {
      return res.status(403).json({ success: false, message: "You can only correct your own deliveries" });
    }

    const saleId = Number(req.params.saleId);
    if (!saleId || !Number.isInteger(saleId)) {
      return res.status(400).json({ success: false, message: "A valid saleId is required" });
    }

    await connection.beginTransaction();

    const [saleRows] = await connection.execute(
      `SELECT id, driver_id, agency_id, status, payment_method, total_amount,
              transportation_charge, transportation_charge_tax, created_at, delivered_at
       FROM sales WHERE id = ? AND driver_id = ? AND agency_id = ? FOR UPDATE`,
      [saleId, driver.id, agencyId],
    );
    const sale = saleRows[0];
    if (!sale || sale.status !== "DELIVERED") {
      await connection.rollback();
      return res.status(404).json({ success: false, message: "Delivered sale not found" });
    }

    if (String(sale.payment_method || "").toUpperCase() === requestedMethod) {
      await connection.rollback();
      return res.status(200).json({
        success: true,
        message: "Payment mode is already set to the selected method",
        data: { saleId, paymentMethod: requestedMethod },
      });
    }

    const [settlementRows] = await connection.execute(
      `SELECT id, status, created_at FROM settlement_history
       WHERE sale_id = ? AND driver_id = ? FOR UPDATE`,
      [saleId, driver.id],
    );
    if (settlementRows.some((row) => ["PENDING", "SETTLED", "APPROVED"].includes(String(row.status || "").toUpperCase()))) {
      await connection.rollback();
      return res.status(409).json({
        success: false,
        message: "This delivery's collection has already been submitted or settled, so its payment mode cannot be corrected.",
      });
    }

    const [paymentRows] = await connection.execute(
      `SELECT id, amount FROM payments
       WHERE sale_id = ? AND type = 'DRIVER' FOR UPDATE`,
      [saleId],
    );

    const [saleItemRows] = await connection.execute(
      `SELECT
         COALESCE(SUM(
           COALESCE(NULLIF(si.price, 0), p.price, 0) *
           COALESCE(NULLIF(si.delivered_qty, 0), si.quantity, 0)
         ), 0) AS cylinder_amount,
         COALESCE(MAX(p.type), 'DOMESTIC') AS product_type
       FROM sales_items si
       LEFT JOIN products p ON p.id = si.product_id
       WHERE si.sale_id = ?`,
      [saleId],
    );

    const cylinderAmount = Number(saleItemRows[0]?.cylinder_amount || 0);
    const transportationCharge = Number(sale.transportation_charge || 0);
    const taxRate = saleItemRows[0]?.product_type === "COMMERCIAL" ? 0.18 : 0.05;
    const transportationChargeTax = Math.round(transportationCharge * taxRate * 100) / 100;
    const correctedTotal = cylinderAmount + transportationCharge + transportationChargeTax;

    const isCredit = requestedMethod === "CREDIT";
    const paymentRecordMethod = requestedMethod === "ONLINE"
      ? "CARD"
      : isCredit
        ? null
        : requestedMethod;

    await connection.execute(
      `UPDATE sales
       SET payment_method = ?,
           transportation_cash = 0,
           total_amount = ?,
           transportation_charge_tax = ?,
           amount_received = ?,
           pending_amount = ?,
           credit_status = ?
       WHERE id = ? AND driver_id = ?`,
      [
        requestedMethod,
        correctedTotal,
        transportationChargeTax,
        isCredit ? 0 : correctedTotal,
        isCredit ? correctedTotal : 0,
        isCredit ? "PENDING" : "PAID",
        saleId,
        driver.id,
      ],
    );

    let primaryPaymentId = paymentRows[0]?.id || null;
    if (paymentRows.length) {
      await connection.execute(
        `UPDATE payments SET method = ?, status = ?, amount = CASE WHEN id = ? THEN ? ELSE 0 END
         WHERE sale_id = ? AND type = 'DRIVER'`,
        [paymentRecordMethod, isCredit ? "PENDING" : "SUCCESS", primaryPaymentId, correctedTotal, saleId],
      );
    } else {
      const [paymentResult] = await connection.execute(
        `INSERT INTO payments (agency_id, sale_id, amount, method, status, type)
         VALUES (?, ?, ?, ?, ?, 'DRIVER')`,
        [agencyId, saleId, correctedTotal, paymentRecordMethod, isCredit ? "PENDING" : "SUCCESS"],
      );
      primaryPaymentId = paymentResult.insertId;
    }

    if (["CASH", "UPI"].includes(requestedMethod)) {
      const assignedRows = settlementRows.filter(
        (row) => String(row.status || "").toUpperCase() === "ASSIGNED",
      );
      if (assignedRows.length) {
        const retainedRow = assignedRows[0];
        await connection.execute(
          `UPDATE settlement_history
           SET payment_id = ?, method = ?, amount = ?
           WHERE id = ?`,
          [primaryPaymentId, requestedMethod, correctedTotal, retainedRow.id],
        );
        await connection.execute(
          `DELETE FROM settlement_history
           WHERE sale_id = ? AND driver_id = ? AND status = 'ASSIGNED' AND id <> ?`,
          [saleId, driver.id, retainedRow.id],
        );
      } else {
        await connection.execute(
          `INSERT INTO settlement_history
            (agency_id, driver_id, sale_id, payment_id, method, amount, status, created_at)
           VALUES (?, ?, ?, ?, ?, ?, 'ASSIGNED', COALESCE(?, ?, NOW()))`,
          [
            agencyId,
            driver.id,
            saleId,
            primaryPaymentId,
            requestedMethod,
            correctedTotal,
            sale.delivered_at,
            sale.created_at,
          ],
        );
      }
    } else {
      await connection.execute(
        `DELETE FROM settlement_history
         WHERE sale_id = ? AND driver_id = ? AND status = 'ASSIGNED'`,
        [saleId, driver.id],
      );
    }

    await connection.commit();
    return res.status(200).json({
      success: true,
      message: "Payment mode corrected successfully",
      data: { saleId, paymentMethod: requestedMethod, amount: correctedTotal },
    });
  } catch (error) {
    await connection.rollback();
    console.error("correctDriverSalePaymentMode error:", error);
    return res.status(500).json({
      success: false,
      message: "Failed to correct payment mode",
      error: error.message,
    });
  } finally {
    connection.release();
  }
};

export const searchProductsForDriverApp = async (req, res) => {
  try {
    const agencyId = Number(req.user?.agency_id || 1);
    const { type, search = "" } = req.query;

    const searchText = String(search).trim();

    const params = [
      agencyId,
      ...getAgencyProductFilterParams(agencyId),
      `%${searchText}%`,
    ];
    let typeFilter = "";

    if (type && ["DOMESTIC", "COMMERCIAL"].includes(String(type))) {
      typeFilter = "AND p.type = ?";
      params.push(String(type));
    }

    const [rows] = await db.execute(
      `
      SELECT
        p.id,
        p.name,
        p.type,
        p.price,
        c.name AS category_name,
        COALESCE((SELECT SUM(s.quantity) FROM stock s WHERE s.product_id = p.id AND s.agency_id = ?), 0) AS stock_quantity
      FROM products p
      LEFT JOIN categories c ON c.id = p.category_id
      WHERE ${getAgencyProductSqlFilter("p")}
        AND p.name LIKE ?
        ${typeFilter}
      ORDER BY p.name ASC
      LIMIT 20
      `,
      params,
    );

    return res.status(200).json({
      success: true,
      message: "Products fetched successfully",
      data: rows.map((item) => ({
        id: Number(item.id),
        name: item.name,
        type: item.type,
        price: Number(item.price || 0),
        categoryName: item.category_name || "",
        stock: Number(item.stock_quantity || 0),
        inStock: Number(item.stock_quantity || 0) > 0,
      })),
    });
  } catch (error) {
    console.error("searchProductsForDriverApp error:", error);

    return res.status(500).json({
      success: false,
      message: "Failed to fetch products",
      error: error.message,
    });
  }
};

export const getAllocatedCylinders = async (req, res) => {
  try {
    const driverId = await resolveDriverId(req.params.driverId);

    if (!driverId) {
      return res.status(400).json({
        success: false,
        message: "Valid driverId is required",
      });
    }

    const [rows] = await db.execute(
      `
      SELECT
        asi.id AS allocation_sales_item_id,
        asi.sale_id AS allocation_sale_id,
        COALESCE(asi.batch_no, CONCAT('B-', asi.sale_id)) AS batch_no,
        COALESCE(a.assigned_at, a.created_at) AS allocated_at,

        p.id AS product_id,
        p.name AS product_name,
        p.type AS product_type,

        COALESCE(asi.quantity, 0) AS total_allocated,

        COALESCE(delivered_data.delivered_qty, 0) AS delivered_qty,
        COALESCE(return_data.return_qty, 0) AS return_qty,
        COALESCE(return_data.defective_qty, 0) AS defective_qty

      FROM sales_items asi
      INNER JOIN sales a
        ON a.id = asi.sale_id
      INNER JOIN products p
        ON p.id = asi.product_id

      LEFT JOIN (
        SELECT
          child.allocation_sales_item_id,
          SUM(COALESCE(child.delivered_qty, child.quantity, 0)) AS delivered_qty
        FROM sales_items child
        INNER JOIN sales cs
          ON cs.id = child.sale_id
        WHERE child.allocation_sales_item_id IS NOT NULL
          AND cs.status = 'DELIVERED'
        GROUP BY child.allocation_sales_item_id
      ) delivered_data
        ON delivered_data.allocation_sales_item_id = asi.id

      LEFT JOIN (
        SELECT
          st.allocation_sales_item_id,
          SUM(CASE WHEN st.is_defective = 0 THEN COALESCE(st.quantity, 0) ELSE 0 END) AS return_qty,
          SUM(CASE WHEN st.is_defective = 1 THEN COALESCE(st.quantity, 0) ELSE 0 END) AS defective_qty
        FROM stock_transactions st
        WHERE st.stock_from = 'driver'
          AND st.type = 'PURCHASE_RETURN'
          AND st.isApproved IN (0, 1)
          AND st.allocation_sales_item_id IS NOT NULL
        GROUP BY st.allocation_sales_item_id
      ) return_data
        ON return_data.allocation_sales_item_id = asi.id

      WHERE a.driver_id = ?
        AND a.status = 'ASSIGNED'
        AND asi.allocation_sales_item_id IS NULL

      ORDER BY COALESCE(a.assigned_at, a.created_at) DESC, asi.id DESC
      `,
      [driverId],
    );

    const today = getTodayIsoDate();

    const items = rows.map((row) => {
      const totalAllocated = toNumber(row.total_allocated);
      const delivered = toNumber(row.delivered_qty);
      const returned = toNumber(row.return_qty);
      const defective = toNumber(row.defective_qty);
      const pending = Math.max(
        totalAllocated - delivered - returned - defective,
        0,
      );

      // Batches handed over on an earlier day are still open: they were carried
      // forward instead of blocking today's allocation.
      const allocatedDate = toIsoDateString(row.allocated_at);
      const isCarryForward = Boolean(allocatedDate && allocatedDate < today);

      return {
        id: Number(row.allocation_sales_item_id),
        saleItemId: Number(row.allocation_sales_item_id),
        saleId: Number(row.allocation_sale_id),

        allocationSaleId: Number(row.allocation_sale_id),
        allocationSalesItemId: Number(row.allocation_sales_item_id),
        batchNo: row.batch_no,

        productId: Number(row.product_id),
        productName: row.product_name,
        productType: row.product_type,
        size: getProductSizeFromName(row.product_name),

        totalAllocated,
        delivered,
        returned,
        defective,
        pending,

        allocatedDate,
        isCarryForward,

        lastAllocatedAt: row.allocated_at,
        latestSaleId: Number(row.allocation_sale_id),
      };
    });

    const summary = items.reduce(
      (acc, item) => {
        acc.totalAllocated += item.totalAllocated;
        acc.delivered += item.delivered;
        acc.returned += item.returned;
        acc.defective += item.defective;
        acc.pending += item.pending;

        if (item.isCarryForward) {
          acc.carriedForward += item.pending;
        } else {
          acc.allocatedToday += item.totalAllocated;
        }

        return acc;
      },
      {
        totalAllocated: 0,
        delivered: 0,
        returned: 0,
        defective: 0,
        pending: 0,
        carriedForward: 0,
        allocatedToday: 0,
      },
    );

    return res.status(200).json({
      success: true,
      message: "Allocated cylinders fetched successfully",
      data: {
        summary,
        items,
      },
    });
  } catch (error) {
    console.error("getAllocatedCylinders error:", error);
    return res.status(500).json({
      success: false,
      message: "Failed to fetch allocated cylinders",
      error: error.message,
    });
  }
};

export const getDriverDeliveryDetails = async (req, res) => {
  try {
    const { saleId } = req.params;

    if (!saleId) {
      return res.status(400).json({
        success: false,
        message: "saleId is required",
      });
    }

    const [rows] = await db.execute(
      `
      SELECT
        s.id AS sale_id,
        s.status AS sale_status,
        s.total_amount,
        s.transportation_charge,
        s.transportation_charge_tax,
        s.payment_method,
        s.created_at,
        s.delivered_at,

        u.name AS customer_name,
        u.phone AS customer_phone,
        u.customer_type AS customer_type,

        a.address,

        p.name AS product_name,
        p.type AS product_type,
        p.price AS product_price,

        si.quantity,
        si.delivered_qty,
        si.empty_cylinder_qty,
        si.empty_cylinder_status,
        si.defective_qty,
        si.price AS item_price,

        (
          SELECT GROUP_CONCAT(DISTINCT pay.method SEPARATOR ', ')
          FROM payments pay
          WHERE pay.sale_id = s.id
        ) AS payment_method_used,
        (
          SELECT SUM(pay.amount)
          FROM payments pay
          WHERE pay.sale_id = s.id AND pay.status = 'SUCCESS'
        ) AS payment_amount,
        CASE
          WHEN s.payment_method = 'CREDIT' THEN 'PENDING'
          WHEN EXISTS (SELECT 1 FROM payments pay WHERE pay.sale_id = s.id AND pay.status = 'SUCCESS') THEN 'SUCCESS'
          ELSE 'PENDING'
        END AS payment_status

      FROM sales s
      LEFT JOIN users u ON u.id = s.customer_id
      LEFT JOIN addresses a ON a.id = s.address_id
      LEFT JOIN sales_items si ON si.sale_id = s.id
      LEFT JOIN products p ON p.id = si.product_id
      WHERE s.id = ?
      LIMIT 1
      `,
      [saleId],
    );

    if (!rows.length) {
      return res.status(404).json({
        success: false,
        message: "Delivery not found",
      });
    }

    const row = rows[0];

    return res.status(200).json({
      success: true,
      message: "Delivery details fetched successfully",
      data: {
        saleId: row.sale_id,
        status: row.sale_status,
        deliveredAt: row.delivered_at,
        createdAt: row.created_at,

        customer: {
          name: row.customer_name || "N/A",
          phone: row.customer_phone || "N/A",
          address: row.address || "N/A",
          customerType: normalizeCustomerType(row.customer_type),
          canReturnCylinder: canCustomerReturnCylinder(row.customer_type),
        },

        sales: {
          cylinderType:
            row.product_type === "COMMERCIAL" ? "Commercial" : "Domestic",
          productName: row.product_name || "N/A",
          quantity: Number(row.quantity || 0),
          deliveredQty: Number(row.delivered_qty || 0),
          unitPrice: Number(row.item_price || row.product_price || 0),
          total: Number(row.total_amount || 0),
          transportationCharge: Number(row.transportation_charge || 0),
          transportationChargeTax: Number(row.transportation_charge_tax || 0),
        },

        returnCylinder: {
          emptyCollected:
            Number(row.empty_cylinder_qty || 0) > 0 ? "Yes" : "No",
          emptyCount: Number(row.empty_cylinder_qty || 0),
          emptyStatus: row.empty_cylinder_status || "PENDING",
          defectiveQty: Number(row.defective_qty || 0),
        },

        payment: {
          method: row.payment_method_used || row.payment_method || "N/A",
          amount: Number(row.payment_amount || row.total_amount || 0),
          status: row.payment_status || "PENDING",
        },
      },
    });
  } catch (error) {
    console.error("getDriverDeliveryDetails error:", error);

    return res.status(500).json({
      success: false,
      message: "Failed to fetch delivery details",
      error: error.message,
    });
  }
};

export const createInHandRequest = async (req, res) => {
  const connection = await db.getConnection();

  try {
    const {
      driver_id,
      product_id,
      quantity,
      reason = "",
      is_defective = 0,

      allocation_sale_id = null,
      allocation_sales_item_id = null,
      batch_no = null,

      items = [],
    } = req.body;

    const numericDriverId = await resolveDriverId(driver_id);

    if (!numericDriverId) {
      return res.status(400).json({
        success: false,
        message: "valid driver_id is required",
      });
    }

    const normalizedItems =
      Array.isArray(items) && items.length
        ? items
        : [
            {
              product_id,
              quantity,
              allocation_sale_id,
              allocation_sales_item_id,
              batch_no,
            },
          ];

    const validItems = normalizedItems.filter(
      (item) => Number(item.product_id) && Number(item.quantity) > 0,
    );

    if (!validItems.length) {
      return res.status(400).json({
        success: false,
        message: "At least one valid item is required",
      });
    }

    let driverAgencyId = req.user?.agency_id;
    if (!driverAgencyId && numericDriverId) {
      const [driverRows] = await connection.execute(
        `SELECT d.agency_id AS driver_agency_id, u.agency_id AS user_agency_id
         FROM drivers d
         LEFT JOIN users u ON u.id = d.user_id
         WHERE d.id = ?
         LIMIT 1`,
        [numericDriverId],
      );
      driverAgencyId =
        driverRows[0]?.driver_agency_id || driverRows[0]?.user_agency_id;
    }
    const effectiveAgencyId = driverAgencyId || 1;

    await connection.beginTransaction();

    for (const item of validItems) {
      const numericProductId = Number(item.product_id);
      const numericQuantity = Number(item.quantity);
      const allocationSalesItemId = item.allocation_sales_item_id
        ? Number(item.allocation_sales_item_id)
        : null;
      const allocationSaleId = item.allocation_sale_id
        ? Number(item.allocation_sale_id)
        : null;

      if (allocationSalesItemId) {
        const [batchRows] = await connection.execute(
          `
          SELECT
            asi.id AS allocation_sales_item_id,
            asi.sale_id AS allocation_sale_id,
            COALESCE(asi.batch_no, CONCAT('B-', asi.sale_id)) AS batch_no,
            asi.product_id,
            COALESCE(asi.quantity, 0) AS total_allocated,

            COALESCE(delivered_data.delivered_qty, 0) AS delivered_qty,
            COALESCE(return_data.return_qty, 0) AS return_qty,
            COALESCE(return_data.defective_qty, 0) AS defective_qty

          FROM sales_items asi
          INNER JOIN sales a
            ON a.id = asi.sale_id

          LEFT JOIN (
            SELECT
              child.allocation_sales_item_id,
              SUM(COALESCE(child.delivered_qty, child.quantity, 0)) AS delivered_qty
            FROM sales_items child
            INNER JOIN sales cs
              ON cs.id = child.sale_id
            WHERE child.allocation_sales_item_id IS NOT NULL
              AND cs.status = 'DELIVERED'
            GROUP BY child.allocation_sales_item_id
          ) delivered_data
            ON delivered_data.allocation_sales_item_id = asi.id

          LEFT JOIN (
            SELECT
              st.allocation_sales_item_id,
              SUM(CASE WHEN st.is_defective = 0 THEN COALESCE(st.quantity, 0) ELSE 0 END) AS return_qty,
              SUM(CASE WHEN st.is_defective = 1 THEN COALESCE(st.quantity, 0) ELSE 0 END) AS defective_qty
            FROM stock_transactions st
            WHERE st.stock_from = 'driver'
              AND st.type = 'PURCHASE_RETURN'
              AND st.isApproved IN (0, 1)
              AND st.allocation_sales_item_id IS NOT NULL
            GROUP BY st.allocation_sales_item_id
          ) return_data
            ON return_data.allocation_sales_item_id = asi.id

          WHERE asi.id = ?
            AND a.driver_id = ?
            AND asi.product_id = ?
          LIMIT 1
          FOR UPDATE
          `,
          [allocationSalesItemId, numericDriverId, numericProductId],
        );

        if (!batchRows.length) {
          await connection.rollback();
          return res.status(404).json({
            success: false,
            message: "Selected batch item not found",
          });
        }

        const batch = batchRows[0];

        const available =
          toNumber(batch.total_allocated) -
          toNumber(batch.delivered_qty) -
          toNumber(batch.return_qty) -
          toNumber(batch.defective_qty);

        if (numericQuantity > available) {
          await connection.rollback();
          return res.status(400).json({
            success: false,
            message: `Only ${available} cylinder(s) available for request in this batch`,
          });
        }
      }

      await connection.execute(
        `
        INSERT INTO stock_transactions
        (
          agency_id,
          product_id,
          stock_area_id,
          type,
          quantity,
          isApproved,
          reference_id,
          created_by,
          driver_id,
          stock_from,
          is_defective,
          batch_no,
          allocation_sale_id,
          allocation_sales_item_id
        )
        VALUES (?, ?, NULL, 'PURCHASE_RETURN', ?, 0, ?, ?, ?, 'driver', ?, ?, ?, ?)
        `,
        [
          effectiveAgencyId,
          numericProductId,
          numericQuantity,
          allocationSaleId || Date.now(),
          req.user?.id || null,
          numericDriverId,
          Number(is_defective) === 1 ? 1 : 0,
          item.batch_no ||
            (allocationSaleId ? getBatchNo(allocationSaleId) : null),
          allocationSaleId,
          allocationSalesItemId,
        ],
      );
    }

    await connection.commit();

    return res.status(201).json({
      success: true,
      message:
        Number(is_defective) === 1
          ? "Defective request sent for approval"
          : "Return request sent for approval",
    });
  } catch (error) {
    await connection.rollback();

    console.error("createInHandRequest error:", error);

    return res.status(500).json({
      success: false,
      message: "Failed to create in-hand request",
      error: error.message,
    });
  } finally {
    connection.release();
  }
};

export const getAllocatedBatchDetail = async (req, res) => {
  try {
    const driverId = await resolveDriverId(req.params.driverId);
    const allocationSalesItemId = Number(req.params.allocationSalesItemId);

    if (!driverId || !allocationSalesItemId) {
      return res.status(400).json({
        success: false,
        message: "driverId and allocationSalesItemId are required",
      });
    }

    const [rows] = await db.execute(
      `
      SELECT
        asi.id AS allocation_sales_item_id,
        asi.sale_id AS allocation_sale_id,
        COALESCE(asi.batch_no, CONCAT('B-', asi.sale_id)) AS batch_no,
        COALESCE(a.assigned_at, a.created_at) AS allocated_at,

        p.id AS product_id,
        p.name AS product_name,
        p.type AS product_type,

        COALESCE(asi.quantity, 0) AS total_allocated,
        COALESCE(delivered_data.delivered_qty, 0) AS delivered_qty,
        COALESCE(return_data.return_qty, 0) AS return_qty,
        COALESCE(return_data.defective_qty, 0) AS defective_qty

      FROM sales_items asi
      INNER JOIN sales a
        ON a.id = asi.sale_id
      INNER JOIN products p
        ON p.id = asi.product_id

      LEFT JOIN (
        SELECT
          child.allocation_sales_item_id,
          SUM(COALESCE(child.delivered_qty, child.quantity, 0)) AS delivered_qty
        FROM sales_items child
        INNER JOIN sales cs
          ON cs.id = child.sale_id
        WHERE child.allocation_sales_item_id IS NOT NULL
          AND cs.status = 'DELIVERED'
        GROUP BY child.allocation_sales_item_id
      ) delivered_data
        ON delivered_data.allocation_sales_item_id = asi.id

      LEFT JOIN (
        SELECT
          st.allocation_sales_item_id,
          SUM(CASE WHEN st.is_defective = 0 THEN COALESCE(st.quantity, 0) ELSE 0 END) AS return_qty,
          SUM(CASE WHEN st.is_defective = 1 THEN COALESCE(st.quantity, 0) ELSE 0 END) AS defective_qty
        FROM stock_transactions st
        WHERE st.stock_from = 'driver'
          AND st.type = 'PURCHASE_RETURN'
          AND st.isApproved IN (0, 1)
          AND st.allocation_sales_item_id IS NOT NULL
        GROUP BY st.allocation_sales_item_id
      ) return_data
        ON return_data.allocation_sales_item_id = asi.id

      WHERE a.driver_id = ?
        AND asi.id = ?
        AND asi.allocation_sales_item_id IS NULL
      LIMIT 1
      `,
      [driverId, allocationSalesItemId],
    );

    if (!rows.length) {
      return res.status(404).json({
        success: false,
        message: "Batch not found",
      });
    }

    const row = rows[0];

    const totalAllocated = toNumber(row.total_allocated);
    const delivered = toNumber(row.delivered_qty);
    const returned = toNumber(row.return_qty);
    const defective = toNumber(row.defective_qty);
    const pending = Math.max(
      totalAllocated - delivered - returned - defective,
      0,
    );

    return res.status(200).json({
      success: true,
      message: "Batch detail fetched successfully",
      data: {
        allocationSaleId: Number(row.allocation_sale_id),
        allocationSalesItemId: Number(row.allocation_sales_item_id),
        batchNo: row.batch_no,

        productId: Number(row.product_id),
        productName: row.product_name,
        productType: row.product_type,
        size: getProductSizeFromName(row.product_name),

        totalAllocated,
        delivered,
        returned,
        defective,
        pending,

        allocatedAt: row.allocated_at,

        returnItems: [
          {
            productId: Number(row.product_id),
            productName: row.product_name,
            productType: row.product_type,
            size: getProductSizeFromName(row.product_name),
            maxQuantity: pending,
          },
        ],
      },
    });
  } catch (error) {
    console.error("getAllocatedBatchDetail error:", error);
    return res.status(500).json({
      success: false,
      message: "Failed to fetch batch detail",
      error: error.message,
    });
  }
};

export const getAvailableBatchesForDriver = async (req, res) => {
  try {
    const driverId = await resolveDriverId(req.params.driverId);
    const { product_id } = req.query;

    if (!driverId) {
      return res.status(400).json({
        success: false,
        message: "Valid driverId is required",
      });
    }

    const productFilter = product_id ? "AND asi.product_id = ?" : "";
    const params = product_id ? [driverId, Number(product_id)] : [driverId];

    const [rows] = await db.execute(
      `
      SELECT
        asi.id AS allocation_sales_item_id,
        asi.sale_id AS allocation_sale_id,
        COALESCE(asi.batch_no, CONCAT('B-', asi.sale_id)) AS batch_no,
        COALESCE(a.assigned_at, a.created_at) AS allocated_at,

        p.id AS product_id,
        p.name AS product_name,
        p.type AS product_type,
        p.price AS product_price,

        COALESCE(asi.quantity, 0) AS total_allocated,
        COALESCE(delivered_data.delivered_qty, 0) AS delivered_qty,
        COALESCE(return_data.return_qty, 0) AS return_qty,
        COALESCE(return_data.defective_qty, 0) AS defective_qty

      FROM sales_items asi
      INNER JOIN sales a
        ON a.id = asi.sale_id
      INNER JOIN products p
        ON p.id = asi.product_id

      LEFT JOIN (
        SELECT
          child.allocation_sales_item_id,
          SUM(COALESCE(child.delivered_qty, child.quantity, 0)) AS delivered_qty
        FROM sales_items child
        INNER JOIN sales cs
          ON cs.id = child.sale_id
        WHERE child.allocation_sales_item_id IS NOT NULL
          AND cs.status = 'DELIVERED'
        GROUP BY child.allocation_sales_item_id
      ) delivered_data
        ON delivered_data.allocation_sales_item_id = asi.id

      LEFT JOIN (
        SELECT
          st.allocation_sales_item_id,
          SUM(CASE WHEN st.is_defective = 0 THEN COALESCE(st.quantity, 0) ELSE 0 END) AS return_qty,
          SUM(CASE WHEN st.is_defective = 1 THEN COALESCE(st.quantity, 0) ELSE 0 END) AS defective_qty
        FROM stock_transactions st
        WHERE st.stock_from = 'driver'
          AND st.type = 'PURCHASE_RETURN'
          AND st.isApproved IN (0, 1)
          AND st.allocation_sales_item_id IS NOT NULL
        GROUP BY st.allocation_sales_item_id
      ) return_data
        ON return_data.allocation_sales_item_id = asi.id

      WHERE a.driver_id = ?
        AND a.status = 'ASSIGNED'
        AND asi.allocation_sales_item_id IS NULL
        ${productFilter}

      ORDER BY COALESCE(a.assigned_at, a.created_at) DESC, asi.id DESC
      `,
      params,
    );

    const batches = rows
      .map((row) => {
        const totalAllocated = toNumber(row.total_allocated);
        const delivered = toNumber(row.delivered_qty);
        const returned = toNumber(row.return_qty);
        const defective = toNumber(row.defective_qty);
        const pending = Math.max(
          totalAllocated - delivered - returned - defective,
          0,
        );

        return {
          allocationSaleId: Number(row.allocation_sale_id),
          allocationSalesItemId: Number(row.allocation_sales_item_id),
          batchNo: row.batch_no,

          productId: Number(row.product_id),
          productName: row.product_name,
          productType: row.product_type,
          productPrice: Number(row.product_price || 0),
          size: getProductSizeFromName(row.product_name),

          totalAllocated,
          delivered,
          returned,
          defective,
          pending,

          allocatedAt: row.allocated_at,
        };
      })
      .filter((item) => item.pending > 0);

    return res.status(200).json({
      success: true,
      message: "Available batches fetched successfully",
      data: batches,
    });
  } catch (error) {
    console.error("getAvailableBatchesForDriver error:", error);
    return res.status(500).json({
      success: false,
      message: "Failed to fetch available batches",
      error: error.message,
    });
  }
};

export const findBookingCustomer = async (req, res) => {
  try {
    const { phone } = req.query;

    if (!phone || !String(phone).trim()) {
      return res.status(400).json({
        success: false,
        message: "phone is required",
      });
    }

    const agencyId = await resolveDriverAgencyId(req.user);

    if (!agencyId) {
      return res.status(403).json({
        success: false,
        message: "Driver agency could not be determined. Please log in again.",
      });
    }

    const searchValue = String(phone).trim();

    const [rows] = await db.execute(
      `
      SELECT
        u.id,
        u.name,
        u.phone,
        u.customer_type,
        a.id AS address_id,
        a.address
      FROM users u
      LEFT JOIN addresses a ON a.user_id = u.id
      WHERE u.role = 'CUSTOMER'
        AND u.agency_id = ?
        AND u.phone = ?
      ORDER BY a.is_default DESC, a.id DESC
      LIMIT 1
      `,
      [agencyId, searchValue],
    );

    if (!rows.length) {
      return res.status(200).json({
        success: true,
        message: "New customer",
        data: {
          exists: false,
          customer: null,
        },
      });
    }

    const bookingCustomerType = normalizeCustomerType(rows[0].customer_type);

    return res.status(200).json({
      success: true,
      message: "Customer found",
      data: {
        exists: true,
        customer: {
          id: Number(rows[0].id),
          name: rows[0].name,
          phone: rows[0].phone,
          customerType: bookingCustomerType,
          customer_type: bookingCustomerType,
          canReturnCylinder: canCustomerReturnCylinder(bookingCustomerType),
          addressId: rows[0].address_id ? Number(rows[0].address_id) : null,
          address: rows[0].address || "",
        },
      },
    });
  } catch (error) {
    console.error("findBookingCustomer error:", error);
    return res.status(500).json({
      success: false,
      message: "Failed to find customer",
      error: error.message,
    });
  }
};

export const createBookingCustomer = async (req, res) => {
  const connection = await db.getConnection();

  try {
    const { name, phone, address, geo_location_tag } = req.body;

    if (!name || !String(name).trim()) {
      return res.status(400).json({
        success: false,
        message: "Customer name is required",
      });
    }

    if (!phone || !String(phone).trim()) {
      return res.status(400).json({
        success: false,
        message: "Phone number is required",
      });
    }

    if (!address || !String(address).trim()) {
      return res.status(400).json({
        success: false,
        message: "Address is required",
      });
    }

    const agencyId = await resolveDriverAgencyId(req.user, connection);
    if (!agencyId) {
      connection.release();
      return res.status(403).json({
        success: false,
        message: "Driver agency could not be determined. Please log in again.",
      });
    }

    await connection.beginTransaction();

    const [existingRows] = await connection.execute(
      `
      SELECT id, name, phone, customer_type
      FROM users
      WHERE phone = ?
        AND role = 'CUSTOMER'
        AND agency_id = ?
      LIMIT 1
      `,
      [String(phone).trim(), agencyId],
    );

    if (existingRows.length) {
      const [addressRows] = await connection.execute(
        `
        SELECT id, address
        FROM addresses
        WHERE user_id = ?
        ORDER BY is_default DESC, id DESC
        LIMIT 1
        `,
        [existingRows[0].id],
      );

      await connection.commit();

      const existingType = normalizeCustomerType(existingRows[0].customer_type);

      return res.status(200).json({
        success: true,
        message: "Customer already exists",
        data: {
          customer: {
            id: Number(existingRows[0].id),
            name: existingRows[0].name,
            phone: existingRows[0].phone,
            customerType: existingType,
            customer_type: existingType,
            canReturnCylinder: canCustomerReturnCylinder(existingType),
            addressId: addressRows[0]?.id ? Number(addressRows[0].id) : null,
            address: addressRows[0]?.address || "",
          },
        },
      });
    }

    const [userResult] = await connection.execute(
      `
      INSERT INTO users
      (
        agency_id,
        name,
        phone,
        role,
        customer_type,
        status,
        created_at
      )
      VALUES (?, ?, ?, 'CUSTOMER', ?, 'ACTIVE', NOW())
      `,
      [agencyId || null, String(name).trim(), String(phone).trim(), CUSTOMER_TYPE.NEW],
    );

    const customerId = userResult.insertId;

    const finalAddress = geo_location_tag
      ? `${String(address).trim()} | Geo: ${String(geo_location_tag).trim()}`
      : String(address).trim();

    const [addressResult] = await connection.execute(
      `
      INSERT INTO addresses
      (
        user_id,
        address,
        is_default,
        created_at
      )
      VALUES (?, ?, 1, NOW())
      `,
      [customerId, finalAddress],
    );

    await connection.commit();

    return res.status(201).json({
      success: true,
      message: "Customer created successfully",
      data: {
        customer: {
          id: Number(customerId),
          name: String(name).trim(),
          phone: String(phone).trim(),
          customerType: CUSTOMER_TYPE.NEW,
          customer_type: CUSTOMER_TYPE.NEW,
          canReturnCylinder: false,
          addressId: Number(addressResult.insertId),
          address: finalAddress,
        },
      },
    });
  } catch (error) {
    await connection.rollback();
    console.error("createBookingCustomer error:", error);

    return res.status(500).json({
      success: false,
      message: "Failed to create customer",
      error: error.message,
    });
  } finally {
    connection.release();
  }
};

export const createDriverBooking = async (req, res) => {
  const connection = await db.getConnection();

  try {
    const { driver_id, customer_id, address_id, items = [] } = req.body;

    const numericDriverId = await resolveDriverId(driver_id);
    const numericCustomerId = Number(customer_id);
    const numericAddressId = Number(address_id);

    if (!numericDriverId || !numericCustomerId || !numericAddressId) {
      return res.status(400).json({
        success: false,
        message: "valid driver_id, customer_id and address_id are required",
      });
    }

    const validItems = Array.isArray(items)
      ? items.filter(
          (item) => Number(item.product_id) && Number(item.quantity) > 0,
        )
      : [];

    if (!validItems.length) {
      return res.status(400).json({
        success: false,
        message: "At least one product quantity is required",
      });
    }

    await connection.beginTransaction();

    const productIds = validItems.map((item) => Number(item.product_id));
    const placeholders = productIds.map(() => "?").join(",");

    const [productRows] = await connection.execute(
      `
      SELECT id, name, type, price
      FROM products
      WHERE id IN (${placeholders})
        AND type = 'COMMERCIAL'
      `,
      productIds,
    );

    if (productRows.length !== productIds.length) {
      await connection.rollback();
      return res.status(400).json({
        success: false,
        message: "Only commercial products are allowed for booking",
      });
    }

    const productMap = new Map();
    productRows.forEach((item) => {
      productMap.set(Number(item.id), item);
    });

    let totalAmount = 0;

    validItems.forEach((item) => {
      const product = productMap.get(Number(item.product_id));
      totalAmount += Number(product.price || 0) * Number(item.quantity || 0);
    });

    const [driverUserRows] = await connection.execute(
      `SELECT d.user_id, u.agency_id FROM drivers d JOIN users u ON u.id = d.user_id WHERE d.id = ? LIMIT 1`,
      [numericDriverId],
    );
    const agencyId = req.user?.agency_id || driverUserRows[0]?.agency_id || 1;

    const [saleResult] = await connection.execute(
      `
      INSERT INTO sales
      (
        agency_id,
        customer_id,
        driver_id,
        total_amount,
        payment_method,
        status,
        address_id,
        sale_type,
        created_at,
        updated_at
      )
      VALUES (?, ?, ?, ?, NULL, 'PENDING', ?, 'BOOKING', NOW(), NOW())
      `,
      [agencyId, numericCustomerId, numericDriverId, totalAmount, numericAddressId],
    );

    const saleId = saleResult.insertId;

    for (const item of validItems) {
      const productId = Number(item.product_id);
      const quantity = Number(item.quantity || 0);
      const product = productMap.get(productId);
      const price = Number(product.price || 0) * quantity;

      const [salesItemResult] = await connection.execute(
        `
        INSERT INTO sales_items
        (
          agency_id,
          sale_id,
          product_id,
          quantity,
          price,
          status,
          delivered_qty,
          empty_cylinder_qty,
          empty_cylinder_status,
          defective_qty
        )
        VALUES (?, ?, ?, ?, ?, 'PENDING', 0, ?, 'PENDING', 0)
        `,
        [agencyId, saleId, productId, quantity, price, quantity],
      );

      await connection.execute(
        `
        INSERT INTO stock_transactions
        (
          agency_id,
          product_id,
          stock_area_id,
          type,
          quantity,
          isApproved,
          reference_id,
          driver_id,
          created_by,
          stock_from,
          is_defective,
          allocation_sale_id,
          allocation_sales_item_id
        )
        VALUES (?, ?, NULL, 'BOOKING_ADD', ?, 0, ?, ?, ?, 'godown', 0, ?, ?)
        `,
        [
          agencyId,
          productId,
          quantity,
          saleId,
          numericDriverId,
          req.user?.id || null,
          saleId,
          salesItemResult.insertId,
        ],
      );
    }

    await connection.commit();

    return res.status(201).json({
      success: true,
      message: "Booking created successfully",
      data: {
        saleId: Number(saleId),
        totalAmount,
      },
    });
  } catch (error) {
    await connection.rollback();
    console.error("createDriverBooking error:", error);

    return res.status(500).json({
      success: false,
      message: "Failed to create booking",
      error: error.message,
    });
  } finally {
    connection.release();
  }
};

export const getDriverBookings = async (req, res) => {
  try {
    const driverId = await resolveDriverId(req.params.driverId);

    if (!driverId) {
      return res.status(400).json({
        success: false,
        message: "Valid driverId is required",
      });
    }

    const [rows] = await db.execute(
      `
      SELECT
        s.id AS sale_id,
        s.status,
        s.total_amount,
        s.created_at,
        s.delivered_at,
        u.name AS customer_name,
        u.phone,
        a.address,
        COALESCE(SUM(si.quantity), 0) AS total_qty,
        COALESCE(MAX(p.type), 'COMMERCIAL') AS cylinder_type,
        GROUP_CONCAT(
          CONCAT(p.name, ' x ', si.quantity)
          ORDER BY p.name
          SEPARATOR ', '
        ) AS product_summary
      FROM sales s
      INNER JOIN users u ON u.id = s.customer_id
      LEFT JOIN addresses a ON a.id = s.address_id
      LEFT JOIN sales_items si ON si.sale_id = s.id
      LEFT JOIN products p ON p.id = si.product_id
      WHERE s.driver_id = ?
        AND s.sale_type = 'BOOKING'
      GROUP BY
        s.id,
        s.status,
        s.total_amount,
        s.created_at,
        s.delivered_at,
        u.name,
        u.phone,
        a.address
      ORDER BY s.created_at DESC, s.id DESC
      `,
      [driverId],
    );

    const items = rows.map((item) => ({
      saleId: Number(item.sale_id),
      customerName: item.customer_name || "Unknown Customer",
      phone: item.phone || "",
      address: item.address || "",
      status: item.status,
      totalAmount: Number(item.total_amount || 0),
      totalQty: Number(item.total_qty || 0),
      cylinderType: item.cylinder_type || "COMMERCIAL",
      productSummary: item.product_summary || "",
      createdAt: item.created_at,
      deliveredAt: item.delivered_at,
    }));

    return res.status(200).json({
      success: true,
      message: "Bookings fetched successfully",
      data: {
        total: items.length,
        items,
      },
    });
  } catch (error) {
    console.error("getDriverBookings error:", error);

    return res.status(500).json({
      success: false,
      message: "Failed to fetch bookings",
      error: error.message,
    });
  }
};

export const cancelDriverBooking = async (req, res) => {
  const connection = await db.getConnection();

  try {
    const saleId = Number(req.params.saleId);
    const driverId = await resolveDriverId(req.body.driver_id);

    if (!saleId) {
      return res.status(400).json({
        success: false,
        message: "saleId is required",
      });
    }

    if (!driverId) {
      return res.status(400).json({
        success: false,
        message: "valid driver_id is required",
      });
    }

    await connection.beginTransaction();

    const [saleRows] = await connection.execute(
      `
      SELECT id, status
      FROM sales
      WHERE id = ?
        AND driver_id = ?
        AND sale_type = 'BOOKING'
      FOR UPDATE
      `,
      [saleId, driverId],
    );

    if (!saleRows.length) {
      await connection.rollback();

      return res.status(404).json({
        success: false,
        message: "Booking not found",
      });
    }

    if (saleRows[0].status !== "PENDING") {
      await connection.rollback();

      return res.status(400).json({
        success: false,
        message: "Only pending bookings can be cancelled",
      });
    }

    await connection.execute(
      `
      UPDATE sales
      SET status = 'CANCELLED',
          updated_at = NOW()
      WHERE id = ?
      `,
      [saleId],
    );

    await connection.execute(
      `
      UPDATE sales_items
      SET status = 'CANCELLED'
      WHERE sale_id = ?
      `,
      [saleId],
    );

    await connection.commit();

    return res.status(200).json({
      success: true,
      message: "Booking cancelled successfully",
    });
  } catch (error) {
    await connection.rollback();
    console.error("cancelDriverBooking error:", error);

    return res.status(500).json({
      success: false,
      message: "Failed to cancel booking",
      error: error.message,
    });
  } finally {
    connection.release();
  }
};


// Req 6.1 & 6.2: Assigned complaints in Delivery Agent mobile app
export const getDriverAssignedComplaints = async (req, res) => {
  try {
    const agencyId = Number(req.user?.agency_id || 1);
    const numericDriverId = await resolveDriverId(req.params.driverId);

    if (!numericDriverId) {
      return res.status(400).json({ success: false, message: "Valid driverId is required" });
    }

    const [[driverRow]] = await db.query(
      `SELECT id, user_id FROM drivers WHERE id = ? AND agency_id = ? LIMIT 1`,
      [numericDriverId, agencyId]
    );
    if (!driverRow) {
      return res.status(404).json({ success: false, message: "Driver not found" });
    }

    const [rows] = await db.query(
      `
      SELECT
        cc.id,
        cc.customer_id,
        cc.issue_type,
        cc.description,
        cc.priority,
        cc.status,
        cc.accepted_at,
        cc.resolution_sale_id,
        cc.resolution_notes,
        cc.created_at,
        u.name AS customer_name,
        u.phone AS customer_phone,
        u.consumer_number,
        u.customer_type,
        (SELECT a.address FROM addresses a WHERE a.user_id = u.id ORDER BY a.is_default DESC, a.id DESC LIMIT 1) AS address
      FROM customer_complaints cc
      LEFT JOIN users u ON u.id = cc.customer_id
      WHERE cc.agency_id = ?
        AND cc.assigned_to = ?
      ORDER BY
        CASE WHEN cc.status = 'OPEN' THEN 0 WHEN cc.status = 'IN_PROGRESS' THEN 1 ELSE 2 END,
        cc.created_at DESC
      `,
      [agencyId, driverRow.user_id]
    );

    return res.status(200).json({
      success: true,
      data: rows.map((r) => ({
        id: Number(r.id),
        customerId: r.customer_id ? Number(r.customer_id) : null,
        customerName: r.customer_name || "Customer",
        phone: r.customer_phone || "",
        consumerNumber: r.consumer_number || "",
        customerType: r.customer_type || "EXISTING",
        address: r.address || "",
        issueType: r.issue_type,
        description: r.description || "",
        priority: r.priority || "MEDIUM",
        status: r.status,
        acceptedAt: r.accepted_at || null,
        resolutionSaleId: r.resolution_sale_id ? Number(r.resolution_sale_id) : null,
        resolutionNotes: r.resolution_notes || null,
        createdAt: r.created_at,
      })),
    });
  } catch (error) {
    console.error("getDriverAssignedComplaints error:", error);
    return res.status(500).json({
      success: false,
      message: "Failed to load assigned complaints",
      error: error.message,
    });
  }
};

export const acceptDriverComplaint = async (req, res) => {
  try {
    const agencyId = Number(req.user?.agency_id || 1);
    const complaintId = Number(req.params.complaintId);
    const userId = Number(req.user?.id || 0);

    if (!complaintId) {
      return res.status(400).json({ success: false, message: "Valid complaintId is required" });
    }

    const [[complaint]] = await db.query(
      `SELECT id, assigned_to, status FROM customer_complaints WHERE id = ? AND agency_id = ? LIMIT 1`,
      [complaintId, agencyId]
    );
    if (!complaint) {
      return res.status(404).json({ success: false, message: "Complaint not found" });
    }
    if (Number(complaint.assigned_to) !== userId) {
      return res.status(403).json({ success: false, message: "This complaint is not assigned to you" });
    }
    if (complaint.status === "RESOLVED") {
      return res.status(400).json({ success: false, message: "Complaint is already resolved" });
    }
    if (complaint.status === "REJECTED") {
      return res.status(400).json({ success: false, message: "Complaint was already rejected. Support must reassign it first." });
    }

    await db.query(
      `UPDATE customer_complaints
       SET status = 'IN_PROGRESS',
           accepted_at = COALESCE(accepted_at, NOW()),
           accepted_by = COALESCE(accepted_by, ?),
           updated_at = NOW()
       WHERE id = ? AND agency_id = ?`,
      [userId, complaintId, agencyId]
    );

    return res.status(200).json({
      success: true,
      message: "Complaint accepted. You can now deliver a zero-value replacement supply.",
      data: { id: complaintId, status: "IN_PROGRESS" },
    });
  } catch (error) {
    console.error("acceptDriverComplaint error:", error);
    return res.status(500).json({
      success: false,
      message: "Failed to accept complaint",
      error: error.message,
    });
  }
};

// Req 13: Delivery boy complaint rejection
export const rejectDriverComplaint = async (req, res) => {
  try {
    const agencyId = Number(req.user?.agency_id || 1);
    const complaintId = Number(req.params.complaintId);
    const userId = Number(req.user?.id || 0);
    const reason = String(req.body?.reason || req.body?.rejection_reason || req.body?.rejectionReason || "").trim() || null;

    if (!complaintId) {
      return res.status(400).json({ success: false, message: "Valid complaintId is required" });
    }

    const [[complaint]] = await db.query(
      `SELECT id, assigned_to, status FROM customer_complaints WHERE id = ? AND agency_id = ? LIMIT 1`,
      [complaintId, agencyId]
    );
    if (!complaint) {
      return res.status(404).json({ success: false, message: "Complaint not found" });
    }
    if (Number(complaint.assigned_to) !== userId) {
      return res.status(403).json({ success: false, message: "This complaint is not assigned to you" });
    }
    if (complaint.status === "RESOLVED") {
      return res.status(400).json({ success: false, message: "Complaint is already resolved" });
    }
    if (complaint.status === "IN_PROGRESS") {
      return res.status(400).json({ success: false, message: "Cannot reject a complaint already accepted and in progress" });
    }
    if (complaint.status === "REJECTED") {
      return res.status(400).json({ success: false, message: "Complaint is already rejected" });
    }

    await db.query(
      `UPDATE customer_complaints
       SET status = 'REJECTED',
           rejected_at = NOW(),
           rejected_by = ?,
           rejection_reason = ?,
           updated_at = NOW()
       WHERE id = ? AND agency_id = ?`,
      [userId, reason, complaintId, agencyId]
    );

    return res.status(200).json({
      success: true,
      message: "Complaint rejected",
      data: { id: complaintId, status: "REJECTED", rejectionReason: reason },
    });
  } catch (error) {
    console.error("rejectDriverComplaint error:", error);
    return res.status(500).json({
      success: false,
      message: "Failed to reject complaint",
      error: error.message,
    });
  }
};

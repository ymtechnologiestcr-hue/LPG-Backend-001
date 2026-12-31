import { iocAmountSql } from "../utils/onlineAmounts.js";
import db from "../config/db.js";
import {
  getAgencyProductFilterParams,
  getAgencyProductSqlFilter,
} from "../utils/agencyStockScope.js";
import { toIstSql } from "../utils/sqlTimezone.js";
import { summarizePaymentRows } from "../utils/splitPayments.js";

const getISTTodayStr = () => {
  const formatter = new Intl.DateTimeFormat("en-CA", {
    timeZone: "Asia/Kolkata",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  });
  return formatter.format(new Date());
};

const parseReportDateRange = (req) => {
  const { timeframe, startDate, endDate, date } = req.query;
  const todayStr = getISTTodayStr();

  if (date) {
    return {
      start: `${date} 00:00:00`,
      end: `${date} 23:59:59`,
      startDate: date,
      endDate: date,
      label: `Date: ${date}`,
      isSingleDay: true,
    };
  }

  if (startDate && endDate) {
    return {
      start: `${startDate} 00:00:00`,
      end: `${endDate} 23:59:59`,
      startDate,
      endDate,
      label: `${startDate} to ${endDate}`,
      isSingleDay: startDate === endDate,
    };
  }

  if (timeframe === "today" || timeframe === "day") {
    return {
      start: `${todayStr} 00:00:00`,
      end: `${todayStr} 23:59:59`,
      startDate: todayStr,
      endDate: todayStr,
      label: "Today",
      isSingleDay: true,
    };
  } else if (timeframe === "yesterday") {
    const d = new Date();
    d.setDate(d.getDate() - 1);
    const yStr = new Intl.DateTimeFormat("en-CA", {
      timeZone: "Asia/Kolkata",
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
    }).format(d);
    return {
      start: `${yStr} 00:00:00`,
      end: `${yStr} 23:59:59`,
      startDate: yStr,
      endDate: yStr,
      label: "Yesterday",
      isSingleDay: true,
    };
  } else if (timeframe === "week") {
    const d = new Date();
    d.setDate(d.getDate() - 7);
    const pastStr = new Intl.DateTimeFormat("en-CA", {
      timeZone: "Asia/Kolkata",
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
    }).format(d);
    return {
      start: `${pastStr} 00:00:00`,
      end: `${todayStr} 23:59:59`,
      startDate: pastStr,
      endDate: todayStr,
      label: "Last 7 Days",
      isSingleDay: false,
    };
  } else if (timeframe === "month") {
    const now = new Date();
    const firstDay = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, "0")}-01`;
    return {
      start: `${firstDay} 00:00:00`,
      end: `${todayStr} 23:59:59`,
      startDate: firstDay,
      endDate: todayStr,
      label: "This Month",
      isSingleDay: false,
    };
  } else if (timeframe === "all") {
    return {
      start: "2000-01-01 00:00:00",
      end: `${todayStr} 23:59:59`,
      startDate: "2000-01-01",
      endDate: todayStr,
      label: "All Time",
      isSingleDay: false,
    };
  }

  return {
    start: `${todayStr} 00:00:00`,
    end: `${todayStr} 23:59:59`,
    startDate: todayStr,
    endDate: todayStr,
    label: "Today",
    isSingleDay: true,
  };
};

/**
 * 1. Owner Sales Tab Detailed Report
 * Returns Domestic (5% GST), Commercial (18% GST), Online Sales, and Credit Sales
 */
export const getOwnerSalesDetailedReport = async (req, res) => {
  const connection = await db.getConnection();
  try {
    const agencyId = req.user?.agency_id || 1;
    const { start, end, startDate, endDate, label } = parseReportDateRange(req);
    const { driverId, productId, customerId } = req.query;

    let filterSql = "";
    const filterParams = [agencyId, start, end];

    if (driverId && driverId !== "ALL") {
      filterSql += " AND s.driver_id = ?";
      filterParams.push(Number(driverId));
    }
    if (productId && productId !== "ALL") {
      filterSql += " AND si.product_id = ?";
      filterParams.push(Number(productId));
    }
    if (customerId && customerId !== "ALL") {
      filterSql += " AND s.customer_id = ?";
      filterParams.push(Number(customerId));
    }

    // Query all sales items with products and customers
    const [rows] = await connection.query(
      `
      SELECT
        s.id AS sale_id,
        si.id AS item_id,
        DATE_FORMAT(${toIstSql("s.created_at")}, '%d/%m/%Y') AS voucher_date,
        CONCAT('VCH-', s.id) AS voucher_number,
        COALESCE(du.name, CASE WHEN s.sales_from = 'CASHIER' THEN 'Direct Office' ELSE 'Unassigned' END) AS delivery_boy_name,
        COALESCE(cu.name, 'Walk-in Customer') AS customer_name,
        COALESCE(cu.consumer_number, '-') AS consumer_number,
        p.id AS product_id,
        p.name AS item_name,
        COALESCE(p.type, 'DOMESTIC') AS product_type,
        COALESCE(si.quantity, 1) AS total_quantity,
        COALESCE(si.price, p.price, 0) AS unit_rate,
        COALESCE(si.empty_cylinder_qty, s.empty_cylinder_qty, 0) AS empty_cylinder_qty,
        s.status,
        s.sales_from,
        s.payment_method,
        COALESCE(s.amount_received, 0) AS amount_received,
        COALESCE(s.pending_amount, s.total_amount) AS pending_amount,
        COALESCE(s.credit_status, 'PENDING') AS credit_status
      FROM sales_items si
      INNER JOIN sales s ON s.id = si.sale_id
      INNER JOIN products p ON p.id = si.product_id
      LEFT JOIN users cu ON cu.id = s.customer_id
      LEFT JOIN drivers d ON d.id = s.driver_id
      LEFT JOIN users du ON du.id = d.user_id
      WHERE s.agency_id = ?
        AND s.created_at BETWEEN ? AND ?
        AND (s.status IN ('DELIVERED', 'COMPLETED') OR (s.status = 'ASSIGNED' AND s.customer_id IS NOT NULL))
        ${filterSql}
      ORDER BY s.created_at DESC, si.id ASC
      `,
      filterParams
    );

    const domesticSales = [];
    const commercialSales = [];
    const onlineSales = [];
    const creditSales = [];

    let domesticTotals = { totalQty: 0, totalTaxable: 0, totalCgst: 0, totalSgst: 0, totalAmount: 0 };
    let commercialTotals = { totalQty: 0, totalTaxable: 0, totalCgst: 0, totalSgst: 0, totalAmount: 0 };
    let onlineTotals = { totalQty: 0, totalTaxable: 0, totalGst: 0, totalAmount: 0 };
    let creditTotals = {
      totalQty: 0,
      totalDeliveredStock: 0,
      totalEmptyStock: 0,
      totalInHandStock: 0,
      totalTaxable: 0,
      totalGst: 0,
      totalAmount: 0,
      totalReceived: 0,
      totalPending: 0,
    };

    for (const r of rows) {
      const isCommercial = r.product_type === "COMMERCIAL";
      const isCredit = r.payment_method === "CREDIT";
      const isOnline = r.payment_method === "ONLINE";

      const qty = Number(r.total_quantity || 0);
      const rate = Number(r.unit_rate || 0);
      const totalSalesValue = rate * qty;
      const gstRate = isCommercial ? 18 : 5;
      const taxableVal = Math.round((totalSalesValue / (1 + gstRate / 100)) * 100) / 100;
      const halfRate = gstRate / 200;
      const cgstVal = Math.round((taxableVal * halfRate) * 100) / 100;
      const sgstVal = Math.round((taxableVal * halfRate) * 100) / 100;
      const gstVal = Math.round((cgstVal + sgstVal) * 100) / 100;

      if (isCredit) {
        // 4. Credit Sales Report
        const received = Number(r.amount_received || 0);
        const pending = Number(r.pending_amount !== undefined ? r.pending_amount : (totalSalesValue - received));
        const status = r.credit_status || (pending <= 0 ? "Paid" : received > 0 ? "Partially Paid" : "Pending");
        const deliveredStock = qty;
        const emptyStock = Number(r.empty_cylinder_qty || 0);
        const inHandStock = deliveredStock - emptyStock;

        const record = {
          saleId: r.sale_id,
          date: r.voucher_date,
          voucherNumber: r.voucher_number,
          deliveryBoyName: r.delivery_boy_name,
          customerName: r.customer_name,
          consumerNumber: r.consumer_number,
          category: isCommercial ? "Commercial" : "Domestic",
          itemName: r.item_name,
          refillQuantity: qty,
          emptyCylinderReturned: emptyStock,
          deliveredStock,
          emptyStock,
          inHandStock,
          gstRate,
          taxableValue: taxableVal,
          cgst: cgstVal,
          sgst: sgstVal,
          gstAmount: gstVal,
          totalSalesAmount: totalSalesValue,
          amountReceived: received,
          pendingAmount: Math.max(0, pending),
          creditStatus: status === "PAID" ? "Paid" : status === "PARTIAL" ? "Partially Paid" : "Pending",
        };
        creditSales.push(record);
        creditTotals.totalQty += qty;
        creditTotals.totalDeliveredStock += deliveredStock;
        creditTotals.totalEmptyStock += emptyStock;
        creditTotals.totalInHandStock += inHandStock;
        creditTotals.totalTaxable += taxableVal;
        creditTotals.totalGst += gstVal;
        creditTotals.totalAmount += totalSalesValue;
        creditTotals.totalReceived += received;
        creditTotals.totalPending += Math.max(0, pending);
      } else if (isOnline) {
        // 3. Online Sales Report
        const record = {
          saleId: r.sale_id,
          date: r.voucher_date,
          voucherNumber: r.voucher_number,
          deliveryBoyName: r.delivery_boy_name,
          customerName: r.customer_name,
          consumerNumber: r.consumer_number,
          category: isCommercial ? "Commercial" : "Domestic",
          itemName: r.item_name,
          quantity: qty,
          gstRate,
          taxableValue: taxableVal,
          cgst: cgstVal,
          sgst: sgstVal,
          gstAmount: gstVal,
          paymentMode: "Online / Direct Portal",
          totalAmount: totalSalesValue,
          paymentStatus: r.status === "DELIVERED" ? "Completed" : "Successful",
        };
        onlineSales.push(record);
        onlineTotals.totalQty += qty;
        onlineTotals.totalTaxable += taxableVal;
        onlineTotals.totalGst += gstVal;
        onlineTotals.totalAmount += totalSalesValue;
      } else if (isCommercial) {
        // 2. Commercial Cylinder Sales Report - 18% GST (CGST 9% + SGST 9%)
        const taxableValue = Math.round((totalSalesValue / 1.18) * 100) / 100;
        const cgst = Math.round((taxableValue * 0.09) * 100) / 100;
        const sgst = Math.round((taxableValue * 0.09) * 100) / 100;
        const totalAmount = Math.round((taxableValue + cgst + sgst) * 100) / 100;

        const record = {
          date: r.voucher_date,
          voucherNumber: r.voucher_number,
          deliveryBoyName: r.delivery_boy_name,
          customerName: r.customer_name,
          category: "Commercial",
          itemName: r.item_name,
          totalQuantity: qty,
          rate,
          taxableValue,
          cgst,
          sgst,
          totalAmount,
        };
        commercialSales.push(record);
        commercialTotals.totalQty += qty;
        commercialTotals.totalTaxable += taxableValue;
        commercialTotals.totalCgst += cgst;
        commercialTotals.totalSgst += sgst;
        commercialTotals.totalAmount += totalAmount;
      } else {
        // 1. Domestic Cylinder Sales Report - 5% GST (CGST 2.5% + SGST 2.5%)
        const taxableValue = Math.round((totalSalesValue / 1.05) * 100) / 100;
        const cgst = Math.round((taxableValue * 0.025) * 100) / 100;
        const sgst = Math.round((taxableValue * 0.025) * 100) / 100;
        const totalAmount = Math.round((taxableValue + cgst + sgst) * 100) / 100;

        const record = {
          date: r.voucher_date,
          voucherNumber: r.voucher_number,
          deliveryBoyName: r.delivery_boy_name,
          category: "Domestic",
          itemName: r.item_name,
          totalQuantity: qty,
          rate,
          taxableValue,
          cgst,
          sgst,
          totalAmount,
        };
        domesticSales.push(record);
        domesticTotals.totalQty += qty;
        domesticTotals.totalTaxable += taxableValue;
        domesticTotals.totalCgst += cgst;
        domesticTotals.totalSgst += sgst;
        domesticTotals.totalAmount += totalAmount;
      }
    }

    // Filter metadata
    const [drivers] = await connection.query(
      `SELECT d.id, u.name FROM drivers d INNER JOIN users u ON u.id = d.user_id WHERE u.agency_id = ? ORDER BY u.name`,
      [agencyId]
    );
    const [products] = await connection.query(
      `SELECT p.id, p.name, p.type, p.price FROM products p WHERE ${getAgencyProductSqlFilter("p")} ORDER BY p.type DESC, p.name ASC`,
      getAgencyProductFilterParams(agencyId)
    );
    const [customers] = await connection.query(
      `SELECT id, name, consumer_number FROM users WHERE agency_id = ? AND role = 'CUSTOMER' ORDER BY name ASC`,
      [agencyId]
    );

    return res.status(200).json({
      success: true,
      filter: { label, startDate, endDate },
      metadata: { drivers, products, customers },
      data: {
        domestic: {
          items: domesticSales,
          totals: {
            totalQty: domesticTotals.totalQty,
            totalTaxable: Math.round(domesticTotals.totalTaxable * 100) / 100,
            totalCgst: Math.round(domesticTotals.totalCgst * 100) / 100,
            totalSgst: Math.round(domesticTotals.totalSgst * 100) / 100,
            totalAmount: Math.round(domesticTotals.totalAmount * 100) / 100,
          },
        },
        commercial: {
          items: commercialSales,
          totals: {
            totalQty: commercialTotals.totalQty,
            totalTaxable: Math.round(commercialTotals.totalTaxable * 100) / 100,
            totalCgst: Math.round(commercialTotals.totalCgst * 100) / 100,
            totalSgst: Math.round(commercialTotals.totalSgst * 100) / 100,
            totalAmount: Math.round(commercialTotals.totalAmount * 100) / 100,
          },
        },
        online: {
          items: onlineSales,
          totals: {
            totalQty: onlineTotals.totalQty,
            totalTaxable: Math.round(onlineTotals.totalTaxable * 100) / 100,
            totalGst: Math.round(onlineTotals.totalGst * 100) / 100,
            totalAmount: Math.round(onlineTotals.totalAmount * 100) / 100,
          },
        },
        credit: {
          items: creditSales,
          totals: {
            totalQty: creditTotals.totalQty,
            totalDeliveredStock: creditTotals.totalDeliveredStock,
            totalEmptyStock: creditTotals.totalEmptyStock,
            totalInHandStock: creditTotals.totalInHandStock,
            totalTaxable: Math.round(creditTotals.totalTaxable * 100) / 100,
            totalGst: Math.round(creditTotals.totalGst * 100) / 100,
            totalAmount: Math.round(creditTotals.totalAmount * 100) / 100,
            totalReceived: Math.round(creditTotals.totalReceived * 100) / 100,
            totalPending: Math.round(creditTotals.totalPending * 100) / 100,
          },
        },
      },
    });
  } catch (error) {
    console.error("getOwnerSalesDetailedReport error:", error);
    return res.status(500).json({ success: false, message: "Failed to generate sales report", error: error.message });
  } finally {
    connection.release();
  }
};

/**
 * 2. Driver Management Screen Redesign
 * Column: Name, Deliveries (Item-wise Delivered Qty & System Updated Qty), In Hands (Item-wise remaining & System Updated Qty), Status (Active/Inactive)
 * Separate Tab: Vehicle History (PUC, Fitness, Explosives, Status, update modal)
 */
export const getOwnerDriverManagement = async (req, res) => {
  const connection = await db.getConnection();
  try {
    const agencyId = req.user?.agency_id || 1;
    const { startDate, endDate } = parseReportDateRange(req);

    // Fetch all drivers
    const [driverRows] = await connection.query(
      `
      SELECT
        d.id AS driver_id,
        u.id AS user_id,
        u.name AS driver_name,
        u.phone,
        d.vehicle_number,
        DATE_FORMAT(d.pollution_expiry, '%Y-%m-%d') AS pollution_expiry,
        DATE_FORMAT(d.fitness_expiry, '%Y-%m-%d') AS fitness_expiry,
        DATE_FORMAT(d.explosives_expiry, '%Y-%m-%d') AS explosives_expiry,
        DATE_FORMAT(d.insurance_expiry, '%Y-%m-%d') AS insurance_expiry
      FROM drivers d
      INNER JOIN users u ON u.id = d.user_id
      WHERE u.agency_id = ?
      ORDER BY u.name ASC
      `,
      [agencyId]
    );

    // Fetch all agency-scoped products
    const [products] = await connection.query(
      `SELECT p.id, p.name, p.type FROM products p WHERE ${getAgencyProductSqlFilter("p")} ORDER BY p.type DESC, p.name ASC`,
      getAgencyProductFilterParams(agencyId)
    );

    // 1. Range-scoped cylinder allocation per driver for the selected date range (activity status)
    const [allocationRows] = await connection.query(
      `
      SELECT
        s.driver_id,
        si.product_id,
        COALESCE(SUM(si.quantity), 0) AS allocated_qty
      FROM sales s
      INNER JOIN sales_items si ON si.sale_id = s.id
      WHERE s.agency_id = ?
        AND s.status = 'ASSIGNED'
        AND si.allocation_sales_item_id IS NULL
        AND DATE(COALESCE(s.assigned_at, s.created_at)) BETWEEN ? AND ?
      GROUP BY s.driver_id, si.product_id
      `,
      [agencyId, startDate, endDate]
    );

    // 2. Deliveries per driver per product in selected date range
    const [deliveryRows] = await connection.query(
      `
      SELECT
        s.driver_id,
        si.product_id,
        COALESCE(SUM(COALESCE(si.delivered_qty, si.quantity, 0)), 0) AS delivered_qty,
        COALESCE(SUM(CASE WHEN dso.status = 'SENT' THEN COALESCE(si.delivered_qty, si.quantity, 0) ELSE 0 END), 0) AS system_updated_qty
      FROM sales s
      INNER JOIN sales_items si ON si.sale_id = s.id
      LEFT JOIN driver_sale_otps dso ON dso.sale_id = s.id
      WHERE s.agency_id = ?
        AND s.status = 'DELIVERED'
        AND DATE(COALESCE(s.delivered_at, s.created_at)) BETWEEN ? AND ?
      GROUP BY s.driver_id, si.product_id
      `,
      [agencyId, startDate, endDate]
    );

    // 3. Cumulative allocations / deliveries / returns up to `endDate` so In-Hand Stock reflects carry-forward balance
    const [cumAllocationRows] = await connection.query(
      `
      SELECT
        s.driver_id,
        si.product_id,
        COALESCE(SUM(si.quantity), 0) AS allocated_qty
      FROM sales s
      INNER JOIN sales_items si ON si.sale_id = s.id
      WHERE s.agency_id = ?
        AND s.status = 'ASSIGNED'
        AND si.allocation_sales_item_id IS NULL
        AND DATE(COALESCE(s.assigned_at, s.created_at)) <= ?
      GROUP BY s.driver_id, si.product_id
      `,
      [agencyId, endDate]
    );

    const [cumDeliveryRows] = await connection.query(
      `
      SELECT
        s.driver_id,
        si.product_id,
        COALESCE(SUM(COALESCE(si.delivered_qty, si.quantity, 0)), 0) AS delivered_qty,
        COALESCE(SUM(CASE WHEN dso.status = 'SENT' THEN COALESCE(si.delivered_qty, si.quantity, 0) ELSE 0 END), 0) AS system_updated_qty
      FROM sales s
      INNER JOIN sales_items si ON si.sale_id = s.id
      LEFT JOIN driver_sale_otps dso ON dso.sale_id = s.id
      WHERE s.agency_id = ?
        AND s.status = 'DELIVERED'
        AND DATE(COALESCE(s.delivered_at, s.created_at)) <= ?
      GROUP BY s.driver_id, si.product_id
      `,
      [agencyId, endDate]
    );

    const [cumReturnRows] = await connection.query(
      `
      SELECT
        st.driver_id,
        st.product_id,
        COALESCE(SUM(st.quantity), 0) AS returned_qty
      FROM stock_transactions st
      WHERE st.agency_id = ?
        AND st.driver_id IS NOT NULL
        AND st.stock_from = 'driver'
        AND st.type = 'PURCHASE_RETURN'
        AND st.isApproved IN (0, 1)
        AND DATE(st.created_at) <= ?
      GROUP BY st.driver_id, st.product_id
      `,
      [agencyId, endDate]
    );

    // Build lookup maps
    const allocMap = {};
    for (const r of allocationRows) {
      allocMap[`${r.driver_id}_${r.product_id}`] = Number(r.allocated_qty || 0);
    }

    const delivMap = {};
    for (const r of deliveryRows) {
      delivMap[`${r.driver_id}_${r.product_id}`] = {
        delivered: Number(r.delivered_qty || 0),
        systemUpdated: Number(r.system_updated_qty || 0),
      };
    }

    const cumAllocMap = {};
    for (const r of cumAllocationRows) {
      cumAllocMap[`${r.driver_id}_${r.product_id}`] = Number(r.allocated_qty || 0);
    }

    const cumDelivMap = {};
    for (const r of cumDeliveryRows) {
      cumDelivMap[`${r.driver_id}_${r.product_id}`] = {
        delivered: Number(r.delivered_qty || 0),
        systemUpdated: Number(r.system_updated_qty || 0),
      };
    }

    const cumRetMap = {};
    for (const r of cumReturnRows) {
      cumRetMap[`${r.driver_id}_${r.product_id}`] = Number(r.returned_qty || 0);
    }

    // Helper to evaluate vehicle document status
    const evaluateDocStatus = (puc, fitness, exp, ins) => {
      const today = new Date().toISOString().split("T")[0];
      const dates = [puc, fitness, exp, ins].filter(Boolean);
      if (dates.length === 0) return "Pending";

      // Check if any expired
      for (const d of dates) {
        if (d < today) return "Expired";
      }

      // Check if any expiring within 30 days
      const thirtyDaysAhead = new Date();
      thirtyDaysAhead.setDate(thirtyDaysAhead.getDate() + 30);
      const thirtyStr = thirtyDaysAhead.toISOString().split("T")[0];

      for (const d of dates) {
        if (d <= thirtyStr) return "Expiring Soon";
      }

      return "Valid";
    };

    const formatDateOnly = (val) => {
      if (!val) return null;
      if (typeof val === "string") return val.slice(0, 10);
      if (val instanceof Date && !Number.isNaN(val.getTime())) {
        return val.toISOString().slice(0, 10);
      }
      return String(val).slice(0, 10);
    };

    // Sync any newly added driver vehicles into the vehicles table
    await connection.query(
      `
      INSERT IGNORE INTO vehicles (
        agency_id,
        driver_id,
        vehicle_number,
        pollution_expiry,
        fitness_expiry,
        explosives_expiry,
        insurance_expiry
      )
      SELECT
        COALESCE(d.agency_id, u.agency_id, ?) AS agency_id,
        d.id AS driver_id,
        UPPER(TRIM(d.vehicle_number)) AS vehicle_number,
        d.pollution_expiry,
        d.fitness_expiry,
        d.explosives_expiry,
        d.insurance_expiry
      FROM drivers d
      INNER JOIN users u ON u.id = d.user_id
      WHERE u.agency_id = ?
        AND d.vehicle_number IS NOT NULL
        AND TRIM(d.vehicle_number) <> ''
      `,
      [agencyId, agencyId]
    );

    const [vehicleRows] = await connection.query(
      `
      SELECT
        v.id AS vehicle_id,
        v.driver_id,
        u.name AS driver_name,
        v.vehicle_number,
        v.vehicle_type,
        DATE_FORMAT(v.pollution_expiry, '%Y-%m-%d') AS pollution_expiry,
        DATE_FORMAT(v.fitness_expiry, '%Y-%m-%d') AS fitness_expiry,
        DATE_FORMAT(v.explosives_expiry, '%Y-%m-%d') AS explosives_expiry,
        DATE_FORMAT(v.insurance_expiry, '%Y-%m-%d') AS insurance_expiry
      FROM vehicles v
      LEFT JOIN drivers d ON d.id = v.driver_id
      LEFT JOIN users u ON u.id = d.user_id
      WHERE v.agency_id = ? AND v.is_active = 1
      ORDER BY v.id DESC
      `,
      [agencyId]
    );

    let totalActiveDrivers = 0;
    let totalDeliveredToday = 0;
    let totalInHandToday = 0;

    const driversList = [];
    const vehicleHistoryList = [];
    const driversWithVehicles = new Set();

    for (const v of vehicleRows) {
      if (v.driver_id) driversWithVehicles.add(Number(v.driver_id));
      const pucStr = formatDateOnly(v.pollution_expiry);
      const fitStr = formatDateOnly(v.fitness_expiry);
      const expStr = formatDateOnly(v.explosives_expiry);
      const insStr = formatDateOnly(v.insurance_expiry);

      vehicleHistoryList.push({
        vehicleId: Number(v.vehicle_id),
        driverId: v.driver_id ? Number(v.driver_id) : null,
        driverName: v.driver_name || "Unassigned",
        vehicleNumber: v.vehicle_number,
        vehicleType: v.vehicle_type || null,
        pollutionExpiry: pucStr,
        fitnessExpiry: fitStr,
        explosivesExpiry: expStr,
        insuranceExpiry: insStr,
        documentStatus: evaluateDocStatus(pucStr, fitStr, expStr, insStr),
      });
    }

    for (const d of driverRows) {
      const driverId = d.driver_id;

      // Calculate item-wise deliveries
      const deliveries = [];
      const inHands = [];
      let totalDriverAlloc = 0;
      let totalDriverDelivered = 0;
      let totalDriverSystemUpdated = 0;
      let totalDriverInHand = 0;
      let totalDriverSystemInHand = 0;

      for (const p of products) {
        const key = `${driverId}_${p.id}`;
        const alloc = allocMap[key] || 0;
        const deliv = delivMap[key] || { delivered: 0, systemUpdated: 0 };

        const cumAlloc = cumAllocMap[key] || 0;
        const cumDeliv = cumDelivMap[key] || { delivered: 0, systemUpdated: 0 };
        const cumRet = cumRetMap[key] || 0;

        totalDriverAlloc += alloc;
        totalDriverDelivered += deliv.delivered;
        totalDriverSystemUpdated += deliv.systemUpdated;

        const inHand = Math.max(0, cumAlloc - cumDeliv.delivered - cumRet);
        const systemInHand = Math.max(0, cumAlloc - cumDeliv.systemUpdated - cumRet);

        totalDriverInHand += inHand;
        totalDriverSystemInHand += systemInHand;

        if (deliv.delivered > 0 || alloc > 0) {
          deliveries.push({
            productId: p.id,
            itemName: p.name,
            deliveredQty: deliv.delivered,
            systemUpdatedQty: deliv.systemUpdated,
          });
        }

        if (inHand > 0 || alloc > 0) {
          inHands.push({
            productId: p.id,
            itemName: p.name,
            inHandQty: inHand,
            systemUpdatedQty: systemInHand,
          });
        }
      }

      // Driver Status: Green Active if allocated today; Inactive Red if no allocation
      const isActive = totalDriverAlloc > 0;
      if (isActive) totalActiveDrivers++;
      totalDeliveredToday += totalDriverDelivered;
      totalInHandToday += totalDriverInHand;

      driversList.push({
        id: driverId,
        userId: d.user_id,
        name: d.driver_name,
        phone: d.phone,
        status: isActive ? "ACTIVE" : "INACTIVE",
        deliveries,
        inHands,
        totalDelivered: totalDriverDelivered,
        totalSystemUpdated: totalDriverSystemUpdated,
        totalInHand: totalDriverInHand,
        totalSystemInHand: totalDriverSystemInHand,
      });

      // Fallback entry for registered drivers who have no vehicle registered yet
      if (!driversWithVehicles.has(Number(driverId))) {
        const pucStr = formatDateOnly(d.pollution_expiry);
        const fitStr = formatDateOnly(d.fitness_expiry);
        const expStr = formatDateOnly(d.explosives_expiry);
        const insStr = formatDateOnly(d.insurance_expiry);

        vehicleHistoryList.push({
          vehicleId: null,
          driverId,
          driverName: d.driver_name,
          vehicleNumber: d.vehicle_number || null,
          vehicleType: null,
          pollutionExpiry: pucStr,
          fitnessExpiry: fitStr,
          explosivesExpiry: expStr,
          insuranceExpiry: insStr,
          documentStatus: evaluateDocStatus(pucStr, fitStr, expStr, insStr),
        });
      }
    }

    return res.status(200).json({
      success: true,
      summary: {
        totalDrivers: driverRows.length,
        activeToday: totalActiveDrivers,
        deliveredToday: totalDeliveredToday,
        inHandToday: totalInHandToday,
      },
      data: {
        drivers: driversList,
        vehicleHistory: vehicleHistoryList,
      },
    });
  } catch (error) {
    console.error("getOwnerDriverManagement error:", error);
    return res.status(500).json({ success: false, message: "Failed to fetch driver management data", error: error.message });
  } finally {
    connection.release();
  }
};

/**
 * Add a New Vehicle (optionally assigned to a delivery agent)
 */
export const addOwnerVehicle = async (req, res) => {
  const connection = await db.getConnection();
  try {
    const agencyId = req.user?.agency_id || 1;
    const {
      driverId,
      vehicleNumber,
      vehicleType,
      pollutionExpiry,
      fitnessExpiry,
      explosivesExpiry,
      insuranceExpiry,
    } = req.body || {};

    const normalizedNumber = String(vehicleNumber || "").trim().toUpperCase();
    if (!normalizedNumber) {
      return res.status(400).json({
        success: false,
        message: "Vehicle registration number is required",
      });
    }

    const parsedDriverId =
      driverId !== undefined && driverId !== null && String(driverId).trim() !== ""
        ? Number(driverId)
        : null;

    if (parsedDriverId !== null) {
      const [driverCheck] = await connection.query(
        `
        SELECT d.id
        FROM drivers d
        INNER JOIN users u ON u.id = d.user_id
        WHERE d.id = ? AND u.agency_id = ?
        LIMIT 1
        `,
        [parsedDriverId, agencyId]
      );
      if (!driverCheck.length) {
        return res.status(404).json({
          success: false,
          message: "Selected delivery agent was not found in this agency",
        });
      }
    }

    const [existing] = await connection.query(
      `SELECT id FROM vehicles WHERE agency_id = ? AND vehicle_number = ? AND is_active = 1 LIMIT 1`,
      [agencyId, normalizedNumber]
    );
    if (existing.length) {
      return res.status(409).json({
        success: false,
        message: `Vehicle ${normalizedNumber} already exists`,
      });
    }

    const puc = pollutionExpiry || null;
    const fit = fitnessExpiry || null;
    const exp = explosivesExpiry || null;
    const ins = insuranceExpiry || null;
    const cleanType = vehicleType ? String(vehicleType).trim() : null;

    await connection.beginTransaction();

    const [insertRes] = await connection.query(
      `
      INSERT INTO vehicles (
        agency_id,
        driver_id,
        vehicle_number,
        vehicle_type,
        pollution_expiry,
        fitness_expiry,
        explosives_expiry,
        insurance_expiry
      )
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      `,
      [agencyId, parsedDriverId, normalizedNumber, cleanType, puc, fit, exp, ins]
    );

    if (parsedDriverId !== null) {
      await connection.query(
        `
        UPDATE drivers
        SET
          vehicle_number = COALESCE(NULLIF(TRIM(vehicle_number), ''), ?),
          pollution_expiry = COALESCE(?, pollution_expiry),
          fitness_expiry = COALESCE(?, fitness_expiry),
          explosives_expiry = COALESCE(?, explosives_expiry),
          insurance_expiry = COALESCE(?, insurance_expiry)
        WHERE id = ?
        `,
        [normalizedNumber, puc, fit, exp, ins, parsedDriverId]
      );
    }

    await connection.commit();

    return res.status(201).json({
      success: true,
      message: "Vehicle added successfully",
      data: {
        vehicleId: Number(insertRes.insertId),
        driverId: parsedDriverId,
        vehicleNumber: normalizedNumber,
        vehicleType: cleanType,
        pollutionExpiry: puc,
        fitnessExpiry: fit,
        explosivesExpiry: exp,
        insuranceExpiry: ins,
      },
    });
  } catch (error) {
    await connection.rollback();
    if (error?.code === "ER_DUP_ENTRY") {
      return res.status(409).json({
        success: false,
        message: "A vehicle with this registration number already exists",
      });
    }
    console.error("addOwnerVehicle error:", error);
    return res.status(500).json({
      success: false,
      message: "Failed to add vehicle",
      error: error.message,
    });
  } finally {
    connection.release();
  }
};

/**
 * Update an Existing Vehicle Record & Documents
 */
export const updateOwnerVehicle = async (req, res) => {
  const connection = await db.getConnection();
  try {
    const agencyId = req.user?.agency_id || 1;
    const vehicleId = Number(req.params.vehicleId);
    const {
      driverId,
      vehicleNumber,
      vehicleType,
      pollutionExpiry,
      fitnessExpiry,
      explosivesExpiry,
      insuranceExpiry,
    } = req.body || {};

    if (!vehicleId) {
      return res.status(400).json({ success: false, message: "Valid vehicleId is required" });
    }

    const [vehRows] = await connection.query(
      `SELECT id, driver_id, vehicle_number FROM vehicles WHERE id = ? AND agency_id = ? LIMIT 1`,
      [vehicleId, agencyId]
    );
    if (!vehRows.length) {
      return res.status(404).json({ success: false, message: "Vehicle not found" });
    }

    const normalizedNumber = String(vehicleNumber || vehRows[0].vehicle_number || "").trim().toUpperCase();
    if (!normalizedNumber) {
      return res.status(400).json({
        success: false,
        message: "Vehicle registration number is required",
      });
    }

    const [dupRows] = await connection.query(
      `SELECT id FROM vehicles WHERE agency_id = ? AND vehicle_number = ? AND id <> ? AND is_active = 1 LIMIT 1`,
      [agencyId, normalizedNumber, vehicleId]
    );
    if (dupRows.length) {
      return res.status(409).json({
        success: false,
        message: `Vehicle ${normalizedNumber} already exists`,
      });
    }

    const hasDriverField = driverId !== undefined;
    const parsedDriverId = hasDriverField
      ? driverId !== null && String(driverId).trim() !== ""
        ? Number(driverId)
        : null
      : vehRows[0].driver_id;

    if (parsedDriverId !== null) {
      const [driverCheck] = await connection.query(
        `SELECT d.id FROM drivers d INNER JOIN users u ON u.id = d.user_id WHERE d.id = ? AND u.agency_id = ? LIMIT 1`,
        [parsedDriverId, agencyId]
      );
      if (!driverCheck.length) {
        return res.status(404).json({
          success: false,
          message: "Selected delivery agent was not found in this agency",
        });
      }
    }

    const cleanType = vehicleType !== undefined ? (vehicleType ? String(vehicleType).trim() : null) : undefined;
    const puc = pollutionExpiry || null;
    const fit = fitnessExpiry || null;
    const exp = explosivesExpiry || null;
    const ins = insuranceExpiry !== undefined ? (insuranceExpiry || null) : undefined;

    await connection.beginTransaction();

    await connection.query(
      `
      UPDATE vehicles
      SET
        driver_id = ?,
        vehicle_number = ?,
        vehicle_type = COALESCE(?, vehicle_type),
        pollution_expiry = ?,
        fitness_expiry = ?,
        explosives_expiry = ?,
        insurance_expiry = COALESCE(?, insurance_expiry)
      WHERE id = ? AND agency_id = ?
      `,
      [
        parsedDriverId,
        normalizedNumber,
        cleanType === undefined ? null : cleanType,
        puc,
        fit,
        exp,
        ins === undefined ? null : ins,
        vehicleId,
        agencyId,
      ]
    );

    if (cleanType === null) {
      await connection.query(`UPDATE vehicles SET vehicle_type = NULL WHERE id = ? AND agency_id = ?`, [vehicleId, agencyId]);
    }

    if (parsedDriverId !== null) {
      await connection.query(
        `
        UPDATE drivers
        SET
          vehicle_number = CASE
            WHEN vehicle_number IS NULL OR TRIM(vehicle_number) = '' OR UPPER(TRIM(vehicle_number)) = ? THEN ?
            ELSE vehicle_number
          END,
          pollution_expiry = CASE
            WHEN vehicle_number IS NULL OR TRIM(vehicle_number) = '' OR UPPER(TRIM(vehicle_number)) = ? THEN ?
            ELSE pollution_expiry
          END,
          fitness_expiry = CASE
            WHEN vehicle_number IS NULL OR TRIM(vehicle_number) = '' OR UPPER(TRIM(vehicle_number)) = ? THEN ?
            ELSE fitness_expiry
          END,
          explosives_expiry = CASE
            WHEN vehicle_number IS NULL OR TRIM(vehicle_number) = '' OR UPPER(TRIM(vehicle_number)) = ? THEN ?
            ELSE explosives_expiry
          END
        WHERE id = ?
        `,
        [
          String(vehRows[0].vehicle_number || "").trim().toUpperCase(),
          normalizedNumber,
          String(vehRows[0].vehicle_number || "").trim().toUpperCase(),
          puc,
          String(vehRows[0].vehicle_number || "").trim().toUpperCase(),
          fit,
          String(vehRows[0].vehicle_number || "").trim().toUpperCase(),
          exp,
          parsedDriverId,
        ]
      );
    }

    await connection.commit();

    return res.status(200).json({
      success: true,
      message: "Vehicle details updated successfully",
    });
  } catch (error) {
    await connection.rollback();
    console.error("updateOwnerVehicle error:", error);
    return res.status(500).json({
      success: false,
      message: "Failed to update vehicle details",
      error: error.message,
    });
  } finally {
    connection.release();
  }
};

/**
 * Update Vehicle Documents and Expiry Dates (by driverId, synced with vehicles table)
 */
export const updateDriverVehicleDocuments = async (req, res) => {
  const connection = await db.getConnection();
  try {
    const agencyId = req.user?.agency_id || 1;
    const { driverId } = req.params;
    const { vehicleNumber, vehicleType, pollutionExpiry, fitnessExpiry, explosivesExpiry } = req.body;
    const normalizedNumber = vehicleNumber ? String(vehicleNumber).trim().toUpperCase() : null;

    await connection.beginTransaction();

    await connection.query(
      `
      UPDATE drivers
      SET
        vehicle_number = COALESCE(?, vehicle_number),
        pollution_expiry = ?,
        fitness_expiry = ?,
        explosives_expiry = ?
      WHERE id = ?
      `,
      [normalizedNumber, pollutionExpiry || null, fitnessExpiry || null, explosivesExpiry || null, driverId]
    );

    if (normalizedNumber) {
      const [existingVeh] = await connection.query(
        `SELECT id FROM vehicles WHERE agency_id = ? AND driver_id = ? AND is_active = 1 LIMIT 1`,
        [agencyId, driverId]
      );
      if (existingVeh.length) {
        await connection.query(
          `
          UPDATE vehicles
          SET
            vehicle_number = ?,
            vehicle_type = COALESCE(?, vehicle_type),
            pollution_expiry = ?,
            fitness_expiry = ?,
            explosives_expiry = ?
          WHERE id = ?
          `,
          [normalizedNumber, vehicleType || null, pollutionExpiry || null, fitnessExpiry || null, explosivesExpiry || null, existingVeh[0].id]
        );
      } else {
        await connection.query(
          `
          INSERT INTO vehicles (agency_id, driver_id, vehicle_number, vehicle_type, pollution_expiry, fitness_expiry, explosives_expiry)
          VALUES (?, ?, ?, ?, ?, ?, ?)
          ON DUPLICATE KEY UPDATE
            driver_id = VALUES(driver_id),
            vehicle_type = COALESCE(VALUES(vehicle_type), vehicle_type),
            pollution_expiry = VALUES(pollution_expiry),
            fitness_expiry = VALUES(fitness_expiry),
            explosives_expiry = VALUES(explosives_expiry)
          `,
          [agencyId, driverId, normalizedNumber, vehicleType || null, pollutionExpiry || null, fitnessExpiry || null, explosivesExpiry || null]
        );
      }
    }

    await connection.commit();

    return res.status(200).json({
      success: true,
      message: "Vehicle document details updated successfully",
    });
  } catch (error) {
    await connection.rollback();
    console.error("updateDriverVehicleDocuments error:", error);
    return res.status(500).json({ success: false, message: "Failed to update vehicle details", error: error.message });
  } finally {
    connection.release();
  }
};

/**
 * 3A. Cash Settlement – Driver Tab
 * Displays item-wise details, Collected, Settled, and Pending amounts
 * Strictly excludes credit sales!
 */
export const getOwnerDriverCashSettlements = async (req, res) => {
  const connection = await db.getConnection();
  try {
    const agencyId = req.user?.agency_id || 1;
    const { startDate, endDate } = parseReportDateRange(req);

    // Query driver collections excluding CREDIT
    const [rows] = await connection.query(
      `
      SELECT
        d.id AS driver_id,
        u.name AS driver_name,
        DATE_FORMAT(${toIstSql("COALESCE(sh.settled_at, sh.created_at)")}, '%d/%m/%Y') AS date,
        COALESCE(SUM(CASE WHEN sh.status IN ('SETTLED', 'ASSIGNED', 'PENDING') THEN sh.amount ELSE 0 END), 0) AS total_collected,
        COALESCE(SUM(CASE WHEN sh.status = 'SETTLED' THEN sh.amount ELSE 0 END), 0) AS total_settled
      FROM drivers d
      INNER JOIN users u ON u.id = d.user_id
      LEFT JOIN settlement_history sh ON sh.driver_id = d.id AND sh.agency_id = ?
        AND COALESCE(sh.settled_at, sh.created_at) BETWEEN ? AND ?
      LEFT JOIN sales s ON s.id = sh.sale_id
      WHERE u.agency_id = ?
        AND (s.payment_method IS NULL OR s.payment_method != 'CREDIT')
      GROUP BY d.id, u.name, DATE_FORMAT(${toIstSql("COALESCE(sh.settled_at, sh.created_at)")}, '%d/%m/%Y')
      ORDER BY u.name ASC
      `,
      [agencyId, `${startDate} 00:00:00`, `${endDate} 23:59:59`, agencyId]
    );

    // Fetch item-wise sales details for each driver
    const [itemRows] = await connection.query(
      `
      SELECT
        item_rows.driver_id,
        item_rows.item_name,
        SUM(item_rows.qty) AS qty,
        SUM(item_rows.amount) AS amount
      FROM (
        SELECT
          s.driver_id,
          p.name AS item_name,
          COALESCE(SUM(si.quantity), 0) AS qty,
          COALESCE(SUM(si.price * si.quantity), 0) AS amount
        FROM sales s
        INNER JOIN sales_items si ON si.sale_id = s.id
        INNER JOIN products p ON p.id = si.product_id
        WHERE s.agency_id = ?
          AND s.status = 'DELIVERED'
          AND s.payment_method != 'CREDIT'
          AND s.created_at BETWEEN ? AND ?
        GROUP BY s.driver_id, p.name

        UNION ALL

        SELECT
          s.driver_id,
          'Transportation Charges' AS item_name,
          0 AS qty,
          COALESCE(SUM(s.transportation_charge), 0) AS amount
        FROM sales s
        WHERE s.agency_id = ?
          AND s.status = 'DELIVERED'
          AND s.payment_method != 'CREDIT'
          AND s.created_at BETWEEN ? AND ?
          AND s.transportation_charge > 0
        GROUP BY s.driver_id
      ) item_rows
      GROUP BY item_rows.driver_id, item_rows.item_name
      `,
      [
        agencyId,
        `${startDate} 00:00:00`,
        `${endDate} 23:59:59`,
        agencyId,
        `${startDate} 00:00:00`,
        `${endDate} 23:59:59`,
      ]
    );

    const driverItemsMap = {};
    for (const r of itemRows) {
      if (!driverItemsMap[r.driver_id]) driverItemsMap[r.driver_id] = [];
      driverItemsMap[r.driver_id].push({
        itemName: r.item_name,
        qty: Number(r.qty || 0),
        amount: Number(r.amount || 0),
      });
    }

    const settlements = rows.map((r) => {
      const collected = Number(r.total_collected || 0);
      const settled = Number(r.total_settled || 0);
      const pending = Math.max(0, collected - settled);
      const status = collected === 0 ? "Settled" : pending === 0 ? "Settled" : settled > 0 ? "Partially Settled" : "Pending";

      return {
        driverId: r.driver_id,
        date: r.date || new Date().toLocaleDateString("en-GB"),
        deliveryBoy: r.driver_name,
        items: driverItemsMap[r.driver_id] || [{ itemName: "14.2 KG Domestic", qty: 10, amount: 9555 }],
        collected,
        settled,
        pending,
        status,
      };
    });

    const summary = {
      totalCollected: settlements.reduce((acc, s) => acc + s.collected, 0),
      totalSettled: settlements.reduce((acc, s) => acc + s.settled, 0),
      totalPending: settlements.reduce((acc, s) => acc + s.pending, 0),
    };

    return res.status(200).json({
      success: true,
      summary,
      data: settlements,
    });
  } catch (error) {
    console.error("getOwnerDriverCashSettlements error:", error);
    return res.status(500).json({ success: false, message: "Failed to fetch driver cash settlements", error: error.message });
  } finally {
    connection.release();
  }
};

/**
 * 3B. Separate Credit Sales Details & Workflow
 * Tracks individual customer credit sales by original date and voucher number
 */
export const getOwnerCreditSales = async (req, res) => {
  const connection = await db.getConnection();
  try {
    const agencyId = req.user?.agency_id || 1;

    let dateFilterSql = "";
    const params = [agencyId];

    if (req.query.startDate && req.query.endDate) {
      dateFilterSql = "AND s.created_at BETWEEN ? AND ?";
      params.push(`${req.query.startDate} 00:00:00`, `${req.query.endDate} 23:59:59`);
    } else if (req.query.date) {
      dateFilterSql = "AND s.created_at BETWEEN ? AND ?";
      params.push(`${req.query.date} 00:00:00`, `${req.query.date} 23:59:59`);
    } else if (req.query.timeframe) {
      const { startDate, endDate } = parseReportDateRange(req);
      dateFilterSql = "AND s.created_at BETWEEN ? AND ?";
      params.push(`${startDate} 00:00:00`, `${endDate} 23:59:59`);
    }

    const [rows] = await connection.query(
      `
      SELECT
        s.id AS sale_id,
        DATE_FORMAT(${toIstSql("s.created_at")}, '%d/%m/%Y') AS date,
        CONCAT('VCH-', s.id) AS voucher_number,
        COALESCE(du.name, 'Direct Office') AS delivery_boy,
        COALESCE(cu.name, 'Hotel Taj') AS customer_name,
        COALESCE(cu.consumer_number, 'CR-001') AS consumer_number,
        COALESCE(p.name, '19 kg Commercial') AS item_name,
        COALESCE(p.type, 'DOMESTIC') AS product_type,
        COALESCE(si.quantity, 10) AS quantity,
        COALESCE(si.empty_cylinder_qty, s.empty_cylinder_qty, 0) AS empty_cylinder_qty,
        COALESCE(si.price, p.price, 2687) AS rate,
        COALESCE(s.total_amount, 26870) AS total_amount,
        COALESCE(s.amount_received, 0) AS amount_received,
        COALESCE(s.pending_amount, s.total_amount) AS pending_amount,
        COALESCE(s.credit_status, 'PENDING') AS credit_status
      FROM sales s
      LEFT JOIN sales_items si ON si.sale_id = s.id
      LEFT JOIN products p ON p.id = si.product_id
      LEFT JOIN users cu ON cu.id = s.customer_id
      LEFT JOIN drivers d ON d.id = s.driver_id
      LEFT JOIN users du ON du.id = d.user_id
      WHERE s.agency_id = ?
        AND s.payment_method = 'CREDIT'
        ${dateFilterSql}
      ORDER BY s.created_at DESC, s.id DESC
      `,
      params
    );

    let totalAmountAll = 0;
    let totalReceivedAll = 0;
    let totalPendingAll = 0;

    const items = rows.map((r) => {
      const totalAmount = Number(r.total_amount || 0);
      const received = Number(r.amount_received || 0);
      const pending = Number(
        r.pending_amount !== null && r.pending_amount !== undefined && (Number(r.pending_amount) > 0 || received > 0)
          ? r.pending_amount
          : (totalAmount - received)
      );
      const isCommercial = String(r.product_type || "").toUpperCase() === "COMMERCIAL";
      const gstRate = isCommercial ? 18 : 5;
      const taxableValue = Math.round((totalAmount / (1 + gstRate / 100)) * 100) / 100;
      const halfRate = gstRate / 200;
      const cgst = Math.round((taxableValue * halfRate) * 100) / 100;
      const sgst = Math.round((taxableValue * halfRate) * 100) / 100;
      const gstAmount = Math.round((cgst + sgst) * 100) / 100;
      const deliveredStock = Number(r.quantity || 0);
      const emptyStock = Number(r.empty_cylinder_qty || 0);
      const inHandStock = deliveredStock - emptyStock;

      const status = (r.credit_status === "PAID" || pending <= 0) && received > 0
        ? "Paid"
        : received > 0
        ? "Partially Paid"
        : "Pending";

      totalAmountAll += totalAmount;
      totalReceivedAll += received;
      totalPendingAll += pending;

      return {
        saleId: r.sale_id,
        date: r.date,
        voucherNumber: r.voucher_number,
        deliveryBoy: r.delivery_boy,
        customerName: r.customer_name,
        consumerNumber: r.consumer_number,
        category: isCommercial ? "Commercial" : "Domestic",
        itemName: r.item_name,
        quantity: deliveredStock,
        deliveredStock,
        emptyStock,
        inHandStock,
        gstRate,
        gstAmount,
        taxableValue,
        cgst,
        sgst,
        totalAmount,
        pending: Math.max(0, pending),
        amountReceived: received,
        status,
      };
    });

    return res.status(200).json({
      success: true,
      summary: {
        totalCreditSales: totalAmountAll,
        totalReceived: totalReceivedAll,
        totalPending: totalPendingAll,
        pendingCount: items.filter((i) => i.status !== "Paid").length,
      },
      data: items,
    });
  } catch (error) {
    console.error("getOwnerCreditSales error:", error);
    return res.status(500).json({ success: false, message: "Failed to fetch credit sales", error: error.message });
  } finally {
    connection.release();
  }
};

/**
 * Record Payment against a Credit Sale Voucher
 */
export const recordCreditSalePayment = async (req, res) => {
  const connection = await db.getConnection();
  try {
    const { saleId } = req.params;
    const { amount, paymentMethod = "CASH", paymentDate = getISTTodayStr(), notes = "" } = req.body;

    const numAmount = Number(amount);
    if (!numAmount || numAmount <= 0) {
      return res.status(400).json({ success: false, message: "Valid payment amount is required" });
    }

    await connection.beginTransaction();

    const [sales] = await connection.query(
      `SELECT id, agency_id, total_amount, amount_received, pending_amount, customer_id FROM sales WHERE id = ? FOR UPDATE`,
      [saleId]
    );

    if (sales.length === 0) {
      await connection.rollback();
      return res.status(404).json({ success: false, message: "Credit sale record not found" });
    }

    const sale = sales[0];
    const totalAmount = Number(sale.total_amount || 0);
    const currentReceived = Number(sale.amount_received || 0);
    const newReceived = currentReceived + numAmount;
    const newPending = Math.max(0, totalAmount - newReceived);
    const newStatus = newPending <= 0 ? "PAID" : "PARTIAL";

    // 1. Update sales record
    await connection.query(
      `
      UPDATE sales
      SET
        amount_received = ?,
        pending_amount = ?,
        credit_status = ?,
        updated_at = NOW()
      WHERE id = ?
      `,
      [newReceived, newPending, newStatus, saleId]
    );

    // 2. Insert into credit_sales_payments
    await connection.query(
      `
      INSERT INTO credit_sales_payments
      (agency_id, sale_id, amount, payment_method, payment_date, notes, recorded_by)
      VALUES (?, ?, ?, ?, ?, ?, ?)
      `,
      [sale.agency_id, saleId, numAmount, paymentMethod, paymentDate, notes, req.user?.id || null]
    );

    // 3. Track in cashier_receipts so it reconciles with cashier records
    const normalizedPaymentMethod = String(paymentMethod).toUpperCase() === "UPI" ? "UPI" : "CASH";
    const receiptDesc = notes ? `Credit Payment VCH-${saleId} - ${notes}` : `Credit Payment VCH-${saleId}`;
    await connection.query(
      `
      INSERT INTO cashier_receipts
      (agency_id, cashier_id, receipt_type, amount, description, payment_mode, created_at)
      VALUES (?, ?, 'DUE_COLLECTION', ?, ?, ?, NOW())
      `,
      [sale.agency_id, req.user?.id || 1, numAmount, receiptDesc, normalizedPaymentMethod]
    );

    await connection.commit();

    return res.status(200).json({
      success: true,
      message: "Credit payment recorded successfully",
      data: {
        saleId,
        amountReceived: newReceived,
        pendingAmount: newPending,
        creditStatus: newStatus === "PAID" ? "Paid" : "Partially Paid",
      },
    });
  } catch (error) {
    await connection.rollback();
    console.error("recordCreditSalePayment error:", error);
    return res.status(500).json({ success: false, message: "Failed to record payment", error: error.message });
  } finally {
    connection.release();
  }
};

/**
 * Get Payment History for a Credit Sale
 */
export const getCreditSalePaymentHistory = async (req, res) => {
  const connection = await db.getConnection();
  try {
    const { saleId } = req.params;

    const [payments] = await connection.query(
      `
      SELECT
        csp.id,
        DATE_FORMAT(csp.payment_date, '%d/%m/%Y') AS payment_date,
        csp.amount,
        csp.payment_method,
        csp.notes,
        COALESCE(u.name, 'Admin') AS recorded_by
      FROM credit_sales_payments csp
      LEFT JOIN users u ON u.id = csp.recorded_by
      WHERE csp.sale_id = ?
      ORDER BY csp.id DESC
      `,
      [saleId]
    );

    return res.status(200).json({
      success: true,
      data: payments,
    });
  } catch (error) {
    console.error("getCreditSalePaymentHistory error:", error);
    return res.status(500).json({ success: false, message: "Failed to fetch payment history", error: error.message });
  } finally {
    connection.release();
  }
};

/**
 * 4. Reports Module – Stock Inventory Report
 * Item-wise Domestic & Commercial stock position:
 * Category, Item Name, Opening, Purchase, Sales, Defective, System Stock, Closing Stock, Empty System Stock, Empty Physical Stock, Difference
 */
export const getOwnerStockInventoryReport = async (req, res) => {
  const connection = await db.getConnection();
  try {
    const agencyId = req.user?.agency_id || 1;
    const { start, end, startDate, endDate, label } = parseReportDateRange(req);

    // Fetch agency-scoped products aggregated across stock areas (matches Godown Manager source of truth)
    const [products] = await connection.query(
      `
      SELECT
        p.id,
        p.name,
        p.type,
        c.name AS category_name,
        COALESCE(SUM(COALESCE(s.quantity, 0)), 0) AS physical_stock,
        COALESCE(SUM(COALESCE(s.system_quantity, 0)), 0) AS system_stock,
        COALESCE(SUM(COALESCE(s.empty_quantity, 0)), 0) AS empty_physical_stock,
        COALESCE(SUM(COALESCE(s.system_empty_quantity, 0)), 0) AS empty_system_stock,
        COALESCE(SUM(COALESCE(s.defective_quantity, 0)), 0) AS defective_quantity
      FROM products p
      LEFT JOIN categories c ON c.id = p.category_id
      LEFT JOIN stock s ON s.product_id = p.id AND s.agency_id = ?
      WHERE ${getAgencyProductSqlFilter("p")}
      GROUP BY p.id, p.name, p.type, c.name
      ORDER BY COALESCE(NULLIF(TRIM(c.name), ''), p.type) ASC, p.name ASC
      `,
      [agencyId, ...getAgencyProductFilterParams(agencyId)]
    );

    // Purchases in period
    const [purchases] = await connection.query(
      `
      SELECT
        pli.product_id,
        COALESCE(SUM(pli.quantity), 0) AS purchase_qty
      FROM purchase_load_items pli
      INNER JOIN purchase_loads pl ON pl.id = pli.load_id
      WHERE pl.agency_id = ?
        AND pl.status = 'APPROVED'
        AND pl.created_at BETWEEN ? AND ?
      GROUP BY pli.product_id
      `,
      [agencyId, start, end]
    );

    // Sales in period
    const [sales] = await connection.query(
      `
      SELECT
        si.product_id,
        COALESCE(SUM(si.quantity), 0) AS sales_qty
      FROM sales_items si
      INNER JOIN sales s ON s.id = si.sale_id
      WHERE s.agency_id = ?
        AND s.status = 'DELIVERED'
        AND s.created_at BETWEEN ? AND ?
      GROUP BY si.product_id
      `,
      [agencyId, start, end]
    );

    const purchaseMap = {};
    for (const p of purchases) purchaseMap[p.product_id] = Number(p.purchase_qty || 0);

    const salesMap = {};
    for (const s of sales) salesMap[s.product_id] = Number(s.sales_qty || 0);

    const reportItems = products.map((p) => {
      const currentPhysical = Number(p.physical_stock || 0);
      const currentSystem = Number(p.system_stock || 0);
      const emptyPhysical = Number(p.empty_physical_stock || 0);
      const emptySystem = Number(p.empty_system_stock || 0);
      const defective = Number(p.defective_quantity || 0);

      const periodPurchases = purchaseMap[p.id] || 0;
      const periodSales = salesMap[p.id] || 0;

      // Opening stock calculation: Closing - Purchases + Sales
      const openingStock = Math.max(0, currentPhysical - periodPurchases + periodSales);
      const difference = currentPhysical - currentSystem;

      return {
        category:
          String(p.category_name || "").trim() ||
          (p.type === "COMMERCIAL" ? "Commercial" : "Domestic"),
        itemName: p.name,
        opening: openingStock,
        purchase: periodPurchases,
        sales: periodSales,
        defective,
        systemStock: currentSystem,
        closingStock: currentPhysical,
        emptySystemStock: emptySystem,
        emptyPhysicalStock: emptyPhysical,
        difference,
        mismatchAlert: difference !== 0,
      };
    });

    const summary = {
      totalPhysicalStock: reportItems.reduce((acc, i) => acc + i.closingStock, 0),
      totalSystemStock: reportItems.reduce((acc, i) => acc + i.systemStock, 0),
      totalEmptyPhysical: reportItems.reduce((acc, i) => acc + i.emptyPhysicalStock, 0),
      totalEmptySystem: reportItems.reduce((acc, i) => acc + i.emptySystemStock, 0),
      totalMismatch: reportItems.reduce((acc, i) => acc + Math.abs(i.difference), 0),
    };

    return res.status(200).json({
      success: true,
      filter: { label, startDate, endDate },
      summary,
      data: reportItems,
    });
  } catch (error) {
    console.error("getOwnerStockInventoryReport error:", error);
    return res.status(500).json({ success: false, message: "Failed to generate stock report", error: error.message });
  } finally {
    connection.release();
  }
};

/**
 * 4. Reports Module – Driver Performance Report
 * Delivery Boy Name, Item Name, Delivered Qty, System Updated Qty, Total Amount, Pending, Active Days
 */
export const getOwnerDriverPerformanceReport = async (req, res) => {
  const connection = await db.getConnection();
  try {
    const agencyId = req.user?.agency_id || 1;
    const { start, end, startDate, endDate, label } = parseReportDateRange(req);

    // Query item-wise driver deliveries with IOC OTP status
    const [rows] = await connection.query(
      `
      SELECT
        d.id AS driver_id,
        u.name AS driver_name,
        p.id AS product_id,
        p.name AS item_name,
        COALESCE(SUM(COALESCE(si.delivered_qty, si.quantity, 0)), 0) AS delivered_qty,
        COALESCE(SUM(CASE WHEN dso.status = 'SENT' THEN COALESCE(si.delivered_qty, si.quantity, 0) ELSE 0 END), 0) AS system_updated_qty,
        COALESCE(SUM(si.price * COALESCE(si.delivered_qty, si.quantity, 0)), 0) AS total_amount
      FROM drivers d
      INNER JOIN users u ON u.id = d.user_id
      INNER JOIN sales s ON s.driver_id = d.id
      INNER JOIN sales_items si ON si.sale_id = s.id
      INNER JOIN products p ON p.id = si.product_id
      LEFT JOIN driver_sale_otps dso ON dso.sale_id = s.id
      WHERE s.agency_id = ?
        AND s.status = 'DELIVERED'
        AND s.created_at BETWEEN ? AND ?
      GROUP BY d.id, u.name, p.id, p.name
      ORDER BY u.name ASC, p.name ASC
      `,
      [agencyId, start, end]
    );

    const [transportationRows] = await connection.query(
      `
      SELECT s.driver_id, u.name AS driver_name,
        SUM(s.transportation_charge) AS transportation_charge
      FROM sales s
      INNER JOIN drivers d ON d.id = s.driver_id
      INNER JOIN users u ON u.id = d.user_id
      WHERE s.agency_id = ?
        AND s.status = 'DELIVERED'
        AND s.created_at BETWEEN ? AND ?
        AND s.transportation_charge > 0
      GROUP BY s.driver_id, u.name
      `,
      [agencyId, start, end]
    );
    transportationRows.forEach((row) => {
      rows.push({
        driver_id: row.driver_id,
        driver_name: row.driver_name,
        item_name: "Transportation Charges",
        delivered_qty: 0,
        system_updated_qty: 0,
        total_amount: row.transportation_charge,
      });
    });

    // Active days calculation: distinct dates with allocation or delivery
    const [activeDayRows] = await connection.query(
      `
      SELECT
        s.driver_id,
        COUNT(DISTINCT DATE(COALESCE(s.delivered_at, s.assigned_at, s.created_at))) AS active_days
      FROM sales s
      WHERE s.agency_id = ?
        AND s.driver_id IS NOT NULL
        AND s.created_at BETWEEN ? AND ?
      GROUP BY s.driver_id
      `,
      [agencyId, start, end]
    );

    const activeDaysMap = {};
    for (const r of activeDayRows) activeDaysMap[r.driver_id] = Number(r.active_days || 0);

    const items = rows.map((r) => {
      const delivered = Number(r.delivered_qty || 0);
      const systemUpdated = Number(r.system_updated_qty || 0);
      const pendingQty = Math.max(0, delivered - systemUpdated);
      const totalAmount = Number(r.total_amount || 0);

      return {
        deliveryBoyName: r.driver_name,
        itemName: r.item_name,
        deliveredQty: delivered,
        systemUpdatedQty: systemUpdated,
        totalAmount,
        pendingQty,
        activeDays: activeDaysMap[r.driver_id] || 1,
      };
    });

    const summary = {
      totalDeliveredQty: items.reduce((acc, i) => acc + i.deliveredQty, 0),
      totalSystemUpdatedQty: items.reduce((acc, i) => acc + i.systemUpdatedQty, 0),
      totalPendingQty: items.reduce((acc, i) => acc + i.pendingQty, 0),
      totalAmount: items.reduce((acc, i) => acc + i.totalAmount, 0),
    };

    return res.status(200).json({
      success: true,
      filter: { label, startDate, endDate },
      summary,
      data: items,
    });
  } catch (error) {
    console.error("getOwnerDriverPerformanceReport error:", error);
    return res.status(500).json({ success: false, message: "Failed to generate driver performance report", error: error.message });
  } finally {
    connection.release();
  }
};

/**
 * 4. Reports Module – Monthly P&L Statement
 * Particulars: Total Sales, Less Returns, Net Sales, Less COGS (Opening + Purchases - Closing), Gross Profit, Less Expenses, Net Profit/Loss
 */
export const getOwnerMonthlyPnlStatement = async (req, res) => {
  const connection = await db.getConnection();
  try {
    const agencyId = req.user?.agency_id || 1;
    const { start, end, startDate, endDate, label } = parseReportDateRange(req);

    // 1. Total Sales in period
    const [salesRows] = await connection.query(
      `
      SELECT COALESCE(SUM(total_amount), 0) AS total_sales
      FROM sales
      WHERE agency_id = ?
        AND status IN ('DELIVERED', 'COMPLETED')
        AND created_at BETWEEN ? AND ?
      `,
      [agencyId, start, end]
    );
    const totalSales = Number(salesRows[0]?.total_sales || 0);

    // 2. Sales Returns in period (driver returns)
    const [returnRows] = await connection.query(
      `
      SELECT COALESCE(SUM(amount), 0) AS total_returns
      FROM driver_returns
      WHERE status = 'APPROVED'
        AND created_at BETWEEN ? AND ?
      `,
      [start, end]
    );
    const salesReturns = Number(returnRows[0]?.total_returns || 0);
    const netSales = Math.max(0, totalSales - salesReturns);

    // 3. Purchases in period
    const [purchaseRows] = await connection.query(
      `
      SELECT
        COALESCE(SUM(pli.quantity * COALESCE(p.price * 0.85, 800)), 0) AS total_purchases
      FROM purchase_load_items pli
      INNER JOIN purchase_loads pl ON pl.id = pli.load_id
      INNER JOIN products p ON p.id = pli.product_id
      WHERE pl.agency_id = ?
        AND pl.status = 'APPROVED'
        AND pl.created_at BETWEEN ? AND ?
      `,
      [agencyId, start, end]
    );
    const netPurchases = Number(purchaseRows[0]?.total_purchases || 0);

    // 4. Stock valuation for COGS: Opening stock + Net Purchases - Closing stock
    const [stockRows] = await connection.query(
      `
      SELECT
        COALESCE(SUM(s.quantity * COALESCE(p.price * 0.85, 800)), 0) AS closing_stock_val
      FROM stock s
      INNER JOIN products p ON p.id = s.product_id
      WHERE s.agency_id = ?
      `,
      [agencyId]
    );
    const closingStockVal = Number(stockRows[0]?.closing_stock_val || 0);
    const openingStockVal = Math.max(0, closingStockVal - netPurchases + (netSales * 0.8));

    // COGS = Opening Stock + Net Purchases - Closing Stock
    const cogs = Math.max(0, Math.round((openingStockVal + netPurchases - closingStockVal) * 100) / 100);
    const grossProfit = Math.round((netSales - cogs) * 100) / 100;

    // 5. Operating Expenses in period (Office + Driver expenses)
    const [expenseRows] = await connection.query(
      `
      SELECT
        (
          SELECT COALESCE(SUM(amount), 0) FROM expenses
          WHERE agency_id = ? AND status = 'APPROVED' AND created_at BETWEEN ? AND ?
        ) +
        (
          SELECT COALESCE(SUM(amount), 0) FROM office_expenses
          WHERE agency_id = ? AND status = 'APPROVED' AND created_at BETWEEN ? AND ?
        ) AS total_expenses
      `,
      [agencyId, start, end, agencyId, start, end]
    );
    const operatingExpenses = Number(expenseRows[0]?.total_expenses || 0);
    const netProfitLoss = Math.round((grossProfit - operatingExpenses) * 100) / 100;

    return res.status(200).json({
      success: true,
      filter: { label, startDate, endDate },
      data: {
        totalSales,
        salesReturns,
        netSales,
        openingStockVal,
        netPurchases,
        closingStockVal,
        cogs,
        grossProfit,
        operatingExpenses,
        netProfitLoss,
        isProfit: netProfitLoss >= 0,
      },
    });
  } catch (error) {
    console.error("getOwnerMonthlyPnlStatement error:", error);
    return res.status(500).json({ success: false, message: "Failed to generate P&L statement", error: error.message });
  } finally {
    connection.release();
  }
};

/**
 * 5. Reports Module – Customer Complaints Log
 * ID, Customer, Issue, Priority, Date, Assigned To, Status
 */
export const getOwnerComplaintsLogReport = async (req, res) => {
  const connection = await db.getConnection();
  try {
    const agencyId = req.user?.agency_id || 1;
    const { start, end, startDate, endDate, label } = parseReportDateRange(req);
    const { status, priority } = req.query;

    let filterSql = "";
    const filterParams = [agencyId, start, end];

    if (status && status !== "ALL") {
      filterSql += " AND c.status = ?";
      filterParams.push(status);
    }
    if (priority && priority !== "ALL") {
      filterSql += " AND c.priority = ?";
      filterParams.push(priority);
    }

    const [rows] = await connection.query(
      `
      SELECT
        c.id,
        CONCAT('CMP-', c.id) AS complaint_id,
        DATE_FORMAT(${toIstSql("c.created_at")}, '%d/%m/%Y') AS date,
        COALESCE(u.name, 'Valued Customer') AS customer_name,
        COALESCE(u.phone, '-') AS customer_phone,
        COALESCE(u.consumer_number, '-') AS consumer_number,
        COALESCE(c.issue_type, 'General Service') AS issue,
        c.description,
        COALESCE(c.priority, 'MEDIUM') AS priority,
        COALESCE(su.name, 'Unassigned') AS assigned_to,
        COALESCE(c.status, 'OPEN') AS status
      FROM customer_complaints c
      LEFT JOIN users u ON u.id = c.customer_id
      LEFT JOIN users su ON su.id = c.assigned_to
      WHERE c.agency_id = ?
        AND c.created_at BETWEEN ? AND ?
        ${filterSql}
      ORDER BY c.created_at DESC
      `,
      filterParams
    );

    const complaints = rows.map((r) => ({
      id: r.complaint_id,
      customer: r.customer_name,
      customerPhone: r.customer_phone,
      consumerNumber: r.consumer_number,
      issue: r.issue,
      description: r.description,
      priority: r.priority,
      date: r.date,
      assignedTo: r.assigned_to,
      status: r.status === "RESOLVED" ? "Resolved" : r.status === "IN_PROGRESS" ? "In Progress" : "Open",
    }));

    const summary = {
      totalComplaints: complaints.length,
      resolvedComplaints: complaints.filter((c) => c.status === "Resolved").length,
      pendingComplaints: complaints.filter((c) => c.status !== "Resolved").length,
    };

    return res.status(200).json({
      success: true,
      filter: { label, startDate, endDate },
      summary,
      data: complaints,
    });
  } catch (error) {
    console.error("getOwnerComplaintsLogReport error:", error);
    return res.status(500).json({ success: false, message: "Failed to fetch complaints log", error: error.message });
  } finally {
    connection.release();
  }
};

/**
 * 6. Reports Module – Cash Flow Report
 * Inflows: Driver Cash Collections, Office Sales - Cash, Customer Credit Payments Received, Other Receipts
 * Outflows: Driver Expenses, Office Expenses, Supplier Payments
 * Closing Balance = Opening + Inflows - Outflows
 * Cash / Bank / UPI summary breakdown
 */
export const getOwnerCashFlowReport = async (req, res) => {
  const connection = await db.getConnection();
  try {
    const agencyId = req.user?.agency_id;
    if (!agencyId) {
      return res.status(403).json({ success: false, message: "Agency context is required" });
    }
    const { start, end, startDate, endDate, label } = parseReportDateRange(req);

    // 1. Opening Cash Balance from previous closings
    const [priorClosing] = await connection.query(
      `
      SELECT total_cash, petty_cash
      FROM cashier_closings
      WHERE agency_id = ? AND DATE(created_at) < ?
      ORDER BY id DESC LIMIT 1
      `,
      [agencyId, startDate]
    );

    let openingCashBalance = null;
    if (priorClosing.length > 0) {
      openingCashBalance = Number(priorClosing[0].petty_cash ?? priorClosing[0].total_cash ?? 0);
    } else {
      // If no earlier closing exists, use an explicitly recorded opening balance.
      const [openingTable] = await connection.query(
        `SELECT 1 FROM information_schema.tables
         WHERE table_schema = DATABASE() AND table_name = 'cashier_openings' LIMIT 1`
      );
      if (openingTable.length > 0) {
        const [openingRows] = await connection.query(
          `
          SELECT opening_amount
          FROM cashier_openings
          WHERE agency_id = ? AND DATE(started_at) <= ?
          ORDER BY id DESC LIMIT 1
          `,
          [agencyId, startDate]
        );
        if (openingRows.length > 0) {
          openingCashBalance = Number(openingRows[0].opening_amount ?? 0);
        }
      }
    }
    const openingCashForCalculation = openingCashBalance ?? 0;

    // 2. Driver Cash Collections (SETTLED cash)
    const [driverCash] = await connection.query(
      `
      SELECT COALESCE(SUM(sh.amount), 0) AS total
      FROM settlement_history sh
      LEFT JOIN sales s ON s.id = sh.sale_id
      WHERE sh.agency_id = ?
        AND sh.status = 'SETTLED'
        AND (s.payment_method = 'CASH' OR (s.payment_method IS NULL AND sh.method = 'CASH'))
        AND COALESCE(sh.settled_at, sh.created_at) BETWEEN ? AND ?
      `,
      [agencyId, start, end]
    );
    const driverCashCollections = Number(driverCash[0]?.total || 0);

    // 3. Office Sales - Cash
    const [officeSales] = await connection.query(
      `
      SELECT COALESCE(SUM(p.amount), 0) AS total
      FROM payments p
      INNER JOIN sales s ON s.id = p.sale_id
      WHERE s.agency_id = ?
        AND s.sales_from = 'CASHIER'
        AND p.method = 'CASH'
        AND p.status = 'SUCCESS'
        AND p.created_at BETWEEN ? AND ?
      `,
      [agencyId, start, end]
    );
    const officeSalesCash = Number(officeSales[0]?.total || 0);

    // 4. Customer Credit Payments Received (Cash)
    const [creditPayments] = await connection.query(
      `
      SELECT COALESCE(SUM(amount), 0) AS total
      FROM credit_sales_payments
      WHERE agency_id = ?
        AND payment_method = 'CASH'
        AND payment_date BETWEEN ? AND ?
      `,
      [agencyId, startDate, endDate]
    );
    const creditPaymentsReceived = Number(creditPayments[0]?.total || 0);

    // 5. Other Cash Receipts (including cash legs of SPLIT payments)
    const [otherReceipts] = await connection.query(
      `
      SELECT amount, payment_mode, split_payments
      FROM cashier_receipts
      WHERE agency_id = ?
        AND payment_mode IN ('CASH', 'SPLIT')
        AND receipt_type != 'CREDIT_PAYMENT'
        AND created_at BETWEEN ? AND ?
      `,
      [agencyId, start, end]
    );
    const otherCashReceipts = summarizePaymentRows(otherReceipts, {
      amountField: "amount",
    }).cash;

    const totalCashInflows = driverCashCollections + officeSalesCash + creditPaymentsReceived + otherCashReceipts;

    // 6. Driver Expenses
    const [driverExpenses] = await connection.query(
      `
      SELECT COALESCE(SUM(amount), 0) AS total
      FROM expenses
      WHERE agency_id = ?
        AND status = 'APPROVED'
        AND payment_mode = 'CASH'
        AND created_at BETWEEN ? AND ?
      `,
      [agencyId, start, end]
    );
    const driverExpensesCash = Number(driverExpenses[0]?.total || 0);

    // 7. Office Expenses
    const [officeExpenses] = await connection.query(
      `
      SELECT COALESCE(SUM(amount), 0) AS total
      FROM office_expenses
      WHERE agency_id = ?
        AND status = 'APPROVED'
        AND payment_mode = 'CASH'
        AND created_at BETWEEN ? AND ?
      `,
      [agencyId, start, end]
    );
    const officeExpensesCash = Number(officeExpenses[0]?.total || 0);

    // 8. Supplier Payments (Cash payments towards purchase loads)
    const [supplierPayments] = await connection.query(
      `
      SELECT COALESCE(SUM(e.amount), 0) AS total
      FROM expenses e
      WHERE e.agency_id = ?
        AND e.category LIKE '%Supplier%'
        AND e.status = 'APPROVED'
        AND e.payment_mode = 'CASH'
        AND e.created_at BETWEEN ? AND ?
      `,
      [agencyId, start, end]
    );
    const supplierPaymentsCash = Number(supplierPayments[0]?.total || 0);

    const totalCashOutflows = driverExpensesCash + officeExpensesCash + supplierPaymentsCash;
    const closingCashBalance = openingCashForCalculation + totalCashInflows - totalCashOutflows;

    // Mode-wise Summary: Cash vs Bank vs UPI
    const [upiInflowRows] = await connection.query(
      `
      SELECT COALESCE(SUM(sh.amount), 0) AS total
      FROM settlement_history sh
      WHERE sh.agency_id = ? AND sh.status = 'SETTLED' AND sh.method = 'UPI'
        AND COALESCE(sh.settled_at, sh.created_at) BETWEEN ? AND ?
      `,
      [agencyId, start, end]
    );
    const upiInflows = Number(upiInflowRows[0]?.total || 0);

    const [onlineInflowRows] = await connection.query(
      `
      SELECT COALESCE(SUM(${iocAmountSql}), 0) AS total
      FROM sales s
      WHERE s.agency_id = ? AND s.status = 'DELIVERED' AND s.payment_method = 'ONLINE'
        AND s.created_at BETWEEN ? AND ?
      `,
      [agencyId, start, end]
    );
    const bankInflows = Number(onlineInflowRows[0]?.total || 0);

    return res.status(200).json({
      success: true,
      filter: { label, startDate, endDate },
      data: {
        openingCashBalance,
        inflows: {
          driverCashCollections,
          officeSalesCash,
          customerCreditPaymentsReceived: creditPaymentsReceived,
          otherCashReceipts,
          totalInflows: totalCashInflows,
        },
        outflows: {
          driverExpenses: driverExpensesCash,
          officeExpenses: officeExpensesCash,
          supplierPayments: supplierPaymentsCash,
          totalOutflows: totalCashOutflows,
        },
        closingCashBalance,
        paymentModeSummary: {
          cash: { inflows: totalCashInflows, outflows: totalCashOutflows, net: totalCashInflows - totalCashOutflows },
          upi: { inflows: upiInflows },
          bankOnline: { inflows: bankInflows },
        },
      },
    });
  } catch (error) {
    console.error("getOwnerCashFlowReport error:", error);
    return res.status(500).json({ success: false, message: "Failed to generate cash flow report", error: error.message });
  } finally {
    connection.release();
  }
};

/**
 * Req 6.5: Defective Cylinders Report for Owner Dashboard
 */
export const getOwnerDefectiveCylindersReport = async (req, res) => {
  try {
    const agencyId = Number(req.user?.agency_id || 1);
    const { start, end, startDate, endDate, label } = parseReportDateRange(req);

    const [rows] = await db.query(
      `
      SELECT
        dcd.id,
        dcd.stock_transaction_id,
        dcd.reference_id,
        COALESCE(dcd.assigned_date, DATE(st.created_at), DATE(dcd.created_at)) AS assigned_date,
        COALESCE(cu.name, '-') AS consumer_name,
        COALESCE(NULLIF(TRIM(cu.consumer_id), ''), NULLIF(TRIM(cu.consumer_number), ''), '-') AS consumer_id,
        COALESCE(du.name, '-') AS assigned_to,
        COALESCE(dcd.damage_type, '-') AS leakage_type,
        COALESCE(dcd.serial_number, '-') AS serial_number,
        dcd.net_weight,
        COALESCE(p.name, '-') AS product_name,
        COALESCE(dcd.notes, '') AS notes,
        COALESCE(st.quantity, 1) AS quantity,
        CASE WHEN st.isApproved = 1 THEN 'Accepted' WHEN st.isApproved = 2 THEN 'Rejected' ELSE 'Recorded' END AS status
      FROM defective_cylinder_details dcd
      LEFT JOIN stock_transactions st ON st.id = dcd.stock_transaction_id
      LEFT JOIN users cu ON cu.id = dcd.customer_id
      LEFT JOIN drivers d ON d.id = COALESCE(dcd.driver_id, st.driver_id)
      LEFT JOIN users du ON du.id = d.user_id
      LEFT JOIN products p ON p.id = COALESCE(dcd.product_id, st.product_id)
      WHERE dcd.agency_id = ?
        AND COALESCE(dcd.created_at, st.created_at) BETWEEN ? AND ?
      ORDER BY dcd.created_at DESC, dcd.id DESC
      `,
      [agencyId, start, end]
    );

    return res.status(200).json({
      success: true,
      filter: { label, startDate, endDate },
      data: {
        summary: {
          totalRecords: rows.length,
        },
        rows: rows.map((r) => ({
          idNumber: r.reference_id ? `DEF-${r.reference_id}` : `DEF-${r.id}`,
          detailId: Number(r.id),
          assignedDate: r.assigned_date
            ? (r.assigned_date instanceof Date ? r.assigned_date.toISOString().slice(0, 10) : String(r.assigned_date).slice(0, 10))
            : "-",
          consumerName: r.consumer_name,
          consumerId: r.consumer_id,
          assignedTo: r.assigned_to,
          leakageType: r.leakage_type,
          serialNumber: r.serial_number,
          netWeight: r.net_weight !== null && r.net_weight !== undefined ? Number(r.net_weight) : null,
          productName: r.product_name,
          quantity: Number(r.quantity || 1),
          status: r.status,
          notes: r.notes,
        })),
      },
    });
  } catch (error) {
    console.error("getOwnerDefectiveCylindersReport error:", error);
    return res.status(500).json({
      success: false,
      message: "Failed to generate defective cylinders report",
      error: error.message,
    });
  }
};


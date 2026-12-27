import { cylinderSql, iocAmountSql } from "../utils/onlineAmounts.js";
import db from "../config/db.js";

const round2 = (v) => Math.round(Number(v || 0) * 100) / 100;

const resolveDateRange = (query = {}) => {
  const today = new Date().toISOString().slice(0, 10);
  const rawStart = String(query.startDate || query.date || today).trim();
  const rawEnd = String(query.endDate || query.date || rawStart).trim();
  const startDate = /^\d{4}-\d{2}-\d{2}$/.test(rawStart) ? rawStart : today;
  const endDate = /^\d{4}-\d{2}-\d{2}$/.test(rawEnd) ? rawEnd : startDate;
  return startDate <= endDate
    ? { startDate, endDate }
    : { startDate: endDate, endDate: startDate };
};

/**
 * Req 11: Deposits Report (for New Connection Deposit In and Transfer Deposit Out)
 * Shared by both Cashier Dashboard and Owner Dashboard.
 */
export const getDepositsReport = async (req, res) => {
  try {
    const agencyId = Number(req.user?.agency_id || 1);
    const { startDate, endDate } = resolveDateRange(req.query);

    const [newConnRows] = await db.query(
      `
      SELECT
        cnc.id,
        DATE_FORMAT(COALESCE(cnc.paid_at, cnc.created_at), '%Y-%m-%d') AS tx_date,
        COALESCE(u.consumer_number, '-') AS consumer_number,
        COALESCE(u.name, '-') AS customer_name,
        COALESCE(cnc.deposit_amount, 0) AS deposit_in,
        0 AS deposit_out,
        'NEW_CONNECTION' AS source_type,
        cnc.payment_status AS status,
        COALESCE(cnc.payment_mode, '-') AS payment_mode,
        COALESCE(cnc.paid_at, cnc.created_at) AS sort_ts
      FROM customer_new_connections cnc
      LEFT JOIN users u ON u.id = cnc.user_id
      WHERE cnc.agency_id = ?
        AND DATE(COALESCE(cnc.paid_at, cnc.created_at)) BETWEEN ? AND ?
      ORDER BY sort_ts DESC, cnc.id DESC
      `,
      [agencyId, startDate, endDate]
    );

    const [transferRows] = await db.query(
      `
      SELECT
        t.id,
        DATE_FORMAT(COALESCE(t.updated_at, t.created_at), '%Y-%m-%d') AS tx_date,
        COALESCE(u.consumer_number, '-') AS consumer_number,
        COALESCE(u.name, '-') AS customer_name,
        0 AS deposit_in,
        COALESCE(t.deposit_liability, 0) AS deposit_out,
        'TRANSFER' AS source_type,
        t.status AS status,
        COALESCE(t.payment_mode, '-') AS payment_mode,
        COALESCE(t.updated_at, t.created_at) AS sort_ts
      FROM customer_connection_transfers t
      LEFT JOIN users u ON u.id = t.existing_customer_id
      WHERE t.agency_id = ?
        AND t.status <> 'REJECTED'
        AND DATE(COALESCE(t.updated_at, t.created_at)) BETWEEN ? AND ?
      ORDER BY sort_ts DESC, t.id DESC
      `,
      [agencyId, startDate, endDate]
    );

    const rows = [...newConnRows, ...transferRows]
      .sort((a, b) => new Date(b.sort_ts).getTime() - new Date(a.sort_ts).getTime())
      .map((r) => ({
        id: `${r.source_type}-${r.id}`,
        recordId: Number(r.id),
        date: r.tx_date,
        consumerNumber: r.consumer_number || "-",
        customerName: r.customer_name || "-",
        depositIn: round2(r.deposit_in),
        depositOut: round2(r.deposit_out),
        sourceType: r.source_type === "NEW_CONNECTION" ? "New Connection" : "Transfer",
        status: r.status,
        paymentMode: r.payment_mode || "-",
      }));

    const totalDepositIn = round2(rows.reduce((sum, r) => sum + r.depositIn, 0));
    const totalDepositOut = round2(rows.reduce((sum, r) => sum + r.depositOut, 0));

    return res.status(200).json({
      success: true,
      data: {
        startDate,
        endDate,
        summary: {
          totalDepositIn,
          totalDepositOut,
          netDeposit: round2(totalDepositIn - totalDepositOut),
          newConnectionCount: newConnRows.length,
          transferCount: transferRows.length,
          totalRecords: rows.length,
        },
        rows,
      },
    });
  } catch (error) {
    console.error("getDepositsReport error:", error);
    return res.status(500).json({
      success: false,
      message: "Failed to load deposits report",
      error: error.message,
    });
  }
};

/**
 * Req 13: Online Sales Bulk Reconciliation & Online/Credit summary for Cashier Dashboard
 */
export const getCashierOnlineSalesOverview = async (req, res) => {
  try {
    const agencyId = Number(req.user?.agency_id || 1);
    const { startDate, endDate } = resolveDateRange(req.query);

    const [onlineSalesRows] = await db.query(
      `
      SELECT
        s.id,
        s.booking_number,
        DATE_FORMAT(COALESCE(s.delivered_at, s.created_at), '%Y-%m-%d %H:%i') AS sale_date,
        COALESCE(cu.name, 'Customer') AS customer_name,
        COALESCE(cu.consumer_number, '-') AS consumer_number,
        COALESCE(du.name, '-') AS driver_name,
        ${iocAmountSql} AS total_amount,
        ${cylinderSql} AS cylinder_amount,
        s.transportation_cash,
        COALESCE(s.transportation_charge_tax, 0) AS transport_tax,
        COALESCE(s.transportation_charge, 0) AS transportation_charge,
        (
          SELECT GROUP_CONCAT(CONCAT(p.name, ' x ', si.quantity) ORDER BY p.name SEPARATOR ', ')
          FROM sales_items si
          INNER JOIN products p ON p.id = si.product_id
          WHERE si.sale_id = s.id
        ) AS items_summary
      FROM sales s
      LEFT JOIN users cu ON cu.id = s.customer_id
      LEFT JOIN drivers d ON d.id = s.driver_id
      LEFT JOIN users du ON du.id = d.user_id
      WHERE s.agency_id = ?
        AND s.payment_method = 'ONLINE'
        AND s.status = 'DELIVERED'
        AND DATE(COALESCE(s.delivered_at, s.created_at)) BETWEEN ? AND ?
      ORDER BY COALESCE(s.delivered_at, s.created_at) DESC, s.id DESC
      `,
      [agencyId, startDate, endDate]
    );

    const [reconRows] = await db.query(
      `
      SELECT
        osr.*,
        DATE_FORMAT(osr.reconciliation_date, '%Y-%m-%d') AS reconciliation_date_str,
        DATE_FORMAT(osr.period_start, '%Y-%m-%d') AS period_start_str,
        DATE_FORMAT(osr.period_end, '%Y-%m-%d') AS period_end_str,
        u.name AS recorded_by_name
      FROM online_sales_reconciliations osr
      LEFT JOIN users u ON u.id = osr.recorded_by
      WHERE osr.agency_id = ?
      ORDER BY osr.reconciliation_date DESC, osr.id DESC
      `,
      [agencyId]
    );

    const expectedTotal = round2(
      onlineSalesRows.reduce((sum, r) => sum + Number(r.total_amount || 0), 0)
    );
    const totalReconciledReceived = round2(
      reconRows
        .filter((r) => {
          const ps = String(r.period_start_str || "").slice(0, 10);
          const pe = String(r.period_end_str || "").slice(0, 10);
          return ps <= endDate && pe >= startDate;
        })
        .reduce((sum, r) => sum + Number(r.received_amount || 0), 0)
    );

    return res.status(200).json({
      success: true,
      data: {
        startDate,
        endDate,
        summary: {
          onlineSalesCount: onlineSalesRows.length,
          expectedTotal,
          totalReceivedFromIoc: totalReconciledReceived,
          pendingDifference: round2(expectedTotal - totalReconciledReceived),
        },
        sales: onlineSalesRows.map((r) => ({
          id: Number(r.id),
          bookingNumber: r.booking_number || "-",
          saleDate: r.sale_date,
          customerName: r.customer_name,
          consumerNumber: r.consumer_number,
          driverName: r.driver_name,
          itemsSummary: r.items_summary || "-",
          totalAmount: round2(r.total_amount),
          cylinderAmount: round2(r.cylinder_amount),
          transportationCharge: round2(r.transportation_charge),
          transportationTax: round2(r.transport_tax),
          transportationCash: Number(r.transportation_cash) === 1,
        })),
        reconciliations: reconRows.map((r) => ({
          id: Number(r.id),
          reconciliationDate: r.reconciliation_date_str || String(r.reconciliation_date || "").slice(0, 10),
          periodStart: r.period_start_str || String(r.period_start || "").slice(0, 10),
          periodEnd: r.period_end_str || String(r.period_end || "").slice(0, 10),
          expectedAmount: round2(r.expected_amount),
          receivedAmount: round2(r.received_amount),
          differenceAmount: round2(r.difference_amount),
          referenceNo: r.reference_no || "-",
          notes: r.notes || "",
          status: r.status,
          recordedByName: r.recorded_by_name || "Cashier",
          createdAt: r.created_at,
        })),
      },
    });
  } catch (error) {
    console.error("getCashierOnlineSalesOverview error:", error);
    return res.status(500).json({
      success: false,
      message: "Failed to load online sales overview",
      error: error.message,
    });
  }
};

export const reconcileCashierOnlineSales = async (req, res) => {
  try {
    const agencyId = Number(req.user?.agency_id || 1);
    const { startDate, endDate } = resolveDateRange({
      startDate: req.body.period_start || req.body.periodStart || req.body.startDate,
      endDate: req.body.period_end || req.body.periodEnd || req.body.endDate,
    });
    const rawReconDate = String(
      req.body.reconciliation_date || req.body.reconciliationDate || ""
    ).trim();
    const reconciliationDate = /^\d{4}-\d{2}-\d{2}$/.test(rawReconDate)
      ? rawReconDate
      : new Date().toISOString().slice(0, 10);
    const receivedAmount = round2(req.body.received_amount ?? req.body.receivedAmount);
    const referenceNo = String(req.body.reference_no || req.body.referenceNo || "").trim() || null;
    const notes = String(req.body.notes || "").trim() || null;

    if (receivedAmount < 0 || !Number.isFinite(receivedAmount)) {
      return res.status(400).json({
        success: false,
        message: "Received amount from IOC must be a valid non-negative number",
      });
    }

    const [[expRow]] = await db.query(
      `
      SELECT COALESCE(SUM(${iocAmountSql}), 0) AS expected_total
      FROM sales s
      WHERE s.agency_id = ?
        AND s.payment_method = 'ONLINE'
        AND s.status = 'DELIVERED'
        AND DATE(COALESCE(s.delivered_at, s.created_at)) BETWEEN ? AND ?
      `,
      [agencyId, startDate, endDate]
    );

    const expectedAmount = round2(expRow?.expected_total || 0);
    const differenceAmount = round2(receivedAmount - expectedAmount);
    const status =
      Math.abs(differenceAmount) < 0.01
        ? "MATCHED"
        : differenceAmount < 0
        ? "SHORT"
        : "EXCESS";

    const [insertRes] = await db.query(
      `
      INSERT INTO online_sales_reconciliations (
        agency_id, reconciliation_date, period_start, period_end,
        expected_amount, received_amount, difference_amount,
        reference_no, notes, status, recorded_by
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `,
      [
        agencyId,
        reconciliationDate,
        startDate,
        endDate,
        expectedAmount,
        receivedAmount,
        differenceAmount,
        referenceNo,
        notes,
        status,
        req.user?.id || null,
      ]
    );

    return res.status(201).json({
      success: true,
      message: `Online sales reconciliation saved (${status}).`,
      data: {
        id: insertRes.insertId,
        reconciliationDate,
        periodStart: startDate,
        periodEnd: endDate,
        expectedAmount,
        receivedAmount,
        differenceAmount,
        status,
      },
    });
  } catch (error) {
    console.error("reconcileCashierOnlineSales error:", error);
    return res.status(500).json({
      success: false,
      message: "Failed to save online sales reconciliation",
      error: error.message,
    });
  }
};

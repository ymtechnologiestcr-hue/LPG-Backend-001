import db from "../config/db.js";
import { resolvePublicMediaUrl } from "../utils/mediaUrl.js";
import {
  getAgencyProductFilterParams,
  getAgencyProductSqlFilter,
  resolveOrCreateAgencyStockAreaId,
  upsertAgencyStockRow,
} from "../utils/agencyStockScope.js";
import { recordPurchaseInDailySnapshot } from "../utils/stockLedger.js";

const toNum = (v) => {
  const n = Number(v || 0);
  return Number.isFinite(n) ? n : 0;
};

const round2 = (v) => Math.round(toNum(v) * 100) / 100;

export const getCashierPurchaseCatalog = async (req, res) => {
  try {
    const agencyId = Number(req.user?.agency_id || 1);
    const [rows] = await db.query(
      `
      SELECT
        p.id,
        p.name,
        p.type,
        p.price,
        p.category_id,
        COALESCE(c.name, CASE WHEN p.type = 'COMMERCIAL' THEN 'Commercial' ELSE 'Domestic' END) AS category_name,
        COALESCE(c.is_office_only, 0) AS category_is_office_only,
        COALESCE(p.is_office_only, 0) AS product_is_office_only
      FROM products p
      LEFT JOIN categories c ON c.id = p.category_id
      WHERE ${getAgencyProductSqlFilter("p")}
      ORDER BY COALESCE(c.name, p.type) ASC, p.name ASC
      `,
      getAgencyProductFilterParams(agencyId)
    );

    return res.status(200).json({
      success: true,
      data: rows.map((r) => ({
        id: Number(r.id),
        name: r.name,
        type: r.type,
        price: r.price !== null && r.price !== undefined ? Number(r.price) : 0,
        categoryId: r.category_id ? Number(r.category_id) : null,
        categoryName: r.category_name || "General",
        isOfficeOnly:
          Number(r.category_is_office_only || 0) === 1 ||
          Number(r.product_is_office_only || 0) === 1 ||
          ["NFRA", "NFR"].includes(String(r.category_name || "").trim().toUpperCase()),
      })),
    });
  } catch (error) {
    console.error("getCashierPurchaseCatalog error:", error);
    return res.status(500).json({
      success: false,
      message: "Failed to load purchase item catalog",
      error: error.message,
    });
  }
};

export const getCashierDriverPurchases = async (req, res) => {
  try {
    const agencyId = Number(req.user?.agency_id || 1);
    const startDate = String(req.query.startDate || "").trim();
    const endDate = String(req.query.endDate || "").trim();
    const statusFilter = String(req.query.status || "ALL").trim().toUpperCase();

    const params = [agencyId];
    let where = "WHERE pl.agency_id = ? AND pl.status IN ('PENDING','APPROVED')";

    if (/^\d{4}-\d{2}-\d{2}$/.test(startDate) && /^\d{4}-\d{2}-\d{2}$/.test(endDate)) {
      where += " AND DATE(pl.created_at) BETWEEN ? AND ?";
      params.push(startDate, endDate);
    }

    if (["PENDING", "PARTIAL", "SETTLED"].includes(statusFilter)) {
      where += " AND COALESCE(pl.settlement_status, 'PENDING') = ?";
      params.push(statusFilter);
    }

    const [rows] = await db.query(
      `
      SELECT
        pl.id,
        pl.load_number,
        pl.trip_id,
        pt.trip_number,
        pl.invoice_number,
        pl.invoice_url,
        pl.total_quantity,
        pl.status AS load_status,
        pl.invoice_amount,
        pl.taxable_value,
        pl.gst_amount,
        pl.settlement_mode,
        COALESCE(pl.settlement_status, 'PENDING') AS settlement_status,
        COALESCE(pl.amount_paid, 0) AS amount_paid,
        pl.cashier_remarks,
        pl.settled_at,
        pl.created_at,
        u.name AS driver_name,
        su.name AS settled_by_name,
        (
          SELECT JSON_ARRAYAGG(JSON_OBJECT(
            'id', pli.id, 'name', p.name, 'quantity', pli.quantity, 'amount', pli.purchase_amount
          ))
          FROM purchase_load_items pli
          INNER JOIN products p ON p.id = pli.product_id
          WHERE pli.load_id = pl.id
        ) AS line_items
      FROM purchase_loads pl
      LEFT JOIN purchase_trips pt ON pt.id = pl.trip_id
      LEFT JOIN users u ON u.id = pl.created_by
      LEFT JOIN users su ON su.id = pl.settled_by
      ${where}
      ORDER BY
        CASE WHEN pl.invoice_amount IS NULL THEN 0 WHEN COALESCE(pl.settlement_status, 'PENDING') <> 'SETTLED' THEN 1 ELSE 2 END,
        pl.created_at DESC,
        pl.id DESC
      `,
      params
    );

    const data = rows.map((r) => {
      const items = (typeof r.line_items === "string" ? JSON.parse(r.line_items) : r.line_items || [])
        .sort((a, b) => a.id - b.id)
        .map(item => ({ ...item, rate: item.amount == null || !item.quantity ? null : round2(item.amount / item.quantity) }));
      const invoiceAmount = r.invoice_amount !== null ? round2(r.invoice_amount) : null;
      const amountPaid = round2(r.amount_paid);
      const pendingAmount = invoiceAmount !== null ? round2(Math.max(0, invoiceAmount - amountPaid)) : 0;
      return {
        id: Number(r.id),
        loadLabel: `Load-${r.load_number || r.id}`,
        tripId: r.trip_id ? Number(r.trip_id) : null,
        tripLabel: r.trip_number ? `Trip #${r.trip_number}` : r.trip_id ? `Trip #${r.trip_id}` : "-",
        driverName: r.driver_name || "Purchase Driver",
        invoiceNumber: r.invoice_number || "-",
        invoiceUrl: r.invoice_url ? resolvePublicMediaUrl(r.invoice_url) : null,
        totalQuantity: Number(r.total_quantity || 0),
        items,
        itemsSummary: items.map(item => `${item.name} x ${item.quantity}`).join(", ") || "-",
        loadStatus: r.load_status,
        invoiceAmount,
        taxableValue: r.taxable_value !== null ? round2(r.taxable_value) : null,
        gstAmount: r.gst_amount !== null ? round2(r.gst_amount) : null,
        settlementMode: r.settlement_mode || null,
        settlementStatus: r.settlement_status || "PENDING",
        amountPaid,
        pendingAmount,
        cashierRemarks: r.cashier_remarks || "",
        settledByName: r.settled_by_name || null,
        settledAt: r.settled_at || null,
        createdAt: r.created_at,
      };
    });

    return res.status(200).json({ success: true, data });
  } catch (error) {
    console.error("getCashierDriverPurchases error:", error);
    return res.status(500).json({
      success: false,
      message: "Failed to load driver purchases",
      error: error.message,
    });
  }
};

export const settleCashierDriverPurchase = async (req, res) => {
  const connection = await db.getConnection();
  try {
    const agencyId = Number(req.user?.agency_id || 1);
    const loadId = Number(req.params.loadId);
    let invoiceAmount = round2(req.body.invoice_amount ?? req.body.invoiceAmount);
    const lines = req.body.items;
    if (lines !== undefined) {
      if (!Array.isArray(lines) || !lines.length ||
          lines.some(line => !Number.isSafeInteger(line?.id) || !/^\d{1,10}(?:\.\d{1,2})?$/.test(String(line.amount)))) {
        return res.status(400).json({ success: false, message: "Enter a valid amount for every item." });
      }
      invoiceAmount = lines.reduce((sum, line) => sum + Math.round(Number(line.amount) * 100), 0) / 100;
    }
    const taxableValue =
      req.body.taxable_value !== undefined && req.body.taxable_value !== ""
        ? round2(req.body.taxable_value)
        : null;
    const gstAmount =
      req.body.gst_amount !== undefined && req.body.gst_amount !== ""
        ? round2(req.body.gst_amount)
        : null;
    const settlementMode = String(req.body.settlement_mode || req.body.settlementMode || "CASH")
      .trim()
      .toUpperCase();
    const cashierRemarks = String(req.body.cashier_remarks || req.body.remarks || "").trim() || null;

    if (!loadId) {
      return res.status(400).json({ success: false, message: "Valid loadId is required" });
    }
    if (!invoiceAmount || invoiceAmount <= 0) {
      return res.status(400).json({ success: false, message: "Purchase invoice amount must be greater than 0" });
    }
    if (!["CASH", "BANK", "CREDIT"].includes(settlementMode)) {
      return res.status(400).json({ success: false, message: "settlement_mode must be CASH, BANK, or CREDIT" });
    }

    await connection.beginTransaction();

    const [[load]] = await connection.query(
      `SELECT id, invoice_amount, settlement_mode, settlement_status, amount_paid
       FROM purchase_loads WHERE id = ? AND agency_id = ? LIMIT 1 FOR UPDATE`,
      [loadId, agencyId]
    );
    if (!load) {
      await connection.rollback();
      return res.status(404).json({ success: false, message: "Purchase load not found" });
    }

    if (lines) {
      const [items] = await connection.query(
        "SELECT id, quantity FROM purchase_load_items WHERE load_id = ? FOR UPDATE", [loadId]
      );
      const submitted = new Map(lines.map(line => [line.id, line]));
      if (lines.length !== items.length || items.some(item =>
        !submitted.has(item.id) || item.quantity <= 0 || Number(submitted.get(item.id).quantity) !== item.quantity
      )) {
        await connection.rollback();
        return res.status(409).json({ success: false, message: "Invoice items changed. Refresh the purchase and try again." });
      }
      for (const item of items) {
        await connection.query(
          "UPDATE purchase_load_items SET purchase_amount = ? WHERE id = ? AND load_id = ?",
          [submitted.get(item.id).amount, item.id, loadId]
        );
      }
    } else if (round2(load.invoice_amount) !== invoiceAmount) {
      // A legacy total-only client cannot supply a reliable breakdown.
      await connection.query("UPDATE purchase_load_items SET purchase_amount = NULL WHERE load_id = ?", [loadId]);
    }

    const isCredit = settlementMode === "CREDIT";
    const paidOnCredit = load.settlement_mode === "CREDIT" ? round2(load.amount_paid) : 0;
    if (paidOnCredit > 0 && (!isCredit || invoiceAmount < paidOnCredit)) {
      await connection.rollback();
      return res.status(409).json({ success: false, message: "Keep this invoice on credit and cover all payments already recorded." });
    }
    const initialPaid = isCredit ? paidOnCredit : invoiceAmount;
    const nextStatus = initialPaid >= invoiceAmount ? "SETTLED" : initialPaid ? "PARTIAL" : "PENDING";

    await connection.query(
      `
      UPDATE purchase_loads
      SET invoice_amount = ?,
          taxable_value = ?,
          gst_amount = ?,
          settlement_mode = ?,
          settlement_status = ?,
          amount_paid = ?,
          settled_by = ?,
          settled_at = NOW(),
          cashier_remarks = ?
      WHERE id = ? AND agency_id = ?
      `,
      [
        invoiceAmount,
        taxableValue,
        gstAmount,
        settlementMode,
        nextStatus,
        initialPaid,
        req.user?.id || null,
        cashierRemarks,
        loadId,
        agencyId,
      ]
    );

    await connection.commit();
    return res.status(200).json({
      success: true,
      message: isCredit
        ? "Driver purchase recorded on credit."
        : `Driver purchase settled via ${settlementMode}.`,
      data: {
        id: loadId,
        invoiceAmount,
        settlementMode,
        settlementStatus: nextStatus,
        amountPaid: initialPaid,
        pendingAmount: round2(invoiceAmount - initialPaid),
      },
    });
  } catch (error) {
    await connection.rollback();
    console.error("settleCashierDriverPurchase error:", error);
    return res.status(500).json({
      success: false,
      message: "Failed to record driver purchase amount",
      error: error.message,
    });
  } finally {
    connection.release();
  }
};

export const getCashierOfficePurchases = async (req, res) => {
  try {
    const agencyId = Number(req.user?.agency_id || 1);
    const startDate = String(req.query.startDate || "").trim();
    const endDate = String(req.query.endDate || "").trim();
    const statusFilter = String(req.query.status || "ALL").trim().toUpperCase();

    const params = [agencyId];
    let where = "WHERE op.agency_id = ?";

    if (/^\d{4}-\d{2}-\d{2}$/.test(startDate) && /^\d{4}-\d{2}-\d{2}$/.test(endDate)) {
      where += " AND op.purchase_date BETWEEN ? AND ?";
      params.push(startDate, endDate);
    }

    if (["PENDING", "PARTIAL", "SETTLED"].includes(statusFilter)) {
      where += " AND op.settlement_status = ?";
      params.push(statusFilter);
    }

    const [rows] = await db.query(
      `
      SELECT op.*, u.name AS created_by_name
      FROM office_purchases op
      LEFT JOIN users u ON u.id = op.created_by
      ${where}
      ORDER BY op.purchase_date DESC, op.id DESC
      `,
      params
    );

    const data = rows.map((r) => {
      const totalAmount = round2(r.total_amount);
      const amountPaid = round2(r.amount_paid);
      return {
        id: Number(r.id),
        purchaseNumber: r.purchase_number || `OP-${r.id}`,
        partyName: r.party_name,
        invoiceNumber: r.invoice_number || "-",
        productId: r.product_id ? Number(r.product_id) : null,
        categoryName: r.category_name || "-",
        itemName: r.item_name,
        rate: round2(r.rate),
        quantity: toNum(r.quantity),
        gstRate: round2(r.gst_rate),
        taxableValue: round2(r.taxable_value),
        gstAmount: round2(r.gst_amount),
        totalAmount,
        settlementMode: r.settlement_mode,
        settlementStatus: r.settlement_status,
        amountPaid,
        pendingAmount: round2(Math.max(0, totalAmount - amountPaid)),
        purchaseDate: r.purchase_date,
        notes: r.notes || "",
        createdByName: r.created_by_name || "Cashier",
        createdAt: r.created_at,
      };
    });

    return res.status(200).json({ success: true, data });
  } catch (error) {
    console.error("getCashierOfficePurchases error:", error);
    return res.status(500).json({
      success: false,
      message: "Failed to load office purchases",
      error: error.message,
    });
  }
};

export const createCashierOfficePurchase = async (req, res) => {
  const connection = await db.getConnection();
  try {
    const agencyId = Number(req.user?.agency_id || 1);
    const partyName = String(req.body.party_name || req.body.partyName || "").trim();
    const invoiceNumber = String(req.body.invoice_number || req.body.invoiceNumber || "").trim() || null;
    const productId = req.body.product_id || req.body.productId ? Number(req.body.product_id || req.body.productId) : null;
    let categoryName = String(req.body.category_name || req.body.categoryName || "").trim() || null;
    let itemName = String(req.body.item_name || req.body.itemName || "").trim();
    const rate = round2(req.body.rate);
    const quantity = toNum(req.body.quantity);
    const gstRate = round2(req.body.gst_rate ?? req.body.gstRate ?? 0);
    const settlementMode = String(req.body.settlement_mode || req.body.settlementMode || "CASH")
      .trim()
      .toUpperCase();
    const rawDate = String(req.body.purchase_date || req.body.purchaseDate || "").trim();
    const purchaseDate = /^\d{4}-\d{2}-\d{2}$/.test(rawDate)
      ? rawDate
      : new Date().toISOString().slice(0, 10);
    const notes = String(req.body.notes || "").trim() || null;
    const updateStock = req.body.update_stock !== false;

    if (!partyName) {
      return res.status(400).json({ success: false, message: "Party name is required" });
    }
    if (rate <= 0 || quantity <= 0) {
      return res.status(400).json({ success: false, message: "Rate and quantity must be greater than 0" });
    }
    if (!Number.isFinite(gstRate) || gstRate < 0 || gstRate > 100) {
      return res.status(400).json({ success: false, message: "GST rate must be between 0 and 100" });
    }
    if (!["CASH", "BANK", "CREDIT"].includes(settlementMode)) {
      return res.status(400).json({ success: false, message: "settlement_mode must be CASH, BANK, or CREDIT" });
    }

    await connection.beginTransaction();

    if (productId) {
      const [[prod]] = await connection.query(
        `SELECT p.id, p.name, c.name AS category_name
         FROM products p LEFT JOIN categories c ON c.id = p.category_id
         WHERE p.id = ? LIMIT 1`,
        [productId]
      );
      if (prod) {
        if (!itemName) itemName = prod.name;
        if (!categoryName) categoryName = prod.category_name || "General";
      }
    }

    if (!itemName) {
      await connection.rollback();
      return res.status(400).json({ success: false, message: "Item name is required" });
    }

    const taxableValue = round2(rate * quantity);
    const gstAmount = round2((taxableValue * gstRate) / 100);
    const totalAmount = round2(taxableValue + gstAmount);
    const isCredit = settlementMode === "CREDIT";
    const amountPaid = isCredit ? 0 : totalAmount;
    const settlementStatus = isCredit ? "PENDING" : "SETTLED";

    const [insertRes] = await connection.query(
      `
      INSERT INTO office_purchases (
        agency_id, party_name, invoice_number, product_id, category_name, item_name,
        rate, quantity, gst_rate, taxable_value, gst_amount, total_amount,
        settlement_mode, settlement_status, amount_paid, purchase_date, notes, created_by
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `,
      [
        agencyId,
        partyName,
        invoiceNumber,
        productId,
        categoryName,
        itemName,
        rate,
        quantity,
        gstRate,
        taxableValue,
        gstAmount,
        totalAmount,
        settlementMode,
        settlementStatus,
        amountPaid,
        purchaseDate,
        notes,
        req.user?.id || null,
      ]
    );

    const purchaseId = insertRes.insertId;
    const purchaseNumber = `OP-${String(purchaseId).padStart(4, "0")}`;
    await connection.query(
      `UPDATE office_purchases SET purchase_number = ? WHERE id = ?`,
      [purchaseNumber, purchaseId]
    );

    // Sync stock for linked item (e.g. NFRA tubes / regulators / accessories)
    if (productId && updateStock) {
      const stockAreaId = await resolveOrCreateAgencyStockAreaId(connection, agencyId);
      const [[existingStock]] = await connection.query(
        `SELECT quantity, system_quantity, empty_quantity, system_empty_quantity
         FROM stock WHERE product_id = ? AND agency_id = ?
         ORDER BY (stock_area_id = ?) DESC, id ASC LIMIT 1 FOR UPDATE`,
        [productId, agencyId, stockAreaId]
      );
      const addQty = Math.round(quantity);
      if (addQty > 0) {
        await upsertAgencyStockRow(connection, {
          agencyId,
          productId,
          stockAreaId,
          quantity: Number(existingStock?.quantity || 0) + addQty,
          systemQuantity: Number(existingStock?.system_quantity || 0) + addQty,
          emptyQuantity: Number(existingStock?.empty_quantity || 0),
          systemEmptyQuantity: Number(existingStock?.system_empty_quantity || 0),
        });
        await connection.query(
          `INSERT INTO stock_transactions
           (product_id, stock_area_id, type, quantity, isApproved, reference_id, created_by, stock_from, is_defective, agency_id)
           VALUES (?, ?, 'PURCHASE', ?, 1, ?, ?, 'default', 0, ?)`,
          [productId, stockAreaId, addQty, purchaseId, req.user?.id || null, agencyId]
        );
        try {
          await recordPurchaseInDailySnapshot(connection, agencyId, productId, stockAreaId, addQty);
        } catch (snapErr) {
          console.warn("office purchase snapshot sync skipped:", snapErr.message);
        }
      }
    }

    await connection.commit();

    return res.status(201).json({
      success: true,
      message: `Office purchase ${purchaseNumber} recorded (${settlementMode}).`,
      data: {
        id: purchaseId,
        purchaseNumber,
        partyName,
        categoryName,
        itemName,
        rate,
        quantity,
        gstRate,
        taxableValue,
        gstAmount,
        totalAmount,
        settlementMode,
        settlementStatus,
        amountPaid,
      },
    });
  } catch (error) {
    await connection.rollback();
    console.error("createCashierOfficePurchase error:", error);
    return res.status(500).json({
      success: false,
      message: "Failed to record office purchase",
      error: error.message,
    });
  } finally {
    connection.release();
  }
};

export const settleCashierPurchaseCredit = async (req, res) => {
  const connection = await db.getConnection();
  try {
    const agencyId = Number(req.user?.agency_id || 1);
    const sourceType = String(req.body.source_type || req.body.sourceType || "")
      .trim()
      .toUpperCase();
    const referenceId = Number(req.body.reference_id || req.body.referenceId);
    const amount = round2(req.body.amount);
    const paymentMode = String(req.body.payment_mode || req.body.paymentMode || "CASH")
      .trim()
      .toUpperCase();
    const paymentReference = String(req.body.payment_reference || req.body.paymentReference || "").trim() || null;
    const notes = String(req.body.notes || "").trim() || null;
    const rawDate = String(req.body.payment_date || req.body.paymentDate || "").trim();
    const paymentDate = /^\d{4}-\d{2}-\d{2}$/.test(rawDate)
      ? rawDate
      : new Date().toISOString().slice(0, 10);

    if (!["DRIVER", "OFFICE"].includes(sourceType)) {
      return res.status(400).json({ success: false, message: "source_type must be DRIVER or OFFICE" });
    }
    if (!referenceId || amount <= 0) {
      return res.status(400).json({ success: false, message: "reference_id and positive amount are required" });
    }
    if (!["CASH", "BANK"].includes(paymentMode)) {
      return res.status(400).json({ success: false, message: "payment_mode must be CASH or BANK" });
    }

    await connection.beginTransaction();

    let totalDue = 0;
    let currentPaid = 0;
    if (sourceType === "DRIVER") {
      const [[row]] = await connection.query(
        `SELECT id, invoice_amount, amount_paid, settlement_mode
         FROM purchase_loads WHERE id = ? AND agency_id = ? LIMIT 1 FOR UPDATE`,
        [referenceId, agencyId]
      );
      if (!row || row.invoice_amount === null) {
        await connection.rollback();
        return res.status(404).json({ success: false, message: "Driver purchase credit record not found" });
      }
      totalDue = round2(row.invoice_amount);
      currentPaid = round2(row.amount_paid);
    } else {
      const [[row]] = await connection.query(
        `SELECT id, total_amount, amount_paid, settlement_mode
         FROM office_purchases WHERE id = ? AND agency_id = ? LIMIT 1 FOR UPDATE`,
        [referenceId, agencyId]
      );
      if (!row) {
        await connection.rollback();
        return res.status(404).json({ success: false, message: "Office purchase credit record not found" });
      }
      totalDue = round2(row.total_amount);
      currentPaid = round2(row.amount_paid);
    }

    const remaining = round2(Math.max(0, totalDue - currentPaid));
    if (remaining <= 0) {
      await connection.rollback();
      return res.status(400).json({ success: false, message: "This purchase credit is already fully settled" });
    }
    if (amount > remaining + 0.01) {
      await connection.rollback();
      return res.status(400).json({
        success: false,
        message: `Settlement amount cannot exceed pending balance (₹${remaining.toFixed(2)})`,
      });
    }

    const newPaid = round2(Math.min(totalDue, currentPaid + amount));
    const newStatus = newPaid >= totalDue - 0.01 ? "SETTLED" : "PARTIAL";

    await connection.query(
      `INSERT INTO purchase_credit_payments
       (agency_id, source_type, reference_id, amount, payment_mode, payment_reference, notes, payment_date, recorded_by)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [agencyId, sourceType, referenceId, amount, paymentMode, paymentReference, notes, paymentDate, req.user?.id || null]
    );

    if (sourceType === "DRIVER") {
      await connection.query(
        `UPDATE purchase_loads SET amount_paid = ?, settlement_status = ?, settled_at = NOW() WHERE id = ? AND agency_id = ?`,
        [newPaid, newStatus, referenceId, agencyId]
      );
    } else {
      await connection.query(
        `UPDATE office_purchases SET amount_paid = ?, settlement_status = ? WHERE id = ? AND agency_id = ?`,
        [newPaid, newStatus, referenceId, agencyId]
      );
    }

    await connection.commit();
    return res.status(200).json({
      success: true,
      message: `Credit payment of ₹${amount.toFixed(2)} settled via ${paymentMode}.`,
      data: {
        sourceType,
        referenceId,
        amountPaid: newPaid,
        pendingAmount: round2(Math.max(0, totalDue - newPaid)),
        settlementStatus: newStatus,
      },
    });
  } catch (error) {
    await connection.rollback();
    console.error("settleCashierPurchaseCredit error:", error);
    return res.status(500).json({
      success: false,
      message: "Failed to settle purchase credit",
      error: error.message,
    });
  } finally {
    connection.release();
  }
};

export const getCashierPurchaseCreditHistory = async (req, res) => {
  try {
    const agencyId = Number(req.user?.agency_id || 1);
    const sourceType = String(req.params.sourceType || "").trim().toUpperCase();
    const referenceId = Number(req.params.referenceId);

    if (!["DRIVER", "OFFICE"].includes(sourceType) || !referenceId) {
      return res.status(400).json({ success: false, message: "Invalid sourceType or referenceId" });
    }

    const [rows] = await db.query(
      `
      SELECT pcp.*, u.name AS recorded_by_name
      FROM purchase_credit_payments pcp
      LEFT JOIN users u ON u.id = pcp.recorded_by
      WHERE pcp.agency_id = ? AND pcp.source_type = ? AND pcp.reference_id = ?
      ORDER BY pcp.payment_date DESC, pcp.id DESC
      `,
      [agencyId, sourceType, referenceId]
    );

    return res.status(200).json({
      success: true,
      data: rows.map((r) => ({
        id: Number(r.id),
        amount: round2(r.amount),
        paymentMode: r.payment_mode,
        paymentReference: r.payment_reference || "-",
        notes: r.notes || "",
        paymentDate: r.payment_date,
        recordedByName: r.recorded_by_name || "Cashier",
        createdAt: r.created_at,
      })),
    });
  } catch (error) {
    console.error("getCashierPurchaseCreditHistory error:", error);
    return res.status(500).json({
      success: false,
      message: "Failed to load purchase credit history",
      error: error.message,
    });
  }
};

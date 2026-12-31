import db from "../config/db.js";
import { resolvePublicMediaUrl } from "../utils/mediaUrl.js";
import {
  getAgencyProductFilterParams,
  getAgencyProductSqlFilter,
  resolveOrCreateAgencyStockAreaId,
  upsertAgencyStockRow,
} from "../utils/agencyStockScope.js";
import { recordPurchaseInDailySnapshot } from "../utils/stockLedger.js";
import { getAvailableCashBalance } from "./cashierController.js";

const toNum = (v) => {
  const n = Number(v || 0);
  return Number.isFinite(n) ? n : 0;
};

const round2 = (v) => Math.round(toNum(v) * 100) / 100;

const formatInr = (val) =>
  `₹${round2(val).toLocaleString("en-IN", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;

const insufficientCashMessage = (availableCash, requiredAmount) =>
  `Insufficient cash balance. Available ${formatInr(availableCash)}, required ${formatInr(requiredAmount)}. Please try again later when the balance is available, or choose Bank / Credit.`;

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
        pl.gst_rate,
        pl.gst_amount,
        pl.gst_split_type,
        pl.cgst_amount,
        pl.sgst_amount,
        pl.igst_amount,
        pl.settlement_mode,
        COALESCE(pl.settlement_status, 'PENDING') AS settlement_status,
        COALESCE(pl.amount_paid, 0) AS amount_paid,
        pl.cashier_remarks,
        pl.settled_at,
        pl.created_at,
        u.name AS driver_name,
        su.name AS settled_by_name,
        a.state AS agency_state,
        (
          SELECT JSON_ARRAYAGG(JSON_OBJECT(
            'id', pli.id,
            'name', p.name,
            'quantity', pli.quantity,
            'amount', pli.purchase_amount,
            'gstRate', pli.gst_rate,
            'taxableValue', pli.taxable_value,
            'gstAmount', pli.gst_amount
          ))
          FROM purchase_load_items pli
          INNER JOIN products p ON p.id = pli.product_id
          WHERE pli.load_id = pl.id
        ) AS line_items
      FROM purchase_loads pl
      LEFT JOIN purchase_trips pt ON pt.id = pl.trip_id
      LEFT JOIN users u ON u.id = pl.created_by
      LEFT JOIN users su ON su.id = pl.settled_by
      LEFT JOIN agencies a ON a.id = pl.agency_id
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
        .map((item) => {
          const qty = Number(item.quantity || 0);
          const taxable = item.taxableValue != null ? round2(item.taxableValue) : null;
          const gstRate = item.gstRate != null ? round2(item.gstRate) : null;
          const gstAmt = item.gstAmount != null ? round2(item.gstAmount) : null;
          const totalVal = item.amount != null ? round2(item.amount) : (taxable != null ? round2(taxable + (gstAmt || 0)) : null);
          const rateBasis = taxable != null ? taxable : totalVal;
          return {
            ...item,
            gstRate,
            taxableValue: taxable,
            gstAmount: gstAmt,
            totalValue: totalVal,
            rate: rateBasis == null || !qty ? null : round2(rateBasis / qty),
          };
        });
      const invoiceAmount = r.invoice_amount !== null ? round2(r.invoice_amount) : null;
      const amountPaid = round2(r.amount_paid);
      const pendingAmount = invoiceAmount !== null ? round2(Math.max(0, invoiceAmount - amountPaid)) : 0;
      return {
        id: Number(r.id),
        loadLabel: `Load-${r.load_number || r.id}`,
        tripId: r.trip_id ? Number(r.trip_id) : null,
        tripLabel: r.trip_number ? `Trip #${r.trip_number}` : r.trip_id ? `Trip #${r.trip_id}` : "-",
        driverName: r.driver_name || "Purchase Driver",
        agencyState: r.agency_state || "Kerala",
        invoiceNumber: r.invoice_number || "-",
        invoiceUrl: r.invoice_url ? resolvePublicMediaUrl(r.invoice_url) : null,
        totalQuantity: Number(r.total_quantity || 0),
        items,
        itemsSummary: items.map(item => `${item.name} x ${item.quantity}`).join(", ") || "-",
        loadStatus: r.load_status,
        invoiceAmount,
        taxableValue: r.taxable_value !== null ? round2(r.taxable_value) : null,
        gstRate: r.gst_rate !== null && r.gst_rate !== undefined ? round2(r.gst_rate) : null,
        gstAmount: r.gst_amount !== null ? round2(r.gst_amount) : null,
        gstSplitType: r.gst_split_type || "CGST_SGST",
        cgstAmount: r.cgst_amount !== null && r.cgst_amount !== undefined ? round2(r.cgst_amount) : null,
        sgstAmount: r.sgst_amount !== null && r.sgst_amount !== undefined ? round2(r.sgst_amount) : null,
        igstAmount: r.igst_amount !== null && r.igst_amount !== undefined ? round2(r.igst_amount) : null,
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
    let taxableValue =
      req.body.taxable_value !== undefined && req.body.taxable_value !== ""
        ? round2(req.body.taxable_value)
        : null;
    let gstAmount =
      req.body.gst_amount !== undefined && req.body.gst_amount !== ""
        ? round2(req.body.gst_amount)
        : null;
    let headerGstRate =
      req.body.gst_rate !== undefined && req.body.gst_rate !== "" && req.body.gst_rate !== null
        ? round2(req.body.gst_rate)
        : null;
    const rawSplit = String(req.body.gst_split_type || req.body.gstSplitType || "CGST_SGST")
      .trim()
      .toUpperCase();
    const gstSplitType = rawSplit === "IGST" ? "IGST" : "CGST_SGST";
    const lines = req.body.items;
    let normalizedLines = null;
    if (lines !== undefined) {
      if (!Array.isArray(lines) || !lines.length) {
        return res.status(400).json({ success: false, message: "Enter a valid amount for every item." });
      }
      normalizedLines = [];
      let sumTaxable = 0;
      let sumGst = 0;
      let sumTotal = 0;
      let hasTaxablePayload = false;
      for (const line of lines) {
        if (!Number.isSafeInteger(Number(line?.id))) {
          return res.status(400).json({ success: false, message: "Invalid item id." });
        }
        if (line.taxableValue !== undefined || line.taxable_value !== undefined) {
          hasTaxablePayload = true;
          const tvRaw = line.taxableValue ?? line.taxable_value;
          const grRaw = line.gstRate ?? line.gst_rate ?? 0;
          if (!/^\d{1,10}(?:\.\d{1,2})?$/.test(String(tvRaw))) {
            return res.status(400).json({ success: false, message: "Enter a valid taxable value for every item." });
          }
          const gr = Number(grRaw);
          if (!Number.isFinite(gr) || gr < 0 || gr > 100) {
            return res.status(400).json({ success: false, message: "Enter a valid GST rate (0-100%)." });
          }
          const tv = round2(tvRaw);
          const ga = round2((tv * gr) / 100);
          const tot = round2(tv + ga);
          sumTaxable = round2(sumTaxable + tv);
          sumGst = round2(sumGst + ga);
          sumTotal = round2(sumTotal + tot);
          normalizedLines.push({
            id: Number(line.id),
            quantity: Number(line.quantity),
            taxableValue: tv,
            gstRate: gr,
            gstAmount: ga,
            amount: tot,
          });
        } else {
          if (!/^\d{1,10}(?:\.\d{1,2})?$/.test(String(line.amount))) {
            return res.status(400).json({ success: false, message: "Enter a valid amount for every item." });
          }
          const amt = round2(line.amount);
          sumTotal = round2(sumTotal + amt);
          normalizedLines.push({
            id: Number(line.id),
            quantity: Number(line.quantity),
            taxableValue: null,
            gstRate: null,
            gstAmount: null,
            amount: amt,
          });
        }
      }
      invoiceAmount = sumTotal;
      if (hasTaxablePayload) {
        taxableValue = sumTaxable;
        gstAmount = sumGst;
        const rates = [...new Set(normalizedLines.map((l) => l.gstRate))];
        headerGstRate = rates.length === 1 ? rates[0] : null;
      }
    }
    const effGst = gstAmount || 0;
    const cgstAmount = gstSplitType === "IGST" ? 0 : round2(effGst / 2);
    const sgstAmount = gstSplitType === "IGST" ? 0 : round2(effGst - cgstAmount);
    const igstAmount = gstSplitType === "IGST" ? round2(effGst) : 0;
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

    const isCredit = settlementMode === "CREDIT";
    const paidOnCredit = load.settlement_mode === "CREDIT" ? round2(load.amount_paid) : 0;
    if (paidOnCredit > 0 && (!isCredit || invoiceAmount < paidOnCredit)) {
      await connection.rollback();
      return res.status(409).json({ success: false, message: "Keep this invoice on credit and cover all payments already recorded." });
    }

    if (settlementMode === "CASH") {
      const availableCash = round2(await getAvailableCashBalance(connection, agencyId));
      let alreadyDeductedInWindow = 0;
      if (load.settlement_mode === "CASH" && load.invoice_amount !== null) {
        const [[inWindow]] = await connection.query(
          `SELECT 1 AS ok
           FROM purchase_loads pl
           WHERE pl.id = ? AND pl.agency_id = ?
             AND (
               CASE
                 WHEN (SELECT MAX(created_at) FROM cashier_closings WHERE agency_id = ?) IS NOT NULL
                   THEN COALESCE(pl.settled_at, pl.created_at) > (SELECT MAX(created_at) FROM cashier_closings WHERE agency_id = ?)
                 ELSE DATE(COALESCE(pl.settled_at, pl.created_at)) = CURDATE()
               END
             )
           LIMIT 1`,
          [loadId, agencyId, agencyId, agencyId]
        );
        if (inWindow) alreadyDeductedInWindow = round2(load.invoice_amount);
      }
      const additionalCashNeeded = round2(Math.max(0, invoiceAmount - alreadyDeductedInWindow));
      if (additionalCashNeeded > availableCash + 0.001) {
        await connection.rollback();
        return res.status(400).json({
          success: false,
          code: "INSUFFICIENT_CASH_BALANCE",
          message: insufficientCashMessage(availableCash, additionalCashNeeded),
          availableCash,
          requestedAmount: additionalCashNeeded,
        });
      }
    }

    if (normalizedLines) {
      const [items] = await connection.query(
        "SELECT id, quantity FROM purchase_load_items WHERE load_id = ? FOR UPDATE", [loadId]
      );
      const submitted = new Map(normalizedLines.map(line => [line.id, line]));
      if (normalizedLines.length !== items.length || items.some(item =>
        !submitted.has(item.id) || item.quantity <= 0 || Number(submitted.get(item.id).quantity) !== item.quantity
      )) {
        await connection.rollback();
        return res.status(409).json({ success: false, message: "Invoice items changed. Refresh the purchase and try again." });
      }
      for (const item of items) {
        const line = submitted.get(item.id);
        await connection.query(
          `UPDATE purchase_load_items
           SET purchase_amount = ?, gst_rate = ?, taxable_value = ?, gst_amount = ?
           WHERE id = ? AND load_id = ?`,
          [line.amount, line.gstRate, line.taxableValue, line.gstAmount, item.id, loadId]
        );
      }
    } else if (round2(load.invoice_amount) !== invoiceAmount) {
      // A legacy total-only client cannot supply a reliable breakdown.
      await connection.query(
        "UPDATE purchase_load_items SET purchase_amount = NULL, gst_rate = NULL, taxable_value = NULL, gst_amount = NULL WHERE load_id = ?",
        [loadId]
      );
    }

    const initialPaid = isCredit ? paidOnCredit : invoiceAmount;
    const nextStatus = initialPaid >= invoiceAmount ? "SETTLED" : initialPaid ? "PARTIAL" : "PENDING";

    await connection.query(
      `
      UPDATE purchase_loads
      SET invoice_amount = ?,
          taxable_value = ?,
          gst_rate = ?,
          gst_amount = ?,
          gst_split_type = ?,
          cgst_amount = ?,
          sgst_amount = ?,
          igst_amount = ?,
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
        headerGstRate,
        gstAmount,
        gstSplitType,
        cgstAmount,
        sgstAmount,
        igstAmount,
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
      SELECT op.*, DATE_FORMAT(op.purchase_date, '%Y-%m-%d') AS purchase_date_str, u.name AS created_by_name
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
        purchaseDate: r.purchase_date_str || r.purchase_date,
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

    if (settlementMode === "CASH") {
      const availableCash = round2(await getAvailableCashBalance(connection, agencyId));
      if (totalAmount > availableCash + 0.001) {
        await connection.rollback();
        return res.status(400).json({
          success: false,
          code: "INSUFFICIENT_CASH_BALANCE",
          message: insufficientCashMessage(availableCash, totalAmount),
          availableCash,
          requestedAmount: totalAmount,
        });
      }
    }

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

    if (!["DRIVER", "OFFICE", "RETURN"].includes(sourceType)) {
      return res.status(400).json({ success: false, message: "source_type must be DRIVER, OFFICE, or RETURN" });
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
    } else if (sourceType === "RETURN") {
      const [[row]] = await connection.query(
        `SELECT id, invoice_amount, amount_paid, settlement_mode
         FROM empty_cylinder_loads WHERE id = ? AND agency_id = ? LIMIT 1 FOR UPDATE`,
        [referenceId, agencyId]
      );
      if (!row || row.invoice_amount === null) {
        await connection.rollback();
        return res.status(404).json({ success: false, message: "Purchase return credit record not found" });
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

    if (paymentMode === "CASH" && sourceType !== "RETURN") {
      const availableCash = round2(await getAvailableCashBalance(connection, agencyId));
      if (amount > availableCash + 0.001) {
        await connection.rollback();
        return res.status(400).json({
          success: false,
          code: "INSUFFICIENT_CASH_BALANCE",
          message: insufficientCashMessage(availableCash, amount),
          availableCash,
          requestedAmount: amount,
        });
      }
    }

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
    } else if (sourceType === "RETURN") {
      await connection.query(
        `UPDATE empty_cylinder_loads SET amount_paid = ?, settlement_status = ?, settled_at = NOW() WHERE id = ? AND agency_id = ?`,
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

    if (!["DRIVER", "OFFICE", "RETURN"].includes(sourceType) || !referenceId) {
      return res.status(400).json({ success: false, message: "Invalid sourceType or referenceId" });
    }

    const [rows] = await db.query(
      `
      SELECT pcp.*, DATE_FORMAT(pcp.payment_date, '%Y-%m-%d') AS payment_date_str, u.name AS recorded_by_name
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
        paymentDate: r.payment_date_str || r.payment_date,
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

// Dec 29 PDF Req 6: Purchase Return Tab (similar to Driver Purchase, backed by empty_cylinder_loads)
export const getCashierPurchaseReturns = async (req, res) => {
  try {
    const agencyId = Number(req.user?.agency_id || 1);
    const startDate = String(req.query.startDate || "").trim();
    const endDate = String(req.query.endDate || "").trim();
    const statusFilter = String(req.query.status || "ALL").trim().toUpperCase();

    const params = [agencyId];
    let where = "WHERE ecl.agency_id = ? AND ecl.status NOT IN ('CANCELLED', 'REJECTED')";

    if (/^\d{4}-\d{2}-\d{2}$/.test(startDate) && /^\d{4}-\d{2}-\d{2}$/.test(endDate)) {
      where += " AND DATE(ecl.created_at) BETWEEN ? AND ?";
      params.push(startDate, endDate);
    }

    if (["PENDING", "PARTIAL", "SETTLED"].includes(statusFilter)) {
      where += " AND COALESCE(ecl.settlement_status, 'PENDING') = ?";
      params.push(statusFilter);
    }

    const [rows] = await db.query(
      `
      SELECT
        ecl.id,
        ecl.load_number,
        ecl.vehicle_number,
        ecl.erv_number,
        ecl.invoice_url,
        ecl.status AS load_status,
        ecl.invoice_amount,
        ecl.taxable_value,
        ecl.gst_rate,
        ecl.gst_amount,
        ecl.gst_split_type,
        ecl.cgst_amount,
        ecl.sgst_amount,
        ecl.igst_amount,
        ecl.settlement_mode,
        COALESCE(ecl.settlement_status, 'PENDING') AS settlement_status,
        COALESCE(ecl.amount_paid, 0) AS amount_paid,
        ecl.cashier_remarks,
        ecl.settled_at,
        ecl.created_at,
        u.name AS driver_name,
        su.name AS settled_by_name,
        a.state AS agency_state,
        (
          SELECT pt.trip_number
          FROM purchase_trips pt
          WHERE pt.empty_load_id = ecl.id AND pt.agency_id = ecl.agency_id
          ORDER BY pt.id DESC LIMIT 1
        ) AS trip_number,
        (
          SELECT JSON_ARRAYAGG(JSON_OBJECT(
            'id', ecli.id,
            'name', p.name,
            'quantity', COALESCE(ecli.quantity, 0) + COALESCE(ecli.defective_quantity, 0),
            'amount', ecli.purchase_amount,
            'gstRate', ecli.gst_rate,
            'taxableValue', ecli.taxable_value,
            'gstAmount', ecli.gst_amount
          ))
          FROM empty_cylinder_load_items ecli
          INNER JOIN products p ON p.id = ecli.product_id
          WHERE ecli.load_id = ecl.id
        ) AS line_items
      FROM empty_cylinder_loads ecl
      LEFT JOIN users u ON u.id = ecl.purchase_manager_id
      LEFT JOIN users su ON su.id = ecl.settled_by
      LEFT JOIN agencies a ON a.id = ecl.agency_id
      ${where}
      ORDER BY
        CASE WHEN ecl.invoice_amount IS NULL THEN 0 WHEN COALESCE(ecl.settlement_status, 'PENDING') <> 'SETTLED' THEN 1 ELSE 2 END,
        ecl.created_at DESC,
        ecl.id DESC
      `,
      params
    );

    const data = rows.map((r) => {
      const items = (typeof r.line_items === "string" ? JSON.parse(r.line_items) : r.line_items || [])
        .sort((a, b) => a.id - b.id)
        .map((item) => {
          const qty = Number(item.quantity || 0);
          const taxable = item.taxableValue != null ? round2(item.taxableValue) : null;
          const gstRate = item.gstRate != null ? round2(item.gstRate) : null;
          const gstAmt = item.gstAmount != null ? round2(item.gstAmount) : null;
          const totalVal = item.amount != null ? round2(item.amount) : (taxable != null ? round2(taxable + (gstAmt || 0)) : null);
          const rateBasis = taxable != null ? taxable : totalVal;
          return {
            ...item,
            gstRate,
            taxableValue: taxable,
            gstAmount: gstAmt,
            totalValue: totalVal,
            rate: rateBasis == null || !qty ? null : round2(rateBasis / qty),
          };
        });
      const invoiceAmount = r.invoice_amount !== null ? round2(r.invoice_amount) : null;
      const amountPaid = round2(r.amount_paid);
      const pendingAmount = invoiceAmount !== null ? round2(Math.max(0, invoiceAmount - amountPaid)) : 0;
      const totalQuantity = items.reduce((s, i) => s + Number(i.quantity || 0), 0);
      return {
        id: Number(r.id),
        loadLabel: `Return-${r.load_number || r.id}`,
        tripLabel: r.trip_number ? `Return Trip #${r.trip_number}` : "-",
        driverName: r.driver_name || "Purchase Driver",
        vehicleNumber: r.vehicle_number || "-",
        agencyState: r.agency_state || "Kerala",
        invoiceNumber: r.erv_number || `ERV-${r.load_number || r.id}`,
        invoiceUrl: r.invoice_url ? resolvePublicMediaUrl(r.invoice_url) : null,
        totalQuantity,
        items,
        itemsSummary: items.map((i) => `${i.name} x ${i.quantity}`).join(", ") || "-",
        loadStatus: r.load_status,
        invoiceAmount,
        taxableValue: r.taxable_value !== null ? round2(r.taxable_value) : null,
        gstRate: r.gst_rate !== null && r.gst_rate !== undefined ? round2(r.gst_rate) : null,
        gstAmount: r.gst_amount !== null ? round2(r.gst_amount) : null,
        gstSplitType: r.gst_split_type || "CGST_SGST",
        cgstAmount: r.cgst_amount !== null && r.cgst_amount !== undefined ? round2(r.cgst_amount) : null,
        sgstAmount: r.sgst_amount !== null && r.sgst_amount !== undefined ? round2(r.sgst_amount) : null,
        igstAmount: r.igst_amount !== null && r.igst_amount !== undefined ? round2(r.igst_amount) : null,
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
    console.error("getCashierPurchaseReturns error:", error);
    return res.status(500).json({
      success: false,
      message: "Failed to load purchase returns",
      error: error.message,
    });
  }
};

export const settleCashierPurchaseReturn = async (req, res) => {
  const connection = await db.getConnection();
  try {
    const agencyId = Number(req.user?.agency_id || 1);
    const loadId = Number(req.params.loadId);
    let invoiceAmount = round2(req.body.invoice_amount ?? req.body.invoiceAmount);
    let taxableValue =
      req.body.taxable_value !== undefined && req.body.taxable_value !== ""
        ? round2(req.body.taxable_value)
        : null;
    let gstAmount =
      req.body.gst_amount !== undefined && req.body.gst_amount !== ""
        ? round2(req.body.gst_amount)
        : null;
    let headerGstRate =
      req.body.gst_rate !== undefined && req.body.gst_rate !== "" && req.body.gst_rate !== null
        ? round2(req.body.gst_rate)
        : null;
    const rawSplit = String(req.body.gst_split_type || req.body.gstSplitType || "CGST_SGST")
      .trim()
      .toUpperCase();
    const gstSplitType = rawSplit === "IGST" ? "IGST" : "CGST_SGST";
    const lines = req.body.items;
    let normalizedLines = null;

    if (lines !== undefined) {
      if (!Array.isArray(lines) || !lines.length) {
        return res.status(400).json({ success: false, message: "Enter a valid amount for every item." });
      }
      normalizedLines = [];
      let sumTaxable = 0;
      let sumGst = 0;
      let sumTotal = 0;
      let hasTaxablePayload = false;
      for (const line of lines) {
        if (!Number.isSafeInteger(Number(line?.id))) {
          return res.status(400).json({ success: false, message: "Invalid item id." });
        }
        if (line.taxableValue !== undefined || line.taxable_value !== undefined) {
          hasTaxablePayload = true;
          const tvRaw = line.taxableValue ?? line.taxable_value;
          const grRaw = line.gstRate ?? line.gst_rate ?? 0;
          if (!/^\d{1,10}(?:\.\d{1,2})?$/.test(String(tvRaw))) {
            return res.status(400).json({ success: false, message: "Enter a valid taxable value for every item." });
          }
          const gr = Number(grRaw);
          if (!Number.isFinite(gr) || gr < 0 || gr > 100) {
            return res.status(400).json({ success: false, message: "Enter a valid GST rate (0-100%)." });
          }
          const tv = round2(tvRaw);
          const ga = round2((tv * gr) / 100);
          const tot = round2(tv + ga);
          sumTaxable = round2(sumTaxable + tv);
          sumGst = round2(sumGst + ga);
          sumTotal = round2(sumTotal + tot);
          normalizedLines.push({
            id: Number(line.id),
            quantity: Number(line.quantity),
            taxableValue: tv,
            gstRate: gr,
            gstAmount: ga,
            amount: tot,
          });
        } else {
          if (!/^\d{1,10}(?:\.\d{1,2})?$/.test(String(line.amount))) {
            return res.status(400).json({ success: false, message: "Enter a valid amount for every item." });
          }
          const amt = round2(line.amount);
          sumTotal = round2(sumTotal + amt);
          normalizedLines.push({
            id: Number(line.id),
            quantity: Number(line.quantity),
            taxableValue: null,
            gstRate: null,
            gstAmount: null,
            amount: amt,
          });
        }
      }
      invoiceAmount = sumTotal;
      if (hasTaxablePayload) {
        taxableValue = sumTaxable;
        gstAmount = sumGst;
        const rates = [...new Set(normalizedLines.map((l) => l.gstRate))];
        headerGstRate = rates.length === 1 ? rates[0] : null;
      }
    }

    const effGst = gstAmount || 0;
    const cgstAmount = gstSplitType === "IGST" ? 0 : round2(effGst / 2);
    const sgstAmount = gstSplitType === "IGST" ? 0 : round2(effGst - cgstAmount);
    const igstAmount = gstSplitType === "IGST" ? round2(effGst) : 0;
    const settlementMode = String(req.body.settlement_mode || req.body.settlementMode || "CASH")
      .trim()
      .toUpperCase();
    const cashierRemarks = String(req.body.cashier_remarks || req.body.remarks || "").trim() || null;

    if (!loadId) {
      return res.status(400).json({ success: false, message: "Valid loadId is required" });
    }
    if (!invoiceAmount || invoiceAmount <= 0) {
      return res.status(400).json({ success: false, message: "Purchase return amount must be greater than 0" });
    }
    if (!["CASH", "BANK", "CREDIT"].includes(settlementMode)) {
      return res.status(400).json({ success: false, message: "settlement_mode must be CASH, BANK, or CREDIT" });
    }

    await connection.beginTransaction();

    const [[load]] = await connection.query(
      `SELECT id, invoice_amount, settlement_mode, settlement_status, amount_paid
       FROM empty_cylinder_loads WHERE id = ? AND agency_id = ? LIMIT 1 FOR UPDATE`,
      [loadId, agencyId]
    );
    if (!load) {
      await connection.rollback();
      return res.status(404).json({ success: false, message: "Purchase return load not found" });
    }

    if (normalizedLines) {
      const [items] = await connection.query(
        "SELECT id, COALESCE(quantity, 0) + COALESCE(defective_quantity, 0) AS total_qty FROM empty_cylinder_load_items WHERE load_id = ? FOR UPDATE",
        [loadId]
      );
      const submitted = new Map(normalizedLines.map((l) => [l.id, l]));
      if (normalizedLines.length !== items.length || items.some((item) =>
        !submitted.has(Number(item.id)) || Number(item.total_qty) <= 0 || Number(submitted.get(Number(item.id)).quantity) !== Number(item.total_qty)
      )) {
        await connection.rollback();
        return res.status(409).json({ success: false, message: "Return items changed. Refresh and try again." });
      }
      for (const item of items) {
        const line = submitted.get(Number(item.id));
        await connection.query(
          `UPDATE empty_cylinder_load_items
           SET purchase_amount = ?, gst_rate = ?, taxable_value = ?, gst_amount = ?
           WHERE id = ? AND load_id = ?`,
          [line.amount, line.gstRate, line.taxableValue, line.gstAmount, item.id, loadId]
        );
      }
    }

    const isCredit = settlementMode === "CREDIT";
    const paidOnCredit = load.settlement_mode === "CREDIT" ? round2(load.amount_paid) : 0;
    if (paidOnCredit > 0 && (!isCredit || invoiceAmount < paidOnCredit)) {
      await connection.rollback();
      return res.status(409).json({ success: false, message: "Keep this return on credit and cover all payments already recorded." });
    }
    const initialPaid = isCredit ? paidOnCredit : invoiceAmount;
    const nextStatus = initialPaid >= invoiceAmount ? "SETTLED" : initialPaid ? "PARTIAL" : "PENDING";

    await connection.query(
      `
      UPDATE empty_cylinder_loads
      SET invoice_amount = ?,
          taxable_value = ?,
          gst_rate = ?,
          gst_amount = ?,
          gst_split_type = ?,
          cgst_amount = ?,
          sgst_amount = ?,
          igst_amount = ?,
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
        headerGstRate,
        gstAmount,
        gstSplitType,
        cgstAmount,
        sgstAmount,
        igstAmount,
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
        ? "Purchase return recorded on credit."
        : `Purchase return settled via ${settlementMode}.`,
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
    console.error("settleCashierPurchaseReturn error:", error);
    return res.status(500).json({
      success: false,
      message: "Failed to record purchase return",
      error: error.message,
    });
  } finally {
    connection.release();
  }
};

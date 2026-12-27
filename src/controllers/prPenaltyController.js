import db from "../config/db.js";
import { ensureDailyStockTable } from "../utils/stockLedger.js";
import { findCustomerForLookup } from "../utils/customerLookup.js";
import {
  resolveOrCreateAgencyCategoryId,
  resolveOrCreateAgencyStockAreaId,
} from "../utils/agencyStockScope.js";

export const lookupPenaltyCustomer = async (req, res) => {
  const connection = await db.getConnection();

  try {
    const consumerNumber = String(
      req.query.consumerNumber ||
      req.query.phone ||
      req.query.phoneNumber ||
      req.query.search ||
      ""
    ).trim();
    const customerName = String(
      req.query.customerName ||
      req.query.existingName ||
      req.query.name ||
      ""
    ).trim();

    if (!consumerNumber && !customerName) {
      return res.status(400).json({
        success: false,
        message: "consumerNumber, phone, or customerName is required",
      });
    }

    const agencyId = req.user?.agency_id || null;
    let customer;
    if (consumerNumber) {
      // A partial number must never select the person who will be charged.
      const digits = consumerNumber.replace(/\D/g, "");
      const phone = /^(?:91|0)?\d{10}$/.test(digits) ? digits.slice(-10) : null;
      const [matches] = await connection.query(
        `SELECT u.id, u.name, u.phone, u.consumer_number,
           (SELECT address FROM addresses WHERE user_id = u.id ORDER BY is_default DESC, id DESC LIMIT 1) AS address
         FROM users u WHERE u.role = 'CUSTOMER' AND u.agency_id = ?
           AND (u.consumer_number = ? OR u.phone = ? OR
             RIGHT(REPLACE(REPLACE(REPLACE(u.phone,' ',''),'-',''),'+',''),10) = ?)
         ORDER BY (u.consumer_number = ?) DESC LIMIT 2`,
        [agencyId, consumerNumber, consumerNumber, phone, consumerNumber]
      );
      if (matches.length > 1 && String(matches[0].consumer_number) !== consumerNumber) {
        return res.status(409).json({ success: false, message: "Shared phone number. Select the customer by name or enter their consumer number." });
      }
      customer = matches[0];
    } else {
      customer = await findCustomerForLookup(connection, { name: customerName, agencyId });
      if (Number(customer?.agency_id) !== Number(agencyId)) customer = null;
    }

    if (!customer) {
      return res.status(404).json({
        success: false,
        message: "Customer not found",
      });
    }

    return res.status(200).json({
      success: true,
      data: {
        id: Number(customer.id),
        customerId: Number(customer.id),
        name: customer.name,
        phone: customer.phone,
        consumerNumber: customer.consumer_number,
        consumer_number: customer.consumer_number,
        address: customer.address || "",
      },
    });
  } catch (error) {
    console.error("lookupPenaltyCustomer error:", error);
    return res.status(500).json({
      success: false,
      message: "Failed to lookup customer",
      error: error.message,
    });
  } finally {
    connection.release();
  }
};

export const ensurePrProductsAndStock = async (connection, agencyId = 1) => {
  const safeAgencyId = Number(agencyId || 1);
  let [[cat]] = await connection.query(
    "SELECT id FROM categories WHERE agency_id = ? AND (name LIKE '%Regulator%' OR UPPER(TRIM(name)) = 'PR') LIMIT 1",
    [safeAgencyId]
  );
  let categoryId = cat?.id;
  if (!categoryId) {
    categoryId = await resolveOrCreateAgencyCategoryId(
      connection,
      safeAgencyId,
      "Pressure Regulator"
    );
  }

  let [[normalPr]] = await connection.query(
    `
    SELECT id, name
    FROM products
    WHERE name IN ('Normal PR', 'PR Stock', 'Pressure Regulator')
      AND (
        agency_id = ?
        OR (
          agency_id IS NULL
          AND EXISTS (SELECT 1 FROM stock s WHERE s.product_id = products.id AND s.agency_id = ?)
        )
      )
    ORDER BY (agency_id = ?) DESC
    LIMIT 1
    `,
    [safeAgencyId, safeAgencyId, safeAgencyId]
  );
  if (!normalPr) {
    const [res] = await connection.query(
      "INSERT INTO products (agency_id, name, type, price, category_id) VALUES (?, 'Normal PR', 'DOMESTIC', 250.00, ?)",
      [safeAgencyId, categoryId]
    );
    normalPr = { id: res.insertId, name: "Normal PR" };
  }

  let [[defectivePr]] = await connection.query(
    `
    SELECT id, name
    FROM products
    WHERE name IN ('Defective PR', 'Defective PR Stock')
      AND (
        agency_id = ?
        OR (
          agency_id IS NULL
          AND EXISTS (SELECT 1 FROM stock s WHERE s.product_id = products.id AND s.agency_id = ?)
        )
      )
    ORDER BY (agency_id = ?) DESC
    LIMIT 1
    `,
    [safeAgencyId, safeAgencyId, safeAgencyId]
  );
  if (!defectivePr) {
    const [res] = await connection.query(
      "INSERT INTO products (agency_id, name, type, price, category_id) VALUES (?, 'Defective PR', 'DOMESTIC', 0.00, ?)",
      [safeAgencyId, categoryId]
    );
    defectivePr = { id: res.insertId, name: "Defective PR" };
  }

  const stockAreaId = await resolveOrCreateAgencyStockAreaId(connection, safeAgencyId);

  const [[normalStock]] = await connection.query(
    "SELECT id, quantity FROM stock WHERE product_id = ? AND agency_id = ? LIMIT 1",
    [normalPr.id, safeAgencyId]
  );
  if (!normalStock) {
    await connection.query(
      "INSERT INTO stock (product_id, stock_area_id, quantity, system_quantity, empty_quantity, system_empty_quantity, agency_id) VALUES (?, ?, 0, 0, 0, 0, ?)",
      [normalPr.id, stockAreaId, safeAgencyId]
    );
  }

  const [[defectiveStock]] = await connection.query(
    "SELECT id, quantity FROM stock WHERE product_id = ? AND agency_id = ? LIMIT 1",
    [defectivePr.id, safeAgencyId]
  );
  if (!defectiveStock) {
    await connection.query(
      "INSERT INTO stock (product_id, stock_area_id, quantity, system_quantity, empty_quantity, system_empty_quantity, agency_id) VALUES (?, ?, 0, 0, 0, 0, ?)",
      [defectivePr.id, stockAreaId, safeAgencyId]
    );
  }

  return { normalPrId: Number(normalPr.id), defectivePrId: Number(defectivePr.id) };
};

export const getPrStockSummary = async (req, res) => {
  const connection = await db.getConnection();

  try {
    const agencyId = req.user?.agency_id || 1;
    // Reading the dashboard must not provision products or manufacture stock.
    const [rows] = await connection.query(
      `SELECT p.id, p.name, COALESCE(SUM(s.quantity), 0) AS qty
       FROM products p LEFT JOIN stock s ON s.product_id = p.id AND s.agency_id = ?
       WHERE (p.agency_id = ? OR (p.agency_id IS NULL AND s.id IS NOT NULL))
         AND p.name IN ('Normal PR','PR Stock','Pressure Regulator','Defective PR','Defective PR Stock')
       GROUP BY p.id, p.name, p.agency_id ORDER BY p.agency_id IS NULL, p.id`,
      [agencyId, agencyId]
    );
    const normalStock = rows.find(row => !/^defective/i.test(row.name));
    const defectiveStock = rows.find(row => /^defective/i.test(row.name));
    const normalPrId = normalStock?.id ?? null;
    const defectivePrId = defectiveStock?.id ?? null;

    return res.status(200).json({
      success: true,
      data: {
        normalPrStock: Number(normalStock?.qty || 0),
        defectivePrStock: Number(defectiveStock?.qty || 0),
        normalPrId,
        defectivePrId,
      },
    });
  } catch (error) {
    console.error("getPrStockSummary error:", error);
    return res.status(500).json({
      success: false,
      message: "Failed to fetch PR stock summary",
      error: error.message,
    });
  } finally {
    connection.release();
  }
};

export const createCustomerPenalty = async (req, res) => {
  const connection = await db.getConnection();

  try {
    const { customerId, penaltyReason, penaltyAmount, transactionType = "PENALTY", quantity = 1 } = req.body || {};

    if (!customerId) {
      return res.status(400).json({
        success: false,
        message: "customerId is required",
      });
    }

    if (!String(penaltyReason || "").trim()) {
      return res.status(400).json({
        success: false,
        message: "penaltyReason is required",
      });
    }

    const amount = Number(penaltyAmount || 0);
    if (!Number.isFinite(amount) || amount < 0) {
      return res.status(400).json({
        success: false,
        message: "penaltyAmount must be a valid non-negative number",
      });
    }

    const agencyId = req.user.agency_id;
    const moveQty = Number(quantity);
    if (!Number.isSafeInteger(moveQty) || moveQty < 1 || !["PENALTY", "REPLACEMENT"].includes(transactionType)) {
      return res.status(400).json({ success: false, message: "Select a PR transaction and enter a positive whole quantity." });
    }

    const [customerRows] = await connection.query(
      `
      SELECT
        id,
        name,
        consumer_number AS consumer_number
      FROM users
      WHERE id = ? AND agency_id = ? AND role = 'CUSTOMER' LIMIT 1
      `,
      [Number(customerId), agencyId]
    );

    if (!customerRows.length) {
      return res.status(404).json({
        success: false,
        message: "Customer not found",
      });
    }

    const customer = customerRows[0];

    await ensureDailyStockTable(connection);
    await connection.beginTransaction();

    const { normalPrId, defectivePrId } = await ensurePrProductsAndStock(connection, agencyId);

    // Record the penalty/replacement in customer_pr_penalties
    const [result] = await connection.query(
      `
      INSERT INTO customer_pr_penalties (
        customer_id,
        consumer_number_snapshot,
        customer_name_snapshot,
        penalty_reason,
        penalty_amount,
        payment_status,
        agency_id
      ) VALUES (?, ?, ?, ?, ?, 'UNPAID', ?)
      `,
      [
        Number(customer.id),
        customer.consumer_number || '',
        customer.name,
        String(penaltyReason).trim(),
        Number(amount.toFixed(2)),
        agencyId,
      ]
    );

    // Apply each movement once, even when the agency uses several stock areas.
    const [stocks] = await connection.query(
      `SELECT id, product_id, stock_area_id, quantity FROM stock
       WHERE agency_id = ? AND product_id IN (?, ?)
       ORDER BY quantity DESC, id FOR UPDATE`,
      [agencyId, normalPrId, defectivePrId]
    );
    const move = async (stock, delta) => {
      await connection.query(
        `UPDATE stock SET quantity = GREATEST(COALESCE(quantity,0) + ?, 0),
           system_quantity = GREATEST(COALESCE(system_quantity,0) + ?, 0),
           updated_at = NOW() WHERE id = ? AND agency_id = ?`,
        [delta, delta, stock.id, agencyId]
      );
      await connection.query(
        `INSERT INTO stock_transactions
         (agency_id, product_id, stock_area_id, quantity, type, stock_from, isApproved, is_defective, created_by, reference_id)
         VALUES (?, ?, ?, ?, ?, ?, 1, ?, ?, ?)`,
        [agencyId, stock.product_id, stock.stock_area_id, Math.abs(delta),
          delta > 0 ? "ADJUSTMENT_ADD" : "ADJUSTMENT_SUBTRACT",
          delta > 0 ? "default" : "godown", delta > 0 ? 1 : 0, req.user.id, result.insertId]
      );
    };
    if (transactionType === "REPLACEMENT") {
      await move(stocks.find(row => Number(row.product_id) === defectivePrId), moveQty);
    }
    const normal = stocks.filter(row => Number(row.product_id) === normalPrId);
    let remaining = moveQty;
    for (const row of normal) {
      const qty = row === normal.at(-1) ? remaining : Math.min(remaining, Math.max(0, Number(row.quantity)));
      if (qty > 0) await move(row, -qty);
      remaining -= qty;
      if (!remaining) break;
    }

    await connection.commit();

    return res.status(201).json({
      success: true,
      message: transactionType === "REPLACEMENT" ? "PR replacement recorded and stock updated" : "Penalty recorded and PR stock updated",
      data: {
        id: Number(result.insertId),
        paymentStatus: "UNPAID",
      },
    });
  } catch (error) {
    await connection.rollback();
    console.error("createCustomerPenalty error:", error);
    return res.status(500).json({
      success: false,
      message: "Failed to record penalty",
      error: error.message,
    });
  } finally {
    connection.release();
  }
};

export const getRecentCustomerPenalties = async (req, res) => {
  const connection = await db.getConnection();

  try {
    const [rows] = await connection.query(
      `
      SELECT
        p.id,
        p.customer_id,
        p.consumer_number_snapshot AS consumer_number,
        p.customer_name_snapshot AS customer_name,
        p.penalty_reason,
        p.penalty_amount,
        p.payment_status,
        DATE_FORMAT(p.created_at, '%Y-%m-%d %H:%i:%s') AS created_at
      FROM customer_pr_penalties p
      WHERE p.agency_id = ?
      ORDER BY p.created_at DESC, p.id DESC
      LIMIT 8
      `,
      [req.user.agency_id]
    );

    return res.status(200).json({
      success: true,
      data: rows,
    });
  } catch (error) {
    console.error("getRecentCustomerPenalties error:", error);
    return res.status(500).json({
      success: false,
      message: "Failed to fetch penalties",
      error: error.message,
    });
  } finally {
    connection.release();
  }
};

export const markPenaltyAsPaid = async (req, res) => {
  const connection = await db.getConnection();

  try {
    const penaltyId = Number(req.params.id);

    if (!penaltyId) {
      return res.status(400).json({
        success: false,
        message: "Valid penalty id is required",
      });
    }

    const [result] = await connection.query(
      `
      UPDATE customer_pr_penalties
      SET payment_status = 'PAID', paid_at = NOW()
      WHERE id = ? AND payment_status = 'UNPAID' AND agency_id = ?
      `,
      [penaltyId, req.user.agency_id]
    );

    if (!result.affectedRows) {
      return res.status(404).json({
        success: false,
        message: "Unpaid penalty not found",
      });
    }

    return res.status(200).json({
      success: true,
      message: "Penalty marked as paid",
    });
  } catch (error) {
    console.error("markPenaltyAsPaid error:", error);
    return res.status(500).json({
      success: false,
      message: "Failed to update penalty",
      error: error.message,
    });
  } finally {
    connection.release();
  }
};

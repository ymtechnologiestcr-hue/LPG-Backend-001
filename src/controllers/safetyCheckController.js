import db from "../config/db.js";

const addYears = (isoDate, years) => {
  const [y, m, d] = String(isoDate).split("-").map(Number);
  if (!y || !m || !d) return null;
  const nextYear = y + Number(years || 5);
  return `${nextYear}-${String(m).padStart(2, "0")}-${String(d).padStart(2, "0")}`;
};

export const listBasicSafetyChecks = async (req, res) => {
  try {
    const agencyId = Number(req.user?.agency_id || 1);
    const search = String(req.query.search || "").trim();
    const startDate = String(req.query.startDate || "").trim();
    const endDate = String(req.query.endDate || "").trim();

    const params = [agencyId];
    let where = "WHERE agency_id = ?";

    if (/^\d{4}-\d{2}-\d{2}$/.test(startDate) && /^\d{4}-\d{2}-\d{2}$/.test(endDate)) {
      where += " AND check_date BETWEEN ? AND ?";
      params.push(startDate, endDate);
    }

    if (search) {
      where += " AND (consumer_number LIKE ? OR consumer_name LIKE ? OR items_changed LIKE ?)";
      const like = `%${search}%`;
      params.push(like, like, like);
    }

    const [rows] = await db.query(
      `
      SELECT
        id,
        DATE_FORMAT(check_date, '%Y-%m-%d') AS check_date,
        customer_id,
        consumer_number,
        consumer_name,
        check_interval_years,
        tube_changed,
        items_changed,
        remarks,
        DATE_FORMAT(next_due_date, '%Y-%m-%d') AS next_due_date,
        conducted_by,
        created_at
      FROM basic_safety_checks
      ${where}
      ORDER BY check_date DESC, id DESC
      `,
      params
    );

    return res.status(200).json({
      success: true,
      data: rows.map((r) => ({
        id: Number(r.id),
        date: r.check_date,
        checkDate: r.check_date,
        customerId: r.customer_id ? Number(r.customer_id) : null,
        consumerNumber: r.consumer_number,
        consumerName: r.consumer_name,
        checkIntervalYears: Number(r.check_interval_years || 5),
        tubeChanged: Boolean(r.tube_changed),
        itemsChanged: r.items_changed || "",
        remarks: r.remarks || "",
        nextDueDate: r.next_due_date || null,
        conductedBy: r.conducted_by || "",
        createdAt: r.created_at,
      })),
    });
  } catch (error) {
    console.error("listBasicSafetyChecks error:", error);
    return res.status(500).json({
      success: false,
      message: "Failed to load basic safety checks",
      error: error.message,
    });
  }
};

export const createBasicSafetyCheck = async (req, res) => {
  try {
    const agencyId = Number(req.user?.agency_id || 1);
    const rawDate = String(req.body.checkDate || req.body.check_date || req.body.date || "").trim();
    const checkDate = /^\d{4}-\d{2}-\d{2}$/.test(rawDate)
      ? rawDate
      : new Date().toISOString().slice(0, 10);
    const consumerNumber = String(req.body.consumerNumber || req.body.consumer_number || "").trim();
    const consumerName = String(req.body.consumerName || req.body.consumer_name || "").trim();
    const customerId = req.body.customerId || req.body.customer_id
      ? Number(req.body.customerId || req.body.customer_id)
      : null;
    const interval = Number(req.body.checkIntervalYears || req.body.check_interval_years || 5) === 3 ? 3 : 5;
    const tubeChanged = Boolean(req.body.tubeChanged || req.body.tube_changed) ? 1 : 0;
    const itemsChanged = String(req.body.itemsChanged || req.body.items_changed || "").trim() || null;
    const remarks = String(req.body.remarks || "").trim() || null;
    const conductedBy = String(req.body.conductedBy || req.body.conducted_by || "").trim() || null;

    if (!consumerNumber || !consumerName) {
      return res.status(400).json({
        success: false,
        message: "Consumer Number and Consumer Name are required",
      });
    }

    const nextDueDate = addYears(checkDate, interval);

    const [insertRes] = await db.query(
      `
      INSERT INTO basic_safety_checks (
        agency_id, check_date, customer_id, consumer_number, consumer_name,
        check_interval_years, tube_changed, items_changed, remarks,
        next_due_date, conducted_by, created_by
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `,
      [
        agencyId,
        checkDate,
        customerId,
        consumerNumber,
        consumerName,
        interval,
        tubeChanged,
        itemsChanged,
        remarks,
        nextDueDate,
        conductedBy,
        req.user?.id || null,
      ]
    );

    return res.status(201).json({
      success: true,
      message: "Basic safety check recorded successfully",
      data: {
        id: insertRes.insertId,
        date: checkDate,
        consumerNumber,
        consumerName,
        checkIntervalYears: interval,
        tubeChanged: Boolean(tubeChanged),
        itemsChanged: itemsChanged || "",
        remarks: remarks || "",
        nextDueDate,
        conductedBy: conductedBy || "",
      },
    });
  } catch (error) {
    console.error("createBasicSafetyCheck error:", error);
    return res.status(500).json({
      success: false,
      message: "Failed to record basic safety check",
      error: error.message,
    });
  }
};

export const deleteBasicSafetyCheck = async (req, res) => {
  try {
    const agencyId = Number(req.user?.agency_id || 1);
    const id = Number(req.params.id);
    if (!id) {
      return res.status(400).json({ success: false, message: "Valid id required" });
    }
    const [result] = await db.query(
      `DELETE FROM basic_safety_checks WHERE id = ? AND agency_id = ?`,
      [id, agencyId]
    );
    if (!result.affectedRows) {
      return res.status(404).json({ success: false, message: "Safety check record not found" });
    }
    return res.status(200).json({ success: true, message: "Safety check deleted" });
  } catch (error) {
    console.error("deleteBasicSafetyCheck error:", error);
    return res.status(500).json({
      success: false,
      message: "Failed to delete basic safety check",
      error: error.message,
    });
  }
};

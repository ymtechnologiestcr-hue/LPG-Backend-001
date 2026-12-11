import db from "../config/db.js";
import {
  getAgencyProductFilterParams,
  getAgencyProductSqlFilter,
  resolveOrCreateAgencyStockAreaId,
} from "./agencyStockScope.js";
import { toIstSql } from "./sqlTimezone.js";

/**
 * Returns YYYY-MM-DD (IST) when this agency began operations.
 * Dates earlier than this must report zero stock instead of bootstrapping from live stock.
 */
export const getAgencyOperationalStartDate = async (connection, agencyId) => {
  const safeAgencyId = Number(agencyId || 1);
  const [agencyRows] = await connection.query(
    `
    SELECT DATE_FORMAT(${toIstSql("created_at")}, '%Y-%m-%d') AS agency_start_date
    FROM agencies
    WHERE id = ?
    LIMIT 1
    `,
    [safeAgencyId]
  );

  let startDate = agencyRows[0]?.agency_start_date || null;

  const [txRows] = await connection.query(
    `
    SELECT MIN(DATE_FORMAT(${toIstSql("created_at")}, '%Y-%m-%d')) AS first_tx_date
    FROM stock_transactions
    WHERE agency_id = ?
      AND type <> 'NEW_VALUE'
    `,
    [safeAgencyId]
  );

  const firstTxDate = txRows[0]?.first_tx_date || null;
  if (firstTxDate && (!startDate || firstTxDate < startDate)) {
    startDate = firstTxDate;
  }

  return startDate;
};

let dailyStockTableEnsured = false;

/**
 * Ensures the `daily_stock_snapshots` table exists in the database.
 * Matches schema required for daily stock rollover and ledger tracking.
 */
export const ensureDailyStockTable = async (connection) => {
  if (dailyStockTableEnsured) return;

  const conn = connection || (await db.getConnection());
  const shouldRelease = !connection;

  try {
    await conn.query(`
      CREATE TABLE IF NOT EXISTS \`daily_stock_snapshots\` (
        \`id\` INT NOT NULL AUTO_INCREMENT,
        \`agency_id\` INT NOT NULL DEFAULT 1,
        \`stock_area_id\` INT NOT NULL DEFAULT 1,
        \`product_id\` INT NOT NULL,
        \`snapshot_date\` DATE NOT NULL,
        \`opening_stock\` INT NOT NULL DEFAULT 0,
        \`purchase_qty\` INT NOT NULL DEFAULT 0,
        \`sales_qty\` INT NOT NULL DEFAULT 0,
        \`system_sales_qty\` INT NOT NULL DEFAULT 0,
        \`sales_return_qty\` INT NOT NULL DEFAULT 0,
        \`purchase_return_qty\` INT NOT NULL DEFAULT 0,
        \`defective_qty\` INT NOT NULL DEFAULT 0,
        \`empty_opening\` INT NOT NULL DEFAULT 0,
        \`empty_closing\` INT NOT NULL DEFAULT 0,
        \`closing_stock\` INT NOT NULL DEFAULT 0,
        \`system_opening\` INT NOT NULL DEFAULT 0,
        \`system_closing\` INT NOT NULL DEFAULT 0,
        \`system_empty_opening\` INT NOT NULL DEFAULT 0,
        \`system_empty_closing\` INT NOT NULL DEFAULT 0,
        \`is_finalized\` TINYINT(1) NOT NULL DEFAULT 0,
        \`created_at\` TIMESTAMP NULL DEFAULT CURRENT_TIMESTAMP,
        \`updated_at\` TIMESTAMP NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
        PRIMARY KEY (\`id\`),
        UNIQUE KEY \`uq_agency_area_prod_date\` (\`agency_id\`, \`stock_area_id\`, \`product_id\`, \`snapshot_date\`),
        KEY \`idx_snapshot_date\` (\`snapshot_date\`),
        KEY \`idx_product_date\` (\`product_id\`, \`snapshot_date\`)
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;
    `);

    // Ensure system_empty_quantity exists in stock table
    try {
      const [stockCols] = await conn.query(
        `SELECT COLUMN_NAME FROM INFORMATION_SCHEMA.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'stock' AND COLUMN_NAME = 'system_empty_quantity'`
      );
      if (!stockCols.length) {
        await conn.query(
          `ALTER TABLE stock ADD COLUMN system_empty_quantity INT NOT NULL DEFAULT 0 AFTER empty_quantity`
        );
      }
    } catch (e) {
      console.warn("Could not alter stock table for system_empty_quantity:", e.message);
    }

    // Ensure extra columns exist in daily_stock_snapshots if table was created previously
    try {
      const [dssCols] = await conn.query(
        `SELECT COLUMN_NAME FROM INFORMATION_SCHEMA.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'daily_stock_snapshots'`
      );
      const colSet = new Set(dssCols.map((c) => c.COLUMN_NAME));
      if (!colSet.has("system_sales_qty")) {
        await conn.query(`ALTER TABLE daily_stock_snapshots ADD COLUMN system_sales_qty INT NOT NULL DEFAULT 0 AFTER sales_qty`);
      }
      if (!colSet.has("empty_opening")) {
        await conn.query(`ALTER TABLE daily_stock_snapshots ADD COLUMN empty_opening INT NOT NULL DEFAULT 0 AFTER defective_qty`);
      }
      if (!colSet.has("empty_closing")) {
        await conn.query(`ALTER TABLE daily_stock_snapshots ADD COLUMN empty_closing INT NOT NULL DEFAULT 0 AFTER empty_opening`);
      }
      if (!colSet.has("system_empty_opening")) {
        await conn.query(`ALTER TABLE daily_stock_snapshots ADD COLUMN system_empty_opening INT NOT NULL DEFAULT 0 AFTER system_closing`);
      }
      if (!colSet.has("system_empty_closing")) {
        await conn.query(`ALTER TABLE daily_stock_snapshots ADD COLUMN system_empty_closing INT NOT NULL DEFAULT 0 AFTER system_empty_opening`);
      }
    } catch (e) {
      console.warn("Could not alter daily_stock_snapshots columns:", e.message);
    }

    dailyStockTableEnsured = true;
  } finally {
    if (shouldRelease) {
      conn.release();
    }
  }
};

/**
 * Resolves available stock_area IDs for an agency.
 */
const resolveStockAreaIds = async (conn, agencyId, stockAreaId) => {
  if (stockAreaId && Number(stockAreaId) > 0) {
    return [Number(stockAreaId)];
  }

  const [areas] = await conn.query(
    `SELECT id FROM stock_areas WHERE agency_id = ? ORDER BY id ASC`,
    [agencyId]
  );
  if (areas.length > 0) {
    return areas.map((a) => Number(a.id));
  }

  const [stockRows] = await conn.query(
    `SELECT DISTINCT stock_area_id FROM stock WHERE agency_id = ? AND stock_area_id IS NOT NULL`,
    [agencyId]
  );
  if (stockRows.length > 0) {
    return stockRows.map((s) => Number(s.stock_area_id));
  }

  return [];
};

/**
 * Ensures daily stock snapshot records exist for the given agency, date, and stock area(s).
 * Implements lazy evaluation:
 * - If records exist: returns them.
 * - If records do not exist:
 *   - For every product, checks the latest previous snapshot before targetDate.
 *   - If previous snapshot exists:
 *       today.opening_stock = previous.closing_stock
 *       today.system_opening = previous.system_closing
 *   - If no previous snapshot exists (Bootstrap / Day 1):
 *       today.opening_stock = stock.quantity
 *       today.system_opening = stock.system_quantity
 *   - Inserts row with is_finalized = 0.
 *
 * @param {object} connection - Active db connection or null
 * @param {number} agencyId - Agency ID
 * @param {string|null} targetDate - Date string in 'YYYY-MM-DD' format (or null for CURDATE())
 * @param {number|null} stockAreaId - Optional stock area ID
 * @returns {Promise<Array>} Snapshot rows for the target date
 */
export const ensureDailyStockSnapshot = async (
  connection,
  agencyId,
  targetDate,
  stockAreaId = null
) => {
  const conn = connection || (await db.getConnection());
  const shouldRelease = !connection;

  try {
    await ensureDailyStockTable(conn);

    let resolvedDate = targetDate;
    if (!resolvedDate || !/^\d{4}-\d{2}-\d{2}$/.test(String(resolvedDate).slice(0, 10))) {
      const [[todayRow]] = await conn.query(`SELECT CAST(CURDATE() AS CHAR) AS today`);
      resolvedDate = todayRow.today;
    } else {
      resolvedDate = String(resolvedDate).slice(0, 10);
    }

    const safeAgencyId = Number(agencyId || 1);
    const operationalStartDate = await getAgencyOperationalStartDate(conn, safeAgencyId);
    if (operationalStartDate && resolvedDate < operationalStartDate) {
      return [];
    }

    const areaIds = await resolveStockAreaIds(conn, safeAgencyId, stockAreaId);

    if (!areaIds.length) {
      return [];
    }

    const [products] = await conn.query(
      `
      SELECT p.id
      FROM products p
      WHERE ${getAgencyProductSqlFilter("p")}
      ORDER BY p.id ASC
      `,
      getAgencyProductFilterParams(safeAgencyId)
    );

    if (!products.length) {
      return [];
    }

    for (const areaId of areaIds) {
      // Find which products already have snapshots for this date & area
      const [existingRows] = await conn.query(
        `
        SELECT product_id
        FROM daily_stock_snapshots
        WHERE agency_id = ? AND stock_area_id = ? AND snapshot_date = ?
        `,
        [safeAgencyId, areaId, resolvedDate]
      );

      const existingProductIdSet = new Set(
        existingRows.map((r) => Number(r.product_id))
      );

      for (const prod of products) {
        const prodId = Number(prod.id);
        if (existingProductIdSet.has(prodId)) {
          continue;
        }

        // Look for the most recent previous snapshot before resolvedDate
        const [prevSnapshots] = await conn.query(
          `
          SELECT closing_stock, system_closing, empty_closing, system_empty_closing, defective_qty, snapshot_date, is_finalized, opening_stock, purchase_qty, sales_qty
          FROM daily_stock_snapshots
          WHERE agency_id = ? AND stock_area_id = ? AND product_id = ? AND snapshot_date < ?
          ORDER BY snapshot_date DESC
          LIMIT 1
          `,
          [safeAgencyId, areaId, prodId, resolvedDate]
        );

        let openingStock = 0;
        let systemOpening = 0;
        let emptyOpening = 0;
        let systemEmptyOpening = 0;
        let carriedDefectiveQty = 0;

        if (prevSnapshots.length > 0) {
          const prev = prevSnapshots[0];
          openingStock = Number(prev.closing_stock || 0);
          systemOpening = Number(prev.system_closing || 0);
          emptyOpening = Number(prev.empty_closing || 0);
          systemEmptyOpening = Number(prev.system_empty_closing || 0);
          carriedDefectiveQty = Math.max(Number(prev.defective_qty || 0), 0);
        } else {
          // Bootstrap / Day 1: Read current value in stock table
          const [stockRows] = await conn.query(
            `
            SELECT quantity, system_quantity, empty_quantity, system_empty_quantity, defective_quantity
            FROM stock
            WHERE agency_id = ? AND stock_area_id = ? AND product_id = ?
            LIMIT 1
            `,
            [safeAgencyId, areaId, prodId]
          );

          if (stockRows.length > 0) {
            openingStock = Math.max(Number(stockRows[0].quantity || 0), 0);
            systemOpening = Math.max(Number(stockRows[0].system_quantity || 0), 0);
            emptyOpening = Math.max(Number(stockRows[0].empty_quantity || 0), 0);
            systemEmptyOpening = Math.max(Number(stockRows[0].system_empty_quantity || 0), 0);
            carriedDefectiveQty = Math.max(Number(stockRows[0].defective_quantity || 0), 0);
          } else {
            // Fallback: check stock by product & agency if stock_area_id was unassigned
            const [fallbackStock] = await conn.query(
              `
              SELECT quantity, system_quantity, empty_quantity, system_empty_quantity, defective_quantity
              FROM stock
              WHERE agency_id = ? AND product_id = ?
              LIMIT 1
              `,
              [safeAgencyId, prodId]
            );
            if (fallbackStock.length > 0) {
              openingStock = Math.max(Number(fallbackStock[0].quantity || 0), 0);
              systemOpening = Math.max(Number(fallbackStock[0].system_quantity || 0), 0);
              emptyOpening = Math.max(Number(fallbackStock[0].empty_quantity || 0), 0);
              systemEmptyOpening = Math.max(Number(fallbackStock[0].system_empty_quantity || 0), 0);
              carriedDefectiveQty = Math.max(Number(fallbackStock[0].defective_quantity || 0), 0);
            }
          }
        }

        // Initial closing stock equals opening stock at beginning of the day
        const closingStock = openingStock;
        const systemClosing = systemOpening;
        const emptyClosing = emptyOpening;
        const systemEmptyClosing = systemEmptyOpening;

        await conn.query(
          `
          INSERT INTO daily_stock_snapshots (
            agency_id,
            stock_area_id,
            product_id,
            snapshot_date,
            opening_stock,
            purchase_qty,
            sales_qty,
            system_sales_qty,
            sales_return_qty,
            purchase_return_qty,
            defective_qty,
            empty_opening,
            empty_closing,
            closing_stock,
            system_opening,
            system_closing,
            system_empty_opening,
            system_empty_closing,
            is_finalized
          ) VALUES (?, ?, ?, ?, ?, 0, 0, 0, 0, 0, ?, ?, ?, ?, ?, ?, ?, ?, 0)
          ON DUPLICATE KEY UPDATE id = id
          `,
          [
            safeAgencyId,
            areaId,
            prodId,
            resolvedDate,
            openingStock,
            carriedDefectiveQty,
            emptyOpening,
            emptyClosing,
            closingStock,
            systemOpening,
            systemClosing,
            systemEmptyOpening,
            systemEmptyClosing,
          ]
        );
      }
    }

    // Return the snapshot rows
    const areaFilter =
      stockAreaId && Number(stockAreaId) > 0
        ? `AND stock_area_id = ?`
        : `AND stock_area_id IN (${areaIds.map(() => "?").join(",")})`;
    const areaParams =
      stockAreaId && Number(stockAreaId) > 0
        ? [Number(stockAreaId)]
        : areaIds;

    const [results] = await conn.query(
      `
      SELECT *
      FROM daily_stock_snapshots
      WHERE agency_id = ? AND snapshot_date = ?
      ${areaFilter}
      ORDER BY product_id ASC
      `,
      [safeAgencyId, resolvedDate, ...areaParams]
    );

    return results;
  } finally {
    if (shouldRelease) {
      conn.release();
    }
  }
};

/**
 * Synchronizes today's (`CURDATE()`) `daily_stock_snapshots` closing columns
 * directly with the canonical `stock` table so owner stock ledger views never
 * drift from Godown Manager live stock counts.
 */
export const syncTodaySnapshotWithLiveStock = async (
  connection,
  agencyId,
  productId = null,
  stockAreaId = null
) => {
  const conn = connection || (await db.getConnection());
  const shouldRelease = !connection;

  try {
    const safeAgencyId = Number(agencyId || 1);
    await ensureDailyStockSnapshot(conn, safeAgencyId, null, stockAreaId);

    const productFilter = productId ? `AND dss.product_id = ?` : "";
    const areaFilter = stockAreaId ? `AND dss.stock_area_id = ?` : "";

    const stockProductFilter = productId ? `AND s.product_id = ?` : "";
    const stockAreaFilter = stockAreaId ? `AND (s.stock_area_id = ? OR s.stock_area_id IS NULL)` : "";

    const params = [safeAgencyId];
    if (productId) params.push(Number(productId));
    if (stockAreaId) params.push(Number(stockAreaId));

    const [liveRows] = await conn.query(
      `
      SELECT
        s.product_id,
        COALESCE(SUM(COALESCE(s.quantity, 0)), 0) AS qty,
        COALESCE(SUM(COALESCE(s.system_quantity, 0)), 0) AS sys_qty,
        COALESCE(SUM(COALESCE(s.empty_quantity, 0)), 0) AS empty_qty,
        COALESCE(SUM(COALESCE(s.system_empty_quantity, 0)), 0) AS sys_empty_qty,
        COALESCE(SUM(COALESCE(s.defective_quantity, 0)), 0) AS def_qty
      FROM stock s
      WHERE s.agency_id = ?
        ${stockProductFilter}
        ${stockAreaFilter}
      GROUP BY s.product_id
      `,
      params
    );

    const [areas] = await conn.query(
      `SELECT id FROM stock_areas WHERE agency_id = ? ORDER BY id ASC`,
      [safeAgencyId]
    );
    const hasSingleArea = areas.length <= 1;

    for (const live of liveRows) {
      if (stockAreaId || hasSingleArea) {
        const updateParams = [
          Number(live.qty || 0),
          Number(live.sys_qty || 0),
          Number(live.empty_qty || 0),
          Number(live.sys_empty_qty || 0),
          Number(live.def_qty || 0),
          safeAgencyId,
          Number(live.product_id),
        ];
        if (stockAreaId) updateParams.push(Number(stockAreaId));

        await conn.query(
          `
          UPDATE daily_stock_snapshots dss
          SET dss.closing_stock = ?,
              dss.system_closing = ?,
              dss.empty_closing = ?,
              dss.system_empty_closing = ?,
              dss.defective_qty = ?,
              dss.updated_at = NOW()
          WHERE dss.agency_id = ?
            AND dss.product_id = ?
            AND dss.snapshot_date = CURDATE()
            ${areaFilter}
          `,
          updateParams
        );
      } else {
        // Multi-area agency without a specific area filter: sync each area row individually
        const [areaLiveRows] = await conn.query(
          `
          SELECT
            s.stock_area_id,
            COALESCE(SUM(COALESCE(s.quantity, 0)), 0) AS qty,
            COALESCE(SUM(COALESCE(s.system_quantity, 0)), 0) AS sys_qty,
            COALESCE(SUM(COALESCE(s.empty_quantity, 0)), 0) AS empty_qty,
            COALESCE(SUM(COALESCE(s.system_empty_quantity, 0)), 0) AS sys_empty_qty,
            COALESCE(SUM(COALESCE(s.defective_quantity, 0)), 0) AS def_qty
          FROM stock s
          WHERE s.agency_id = ?
            AND s.product_id = ?
            AND s.stock_area_id IS NOT NULL
          GROUP BY s.stock_area_id
          `,
          [safeAgencyId, Number(live.product_id)]
        );
        for (const al of areaLiveRows) {
          await conn.query(
            `
            UPDATE daily_stock_snapshots dss
            SET dss.closing_stock = ?,
                dss.system_closing = ?,
                dss.empty_closing = ?,
                dss.system_empty_closing = ?,
                dss.defective_qty = ?,
                dss.updated_at = NOW()
            WHERE dss.agency_id = ?
              AND dss.stock_area_id = ?
              AND dss.product_id = ?
              AND dss.snapshot_date = CURDATE()
            `,
            [
              Number(al.qty || 0),
              Number(al.sys_qty || 0),
              Number(al.empty_qty || 0),
              Number(al.sys_empty_qty || 0),
              Number(al.def_qty || 0),
              safeAgencyId,
              Number(al.stock_area_id),
              Number(live.product_id),
            ]
          );
        }
      }
    }

    if (!liveRows.length && productId) {
      const zeroParams = [safeAgencyId, Number(productId)];
      if (stockAreaId) zeroParams.push(Number(stockAreaId));
      await conn.query(
        `
        UPDATE daily_stock_snapshots dss
        SET dss.closing_stock = 0,
            dss.system_closing = 0,
            dss.empty_closing = 0,
            dss.system_empty_closing = 0,
            dss.defective_qty = 0,
            dss.updated_at = NOW()
        WHERE dss.agency_id = ?
          ${productFilter}
          AND dss.snapshot_date = CURDATE()
          ${areaFilter}
        `,
        zeroParams
      );
    }
  } finally {
    if (shouldRelease) {
      conn.release();
    }
  }
};

/**
 * Increments today's purchase quantity and closing stock in daily_stock_snapshots.
 * opening_stock is strictly preserved.
 */
export const recordPurchaseInDailySnapshot = async (
  connection,
  agencyId,
  stockAreaId,
  productId,
  quantity
) => {
  const qty = Number(quantity || 0);
  if (qty <= 0) return;

  const conn = connection || (await db.getConnection());
  const shouldRelease = !connection;

  try {
    const safeAgencyId = Number(agencyId || 1);
    const effectiveAreaId = await resolveOrCreateAgencyStockAreaId(
      conn,
      safeAgencyId,
      stockAreaId
    );
    await ensureDailyStockSnapshot(conn, safeAgencyId, null, effectiveAreaId);

    await conn.query(
      `
      UPDATE daily_stock_snapshots
      SET purchase_qty = purchase_qty + ?,
          updated_at = NOW()
      WHERE agency_id = ? AND stock_area_id = ? AND product_id = ? AND snapshot_date = CURDATE()
      `,
      [qty, safeAgencyId, effectiveAreaId, Number(productId)]
    );

    await syncTodaySnapshotWithLiveStock(conn, safeAgencyId, Number(productId), effectiveAreaId);
  } finally {
    if (shouldRelease) {
      conn.release();
    }
  }
};

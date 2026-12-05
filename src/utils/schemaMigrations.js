import db from "../config/db.js";

let migrated = false;
let migrationPromise = null;

export const ensureSchemaUpdated = async (executor = db) => {
  if (migrated) return;
  if (migrationPromise) return migrationPromise;

  migrationPromise = (async () => {
    try {
      // 1. Modify sales payment_method enum to include 'CREDIT' only if not already present
      try {
        const [enumCol] = await executor.query(`
          SELECT COLUMN_TYPE 
          FROM information_schema.COLUMNS 
          WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'sales' AND COLUMN_NAME = 'payment_method'
        `);
        const colType = enumCol[0]?.COLUMN_TYPE || "";
        if (!colType.includes("'CREDIT'")) {
          await executor.query(`
            ALTER TABLE sales 
            MODIFY COLUMN payment_method ENUM('CASH','ONLINE','UPI','PART_PAYMENT','CREDIT') NULL DEFAULT 'CASH'
          `);
        }
      } catch (e) {
        console.warn("Notice: payment_method enum update:", e.message);
      }

      // 2. Add amount_received, pending_amount, credit_status to sales
      const [salesCols] = await executor.query(
        `SELECT COLUMN_NAME FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'sales'`
      );
      const sColNames = new Set(salesCols.map((c) => c.COLUMN_NAME));

      // Stable client request IDs let retried driver mutations resolve to the
      // original committed transaction, including after a server restart.
      if (!sColNames.has("client_tx_id")) {
        await executor.query(
          "ALTER TABLE sales ADD COLUMN client_tx_id VARCHAR(80) NULL"
        );
      }

      const [salesIndexes] = await executor.query(
        `SELECT INDEX_NAME FROM information_schema.STATISTICS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'sales' AND INDEX_NAME = 'uq_sales_driver_client_tx'`
      );
      if (!salesIndexes.length) {
        await executor.query(
          "ALTER TABLE sales ADD UNIQUE INDEX uq_sales_driver_client_tx (agency_id, driver_id, client_tx_id)"
        );
      }

      if (!sColNames.has("amount_received")) {
        await executor.query(
          "ALTER TABLE sales ADD COLUMN amount_received DECIMAL(10,2) NOT NULL DEFAULT 0.00"
        );
      }
      if (!sColNames.has("pending_amount")) {
        await executor.query(
          "ALTER TABLE sales ADD COLUMN pending_amount DECIMAL(10,2) NOT NULL DEFAULT 0.00"
        );
      }
      if (!sColNames.has("credit_status")) {
        await executor.query(
          "ALTER TABLE sales ADD COLUMN credit_status ENUM('PENDING','PARTIAL','PAID') NOT NULL DEFAULT 'PENDING'"
        );
      }
      if (!sColNames.has("transportation_charge")) {
        await executor.query(
          "ALTER TABLE sales ADD COLUMN transportation_charge DECIMAL(10,2) NOT NULL DEFAULT 0.00"
        );
      }

      // Initialize pending_amount for any existing credit sales where pending_amount is 0 and status is PENDING
      await executor.query(`
        UPDATE sales 
        SET pending_amount = total_amount 
        WHERE payment_method = 'CREDIT' 
          AND pending_amount = 0 
          AND (credit_status IS NULL OR credit_status = 'PENDING')
      `);

      // 3. Create credit_sales_payments table
      await executor.query(`
        CREATE TABLE IF NOT EXISTS credit_sales_payments (
          id INT AUTO_INCREMENT PRIMARY KEY,
          agency_id INT NOT NULL,
          sale_id INT NOT NULL,
          amount DECIMAL(10,2) NOT NULL,
          payment_method ENUM('CASH','UPI','BANK_TRANSFER','CHEQUE') NOT NULL DEFAULT 'CASH',
          payment_date DATE NOT NULL,
          notes TEXT,
          recorded_by INT,
          created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
          INDEX idx_credit_sale (sale_id),
          INDEX idx_credit_agency (agency_id)
        )
      `);

      // 4. Add vehicle document expiry columns to drivers table
      const [driverCols] = await executor.query(
        `SELECT COLUMN_NAME FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'drivers'`
      );
      const dColNames = new Set(driverCols.map((c) => c.COLUMN_NAME));

      if (!dColNames.has("pollution_expiry")) {
        await executor.query(
          "ALTER TABLE drivers ADD COLUMN pollution_expiry DATE NULL"
        );
      }
      if (!dColNames.has("fitness_expiry")) {
        await executor.query(
          "ALTER TABLE drivers ADD COLUMN fitness_expiry DATE NULL"
        );
      }
      if (!dColNames.has("explosives_expiry")) {
        await executor.query(
          "ALTER TABLE drivers ADD COLUMN explosives_expiry DATE NULL"
        );
      }
      if (!dColNames.has("insurance_expiry")) {
        await executor.query(
          "ALTER TABLE drivers ADD COLUMN insurance_expiry DATE NULL"
        );
      }

      // 5. Create vehicles table and backfill existing driver vehicles
      await executor.query(`
        CREATE TABLE IF NOT EXISTS vehicles (
          id INT AUTO_INCREMENT PRIMARY KEY,
          agency_id INT NOT NULL,
          driver_id INT NULL,
          vehicle_number VARCHAR(50) NOT NULL,
          vehicle_type VARCHAR(50) NULL,
          pollution_expiry DATE NULL,
          fitness_expiry DATE NULL,
          explosives_expiry DATE NULL,
          insurance_expiry DATE NULL,
          is_active TINYINT(1) NOT NULL DEFAULT 1,
          created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
          updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
          INDEX idx_vehicles_agency (agency_id),
          INDEX idx_vehicles_driver (driver_id),
          UNIQUE KEY uq_vehicles_agency_number (agency_id, vehicle_number)
        )
      `);

      await executor.query(`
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
          COALESCE(d.agency_id, u.agency_id, 1) AS agency_id,
          d.id AS driver_id,
          UPPER(TRIM(d.vehicle_number)) AS vehicle_number,
          d.pollution_expiry,
          d.fitness_expiry,
          d.explosives_expiry,
          d.insurance_expiry
        FROM drivers d
        INNER JOIN users u ON u.id = d.user_id
        WHERE d.vehicle_number IS NOT NULL
          AND TRIM(d.vehicle_number) <> ''
      `);

      // 6. Agency-scope categories, products, and stock_areas
      const [catCols] = await executor.query(
        `SELECT COLUMN_NAME FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'categories'`
      );
      const catColNames = new Set(catCols.map((c) => c.COLUMN_NAME));
      if (!catColNames.has("agency_id")) {
        await executor.query(
          "ALTER TABLE categories ADD COLUMN agency_id INT NULL AFTER id"
        );
      }

      const [catIndexes] = await executor.query(
        `
        SELECT INDEX_NAME, GROUP_CONCAT(COLUMN_NAME ORDER BY SEQ_IN_INDEX) AS cols
        FROM information_schema.STATISTICS
        WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'categories' AND NON_UNIQUE = 0
        GROUP BY INDEX_NAME
        `
      );
      const hasCatGlobalName = catIndexes.some(
        (i) => i.INDEX_NAME === "name" && i.cols === "name"
      );
      if (hasCatGlobalName) {
        await executor.query("ALTER TABLE categories DROP INDEX `name`");
      }
      if (!catIndexes.some((i) => i.INDEX_NAME === "uq_categories_agency_name")) {
        await executor.query(
          "ALTER TABLE categories ADD UNIQUE INDEX uq_categories_agency_name (agency_id, name)"
        );
      }

      const [prodCols] = await executor.query(
        `SELECT COLUMN_NAME FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'products'`
      );
      const prodColNames = new Set(prodCols.map((c) => c.COLUMN_NAME));
      if (!prodColNames.has("agency_id")) {
        await executor.query(
          "ALTER TABLE products ADD COLUMN agency_id INT NULL AFTER id"
        );
      }
      const [prodIndexes] = await executor.query(
        `SELECT INDEX_NAME FROM information_schema.STATISTICS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'products' AND INDEX_NAME = 'idx_products_agency'`
      );
      if (!prodIndexes.length) {
        await executor.query(
          "ALTER TABLE products ADD INDEX idx_products_agency (agency_id)"
        );
      }

      const [areaIndexes] = await executor.query(
        `
        SELECT INDEX_NAME, GROUP_CONCAT(COLUMN_NAME ORDER BY SEQ_IN_INDEX) AS cols
        FROM information_schema.STATISTICS
        WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'stock_areas' AND NON_UNIQUE = 0
        GROUP BY INDEX_NAME
        `
      );
      const hasAreaGlobalName = areaIndexes.some(
        (i) => i.INDEX_NAME === "uq_stock_areas_name" && i.cols === "name"
      );
      if (hasAreaGlobalName) {
        await executor.query(
          "ALTER TABLE stock_areas DROP INDEX uq_stock_areas_name"
        );
      }
      if (!areaIndexes.some((i) => i.INDEX_NAME === "uq_stock_areas_agency_name")) {
        await executor.query(
          "ALTER TABLE stock_areas ADD UNIQUE INDEX uq_stock_areas_agency_name (agency_id, name)"
        );
      }

      // Isolate test product if only used by agency 1
      await executor.query(`
        UPDATE products p
        SET p.agency_id = 1
        WHERE p.agency_id IS NULL
          AND p.name LIKE 'TEST_LEDGER_PROD%'
          AND NOT EXISTS (SELECT 1 FROM stock s WHERE s.product_id = p.id AND s.agency_id <> 1)
          AND NOT EXISTS (
            SELECT 1 FROM sales_items si INNER JOIN sales sl ON sl.id = si.sale_id
            WHERE si.product_id = p.id AND sl.agency_id <> 1
          )
      `);

      // Remove pre-populated all-zero snapshots on non-existent stock areas where agency never had activity for that product
      await executor.query(`
        DELETE dss
        FROM daily_stock_snapshots dss
        LEFT JOIN stock_areas sa ON sa.id = dss.stock_area_id AND sa.agency_id = dss.agency_id
        WHERE sa.id IS NULL
          AND dss.opening_stock = 0
          AND dss.purchase_qty = 0
          AND dss.sales_qty = 0
          AND dss.system_sales_qty = 0
          AND dss.closing_stock = 0
          AND dss.empty_opening = 0
          AND dss.empty_closing = 0
          AND dss.system_opening = 0
          AND dss.system_closing = 0
          AND dss.system_empty_opening = 0
          AND dss.system_empty_closing = 0
          AND NOT EXISTS (
            SELECT 1 FROM stock s
            WHERE s.agency_id = dss.agency_id AND s.product_id = dss.product_id
          )
          AND NOT EXISTS (
            SELECT 1 FROM stock_transactions st
            WHERE st.agency_id = dss.agency_id AND st.product_id = dss.product_id
          )
          AND NOT EXISTS (
            SELECT 1 FROM sales_items si
            INNER JOIN sales sl ON sl.id = si.sale_id
            WHERE sl.agency_id = dss.agency_id AND si.product_id = dss.product_id
          )
          AND NOT EXISTS (
            SELECT 1 FROM purchase_load_items pli
            INNER JOIN purchase_loads pl ON pl.id = pli.load_id
            WHERE pl.agency_id = dss.agency_id AND pli.product_id = dss.product_id
          )
      `);

      // Enforce at most one OWNER account per agency_id via an INVISIBLE generated column + UNIQUE index
      const [userCols] = await executor.query(
        `SELECT COLUMN_NAME FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'users'`
      );
      const userColNames = new Set(userCols.map((c) => c.COLUMN_NAME));
      if (!userColNames.has("owner_agency_id")) {
        await executor.query(
          "ALTER TABLE users ADD COLUMN owner_agency_id INT GENERATED ALWAYS AS (CASE WHEN role = 'OWNER' THEN agency_id ELSE NULL END) VIRTUAL INVISIBLE"
        );
      }

      const [userIndexes] = await executor.query(
        `SELECT INDEX_NAME FROM information_schema.STATISTICS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'users' AND INDEX_NAME = 'uq_users_single_owner_per_agency'`
      );
      if (!userIndexes.length) {
        const [duplicateOwners] = await executor.query(
          `SELECT agency_id, COUNT(*) AS cnt FROM users WHERE role = 'OWNER' GROUP BY agency_id HAVING COUNT(*) > 1`
        );
        if (duplicateOwners.length) {
          console.warn(
            "Skipping uq_users_single_owner_per_agency; duplicate OWNER rows exist:",
            duplicateOwners
          );
        } else {
          await executor.query(
            "ALTER TABLE users ADD UNIQUE INDEX uq_users_single_owner_per_agency (owner_agency_id)"
          );
        }
      }

      migrated = true;
      console.log("Schema migration successfully completed.");
    } catch (error) {
      console.error("Schema migration error:", error);
    } finally {
      migrationPromise = null;
    }
  })();

  return migrationPromise;
};


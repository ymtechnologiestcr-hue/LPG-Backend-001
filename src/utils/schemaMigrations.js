import db from "../config/db.js";

let migrated = false;
let migrationPromise = null;

// Apply before legacy data migrations. Older installations can already have
// either register and may have no purchase invoice uploads yet.
export const ensureWorkflowSchema = async (executor = db) => {
  // --- Req 8: Pre Delivery Check (PDC) Register ---
  await executor.query(`
    CREATE TABLE IF NOT EXISTS pdc_registers (
      id INT AUTO_INCREMENT PRIMARY KEY,
      agency_id INT NOT NULL,
      check_date DATE NOT NULL,
      vehicle_number VARCHAR(50) NULL,
      deliveryman_signature VARCHAR(150) NULL,
      driver_id INT NULL,
      driver_name VARCHAR(150) NULL,
      product_id INT NULL,
      category_name VARCHAR(150) NULL,
      trip_no VARCHAR(40) NOT NULL,
      cylinder_count INT NOT NULL DEFAULT 0,
      weight_check ENUM('OK','NOT_OK') NOT NULL DEFAULT 'OK',
      seal_ok ENUM('OK','NOT_OK') NOT NULL DEFAULT 'OK',
      bung_leak ENUM('NO','YES') NOT NULL DEFAULT 'NO',
      body_leak ENUM('NO','YES') NOT NULL DEFAULT 'NO',
      st_due ENUM('NO','YES') NOT NULL DEFAULT 'NO',
      remarks TEXT NULL,
      created_by INT NULL,
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
      INDEX idx_pdc_agency_date (agency_id, check_date)
    )
  `);

  // --- Req 9: Statistical Quality Check (SQC) Register ---
  await executor.query(`
    CREATE TABLE IF NOT EXISTS sqc_registers (
      id INT AUTO_INCREMENT PRIMARY KEY,
      agency_id INT NOT NULL,
      load_id INT NULL,
      trip_id INT NULL,
      product_id INT NULL,
      check_date DATE NOT NULL,
      truck_number VARCHAR(50) NULL,
      driver_name VARCHAR(150) NULL,
      invoice_number VARCHAR(100) NULL,
      invoice_date DATE NULL,
      total_quantity INT NULL,
      drawn_by VARCHAR(150) NULL,
      serial_number VARCHAR(100) NULL,
      test_date VARCHAR(50) NULL,
      presence_of_seal ENUM('YES','NO') NOT NULL DEFAULT 'YES',
      bung_leak ENUM('NO','YES') NOT NULL DEFAULT 'NO',
      body_leak ENUM('NO','YES') NOT NULL DEFAULT 'NO',
      gross_weight DECIMAL(8,2) NULL,
      tare_weight DECIMAL(8,2) NULL,
      net_weight DECIMAL(8,2) NULL,
      remarks TEXT NULL,
      created_by INT NULL,
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
      INDEX idx_sqc_agency_date (agency_id, check_date),
      INDEX idx_sqc_load (load_id)
    )
  `);

  const additions = [
    ["sales", "transportation_cash", "TINYINT(1) NOT NULL DEFAULT 0"],
    ["purchase_load_items", "purchase_amount", "DECIMAL(12,2) NULL"],
    ["purchase_loads", "invoice_number", "VARCHAR(100) NULL"],
    ["pdc_registers", "deliveryman_signature", "VARCHAR(150) NULL"],
    ["sqc_registers", "driver_name", "VARCHAR(150) NULL"],
  ];
  const [columns] = await executor.query(
    `SELECT TABLE_NAME, COLUMN_NAME FROM information_schema.COLUMNS
     WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME IN (?)`,
    [additions.map(([table]) => table)]
  );
  for (const [table, name, definition] of additions) {
    const existing = columns.filter(c => c.TABLE_NAME === table);
    if (!existing.length || existing.some(c => c.COLUMN_NAME === name)) continue;
    try {
      await executor.query("ALTER TABLE ?? ADD COLUMN ?? " + definition, [table, name]);
    } catch (error) {
      if (error.code !== "ER_DUP_FIELDNAME") throw error;
    }
  }
};

export const ensureSchemaUpdated = async (executor = db) => {
  if (migrated) return;
  if (migrationPromise) return migrationPromise;

  migrationPromise = (async () => {
    try {
      await ensureWorkflowSchema(executor);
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
      if (!sColNames.has("transportation_charge_tax")) {
        await executor.query(
          "ALTER TABLE sales ADD COLUMN transportation_charge_tax DECIMAL(10,2) NOT NULL DEFAULT 0.00"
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
      // Also track customer lifecycle classification (NEW vs EXISTING) on users
      const [userCols] = await executor.query(
        `SELECT COLUMN_NAME FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'users'`
      );
      const userColNames = new Set(userCols.map((c) => c.COLUMN_NAME));
      if (!userColNames.has("owner_agency_id")) {
        await executor.query(
          "ALTER TABLE users ADD COLUMN owner_agency_id INT GENERATED ALWAYS AS (CASE WHEN role = 'OWNER' THEN agency_id ELSE NULL END) VIRTUAL INVISIBLE"
        );
      }

      if (!userColNames.has("customer_type")) {
        await executor.query(
          "ALTER TABLE users ADD COLUMN customer_type ENUM('NEW','EXISTING') NOT NULL DEFAULT 'NEW' AFTER role"
        );
        // One-time backfill: bulk-uploaded customers (consumer_id present or consumer_number without phone)
        // and customers with prior DELIVERED sales are EXISTING; brand-new ecosystem customers stay NEW.
        await executor.query(`
          UPDATE users u
          LEFT JOIN (
            SELECT DISTINCT customer_id
            FROM sales
            WHERE customer_id IS NOT NULL AND status = 'DELIVERED'
          ) ds ON ds.customer_id = u.id
          SET u.customer_type = 'EXISTING'
          WHERE u.role = 'CUSTOMER'
            AND (
              u.consumer_id IS NOT NULL
              OR (u.phone IS NULL AND u.consumer_number IS NOT NULL)
              OR ds.customer_id IS NOT NULL
            )
        `);
      }

      const [userIndexes] = await executor.query(
        `SELECT INDEX_NAME FROM information_schema.STATISTICS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'users'`
      );
      const userIndexNames = new Set(userIndexes.map((i) => i.INDEX_NAME));
      if (!userIndexNames.has("uq_users_single_owner_per_agency")) {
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
      if (!userIndexNames.has("idx_users_role_customer_type")) {
        await executor.query(
          "ALTER TABLE users ADD INDEX idx_users_role_customer_type (role, customer_type)"
        );
      }

      // Per-agency sequential numbering for agencies (#1, #2...), purchase trips (#1, #2...),
      // purchase loads (Load-1, Load-2...), and empty cylinder loads
      const [agencyCols] = await executor.query(
        `SELECT COLUMN_NAME FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'agencies'`
      );
      const agencyColNames = new Set(agencyCols.map((c) => c.COLUMN_NAME));
      if (!agencyColNames.has("agency_number")) {
        await executor.query(
          "ALTER TABLE agencies ADD COLUMN agency_number INT NULL AFTER id"
        );
        await executor.query(`
          UPDATE agencies a
          INNER JOIN (
            SELECT id, ROW_NUMBER() OVER (ORDER BY id ASC) AS seq_num
            FROM agencies
          ) ranked ON ranked.id = a.id
          SET a.agency_number = ranked.seq_num
        `);
      }

      const [tripCols] = await executor.query(
        `SELECT COLUMN_NAME FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'purchase_trips'`
      );
      const tripColNames = new Set(tripCols.map((c) => c.COLUMN_NAME));
      if (!tripColNames.has("trip_number")) {
        await executor.query(
          "ALTER TABLE purchase_trips ADD COLUMN trip_number INT NULL AFTER agency_id"
        );
        await executor.query(`
          UPDATE purchase_trips pt
          INNER JOIN (
            SELECT id, ROW_NUMBER() OVER (PARTITION BY agency_id, COALESCE(trip_type, 'CYLINDER') ORDER BY id ASC) AS seq_num
            FROM purchase_trips
          ) ranked ON ranked.id = pt.id
          SET pt.trip_number = ranked.seq_num
        `);
      }

      const [loadCols] = await executor.query(
        `SELECT COLUMN_NAME FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'purchase_loads'`
      );
      const loadColNames = new Set(loadCols.map((c) => c.COLUMN_NAME));
      if (!loadColNames.has("load_number")) {
        await executor.query(
          "ALTER TABLE purchase_loads ADD COLUMN load_number INT NULL AFTER agency_id"
        );
        await executor.query(`
          UPDATE purchase_loads pl
          INNER JOIN (
            SELECT id, ROW_NUMBER() OVER (PARTITION BY agency_id ORDER BY id ASC) AS seq_num
            FROM purchase_loads
          ) ranked ON ranked.id = pl.id
          SET pl.load_number = ranked.seq_num
        `);
      }

      const [emptyLoadCols] = await executor.query(
        `SELECT COLUMN_NAME FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'empty_cylinder_loads'`
      );
      const emptyLoadColNames = new Set(emptyLoadCols.map((c) => c.COLUMN_NAME));
      if (!emptyLoadColNames.has("load_number")) {
        await executor.query(
          "ALTER TABLE empty_cylinder_loads ADD COLUMN load_number INT NULL AFTER agency_id"
        );
        await executor.query(`
          UPDATE empty_cylinder_loads ecl
          INNER JOIN (
            SELECT id, ROW_NUMBER() OVER (PARTITION BY agency_id ORDER BY id ASC) AS seq_num
            FROM empty_cylinder_loads
          ) ranked ON ranked.id = ecl.id
          SET ecl.load_number = ranked.seq_num
        `);
      }

      // IOC Pending Booking Excel uploads & booking-to-consumer mappings (DA-16)
      await executor.query(`
        CREATE TABLE IF NOT EXISTS ioc_booking_uploads (
          id INT AUTO_INCREMENT PRIMARY KEY,
          agency_id INT NOT NULL,
          file_name VARCHAR(255) NULL,
          uploaded_by INT NULL,
          uploaded_by_name VARCHAR(255) NULL,
          total_records INT NOT NULL DEFAULT 0,
          new_bookings INT NOT NULL DEFAULT 0,
          updated_bookings INT NOT NULL DEFAULT 0,
          skipped_records INT NOT NULL DEFAULT 0,
          already_delivered_preserved INT NOT NULL DEFAULT 0,
          created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
          INDEX idx_ioc_uploads_agency_date (agency_id, created_at)
        )
      `);

      await executor.query(`
        CREATE TABLE IF NOT EXISTS ioc_pending_bookings (
          id INT AUTO_INCREMENT PRIMARY KEY,
          agency_id INT NOT NULL,
          booking_number VARCHAR(100) NOT NULL,
          consumer_number VARCHAR(100) NOT NULL,
          consumer_id VARCHAR(100) NULL,
          customer_name VARCHAR(255) NULL,
          customer_mobile VARCHAR(50) NULL,
          equipment VARCHAR(255) NULL,
          quantity DECIMAL(10, 2) NOT NULL DEFAULT 1.00,
          book_date VARCHAR(50) NULL,
          book_time VARCHAR(50) NULL,
          cashmemo_number VARCHAR(100) NULL,
          cashmemo_date VARCHAR(50) NULL,
          cashmemo_time VARCHAR(50) NULL,
          local_cashmemo VARCHAR(100) NULL,
          total_amount DECIMAL(10, 2) NULL,
          category VARCHAR(150) NULL,
          delivery_boy_name VARCHAR(255) NULL,
          status ENUM('PENDING', 'DELIVERED') NOT NULL DEFAULT 'PENDING',
          last_upload_id INT NULL,
          delivered_at TIMESTAMP NULL,
          delivered_sale_id INT NULL,
          delivered_by_driver_id INT NULL,
          created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
          updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
          UNIQUE KEY uq_ioc_booking_agency_num (agency_id, booking_number),
          INDEX idx_ioc_booking_agency_status (agency_id, status),
          INDEX idx_ioc_booking_consumer (agency_id, consumer_number)
        )
      `);

      const [iocSalesCols] = await executor.query(
        `SELECT COLUMN_NAME FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'sales'`
      );
      const iocSalesColNames = new Set(iocSalesCols.map((c) => c.COLUMN_NAME));
      if (!iocSalesColNames.has("booking_number")) {
        await executor.query(
          "ALTER TABLE sales ADD COLUMN booking_number VARCHAR(100) NULL AFTER client_tx_id"
        );
      }

      const [iocSalesIndexes] = await executor.query(
        `SELECT INDEX_NAME FROM information_schema.STATISTICS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'sales'`
      );
      const iocSalesIndexNames = new Set(iocSalesIndexes.map((idx) => idx.INDEX_NAME));
      if (!iocSalesIndexNames.has("idx_sales_agency_booking")) {
        await executor.query(
          "ALTER TABLE sales ADD INDEX idx_sales_agency_booking (agency_id, booking_number)"
        );
      }

      // Helper for safe idempotent column additions
      const getColSet = async (tableName) => {
        const [cols] = await executor.query(
          `SELECT COLUMN_NAME, COLUMN_TYPE FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ?`,
          [tableName]
        );
        return new Map(cols.map((c) => [c.COLUMN_NAME, c.COLUMN_TYPE]));
      };

      // --- Req 1: Office-only / NFRA category visibility ---
      const req1CatCols = await getColSet("categories");
      if (req1CatCols.size && !req1CatCols.has("is_office_only")) {
        await executor.query(
          "ALTER TABLE categories ADD COLUMN is_office_only TINYINT(1) NOT NULL DEFAULT 0"
        );
      }
      await executor.query(
        "UPDATE categories SET is_office_only = 1 WHERE UPPER(TRIM(name)) IN ('NFRA', 'NFR') AND is_office_only = 0"
      );

      const req1ProdCols = await getColSet("products");
      if (req1ProdCols.size && !req1ProdCols.has("is_office_only")) {
        await executor.query(
          "ALTER TABLE products ADD COLUMN is_office_only TINYINT(1) NOT NULL DEFAULT 0"
        );
      }

      // --- Req 3: Cashier Purchase Tab (Driver Purchase + Office Purchase + Credit Settlement) ---
      const plCols = await getColSet("purchase_loads");
      if (plCols.size) {
        if (!plCols.has("invoice_amount")) {
          await executor.query("ALTER TABLE purchase_loads ADD COLUMN invoice_amount DECIMAL(12,2) NULL");
        }
        if (!plCols.has("taxable_value")) {
          await executor.query("ALTER TABLE purchase_loads ADD COLUMN taxable_value DECIMAL(12,2) NULL");
        }
        if (!plCols.has("gst_amount")) {
          await executor.query("ALTER TABLE purchase_loads ADD COLUMN gst_amount DECIMAL(12,2) NULL");
        }
        if (!plCols.has("settlement_mode")) {
          await executor.query("ALTER TABLE purchase_loads ADD COLUMN settlement_mode VARCHAR(20) NULL");
        }
        if (!plCols.has("settlement_status")) {
          await executor.query("ALTER TABLE purchase_loads ADD COLUMN settlement_status ENUM('PENDING','PARTIAL','SETTLED') NOT NULL DEFAULT 'PENDING'");
        }
        if (!plCols.has("amount_paid")) {
          await executor.query("ALTER TABLE purchase_loads ADD COLUMN amount_paid DECIMAL(12,2) NOT NULL DEFAULT 0.00");
        }
        if (!plCols.has("settled_by")) {
          await executor.query("ALTER TABLE purchase_loads ADD COLUMN settled_by INT NULL");
        }
        if (!plCols.has("settled_at")) {
          await executor.query("ALTER TABLE purchase_loads ADD COLUMN settled_at TIMESTAMP NULL");
        }
        if (!plCols.has("cashier_remarks")) {
          await executor.query("ALTER TABLE purchase_loads ADD COLUMN cashier_remarks TEXT NULL");
        }
      }

      await executor.query(`
        CREATE TABLE IF NOT EXISTS office_purchases (
          id INT AUTO_INCREMENT PRIMARY KEY,
          agency_id INT NOT NULL,
          purchase_number VARCHAR(60) NULL,
          party_name VARCHAR(200) NOT NULL,
          invoice_number VARCHAR(100) NULL,
          product_id INT NULL,
          category_name VARCHAR(120) NULL,
          item_name VARCHAR(200) NOT NULL,
          rate DECIMAL(12,2) NOT NULL DEFAULT 0.00,
          quantity DECIMAL(12,3) NOT NULL DEFAULT 1.000,
          gst_rate DECIMAL(5,2) NOT NULL DEFAULT 0.00,
          taxable_value DECIMAL(12,2) NOT NULL DEFAULT 0.00,
          gst_amount DECIMAL(12,2) NOT NULL DEFAULT 0.00,
          total_amount DECIMAL(12,2) NOT NULL DEFAULT 0.00,
          settlement_mode ENUM('CASH','BANK','CREDIT') NOT NULL DEFAULT 'CASH',
          settlement_status ENUM('PENDING','PARTIAL','SETTLED') NOT NULL DEFAULT 'SETTLED',
          amount_paid DECIMAL(12,2) NOT NULL DEFAULT 0.00,
          purchase_date DATE NOT NULL,
          notes TEXT NULL,
          created_by INT NULL,
          created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
          updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
          INDEX idx_office_purchases_agency_date (agency_id, purchase_date)
        )
      `);

      await executor.query(`
        CREATE TABLE IF NOT EXISTS purchase_credit_payments (
          id INT AUTO_INCREMENT PRIMARY KEY,
          agency_id INT NOT NULL,
          source_type ENUM('DRIVER','OFFICE') NOT NULL,
          reference_id INT NOT NULL,
          amount DECIMAL(12,2) NOT NULL,
          payment_mode ENUM('CASH','BANK') NOT NULL DEFAULT 'CASH',
          payment_reference VARCHAR(120) NULL,
          notes TEXT NULL,
          payment_date DATE NOT NULL,
          recorded_by INT NULL,
          created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
          INDEX idx_purch_credit_ref (agency_id, source_type, reference_id),
          INDEX idx_purch_credit_date (agency_id, payment_date)
        )
      `);

      // --- Req 4: Fix missing agency_id on customer_transfer_agencies ---
      const ctaCols = await getColSet("customer_transfer_agencies");
      if (ctaCols.size && !ctaCols.has("agency_id")) {
        await executor.query("ALTER TABLE customer_transfer_agencies ADD COLUMN agency_id INT NULL AFTER id");
      }

      // --- Req 6: Complaint acceptance, zero-value replacement, defective damage types & details ---
      const ccCols = await getColSet("customer_complaints");
      if (ccCols.size) {
        if (!ccCols.has("accepted_at")) {
          await executor.query("ALTER TABLE customer_complaints ADD COLUMN accepted_at TIMESTAMP NULL");
        }
        if (!ccCols.has("accepted_by")) {
          await executor.query("ALTER TABLE customer_complaints ADD COLUMN accepted_by INT NULL");
        }
        if (!ccCols.has("resolution_sale_id")) {
          await executor.query("ALTER TABLE customer_complaints ADD COLUMN resolution_sale_id INT NULL");
        }
        if (!ccCols.has("resolution_notes")) {
          await executor.query("ALTER TABLE customer_complaints ADD COLUMN resolution_notes TEXT NULL");
        }
      }

      const sCols2 = await getColSet("sales");
      if (sCols2.size) {
        if (!sCols2.has("complaint_id")) {
          await executor.query("ALTER TABLE sales ADD COLUMN complaint_id INT NULL");
        }
        if (!sCols2.has("is_complaint_replacement")) {
          await executor.query("ALTER TABLE sales ADD COLUMN is_complaint_replacement TINYINT(1) NOT NULL DEFAULT 0");
        }
      }

      await executor.query(`
        CREATE TABLE IF NOT EXISTS defective_damage_types (
          id INT AUTO_INCREMENT PRIMARY KEY,
          agency_id INT NULL,
          name VARCHAR(120) NOT NULL,
          is_active TINYINT(1) NOT NULL DEFAULT 1,
          created_by INT NULL,
          created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
          UNIQUE KEY uq_damage_type_agency_name (agency_id, name)
        )
      `);

      const defaultDamageTypes = [
        "Under Weight",
        "Over Weight",
        "Valve Leak",
        "Water Filled",
        "Pin Broken",
        "Pin Stuck Closed",
        "Pin Stuck Open",
        "Under Weight (sealed)",
        "Bung Leak (sealed)",
        "Bung Leak (unsealed)",
        "Body Leak (sealed)",
        "Body Leak (unsealed)",
        "DMC Cylinder (sealed)",
        "DMC Cylinder (unsealed)",
        "Unserviceable (dented)",
      ];
      for (const dt of defaultDamageTypes) {
        await executor.query(
          `INSERT INTO defective_damage_types (agency_id, name, is_active)
           SELECT NULL, ?, 1
           WHERE NOT EXISTS (
             SELECT 1 FROM defective_damage_types WHERE agency_id IS NULL AND LOWER(name) = LOWER(?)
           )`,
          [dt, dt]
        );
      }

      await executor.query(`
        CREATE TABLE IF NOT EXISTS defective_cylinder_details (
          id INT AUTO_INCREMENT PRIMARY KEY,
          agency_id INT NOT NULL,
          stock_transaction_id INT NULL,
          reference_id BIGINT NULL,
          product_id INT NULL,
          customer_id INT NULL,
          driver_id INT NULL,
          damage_type VARCHAR(120) NULL,
          serial_number VARCHAR(100) NULL,
          net_weight DECIMAL(8,2) NULL,
          notes TEXT NULL,
          assigned_date DATE NULL,
          recorded_by INT NULL,
          created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
          updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
          INDEX idx_def_det_agency (agency_id, created_at),
          INDEX idx_def_det_st (stock_transaction_id),
          INDEX idx_def_det_ref (reference_id)
        )
      `);

      // --- Req 13: Bulk IOC Online Sales Reconciliation ---
      await executor.query(`
        CREATE TABLE IF NOT EXISTS online_sales_reconciliations (
          id INT AUTO_INCREMENT PRIMARY KEY,
          agency_id INT NOT NULL,
          reconciliation_date DATE NOT NULL,
          period_start DATE NOT NULL,
          period_end DATE NOT NULL,
          expected_amount DECIMAL(12,2) NOT NULL DEFAULT 0.00,
          received_amount DECIMAL(12,2) NOT NULL DEFAULT 0.00,
          difference_amount DECIMAL(12,2) NOT NULL DEFAULT 0.00,
          reference_no VARCHAR(120) NULL,
          notes TEXT NULL,
          status ENUM('MATCHED','SHORT','EXCESS') NOT NULL DEFAULT 'MATCHED',
          recorded_by INT NULL,
          created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
          updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
          INDEX idx_online_recon_agency_date (agency_id, reconciliation_date)
        )
      `);

      // --- Req 14: Office Expense Entry Redesign ---
      const oeCols = await getColSet("office_expenses");
      if (oeCols.size) {
        const catType = String(oeCols.get("category") || "").toLowerCase();
        if (catType.includes("enum")) {
          await executor.query(
            "ALTER TABLE office_expenses MODIFY COLUMN category VARCHAR(100) NOT NULL"
          );
        }
        if (!oeCols.has("vehicle_number")) {
          await executor.query("ALTER TABLE office_expenses ADD COLUMN vehicle_number VARCHAR(60) NULL");
        }
        if (!oeCols.has("expense_type")) {
          await executor.query("ALTER TABLE office_expenses ADD COLUMN expense_type VARCHAR(80) NULL");
        }
        if (!oeCols.has("voucher_number")) {
          await executor.query("ALTER TABLE office_expenses ADD COLUMN voucher_number VARCHAR(80) NULL");
        }
        if (!oeCols.has("receipt_name")) {
          await executor.query("ALTER TABLE office_expenses ADD COLUMN receipt_name VARCHAR(200) NULL");
        }
        if (!oeCols.has("expense_date")) {
          await executor.query("ALTER TABLE office_expenses ADD COLUMN expense_date DATE NULL");
        }
      }

      // --- Req 16: Basic Safety Check ---
      await executor.query(`
        CREATE TABLE IF NOT EXISTS basic_safety_checks (
          id INT AUTO_INCREMENT PRIMARY KEY,
          agency_id INT NOT NULL,
          check_date DATE NOT NULL,
          customer_id INT NULL,
          consumer_number VARCHAR(100) NOT NULL,
          consumer_name VARCHAR(255) NOT NULL,
          check_interval_years INT NOT NULL DEFAULT 5,
          tube_changed TINYINT(1) NOT NULL DEFAULT 0,
          items_changed TEXT NULL,
          remarks TEXT NULL,
          next_due_date DATE NULL,
          conducted_by VARCHAR(150) NULL,
          created_by INT NULL,
          created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
          updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
          INDEX idx_safety_checks_agency_date (agency_id, check_date),
          INDEX idx_safety_checks_consumer (agency_id, consumer_number)
        )
      `);

      // --- Dec 29 PDF Req 1: expenses.approved_at / approved_by ---
      const expCols = await getColSet("expenses");
      if (expCols.size) {
        if (!expCols.has("approved_at")) {
          await executor.query("ALTER TABLE expenses ADD COLUMN approved_at TIMESTAMP NULL");
        }
        if (!expCols.has("approved_by")) {
          await executor.query("ALTER TABLE expenses ADD COLUMN approved_by INT NULL");
        }
      }

      // --- Dec 29 PDF Req 4: GST breakdown on purchase_loads & purchase_load_items ---
      const plCols2 = await getColSet("purchase_loads");
      if (plCols2.size) {
        if (!plCols2.has("gst_rate")) {
          await executor.query("ALTER TABLE purchase_loads ADD COLUMN gst_rate DECIMAL(5,2) NULL");
        }
        if (!plCols2.has("gst_split_type")) {
          await executor.query("ALTER TABLE purchase_loads ADD COLUMN gst_split_type ENUM('CGST_SGST','IGST') NULL");
        }
        if (!plCols2.has("cgst_amount")) {
          await executor.query("ALTER TABLE purchase_loads ADD COLUMN cgst_amount DECIMAL(12,2) NULL");
        }
        if (!plCols2.has("sgst_amount")) {
          await executor.query("ALTER TABLE purchase_loads ADD COLUMN sgst_amount DECIMAL(12,2) NULL");
        }
        if (!plCols2.has("igst_amount")) {
          await executor.query("ALTER TABLE purchase_loads ADD COLUMN igst_amount DECIMAL(12,2) NULL");
        }
      }
      const pliCols = await getColSet("purchase_load_items");
      if (pliCols.size) {
        if (!pliCols.has("gst_rate")) {
          await executor.query("ALTER TABLE purchase_load_items ADD COLUMN gst_rate DECIMAL(5,2) NULL");
        }
        if (!pliCols.has("taxable_value")) {
          await executor.query("ALTER TABLE purchase_load_items ADD COLUMN taxable_value DECIMAL(12,2) NULL");
        }
        if (!pliCols.has("gst_amount")) {
          await executor.query("ALTER TABLE purchase_load_items ADD COLUMN gst_amount DECIMAL(12,2) NULL");
        }
      }

      // --- Dec 29 PDF Req 6: Settlement & GST columns on empty_cylinder_loads / items + RETURN source_type ---
      const eclCols = await getColSet("empty_cylinder_loads");
      if (eclCols.size) {
        if (!eclCols.has("invoice_amount")) {
          await executor.query("ALTER TABLE empty_cylinder_loads ADD COLUMN invoice_amount DECIMAL(12,2) NULL");
        }
        if (!eclCols.has("taxable_value")) {
          await executor.query("ALTER TABLE empty_cylinder_loads ADD COLUMN taxable_value DECIMAL(12,2) NULL");
        }
        if (!eclCols.has("gst_rate")) {
          await executor.query("ALTER TABLE empty_cylinder_loads ADD COLUMN gst_rate DECIMAL(5,2) NULL");
        }
        if (!eclCols.has("gst_amount")) {
          await executor.query("ALTER TABLE empty_cylinder_loads ADD COLUMN gst_amount DECIMAL(12,2) NULL");
        }
        if (!eclCols.has("gst_split_type")) {
          await executor.query("ALTER TABLE empty_cylinder_loads ADD COLUMN gst_split_type ENUM('CGST_SGST','IGST') NULL");
        }
        if (!eclCols.has("cgst_amount")) {
          await executor.query("ALTER TABLE empty_cylinder_loads ADD COLUMN cgst_amount DECIMAL(12,2) NULL");
        }
        if (!eclCols.has("sgst_amount")) {
          await executor.query("ALTER TABLE empty_cylinder_loads ADD COLUMN sgst_amount DECIMAL(12,2) NULL");
        }
        if (!eclCols.has("igst_amount")) {
          await executor.query("ALTER TABLE empty_cylinder_loads ADD COLUMN igst_amount DECIMAL(12,2) NULL");
        }
        if (!eclCols.has("settlement_mode")) {
          await executor.query("ALTER TABLE empty_cylinder_loads ADD COLUMN settlement_mode VARCHAR(20) NULL");
        }
        if (!eclCols.has("settlement_status")) {
          await executor.query("ALTER TABLE empty_cylinder_loads ADD COLUMN settlement_status ENUM('PENDING','PARTIAL','SETTLED') NOT NULL DEFAULT 'PENDING'");
        }
        if (!eclCols.has("amount_paid")) {
          await executor.query("ALTER TABLE empty_cylinder_loads ADD COLUMN amount_paid DECIMAL(12,2) NOT NULL DEFAULT 0.00");
        }
        if (!eclCols.has("settled_by")) {
          await executor.query("ALTER TABLE empty_cylinder_loads ADD COLUMN settled_by INT NULL");
        }
        if (!eclCols.has("settled_at")) {
          await executor.query("ALTER TABLE empty_cylinder_loads ADD COLUMN settled_at TIMESTAMP NULL");
        }
        if (!eclCols.has("cashier_remarks")) {
          await executor.query("ALTER TABLE empty_cylinder_loads ADD COLUMN cashier_remarks TEXT NULL");
        }
      }
      const ecliCols = await getColSet("empty_cylinder_load_items");
      if (ecliCols.size) {
        if (!ecliCols.has("purchase_amount")) {
          await executor.query("ALTER TABLE empty_cylinder_load_items ADD COLUMN purchase_amount DECIMAL(12,2) NULL");
        }
        if (!ecliCols.has("gst_rate")) {
          await executor.query("ALTER TABLE empty_cylinder_load_items ADD COLUMN gst_rate DECIMAL(5,2) NULL");
        }
        if (!ecliCols.has("taxable_value")) {
          await executor.query("ALTER TABLE empty_cylinder_load_items ADD COLUMN taxable_value DECIMAL(12,2) NULL");
        }
        if (!ecliCols.has("gst_amount")) {
          await executor.query("ALTER TABLE empty_cylinder_load_items ADD COLUMN gst_amount DECIMAL(12,2) NULL");
        }
      }
      const pcpCols = await getColSet("purchase_credit_payments");
      if (pcpCols.size) {
        const srcType = String(pcpCols.get("source_type") || "").toUpperCase();
        if (!srcType.includes("'RETURN'")) {
          await executor.query(
            "ALTER TABLE purchase_credit_payments MODIFY COLUMN source_type ENUM('DRIVER','OFFICE','RETURN') NOT NULL"
          );
        }
      }

      // --- Dec 29 PDF Req 11: Preserve customer/complaint link on defective stock transactions ---
      const stCols = await getColSet("stock_transactions");
      if (stCols.size) {
        if (!stCols.has("customer_id")) {
          await executor.query("ALTER TABLE stock_transactions ADD COLUMN customer_id INT NULL");
        }
        if (!stCols.has("complaint_id")) {
          await executor.query("ALTER TABLE stock_transactions ADD COLUMN complaint_id INT NULL");
        }
      }

      // --- Dec 29 PDF Req 13: Driver complaint rejection status & audit fields ---
      const ccCols2 = await getColSet("customer_complaints");
      if (ccCols2.size) {
        const statusType = String(ccCols2.get("status") || "").toUpperCase();
        if (statusType.includes("ENUM") && !statusType.includes("'REJECTED'")) {
          await executor.query(
            "ALTER TABLE customer_complaints MODIFY COLUMN status ENUM('OPEN','IN_PROGRESS','RESOLVED','REJECTED') NOT NULL DEFAULT 'OPEN'"
          );
        }
        if (!ccCols2.has("rejected_at")) {
          await executor.query("ALTER TABLE customer_complaints ADD COLUMN rejected_at TIMESTAMP NULL");
        }
        if (!ccCols2.has("rejected_by")) {
          await executor.query("ALTER TABLE customer_complaints ADD COLUMN rejected_by INT NULL");
        }
        if (!ccCols2.has("rejection_reason")) {
          await executor.query("ALTER TABLE customer_complaints ADD COLUMN rejection_reason TEXT NULL");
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


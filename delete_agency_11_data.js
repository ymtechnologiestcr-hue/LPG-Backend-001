import mysql from "mysql2/promise";
import dotenv from "dotenv";
import path from "path";
import { fileURLToPath } from "url";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

dotenv.config({ path: path.resolve(__dirname, ".env") });

const connectionString = process.env.DATABASE_URL;

if (!connectionString) {
  console.error("DATABASE_URL is not set in .env");
  process.exit(1);
}

const AGENCY_ID = 11;
const isConfirmed = process.argv.includes("--confirm");
const deleteStaff = process.argv.includes("--delete-staff");

async function run() {
  const connection = await mysql.createConnection(connectionString);

  try {
    const [agencies] = await connection.execute(
      "SELECT id, agency_name, email_id, phone_number, status FROM agencies WHERE id = ?",
      [AGENCY_ID],
    );
    if (agencies.length === 0) {
      console.error(`Agency ${AGENCY_ID} not found.`);
      process.exit(1);
    }
    console.log("Target Agency (PRESERVED):", agencies[0]);

    const [owners] = await connection.execute(
      "SELECT id, name, email, phone, role, status FROM users WHERE agency_id = ? AND role = 'OWNER'",
      [AGENCY_ID],
    );
    console.log("Owner Login (PRESERVED):", owners);

    if (!isConfirmed) {
      console.log("\n--- DRY RUN (no data modified; pass --confirm to execute) ---");
      const [counts] = await connection.execute(
        `SELECT
          (SELECT COUNT(*) FROM users WHERE agency_id = ? AND role = 'CUSTOMER') AS customers,
          (SELECT COUNT(*) FROM users WHERE agency_id = ? AND role NOT IN ('OWNER', 'CUSTOMER')) AS staff_users,
          (SELECT COUNT(*) FROM addresses a JOIN users u ON a.user_id = u.id WHERE u.agency_id = ? AND u.role = 'CUSTOMER') AS customer_addresses,
          (SELECT COUNT(*) FROM addresses a JOIN users u ON a.user_id = u.id WHERE u.agency_id = ? AND u.role != 'CUSTOMER') AS non_customer_addresses,
          (SELECT COUNT(*) FROM sales WHERE agency_id = ?) AS sales,
          (SELECT COUNT(*) FROM sales_items WHERE agency_id = ?) AS sales_items,
          (SELECT COUNT(*) FROM payments WHERE agency_id = ?) AS payments,
          (SELECT COUNT(*) FROM driver_sale_otps WHERE agency_id = ?) AS driver_sale_otps,
          (SELECT COUNT(*) FROM settlement_history WHERE agency_id = ?) AS settlement_history,
          (SELECT COUNT(*) FROM settlements WHERE agency_id = ?) AS settlements,
          (SELECT COUNT(*) FROM stock WHERE agency_id = ?) AS stock,
          (SELECT COUNT(*) FROM stock_transactions WHERE agency_id = ?) AS stock_transactions,
          (SELECT COUNT(*) FROM daily_stock_snapshots WHERE agency_id = ?) AS daily_stock_snapshots,
          (SELECT COUNT(*) FROM purchase_loads WHERE agency_id = ?) AS purchase_loads,
          (SELECT COUNT(*) FROM purchase_trips WHERE agency_id = ?) AS purchase_trips,
          (SELECT COUNT(*) FROM expenses WHERE agency_id = ?) AS expenses,
          (SELECT COUNT(*) FROM cashier_openings WHERE agency_id = ?) AS cashier_openings,
          (SELECT COUNT(*) FROM drivers WHERE agency_id = ?) AS drivers`,
        Array(18).fill(AGENCY_ID),
      );
      console.table(counts[0]);
      console.log(`deleteStaff mode: ${deleteStaff}`);
      return;
    }

    await connection.beginTransaction();

    // 1. Sales & payments & settlements & cashier & expenses & issues
    const agencyScopedDeletes = [
      ["driver_sale_otps", "DELETE FROM driver_sale_otps WHERE agency_id = ?"],
      ["settlement_history", "DELETE FROM settlement_history WHERE agency_id = ?"],
      ["credit_sales_payments", "DELETE FROM credit_sales_payments WHERE agency_id = ?"],
      ["payments", "DELETE FROM payments WHERE agency_id = ?"],
      ["sales_items", "DELETE FROM sales_items WHERE agency_id = ?"],
      ["sales", "DELETE FROM sales WHERE agency_id = ?"],
      ["settlements", "DELETE FROM settlements WHERE agency_id = ?"],
      ["cash_collections", "DELETE FROM cash_collections WHERE agency_id = ?"],
      ["cashier_closings", "DELETE FROM cashier_closings WHERE agency_id = ?"],
      ["cashier_openings", "DELETE FROM cashier_openings WHERE agency_id = ?"],
      ["cashier_receipts", "DELETE FROM cashier_receipts WHERE agency_id = ?"],
      ["expenses", "DELETE FROM expenses WHERE agency_id = ?"],
      ["office_expenses", "DELETE FROM office_expenses WHERE agency_id = ?"],
      ["other_payments", "DELETE FROM other_payments WHERE agency_id = ?"],
      ["reports", "DELETE FROM reports WHERE agency_id = ?"],
    ];

    // 2. Stock & purchase loads
    const stockScopedDeletes = [
      [
        "empty_cylinder_load_items",
        "DELETE i FROM empty_cylinder_load_items i JOIN empty_cylinder_loads l ON i.load_id = l.id WHERE l.agency_id = ?",
      ],
      ["empty_cylinder_loads", "DELETE FROM empty_cylinder_loads WHERE agency_id = ?"],
      ["purchase_load_items", "DELETE FROM purchase_load_items WHERE agency_id = ?"],
      ["purchase_loads", "DELETE FROM purchase_loads WHERE agency_id = ?"],
      ["purchase_trips", "DELETE FROM purchase_trips WHERE agency_id = ?"],
      ["stock_transactions", "DELETE FROM stock_transactions WHERE agency_id = ?"],
      ["daily_stock_snapshots", "DELETE FROM daily_stock_snapshots WHERE agency_id = ?"],
      ["stock", "DELETE FROM stock WHERE agency_id = ?"],
      ["stock_areas", "DELETE FROM stock_areas WHERE agency_id = ?"],
    ];

    // 3. Customer-related data
    const customerScopedDeletes = [
      ["customer_complaints", "DELETE FROM customer_complaints WHERE agency_id = ?"],
      [
        "customer_connection_transfers",
        "DELETE FROM customer_connection_transfers WHERE agency_id = ?",
      ],
      ["customer_transfer_agencies", "DELETE FROM customer_transfer_agencies WHERE agency_id = ?"],
      [
        "customer_name_change_requests",
        "DELETE FROM customer_name_change_requests WHERE agency_id = ?",
      ],
      [
        "customer_new_connection_products",
        "DELETE p FROM customer_new_connection_products p JOIN customer_new_connections c ON p.connection_id = c.id WHERE c.agency_id = ?",
      ],
      ["customer_new_connections", "DELETE FROM customer_new_connections WHERE agency_id = ?"],
      ["customer_pr_penalties", "DELETE FROM customer_pr_penalties WHERE agency_id = ?"],
      ["issues", "DELETE FROM issues WHERE agency_id = ?"],
      [
        "driver_returns",
        "DELETE dr FROM driver_returns dr JOIN users u ON dr.customer_id = u.id WHERE u.agency_id = ?",
      ],
      [
        "cross_agency_sales_address_detach",
        "UPDATE sales s JOIN addresses a ON s.address_id = a.id JOIN users u ON a.user_id = u.id SET s.address_id = NULL WHERE u.agency_id = ? AND u.role = 'CUSTOMER' AND s.agency_id != ?",
      ],
      [
        "cross_agency_sales_customer_detach",
        "UPDATE sales s JOIN users u ON s.customer_id = u.id SET s.customer_id = NULL WHERE u.agency_id = ? AND u.role = 'CUSTOMER' AND s.agency_id != ?",
      ],
      [
        "addresses",
        deleteStaff
          ? "DELETE a FROM addresses a JOIN users u ON a.user_id = u.id WHERE u.agency_id = ? AND u.role != 'OWNER'"
          : "DELETE a FROM addresses a JOIN users u ON a.user_id = u.id WHERE u.agency_id = ? AND u.role = 'CUSTOMER'",
      ],
      [
        "auth_otp_logs",
        deleteStaff
          ? "DELETE l FROM auth_otp_logs l JOIN users u ON l.user_id = u.id WHERE u.agency_id = ? AND u.role != 'OWNER'"
          : "DELETE l FROM auth_otp_logs l JOIN users u ON l.user_id = u.id WHERE u.agency_id = ? AND u.role = 'CUSTOMER'",
      ],
    ];

    for (const [label, sql] of [
      ...agencyScopedDeletes,
      ...stockScopedDeletes,
      ...customerScopedDeletes,
    ]) {
      const paramCount = (sql.match(/\?/g) || []).length;
      const [res] = await connection.execute(sql, Array(paramCount).fill(AGENCY_ID));
      const action = sql.trimStart().startsWith("UPDATE") ? "Updated" : "Deleted";
      console.log(`${action} ${res.affectedRows} rows in ${label}`);
    }

    if (deleteStaff) {
      const [drRes] = await connection.execute("DELETE FROM drivers WHERE agency_id = ?", [
        AGENCY_ID,
      ]);
      console.log(`Deleted ${drRes.affectedRows} rows from drivers`);

      const [ujpRes] = await connection.execute(
        "DELETE p FROM user_job_profiles p JOIN users u ON p.user_id = u.id WHERE u.agency_id = ? AND u.role != 'OWNER'",
        [AGENCY_ID],
      );
      console.log(`Deleted ${ujpRes.affectedRows} rows from user_job_profiles`);

      const [uRes] = await connection.execute(
        "DELETE FROM users WHERE agency_id = ? AND role != 'OWNER'",
        [AGENCY_ID],
      );
      console.log(`Deleted ${uRes.affectedRows} non-owner rows from users`);
    } else {
      const [uRes] = await connection.execute(
        "DELETE FROM users WHERE agency_id = ? AND role = 'CUSTOMER'",
        [AGENCY_ID],
      );
      console.log(`Deleted ${uRes.affectedRows} customer rows from users`);
    }

    await connection.commit();
    console.log(`\nSuccessfully cleaned data for agency ${AGENCY_ID}. Agency & OWNER preserved.`);
  } catch (err) {
    await connection.rollback().catch(() => {});
    console.error("Error during cleanup (rolled back):", err);
    process.exitCode = 1;
  } finally {
    await connection.end();
  }
}

run();

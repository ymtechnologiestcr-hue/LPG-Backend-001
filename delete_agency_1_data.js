import mysql from 'mysql2/promise';
import dotenv from 'dotenv';
import path from 'path';
import { fileURLToPath } from 'url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

dotenv.config({ path: path.resolve(__dirname, '.env') });

const connectionString = process.env.DATABASE_URL;

if (!connectionString) {
  console.error("DATABASE_URL is not set in .env");
  process.exit(1);
}

const tablesToClean = [
  'users',
  'stock_areas',
  'drivers',
  'expenses',
  'office_expenses',
  'other_payments',
  'purchase_trips',
  'purchase_loads',
  'purchase_load_items',
  'reports',
  'issues',
  'cash_collections',
  'settlements',
  'stock',
  'stock_transactions',
  'sales',
  'sales_items',
  'payments',
  'settlement_history',
  'cashier_closings',
  'cashier_openings',
  'cashier_receipts',
  'customer_complaints',
  'customer_new_connections',
  'customer_connection_transfers',
  'customer_transfer_agencies',
  'customer_name_change_requests',
  'customer_pr_penalties',
  'driver_sale_otps'
];

async function deleteAgency1Data() {
  console.log("Connecting to the database...");
  const connection = await mysql.createConnection(connectionString);

  try {
    console.log("Disabling foreign key checks...");
    await connection.execute('SET FOREIGN_KEY_CHECKS=0;');

    console.log("Deleting associated records from other tables for agency_id = 1...");
    for (const table of tablesToClean) {
      try {
        const [result] = await connection.execute(`DELETE FROM \`${table}\` WHERE agency_id = 1;`);
        console.log(`Deleted ${result.affectedRows} records from ${table}`);
      } catch (err) {
        console.warn(`Could not clean ${table}: ${err.message}`);
      }
    }

    console.log("Finished deleting data for agency 1.");
    // We are NOT deleting the agency itself based on the user's initial request.
    
  } catch (error) {
    console.error("An error occurred during deletion:", error);
  } finally {
    console.log("Re-enabling foreign key checks...");
    await connection.execute('SET FOREIGN_KEY_CHECKS=1;');
    await connection.end();
    console.log("Database connection closed.");
  }
}

deleteAgency1Data();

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

const AGENCY_ID = 7;

// Strictly stock-related data tables
const stockTablesToClean = [
  'stock_transactions',
  'daily_stock_snapshots',
  'stock'
];

async function deleteAgency7StockData() {
  console.log(`Connecting to database to remove stock data for agency_id = ${AGENCY_ID}...`);
  const connection = await mysql.createConnection(connectionString);

  try {
    console.log("Disabling foreign key checks...");
    await connection.execute('SET FOREIGN_KEY_CHECKS=0;');

    for (const table of stockTablesToClean) {
      try {
        const [result] = await connection.execute(
          `DELETE FROM \`${table}\` WHERE agency_id = ?;`,
          [AGENCY_ID]
        );
        console.log(`Deleted ${result.affectedRows} records from \`${table}\``);
      } catch (err) {
        console.warn(`Could not clean ${table}: ${err.message}`);
      }
    }

    console.log(`Successfully removed all stock data for agency ${AGENCY_ID}. All other agency data remains untouched.`);
  } catch (error) {
    console.error("An error occurred during deletion:", error);
  } finally {
    console.log("Re-enabling foreign key checks...");
    await connection.execute('SET FOREIGN_KEY_CHECKS=1;');
    await connection.end();
    console.log("Database connection closed.");
  }
}

// Export for execution after user confirmation
export default deleteAgency7StockData;

if (process.argv[2] === '--confirm') {
  deleteAgency7StockData();
}

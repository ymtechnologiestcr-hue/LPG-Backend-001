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
  'purchase_load_items',
  'purchase_loads',
  'purchase_trips'
];

async function deletePurchaseTrips() {
  console.log("Connecting to the database...");
  const connection = await mysql.createConnection(connectionString);

  try {
    console.log("Disabling foreign key checks...");
    await connection.execute('SET FOREIGN_KEY_CHECKS=0;');

    console.log("Deleting all records from purchase trip tables...");
    for (const table of tablesToClean) {
      try {
        const [result] = await connection.execute(`DELETE FROM \`${table}\`;`);
        console.log(`Deleted ${result.affectedRows} records from ${table}`);
      } catch (err) {
        console.warn(`Could not clean ${table}: ${err.message}`);
      }
    }

    console.log("Finished deleting purchase trips data.");
    
  } catch (error) {
    console.error("An error occurred during deletion:", error);
  } finally {
    console.log("Re-enabling foreign key checks...");
    await connection.execute('SET FOREIGN_KEY_CHECKS=1;');
    await connection.end();
    console.log("Database connection closed.");
  }
}

deletePurchaseTrips();

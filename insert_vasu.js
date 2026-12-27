import dotenv from "dotenv";
dotenv.config();

import bcrypt from "bcryptjs";
import mysql from 'mysql2/promise';

async function run() {
  const connectionString = process.env.DATABASE_URL;
  if (!connectionString) {
    console.error("DATABASE_URL is not set in .env");
    process.exit(1);
  }

  try {
    const email = "vasu@gmail.com";
    const plaintextPassword = "Password@123";
    const name = "Vasu"; // Default name
    const role = "SUPER_ADMIN"; // Or OWNER, setting to SUPER_ADMIN so they have all access
    const agencyId = 1;

    console.log(`Hashing password for ${email}...`);
    const hashedPassword = await bcrypt.hash(plaintextPassword, 10);

    const connection = await mysql.createConnection(connectionString);

    console.log(`Inserting user into database...`);
    const [result] = await connection.execute(
      "INSERT INTO users (agency_id, name, email, password, role) VALUES (?, ?, ?, ?, ?)",
      [agencyId, name, email, hashedPassword, role]
    );

    console.log(`Inserted 1 row. New user ID: ${result.insertId}`);
    
    await connection.end();
    console.log(`User created successfully!`);
    
    process.exit(0);
  } catch (e) {
    console.error(e);
    process.exit(1);
  }
}

run();

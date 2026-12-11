import bcrypt from "bcryptjs";
import db from "../config/db.js";
import { resolveOrCreateAgencyStockAreaId } from "../utils/agencyStockScope.js";

const DEFAULT_OWNER_PASSWORD =
  process.env.DEFAULT_OWNER_PASSWORD || "password@123";

export const registerAgency = async (req, res) => {
  const connection = await db.getConnection();

  try {
    // 0. Handle empty body
    if (!req.body || Object.keys(req.body).length === 0) {
      return res.status(400).json({
        success: false,
        message: "Missing required fields.",
      });
    }

    // Support both snake_case and camelCase inputs, safely trim strings
    const agency_name = (req.body.agency_name || req.body.agencyName || "")
      .toString()
      .trim();
    const gst_number = (req.body.gst_number || req.body.gstNumber || "")
      .toString()
      .trim();
    const phone_number = (req.body.phone_number || req.body.phoneNumber || "")
      .toString()
      .trim();
    const email_id = (req.body.email_id || req.body.emailId || "")
      .toString()
      .trim()
      .toLowerCase();
    const address = (req.body.address || "").toString().trim();
    const state = (req.body.state || "").toString().trim();
    const district = (req.body.district || "").toString().trim();
    const pin_code = (req.body.pin_code || req.body.pinCode || "")
      .toString()
      .trim();
    const subscription_plan = (
      req.body.subscription_plan ||
      req.body.subscriptionPlan ||
      ""
    )
      .toString()
      .trim();

    // Handle boolean or string boolean for terms
    let terms_accepted = req.body.terms_accepted ?? req.body.agreedToTerms;
    if (terms_accepted === "true") terms_accepted = true;
    if (terms_accepted === "false") terms_accepted = false;

    // 1. Validation for required fields & format
    const invalidStatePlaceholders = [
      "- select one -",
      "-- select --",
      "select one",
      "select state",
      "- select -",
    ];
    const isStateInvalid =
      !state || invalidStatePlaceholders.includes(state.toLowerCase());

    const errors = {};
    if (!agency_name) errors.agency_name = "Agency name is required.";
    if (!gst_number) errors.gst_number = "GST number is required.";
    if (!phone_number) errors.phone_number = "Phone number is required.";
    if (!email_id) errors.email_id = "Email address is required.";
    if (!address) errors.address = "Address is required.";
    if (isStateInvalid) errors.state = "Please provide a valid state.";
    if (!district) errors.district = "District is required.";
    if (!pin_code) errors.pin_code = "PIN code is required.";

    if (Object.keys(errors).length > 0) {
      const missingList = Object.keys(errors).join(", ");
      return res.status(400).json({
        success: false,
        message: `Missing required fields: ${missingList}.`,
        errors,
      });
    }

    if (!terms_accepted) {
      return res.status(400).json({
        success: false,
        message: "You must accept the Terms & Conditions.",
        errors: { terms_accepted: "You must accept the Terms & Conditions." },
      });
    }

    await connection.beginTransaction();

    // 2. Check if agency email or phone already exists in users table
    const [existingUsers] = await connection.execute(
      "SELECT id FROM users WHERE LOWER(email) = LOWER(?) OR phone = ?",
      [email_id, phone_number],
    );

    if (existingUsers.length > 0) {
      await connection.rollback();
      return res.status(409).json({
        success: false,
        message: "An account with this email or phone number already exists.",
      });
    }

    // 3. Insert Agency with sequential agency_number starting at #1
    const [seqRows] = await connection.execute(
      "SELECT COUNT(*) AS total_cnt, COALESCE(MAX(agency_number), 0) AS max_num FROM agencies FOR UPDATE",
    );
    const totalAgencies = Number(seqRows[0]?.total_cnt || 0);
    const nextAgencyNumber = totalAgencies === 0 ? 1 : Number(seqRows[0]?.max_num || 0) + 1;
    if (totalAgencies === 0) {
      await connection.query("ALTER TABLE agencies AUTO_INCREMENT = 1");
    }

    const [agencyResult] = await connection.execute(
      `
      INSERT INTO agencies (
        agency_number, agency_name, gst_number, phone_number, email_id, address, 
        state, district, pin_code, subscription_plan, terms_accepted, status
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'ACTIVE')
      `,
      [
        nextAgencyNumber,
        agency_name,
        gst_number,
        phone_number,
        email_id,
        address,
        state,
        district,
        pin_code,
        subscription_plan || null,
        terms_accepted ? 1 : 0,
      ],
    );

    const agencyId = agencyResult.insertId;

    // Ensure every newly onboarded agency starts with its own valid default stock_area
    await resolveOrCreateAgencyStockAreaId(connection, agencyId);

    // 4. Ensure at most one OWNER user can exist per agency, then create the OWNER user
    const [existingOwner] = await connection.execute(
      "SELECT id FROM users WHERE agency_id = ? AND role = 'OWNER' LIMIT 1 FOR UPDATE",
      [agencyId],
    );

    if (existingOwner.length > 0) {
      await connection.rollback();
      return res.status(409).json({
        success: false,
        message: "Only one OWNER account is allowed per agency.",
      });
    }

    // The owner can log in using email/phone + default password or OTP.
    const hashedPassword = await bcrypt.hash(DEFAULT_OWNER_PASSWORD, 10);
    await connection.execute(
      `
      INSERT INTO users (name, company_name, email, phone, password, role, status, agency_id)
      VALUES (?, ?, ?, ?, ?, 'OWNER', 'ACTIVE', ?)
      `,
      [
        agency_name, // Defaulting owner name to agency name initially
        agency_name,
        email_id,
        phone_number,
        hashedPassword,
        agencyId,
      ],
    );

    await connection.commit();

    return res.status(201).json({
      success: true,
      message: "Agency registered successfully! You can now log in.",
      agency_id: agencyId,
      agency_number: nextAgencyNumber,
      agencyNumber: nextAgencyNumber,
    });
  } catch (error) {
    await connection.rollback();
    console.error("Error registering agency:", error);
    if (error?.code === "ER_DUP_ENTRY" && String(error?.message || "").includes("uq_users_single_owner_per_agency")) {
      return res.status(409).json({
        success: false,
        message: "Only one OWNER account is allowed per agency.",
      });
    }
    return res.status(500).json({
      success: false,
      message: "Server Error during agency registration.",
      error: error.message,
    });
  } finally {
    connection.release();
  }
};

import fs from "fs";
import xlsx from "xlsx";

const HEADER_ALIASES = {
  booking_number: [
    "book no",
    "book number",
    "booking no",
    "booking number",
    "booking id",
    "order no",
    "order number",
    "order id",
    "ref no",
    "reference no",
  ],
  consumer_number: [
    "consumer no",
    "consumer number",
    "consumerno",
    "consumer #",
  ],
  consumer_id: [
    "consumer id",
    "consumerid",
  ],
  customer_name: [
    "customer name",
    "consumer name",
    "cust name",
    "name",
  ],
  customer_mobile: [
    "customer mobile",
    "mobile",
    "mobile no",
    "mobile number",
    "phone",
    "phone no",
    "phone number",
    "contact no",
  ],
  equipment: [
    "equipment",
    "product",
    "item",
    "item name",
    "product name",
    "cylinder type",
  ],
  quantity: ["qty", "quantity", "cylinders", "nos"],
  book_date: ["book date", "booking date", "order date"],
  book_time: ["book time", "booking time"],
  cashmemo_number: ["cashmemo number", "cashmemo no", "cash memo no", "cash memo number"],
  cashmemo_date: ["cashmemo date", "cash memo date"],
  cashmemo_time: ["cashmemo time", "cash memo time"],
  local_cashmemo: ["local cashmemo", "local cash memo"],
  total_amount: ["total", "total amount", "amount", "net amount"],
  category: ["category", "connection type"],
  delivery_boy_name: ["delivery boy", "delivery man", "driver", "driver name"],
  status: ["status", "booking status", "delivery status"],
};

const normalizeHeaderCell = (value) =>
  String(value ?? "")
    .trim()
    .toLowerCase()
    .replace(/[_./#:-]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();

const ALIAS_LOOKUP = (() => {
  const map = new Map();
  for (const [field, aliases] of Object.entries(HEADER_ALIASES)) {
    for (const alias of aliases) {
      map.set(normalizeHeaderCell(alias), field);
    }
  }
  return map;
})();

const cleanCellText = (value) => {
  if (value === null || value === undefined) return "";
  return String(value).replace(/\u00a0/g, " ").trim();
};

const parseDecimalOrNull = (value) => {
  const text = cleanCellText(value).replace(/,/g, "");
  if (!text) return null;
  const parsed = Number(text);
  return Number.isFinite(parsed) ? parsed : null;
};

const parseQuantityValue = (value) => {
  const parsed = parseDecimalOrNull(value);
  if (parsed === null || parsed <= 0) return 1;
  return parsed;
};

/**
 * Finds the header row index by scanning early rows for known IOC Pending Booking
 * Register columns or simpler Order Number / Consumer Number headers.
 */
const detectHeaderRow = (rows) => {
  const scanLimit = Math.min(rows.length, 30);
  let best = null;

  for (let rowIndex = 0; rowIndex < scanLimit; rowIndex += 1) {
    const row = Array.isArray(rows[rowIndex]) ? rows[rowIndex] : [];
    const columnMap = {};
    let score = 0;

    row.forEach((cell, colIndex) => {
      const normalized = normalizeHeaderCell(cell);
      if (!normalized) return;
      const mappedField = ALIAS_LOOKUP.get(normalized);
      if (mappedField && columnMap[mappedField] === undefined) {
        columnMap[mappedField] = colIndex;
        score += 1;
      }
    });

    const hasBookingCol = columnMap.booking_number !== undefined;
    const hasConsumerCol =
      columnMap.consumer_number !== undefined || columnMap.consumer_id !== undefined;

    if (hasBookingCol && hasConsumerCol) {
      if (!best || score > best.score) {
        best = { headerRowIndex: rowIndex, columnMap, score };
      }
    }
  }

  return best;
};

export class InvalidExcelFormatError extends Error {
  constructor(message) {
    super(message);
    this.name = "InvalidExcelFormatError";
    this.statusCode = 400;
  }
}

export const parseIocPendingBookingExcel = (filePath) => {
  if (!filePath || !fs.existsSync(filePath)) {
    throw new InvalidExcelFormatError("Uploaded Excel file could not be read.");
  }

  const stat = fs.statSync(filePath);
  if (!stat.size) {
    throw new InvalidExcelFormatError("Uploaded Excel file is empty.");
  }

  let workbook;
  try {
    workbook = xlsx.readFile(filePath, { raw: false, defval: "" });
  } catch (err) {
    throw new InvalidExcelFormatError(
      "Invalid or corrupted Excel file. Please upload a valid .xlsx, .xls, or .csv IOC report."
    );
  }

  const sheetNames = workbook.SheetNames || [];
  if (!sheetNames.length) {
    throw new InvalidExcelFormatError("Excel workbook contains no worksheets.");
  }

  let detected = null;
  let activeRows = [];

  for (const name of sheetNames) {
    const sheet = workbook.Sheets[name];
    if (!sheet) continue;
    const rows = xlsx.utils.sheet_to_json(sheet, {
      header: 1,
      defval: "",
      blankrows: true,
    });
    const match = detectHeaderRow(rows);
    if (match) {
      detected = match;
      activeRows = rows;
      break;
    }
  }

  if (!detected) {
    throw new InvalidExcelFormatError(
      "Invalid Excel format. Could not find required 'Book No / Order Number' and 'Consumer No / Consumer Number' columns."
    );
  }

  const { headerRowIndex, columnMap } = detected;
  const dedupedByBooking = new Map();
  let lastEquipment = "";
  let skippedRecords = 0;
  const warnings = [];

  const getField = (row, field) => {
    const idx = columnMap[field];
    if (idx === undefined) return "";
    return cleanCellText(row[idx]);
  };

  for (let i = headerRowIndex + 1; i < activeRows.length; i += 1) {
    const row = Array.isArray(activeRows[i]) ? activeRows[i] : [];
    const hasAnyValue = row.some((cell) => cleanCellText(cell) !== "");
    if (!hasAnyValue) continue;

    const rawEquipment = getField(row, "equipment");
    const rawBookingNumber = getField(row, "booking_number");
    const rawConsumerNo = getField(row, "consumer_number");
    const rawConsumerId = getField(row, "consumer_id");
    const consumerNumber = rawConsumerNo || rawConsumerId;

    // Ignore repeated headers or report subtotal/footer rows
    const bookingHeaderCheck = normalizeHeaderCell(rawBookingNumber);
    if (
      ALIAS_LOOKUP.get(bookingHeaderCheck) === "booking_number" ||
      /^grand\s*total$/i.test(rawEquipment) ||
      /^total$/i.test(rawEquipment)
    ) {
      continue;
    }

    if (rawEquipment) {
      lastEquipment = rawEquipment;
    }

    if (!rawBookingNumber && !consumerNumber) {
      continue;
    }

    if (!rawBookingNumber) {
      skippedRecords += 1;
      if (warnings.length < 15) {
        warnings.push(`Row ${i + 1}: Missing Booking / Order Number`);
      }
      continue;
    }

    if (!consumerNumber) {
      skippedRecords += 1;
      if (warnings.length < 15) {
        warnings.push(`Row ${i + 1} (${rawBookingNumber}): Missing Consumer Number`);
      }
      continue;
    }

    const record = {
      rowNumber: i + 1,
      bookingNumber: rawBookingNumber.slice(0, 100),
      consumerNumber: consumerNumber.slice(0, 100),
      consumerId: rawConsumerId ? rawConsumerId.slice(0, 100) : null,
      customerName: getField(row, "customer_name").slice(0, 255) || null,
      customerMobile: getField(row, "customer_mobile").slice(0, 50) || null,
      equipment: (rawEquipment || lastEquipment || "").slice(0, 255) || null,
      quantity: parseQuantityValue(getField(row, "quantity")),
      bookDate: getField(row, "book_date").slice(0, 50) || null,
      bookTime: getField(row, "book_time").slice(0, 50) || null,
      cashmemoNumber: getField(row, "cashmemo_number").slice(0, 100) || null,
      cashmemoDate: getField(row, "cashmemo_date").slice(0, 50) || null,
      cashmemoTime: getField(row, "cashmemo_time").slice(0, 50) || null,
      localCashmemo: getField(row, "local_cashmemo").slice(0, 100) || null,
      totalAmount: parseDecimalOrNull(getField(row, "total_amount")),
      category: getField(row, "category").slice(0, 150) || null,
      deliveryBoyName: getField(row, "delivery_boy_name").slice(0, 255) || null,
    };

    dedupedByBooking.set(record.bookingNumber, record);
  }

  const records = Array.from(dedupedByBooking.values());
  if (!records.length) {
    throw new InvalidExcelFormatError(
      "No valid booking records found in the uploaded Excel file."
    );
  }

  return {
    records,
    totalRecords: records.length,
    skippedRecords,
    detectedColumns: Object.keys(columnMap),
    headerRowNumber: headerRowIndex + 1,
    warnings,
  };
};

/**
 * Extracts normalized candidate booking numbers from raw QR payloads or manual input.
 */
export const extractBookingLookupCandidates = (rawInput) => {
  const raw = String(rawInput ?? "").trim();
  if (!raw) {
    return { primaryCode: "", candidates: [] };
  }

  const candidates = new Set();
  const addCandidate = (val) => {
    const cleaned = String(val ?? "").trim();
    if (cleaned) candidates.add(cleaned);
  };

  addCandidate(raw);

  // JSON QR payload support
  if (raw.startsWith("{") && raw.endsWith("}")) {
    try {
      const parsed = JSON.parse(raw);
      for (const key of [
        "bookingNumber",
        "booking_number",
        "bookingNo",
        "bookNo",
        "book_no",
        "bookingId",
        "booking_id",
        "orderNumber",
        "order_number",
        "orderNo",
        "order_no",
        "orderId",
        "order_id",
      ]) {
        if (parsed && parsed[key]) {
          addCandidate(parsed[key]);
        }
      }
    } catch {
      // Fall through to pattern extraction
    }
  }

  // URL query parameter extraction
  if (/^https?:\/\//i.test(raw) || raw.includes("?")) {
    try {
      const urlObj = new URL(raw.startsWith("http") ? raw : `https://dummy.local/${raw.replace(/^\/+/, "")}`);
      for (const param of [
        "bookingNo",
        "booking_no",
        "bookingNumber",
        "booking_number",
        "bookNo",
        "book_no",
        "orderNo",
        "order_no",
        "orderNumber",
        "order_number",
        "bookingId",
        "id",
      ]) {
        const val = urlObj.searchParams.get(param);
        if (val) addCandidate(val);
      }
    } catch {
      // Ignore malformed URLs
    }
  }

  // Key-value pattern extraction (e.g. "Book No: 2-006199463297")
  const kvRegex =
    /(?:book(?:ing)?\s*(?:no|number|id)?|order\s*(?:no|number|id)?)\s*[:=-]\s*([A-Za-z0-9\-/_.]+)/gi;
  let match;
  while ((match = kvRegex.exec(raw)) !== null) {
    addCandidate(match[1]);
  }

  // Delimited QR formats like "2-006199463297|CX13025030|..."
  if (/[|\n;]/.test(raw)) {
    for (const part of raw.split(/[|\n;]+/)) {
      const token = part.trim();
      if (token && !token.includes(" ")) {
        addCandidate(token);
      }
    }
  }

  const list = Array.from(candidates);
  return {
    primaryCode: list[list.length > 1 ? 1 : 0] || raw,
    candidates: list,
  };
};

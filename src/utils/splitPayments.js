export const ALLOWED_SPLIT_PAYMENT_MODES = [
  "CASH",
  "UPI",
  "CARD",
  "BANK_TRANSFER",
];

export const normalizePaymentLegMode = (raw) => {
  const mode = String(raw || "").trim().toUpperCase();
  if (mode === "BANK") return "BANK_TRANSFER";
  return mode;
};

const round2 = (value) => Math.round((Number(value) || 0) * 100) / 100;

export const computeSplitBreakdown = (legs = []) => {
  let cash = 0;
  let online = 0;
  let bank = 0;

  for (const leg of legs || []) {
    const amount = Number(leg?.amount);
    if (!Number.isFinite(amount) || amount <= 0) continue;
    const mode = normalizePaymentLegMode(
      leg?.mode ?? leg?.method ?? leg?.paymentMode ?? leg?.payment_mode,
    );
    if (mode === "CASH") cash += amount;
    else if (mode === "UPI" || mode === "CARD" || mode === "ONLINE") online += amount;
    else if (mode === "BANK_TRANSFER") bank += amount;
  }

  cash = round2(cash);
  online = round2(online);
  bank = round2(bank);

  return {
    cash,
    online,
    bank,
    total: round2(cash + online + bank),
  };
};

export const parseSplitPayments = (raw) => {
  if (!raw) return [];
  let parsed = raw;
  if (typeof raw === "string") {
    try {
      parsed = JSON.parse(raw);
    } catch {
      return [];
    }
  }
  if (!Array.isArray(parsed)) return [];

  return parsed
    .map((leg) => {
      if (!leg || typeof leg !== "object") return null;
      const mode = normalizePaymentLegMode(
        leg.mode ?? leg.method ?? leg.paymentMode ?? leg.payment_mode,
      );
      const amount = Number(leg.amount);
      const ref = String(
        leg.transactionId ??
          leg.paymentId ??
          leg.payment_reference_id ??
          leg.reference ??
          "",
      ).trim();

      if (!ALLOWED_SPLIT_PAYMENT_MODES.includes(mode) && mode !== "ONLINE") {
        return null;
      }
      if (!Number.isFinite(amount) || amount <= 0) return null;

      return {
        mode,
        amount: round2(amount),
        paymentId: ref || null,
        transactionId: ref || null,
      };
    })
    .filter(Boolean);
};

export const extractAndValidateSplitPayments = (
  body = {},
  { expectedTotal = null, requestedMode = null, requireNonCashRef = true } = {},
) => {
  const rawMode = String(
    requestedMode ?? body?.paymentMode ?? body?.payment_mode ?? "",
  )
    .trim()
    .toUpperCase();

  const rawList =
    Array.isArray(body?.payments) && body.payments.length > 0
      ? body.payments
      : Array.isArray(body?.splitPayments) && body.splitPayments.length > 0
        ? body.splitPayments
        : Array.isArray(body?.split_payments) && body.split_payments.length > 0
          ? body.split_payments
          : null;

  if (!rawList) {
    if (rawMode === "SPLIT") {
      return {
        isSplit: true,
        error: "Split payment breakdown is required when payment mode is SPLIT.",
        payments: null,
        splitPaymentsJson: null,
        paymentId: "",
        breakdown: null,
      };
    }
    return {
      isSplit: false,
      error: null,
      payments: null,
      splitPaymentsJson: null,
      paymentId: "",
      breakdown: null,
    };
  }

  const normalized = [];
  for (const leg of rawList) {
    if (!leg || typeof leg !== "object") {
      return { isSplit: true, error: "Invalid split payment entry." };
    }
    const mode = normalizePaymentLegMode(
      leg.mode ?? leg.method ?? leg.paymentMode ?? leg.payment_mode,
    );
    if (!ALLOWED_SPLIT_PAYMENT_MODES.includes(mode)) {
      return {
        isSplit: true,
        error: `Invalid split payment mode: ${mode || "empty"}.`,
      };
    }
    const amount = Number(leg.amount);
    if (!Number.isFinite(amount) || amount <= 0) {
      return {
        isSplit: true,
        error: "Each split payment amount must be greater than 0.",
      };
    }
    const ref = String(
      leg.transactionId ??
        leg.paymentId ??
        leg.payment_reference_id ??
        leg.reference ??
        "",
    ).trim();
    if (requireNonCashRef && mode !== "CASH" && !ref) {
      return {
        isSplit: true,
        error: `Payment ID is required for ${mode} split payment.`,
      };
    }
    normalized.push({
      mode,
      amount: round2(amount),
      paymentId: ref || null,
      transactionId: ref || null,
    });
  }

  const breakdown = computeSplitBreakdown(normalized);

  if (
    expectedTotal !== null &&
    expectedTotal !== undefined &&
    Number.isFinite(Number(expectedTotal))
  ) {
    const target = Number(expectedTotal);
    if (target > 0 && Math.abs(breakdown.total - target) > 0.01) {
      return {
        isSplit: true,
        error: `Sum of split payments (₹${breakdown.total.toFixed(2)}) must equal the total amount (₹${target.toFixed(2)}).`,
      };
    }
  }

  const paymentId = normalized
    .filter((p) => p.mode !== "CASH" && p.paymentId)
    .map((p) => p.paymentId)
    .join(",");

  return {
    isSplit: true,
    error: null,
    payments: normalized,
    splitPaymentsJson: JSON.stringify(normalized),
    paymentId,
    breakdown,
  };
};

export const summarizePaymentRows = (
  rows = [],
  {
    amountField = "amount",
    modeField = "payment_mode",
    splitField = "split_payments",
    treatNullAsCash = false,
  } = {},
) => {
  let cash = 0;
  let online = 0;
  let bank = 0;
  let total = 0;
  let unallocatedSplit = 0;
  const cnt = Array.isArray(rows) ? rows.length : 0;

  for (const row of rows || []) {
    const amount = Number(row?.[amountField] || 0);
    if (Number.isFinite(amount)) total += amount;

    const rawMode = row?.[modeField];
    const mode =
      rawMode == null || String(rawMode).trim() === ""
        ? treatNullAsCash
          ? "CASH"
          : ""
        : normalizePaymentLegMode(rawMode);

    if (mode === "SPLIT") {
      const legs = parseSplitPayments(row?.[splitField]);
      if (legs.length > 0) {
        const b = computeSplitBreakdown(legs);
        cash += b.cash;
        online += b.online;
        bank += b.bank;
      } else if (Number.isFinite(amount) && amount > 0) {
        unallocatedSplit += amount;
      }
    } else if (mode === "CASH") {
      cash += amount;
    } else if (mode === "UPI" || mode === "CARD" || mode === "ONLINE") {
      online += amount;
    } else if (mode === "BANK_TRANSFER") {
      bank += amount;
    }
  }

  const roundedCash = round2(cash);
  const roundedOnline = round2(online);
  const roundedBank = round2(bank);

  return {
    cash: roundedCash,
    online: roundedOnline,
    bank: roundedBank,
    upi: roundedOnline,
    total: round2(total),
    unallocatedSplit: round2(unallocatedSplit),
    cnt,
    count: cnt,
  };
};

export const getEntryPaymentBreakdown = (entry = {}) => {
  const mode = normalizePaymentLegMode(entry?.payment_mode);
  const amount = Number(entry?.amount || 0);

  if (mode === "SPLIT") {
    const legs = parseSplitPayments(entry?.split_payments);
    if (legs.length > 0) {
      const b = computeSplitBreakdown(legs);
      return {
        split_payments: legs,
        cash_amount: b.cash,
        online_amount: b.online,
        bank_amount: b.bank,
        split_missing: false,
      };
    }
    return {
      split_payments: [],
      cash_amount: 0,
      online_amount: 0,
      bank_amount: 0,
      split_missing: amount > 0,
    };
  }

  const safeAmount = Number.isFinite(amount) ? round2(amount) : 0;
  return {
    split_payments: null,
    cash_amount: mode === "CASH" ? safeAmount : 0,
    online_amount: mode === "UPI" || mode === "CARD" || mode === "ONLINE" ? safeAmount : 0,
    bank_amount: mode === "BANK_TRANSFER" ? safeAmount : 0,
    split_missing: false,
  };
};

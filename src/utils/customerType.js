export const CUSTOMER_TYPE = Object.freeze({
  NEW: "NEW",
  EXISTING: "EXISTING",
});

export const normalizeCustomerType = (value) =>
  String(value || "").trim().toUpperCase() === CUSTOMER_TYPE.EXISTING
    ? CUSTOMER_TYPE.EXISTING
    : CUSTOMER_TYPE.NEW;

export const isNewCustomerType = (value) =>
  normalizeCustomerType(value) === CUSTOMER_TYPE.NEW;

export const canCustomerReturnCylinder = (value) =>
  normalizeCustomerType(value) === CUSTOMER_TYPE.EXISTING;

export const isCylinderProduct = (product = {}) => {
  const categoryName = String(
    product.category_name ?? product.categoryName ?? product.category ?? ""
  )
    .trim()
    .toLowerCase();
  const productName = String(product.name ?? product.product_name ?? "")
    .trim()
    .toLowerCase();

  if (categoryName.includes("regulator")) return false;
  if (productName.includes("regulator") || /\bpr\b/.test(productName)) {
    return false;
  }
  return true;
};

/**
 * Promote a customer from NEW to EXISTING once they complete their first
 * cylinder purchase from the agency so subsequent orders permit empty returns.
 */
export const promoteCustomerToExisting = async (executor, customerId) => {
  const id = Number(customerId);
  if (!Number.isInteger(id) || id <= 0) return false;

  const [result] = await executor.query(
    `UPDATE users
     SET customer_type = 'EXISTING'
     WHERE id = ? AND role = 'CUSTOMER' AND customer_type = 'NEW'`,
    [id]
  );

  return Number(result?.affectedRows || 0) > 0;
};

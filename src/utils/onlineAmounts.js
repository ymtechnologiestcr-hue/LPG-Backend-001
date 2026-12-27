// Shared by the settlement preview, saved reconciliation and cashier reports.
// Older online deliveries wrote only freight into total_amount. Recover their
// cylinder value from the price at sale time, never today's catalogue price.
export const transportSql = "(COALESCE(s.transportation_charge, 0) + COALESCE(s.transportation_charge_tax, 0))";
export const cylinderSql = `(CASE
  WHEN s.total_amount > ${transportSql} THEN s.total_amount - ${transportSql}
  WHEN COALESCE(s.is_complaint_replacement, 0) = 1 THEN 0
  ELSE COALESCE((SELECT SUM(si.price * COALESCE(NULLIF(si.delivered_qty, 0), si.quantity))
                 FROM sales_items si WHERE si.sale_id = s.id), 0)
  END)`;
export const iocAmountSql = `(${cylinderSql} + IF(s.transportation_cash = 1, 0, ${transportSql}))`;

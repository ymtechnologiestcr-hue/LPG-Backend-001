// Run with LPG_TEST_MYSQL_URL=mysql://user:password@127.0.0.1:port and
// node --test test/corrections.test.js. A new, isolated database is used per run.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import mysql from "mysql2/promise";

const url = process.env.LPG_TEST_MYSQL_URL;
test("LPG workflow corrections", { skip: !url }, async t => {
  const testServer = new URL(url);
  assert.equal(testServer.hostname, "127.0.0.1");
  const database = "lpg_test_" + randomUUID().replaceAll("-", "");
  const admin = await mysql.createConnection(url);
  await admin.query("CREATE DATABASE " + database);
  testServer.pathname = "/" + database;
  process.env.DATABASE_URL = testServer.href;
  const { default: db } = await import("../src/config/db.js");
  t.after(async () => {
    await db.end();
    await admin.query("DROP DATABASE " + database);
    await admin.end();
  });
  const sql = async (query, params = []) => (await db.query(query, params))[0];
  const table = async (name, file = "createDDL.txt") => {
    const text = readFileSync(new URL("../" + file, import.meta.url), "utf8");
    const index = text.indexOf("CREATE TABLE IF NOT EXISTS `" + name + "`");
    assert.ok(index >= 0);
    await sql(text.slice(index, text.indexOf(";", index)));
    await sql("ALTER TABLE ?? ADD agency_id INT DEFAULT 7", [name]);
  };
  for (const name of ["users", "addresses", "drivers", "categories", "stock_areas", "products",
    "stock", "stock_transactions", "purchase_trips", "purchase_loads", "purchase_load_items",
    "expenses", "sales", "sales_items", "payments", "settlement_history", "settlements"]) await table(name);
  await table("customer_pr_penalties", "AlterDDL.txt");
  await table("customer_connection_transfers", "AlterDDL.txt");
  const migrations = readFileSync(new URL("../src/utils/schemaMigrations.js", import.meta.url), "utf8");
  const index = migrations.indexOf("CREATE TABLE IF NOT EXISTS online_sales_reconciliations");
  await sql(migrations.slice(index, migrations.indexOf("`", index)));
  const { ensureWorkflowSchema } = await import("../src/utils/schemaMigrations.js");
  await t.test("fresh schema and older register upgrades are repeatable", async () => {
    await ensureWorkflowSchema(db);
    await sql("ALTER TABLE sqc_registers DROP COLUMN driver_name");
    await sql("ALTER TABLE pdc_registers DROP COLUMN deliveryman_signature");
    await ensureWorkflowSchema(db);
    await ensureWorkflowSchema(db);
  });
  for (const statement of [
    "ALTER TABLE users ADD consumer_number VARCHAR(30), ADD consumer_id VARCHAR(30), ADD customer_type VARCHAR(20) DEFAULT 'EXISTING'",
    "ALTER TABLE addresses ADD updated_at TIMESTAMP NULL",
    "ALTER TABLE categories ADD is_office_only INT DEFAULT 0",
    "ALTER TABLE products ADD is_office_only INT DEFAULT 0",
    "ALTER TABLE purchase_trips ADD trip_number INT",
    "ALTER TABLE purchase_loads ADD gst_rate DECIMAL(5,2), ADD gst_split_type ENUM('CGST_SGST','IGST'), ADD cgst_amount DECIMAL(12,2), ADD sgst_amount DECIMAL(12,2), ADD igst_amount DECIMAL(12,2)",
    "ALTER TABLE purchase_load_items ADD gst_rate DECIMAL(5,2), ADD taxable_value DECIMAL(12,2), ADD gst_amount DECIMAL(12,2)",
    "ALTER TABLE expenses ADD approved_at TIMESTAMP NULL, ADD approved_by INT",
    "ALTER TABLE purchase_loads ADD load_number INT, ADD invoice_amount DECIMAL(12,2), ADD taxable_value DECIMAL(12,2), ADD gst_amount DECIMAL(12,2), ADD settlement_mode VARCHAR(20), ADD settlement_status VARCHAR(20), ADD amount_paid DECIMAL(12,2), ADD cashier_remarks TEXT, ADD settled_at TIMESTAMP NULL, ADD settled_by INT",
    "ALTER TABLE sales ADD transportation_charge DECIMAL(10,2) DEFAULT 0, ADD transportation_charge_tax DECIMAL(10,2) DEFAULT 0, ADD booking_number VARCHAR(40), ADD is_complaint_replacement INT DEFAULT 0, ADD client_tx_id VARCHAR(80), ADD complaint_id INT, ADD amount_received DECIMAL(10,2), ADD pending_amount DECIMAL(10,2), ADD credit_status VARCHAR(20), MODIFY payment_method VARCHAR(20)",
    "CREATE TABLE user_job_profiles (user_id INT, vehicle_number VARCHAR(50))",
    "INSERT INTO user_job_profiles VALUES (1, 'TR-1')",
    "CREATE TABLE driver_sale_otps (agency_id INT, sale_id INT, otp TEXT, status VARCHAR(20))",
    "CREATE TABLE customer_new_connections (id INT, user_id INT, created_at TIMESTAMP, product_details TEXT, deposit_amount INT)",
    "CREATE TABLE agencies (id INT, created_at TIMESTAMP, state VARCHAR(50))",
    "INSERT INTO users (id, name, role, phone, consumer_number) VALUES (1,'Driver','PURCHASE_MANAGER',NULL,NULL),(2,'Customer','CUSTOMER','9876543210','12309'),(3,'Manager','GODOWN_MANAGER',NULL,NULL),(4,'Agent','DRIVER',NULL,NULL)",
    "INSERT INTO drivers (id, user_id) VALUES (4, 4)",
    "INSERT INTO stock_areas (id,name,address) VALUES (8,'Depot','Main')",
    "INSERT INTO categories (id,name) VALUES (1,'Domestic')",
    "INSERT INTO products (id,name,type,category_id,price) VALUES (1,'14.2T','DOMESTIC',1,900),(2,'10T','DOMESTIC',1,700)",
    "INSERT INTO purchase_trips (id, purchase_manager_id, stock_area_id, odometer_reading, status, ended_at) VALUES (1,1,8,200,'WAITING_APPROVAL', NOW())",
    "INSERT INTO purchase_loads (id, trip_id, created_by, stock_area_id, product_type, total_quantity, status, invoice_number) VALUES (1,1,1,8,'DOMESTIC',300,'PENDING','INV-42')",
    "INSERT INTO purchase_load_items (id,load_id,product_id,quantity) VALUES (1,1,1,200),(2,1,2,100)",
  ]) await sql(statement);
  const { ensureDailyStockTable } = await import("../src/utils/stockLedger.js");
  await ensureDailyStockTable();
  await sql("INSERT INTO stock (product_id,stock_area_id,empty_quantity,system_empty_quantity) VALUES (1,8,52,51)");
  const godown = await import("../src/controllers/godownController.js");
  const pr = await import("../src/controllers/prPenaltyController.js");
  const transfer = await import("../src/controllers/customerTransferController.js");
  const loads = await import("../src/controllers/emptyCylinderLoadController.js");
  const trips = await import("../src/controllers/purchaseController.js");
  const purchases = await import("../src/controllers/cashierPurchaseController.js");
  const finance = await import("../src/controllers/cashierFinanceController.js");
  const driver = await import("../src/controllers/driverController.js");
  const expense = await import("../src/controllers/expenseController.js");
  const cashier = await import("../src/controllers/cashierController.js");
  const date = (await sql("SELECT CAST(CURDATE() AS CHAR) AS today"))[0].today;
  const user = { id: 1, agency_id: 7, role: "PURCHASE_MANAGER" };
  async function call(handler, { body = {}, params = {}, query = {}, actor = user, status } = {}) {
    const res = { code: 200, status(code) { this.code = code; return this; }, json(value) { return value; } };
    const data = await handler({ body, params, query, user: actor }, res);
    assert.ok(status ? res.code === status : res.code < 300, handler.name + " " + JSON.stringify(data));
    return data;
  }

  await t.test("line amounts determine the total and rates, missing lines roll back", async () => {
    const params = { loadId: 1 };
    const items = [{ id: 1, quantity: 200, amount: 1500 }, { id: 2, quantity: 100, amount: 401 }];
    await call(purchases.settleCashierDriverPurchase, { params, body: { items, invoice_amount: 1, settlement_mode: "CREDIT" } });
    await call(purchases.settleCashierDriverPurchase, { params, body: { items: items.slice(1) }, status: 409 });
    const [invoice] = (await call(purchases.getCashierDriverPurchases)).data;
    assert.equal(invoice.invoiceAmount, 1901);
    assert.equal(invoice.pendingAmount, 1901);
    assert.deepEqual(invoice.items.map(r => r.rate), [7.5, 4.01]);
  });

  await t.test("two PDC trips, partial sheet rejected, dates and typed signature preserved", async () => {
    const row = { check_date: date, vehicle_no: "TR-1", delivery_boy_name: "Agent", category: "10T",
      no_of_cylinders: 20, weight_check: "OK", seal_ok: "OK", body_leak: "NO", bung_leak: "NO", st_due: "YES", signature: "Agent" };
    await call(godown.createPdcRegisterEntry, { body: { entries: [row, { ...row, no_of_cylinders: 0 }] }, status: 400 });
    await call(godown.createPdcRegisterEntry, { body: { entries: [row, { ...row, trip_no: "II trip" }] } });
    const { data } = await call(godown.getPdcRegister);
    assert.equal(data.length, 2);
    assert.equal(data[0].signature, "Agent");
    assert.equal(data[0].checkDate, date);
    assert.equal(data[0].stDue, "YES");
    assert.deepEqual((await call(godown.getPdcRegister, { actor: { ...user, agency_id: 8 } })).data, []);
  });

  await t.test("SQC samples are atomic with purchase approval and preserve mixed products", async () => {
    const params = { loadId: 1 };
    const detail = (await call(godown.getStockInLoadDetail, { params })).data;
    assert.equal(detail.invoiceNumber, "INV-42");
    assert.equal(detail.vehicle, "TR-1");
    assert.equal(detail.qty, 300);
    const sample = { check_date: date, invoice_date: date, driver_name: "Driver", truck_no: "TR-1",
      product_id: 1, serial_number: "C1", test_date: "A-28", gross_weight: 29.9, tare_weight: 15.7,
      bung_leak: "NO", body_leak: "NO", presence_of_seal: "YES" };
    await call(godown.approveStockInLoad, { params, body: { sqcEntries: [sample, sample] }, status: 400 });
    assert.equal((await sql("SELECT quantity FROM stock WHERE product_id = 1"))[0].quantity, 0);
    await call(godown.approveStockInLoad, { params, body: { sqcEntries: [sample, { ...sample, product_id: 2, serial_number: "C2" }] } });
    const { data } = await call(godown.getSqcRegister);
    assert.equal(data.length, 2);
    assert.equal(data[0].netWeight, 14.2);
    assert.equal(data[0].invoiceDate, date);
    assert.equal(data[0].driverName, "Driver");
    assert.equal(data[1].productName, "10T");
    assert.equal((await sql("SELECT quantity FROM stock WHERE product_id = 1"))[0].quantity, 200);
  });

  await t.test("legacy total-only invoice and approval without SQC still work", async () => {
    await sql("INSERT INTO purchase_loads (id, trip_id, created_by, stock_area_id, product_type, total_quantity, status) VALUES (2,1,1,8,'DOMESTIC',2,'PENDING')");
    await sql("INSERT INTO purchase_load_items (load_id,product_id,quantity) VALUES (2,2,2)");
    const params = { loadId: 2 };
    const receipt = await call(purchases.settleCashierDriverPurchase, { params, body: { invoice_amount: 600 } });
    assert.equal(receipt.data.amountPaid, 600);
    await call(godown.approveStockInLoad, { params });
    await call(godown.approveStockInLoad, { params, status: 400 });
    assert.equal((await sql("SELECT quantity FROM stock WHERE product_id = 2"))[0].quantity, 102);
    assert.equal((await call(godown.getSqcRegister)).data.length, 2);
  });

  await t.test("failed start rolls back, retry starts once, 52 returned against 51 records shortage 1", async () => {
    await loads.ensureEmptyCylinderLoadTables(db);
    await sql("INSERT INTO empty_cylinder_loads (id, purchase_manager_id, agency_id, status) VALUES (3,1,7,'PENDING')");
    await sql("INSERT INTO empty_cylinder_load_items (load_id,product_id,quantity,category) VALUES (3,1,52,'DOMESTIC')");
    const body = { userId: 1, emptyLoadId: 3, odometerReading: 250 };
    await sql("CREATE TRIGGER fail_start BEFORE INSERT ON purchase_trips FOR EACH ROW SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT='Test start failure'");
    try { await call(trips.startEmptyCylinderTrip, { body, status: 500 }); }
    finally { await sql("DROP TRIGGER fail_start"); }
    const stock = async () => (await sql("SELECT empty_quantity,system_empty_quantity FROM stock WHERE product_id=1"))[0];
    assert.equal((await stock()).empty_quantity, 52);
    assert.equal((await sql("SELECT status FROM empty_cylinder_loads WHERE id=3"))[0].status, "PENDING");
    const trip = (await call(trips.startEmptyCylinderTrip, { body })).data;
    assert.equal((await call(trips.startEmptyCylinderTrip, { body })).data.id, trip.id);
    assert.deepEqual(await stock(), { empty_quantity: 0, system_empty_quantity: 51 });
    const closed = await call(trips.submitPurchaseTrip, { params: { tripId: trip.id },
      body: { emptyLoadId: 3, endOdometerReading: 350, endOdometerImageUrl: "/uploads/end.jpg", invoiceUrl: "/uploads/ioc.jpg" } });
    assert.equal(closed.systemShortage, 1);
    assert.equal((await stock()).system_empty_quantity, 0);
    assert.equal((await call(loads.getEmptyCylinderLoadDetail, { params: { loadId: 3 } })).data.domesticItems[0].systemShortage, 1);
    assert.equal((await call(loads.getEmptyCylinderLoads)).data[0].systemShortage, 1);
  });

  await t.test("manual load acceptance preserves extra system stock and prevents double completion", async () => {
    await sql("UPDATE stock SET empty_quantity=5, system_empty_quantity=9 WHERE product_id=2 AND agency_id=7");
    await sql("INSERT INTO empty_cylinder_loads (id, purchase_manager_id, agency_id, status) VALUES (4,1,7,'PENDING')");
    await sql("INSERT INTO empty_cylinder_load_items (load_id,product_id,quantity,category) VALUES (4,2,5,'DOMESTIC')");
    const params = { loadId: 4 };
    await call(loads.acceptEmptyCylinderLoad, { params });
    assert.equal((await call(loads.completeEmptyCylinderLoad, { params })).systemShortage, 0);
    await call(loads.completeEmptyCylinderLoad, { params, status: 400 });
    const [stock] = await sql("SELECT empty_quantity,system_empty_quantity FROM stock WHERE product_id=2 AND agency_id=7");
    assert.deepEqual(stock, { empty_quantity: 0, system_empty_quantity: 4 });
  });

  await t.test("exact PR lookup, replacement, penalty, defective transfer and consumer identity", async () => {
    assert.equal((await call(pr.getPrStockSummary)).data.normalPrStock, 0);
    await call(pr.lookupPenaltyCustomer, { query: { consumerNumber: "123" }, status: 404 });
    for (const consumerNumber of ["12309", "9876543210", "+91 9876543210"]) {
      assert.equal((await call(pr.lookupPenaltyCustomer, { query: { consumerNumber } })).data.customerId, 2);
    }
    await call(transfer.createCustomerTransfer, { body: { existingCustomerId: 2, newAgencyName: "Destination", reason: "Moving",
      depositLiability: 0, isRegulatorReceived: true, emptyProductId: 1, emptyCylinderQty: 1 } });
    const [pending] = (await call(godown.getTransferEmptyReturns)).data;
    assert.equal(pending.consumerNumber, "12309");
    assert.equal(pending.fromCustomer, "Customer");
    const summary = (await call(pr.getPrStockSummary)).data;
    assert.equal(summary.normalPrStock, 0);
    assert.equal(summary.defectivePrStock, 1);
    await sql("UPDATE stock SET quantity=3, system_quantity=3 WHERE product_id=?", [summary.normalPrId]);
    for (const transactionType of ["REPLACEMENT", "PENALTY"]) {
      await call(pr.createCustomerPenalty, { body: { customerId: 2, penaltyReason: transactionType, transactionType, penaltyAmount: 0 } });
    }
    const updated = (await call(pr.getPrStockSummary)).data;
    assert.equal(updated.normalPrStock, 1);
    assert.equal(updated.defectivePrStock, 2);
    const detail = (await call(godown.getStockDetailByType, { params: { type: "empty-domestic" } })).data;
    assert.equal(detail.items.length, 2);
    const available = (await call(godown.getStockDetailByType, { params: { type: "domestic" } })).data;
    assert.deepEqual(available.items.map(r => r.productId).sort(), [1, 2]);
  });

  await t.test("online sale, separate cash transport, old transport-only invoices and regular collections", async () => {
    await sql("INSERT INTO sales (id,driver_id,status) VALUES (1,4,'ASSIGNED')");
    await sql("INSERT INTO sales_items (id,sale_id,product_id,quantity) VALUES(1,1,1,20)");
    const params = { driverId: 4 };
    const body = { driver_id: 4, product_id: 1, customer_id: 2, customer_name: "Customer", address: "Test address",
      allocation_sales_item_id: 1, allocation_sale_id: 1, payment_method: "ONLINE", transportation_charge: 32 };
    await call(driver.createDriverSale, { body });
    assert.equal((await call(driver.getDriverCollectionSummary, { params })).data.summary.totalCollected, 0);
    await call(driver.createDriverSale, { body: { ...body, transportation_cash: true } });
    assert.equal((await call(driver.getDriverCollectionSummary, { params })).data.summary.cashCollected, 33.6);
    await sql("INSERT INTO sales (id, driver_id, status, payment_method,total_amount,transportation_charge,transportation_charge_tax) VALUES (100,4,'DELIVERED','ONLINE',33.60,32,1.60)");
    await sql("INSERT INTO sales_items(sale_id, product_id, quantity, price) VALUES(100,1,1,850)");
    const online = (await call(finance.getCashierOnlineSalesOverview)).data;
    assert.equal(online.summary.expectedTotal, 2717.2);
    assert.equal(online.sales.find(r => r.transportationCash).totalAmount, 900);
    const result = await call(finance.reconcileCashierOnlineSales, { body: { expected_amount: 0, received_amount: 2717.2 } });
    assert.equal(result.data.differenceAmount, 0);
    for (const payment_method of ["CASH", "UPI", "CREDIT"]) {
      await call(driver.createDriverSale, { body: { ...body, payment_method, transportation_charge: 0 } });
    }
    assert.equal((await call(driver.getDriverCollectionSummary, { params })).data.summary.totalCollected, 1833.6);
    const [day] = (await call(driver.getDriverCollectionHistory, { params })).data.items;
    assert.equal(day.summary.cash.amount, 933.6);
    assert.equal(day.itemWiseBreakdown.reduce((n, r) => n + r.quantity, 0), 6);
    const split = online.sales.find(r => r.transportationCash);
    const payments = await sql("SELECT method, amount FROM payments WHERE sale_id = ? ORDER BY id", [split.id]);
    assert.deepEqual(payments.map(p => [p.method, Number(p.amount)]), [["CARD", 900], ["CASH", 33.6]]);
  });

  await t.test("correcting a split payment clears the transport split and settles once", async () => {
    const actor = { id: 4, agency_id: 7, role: "DRIVER" };
    const [{ id }] = await sql("SELECT id FROM sales WHERE transportation_cash = 1");
    const params = { driverId: 4, saleId: id };
    await call(driver.correctDriverSalePaymentMode, { actor, params, body: { payment_method: "UPI" } });
    const [row] = await sql("SELECT transportation_cash, total_amount FROM sales WHERE id = ?", [id]);
    assert.equal(row.transportation_cash, 0);
    assert.equal(Number(row.total_amount), 933.6);
    const records = await sql("SELECT amount, method FROM settlement_history WHERE sale_id = ?", [id]);
    assert.equal(records.length, 1);
    assert.equal(records[0].method, "UPI");
    assert.equal(Number(records[0].amount), 933.6);
    await call(driver.correctDriverSalePaymentMode, { actor, params, body: { payment_method: "ONLINE" } });
    assert.equal((await call(driver.getDriverCollectionSummary, { params })).data.summary.totalCollected, 1800);
    assert.equal((await call(finance.getCashierOnlineSalesOverview)).data.summary.expectedTotal, 2750.8);
  });

  await t.test("godown expense reaches cashier and appears in the manager's own history", async () => {
    const actor = { id: 3, role: "GODOWN_MANAGER", agency_id: 7 };
    await call(expense.createExpense, { actor, body: { category: "Loading", amount: 100 } });
    const history = await call(expense.getExpensesDashboard, { actor, query: { mine: "true" } });
    assert.equal(history.data[0].amount, 100);
    const approvals = await call(cashier.getCashOutExpenseRequests);
    assert.equal(approvals.data[0].createdByRole, "GODOWN_MANAGER");
    const [{ id }] = await sql("SELECT id FROM expenses WHERE created_by=3");
    await call(cashier.reviewCashOutExpenseRequest, { params: { expenseId: id },
      body: { status: "APPROVED", paymentMode: "UPI", transactionId: "TEST-1" } });
    const refreshed = await call(expense.getExpensesDashboard, { actor, query: { mine: "true" } });
    assert.equal(refreshed.data[0].status, "APPROVED");
    assert.deepEqual((await call(cashier.getCashOutExpenseRequests)).data, []);
  });

  await t.test("driver history keeps days, line items and balances separate across pages", async t => {
    await sql("INSERT INTO users (id, name, role) VALUES (51,'Bob','DRIVER'),(52,'Ana','DRIVER')");
    await sql("INSERT INTO drivers (id, user_id) VALUES (51,51),(52,52)");
    await sql(`INSERT INTO sales (id,driver_id,customer_id,status,payment_method,total_amount,created_at,delivered_at) VALUES
      (501,51,2,'DELIVERED','CASH',10,'2025-01-01 12:00',NULL),
      (502,51,2,'DELIVERED','CASH',20,'2025-01-02 23:59','2025-01-03 00:01'),
      (503,51,2,'DELIVERED','ONLINE',30,'2025-01-03 09:00',NULL),
      (504,51,2,'DELIVERED','CREDIT',40,'2025-01-03 09:00',NULL),
      (505,52,2,'DELIVERED','ONLINE',50,'2025-01-03 12:00',NULL)`);
    await sql(`INSERT INTO sales_items
      (sale_id,product_id,status,quantity,delivered_qty,price,empty_cylinder_qty,empty_cylinder_status) VALUES
      (501,1,'DELIVERED',1,1,10,5,'DELIVERED'),(502,2,'DELIVERED',2,2,10,2,'PARTIAL_DELIVERED'),
      (503,1,'DELIVERED',3,3,10,1,'DELIVERED'),(504,2,'DELIVERED',4,4,10,0,'PENDING'),
      (505,1,'DELIVERED',5,5,10,5,'DELIVERED')`);
    await sql("INSERT INTO payments (id,sale_id,amount,method) VALUES (501,501,10,'CASH'),(502,502,20,'CASH')");
    await sql(`INSERT INTO settlement_history (driver_id,sale_id,payment_id,method,amount,status,created_at) VALUES
      (51,501,501,'CASH',10,'ASSIGNED','2025-01-01'),(51,502,502,'CASH',20,'SETTLED','2025-01-02')`);
    await sql("INSERT INTO settlements (driver_id,settlement_date,status) VALUES (51,'2025-01-02','SETTLED')");
    await sql(`INSERT INTO stock_transactions
      (driver_id,stock_from,product_id,type,quantity,isApproved,is_defective,created_at,reference_id) VALUES
      (51,'driver',1,'EMPTY_RETURN',1,1,0,'2025-01-01',NULL),
      (51,'driver',1,'EMPTY_RETURN',2,1,0,'2025-01-02',NULL),
      (51,'driver',1,'EMPTY_RETURN',4,0,0,'2025-01-03 10:00',NULL),
      (51,'driver',1,'EMPTY_RETURN',9,0,0,'2025-01-03 11:00',503),
      (51,'driver',1,'PURCHASE_RETURN',6,0,1,'2025-01-03 12:00',NULL),
      (52,'driver',1,'PURCHASE_RETURN',3,0,0,'2025-01-03 13:00',NULL)`);

    const params = { driverId: 51 };
    const query = { startDate: "2025-01-01", endDate: "2025-01-04", limit: 2 };
    // Count actual MySQL calls so a query per day cannot silently return.
    const reads = [t.mock.method(db, "query"), t.mock.method(db, "execute")];
    const countReads = () => reads.reduce((sum, read) => sum + read.mock.callCount(), 0);
    const history = async (handler, page = 1, filters = query) => {
      const before = countReads();
      const { data } = await call(handler, { params, query: { ...filters, page } });
      const budget = handler === driver.getDriverCollectionHistory ? 8 : 5;
      assert.ok(countReads() - before <= budget, handler.name + " exceeded its query budget");
      return data;
    };
    const profile = await history(driver.getDriverProfileHistory);
    assert.deepEqual(profile.items.map(d => d.deliveries.map(x => x.saleId)), [[503, 504], [502]]);
    assert.deepEqual(profile.items.map(d => d.totalAmount), [70, 20]);
    assert.equal(profile.pagination.totalItems, 3);
    const collections = await history(driver.getDriverCollectionHistory);
    assert.deepEqual(collections.items.map(d => d.totalAmount), [70, 20]);
    assert.deepEqual(collections.items[0].transactions.map(x => x.saleId), [504, 503]);
    assert.equal(collections.items[0].summary.credit.amount, 40);
    assert.equal(collections.items[1].summary.cash.status, "APPROVED");
    assert.equal(collections.items[1].transactions[0].items[0].productId, 2);
    for (const handler of [driver.getDriverCollectionHistory, driver.getDriverProfileHistory]) {
      assert.deepEqual((await history(handler, 2)).items.map(d => d.totalAmount), [10]);
      assert.deepEqual((await history(handler, 3)).items, []);
    }
    const range = { ...query, startDate: "2025-01-02" };
    const empty = await history(driver.getDriverEmptyCylindersHistory, 1, range);
    assert.deepEqual(empty.items.map(d => [d.carriedForward, d.collected, d.returned, d.inHand]),
      [[2, 3, 0, 5], [4, 0, 2, 2]]);
    assert.deepEqual(empty.items[0].collections.map(x => x.saleId), [502, 503]);
    assert.deepEqual(empty.items[0].returns.map(x => x.quantity), [4]);
    const pending = (await call(godown.getReturnsToday, { query: range })).data;
    assert.deepEqual(pending.map(d => [d.driver_id, d.empty, d.normal, d.defective, d.total]),
      [[52, 0, 3, 0, 3], [51, 4, 0, 6, 10]]);
    assert.deepEqual(pending[1].items.map(x => x.condition), ["defective", "empty"]);
  });
});

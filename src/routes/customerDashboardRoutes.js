import express from "express";
import {
  getCustomerDashboardDetails,
  searchCustomersDashboard,
} from "../controllers/customerDashboardController.js";
import {
  getIocBookingUploadHistory,
  listIocPendingBookings,
  previewIocPendingBookings,
  uploadIocPendingBookings,
} from "../controllers/iocBookingController.js";
import { uploadSingleExcelFile } from "../middleware/uploadExcelMiddleware.js";

const router = express.Router();

router.get("/customers", searchCustomersDashboard);
router.get("/customers/:id", getCustomerDashboardDetails);

router.get("/ioc-bookings", listIocPendingBookings);
router.get("/ioc-bookings/history", getIocBookingUploadHistory);
router.post("/ioc-bookings/preview", uploadSingleExcelFile("file"), previewIocPendingBookings);
router.post("/ioc-bookings/upload", uploadSingleExcelFile("file"), uploadIocPendingBookings);

export default router;

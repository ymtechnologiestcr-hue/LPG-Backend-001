import express from "express";
import multer from "multer";
import { put } from "@vercel/blob";
import path from "path";
import os from "os";
import { bulkUploadCustomers } from "../controllers/customerBulkUploadController.js";
import {
  previewIocPendingBookings,
  uploadIocPendingBookings,
} from "../controllers/iocBookingController.js";
import { uploadSingleExcelFile } from "../middleware/uploadExcelMiddleware.js";
import {
  startPurchaseTrip,
  submitPurchaseTrip,
  startEmptyCylinderTrip,
} from "../controllers/purchaseController.js";
import {
  isAllowedMediaDownloadUrl,
  resolvePublicMediaUrl,
  resolveUploadedBlobUrl,
} from "../utils/mediaUrl.js";

const router = express.Router();

const supportingDocumentUpload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 10 * 1024 * 1024 },
  fileFilter: (_req, file, cb) => {
    if (
      !file.mimetype.startsWith("image/") &&
      file.mimetype !== "application/pdf"
    ) {
      return cb(new Error("Only image or PDF files are allowed"));
    }
    cb(null, true);
  },
});

const imageMemoryStorage = multer.memoryStorage();
const imageUpload = multer({
  storage: imageMemoryStorage,
  limits: { fileSize: 10 * 1024 * 1024 }, // 10 MB max
  fileFilter: (_req, file, cb) => {
    const allowedTypes = ["image/jpeg", "image/jpg", "image/png", "image/webp"];
    if (!allowedTypes.includes(file.mimetype)) {
      return cb(new Error("Only JPG, JPEG, PNG, and WEBP files are allowed"));
    }
    cb(null, true);
  },
});

// POST /api/upload/odometer  → handles image uploads and optionally starts/ends a trip in one go
router.post(
  "/odometer",
  imageUpload.fields([
    { name: "image", maxCount: 1 },
    { name: "invoice", maxCount: 1 },
  ]),
  async (req, res) => {
    try {
      let odometerUrl = null;
      let invoiceUrl = null;

      // 1. Upload Odometer Image if present
      if (req.files && req.files["image"]) {
        const file = req.files["image"][0];
        const ext = path.extname(file.originalname) || ".jpg";
        const filename = `uploads/odometers/odometer_${Date.now()}_${Math.round(Math.random() * 1000)}${ext}`;

        const blob = await put(filename, file.buffer, {
          access: "public",
          token: process.env.BLOB_READ_WRITE_TOKEN,
          contentType: file.mimetype,
          addRandomSuffix: true,
        });
        odometerUrl = resolveUploadedBlobUrl(blob);
      }

      // 2. Upload Invoice Image if present
      if (req.files && req.files["invoice"]) {
        const file = req.files["invoice"][0];
        const ext = path.extname(file.originalname) || ".jpg";
        const filename = `uploads/supporting-documents/invoice_${Date.now()}_${Math.round(Math.random() * 1000)}${ext}`;

        const blob = await put(filename, file.buffer, {
          access: "public",
          token: process.env.BLOB_READ_WRITE_TOKEN,
          contentType: file.mimetype,
          addRandomSuffix: true,
        });
        invoiceUrl = resolveUploadedBlobUrl(blob);
      }

      const action = req.body.action; // "START" | "END" | null

      // --- HANDLE START TRIP ---
      if (action === "START") {
        req.body.odometerImageUrl = odometerUrl;
        return startPurchaseTrip(req, res);
      }

      // --- HANDLE START EMPTY TRIP ---
      if (action === "START_EMPTY") {
        req.body.odometerImageUrl = odometerUrl;
        return startEmptyCylinderTrip(req, res);
      }

      // --- HANDLE END TRIP ---
      if (action === "END") {
        if (!odometerUrl) {
          return res
            .status(400)
            .json({
              message: "Closing odometer photo is required to end the trip.",
            });
        }
        if (!req.body.tripId) {
          return res
            .status(400)
            .json({ message: "tripId is required to end the trip." });
        }

        req.body.endOdometerImageUrl = odometerUrl;
        req.body.endOdometerReading = req.body.odometerReading;
        if (invoiceUrl) {
          req.body.invoiceUrl = invoiceUrl;
        }

        // ADD THIS: Pass through the emptyLoadId if it exists
        if (req.body.emptyLoadId) {
          req.body.emptyLoadId = Number(req.body.emptyLoadId);
        }

        // submitPurchaseTrip reads tripId from req.params
        req.params.tripId = req.body.tripId;
        await submitPurchaseTrip(req, res);
        return;
      }

      // --- HANDLE RAW UPLOAD (Fallback) ---
      if (!odometerUrl && !invoiceUrl) {
        return res.status(400).json({ message: "No files provided" });
      }

      // If no action is provided, just return the uploaded URL(s) for backwards compatibility
      res.json({ url: odometerUrl, invoiceUrl: invoiceUrl });
    } catch (error) {
      console.error("Vercel Blob upload error for odometer:", error);
      res
        .status(500)
        .json({
          success: false,
          message: "Failed to upload files and process trip",
          error: error.message,
          stack: error.stack
        });
    }
  },
);

// Store invoice images in durable object storage and return the public URL.
router.post(
  "/supporting-document",
  supportingDocumentUpload.single("file"),
  async (req, res) => {
    if (!req.file) {
      return res.status(400).json({ message: "No file provided" });
    }

    try {
      const ext = path.extname(req.file.originalname) || ".jpg";
      const filename = `uploads/supporting-documents/document_${Date.now()}_${Math.round(Math.random() * 1000)}${ext}`;
      const blob = await put(filename, req.file.buffer, {
        access: "public",
        token: process.env.BLOB_READ_WRITE_TOKEN,
        contentType: req.file.mimetype,
        addRandomSuffix: true,
      });

      const url = resolveUploadedBlobUrl(blob);
      return res.json({ url, pathname: blob.pathname });
    } catch (error) {
      console.error("Supporting document upload error:", error);
      return res.status(500).json({
        success: false,
        message: "Failed to store supporting document",
      });
    }
  },
);

// Proxy attachment downloads for Vercel Blob documents so web browsers download
// cleanly without opening-in-tab issues or filename truncation.
router.get("/download", async (req, res) => {
  try {
    const rawUrl = req.query?.url ? String(req.query.url) : "";
    const resolvedUrl = resolvePublicMediaUrl(rawUrl);

    if (!resolvedUrl || !isAllowedMediaDownloadUrl(resolvedUrl)) {
      return res.status(400).json({
        success: false,
        message: "A valid storage document URL is required",
      });
    }

    const upstream = await fetch(resolvedUrl);
    if (!upstream.ok) {
      return res.status(upstream.status).json({
        success: false,
        message: `Document unavailable (${upstream.status})`,
      });
    }

    const requestedName = req.query?.filename ? String(req.query.filename) : "";
    const fallbackName =
      new URL(resolvedUrl).pathname.split("/").pop() || "invoice.jpg";
    const safeFilename = (requestedName || fallbackName).replace(
      /[^a-zA-Z0-9._-]/g,
      "_",
    );
    const contentType =
      upstream.headers.get("content-type") || "application/octet-stream";
    const buffer = Buffer.from(await upstream.arrayBuffer());

    res.setHeader("Content-Type", contentType);
    res.setHeader(
      "Content-Disposition",
      `attachment; filename="${safeFilename}"`,
    );
    res.setHeader("Cache-Control", "private, max-age=300");
    return res.send(buffer);
  } catch (error) {
    console.error("Supporting document download proxy error:", error);
    return res.status(500).json({
      success: false,
      message: "Failed to download supporting document",
    });
  }
});

// POST /api/upload/bulk-customers → parses Excel and inserts into DB
router.post("/bulk-customers", uploadSingleExcelFile("file"), bulkUploadCustomers);

// IOC Pending Booking Excel preview & upload aliases
router.post("/ioc-bookings/preview", uploadSingleExcelFile("file"), previewIocPendingBookings);
router.post("/ioc-bookings", uploadSingleExcelFile("file"), uploadIocPendingBookings);

// POST /api/upload/image → uploads to Vercel Blob
router.post("/image", imageUpload.single("image"), async (req, res) => {
  try {
    if (!req.file) {
      return res
        .status(400)
        .json({ success: false, message: "No image file provided" });
    }

    const ext = path.extname(req.file.originalname) || ".jpg";
    const filename = `uploads/images/image_${Date.now()}_${Math.round(Math.random() * 1000)}${ext}`;

    const blob = await put(filename, req.file.buffer, {
      access: "public",
      token: process.env.BLOB_READ_WRITE_TOKEN,
      contentType: req.file.mimetype,
      addRandomSuffix: true,
    });

    res.json({
      success: true,
      url: resolveUploadedBlobUrl(blob),
      pathname: blob.pathname,
    });
  } catch (error) {
    console.error("Vercel Blob upload error:", error);
    res.status(500).json({ success: false, message: "Failed to upload image" });
  }
});

export default router;

import multer from "multer";
import os from "os";

const excelMulter = multer({
  dest: os.tmpdir(),
  limits: { fileSize: 25 * 1024 * 1024 },
  fileFilter: (_req, file, cb) => {
    const original = String(file?.originalname || "");
    const mime = String(file?.mimetype || "").toLowerCase();
    const hasValidExt = /\.(xlsx|xls|csv)$/i.test(original);
    const hasValidMime =
      mime.includes("excel") ||
      mime.includes("spreadsheetml") ||
      mime.includes("csv") ||
      mime === "application/octet-stream";

    if (!hasValidExt || (mime && !hasValidMime && !hasValidExt)) {
      return cb(
        new Error("Only Excel files (.xlsx, .xls, .csv) are allowed.")
      );
    }
    cb(null, true);
  },
});

/**
 * Wraps multer upload so invalid Excel extensions/sizes return HTTP 400 JSON.
 */
export const uploadSingleExcelFile = (fieldName = "file") => (req, res, next) => {
  excelMulter.single(fieldName)(req, res, (err) => {
    if (err) {
      return res.status(400).json({
        success: false,
        message: err.message || "Invalid Excel file upload",
      });
    }
    return next();
  });
};
